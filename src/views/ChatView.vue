<template>
  <div class="chat-view">
    <!-- Backend not configured (no .env yet) -->
    <div v-if="!configured" class="empty-state">
      <MessageCircle :size="48" class="empty-icon" />
      <h2>Sido isn't home yet</h2>
      <p>
        The chat backend isn't configured for this build. See
        <code>server/README.md</code> to deploy it, then fill in
        <code>.env</code>.
      </p>
    </div>

    <!-- Signed out -->
    <div v-else-if="store.authState !== 'signedIn'" class="empty-state">
      <MessageCircle :size="48" class="empty-icon" />
      <h2>Chat with Sido</h2>
      <p>
        Your sarcastic Palestinian grandfather. Ask him anything about
        Palestinian Arabic — he'll tease you, then actually help.
      </p>
      <div class="sign-in-buttons" v-if="store.authState === 'signedOut'">
        <button class="sign-in-button" @click="store.signIn('Google')">
          Continue with Google
        </button>
        <button class="sign-in-button" @click="store.signIn('SignInWithApple')">
          Continue with Apple
        </button>
      </div>
      <p v-if="store.errorMessage" class="error-text">{{ store.errorMessage }}</p>
    </div>

    <!-- Signed in: the chat -->
    <template v-else>
      <div class="chat-header">
        <span v-if="store.quota" class="quota-chip">
          {{ store.quota.remaining }} free {{ store.quota.remaining === 1 ? 'message' : 'messages' }} left today
        </span>
        <button v-if="store.messages.length" class="header-action" @click="store.clearConversation()">
          <Eraser :size="16" />
        </button>
        <button class="header-action" @click="store.signOut()">
          <LogOut :size="16" />
        </button>
      </div>

      <div ref="messageList" class="messages">
        <!-- Empty conversation: intro + starter prompts -->
        <div v-if="store.messages.length === 0" class="starter">
          <p class="starter-hint">اهلين يا حبيبي — try one of these:</p>
          <button
            v-for="prompt in starterPrompts"
            :key="prompt"
            class="starter-chip"
            @click="send(prompt)"
          >
            {{ prompt }}
          </button>
        </div>

        <ChatBubble
          v-for="message in store.messages"
          :key="message.id"
          :message="message"
          :streaming="store.isStreaming"
        />

        <div v-if="quotaExceeded" class="quota-notice">
          Sido needs a nap — you've used today's free messages.
          <span v-if="resetsIn">Come back in {{ resetsIn }}.</span>
        </div>
        <p v-if="store.errorMessage" class="error-text">{{ store.errorMessage }}</p>
      </div>

      <div class="input-row">
        <input
          v-model="draft"
          class="chat-input"
          dir="auto"
          type="text"
          enterkeyhint="send"
          :placeholder="quotaExceeded ? 'Out of messages for today' : 'Ask Sido • اسأل سيدو'"
          :disabled="store.isStreaming || quotaExceeded"
          @keyup.enter="send(draft)"
        />
        <button
          class="send-button"
          :disabled="!draft.trim() || store.isStreaming || quotaExceeded"
          @click="send(draft)"
        >
          <SendHorizontal :size="20" />
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { Eraser, LogOut, MessageCircle, SendHorizontal } from 'lucide-vue-next';
import { useChatStore } from '../stores/chatStore';
import { isChatConfigured } from '../config';
import ChatBubble from '../components/ChatBubble.vue';

const store = useChatStore();
const configured = isChatConfigured();

const draft = ref('');
const messageList = ref<HTMLElement | null>(null);

const starterPrompts = [
  'How do I say "I miss you" in Palestinian Arabic?',
  'Translate: شو بتحب تاكل؟',
  'Teach me a word my teta would use',
];

const quotaExceeded = computed(
  () =>
    store.quotaExceededUntil !== null ||
    (store.quota !== null && store.quota.remaining <= 0),
);

const resetsIn = computed(() => {
  const resetAt = store.quotaExceededUntil ?? store.quota?.resetAt;
  if (!resetAt) return '';
  const ms = resetAt - Date.now();
  if (ms <= 0) return '';
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.ceil((ms % 3_600_000) / 60_000);
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
});

