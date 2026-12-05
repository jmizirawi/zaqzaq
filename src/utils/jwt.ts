/**
 * Reads a JWT's payload WITHOUT verifying it. Only for display — e.g. showing
 * the signed-in email on the account page. Never base an access decision on
 * this: the server verifies every token it receives.
 */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
    const payload = token.split('.')[1];
    if (!payload) return null;
    try {
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

export interface AccountInfo {
    email: string | null;
    /** How the user signs in, as shown to them. */
    provider: 'Google' | 'Apple' | null;
}

/**
 * Account details from a Cognito ID token. Federated users carry an
 * `identities` claim naming their provider; the username prefix
 * ("google_…", "signinwithapple_…") is the fallback.
 */
export function accountInfoFromIdToken(idToken: string): AccountInfo {
    const claims = decodeJwtPayload(idToken) ?? {};
    const email = typeof claims.email === 'string' ? claims.email : null;

    let providerName = '';
    const identities = claims.identities;
    if (Array.isArray(identities) && identities[0] && typeof identities[0] === 'object') {
        providerName = String((identities[0] as Record<string, unknown>).providerName ?? '');
    }
    if (!providerName && typeof claims['cognito:username'] === 'string') {
        providerName = claims['cognito:username'].split('_')[0];
    }

    const normalized = providerName.toLowerCase();
    const provider =
        normalized === 'google' ? 'Google' : normalized === 'signinwithapple' ? 'Apple' : null;

    return { email, provider };
}
