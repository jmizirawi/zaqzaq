<template>
  <div class="bubble-row" :class="message.role">
    <div class="bubble" :class="{ error: message.error }" dir="auto">
      <template v-if="showTyping">
        <span class="typing">
          <span class="dot" /><span class="dot" /><span class="dot" />
        </span>
      </template>
      <template v-else>{{ message.content }}</template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { ChatMessage } from '../stores/chatStore';

const props = defineProps<{
  message: ChatMessage;
  streaming?: boolean;
}>();

// Sido is "thinking": assistant bubble, nothing streamed in yet.
const showTyping = computed(
  () => props.streaming && props.message.role === 'assistant' && !props.message.content,
);
</script>

<style scoped lang="scss">
@import '../styles/variables';

.bubble-row {
  display: flex;
  margin-bottom: $spacing-sm;

  &.user {
    justify-content: flex-end;
  }

  &.assistant {
    justify-content: flex-start;
  }
}

.bubble {
  max-width: 85%;
  padding: $spacing-sm $spacing-md;
  border-radius: $radius-lg;
  font-size: $font-size-base;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;

  .user & {
    background-color: $color-bg-accent-primary;
    color: $color-fg-on-color;
    border-bottom-right-radius: $radius-sm;
  }

  .assistant & {
    background-color: $color-bg-secondary;
    color: $color-fg-primary;
    border-bottom-left-radius: $radius-sm;
  }

  &.error {
    background-color: transparent;
    border: 1px solid $color-border;
    color: $color-fg-secondary;
    font-style: italic;
  }
}

.typing {
  display: inline-flex;
  gap: 4px;
  padding: 4px 0;

  .dot {
    width: 6px;
    height: 6px;
    border-radius: $radius-full;
    background-color: $color-fg-secondary;
    animation: pulse 1.2s ease-in-out infinite;

    &:nth-child(2) {
      animation-delay: 0.2s;
    }

    &:nth-child(3) {
      animation-delay: 0.4s;
    }
  }
}

@keyframes pulse {
  0%,
  60%,
  100% {
    opacity: 0.3;
    transform: translateY(0);
  }
  30% {
    opacity: 1;
    transform: translateY(-3px);
  }
}
</style>
