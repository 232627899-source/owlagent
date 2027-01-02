<script setup lang="ts">
import { ref, useId, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import type { DockReference } from '../../utils/dockEnvironment';

const props = defineProps<{
  name: string; icon: string; action: string; items: readonly DockReference[];
}>();
const emit = defineEmits<{ manage: []; locate: [turn: number] }>();
const id = useId();
const open = ref(false);
const limit = ref(4);
function manage() {
  open.value = false;
  emit('manage');
}
watch(open, () => { limit.value = 4; });
watch(() => props.items.length, size => { if (!size) open.value = false; });
</script>

<template>
  <button class="dock-row" type="button" :title="items.length ? uiText('本次对话引用 · {0}', [items.length]) : action"
          :aria-expanded="items.length ? open : undefined" :aria-controls="open ? id : undefined"
          @click="items.length ? open = !open : manage()">
    <span class="dock-icon" aria-hidden="true" v-html="icon"></span>
    <span class="dock-name">{{ name }}</span>
    <span class="dock-meta">{{ items.length ? uiText('本次对话引用 · {0}', [items.length]) : uiText('管理') }}</span>
  </button>
  <div v-if="open" :id="id" class="dock-detail references">
    <button class="dock-action" type="button" @click="manage">{{ action }}</button>
    <div v-for="(item,n) in items.slice(0, limit)" :key="n" class="reference">
      <button type="button" :title="uiText('定位原文')" @click="emit('locate', item.turn)">
        <span class="ref-content">{{ item.ref }}</span>
        <span class="origin">
          <span v-if="item.source !== 'mem'">{{ item.source === 'kb-shared' ? uiText('共享知识库') : uiText('我的知识库') }}</span>
          <span v-if="item.note">{{ item.note }}</span>
          <span>{{ uiText('第 {0} 条', [item.turn + 1]) }} ↗</span>
        </span>
      </button>
    </div>
    <button v-if="items.length > limit" class="dock-action" type="button" @click="limit += 10">{{ uiText('显示更多') }}</button>
  </div>
</template>

<style scoped>
.reference + .reference { border-top: 1px solid var(--line-soft); }
.reference button { display: block; padding-block: 6px; width: 100%; }
.ref-content { color: var(--fg); white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext; }
.origin { display: flex; flex-wrap: wrap; gap: 2px 8px; margin-top: 3px; }
.reference button:hover .ref-content, .origin > span:last-child { color: var(--action-ink); }
</style>
