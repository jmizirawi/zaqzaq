<template>
  <div class="account-view">
    <section class="account-card" aria-label="Account details">
      <div class="account-row">
        <span class="row-label">Email</span>
        <span class="row-value" dir="auto">{{ store.account?.email ?? 'Not available' }}</span>
      </div>
      <div class="account-row">
        <span class="row-label">Signed in with</span>
        <span class="row-value">{{ store.account?.provider ?? 'Unknown' }}</span>
      </div>
      <div class="account-row">
        <span class="row-label">Messages left today</span>
        <span class="row-value">
          {{ store.quota ? `${store.quota.remaining} of ${store.quota.limit}` : '—' }}
        </span>
      </div>
    </section>

    <div class="account-actions">
      <button
        class="sign-out-button"
        :disabled="store.isDeletingAccount"
        @click="signOut"
      >
        Sign out
      </button>
      <button
        class="delete-button"
        :disabled="store.isDeletingAccount"
        @click="openDeleteDialog"
      >
        Delete account
      </button>
      <p v-if="store.errorMessage" class="error-text" role="alert">{{ store.errorMessage }}</p>
    </div>

    <ConfirmDialog
      :is-open="confirmingDelete"
      title="Delete your account?"
      message="This permanently deletes your chat account and its usage history. Your saved words and collections stay on this device. This can't be undone."
      confirm-label="Delete account"
      busy-label="Deleting…"
      :busy="store.isDeletingAccount"
      @close="confirmingDelete = false"
      @confirm="confirmDelete"
    />
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useChatStore } from '../stores/chatStore';
import { isChatConfigured } from '../config';
import ConfirmDialog from '../components/ConfirmDialog.vue';

const store = useChatStore();
const router = useRouter();
const confirmingDelete = ref(false);

function backToChat() {
  router.replace('/chat');
}

function openDeleteDialog() {
  store.errorMessage = null;
  confirmingDelete.value = true;
}

async function signOut() {
  await store.signOut();
}

async function confirmDelete() {
  const deleted = await store.deleteAccount();
  // On failure the store sets errorMessage, shown under the buttons.
  confirmingDelete.value = false;
  if (deleted) backToChat();
}

// This page only makes sense signed in. Covers signing out here, and opening
// the page directly while signed out (or with chat not configured).
watch(
  () => store.authState,
  state => {
    if (state === 'signedOut') backToChat();
  },
);

onMounted(async () => {
  if (!isChatConfigured()) return backToChat();
  store.errorMessage = null;
  try {
    await store.initialize();
  } catch (err) {
    console.error('Chat init failed:', err);
  }
  if (store.authState !== 'signedIn') backToChat();
});
</script>

<style scoped lang="scss">
@import '../styles/variables';
@import '../styles/mixins';

.account-view {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
  padding: $spacing-md 0;
}

.account-card {
  border-radius: $radius-md;
  background-color: $color-bg-secondary;
}

.account-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: $spacing-md;
  padding: $spacing-sm $spacing-md;

  & + & {
    border-top: 1px solid $color-border;
  }
}

.row-label {
  flex: 0 0 auto;
  color: $color-fg-secondary;
  font-size: $font-size-sm;
}

.row-value {
  min-width: 0;
  color: $color-fg-primary;
  text-align: right;
  overflow-wrap: anywhere;
}

.account-actions {
  display: flex;
  flex-direction: column;
  gap: $spacing-sm;
}

.sign-out-button {
  @include btn-secondary;
}

// Destructive, but secondary to signing out: outlined in the accent colour
// rather than filled, so it doesn't read as the page's main action.
.delete-button {
  @include btn-base;
  background-color: transparent;
  border: 1px solid $color-fg-accent-primary;
  color: $color-fg-accent-primary;

  &:hover:not(:disabled) {
    filter: brightness(0.9);
  }
}

.error-text {
  color: $color-fg-accent-primary;
  font-size: $font-size-sm;
  text-align: center;
}
</style>
