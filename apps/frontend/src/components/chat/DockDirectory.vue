<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import { hotkeyLabel } from '../../utils/platform';
import { requestTitle } from '../../utils/dockOutputs';
import { formatFullTimeMin } from '../../utils/datetime';
import { splitSources } from '../../utils/sources';
import { stripThink, stripHarnessTags, stripMarkdownToText } from '../../utils/markdown';
import { ICONS } from '../../utils/icons';
import { WORKBENCH_DOCK_CTX } from './ctx';

const emit = defineEmits<{ back: []; locate: [index: number]; copy: [index: number] }>();
const { messages, sending, workbenchOpen } = inject(WORKBENCH_DOCK_CTX)!;
const search = ref<HTMLInputElement>();
const scroller = ref<HTMLElement>();
const query = ref('');
const limit = ref(24);
const term = computed(() => query.value.toLowerCase().trim());
function lastAssistant(field?: 'sources' | 'skills') {
  for (let n = messages.value.length - 1; n >= 0; n--) {
    const m = messages.value[n];
    if (m.role === 'assistant' && (!field || m[field]?.length)) return n;
  }
  return -1;
}
const recent = computed(() => lastAssistant());
const cited = computed(() => lastAssistant('sources'));
const skilled = computed(() => lastAssistant('skills'));
const evidence = computed(() => splitSources(messages.value[cited.value]?.sources));
function body(index: number) {
  return stripHarnessTags(stripThink(messages.value[index]?.content || '')).trim();
}
const preview = computed(() => {
  if (sending.value || recent.value < 0 || term.value) return '';
  const content = body(recent.value);
  if (!content && !messages.value[recent.value].images?.length) return '';
  const text = stripMarkdownToText(content.slice(0, 1024)) || uiText('查看完整回复');
  return text.length > 240 ? text.slice(0, 240) + '…' : text;
});
const topics = computed(() => {
  const rows: { turn: number; title: string; at?: number; excerpt?: string }[] = [];
  let end = messages.value.length;
  for (let turn = end - 1; turn >= 0; turn--) {
    const m = messages.value[turn];
    if (m.role !== 'user') continue;
    const title = requestTitle(m);
    if (!term.value || title.toLowerCase().includes(term.value)) {
      rows.push({ turn, title, at: m.at });
    } else {
      for (let i = turn + 1; i < end; i++) {
        if (messages.value[i].role !== 'assistant') continue;
        const text = body(i);
        const start = text.toLowerCase().indexOf(term.value);
        if (start < 0) continue;
        const excerpt = (start > 12 ? '…' : '') + text.slice(Math.max(0, start - 12), start + term.value.length + 40);
        rows.push({ turn, title, at: m.at, excerpt });
        break;
      }
    }
    end = turn;
  }
  return rows;
});
watch(query, () => {
  limit.value = 24;
  if (scroller.value) scroller.value.scrollTop = 0;
});
onMounted(() => search.value?.focus({ preventScroll: true }));
</script>

<template>
  <div class="dock-directory" @keydown.esc.stop.prevent="emit('back')">
    <div class="directory-head">
      <button type="button" class="dock-tool back" :aria-label="uiText('返回工作台')" @click="emit('back')" v-html="ICONS.down"></button>
      <h3>{{ uiText('对话目录') }}</h3>
      <button class="dock-tool" type="button" :title="uiText('收起工作台 ({0})', [hotkeyLabel('Mod+J')])" :aria-label="uiText('收起工作台')" @click="workbenchOpen=false" v-html="ICONS.close"></button>
    </div>
    <div class="filter">
      <input ref="search" type="search" v-model="query" :aria-label="uiText('搜索提问和回答')" :placeholder="uiText('搜索提问和回答')" />
    </div>
    <div ref="scroller" class="directory-content">
      <section v-if="preview" class="answer">
        <div class="directory-head"><h3>{{ uiText('最近回复') }}</h3>
          <button type="button" class="dock-action" @click="emit('copy', recent)">{{ uiText('复制全文') }}</button>
        </div>
        <button class="snippet" type="button" @click="emit('locate', recent)">{{ preview }}</button>
      </section>
      <details v-if="(cited >= 0 || skilled >= 0) && !term" class="records">
        <summary>{{ cited >= 0 ? uiText('引用与记忆') : uiText('技能') }}</summary>
        <button v-if="cited >= 0" class="dock-action" type="button" @click="emit('locate', cited)">{{ uiText('查看最近引用的回复 ↗') }}</button>
        <h4 v-if="evidence.retrieval.length">{{ uiText('引用来源') }}</h4>
        <p v-for="(s,n) in evidence.retrieval" :key="n">
          <a v-if="s.source === 'web' && /^https?:\/\//i.test(s.ref)" :href="s.ref" target="_blank" rel="noopener noreferrer">{{ s.title || s.ref }} ↗</a>
          <span v-else>{{ s.title || s.ref }}</span>
        </p>
        <h4 v-if="evidence.memory.length">{{ uiText('长期记忆') }}</h4>
        <p v-for="s in evidence.memory" :key="s.ref">{{ s.ref }}</p>
        <p v-if="skilled >= 0">{{ uiText('技能') }} · {{ messages[skilled].skills?.map(s => s.name).join('、') }}</p>
        <button v-if="skilled >= 0 && skilled !== cited" class="dock-action" type="button" @click="emit('locate', skilled)">{{ uiText('查看最近使用技能的回复 ↗') }}</button>
      </details>
      <p v-if="!topics.length" class="dock-empty">{{ term ? uiText('没有匹配的提问或回答') : uiText('发送问题后，可从这里跳回原文。') }}</p>
      <button v-for="q in topics.slice(0, limit)" :key="q.turn" type="button" class="dock-row topic" @click="emit('locate',q.turn)">
        <span class="topic-text dock-name"><span class="topic-label">{{ q.title }}</span><small v-if="q.excerpt">{{ q.excerpt }}</small></span>
        <time v-if="q.at" class="dock-meta">{{ formatFullTimeMin(q.at).slice(-5) }}</time>
      </button>
      <button v-if="topics.length > limit" class="dock-action more" type="button" @click="limit+=24">{{ uiText('更早的提问') }}</button>
    </div>
  </div>
</template>

<style scoped>
.dock-directory { display: flex; flex-direction: column; min-height: 0; flex: 1; padding: 11px var(--dock-pad) 0; }
.directory-content { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; margin-inline: calc(-1 * var(--dock-pad)); padding: 0 var(--dock-pad) 16px; }
.directory-head { display: flex; gap: 7px; align-items: center; }
h3 { font-size: var(--font-control); font-weight: 600; margin: 0; flex: 1; }
.back :deep(svg) { transform: rotate(90deg); }
.records, .answer { border-bottom: 1px solid var(--line-soft); padding-block: 9px 13px; margin-bottom: 7px; }
summary { cursor: pointer; padding-block: 4px; color: var(--fg); }
.snippet { width: 100%; line-height: 1.65; padding: 5px 0; }
.snippet:hover, a { color: var(--action-ink); }
h4, p { margin: 6px 0 0; font-size: var(--font-caption); }
.topic-text small { display: block; color: var(--fg-dim); margin-top: 4px; font-size: var(--font-caption); }
</style>
