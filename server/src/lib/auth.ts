import { CognitoJwtVerifier } from 'aws-jwt-verify';

/**
 * Verifies a Cognito-issued ID token entirely in-process.
 *
 * How this works without a database or network round-trip per request:
 * Cognito signs JWTs with a private key and publishes the matching public
 * keys (the JWKS) at
 *   https://cognito-idp.{region}.amazonaws.com/{userPoolId}/.well-known/jwks.json
 * aws-jwt-verify fetches that document once per Lambda container and then
 * verifies signatures locally, along with issuer, audience (our app client),
 * token_use and expiry.
 */

export class AuthError extends Error {}

export interface AuthedUser {
    /** Cognito's stable per-user UUID — our DynamoDB partition key. */
    sub: string;
    email?: string;
}

// Lazily created so the module can be imported in tests without env vars set.
let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;

function getVerifier() {
    if (!verifier) {
        const userPoolId = process.env.USER_POOL_ID;
        const clientId = process.env.USER_POOL_CLIENT_ID;
        if (!userPoolId || !clientId) {
            throw new Error('USER_POOL_ID / USER_POOL_CLIENT_ID not configured');
        }
        verifier = CognitoJwtVerifier.create({
            userPoolId,
            clientId,
            tokenUse: 'id',
        });
    }
    return verifier;
}

export async function verifyAuthHeader(header: string | undefined): Promise<AuthedUser> {
    if (!header?.startsWith('Bearer ')) {
        throw new AuthError('Missing bearer token');
    }
    const token = header.slice('Bearer '.length).trim();
    try {
        const payload = await getVerifier().verify(token);
        return {
            sub: String(payload.sub),
            email: typeof payload.email === 'string' ? payload.email : undefined,
        };
    } catch {
        throw new AuthError('Invalid or expired token');
    }
}
