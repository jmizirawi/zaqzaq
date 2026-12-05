import { openUrl } from '@tauri-apps/plugin-opener';
import { accountInfoFromIdToken, type AccountInfo } from '../utils/jwt';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import {
    BaseDirectory,
    exists,
    readTextFile,
    remove,
    writeTextFile,
} from '@tauri-apps/plugin-fs';
import { chatConfig } from '../config';
import { MockChatService } from './MockChatService';

/**
 * Auth + chat transport, mirroring the DatabaseService singleton pattern.
 *
 * Auth: OAuth 2.0 Authorization Code + PKCE against the Cognito Hosted UI.
 * The app is a "public client" — it cannot keep a client secret (anyone can
 * unpack the binary) — so PKCE proves the token request comes from the same
 * app instance that started the login: we generate a random code_verifier,
 * send only its SHA-256 hash (code_challenge) to the Hosted UI, and reveal
 * the verifier when exchanging the returned code for tokens. An attacker who
 * intercepts the zaqzaq://auth redirect can't redeem the code without it.
 *
 * Chat: POST to the Lambda Function URL with the Cognito ID token, reading
 * the NDJSON stream (see server/src/handlers/chat.ts for the protocol).
 */

export interface ChatTurn {
    role: 'user' | 'assistant';
    content: string;
}

/**
 * Which system prompt the server should run this turn. The prompts themselves
 * live server-side (server/src/prompts/system.ts) — the client only names one.
 */
export type ChatMode = 'ask' | 'translate';

export interface QuotaInfo {
    plan: string;
    limit: number;
    used: number;
    remaining: number;
    resetAt: number;
}

export interface StreamHandlers {
    onDelta: (text: string) => void;
    onDone: (remaining: number, resetAt: number) => void;
    onQuotaExceeded: (resetAt: number) => void;
    onError: (message: string) => void;
}

interface StoredTokens {
    idToken: string;
    accessToken: string;
    refreshToken?: string;
    /** Epoch ms when the id/access tokens expire. */
    expiresAt: number;
}

export type IdentityProvider = 'Google' | 'SignInWithApple';

const TOKENS_FILE = 'chat-auth.json';
const PKCE_VERIFIER_KEY = 'chat_pkce_verifier';
const PKCE_STATE_KEY = 'chat_pkce_state';

// --- PKCE helpers -----------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomUrlSafeString(byteLength: number): string {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
}

async function sha256Base64Url(input: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
    return base64UrlEncode(new Uint8Array(digest));
}

// -----------------------------------------------------------------------------

export class ChatService {
    private tokens: StoredTokens | null = null;
    private authChangedCallbacks: Array<(signedIn: boolean) => void> = [];
    private initialized = false;

    onAuthChanged(cb: (signedIn: boolean) => void) {
        this.authChangedCallbacks.push(cb);
    }

    private notifyAuthChanged() {
        const signedIn = this.isSignedIn();
        for (const cb of this.authChangedCallbacks) cb(signedIn);
    }

    isSignedIn(): boolean {
        return this.tokens !== null;
    }

    async initialize(): Promise<void> {
        if (this.initialized) return;
        this.initialized = true;

        await this.loadTokens();

        // Deep links can arrive two ways: while the app is running (listener),
        // or as the URL that launched the app cold (getCurrent).
        try {
            const startUrls = await getCurrent();
            if (startUrls) {
                for (const url of startUrls) await this.maybeHandleAuthCallback(url);
            }
            await onOpenUrl(async urls => {
                for (const url of urls) await this.maybeHandleAuthCallback(url);
            });
        } catch (e) {
            // Deep links are unavailable in plain-browser dev (`npm run dev`
            // opened outside Tauri); auth just stays signed out there.
            console.warn('Deep link registration unavailable:', e);
        }
    }

    // --- Sign in / out -------------------------------------------------------

    /**
     * Opens the Cognito Hosted UI in the system browser. Passing a provider
     * jumps straight to Google/Apple instead of showing the chooser page.
     */
    async signIn(provider?: IdentityProvider): Promise<void> {
        const verifier = randomUrlSafeString(32);
        const state = randomUrlSafeString(16);
        // Persisted (not in-memory) so the callback survives the app being
        // backgrounded/recreated while the user is in the browser.
        localStorage.setItem(PKCE_VERIFIER_KEY, verifier);
        localStorage.setItem(PKCE_STATE_KEY, state);

        const params = new URLSearchParams({
            client_id: chatConfig.cognitoClientId,
            response_type: 'code',
            scope: 'openid email profile',
            redirect_uri: chatConfig.redirectUri,
            state,
            code_challenge: await sha256Base64Url(verifier),
            code_challenge_method: 'S256',
        });
        if (provider) params.set('identity_provider', provider);

        await openUrl(`https://${chatConfig.cognitoDomain}/oauth2/authorize?${params}`);
    }

    async signOut(): Promise<void> {
        this.tokens = null;
        try {
            if (await exists(TOKENS_FILE, { baseDir: BaseDirectory.AppData })) {
                await remove(TOKENS_FILE, { baseDir: BaseDirectory.AppData });
            }
        } catch (e) {
            console.warn('Failed to remove stored tokens:', e);
        }
        this.notifyAuthChanged();
    }

