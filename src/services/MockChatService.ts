import type {
    ChatMode,
    ChatTurn,
    IdentityProvider,
    QuotaInfo,
    StreamHandlers,
} from './ChatService';
import type { AccountInfo } from '../utils/jwt';

/**
 * Dev-only stand-in for {@link ChatService}, enabled with VITE_CHAT_MOCK=true.
 *
 * It exists so the chat tab can be exercised on a simulator without deploying
 * the AWS stack: signing in is instant, quota is bookkept in localStorage, and
 * replies are canned text streamed word by word — shaped per mode, so Translate
 * gets output in the strict layout the real prompt produces. Same public surface
 * as the real service, so the store and views don't know the difference.
 *
 * Guarded by import.meta.env.DEV in config.ts — a release build ignores the
 * flag entirely, so this auth bypass can never reach users.
 *
 * Send one of the slash commands in MOCK_COMMANDS to drive the error and
 * quota-exceeded states that are otherwise hard to reach by hand.
 */

const SIGNED_IN_KEY = 'chat_mock_signed_in';
const USED_KEY = 'chat_mock_quota_used';

const MOCK_LIMIT = 20;

/** Typed into the composer to force a given stream outcome. */
export const MOCK_COMMANDS = {
    '/error': 'Stream fails mid-turn with an error event.',
    '/quota': 'Stream returns quota_exceeded instead of a reply.',
    '/slow': 'Reply streams at ~5x the normal delay.',
    '/long': 'Reply is several paragraphs, for scroll and layout testing.',
} as const;

const ASK_REPLIES = [
    '**مرحبا** (*marhaba*) is the everyday hello — safe with anyone, any time of day. **أهلين** (*ahlein*) is warmer and a bit more familiar, the one you\'d use with a friend.',
    'Both mean "how are you", but they\'re addressed differently: **كيفك؟** (*kiifak?*) to a man, **كيفِك؟** (*kiifik?*) to a woman. The fusha كيف حالك (*kayfa haaluk*) isn\'t something you\'d hear in conversation.',
    '**شكرا** (*shukran*) covers thanks in almost any situation. The usual reply is **عفوا** (*afwan*), or **ولا يهمك** (*wala yhimmak*) — closer to "don\'t mention it".',
    '**بدي** (*biddi*) is "I want" and **بحب** (*bahebb*) is "I like" or "I love". So بدي قهوة (*biddi ahwe*) is "I want a coffee", while بحب القهوة (*bahebb el-ahwe*) is "I love coffee" in general.',
];

// Shaped like the strict Translate output, so the layout can be checked.
const TRANSLATE_REPLIES = [
    '**وحشتني كتير**\n\n*wa7ashtni kteer*\n\n- Addressed to a man. To a woman it\'s the same phrase — the difference lives in the reply, not here.\n- Literally "you made me miss you", which is why the grammar looks backwards to an English ear.',
    '**بدي روح عالبيت**\n\n*biddi ruu7 3al-beet*\n\n- Casual. In writing you\'d see بدي أروح على البيت spelled out in full.\n- **رايح عالبيت** (*raaye7 3al-beet*) if you\'re already on your way rather than just wanting to go.',
    '**What do you like to eat?**\n\n- Casual, addressed to a man; to a woman it would be شو بتحبي تاكلي (*shu bit7ibbi taakli*).\n- Asked at the start of a meal it means "what would you like", not "what are your tastes".',
];

const LONG_REPLY = ASK_REPLIES.join('\n\n') +
    '\n\n**يلا** (*yalla*) is the one you\'ll hear most. It hurries someone along, signals you\'re leaving, or just fills the end of a conversation — there\'s no single English word that does all three.';

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function tomorrow(): number {
    return Date.now() + 24 * 60 * 60 * 1000;
}

export class MockChatService {
    private signedIn = false;
    private authChangedCallbacks: Array<(signedIn: boolean) => void> = [];
    private initialized = false;
    private replyIndex: Record<ChatMode, number> = { ask: 0, translate: 0 };

    onAuthChanged(cb: (signedIn: boolean) => void) {
        this.authChangedCallbacks.push(cb);
    }

    private notifyAuthChanged() {
        for (const cb of this.authChangedCallbacks) cb(this.signedIn);
    }

    isSignedIn(): boolean {
        return this.signedIn;
    }

    async initialize(): Promise<void> {
        if (this.initialized) return;
        this.initialized = true;
        // Persisted so a hot reload doesn't sign you out mid-test.
        this.signedIn = localStorage.getItem(SIGNED_IN_KEY) === 'true';
        console.info('[chat] mock mode active — no AWS backend in use');
    }

    async signIn(_provider?: IdentityProvider): Promise<void> {
        await sleep(300); // so the UI's pending state is visible
        this.signedIn = true;
        localStorage.setItem(SIGNED_IN_KEY, 'true');
        this.notifyAuthChanged();
    }

    async signOut(): Promise<void> {
        this.signedIn = false;
        localStorage.removeItem(SIGNED_IN_KEY);
        this.notifyAuthChanged();
    }

    getAccountInfo(): AccountInfo | null {
        return this.signedIn ? { email: 'mock.user@example.com', provider: 'Google' } : null;
    }

    async deleteAccount(): Promise<void> {
        await sleep(600); // so the UI's pending state is visible
        localStorage.removeItem(USED_KEY);
        await this.signOut();
    }

    private used(): number {
        return Number(localStorage.getItem(USED_KEY) ?? 0);
    }

    async fetchQuota(): Promise<QuotaInfo> {
        if (!this.signedIn) throw new Error('Not signed in');
        const used = this.used();
        return {
            plan: 'mock',
            limit: MOCK_LIMIT,
            used,
            remaining: Math.max(0, MOCK_LIMIT - used),
            resetAt: tomorrow(),
        };
    }

    async streamChat(
        messages: ChatTurn[],
        mode: ChatMode,
        handlers: StreamHandlers,
    ): Promise<void> {
        if (!this.signedIn) throw new Error('Not signed in');

        const last = messages.filter(m => m.role === 'user').pop();
        const command = last?.content.trim().toLowerCase() ?? '';

        await sleep(400); // pretend latency, so the typing indicator shows

        if (command === '/error') {
            handlers.onError('Mock error: the model provider is unavailable.');
            return;
        }

        const used = this.used();
        if (command === '/quota' || used >= MOCK_LIMIT) {
            handlers.onQuotaExceeded(tomorrow());
            return;
        }

        const replies = mode === 'translate' ? TRANSLATE_REPLIES : ASK_REPLIES;
        const text =
            command === '/long' ? LONG_REPLY : replies[this.replyIndex[mode]++ % replies.length];
        const delay = command === '/slow' ? 150 : 30;

        // Split on whitespace but keep it, so deltas reassemble exactly.
        for (const chunk of text.split(/(\s+)/)) {
            if (!chunk) continue;
            handlers.onDelta(chunk);
            await sleep(delay);
        }

        const nowUsed = used + 1;
        localStorage.setItem(USED_KEY, String(nowUsed));
        handlers.onDone(Math.max(0, MOCK_LIMIT - nowUsed), tomorrow());
    }
}
