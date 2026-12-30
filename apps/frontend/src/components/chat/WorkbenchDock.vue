<script setup lang="ts">
import { ui as uiText, uiLocale } from '../../i18n/ui';
import { hotkeyLabel } from '../../utils/platform';
import { computed, inject, nextTick, ref, watch } from 'vue';
import { stripThink, stripHarnessTags, stripMarkdownToText } from '../../utils/markdown';
import SideDock from './SideDock.vue';
import { useAuthStore } from '../../stores/auth';
import { displayDocs, documentName, effectivePlanStatus, hasWorkFailure, needsReview, stepLabel } from '../../utils/chatfmt';
import { videoFileName } from '../../utils/mediaDoc';
import { collectChangedFiles } from '../../utils/workbenchReview';
import { formatFullTimeMin } from '../../utils/datetime';
import { splitSources } from '../../utils/sources';
import { loopTab } from '../../utils/focusScope';
import { ICONS } from '../../utils/icons';
import { WORKBENCH_DOCK_CTX } from './ctx';
import type { ViewMessage } from '../../utils/conversation';

const props = defineProps<{ sessionTitle: string; confirmation: boolean; menuOpen: boolean }>();
const emit = defineEmits<{
  journal: [id: string]; locate: [index: number];
  review: [index: number, title: string, reason: string]; confirm: []; copy: [index: number];
}>();
const auth = useAuthStore();
const { messages, sending, entered, workbenchOpen, currentId, openFileDiff, revertFile, revertedFiles, revertingFiles } = inject(WORKBENCH_DOCK_CTX)!;
const tabs = ['概览','文件','目录'] as const;
type Tab = typeof tabs[number];
function tabLabel(tab: Tab) {
  return tab === '文件' && uiLocale.value === 'en' ? 'Files' : uiText(tab);
}
function countLabel(count: number, kind: 'file' | 'entry') {
  if (uiLocale.value !== 'en') return count + (kind === 'file' ? ' 份' : ' 条');
  return count + ' ' + (count === 1 ? kind : kind === 'file' ? 'files' : 'entries');
}
const active = ref<Tab>('概览');
const query = ref('');
const limit = ref(24);
const scroller = ref<HTMLElement>();

function resetScroll() {
  limit.value = 24;
  scroller.value?.scrollTo({ top: 0 });
}
function selectTab(tab: Tab) {
  active.value = tab;
  query.value = '';
  resetScroll();
}
watch(query, resetScroll);
watch(currentId, () => selectTab('概览'));

function titleOf(m: ViewMessage) {
  return m.content?.trim().slice(0, 160).replace(/\s+/g, ' ') || m.files?.[0]?.name || m.imageNames?.[0] || (m.images?.length ? uiText('图片提问') : uiText('附件提问'));
}
function safeFileUrl(url: string) {
  return /^(?:\/(?![\\/])|https?:\/\/|blob:|data:(?:image|video|audio|application)\/)/i.test(url)
    && !/^data:(?:image\/svg\+xml|application\/(?:xhtml\+xml|javascript))/i.test(url);
}
function extension(name: string) {
  return /\.([a-z0-9]{1,5})$/i.exec(name)?.[1].toUpperCase() || uiText('文件');
}
function leaf(path: string) { return path.split(/[\\/]/).pop() || path; }
function time(at?: number) { return at ? formatFullTimeMin(at).slice(-5) : ''; }

