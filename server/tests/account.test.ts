import { describe, expect, it } from 'vitest';
import {
    AdminDeleteUserCommand,
    UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteItemCommand } from '@aws-sdk/client-dynamodb';
import { deleteAccount } from '../src/lib/account.js';

const BASE = {
    userPoolId: 'us-east-2_pool',
    tableName: 'users-test',
    username: 'google_123',
    sub: 'sub-abc',
};

/** A fake AWS client that records commands and optionally fails. */
function fakeClient(log: string[], name: string, fail?: () => Error) {
    return {
        async send(command: any) {
            log.push(`${name}:${command.constructor.name}`);
            if (fail) throw fail();
            return {};
        },
    };
}

describe('deleteAccount', () => {
    it('deletes the Cognito user first, then the usage row, keyed by token claims', async () => {
        const log: string[] = [];
        const sent: any[] = [];
        const record = (name: string) => ({
            async send(command: any) {
                log.push(`${name}:${command.constructor.name}`);
                sent.push(command);
                return {};
            },
        });

        await deleteAccount({ ...BASE, cognito: record('cognito'), ddb: record('ddb') });

        expect(log).toEqual([
            'cognito:AdminDeleteUserCommand',
            'ddb:DeleteItemCommand',
        ]);
        expect(sent[0]).toBeInstanceOf(AdminDeleteUserCommand);
        expect(sent[0].input).toEqual({ UserPoolId: 'us-east-2_pool', Username: 'google_123' });
        expect(sent[1]).toBeInstanceOf(DeleteItemCommand);
        expect(sent[1].input).toEqual({
            TableName: 'users-test',
            Key: { userId: { S: 'sub-abc' } },
        });
    });

    it('still removes the usage row when the Cognito user is already gone (retry)', async () => {
        const log: string[] = [];
        const cognito = fakeClient(log, 'cognito', () =>
            new UserNotFoundException({ message: 'User does not exist.', $metadata: {} }),
        );

        await deleteAccount({ ...BASE, cognito, ddb: fakeClient(log, 'ddb') });

        expect(log).toEqual([
            'cognito:AdminDeleteUserCommand',
            'ddb:DeleteItemCommand',
        ]);
    });

    it('stops without touching the usage row when Cognito fails for another reason', async () => {
        const log: string[] = [];
        const cognito = fakeClient(log, 'cognito', () => new Error('throttled'));

        await expect(
            deleteAccount({ ...BASE, cognito, ddb: fakeClient(log, 'ddb') }),
        ).rejects.toThrow('throttled');
        expect(log).toEqual(['cognito:AdminDeleteUserCommand']);
    });

    it('surfaces a DynamoDB failure so the client can retry', async () => {
        const log: string[] = [];
        const ddb = fakeClient(log, 'ddb', () => new Error('ddb down'));

        await expect(
            deleteAccount({ ...BASE, cognito: fakeClient(log, 'cognito'), ddb }),
        ).rejects.toThrow('ddb down');
    });
});