async function send(text: string) {
  if (!text.trim() || store.isStreaming || quotaExceeded.value) return;
  draft.value = '';
  await store.sendMessage(text);
}

function scrollToBottom() {
  nextTick(() => {
    messageList.value?.scrollTo({ top: messageList.value.scrollHeight });
  });
}

// Follow the stream: any growth in the conversation pins the scroll to bottom.
watch(
  () => store.messages.map(m => m.content.length).join(','),
  scrollToBottom,
);

onMounted(() => {
  if (configured) {
    store.initialize().catch(err => console.error('Chat init failed:', err));
  }
});
</script>

<style scoped lang="scss">
@import '../styles/variables';

.chat-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

// --- Empty / signed-out states ---

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: $spacing-md;
  padding: $spacing-xl;
  color: $color-fg-secondary;

  h2 {
    color: $color-fg-primary;
    font-size: $font-size-xl;
  }

  p {
    max-width: 28rem;
    line-height: 1.6;
  }
}

.empty-icon {
  color: $color-fg-accent-primary;
}

.sign-in-buttons {
  display: flex;
  flex-direction: column;
  gap: $spacing-sm;
  width: 100%;
  max-width: 18rem;
}

.sign-in-button {
  padding: $spacing-sm $spacing-lg;
  border: none;
  border-radius: $radius-full;
  background-color: $color-bg-accent-primary;
  color: $color-fg-on-color;
  font-size: $font-size-base;
  font-weight: $font-weight-bold;
  cursor: pointer;
  transition: filter 0.2s;

  &:hover {
    filter: brightness(1.1);
  }
}

// --- Chat ---

.chat-header {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: $spacing-sm;
  padding-bottom: $spacing-sm;
}

.quota-chip {
  margin-right: auto;
  font-size: $font-size-sm;
  color: $color-fg-secondary;
  background-color: $color-bg-secondary;
  padding: $spacing-xs $spacing-sm;
  border-radius: $radius-full;
}

.header-action {
  background: none;
  border: none;
  color: $color-fg-secondary;
  cursor: pointer;
  padding: $spacing-xs;
  display: flex;
  align-items: center;

  &:hover {
    color: $color-fg-primary;
  }
}

.messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding-bottom: $spacing-sm;
}

.starter {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $spacing-sm;
  padding: $spacing-md 0;
}

.starter-hint {
  color: $color-fg-secondary;
  font-size: $font-size-sm;
}

.starter-chip {
  padding: $spacing-sm $spacing-md;
  border: 1px solid $color-border;
  border-radius: $radius-full;
  background-color: $color-bg-input;
  color: $color-fg-primary;
  font-size: $font-size-sm;
  cursor: pointer;
  text-align: left;
  transition: filter 0.2s;

  &:hover {
    filter: brightness(0.97);
  }
}

.quota-notice {
  margin: $spacing-sm 0;
  padding: $spacing-sm $spacing-md;
  border-radius: $radius-md;
  background-color: $color-bg-secondary;
  color: $color-fg-secondary;
  font-size: $font-size-sm;
  text-align: center;
}

.error-text {
  color: $color-fg-accent-primary;
  font-size: $font-size-sm;
  text-align: center;
  margin-top: $spacing-sm;
}

// --- Input row (modeled on SearchBar's pill input) ---

.input-row {
  display: flex;
  gap: $spacing-sm;
  padding-top: $spacing-sm;
  flex: 0 0 auto;
}

.chat-input {
  flex: 1;
  padding: $spacing-sm $spacing-md;
  font-size: $font-size-base;
  border-radius: $radius-full;
  border: none;
  background-color: $color-bg-input;
  color: $color-fg-primary;
  outline: none;
  box-shadow: $shadow-md;

  &::placeholder {
    color: $color-fg-secondary;
  }

  &:disabled {
    opacity: 0.6;
  }
}

.send-button {
  width: 44px;
  height: 44px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: $radius-full;
  background-color: $color-bg-accent-primary;
  color: $color-fg-on-color;
  cursor: pointer;
  transition: filter 0.2s;

  &:hover:not(:disabled) {
    filter: brightness(1.1);
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}
</style>