interface Output { name: string; url: string; turn: number; at?: number }
const outputs = computed(() => {
  const found: Output[] = [];
  const seen = new Set<string>();
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const m = messages.value[i];
    if (m.role !== 'assistant') continue;
    const files = displayDocs(m).map(d => ({ name: documentName(d), url: d.url }));
    m.images?.forEach((url, n) => {
      const ext = /^(?:data:image\/)(png|jpeg|gif|webp)/i.exec(url)?.[1] || /\.(png|jpe?g|gif|webp)(?:[?#]|$)/i.exec(url)?.[1] || 'png';
      files.push({ name: m.imageNames?.[n] || uiText('图片-{0}-{1}.{2}', [i + 1, n + 1, ext]), url });
    });
    m.videos?.forEach(url => files.push({ name: videoFileName(url), url }));
    for (const f of files) {
      if (!f.url || !safeFileUrl(f.url) || seen.has(f.url)) continue;
      seen.add(f.url);
      found.push({ ...f, turn: i, at: m.at });
    }
  }
  return found;
});
interface Topic { turn: number; title: string; at?: number; excerpt?: string }
const topics = computed(() => {
  const rows: Topic[] = [];
  messages.value.forEach((m, turn) => {
    if (m.role === 'user') rows.push({ turn, title: titleOf(m), at: m.at });
  });
  return rows;
});
function lastTurn(match: (m: ViewMessage) => boolean) {
  for (let i = messages.value.length - 1; i >= 0; i--) if (match(messages.value[i])) return i;
  return -1;
}
const latest = computed(() => lastTurn(m => m.role === 'assistant'));
const live = computed(() => sending.value && latest.value >= 0 && latest.value === messages.value.length - 1);
const lastAnswer = computed(() => messages.value[latest.value]);
const preview = computed(() => {
  if (sending.value || !lastAnswer.value) return '';
  const text = visibleText(lastAnswer.value).trim().slice(0, 1024);
  if (!text) return '';
  return stripMarkdownToText(text).slice(0, 240) || uiText('查看完整回复');
});
function visibleText(m: ViewMessage) {
  return m.role === 'assistant' ? stripHarnessTags(stripThink(m.content || '')) : m.content || '';
}
const sourceTurn = computed(() => lastTurn(m =>
  m.role === 'assistant' && (!!m.sources?.length || !!m.skills?.length)));
const evidence = computed(() => splitSources(messages.value[sourceTurn.value]?.sources));
const taskTurns = computed(() => {
  const turns: number[] = [];
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const m = messages.value[i];
    if (m.role === 'assistant' && (m.codingPlan?.length || m.codingVerify || m.codingSummary ||
      m.filesChanged?.length || m.shellRuns?.length || m.delegateProgress?.some(t => t.status === 'failed') || m.error || m.stoppedByUser)) turns.push(i);
  }
  return turns;
});
const selectedTask = ref<number>();
watch([currentId, () => workbenchOpen.value ? taskTurns.value[0] : undefined], () => { selectedTask.value = undefined; });
const task = computed(() => {
  const index = selectedTask.value ?? taskTurns.value[0];
  const m = messages.value[index];
  if (!m) return;
  const running = live.value && index === latest.value;
  const steps = (m.codingPlan || []).map(s => ({ ...s, status: effectivePlanStatus(s.status, running) }));
  const failed = steps.find(s => s.status === 'failed') || steps.find(s => s.status === 'unchecked');
  const issue = m.error ? uiText('回复中断') : m.stoppedByUser ? uiText('已停止') : failed?.text ||
    (m.codingVerify?.ok === false ? uiText('验证未通过') : m.codingSummary?.checkup?.issues?.[0]?.problem ||
      (hasWorkFailure(m) ? uiText('执行记录中有失败项') : ''));
  let title = props.sessionTitle;
  // 连续追问“继续”时，沿用用户实际提出的任务。
  for (let i = index - 1; i >= 0; i--) {
    if (messages.value[i].role !== 'user') continue;
    const request = titleOf(messages.value[i]);
    if (/^(?:请)?(?:继续|接着做|继续执行|再试一次|重试)[。！!]*$/.test(request)) continue;
    title = request;
    break;
  }
  const done = steps.length ? steps.filter(s => s.status === 'done').length : m.codingSummary?.done || 0;
  const total = steps.length || m.codingSummary?.total || 0;
  return { index, title, steps, done, total, issue, running, m, changes: collectChangedFiles([m]),
    review: !!issue || needsReview(m, running), older: index !== latest.value };
});
const term = computed(() => query.value.toLowerCase().trim());
const fileRows = computed(() => term.value ? outputs.value.filter(f => f.name.toLowerCase().includes(term.value)) : outputs.value);
const topicRows = computed(() => {
  const all = topics.value;
  if (!term.value) return all;
  const matches: Topic[] = [];
  all.forEach((q, n) => {
    if (q.title.toLowerCase().includes(term.value)) { matches.push(q); return; }
    const end = all[n + 1]?.turn ?? messages.value.length;
    for (let i = q.turn; i < end; i++) {
      const text = visibleText(messages.value[i]);
      const start = text.toLowerCase().indexOf(term.value);
      if (start < 0) continue;
      const excerpt = (start > 12 ? '…' : '') + text.slice(Math.max(0, start - 12), start + term.value.length + 40);
      matches.push({ ...q, excerpt });
      break;
    }
  });
  return matches;
});
const recent = computed(() => active.value === '文件' ? fileRows.value.slice(0,limit.value) : outputs.value.slice(0,3));
const marks: Record<string,string> = { done: '✓', failed: '×', unchecked: '!', skip: '–' };
const ops: Record<string,string> = { get write() { return uiText('写入'); }, get edit() { return uiText('编辑'); }, get delete() { return uiText('删除'); }, get send() { return uiText('发送'); }, get copy() { return uiText('复制'); } };
function webUrl(source: {source: string; ref: string}) {
  return source.source === 'web' && /^https?:\/\//i.test(source.ref) ? source.ref : undefined;
}
const closeButton = ref<HTMLButtonElement>();
watch([workbenchOpen, () => props.menuOpen], async ([open, menu], _, clear) => {
  if (!open || menu || !window.matchMedia('(max-width: 1279px)').matches) return;
  const previous = document.activeElement as HTMLElement | null;
  // 等面板挂载完成，避免把刚打开的窄屏抽屉判为隐藏。
  await nextTick();
  const button = closeButton.value;
  if (!workbenchOpen.value || props.menuOpen || !button?.getClientRects().length) return;
  const drawer = button.closest('aside');
  button.focus({ preventScroll: true });
  clear(() => {
    if (document.activeElement === document.body || drawer?.contains(document.activeElement)) {
      const target = previous?.isConnected && previous !== document.body ? previous
        : document.querySelector<HTMLElement>('.cs-handle, .workspace-trigger, .composer-input');
      if (target?.classList.contains('show-workbench')) nextTick(() => target.focus({ preventScroll: true }));
      else target?.focus({ preventScroll: true });
    }
  });
});

