import {
    ConditionalCheckFailedException,
    GetItemCommand,
    UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';

/**
 * Server-enforced free-tier metering.
 *
 * Why atomic conditional writes instead of read-check-write: two concurrent
 * requests could both read freeUsed=19, both decide "under the cap", and both
 * increment — giving 21 uses of a 20 cap. DynamoDB's ConditionExpression makes
 * check-and-increment a single atomic operation, so exactly one of the two
 * racing requests wins the last slot.
 *
 * Daily reset is lazy — no cron needed. When the increment is rejected, we
 * check whether the period simply expired; if so we reset the counter, again
 * guarded by a condition so two racing resets can't double-grant.
 *
 * The table is deliberately shaped for the future paid tier: `plan` and the
 * reserved `entitlement`/`expiresAt` attributes let an IAP webhook flip a user
 * to paid without a migration.
 */

// Minimal structural interface so tests can inject a fake client.
export interface DdbClientLike {
    send(command: any): Promise<any>;
}

export interface QuotaDecision {
    allowed: boolean;
    /** Messages left after this request (0 when denied). */
    remaining: number;
    /** Epoch ms when the free counter resets. */
    resetAt: number;
}

export interface QuotaStatus {
    plan: string;
    used: number;
    remaining: number;
    resetAt: number;
}

/** Start of the next UTC day — the moment the free counter resets. */
export function nextUtcMidnight(now: number): number {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * Atomically consume one message of quota. Returns whether the request may
 * proceed. Call this BEFORE invoking the model, so a user at the cap never
 * costs you an inference call.
 */
export async function consumeQuota(
    ddb: DdbClientLike,
    tableName: string,
    userId: string,
    cap: number,
    now: number = Date.now(),
): Promise<QuotaDecision> {
    const resetAt = nextUtcMidnight(now);

    const incrementCommand = () =>
        new UpdateItemCommand({
            TableName: tableName,
            Key: { userId: { S: userId } },
            // if_not_exists handles the first-ever request from a user: the
            // item is created with freeUsed=1 and this period's reset time.
            UpdateExpression:
                'SET freeUsed = if_not_exists(freeUsed, :zero) + :one, ' +
                'periodResetAt = if_not_exists(periodResetAt, :reset), ' +
                '#plan = if_not_exists(#plan, :free)',
            // Allow when: new user, OR still under cap within the current period.
            ConditionExpression:
                'attribute_not_exists(userId) OR (freeUsed < :cap AND periodResetAt > :now)',
            ExpressionAttributeNames: { '#plan': 'plan' }, // "plan" is a DynamoDB reserved word
            ExpressionAttributeValues: {
                ':zero': { N: '0' },
                ':one': { N: '1' },
                ':cap': { N: String(cap) },
                ':now': { N: String(now) },
                ':reset': { N: String(resetAt) },
                ':free': { S: 'free' },
            },
            ReturnValues: 'ALL_NEW',
            // On rejection, DynamoDB hands back the current item for free —
            // saves us a separate read to distinguish "over cap" from "period expired".
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        });

    try {
        const res = await ddb.send(incrementCommand());
        const used = parseInt(res.Attributes?.freeUsed?.N ?? '0', 10);
        const periodResetAt = parseInt(res.Attributes?.periodResetAt?.N ?? String(resetAt), 10);
        return { allowed: true, remaining: Math.max(0, cap - used), resetAt: periodResetAt };
    } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;

        const item = (err as any).Item as Record<string, any> | undefined;
        const periodResetAt = parseInt(item?.periodResetAt?.N ?? '0', 10);

        if (periodResetAt > now) {
            // Genuinely over the cap for the current period.
            return { allowed: false, remaining: 0, resetAt: periodResetAt };
        }

        // The period expired — lazily reset the counter to 1 (this request).
        try {
            await ddb.send(
                new UpdateItemCommand({
                    TableName: tableName,
                    Key: { userId: { S: userId } },
                    UpdateExpression: 'SET freeUsed = :one, periodResetAt = :reset',
                    // Guard so only one of N racing requests performs the reset.
                    ConditionExpression: 'periodResetAt <= :now',
                    ExpressionAttributeValues: {
                        ':one': { N: '1' },
                        ':reset': { N: String(resetAt) },
                        ':now': { N: String(now) },
                    },
                }),
            );
            return { allowed: true, remaining: cap - 1, resetAt };
        } catch (resetErr) {
            if (!(resetErr instanceof ConditionalCheckFailedException)) throw resetErr;
            // Another request reset the period first; retry the normal increment once.
            const res = await ddb.send(incrementCommand());
            const used = parseInt(res.Attributes?.freeUsed?.N ?? '0', 10);
            return { allowed: true, remaining: Math.max(0, cap - used), resetAt };
        }
    }
}

/** Read-only view for GET /me — never mutates, applies the lazy reset virtually. */
export async function getQuotaStatus(
    ddb: DdbClientLike,
    tableName: string,
    userId: string,
    cap: number,
    now: number = Date.now(),
): Promise<QuotaStatus> {
    const res = await ddb.send(
        new GetItemCommand({
            TableName: tableName,
            Key: { userId: { S: userId } },
        }),
    );

    const item = res.Item as Record<string, any> | undefined;
    const plan = item?.plan?.S ?? 'free';
    const periodResetAt = parseInt(item?.periodResetAt?.N ?? '0', 10);

    // No item yet, or the stored period already ended → a full fresh allowance.
    if (!item || periodResetAt <= now) {
        return { plan, used: 0, remaining: cap, resetAt: nextUtcMidnight(now) };
    }

    const used = parseInt(item.freeUsed?.N ?? '0', 10);
    return { plan, used, remaining: Math.max(0, cap - used), resetAt: periodResetAt };
}