    private async maybeHandleAuthCallback(url: string): Promise<void> {
        if (!url.startsWith(chatConfig.redirectUri)) return;

        let code: string | null = null;
        let state: string | null = null;
        try {
            const parsed = new URL(url);
            code = parsed.searchParams.get('code');
            state = parsed.searchParams.get('state');
        } catch {
            return;
        }
        if (!code) return;

        const expectedState = localStorage.getItem(PKCE_STATE_KEY);
        const verifier = localStorage.getItem(PKCE_VERIFIER_KEY);
        localStorage.removeItem(PKCE_STATE_KEY);
        localStorage.removeItem(PKCE_VERIFIER_KEY);

        if (!verifier || !expectedState || state !== expectedState) {
            console.error('OAuth callback state mismatch — ignoring');
            return;
        }

        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: chatConfig.cognitoClientId,
            code,
            redirect_uri: chatConfig.redirectUri,
            code_verifier: verifier,
        });

        const res = await fetch(`https://${chatConfig.cognitoDomain}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        if (!res.ok) {
            console.error('Token exchange failed:', res.status, await res.text());
            return;
        }

        const json = await res.json();
        await this.storeTokens({
            idToken: json.id_token,
            accessToken: json.access_token,
            refreshToken: json.refresh_token,
            expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
        });
        this.notifyAuthChanged();
    }

    // --- Token persistence & refresh ----------------------------------------

    private async storeTokens(tokens: StoredTokens): Promise<void> {
        this.tokens = tokens;
        try {
            await writeTextFile(TOKENS_FILE, JSON.stringify(tokens), {
                baseDir: BaseDirectory.AppData,
            });
        } catch (e) {
            console.warn('Failed to persist tokens (staying signed in for this session):', e);
        }
    }

    private async loadTokens(): Promise<void> {
        try {
            if (!(await exists(TOKENS_FILE, { baseDir: BaseDirectory.AppData }))) return;
            const raw = await readTextFile(TOKENS_FILE, { baseDir: BaseDirectory.AppData });
            this.tokens = JSON.parse(raw) as StoredTokens;
        } catch (e) {
            console.warn('Failed to load stored tokens:', e);
            this.tokens = null;
        }
    }

    /** Returns a valid ID token, refreshing via the refresh token if needed. */
    private async getValidIdToken(): Promise<string> {
        if (!this.tokens) throw new Error('Not signed in');

        // 60s of slack so a token doesn't expire mid-request.
        if (Date.now() < this.tokens.expiresAt - 60_000) {
            return this.tokens.idToken;
        }

        if (!this.tokens.refreshToken) {
            await this.signOut();
            throw new Error('Session expired — please sign in again');
        }

        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: chatConfig.cognitoClientId,
            refresh_token: this.tokens.refreshToken,
        });
        const res = await fetch(`https://${chatConfig.cognitoDomain}/oauth2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        if (!res.ok) {
            await this.signOut();
            throw new Error('Session expired — please sign in again');
        }

        const json = await res.json();
        await this.storeTokens({
            idToken: json.id_token,
            accessToken: json.access_token,
            refreshToken: this.tokens.refreshToken, // Cognito doesn't rotate it here
            expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
        });
        return this.tokens!.idToken;
    }

    // --- API calls ------------------------------------------------------------

    /** Who is signed in, read from the stored ID token. Null when signed out. */
    getAccountInfo(): AccountInfo | null {
        return this.tokens ? accountInfoFromIdToken(this.tokens.idToken) : null;
    }

    /**
     * Permanently deletes the account and its usage data on the server, then
     * signs out locally. Throws (and stays signed in) if the server refuses,
     * so the user can retry. The server treats an already-deleted account as
     * success, so retrying after a partial failure is safe.
     */
    async deleteAccount(): Promise<void> {
        const token = await this.getValidIdToken();
        const res = await fetch(`${chatConfig.apiBaseUrl}/me`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`DELETE /me failed: ${res.status}`);
        await this.signOut();
    }

    async fetchQuota(): Promise<QuotaInfo> {
        const token = await this.getValidIdToken();
        const res = await fetch(`${chatConfig.apiBaseUrl}/me`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`GET /me failed: ${res.status}`);
        return (await res.json()) as QuotaInfo;
    }

    /**
     * Streams one chat turn in the given mode. Reads the NDJSON protocol
     * emitted by the chat Lambda and dispatches each event to the matching
     * handler.
     */
    async streamChat(
        messages: ChatTurn[],
        mode: ChatMode,
        handlers: StreamHandlers,
    ): Promise<void> {
        const token = await this.getValidIdToken();

        const res = await fetch(chatConfig.chatFunctionUrl, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ messages, mode }),
        });

        if (!res.ok || !res.body) {
            handlers.onError(`Request failed (${res.status})`);
            return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const handleLine = (line: string) => {
            if (!line.trim()) return;
            let event: any;
            try {
                event = JSON.parse(line);
            } catch {
                return;
            }
            switch (event.type) {
                case 'delta':
                    handlers.onDelta(event.text ?? '');
                    break;
                case 'done':
                    handlers.onDone(event.remaining ?? 0, event.resetAt ?? 0);
                    break;
                case 'quota_exceeded':
                    handlers.onQuotaExceeded(event.resetAt ?? 0);
                    break;
                case 'error':
                    handlers.onError(event.message ?? 'Unknown error');
                    break;
            }
        };

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let idx: number;
            while ((idx = buffer.indexOf('\n')) >= 0) {
                handleLine(buffer.slice(0, idx));
                buffer = buffer.slice(idx + 1);
            }
        }
        if (buffer.trim()) handleLine(buffer);
    }
}

/**
 * The mock is a type-only import cycle (MockChatService imports only types
 * from here), so it erases at compile time and costs nothing at runtime.
 */
export const chatService: ChatService | MockChatService = chatConfig.useMock
    ? new MockChatService()
    : new ChatService();
