<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { isImeEvent } from '../utils/panelStack';
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { apiGet, apiPost } from '../api/client';
import { historyHeaders } from '../utils/conversationHistory';
import { stepIcon, stepLabel } from '../utils/chatfmt'; // 步骤计划那几行的状态图标和说法：别在这儿另造一套
import { journalSource, journalSourceLabel, modelCallText, toolTimesText } from '../utils/journalfmt'; // 「模型调用」「工具耗时」写成人话（首字 / 共多久 / 工具各花多久·2026-09-25 自检 F-22）
import { ICONS } from '../utils/icons';

/**
 * ⭐ 会话日志（仅追加事件流·用户 2026-08-15 目标「每一次运行都有迹可循」）：
 * 模型看到的一切（系统提示词/上下文注入/用户输入）与做的一切（工具调用与结果/方案选择/过程）
 * 按来源分组展示、可检索、可分叉——恢复/分叉/检索/回放共用同一份事件流（journals/<convId>.ndjson）。
 *
 * 2026-09-15 定时任务「过程回看」复用同一个查看器：传 src（读回口）即只读模式——不给分叉、标题与说明换成运行过程的口径、
 * 叠在定时任务面板之上；Esc 只关自己（捕获阶段先于全局 Esc 链，绝不连面板一起关）；这一跳没留下过程日志时如实说「没有」。
 */
const props = defineProps<{ convId?: string; scope?: string; src?: string; title?: string; hint?: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'forked', id: string): void }>();
const readonlyView = computed(() => !!props.src);

interface JEvent {
  ts?: number;
  seq?: number;
  kind?: string;
  source?: string;
  data?: unknown;
}
const events = ref<JEvent[]>([]);
const q = ref('');
const activeSource = ref('');
const loading = ref(true);
const err = ref('');
const forking = ref(false);
const missing = ref(false); // 只读模式：这一跳没有留下过程日志（这一版之前的运行、或那次没真跑起来）

function onEsc(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || isImeEvent(e)) return;
  e.stopPropagation(); // 只关这个查看器——宿主面板（定时任务）照旧开着
  emit('close');
}

onMounted(async () => {
  if (readonlyView.value) window.addEventListener('keydown', onEsc, true); // ★捕获阶段：先于全局 Esc 链处理
  try {
    const url = props.src || `/api/chat/journal?convId=${encodeURIComponent(props.convId || '')}`;
    const r = await apiGet<{ events: JEvent[]; missing?: boolean }>(url, { headers: historyHeaders(props.scope) });
    events.value = r.events || [];
    missing.value = !!r.missing;
  } catch (e) {
    err.value = (e as Error).message || uiText('日志读取失败');
  } finally {
    loading.value = false;
  }
});
onBeforeUnmount(() => window.removeEventListener('keydown', onEsc, true));

