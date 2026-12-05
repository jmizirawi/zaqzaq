import { defineStore } from 'pinia';
import { ref } from 'vue';
import {
    chatService,
    type ChatTurn,
    type IdentityProvider,
    type QuotaInfo,
} from '../services/ChatService';

const TRANSLATE_KEY = 'chat_translate_on';

export interface ChatMessage {
    id: number;
    role: 'user' | 'assistant';
    content: string;
    error?: boolean;
    /** Sent with the Translate toggle on (user turn) or answering one (reply). */
    translation?: boolean;
}

export const useChatStore = defineStore('chat', () => {
    // State
    /**
     * The Translate toggle. On: each message is translated exactly as typed.
     * Off: a normal conversation. Remembered across launches, since people
     * tend to use the tab mostly one way.
     */
    const translateOn = ref(localStorage.getItem(TRANSLATE_KEY) === 'true');
    /**
     * One conversation for both: translations stay in it, so a follow-up
     * question can refer back to one ("what does the second word mean?").
     */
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

    function setTranslate(on: boolean) {
        translateOn.value = on;
        localStorage.setItem(TRANSLATE_KEY, String(on));
    }

    async function sendMessage(text: string) {
        const trimmed = text.trim();
        if (!trimmed || isStreaming.value || authState.value !== 'signedIn') return;

        // Read once, so flipping the toggle mid-stream can't change this turn.
        const translation = translateOn.value;

        errorMessage.value = null;
        messages.value.push({ id: nextId++, role: 'user', content: trimmed, translation });

        // A translation is of exactly this message, so it goes alone: earlier
        // turns would only tempt the model to answer instead of translate. A
        // conversational turn gets the whole transcript, translations included,
        // so questions about an earlier translation have it in context. Failed
        // replies are UI-only and never sent back.
        const history: ChatTurn[] = translation
            ? [{ role: 'user', content: trimmed }]
            : messages.value
                  .filter(m => !m.error)
                  .map(m => ({ role: m.role, content: m.content }));

        messages.value.push({ id: nextId++, role: 'assistant', content: '', translation });
        // Mutate through the reactive proxy, so streamed text re-renders.
        const reply = messages.value[messages.value.length - 1];
        isStreaming.value = true;

        try {
            await chatService.streamChat(history, translation ? 'translate' : 'ask', {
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
        translateOn,
        messages,
        isStreaming,
        quota,
        quotaExceededUntil,
        authState,
        errorMessage,

        // Actions
        initialize,
        loadQuota,
        setTranslate,
        sendMessage,
        signIn,
        signOut,
        clearConversation,
    };
});
