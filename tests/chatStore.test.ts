import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { chatService } from '../src/services/ChatService';
import { useChatStore } from '../src/stores/chatStore';

vi.mock('../src/services/ChatService', () => ({
    chatService: {
        initialize: vi.fn(),
        isSignedIn: vi.fn(() => true),
        onAuthChanged: vi.fn(),
        fetchQuota: vi.fn(async () => ({ limit: 20, used: 0, remaining: 20, resetAt: 0 })),
        streamChat: vi.fn(),
        signIn: vi.fn(),
        signOut: vi.fn(),
        deleteAccount: vi.fn(),
        getAccountInfo: vi.fn(() => ({ email: 'someone@example.com', provider: 'Google' })),
    },
}));

const streamChat = vi.mocked(chatService.streamChat);
const deleteAccount = vi.mocked(chatService.deleteAccount);

/** Each call streams `reply` back and finishes the turn. */
function replyWith(reply: string) {
    streamChat.mockImplementation(async (_messages, _mode, handlers) => {
        handlers.onDelta(reply);
        handlers.onDone(19, 0);
    });
}

async function signedInStore() {
    const store = useChatStore();
    await store.initialize();
    return store;
}

describe('chatStore translate toggle', () => {
    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
        vi.clearAllMocks();
        replyWith('ok');
    });

    it('is off by default and sends conversational turns with the full history', async () => {
        const store = await signedInStore();
        expect(store.translateOn).toBe(false);

        await store.sendMessage('first');
        await store.sendMessage('second');

        const [history, mode] = streamChat.mock.calls[1];
        expect(mode).toBe('ask');
        expect(history.map(t => t.content)).toEqual(['first', 'ok', 'second']);
    });

    it('sends a translation alone, without earlier turns', async () => {
        const store = await signedInStore();
        await store.sendMessage('earlier question');

        store.setTranslate(true);
        await store.sendMessage('How do you say thank you?');

        const [history, mode] = streamChat.mock.calls[1];
        expect(mode).toBe('translate');
        expect(history).toEqual([{ role: 'user', content: 'How do you say thank you?' }]);
    });

    it('keeps translations in the shared transcript, tagged, for later questions', async () => {
        const store = await signedInStore();
        store.setTranslate(true);
        replyWith('**شكرا**');
        await store.sendMessage('thank you');

        store.setTranslate(false);
        replyWith('It means thanks.');
        await store.sendMessage('what does that mean?');

        expect(store.messages.map(m => [m.role, m.translation])).toEqual([
            ['user', true],
            ['assistant', true],
            ['user', false],
            ['assistant', false],
        ]);
        const [history, mode] = streamChat.mock.calls[1];
        expect(mode).toBe('ask');
        expect(history.map(t => t.content)).toEqual([
            'thank you',
            '**شكرا**',
            'what does that mean?',
        ]);
    });

    it('streams the reply into the transcript as it arrives', async () => {
        const store = await signedInStore();
        streamChat.mockImplementation(async (_messages, _mode, handlers) => {
            handlers.onDelta('Hel');
            handlers.onDelta('lo');
            handlers.onDone(19, 0);
        });

        await store.sendMessage('hi');

        expect(store.messages[1].content).toBe('Hello');
    });

    it('leaves failed replies out of the history it sends', async () => {
        const store = await signedInStore();
        streamChat.mockImplementationOnce(async (_messages, _mode, handlers) => {
            handlers.onError('Request failed (500)');
        });
        await store.sendMessage('first');
        await store.sendMessage('second');

        const [history] = streamChat.mock.calls[1];
        expect(history.map(t => t.content)).toEqual(['first', 'second']);
    });

    it('remembers the toggle across launches', async () => {
        const store = await signedInStore();
        store.setTranslate(true);

        setActivePinia(createPinia());
        expect(useChatStore().translateOn).toBe(true);
    });
});

describe('chatStore account deletion', () => {
    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
        vi.clearAllMocks();
        replyWith('ok');
    });

    it('clears the conversation and quota once the server has deleted the account', async () => {
        const store = await signedInStore();
        await store.sendMessage('hi');
        deleteAccount.mockResolvedValueOnce(undefined);

        expect(await store.deleteAccount()).toBe(true);

        expect(deleteAccount).toHaveBeenCalledOnce();
        expect(store.messages).toEqual([]);
        expect(store.quota).toBeNull();
        expect(store.isDeletingAccount).toBe(false);
        expect(store.accountDeleted).toBe(true);
    });

    it('keeps everything and reports an error when deletion fails, so the user can retry', async () => {
        const store = await signedInStore();
        await store.sendMessage('hi');
        deleteAccount.mockRejectedValueOnce(new Error('DELETE /me failed: 500'));

        expect(await store.deleteAccount()).toBe(false);

        expect(store.messages).toHaveLength(2);
        expect(store.errorMessage).toMatch(/couldn't delete your account/i);
        expect(store.isDeletingAccount).toBe(false);
        expect(store.accountDeleted).toBe(false);
    });
});

describe('chatStore initialization and account details', () => {
    beforeEach(() => {
        localStorage.clear();
        setActivePinia(createPinia());
        vi.clearAllMocks();
    });

    it('initializes once, however many views ask', async () => {
        const store = useChatStore();
        await Promise.all([store.initialize(), store.initialize()]);
        await store.initialize();

        expect(chatService.onAuthChanged).toHaveBeenCalledOnce();
        expect(chatService.initialize).toHaveBeenCalledOnce();
    });

    it('exposes the signed-in account and clears it on sign-out', async () => {
        const store = useChatStore();
        await store.initialize();
        expect(store.account).toEqual({ email: 'someone@example.com', provider: 'Google' });

        const onAuthChanged = vi.mocked(chatService.onAuthChanged).mock.calls[0][0];
        vi.mocked(chatService.getAccountInfo).mockReturnValueOnce(null);
        onAuthChanged(false);

        expect(store.authState).toBe('signedOut');
        expect(store.account).toBeNull();
    });

    it('drops the "account deleted" notice when someone signs in again', async () => {
        const store = useChatStore();
        await store.initialize();
        vi.mocked(chatService.deleteAccount).mockResolvedValueOnce(undefined);
        await store.deleteAccount();
        expect(store.accountDeleted).toBe(true);

        vi.mocked(chatService.onAuthChanged).mock.calls[0][0](true);

        expect(store.accountDeleted).toBe(false);
    });
});