const sources = computed(() => {
  const set = new Map<string, number>();
  for (const ev of events.value) {
    const source = journalSource(ev);
    set.set(source, (set.get(source) || 0) + 1);
  }
  return [...set.entries()].sort((a, b) => b[1] - a[1]);
});
const shown = computed(() => {
  let list = events.value;
  if (activeSource.value) list = list.filter((e) => journalSource(e) === activeSource.value);
  const kw = q.value.trim().toLowerCase();
  if (kw) list = list.filter(e => journalSourceLabel(journalSource(e)).toLowerCase().includes(kw) || JSON.stringify(e).toLowerCase().includes(kw));
  // 会话日志最新的在上；运行过程（只读模式）按发生顺序从上往下读——回看一次运行，先开跑、后收尾才顺。
  //   只读模式留最近 2000 条（单跑日志本就有 512KB 上限；收尾与「没记下 N 条」的截断说明都在末尾，绝不被截掉）。
  return readonlyView.value ? list.slice(-2000) : list.slice(-800).reverse();
});
function fmt(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
/**
 * 步骤计划快照（定时任务过程回看·2026-09-16）：一行标题 + 每步一个状态图标和那句话。
 * 图标取自 stepIcon，后端只存状态词，日后加状态只改那一处。图标是写死的图形，步骤原文走普通文字，两样分开给模板。
 */
interface PlanView { head: string; steps: Array<{ status: string; text: string }>; tail: string }
function planOf(e: JEvent): PlanView | null {
  const d = e.data as Record<string, unknown> | null | undefined;
  if (e.kind !== 'plan' || !d || !Array.isArray(d.steps)) return null;
  const steps = d.steps as Array<{ text?: string; status?: string }>;
  const total = Number(d.total) || steps.length;
  const done = typeof d.done === 'number' ? d.done : steps.filter(step => step.status === 'done').length;
  const dropped = Number(d.dropped) || 0;
  return {
    head: `已完成 ${done}/${total} 步`,
    steps: steps.map((s) => ({ status: String(s?.status || ''), text: String(s?.text || '') })),
    tail: dropped > 0 ? `…这份计划还有 ${dropped} 步没记下` : '', // 超上限如实说，绝不装作记全了
  };
}
const rows = computed(() => shown.value.map((e) => ({ e, plan: planOf(e) })));
function textOf(e: JEvent): string {
  const d = e.data as Record<string, unknown> | null | undefined;
  if (e.kind === 'model_call' && d) return modelCallText(d);
  if (e.kind === 'tool_times' && d) return toolTimesText(d);
  if (d && typeof d.text === 'string') return d.text;
  return JSON.stringify(d || {}, null, 1);
}
async function fork(): Promise<void> {
  if (forking.value) return;
  forking.value = true;
  try {
    const r = await apiPost<{ ok?: boolean; id?: string; error?: string }>('/api/chat/fork', { convId: props.convId }, { headers: historyHeaders(props.scope) });
    if (r.ok && r.id) emit('forked', r.id);
    else err.value = r.error || uiText('分叉没成功');
  } catch (e) {
    err.value = (e as Error).message || uiText('分叉没成功');
  } finally {
    forking.value = false;
  }
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="journal-view" role="dialog" aria-modal="true" :aria-label="title || '会话日志'" class="panel">
      <header class="ph">
        <strong>{{ title || '会话日志' }}</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        {{ hint || '按来源筛选，或搜索对话、工具调用和运行结果。' }}
      </div>
      <div class="bar">
        <input v-model="q" type="text" aria-label="搜索日志" placeholder="搜索日志" />
        <button v-if="!readonlyView" class="fork" title="复制对话和日志，保留当前对话" :disabled="forking || !events.length" @click="fork">{{ forking ? '分叉中…' : '分叉对话' }}</button>
      </div>
      <div v-if="activeSource" class="filter-on">
        只看「{{ journalSourceLabel(activeSource) }}」 <button class="mini" @click="activeSource = ''">看全部</button>
      </div>
      <p v-if="err" class="err">{{ err }}</p>
      <div v-if="loading" class="empty">读取中…</div>
      <div v-else-if="!events.length" class="empty">
        {{
          readonlyView
            ? missing
              ? '这次运行没有留下过程记录（这一版之前的运行、或那次没有真正跑起来）。'
              : '这次运行还没有过程记录。'
            : '这份对话还没有运行记录（新对话发第一条消息后开始留痕）。'
        }}
      </div>
      <template v-else>
        <div class="sources">
          <button
            v-for="[name, n] in sources"
            :key="name"
            class="src" :aria-pressed="activeSource === name"
            :class="{ on: activeSource === name }"
            @click="activeSource = activeSource === name ? '' : name"
          >{{ journalSourceLabel(name) }}（{{ n }}）</button>
        </div>
        <div class="stream">
          <div v-for="({ e, plan }, i) in rows" :key="e.seq || i" class="ev">
            <div class="ev-head">
              <span class="ev-kind">{{ journalSourceLabel(journalSource(e)) }}</span>
              <span class="ev-ts">{{ fmt(e.ts) }}</span>
            </div>
            <div v-if="plan" class="ev-body">
              <div>{{ plan.head }}</div>
              <div v-for="(s, si) in plan.steps" :key="si" class="ev-step">
                <span class="ev-mark" role="img" :aria-label="stepLabel(s.status)" :title="stepLabel(s.status)" v-html="stepIcon(s.status)"></span>
                <span>{{ s.text }}</span>
              </div>
              <div v-if="plan.tail">{{ plan.tail }}</div>
            </div>
            <pre v-else class="ev-body">{{ textOf(e).slice(0, 4000) }}</pre>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-bg);
  padding: 24px;
}
.panel {
  width: min(892px, 100%);
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: hidden;
}
.panel > .ph {
  margin-bottom: 6px;
}
.hint {
  margin: 0;
}
.bar {
  display: flex;
  gap: 8px;
}
.bar input {
  min-width: 0;
  flex: 1;
}
/* 搜索框是灰底胶囊，点进去才变成带描边的输入框。选择器写长一点，才压得过弹窗里输入框的公共样式。 */
.panel .bar input[type='text']:not(:focus) {
  border-color: transparent;
  background: var(--chip-bg);
}
.panel .bar input[type='text'] {
  padding-inline: 14px;
  border-radius: var(--button-radius);
}
.fork {
  flex: 0 0 auto;
  min-height: 36px;
  padding: 0 16px;
  border-radius: var(--button-radius);
  border: 0;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--accent);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.fork:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 17%, transparent); }
.fork:disabled { opacity: .55; }
.filter-on {
  font-size: 13px;
  color: var(--fg-dim);
}
.mini {
  margin-left: 6px;
}
.err {
  margin: 0;
}
.sources {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.src {
  min-height: 28px;
  padding: 3px 12px;
  border-radius: 999px;
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 12px;
  cursor: pointer;
  font-family: inherit;
}
.src:hover { background: var(--chip-hover); }
.src.on {
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
  font-weight: 500;
}
@media (hover: none) { .src, .fork { min-height: 40px; } }
.stream {
  overscroll-behavior: contain;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  /* 一直铺到面板的边：滚动条贴边，最后一行不会悬在一条白边上面 */
  margin: 0 calc(-1 * var(--ui-gutter)) calc(-1 * var(--ui-gutter));
  padding: 0 var(--ui-gutter) var(--ui-gutter);
}
.stream > * {
  flex-shrink: 0;
}
.ev {
  padding: 12px 0;
  border-top: 1px solid var(--line-soft);
}
.ev-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--font-caption);
  color: var(--fg-dim);
  margin-bottom: 4px;
}
.ev-kind {
  font-weight: 600;
  color: var(--fg);
}
.ev-ts {
  flex: none;
  font-variant-numeric: tabular-nums;
  margin-left: auto;
  font-size: 12px;
}
.ev-body {
  margin: 0;
  font-size: var(--font-control);
  line-height: 1.55;
  color: var(--fg-dim);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 200px;
  overflow-y: auto;
  font-family: inherit;
}
/* 步骤一行一条，字换行时图标仍对着第一行 */
.ev-step {
  display: flex;
  gap: 7px;
}
.ev-mark {
  flex: none;
  margin-top: 3px;
}
.ev-mark :deep(svg) {
  display: block;
  width: 15px;
  height: 15px;
}
</style>
