<template>
  <div class="chat-view">
    <!-- Backend not configured (no .env yet) -->
    <div v-if="!configured" class="empty-state">
      <MessageCircle :size="48" class="empty-icon" />
      <h2>Chat isn't set up yet</h2>
      <p>
        The chat backend isn't configured for this build. See
        <code>server/README.md</code> to deploy it, then fill in
        <code>.env</code>.
      </p>
    </div>

    <!-- Signed out -->
    <div v-else-if="store.authState !== 'signedIn'" class="empty-state">
      <MessageCircle :size="48" class="empty-icon" />
      <h2>Chat</h2>
      <p>
        Ask for a translation, or anything about Colloquial Palestinian Arabic,
        and get a straight answer.
      </p>
      <p v-if="store.accountDeleted" class="deleted-notice" role="status">
        Your account has been deleted.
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
        <button
          v-if="store.messages.length"
          class="header-action"
          aria-label="Clear conversation"
          title="Clear conversation"
          @click="store.clearConversation()"
        >
          <Eraser :size="16" />
        </button>
        <!-- More menu: account and sign out. -->
        <div ref="moreMenu" class="more-menu">
          <button
            class="header-action"
            aria-label="More options"
            title="More options"
            aria-haspopup="menu"
            :aria-expanded="menuOpen"
            @click="menuOpen = !menuOpen"
          >
            <EllipsisVertical :size="18" />
          </button>
          <div v-if="menuOpen" class="menu-dropdown" role="menu">
            <button class="menu-item" role="menuitem" @click="goToAccount">
              <UserRound :size="16" aria-hidden="true" />
              Account
            </button>
            <button class="menu-item" role="menuitem" @click="signOut">
              <LogOut :size="16" aria-hidden="true" />
              Sign out
            </button>
          </div>
        </div>
      </div>

      <!-- Translate toggle: the whole row is the hit target. -->
      <button
        class="translate-toggle"
        :class="{ on: store.translateOn }"
        role="switch"
        :aria-checked="store.translateOn"
        @click="store.setTranslate(!store.translateOn)"
      >
        <span class="translate-label">Translate only</span>
        <span class="switch-track" aria-hidden="true">
          <span class="switch-thumb" />
        </span>
      </button>

      <div ref="messageList" class="messages">
        <!-- Empty conversation: what the tab does right now + starter prompts -->
        <div v-if="store.messages.length === 0" class="starter">
          <p class="starter-hint">{{ prompts.hint }}</p>
          <button
            v-for="prompt in prompts.starters"
            :key="prompt"
            class="starter-chip"
            dir="auto"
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
          You've used today's free messages.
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
          :placeholder="quotaExceeded ? 'Out of messages for today' : prompts.placeholder"
          :disabled="store.isStreaming || quotaExceeded"
          @keyup.enter="send(draft)"
          @focus="scrollToBottom"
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
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  EllipsisVertical,
  Eraser,
  LogOut,
  MessageCircle,
  SendHorizontal,
  UserRound,
} from 'lucide-vue-next';
import { useRouter } from 'vue-router';
import { useChatStore } from '../stores/chatStore';
import { isChatConfigured } from '../config';
import ChatBubble from '../components/ChatBubble.vue';

const store = useChatStore();
const configured = isChatConfigured();

const draft = ref('');
const router = useRouter();

// --- More menu ---
const menuOpen = ref(false);
const moreMenu = ref<HTMLElement | null>(null);

function goToAccount() {
  menuOpen.value = false;
  router.push('/chat/account');
}

async function signOut() {
  menuOpen.value = false;
  await store.signOut();
}

