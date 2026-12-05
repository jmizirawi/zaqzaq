<template>
  <Teleport to="body">
    <Transition name="dialog">
      <div v-if="isOpen" class="dialog-overlay" @click="close">
        <div class="dialog-content" @click.stop>
          <div class="dialog-header">
            <h3 class="dialog-title">{{ title }}</h3>
            <button @click="close" class="close-btn" :disabled="busy">
              <X :size="20" />
            </button>
          </div>
          <div class="dialog-body">
            <p class="dialog-message">{{ message }}</p>
          </div>

          <div class="dialog-footer">
            <button @click="close" class="btn-cancel" :disabled="busy">
              Cancel
            </button>
            <button @click="confirm" class="btn-confirm" :disabled="busy">
              {{ busy ? busyLabel ?? confirmLabel ?? 'Delete' : confirmLabel ?? 'Delete' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { watch, onUnmounted } from 'vue';
import { X } from 'lucide-vue-next';

const props = defineProps<{
  isOpen: boolean;
  title: string;
  message: string;
  /** Confirm button text. Defaults to "Delete". */
  confirmLabel?: string;
  /** While true, both buttons are disabled and the dialog can't be dismissed. */
  busy?: boolean;
  /** Confirm button text while busy, e.g. "Deleting…". */
  busyLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm'): void;
}>();

watch(() => props.isOpen, (newVal) => {
  if (newVal) {
    document.body.style.overflow = 'hidden';
  } else {
    document.body.style.overflow = '';
  }
});

onUnmounted(() => {
  document.body.style.overflow = '';
});

function close() {
  if (props.busy) return;
  emit('close');
}

function confirm() {
  emit('confirm');
}
</script>

<style scoped lang="scss">
@import '../styles/variables';
@import '../styles/mixins';

.btn-cancel {
  @include btn-secondary;
}

.btn-confirm {
  @include btn-primary;
}
</style>
