import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
    chatService,
    type ChatMode,
    type IdentityProvider,
    type QuotaInfo,
} from '../services/ChatService';

export interface ChatMessage {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    error?: boolean;
}

export const useChatStore = defineStore('chat', () => {
    // State
    const mode = ref<ChatMode>('ask');
    /**
     * One transcript per mode. Ask and Translate answer to different prompts,
     * so keeping them apart means switching tabs never feeds a strict
     * translation into a conversational follow-up, or vice versa.
     */
    const transcripts = ref<Record<ChatMode, ChatMessage[]>>({ ask: [], translate: [] });
    const messages = computed(() => transcripts.value[mode.value]);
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

    function setMode(next: ChatMode) {
        if (isStreaming.value) return;
        mode.value = next;
        errorMessage.value = null;
    }

    async function sendMessage(text: string) {
        const trimmed = text.trim();
        if (!trimmed || isStreaming.value || authState.value !== 'signedIn') return;

        // Pinned for the whole turn so the reply lands in the transcript it was
        // asked in, whatever the UI does while it streams.
        const turnMode = mode.value;
        const transcript = transcripts.value[turnMode];

        errorMessage.value = null;
        transcript.push({ id: nextId++, role: 'user', content: trimmed });

        // History sent to the server: plain role/content turns.
        const history = transcript.map(m => ({ role: m.role, content: m.content }));

        const reply: ChatMessage = { id: nextId++, role: 'assistant', content: '' };
        transcript.push(reply);
        isStreaming.value = true;

        try {
            await chatService.streamChat(history, turnMode, {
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
                    transcripts.value[turnMode] = transcripts.value[turnMode].filter(
                        m => m.id !== reply.id,
                    );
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
        transcripts.value = { ask: [], translate: [] };
        quotaExceededUntil.value = null;
    }

    /** Clears the active mode's transcript; the other mode's is left alone. */
    function clearConversation() {
        transcripts.value[mode.value] = [];
        errorMessage.value = null;
    }

    return {
        // State
        mode,
        messages,
        isStreaming,
        quota,
        quotaExceededUntil,
        authState,
        errorMessage,

        // Actions
        initialize,
        loadQuota,
        setMode,
        sendMessage,
        signIn,
        signOut,
        clearConversation,
    };
});