function keepDrawerFocus(event: KeyboardEvent) {
  if (window.matchMedia('(max-width: 1279px)').matches) loopTab(event, event.currentTarget as HTMLElement);
}
</script>

<template>
  <template v-if="entered && workbenchOpen">
    <div class="wb-backdrop" @click="workbenchOpen = false"></div>
    <aside id="session-details" class="wb-panel" aria-label="对话工作台" @click.stop @keydown.tab="keepDrawerFocus">
      <header>
        <svg class="brand" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
          <rect x="3" y="3.5" width="18" height="17" rx="3"/><path d="M14 4v16M6 9h5M6 13h3"/>
        </svg>
        <strong>对话工作台</strong>
        <button v-if="messages.length && auth.can('chat')" class="icon-btn" type="button" title="查看会话日志" aria-label="查看会话日志" @click="emit('journal', currentId)" v-html="ICONS.history"></button>
        <button ref="closeButton" class="icon-btn wb-close" type="button" :title="`收起工作台 (${hotkeyLabel('Mod+J')})`" aria-label="收起工作台" @click="workbenchOpen = false">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
        </button>
      </header>
      <nav aria-label="工作台视图">
        <button v-for="tab in tabs" :key="tab" type="button" :aria-pressed="active===tab" @click="selectTab(tab)">{{ tabLabel(tab) }}<span v-if="tab==='文件' && outputs.length">{{ outputs.length }}</span></button>
      </nav>
      <div ref="scroller" :key="currentId" class="panel-content">
        <div v-if="active!=='概览'" class="filter">
          <span class="ico" v-html="ICONS.search"></span>
          <input type="search" v-model="query" :aria-label="active==='目录'?'搜索提问和回答':'搜索文件名'" :placeholder="active==='目录'?'搜索提问和回答':'搜索文件名'" />
        </div>
        <template v-if="active==='概览'">
          <button v-if="confirmation || sending" type="button" class="live-line" @click="emit('confirm')">
            <span class="dot"></span>{{ confirmation ? '有操作等待确认' : lastAnswer?.status || '正在回复' }}<span>{{ confirmation ? '去确认' : '查看' }} ›</span>
          </button>
          <section v-if="task" :key="task.index" class="task-area">
            <div class="bar">
              <h3>{{ task.older ? '历史任务' : '当前任务' }}</h3>
              <select v-if="taskTurns.length>1" :value="task.index" aria-label="切换任务" @change="selectedTask=Number(($event.target as HTMLSelectElement).value)">
                <option v-for="(idx,n) in taskTurns" :key="idx" :value="idx">{{ n===0 ? '最近任务' : '任务 ' + (taskTurns.length-n) }} · {{ time(messages[idx].at) }}</option>
              </select>
              <button class="link" type="button" @click="emit('locate',task.index)">定位原文</button>
            </div>
            <div class="task-box" :class="{ caution: task.review && !task.running }">
              <div class="bar">
                <b class="state"><i></i>{{ task.running ? '执行中' : task.review ? '待核对' : task.m.codingVerify?.ok ? '验证通过' : task.total && task.done===task.total ? '步骤完成' : '执行记录' }}</b>
                <span v-if="task.total" class="meter">{{ task.done }} / {{ task.total }} 步完成</span>
              </div>
              <div class="task-title" :title="task.title">{{ task.title }}</div>
              <progress v-if="task.total" :value="task.done" :max="task.total" aria-label="已完成步骤"></progress>
              <ol v-if="task.steps.length" class="steps">
                <li v-for="(s,si) in task.steps" :key="si" class="wb-step" :class="s.status">
                  <span class="mark" role="img" :aria-label="stepLabel(s.status)" :title="stepLabel(s.status)">{{ marks[s.status] }}</span>
                  <span>{{ s.text }}<small v-if="s.note && s.status==='failed'">{{ s.note }}</small></span>
                </li>
              </ol>
              <div v-if="task.issue && !task.steps.some(s => s.text===task?.issue)" class="issue">{{ task.issue }}</div>
              <button v-if="task.review && !sending && !confirmation" type="button" class="review" title="把核对要求填入输入框，由你确认后再发送"
                @click="emit('review',task.index,task.title,task.issue)"><span class="ico" v-html="ICONS.edit"></span>起草核对请求</button>
            </div>
          </section>
          <section v-else-if="preview" class="answer">
            <div class="bar"><h3>最近回复</h3><button class="link" type="button" @click="emit('copy',latest)"><span class="ico" v-html="ICONS.copy"></span>复制全文</button></div>
            <button class="snippet" type="button" @click="emit('locate',latest)"><span>{{ preview }}</span></button>
          </section>
        </template>

        <section v-if="active==='文件' || (active==='概览' && outputs.length)">
          <div class="bar"><h3>{{ active==='文件' ? '全部文件' : '最近生成' }}</h3>
            <button v-if="active==='概览' && outputs.length>3" type="button" class="link" @click="selectTab('文件')">全部 {{ countLabel(outputs.length, 'file') }} ›</button>
            <small v-else>{{ countLabel(fileRows.length, 'file') }}</small>
          </div>
          <div v-for="(f,i) in recent" :key="f.turn+'-'+i" class="output">
            <a class="wb-file" :href="f.url" :download="f.name" :title="'下载 '+f.name">
              <span class="type" :data-ext="extension(f.name)">{{ extension(f.name) }}</span>
              <span class="filename">{{ f.name }}</span>
              <span class="ico dl" aria-hidden="true" v-html="ICONS.download"></span>
            </a>
            <button type="button" class="file-locate" :aria-label="'定位 '+f.name+' 原文'" @click="emit('locate',f.turn)">{{ time(f.at) }}<span>定位原文 ↗</span></button>
          </div>
          <button v-if="active==='文件' && fileRows.length>limit" class="more" type="button" @click="limit+=24">显示更多文件</button>
          <p v-if="!recent.length" class="empty">{{ term ? '没有匹配的文件' : '本次对话生成的文档、图片和视频会显示在这里。' }}</p>
        </section>
        <section v-if="active==='目录' || (active==='概览' && topics.length)">
          <div class="bar"><h3>{{ active==='目录' ? '对话目录' : '最近提问' }}</h3>
            <button v-if="active==='概览' && topics.length>3" class="link" type="button" @click="selectTab('目录')">全部 {{ countLabel(topics.length, 'entry') }} ›</button>
            <small v-else>{{ countLabel(topicRows.length, 'entry') }}</small>
          </div>
          <button v-for="q in topicRows.slice(active==='目录'?-limit:-3).reverse()" :key="q.turn" type="button" class="topic" :title="q.title" @click="emit('locate',q.turn)">
            <span class="topic-text"><span class="topic-label">{{ q.title }}</span><small v-if="q.excerpt">{{ q.excerpt }}</small></span><time>{{ time(q.at) }}</time>
          </button>
          <button v-if="active==='目录' && topicRows.length>limit" class="more" type="button" @click="limit+=24">更早的提问</button>
          <p v-if="!topicRows.length" class="empty">{{ term ? '没有匹配的提问或回答' : '发送问题后，可从这里跳回原文。' }}</p>
        </section>
        <template v-if="active==='概览'">
          <section v-if="!messages.length" class="intro"><h3>开始新对话</h3><p>有了回复，就能在这里查看任务、下载文件或跳回某次提问。</p>
          </section>
          <div class="records" :key="task?.index">
            <details v-if="task?.changes.length">
              <summary><span class="ico" v-html="ICONS.edit"></span>文件改动<small>{{ task.changes.length }}</small></summary>
              <div v-for="cf in task.changes" :key="cf.path" class="change">
                <div :title="cf.path">{{ ops[cf.op] || '改动' }} · {{ leaf(cf.path) }}</div>
                <template v-if="cf.backup">
                  <button class="link" type="button" @click="openFileDiff(cf.path,cf.backup)">对比</button>
                  <button class="link" type="button" :disabled="revertingFiles.has(cf.path) || revertedFiles.has(cf.path)" @click="revertFile(cf.path,cf.backup)">{{ revertedFiles.has(cf.path) ? '已还原' : '还原' }}</button>
                </template>
              </div>
            </details>
            <details v-if="task?.m.shellRuns?.length || task?.m.codingVerify?.cmd">
              <summary><span class="ico" v-html="ICONS.command"></span>执行记录<small>{{ task.m.shellRuns?.length || '' }}</small></summary>
              <div v-if="task.m.codingVerify" class="command">{{ task.m.codingVerify.ok?'验证通过':'验证未通过' }} · {{ task.m.codingVerify.cmd }}</div>
              <div v-for="(run,n) in task.m.shellRuns" :key="n" class="command"><b :class="{issue:run.code!==0}">{{ run.code === 0 ? '成功' : '退出码 '+ run.code }}</b> {{ run.cmd }}</div>
            </details>
            <details v-if="sourceTurn>=0" :key="sourceTurn">
              <summary><span class="ico" v-html="ICONS.book"></span>引用与记忆</summary>
              <button class="link" type="button" @click="emit('locate',sourceTurn)">查看最近引用的回复 ↗</button>
              <div v-if="evidence.retrieval.length" class="source-title">引用来源</div>
              <div v-for="(s,n) in evidence.retrieval" :key="n" class="source"><a v-if="webUrl(s)" :href="webUrl(s)" target="_blank" rel="noopener noreferrer">{{ s.title || s.ref }} ↗</a><span v-else>{{ s.title || s.ref }}</span></div>
              <div v-if="evidence.memory.length" class="source-title">长期记忆</div>
              <div class="source" v-for="s in evidence.memory" :key="s.ref">{{ s.ref }}</div>
              <div class="source" v-if="messages[sourceTurn].skills?.length">技能 · {{ messages[sourceTurn].skills?.map(s=>s.name).join('、') }}</div>
            </details>
          </div>
        </template>
      </div>
      <footer><SideDock workbench /></footer>
    </aside>
  </template>
