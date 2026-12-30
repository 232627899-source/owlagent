<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ChannelSteps } from '../utils/channelRecords';
import { toolLabel } from '../utils/chatfmt';
import { ICONS } from '../utils/icons';

const props = defineProps<{ steps?: ChannelSteps; records?: string[]; tools?: {name: string; summary?: string}[]; searching?: boolean; expanded?: boolean }>();
const failed = computed(() => props.steps?.filter(step => step.status === 'failed').length ?? 0);
const done = computed(() => props.steps?.filter(step => step.status === 'done').length ?? 0);

// 搜索临时展示明细。退出后恢复用户手动选择的状态。
const group = ref<HTMLDetailsElement>();
let wasOpen = false;
watch([group, () => props.searching], ([el, searching], [previous]) => {
  if (!el || (el !== previous && !searching)) return;
  if (searching) wasOpen = el.open;
  el.open = searching || wasOpen;
}, { flush: 'post' });
</script>

<template>
  <details v-if="steps?.length || records?.length || tools?.length" ref="group" class="cr-history" :open="expanded || failed > 0">
    <summary>
      <template v-if="steps?.length">
        <span>任务计划</span><span class="cr-count">完成 {{ done }}/{{ steps.length }}</span>
        <span v-if="failed" class="cr-failed">{{ failed }} 步失败</span>
      </template>
      <template v-else-if="tools?.length"><span>工具调用</span><span class="cr-count">{{ tools.length }} 次</span></template>
      <template v-else><span>阶段记录</span><span class="cr-count">{{ records?.length }} 条</span></template>
      <span class="chevron" aria-hidden="true" v-html="ICONS.down"></span>
    </summary>
    <ol v-if="steps?.length" class="cr-history-list">
      <li v-for="(st, i) in steps" :key="i">
        <span class="cr-state" :class="st.status">
          {{ st.status === 'done' ? '完成' : st.status === 'failed' ? '失败' : st.status === 'skip' ? '跳过' : '待核对' }}
        </span>
        <div>{{ st.text }}<div v-if="st.note" class="cr-history-note">{{ st.note }}</div></div>
      </li>
    </ol>
    <ol v-else-if="tools?.length" class="cr-history-list records">
      <li v-for="(tool, i) in tools" :key="i">
        <span class="cr-state">{{ i + 1 }}</span>
        <div>{{ toolLabel(tool.name) }}<div v-if="tool.summary" class="cr-history-note">{{ tool.summary }}</div></div>
      </li>
    </ol>
    <ol v-else class="cr-history-list records">
      <li v-for="(text, i) in records" :key="i"><span class="cr-state">{{ i + 1 }}</span><div>{{ text }}</div></li>
    </ol>
  </details>
</template>

<style scoped>
.cr-history { margin: 4px 0; color: var(--fg); font-size: var(--font-control); }
summary { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; min-height: 38px; width: fit-content; cursor: pointer; font-weight: 500; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:hover { color: var(--action-ink); }
summary:focus-visible { border-radius: 6px; }
.chevron, .chevron :deep(svg) { width: 16px; height: 16px; display: block; color: var(--fg-dim); }
details:not([open]) .chevron { transform: rotate(-90deg); }
.cr-count, .cr-state, .cr-history-note { color: var(--fg-dim); font-size: var(--font-caption); font-weight: 400; font-variant-numeric: tabular-nums; }
.cr-history-list { margin: 2px 0 10px; max-height: min(320px,44dvh); overflow-y: auto; padding: 0 14px; background: var(--tile-bg); border-radius: var(--ui-radius); line-height: 1.6; }
.cr-history-list li { display: grid; grid-template-columns: 3.3em minmax(0,1fr); align-items: baseline; gap: 6px; padding: 9px 0; overflow-wrap: anywhere; }
.cr-history-list.records li { grid-template-columns: 2em minmax(0,1fr); }
.cr-history-list li + li { border-top: 1px solid var(--line-soft); }
.cr-state.done { color: var(--action-ink); }
.cr-state.failed, .cr-failed { color: var(--danger); }
.cr-failed { font-size: var(--font-caption); }
.cr-history-note { margin-top: 3px; }
@media (hover:none) { summary { min-height: 44px; } }
</style>
