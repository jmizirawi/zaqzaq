import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { deleteAccount } from '../lib/account.js';

/**
 * DELETE /me — permanently deletes the caller's account and usage data.
 *
 * Like GET /me, this sits behind the HTTP API's JWT authorizer, so the Cognito
 * ID token is already verified and its claims are on the request context. The
 * user can only ever delete themselves: both identifiers come from the token,
 * never from the request body.
 */

const cognito = new CognitoIdentityProviderClient({});
const ddb = new DynamoDBClient({});
const TABLE_NAME = process.env.TABLE_NAME ?? '';
const USER_POOL_ID = process.env.USER_POOL_ID ?? '';

export async function handler(event: any) {
    const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
    const sub: string | undefined = claims.sub;
    const username: string | undefined = claims['cognito:username'];

    if (!sub || !username) {
        return { statusCode: 401, body: JSON.stringify({ message: 'unauthorized' }) };
    }

    try {
        await deleteAccount({
            cognito,
            ddb,
            userPoolId: USER_POOL_ID,
            tableName: TABLE_NAME,
            username,
            sub,
        });
    } catch (err) {
        console.error('Account deletion failed', { sub, err });
        return {
            statusCode: 500,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message: 'Account deletion failed. Please try again.' }),
        };
    }

    console.info('Account deleted', { sub });
    return { statusCode: 204 };
}