</template>

<style scoped>
.wb-panel {
  --wash: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  --muted: var(--fg-faint);
  --gap: clamp(14px, 1.1vw, 18px);
  --card: var(--page-bg); /* 面板是浅灰底，卡片要比它亮一档 */
  position: fixed; inset: var(--chat-header-height, 54px) 0 0 auto; z-index: 3; width: var(--details-w);
  display: flex; flex-direction: column; text-align: left; color: var(--fg);
  background: var(--rail-bg); border-left: 1px solid var(--line-soft);
  font-size: var(--font-control); line-height: 1.55; overflow-wrap: anywhere;
}
:root[data-theme='dark'] .wb-panel { --card: var(--tile-bg); }
.wb-backdrop { display: none; }
button, select, input { color: inherit; background: none; border: 0; padding: 0; font: inherit; text-align: inherit; min-width: 0; }
button, summary, select { cursor: pointer; }
button:disabled { opacity: .6; cursor: default; }
a { color: var(--action-ink); text-decoration: none; }
:is(a, button, select, summary):focus-visible { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: -2px; }
.ico, .icon-btn { display: inline-grid; place-items: center; flex: none; }
.ico :deep(svg), .icon-btn :deep(svg) { width: 17px; height: 17px; }
.icon-btn { color: var(--fg-dim); width: 30px; height: 30px; border-radius: 50%; }
header, nav, .bar, .link, .review, .live-line, summary { display: flex; align-items: center; gap: 8px; }
header { padding: 13px var(--gap) 11px; gap: 4px; }
.brand { width: 19px; height: 19px; color: var(--fg-dim); margin-right: 4px; }
strong { font-size: 15px; flex: 1; font-weight: 600; }
nav { margin: 0 var(--gap); padding: 2px; border-radius: 10px; gap: 2px; background: var(--chip-bg); }
nav button { flex: 1; min-height: 28px; border-radius: 8px; text-align: center; color: var(--fg); font-size: var(--font-caption); }
nav [aria-pressed=true] { font-weight: 600; background: var(--segment-on); box-shadow: var(--segment-shadow); }
nav span { font-variant-numeric: tabular-nums; margin-left: 4px; }
.panel-content { overflow-y: auto; overscroll-behavior: contain; }
.panel-content { flex: 1; min-height: 0; padding: 16px var(--gap) 12px; }
section { margin: 0 0 18px; }
.bar { justify-content: space-between; min-height: 24px; margin-bottom: 7px; }
h3 { margin: 0; font-size: var(--font-control); font-weight: 600; }
small, time, .meter, .file-locate, select { color: var(--muted); font-size: calc(var(--font-caption) - 1px); font-variant-numeric: tabular-nums; }
.bar > :first-child, summary small { margin-right: auto; }
select { max-width: 43%; text-overflow: ellipsis; }
option { color: var(--fg); background: var(--page-bg); }
.link, .more { color: var(--action-ink); font-size: var(--font-caption); gap: 4px; min-height: 28px; white-space: nowrap; }
.link:enabled:hover, .file-locate:hover span, .source a:hover { color: var(--fg); }
.live-line, .review, .more { width: 100%; padding: 6px 14px; border-radius: 17px; color: var(--action-ink); background: var(--wash); font-weight: 500; }
:is(.live-line, .review, .more):hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.live-line { min-height: 36px; margin-bottom: 16px; }
.live-line span:last-child { margin-left: auto; white-space: nowrap; }
.dot, .state i { width: 6px; height: 6px; flex: none; border-radius: 50%; background: currentColor; }
.task-box { padding: 13px 14px 14px; border-radius: var(--ui-radius); background: var(--card); }
.state { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; border-radius: 999px; color: var(--action-ink); background: var(--wash); padding: 2px 9px; }
.caution .state { color: var(--text-amber); background: color-mix(in srgb, var(--warn) 13%, transparent); }
.task-title, .snippet > span, .topic-label { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.task-title { font-weight: 500; line-height: 1.6; }
progress { display: block; width: 100%; height: 4px; margin: 13px 0 15px; accent-color: var(--accent); border: none; border-radius: 5px; overflow: hidden; }
progress::-webkit-progress-bar { background: var(--switch-off); }
progress::-webkit-progress-value { background: var(--accent); border-radius: 5px; }
.steps { display: grid; gap: 9px; margin: 10px 0 0; padding: 0; font-size: var(--font-caption); }
.wb-step { display: flex; align-items: start; gap: 9px; }
.mark { display: grid; place-items: center; flex: none; width: 16px; height: 16px; margin-top: 2px; border: 1px solid var(--tile-line); border-radius: 50%; font: 600 12px/1 system-ui; }
.wb-step small { display: block; margin-top: 2px; }
.wb-step.done .mark { border: 0; color: var(--action-ink); background: var(--wash); }
/* scoped-style-gate: allow doing done failed unchecked — 由步骤的 :class="s.status" 动态绑定 */
.wb-step.doing { color: var(--action-ink); }
.doing .mark { border: 2px dotted currentColor; }
.wb-step.failed, .issue { color: var(--danger); }
.wb-step.failed .mark { background: color-mix(in srgb, var(--danger) 10%, transparent); border: none; font-size: 15px; }
.wb-step.unchecked { color: var(--text-amber); }
:is(.failed, .unchecked) .mark { border-color: currentColor; }
div.issue { margin-top: 10px; font-size: var(--font-caption); }
.review { justify-content: center; min-height: 34px; margin-top: 14px; font-size: var(--font-caption); }
.snippet > span { -webkit-line-clamp: 4; }
.snippet { display: block; width: 100%; line-height: 1.7; padding: 11px 14px; border-radius: var(--ui-radius); background: var(--card); }
.snippet:hover, .output:hover { background: color-mix(in srgb, var(--fg) 4%, var(--card)); }
.filter { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; border: 1px solid transparent; border-radius: var(--button-radius); padding: 5px 11px; background: var(--chip-bg); color: var(--fg-dim); }
.filter:focus-within { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background: var(--input-bg); box-shadow: var(--focus-ring); }
input { width: 100%; outline: none; color: var(--fg); }
.output { background: var(--card); border-radius: var(--ui-radius); margin-bottom: 8px; }
.wb-file { display: grid; grid-template-columns: 42px minmax(0,1fr) 18px; align-items: center; gap: 10px; padding: 11px 10px 6px; color: inherit; }
.filename { overflow-wrap: anywhere; white-space: normal; font-size: var(--font-caption); font-weight: 500; }
.type { background: var(--wash); color: var(--action-ink); font-size: 11px; font-weight: 600; line-height: 42px; border-radius: 8px; text-align: center; overflow: hidden; }
.type[data-ext="PDF"], .type[data-ext^="PPT"] { color: var(--danger); background: color-mix(in srgb, var(--danger) 10%, transparent); }
.type[data-ext^="XLS"], .type[data-ext="CSV"] { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
.dl { color: var(--action-ink); }
.file-locate { display: flex; align-items: center; gap: 12px; padding: 0 12px 9px 62px; width: 100%; }
.file-locate span { color: var(--action-ink); }
/* 提问和执行记录各合成一张卡片，行与行之间只隔一条细线。 */
.topic { display: flex; width: 100%; align-items: baseline; gap: 10px; padding: 9px 14px; font-size: var(--font-caption); background: var(--card); }
.topic + .topic, .records details + details { border-top: 1px solid var(--line-soft); }
.bar + .topic { border-top-left-radius: var(--ui-radius); border-top-right-radius: var(--ui-radius); }
.topic:not(:has(+ .topic)) { border-bottom-left-radius: var(--ui-radius); border-bottom-right-radius: var(--ui-radius); }
.topic:hover { background: color-mix(in srgb, var(--fg) 4%, var(--card)); }
footer { border-top: 1px solid var(--line-soft); }
.topic-text { flex: 1; min-width: 0; }
.topic-text small { display: block; margin-top: 3px; color: var(--action-ink); }
.topic time { flex: none; }
.empty, .intro p { color: var(--fg-dim); margin: 8px 0 16px; }
.more { min-height: 34px; margin-top: 10px; text-align: center; }
summary { list-style: none; min-height: 40px; margin-inline: -8px; padding-inline: 8px; font-size: var(--font-caption); color: var(--fg); font-weight: 500; }
summary .ico { color: var(--fg-dim); }
.records { border-radius: var(--ui-radius); overflow: hidden; }
.records details { padding: 0 14px; background: var(--card); }
summary::-webkit-details-marker { display: none; }
summary::after { content: ''; flex: none; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); margin: -3px 4px 0 auto; }
details[open] > summary::after { transform: rotate(225deg); margin-top: 4px; }
details[open] { padding-bottom: 8px; }
.change, .command, .source { padding: 6px 0; font-size: var(--font-caption); }
.change { display: flex; align-items: center; gap: 8px; }
.change > div { flex: 1; }
.command { font: 12px/1.6 var(--ui-mono); }
.command b { font-weight: 600; }
.source-title { color: var(--muted); margin-top: 8px; font-size: 12px; }
.icon-btn:hover { color: var(--fg); background: var(--chip-bg); }
footer { flex: none; padding: 10px var(--gap) max(10px, env(safe-area-inset-bottom)); }
footer:empty { display: none; }
@media (max-width: 1279px) {
  .wb-panel { width: min(94vw, 380px); top: 0; z-index: 39; padding-top: env(safe-area-inset-top); box-shadow: var(--ui-shadow); }
  .wb-backdrop { display: block; position: fixed; inset: 0; z-index: 38; background: var(--overlay-bg); }
  .icon-btn { width: 40px; height: 40px; }
  input { font-size: 16px; }
  .topic, .review, .live-line, .more, nav button { min-height: 42px; }
  .live-line, .review, .more { border-radius: 21px; }
  .link { min-height: 40px; }
  .file-locate { min-height: 36px; }
}
@media (max-height: 480px) {
  header { padding-block: 2px; }
  .panel-content { padding-top: 8px; }
}
</style>