// Any press outside the menu, or Escape, closes it.
function handlePointerDown(event: PointerEvent) {
  if (menuOpen.value && !moreMenu.value?.contains(event.target as Node)) {
    menuOpen.value = false;
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') menuOpen.value = false;
}
const messageList = ref<HTMLElement | null>(null);

/** Copy that frames the input for whichever way the Translate toggle is set. */
const PROMPTS = {
  ask: {
    hint: 'Ask anything about the language or the culture behind it:',
    placeholder: 'Ask a question • اسأل سؤال',
    starters: [
      'What is the difference between بدي and بحب؟',
      'How do people greet each other in the morning?',
      'When would I use يعني in a sentence?',
    ],
  },
  translate: {
    hint: 'Type anything to translate it exactly — Arabic into English, any other language into Palestinian Arabic:',
    placeholder: 'Type text to translate • اكتب نص للترجمة',
    starters: ['I miss you', '¿Dónde está el mercado?', 'شو بتحب تاكل؟'],
  },
};

const prompts = computed(() => (store.translateOn ? PROMPTS.translate : PROMPTS.ask));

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

// The keyboard opening shortens the message list; re-pin it so the newest
// message stays visible right above the input.
function handleViewportResize() {
  scrollToBottom();
}

onMounted(() => {
  if (configured) {
    store.initialize().catch(err => console.error('Chat init failed:', err));
  }
  window.visualViewport?.addEventListener('resize', handleViewportResize);
  document.addEventListener('pointerdown', handlePointerDown);
  document.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
  window.visualViewport?.removeEventListener('resize', handleViewportResize);
  document.removeEventListener('pointerdown', handlePointerDown);
  document.removeEventListener('keydown', handleKeydown);
});
</script>

<style scoped lang="scss">
@import '../styles/variables';

.chat-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  // No TopBar on this tab, so clear the OS status bar / display cutout here.
  padding-top: max(env(safe-area-inset-top), var(--android-inset-top, 0px));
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
}

.header-action {
  background: none;
  border: none;
  color: $color-fg-secondary;
  cursor: pointer;
  padding: $spacing-xs;
  display: flex;
  align-items: center;

  &:hover:not(:disabled) {
    color: $color-fg-primary;
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

// --- Account deletion ---

.deleted-notice {
  color: $color-fg-primary;
  font-weight: $font-weight-bold;
}

// --- More menu ---

.more-menu {
  position: relative;
}

.menu-dropdown {
  position: absolute;
  top: calc(100% + #{$spacing-xs});
  right: 0;
  z-index: 50;
  min-width: 11rem;
  padding: $spacing-xs 0;
  border-radius: $radius-md;
  background-color: $color-bg-input;
  box-shadow: $shadow-md;
}

.menu-item {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  width: 100%;
  padding: $spacing-sm $spacing-md;
  border: none;
  background: none;
  color: $color-fg-primary;
  font-size: $font-size-base;
  text-align: left;
  cursor: pointer;

  &:hover {
    background-color: $color-bg-secondary;
  }
}

// --- Translate toggle ---

.translate-toggle {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  width: 100%;
  margin-bottom: $spacing-sm;
  padding: $spacing-sm $spacing-md;
  border: none;
  border-radius: $radius-md;
  background-color: $color-bg-secondary;
  color: $color-fg-secondary;
  text-align: left;
  cursor: pointer;
  transition: color 0.2s;

  &.on {
    color: $color-fg-primary;
  }
}

.translate-label {
  flex: 1;
  font-size: $font-size-base;
  font-weight: $font-weight-bold;
}

$track-width: 44px;
$track-height: 26px;
$thumb-gap: 3px;

.switch-track {
  position: relative;
  flex: 0 0 auto;
  width: $track-width;
  height: $track-height;
  border-radius: $radius-full;
  background-color: $color-border;
  transition: background-color 0.2s;

  .on & {
    background-color: $color-bg-accent-primary;
  }
}

.switch-thumb {
  position: absolute;
  top: $thumb-gap;
  left: $thumb-gap;
  width: $track-height - 2 * $thumb-gap;
  height: $track-height - 2 * $thumb-gap;
  border-radius: $radius-full;
  background-color: $color-bg-input;
  box-shadow: $shadow-sm;
  transition: transform 0.2s ease;

  .on & {
    transform: translateX($track-width - $track-height);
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
  // Breathing room against the keyboard, which sits directly below the input
  // once the bottom nav hides.
  padding-bottom: $spacing-xs;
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
