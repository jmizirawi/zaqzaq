import { describe, expect, it } from 'vitest';
import {
    ConditionalCheckFailedException,
    GetItemCommand,
    UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import {
    consumeQuota,
    getQuotaStatus,
    nextUtcMidnight,
    type DdbClientLike,
} from '../src/lib/quota.js';

const TABLE = 'users-test';
const CAP = 20;
const NOW = Date.UTC(2026, 6, 10, 12, 0, 0); // 2026-07-10T12:00:00Z
const RESET = Date.UTC(2026, 6, 11); // next UTC midnight

function conditionalFailure(item?: Record<string, unknown>) {
    const err = new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata: {},
    });
    (err as any).Item = item;
    return err;
}

/**
 * An in-memory stand-in for DynamoDB that actually evaluates the two
 * UpdateItem shapes quota.ts sends, so the tests exercise the real
 * increment/reset/race logic rather than mirroring the implementation.
 */
function fakeDdb(initialItem?: { freeUsed: number; periodResetAt: number; plan?: string }) {
    let item = initialItem ? { ...item0(initialItem) } : undefined;

    function item0(i: { freeUsed: number; periodResetAt: number; plan?: string }) {
        return {
            freeUsed: { N: String(i.freeUsed) },
            periodResetAt: { N: String(i.periodResetAt) },
            plan: { S: i.plan ?? 'free' },
        } as Record<string, any>;
    }

    const client: DdbClientLike = {
        async send(command: any) {
            if (command instanceof GetItemCommand) {
                return { Item: item };
            }
            if (!(command instanceof UpdateItemCommand)) {
                throw new Error('unexpected command');
            }
            const input = command.input;
            const vals = input.ExpressionAttributeValues!;
            const now = parseInt((vals[':now'] as any).N, 10);

            const isIncrement = input.UpdateExpression!.includes('if_not_exists');
            if (isIncrement) {
                const cap = parseInt((vals[':cap'] as any).N, 10);
                const used = item ? parseInt(item.freeUsed.N, 10) : 0;
                const resetAt = item ? parseInt(item.periodResetAt.N, 10) : 0;
                const ok = !item || (used < cap && resetAt > now);
                if (!ok) throw conditionalFailure(item);
                item = item
                    ? { ...item, freeUsed: { N: String(used + 1) } }
                    : {
                          freeUsed: { N: '1' },
                          periodResetAt: vals[':reset'] as any,
                          plan: { S: 'free' },
                      };
                return { Attributes: item };
            }

            // Reset branch: SET freeUsed = 1 iff periodResetAt <= now
            const resetAt = item ? parseInt(item.periodResetAt.N, 10) : 0;
            if (!item || resetAt > now) throw conditionalFailure(item);
            item = { ...item, freeUsed: { N: '1' }, periodResetAt: vals[':reset'] as any };
            return { Attributes: item };
        },
    };

    return { client, get item() { return item; } };
}

describe('nextUtcMidnight', () => {
    it('returns the start of the next UTC day', () => {
        expect(nextUtcMidnight(NOW)).toBe(RESET);
    });

    it('rolls over month boundaries', () => {
        const endOfMonth = Date.UTC(2026, 6, 31, 23, 59, 59);
        expect(nextUtcMidnight(endOfMonth)).toBe(Date.UTC(2026, 7, 1));
    });
});

describe('consumeQuota', () => {
    it('creates the item and allows the first request from a new user', async () => {
        const ddb = fakeDdb();
        const res = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(res).toEqual({ allowed: true, remaining: CAP - 1, resetAt: RESET });
        expect(ddb.item?.freeUsed.N).toBe('1');
    });

    it('decrements remaining as usage accumulates', async () => {
        const ddb = fakeDdb({ freeUsed: 5, periodResetAt: RESET });
        const res = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(res.allowed).toBe(true);
        expect(res.remaining).toBe(CAP - 6);
    });

    it('allows the last message under the cap, then denies the next', async () => {
        const ddb = fakeDdb({ freeUsed: CAP - 1, periodResetAt: RESET });

        const last = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(last).toEqual({ allowed: true, remaining: 0, resetAt: RESET });

        const denied = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(denied).toEqual({ allowed: false, remaining: 0, resetAt: RESET });
        expect(ddb.item?.freeUsed.N).toBe(String(CAP)); // never exceeds the cap
    });

    it('lazily resets an expired period and charges the current request', async () => {
        const yesterdayReset = Date.UTC(2026, 6, 10); // already passed at NOW
        const ddb = fakeDdb({ freeUsed: CAP, periodResetAt: yesterdayReset });

        const res = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(res).toEqual({ allowed: true, remaining: CAP - 1, resetAt: RESET });
        expect(ddb.item?.freeUsed.N).toBe('1');
        expect(ddb.item?.periodResetAt.N).toBe(String(RESET));
    });

    it('survives losing the reset race: falls back to a normal increment', async () => {
        const yesterdayReset = Date.UTC(2026, 6, 10);
        const ddb = fakeDdb({ freeUsed: CAP, periodResetAt: yesterdayReset });

        // Simulate a concurrent request winning the reset between our
        // failed increment and our reset attempt.
        const realSend = ddb.client.send.bind(ddb.client);
        let interceptedOnce = false;
        ddb.client.send = async (command: any) => {
            const isReset =
                command instanceof UpdateItemCommand &&
                !command.input.UpdateExpression!.includes('if_not_exists');
            if (isReset && !interceptedOnce) {
                interceptedOnce = true;
                // The other request resets first...
                await realSend(command);
                // ...so our own reset now fails its condition.
                throw conditionalFailure();
            }
            return realSend(command);
        };

        const res = await consumeQuota(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(res.allowed).toBe(true);
        // Other request took slot 1, retried increment took slot 2.
        expect(ddb.item?.freeUsed.N).toBe('2');
    });

    it('propagates unexpected DynamoDB errors instead of swallowing them', async () => {
        const boom: DdbClientLike = {
            async send() {
                throw new Error('service unavailable');
            },
        };
        await expect(consumeQuota(boom, TABLE, 'user-1', CAP, NOW)).rejects.toThrow(
            'service unavailable',
        );
    });
});

describe('getQuotaStatus', () => {
    it('reports a full allowance for a brand-new user', async () => {
        const ddb = fakeDdb();
        const status = await getQuotaStatus(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(status).toEqual({ plan: 'free', used: 0, remaining: CAP, resetAt: RESET });
    });

    it('reports current usage within an active period', async () => {
        const ddb = fakeDdb({ freeUsed: 7, periodResetAt: RESET });
        const status = await getQuotaStatus(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(status).toEqual({ plan: 'free', used: 7, remaining: CAP - 7, resetAt: RESET });
    });

    it('virtually applies the lazy reset without writing', async () => {
        const ddb = fakeDdb({ freeUsed: CAP, periodResetAt: Date.UTC(2026, 6, 10) });
        const status = await getQuotaStatus(ddb.client, TABLE, 'user-1', CAP, NOW);
        expect(status.remaining).toBe(CAP);
        expect(status.resetAt).toBe(RESET);
        // read-only: the stored item was not mutated
        expect(ddb.item?.freeUsed.N).toBe(String(CAP));
    });
});
