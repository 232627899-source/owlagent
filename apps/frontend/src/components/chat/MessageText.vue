<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { ICONS } from '../../utils/icons';

const props = defineProps<{ text: string; searching?: boolean }>();
const emit = defineEmits<{ resize: []; reading: [] }>();
const textId = useId();
const container = ref<HTMLElement>();
const content = ref<HTMLElement>();
const previewThreshold = 8;
const lines = ref(0);
const expanded = ref(false);
const foldable = computed(() => lines.value > previewThreshold && !props.searching);
const clipped = computed(() => foldable.value && !expanded.value);
const scrollParent = () => container.value?.closest('.thread, .cr-body, .gr-body');
let observer: ResizeObserver | undefined;

// 按实际排版行数判断。只量原文，收起的是外层，避免折叠后反复触发测量。
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (!entry?.contentRect.height) return;
    const line = parseFloat(getComputedStyle(entry.target).lineHeight);
    const count = Math.round(entry.contentRect.height / line);
    const changed = (lines.value > previewThreshold) !== (count > previewThreshold);
    lines.value = count;
    if (changed) void nextTick(() => emit('resize'));
  });
  observer.observe(content.value!);
});
onBeforeUnmount(() => observer?.disconnect());
watch(expanded, open => { if (open) emit('reading'); });
watch(() => props.text, () => { expanded.value = false; });

// 有些浏览器查找时只选中文字，不滚动被裁切的区域。只在折叠时监听。
watch(clipped, (hidden, _, cleanup) => {
  if (!hidden) return;
  function revealMatch() {
    const selection = document.getSelection();
    const box = content.value?.parentElement;
    if (!box || !selection?.rangeCount || selection.isCollapsed || !content.value?.contains(selection.focusNode)) return;
    const match = selection.getRangeAt(0);
    if (match.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom + 1) return;
    expanded.value = true;
    requestAnimationFrame(() => {
      const viewport = scrollParent();
      if (!viewport || !expanded.value || !content.value?.contains(match.endContainer)) return;
      const area = viewport.getBoundingClientRect();
      const hit = match.getBoundingClientRect();
      viewport.scrollBy({ top: hit.top - area.top - Math.max(48, (area.height - hit.height) / 2), behavior: 'instant' });
      emit('resize');
    });
  }
  document.addEventListener('selectionchange', revealMatch);
  cleanup(() => document.removeEventListener('selectionchange', revealMatch));
});

async function toggle() {
  const root = container.value!;
  const viewport = scrollParent();
  const offset = viewport && root.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  expanded.value = !expanded.value;
  await nextTick();
  // 读到长文中间再收起时，回到本条开头。保持原本就在屏内的消息位置。
  if (viewport && offset != null) {
    const list = root.closest('.thread-inner, .cr-thread, .gr-thread');
    const inset = parseFloat(getComputedStyle(root.parentElement!).paddingTop)
      + (list ? parseFloat(getComputedStyle(list).paddingTop) : 0);
    const shift = root.getBoundingClientRect().top - viewport.getBoundingClientRect().top - Math.max(offset, inset);
    viewport.scrollBy({ top: shift, behavior: 'instant' });
  }
  emit('resize');
}
</script>

<template>
  <div ref="container" class="message-text" :class="{ clipped }">
    <button v-if="foldable" type="button" class="read-toggle"
      :aria-controls="textId" :aria-expanded="expanded" @click="toggle">
      {{ expanded ? '收起全文' : '展开全文' }}
      <span class="read-chevron" aria-hidden="true" v-html="expanded ? ICONS.up : ICONS.down"></span>
      <span class="read-lines">{{ lines }} 行</span>
    </button>
    <div class="message-window" @scroll.passive="($event.target as HTMLElement).scrollTop > 0 && (expanded = true)">
      <div :id="textId" ref="content" class="user-text"><slot />{{ text }}</div>
    </div>
  </div>
</template>

<style scoped>
.message-text { min-width: 0; }
.user-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.clipped .message-window {
  max-height: 5lh;
  overflow: hidden;
  mask-image: linear-gradient(to bottom, #000 75%, #0005);
}
.read-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 4px;
  position: sticky;
  top: 0;
  z-index: 1;
  min-height: 34px;
  padding: 0;
  margin: -4px 0 7px;
  border: none;
  border-bottom: 1px solid var(--line-soft);
  background: var(--bubble-solid, var(--ui-muted)); /* 停在顶上时下面有字滚过，底色不能透 */
  color: var(--action-ink);
  white-space: nowrap;
  font: inherit;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.read-toggle:hover { color: var(--fg); }
.read-chevron, .read-chevron :deep(svg) { width: 16px; height: 16px; display: block; }
.read-lines { margin-left: auto; color: var(--fg-dim); font-size: var(--font-caption); font-weight: 400; }
@media (hover: none) { .read-toggle { min-height: 42px; } }
@media (max-height: 450px) { .clipped .message-window { max-height: 3lh; } }
</style>
