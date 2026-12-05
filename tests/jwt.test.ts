import { describe, expect, it } from 'vitest';
import { accountInfoFromIdToken, decodeJwtPayload } from '../src/utils/jwt';

/** An unsigned token with the given claims — enough for display decoding. */
function token(claims: Record<string, unknown>): string {
    const encode = (value: unknown) =>
        btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
    return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
}

describe('decodeJwtPayload', () => {
    it('decodes base64url payloads, including non-ASCII text', () => {
        expect(decodeJwtPayload(token({ name: 'جميل', n: 1 }))).toEqual({ name: 'جميل', n: 1 });
    });

    it('returns null for anything that is not a JWT', () => {
        expect(decodeJwtPayload('')).toBeNull();
        expect(decodeJwtPayload('nodots')).toBeNull();
        expect(decodeJwtPayload('a.!!!.c')).toBeNull();
    });
});

describe('accountInfoFromIdToken', () => {
    it('reads the email and provider from the identities claim', () => {
        const info = accountInfoFromIdToken(
            token({
                email: 'someone@example.com',
                identities: [{ providerName: 'SignInWithApple', userId: 'x' }],
            }),
        );
        expect(info).toEqual({ email: 'someone@example.com', provider: 'Apple' });
    });

    it('falls back to the Cognito username prefix', () => {
        const info = accountInfoFromIdToken(
            token({ email: 'a@b.c', 'cognito:username': 'google_1234567890' }),
        );
        expect(info.provider).toBe('Google');
    });

    it('leaves unknown values empty rather than guessing', () => {
        expect(accountInfoFromIdToken(token({ 'cognito:username': 'plainuser' }))).toEqual({
            email: null,
            provider: null,
        });
        expect(accountInfoFromIdToken('garbage')).toEqual({ email: null, provider: null });
    });
});
