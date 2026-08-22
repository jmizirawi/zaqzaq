import { defineStore } from 'pinia';
import { ref } from 'vue';
import { chatService, type IdentityProvider, type QuotaInfo } from '../services/ChatService';

export interface ChatMessage {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    error?: boolean;
}

export const useChatStore = defineStore('chat', () => {
    // State
    const messages = ref<ChatMessage[]>([]);
    const isStreaming = ref(false);
    const quota = ref<QuotaInfo | null>(null);
    const quotaExceededUntil = ref<number | null>(null);
    const authState = ref<'unknown' | 'signedOut' | 'signedIn'>('unknown');
    const errorMessage = ref<string | null>(null);

    let nextId = 1;

    // Actions
    async function initialize() {
        chatService.onAuthChanged(signedIn => {
            authState.value = signedIn ? 'signedIn' : 'signedOut';
            if (signedIn) {
                loadQuota();
            } else {
                quota.value = null;
            }
        });
        await chatService.initialize();
        authState.value = chatService.isSignedIn() ? 'signedIn' : 'signedOut';
        if (chatService.isSignedIn()) {
            await loadQuota();
        }
    }

    async function loadQuota() {
        try {
            quota.value = await chatService.fetchQuota();
            if (quota.value.remaining > 0) {
                quotaExceededUntil.value = null;
            }
        } catch (error) {
            console.error('Failed to load quota:', error);
        }
    }

    async function sendMessage(text: string) {
        const trimmed = text.trim();
        if (!trimmed || isStreaming.value || authState.value !== 'signedIn') return;

        errorMessage.value = null;
        messages.value.push({ id: nextId++, role: 'user', content: trimmed });

        // History sent to the server: plain role/content turns.
        const history = messages.value.map(m => ({ role: m.role, content: m.content }));

        const reply: ChatMessage = { id: nextId++, role: 'assistant', content: '' };
        messages.value.push(reply);
        isStreaming.value = true;

        try {
            await chatService.streamChat(history, {
                onDelta(delta) {
                    reply.content += delta;
                },
                onDone(remaining, resetAt) {
                    if (quota.value) {
                        quota.value = {
                            ...quota.value,
                            remaining,
                            used: quota.value.limit - remaining,
                            resetAt,
                        };
                    }
                },
                onQuotaExceeded(resetAt) {
                    quotaExceededUntil.value = resetAt;
                    if (quota.value) quota.value = { ...quota.value, remaining: 0 };
                    // Drop the empty assistant bubble; the view shows a notice.
                    messages.value = messages.value.filter(m => m.id !== reply.id);
                },
                onError(message) {
                    if (!reply.content) {
                        reply.content = message;
                        reply.error = true;
                    } else {
                        errorMessage.value = message;
                    }
                },
            });
        } catch (error) {
            console.error('sendMessage failed:', error);
            reply.content = error instanceof Error ? error.message : 'Something went wrong.';
            reply.error = true;
        } finally {
            isStreaming.value = false;
        }
    }

    async function signIn(provider?: IdentityProvider) {
        errorMessage.value = null;
        try {
            await chatService.signIn(provider);
        } catch (error) {
            console.error('Sign-in failed:', error);
            errorMessage.value = 'Could not open the sign-in page.';
        }
    }

    async function signOut() {
        await chatService.signOut();
        messages.value = [];
        quotaExceededUntil.value = null;
    }

    function clearConversation() {
        messages.value = [];
        errorMessage.value = null;
    }

    return {
        // State
        messages,
        isStreaming,
        quota,
        quotaExceededUntil,
        authState,
        errorMessage,

        // Actions
        initialize,
        loadQuota,
        sendMessage,
        signIn,
        signOut,
        clearConversation,
    };
});
