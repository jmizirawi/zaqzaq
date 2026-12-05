<template>
  <div class="bubble-row" :class="message.role">
    <!--
      Messages read left-to-right even when they contain Arabic: replies mix
      English explanation with Arabic examples, and the bidi algorithm still
      lays out each Arabic run right-to-left inside the LTR paragraph.
    -->
    <div class="bubble-stack">
      <!-- Marks what was sent with the Translate toggle on. -->
      <span v-if="message.role === 'user' && message.translation" class="bubble-tag">
        <Languages :size="12" aria-hidden="true" />
        Translate
      </span>
      <div class="bubble" :class="{ error: message.error }" dir="ltr">
        <template v-if="showTyping">
          <span class="typing">
            <span class="dot" /><span class="dot" /><span class="dot" />
          </span>
        </template>
        <!-- Assistant replies are Markdown; the user's own text never is. -->
        <div v-else-if="message.role === 'assistant'" class="markdown" @click="onClick" v-html="html" />
        <template v-else>{{ message.content }}</template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Languages } from 'lucide-vue-next';
import type { ChatMessage } from '../stores/chatStore';
import { renderMarkdown } from '../utils/markdown';

const props = defineProps<{
  message: ChatMessage;
  streaming?: boolean;
}>();

// Waiting on the reply: assistant bubble, nothing streamed in yet.
const showTyping = computed(
  () => props.streaming && props.message.role === 'assistant' && !props.message.content,
);

const html = computed(() => renderMarkdown(props.message.content));

// Links live in rendered HTML, so there's no component to bind a handler to.
function onClick(event: MouseEvent) {
  const anchor = (event.target as HTMLElement).closest('a');
  if (!anchor) return;
  event.preventDefault();
  openUrl(anchor.href);
}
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

.bubble-stack {
  display: flex;
  flex-direction: column;
  max-width: 85%;

  .user & {
    align-items: flex-end;
  }

  .assistant & {
    align-items: flex-start;
  }
}

.bubble-tag {
  display: inline-flex;
  align-items: center;
  gap: $spacing-xs;
  margin-bottom: $spacing-xs;
  font-size: $font-size-sm;
  color: $color-fg-secondary;
}

.bubble {
  max-width: 100%;
  padding: $spacing-sm $spacing-md;
  border-radius: $radius-lg;
  font-size: $font-size-base;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;

  // The Markdown renderer emits its own blocks, so it manages its own spacing.
  .markdown {
    white-space: normal;
  }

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

// Rendered Markdown lives outside the scoped-style tree, hence :deep().
.markdown :deep(*) {
  // Blocks are separated by their own margins; the first and last hug the bubble.
  &:first-child {
    margin-top: 0;
  }

  &:last-child {
    margin-bottom: 0;
  }
}

.markdown :deep(p) {
  margin: 0 0 $spacing-sm;
}

.markdown :deep(h3),
.markdown :deep(h4),
.markdown :deep(h5),
.markdown :deep(h6) {
  margin: $spacing-md 0 $spacing-sm;
  font-size: $font-size-base;
  font-weight: $font-weight-bold;
  line-height: 1.4;
}

.markdown :deep(h3) {
  font-size: $font-size-lg;
}

.markdown :deep(strong) {
  font-weight: $font-weight-bold;
}

.markdown :deep(em) {
  font-style: italic;
}

.markdown :deep(ul),
.markdown :deep(ol) {
  margin: 0 0 $spacing-sm;
  padding-left: $spacing-lg;
}

.markdown :deep(li) {
  margin-bottom: $spacing-xs;
}

.markdown :deep(a) {
  color: inherit;
  text-decoration: underline;
}

.markdown :deep(code) {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.9em;
  padding: 0 $spacing-xs;
  border-radius: $radius-sm;
  background-color: rgba(127, 127, 127, 0.2);
}

.markdown :deep(pre) {
  margin: 0 0 $spacing-sm;
  padding: $spacing-sm;
  border-radius: $radius-md;
  overflow-x: auto;
  background-color: rgba(127, 127, 127, 0.2);

  code {
    padding: 0;
    background: none;
  }
}

.markdown :deep(blockquote) {
  margin: 0 0 $spacing-sm;
  padding-left: $spacing-sm;
  border-left: 2px solid currentColor;
  opacity: 0.85;
}

.markdown :deep(hr) {
  margin: $spacing-md 0;
  border: none;
  border-top: 1px solid currentColor;
  opacity: 0.3;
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
