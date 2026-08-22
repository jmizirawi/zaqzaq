import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { getQuotaStatus } from '../lib/quota.js';

/**
 * GET /me — plan + remaining quota, so the client can show
 * "X free messages left today" without spending a chat message.
 *
 * This route sits behind API Gateway (HTTP API) with a built-in JWT
 * authorizer: API Gateway itself validates the Cognito token before invoking
 * us, so by the time this code runs the claims are already verified and
 * available on the request context. Compare with chat.ts, which must verify
 * the JWT manually because Function URLs have no managed authorizer.
 */

const ddb = new DynamoDBClient({});
const TABLE_NAME = process.env.TABLE_NAME ?? '';
const FREE_DAILY_LIMIT = parseInt(process.env.FREE_DAILY_LIMIT ?? '20', 10);

export async function handler(event: any) {
    const sub: string | undefined =
        event.requestContext?.authorizer?.jwt?.claims?.sub;

    if (!sub) {
        return { statusCode: 401, body: JSON.stringify({ message: 'unauthorized' }) };
    }

    const status = await getQuotaStatus(ddb, TABLE_NAME, sub, FREE_DAILY_LIMIT);

    return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            plan: status.plan,
            limit: FREE_DAILY_LIMIT,
            used: status.used,
            remaining: status.remaining,
            resetAt: status.resetAt,
        }),
    };
}
