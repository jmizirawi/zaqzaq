import {
    AdminDeleteUserCommand,
    UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteItemCommand } from '@aws-sdk/client-dynamodb';
import type { DdbClientLike } from './quota.js';

/**
 * Account deletion — required by both app stores for any app that lets users
 * create an account (App Store guideline 5.1.1(v), Google Play's account
 * deletion policy).
 *
 * Everything the backend holds about a user:
 *   - the Cognito user (email, linked Google/Apple identity)
 *   - their row in the Users table (plan + usage counters), keyed by `sub`
 * Chat messages are never stored: they pass through to the model and are gone.
 *
 * Order matters. Cognito goes first: deleting the user revokes their refresh
 * token, so no new ID tokens can be minted for them. Only then is their usage
 * row removed. The other way round, a sign-in landing in between would find
 * a live account with its data already gone.
 *
 * Both steps treat "already gone" as success, so a retry after a partial
 * failure finishes the job instead of erroring. An ID token stays valid until
 * it expires (1 hour), so the client can always retry with the token it has.
 */

export interface CognitoClientLike {
    send(command: any): Promise<any>;
}

export interface DeleteAccountParams {
    cognito: CognitoClientLike;
    ddb: DdbClientLike;
    userPoolId: string;
    tableName: string;
    /** Cognito username — for federated users, e.g. "google_1234…". */
    username: string;
    /** Cognito `sub` — the Users table's partition key. */
    sub: string;
}

export async function deleteAccount(params: DeleteAccountParams): Promise<void> {
    const { cognito, ddb, userPoolId, tableName, username, sub } = params;

    try {
        await cognito.send(
            new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }),
        );
    } catch (err) {
        if (!(err instanceof UserNotFoundException)) throw err;
    }

    // DeleteItem on a missing key is a no-op, so this is idempotent as-is.
    await ddb.send(
        new DeleteItemCommand({
            TableName: tableName,
            Key: { userId: { S: sub } },
        }),
    );
}
