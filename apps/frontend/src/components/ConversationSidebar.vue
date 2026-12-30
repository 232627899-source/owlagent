<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, computed, reactive, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { onEnter, onEscape } from '../utils/panelStack'; // 回车提交守卫（输入法候选词确认不误提交·七处同款已收口）
import { stepMenuFocus } from '../utils/focusScope';
import OwlSign from './chat/OwlSign.vue';
import { ICONS } from '../utils/icons';
import { conversationLabel, useHistorySearch, type HistoryHit } from '../utils/conversationHistory';
import { formatConvTime, formatFullTimeMin } from '../utils/datetime';
import { highlightParts } from '../utils/highlight';
import { stripThink } from '../utils/markdown';

interface ConvMeta {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  /** 对话消息（父组件本就传了完整对话）——用于"按内容搜索"，列表展示并不依赖它。 */
  messages?: { role?: string; content?: string }[];
}

const props = defineProps<{
  conversations: ConvMeta[];
  history?: { scope: string; next: string; loading: boolean; error: boolean; limit: number };
  currentId: string;
  menuOpen: boolean;
  generatingIds?: string[];
  /** 有"没发完草稿"的对话：id → 一小段草稿预览文字。侧栏据此在该对话下标"草稿：…"。 */
  draftPreviews?: Record<string, string>;
}>();
const generatingSet = computed(() => new Set(props.generatingIds ?? []));
/** 某对话该不该显示"草稿"标记：它有草稿，且**不是正打开着的这条**（正在看的那条输入框就在眼前，不必再标）。 */
function draftHint(id: string): string {
  if (id === props.currentId) return '';
  return props.draftPreviews?.[id] || '';
}
const emit = defineEmits<{
  (e: 'new'): void;
  (e: 'earlier'): void;
  (e: 'remember', rows: HistoryHit[]): void;
  (e: 'open', id: string): void;
  (e: 'rename', payload: { id: string; title: string }): void;
  (e: 'remove', ids: string[]): void;
  (e: 'export', id: string): void;
  (e: 'journal', id: string): void;
  (e: 'pin', id: string): void;
  (e: 'open-channels'): void;
}>();

// —— 操作菜单（导出此对话 / 重命名 / 删除 / 置顶）：桌面右键或行尾「更多操作」、触屏长按均可唤出 ——
const ctxMenu = ref<{ x: number; y: number; c: ConvMeta } | null>(null);
function openCtxAt(clientX: number, clientY: number, c: ConvMeta) {
  ctxMenu.value = { x: Math.max(8, clientX), y: Math.max(8, clientY), c };
}
function openCtx(e: MouseEvent, c: ConvMeta) {
  openCtxAt(e.clientX, e.clientY, c);
}
const ctxPanel = ref<HTMLElement>();
let ctxOpener: HTMLElement | null = null;
// Mac 键盘没有菜单键，行尾按钮让键盘也能打开这份菜单。
function openCtxFrom(e: MouseEvent, c: ConvMeta) {
  const button = e.currentTarget as HTMLElement;
  const box = button.getBoundingClientRect();
  openCtxAt(box.left, box.bottom + 4, c);
  ctxOpener = button;
}
watch(ctxMenu, menu => {
  if (menu) { ctxPanel.value?.focus({ preventScroll: true }); return; }
  // 改名和删除会把焦点交给行内的输入框、确认条，其余情况回到打开菜单的按钮。
  if (!editingId.value && !confirmId.value && document.activeElement === document.body && ctxOpener?.isConnected) ctxOpener.focus({ preventScroll: true });
  ctxOpener = null;
}, { flush: 'post' });
// —— 触屏长按打开操作菜单（手机/平板没有右键，否则导出/置顶等点不到，铁律5b 触屏可点）——
let lpTimer: ReturnType<typeof setTimeout> | undefined;
let lpStart = { x: 0, y: 0 };
let longPressed = false;
function onTouchStart(e: TouchEvent, c: ConvMeta) {
  const t = e.touches[0];
  if (!t) return;
  lpStart = { x: t.clientX, y: t.clientY };
  longPressed = false;
  cancelLp();
  lpTimer = setTimeout(() => {
    lpTimer = undefined;
    longPressed = true;
    openCtxAt(lpStart.x, lpStart.y, c);
  }, 500);
}
function onTouchMove(e: TouchEvent) {
  const t = e.touches[0];
  if (t && (Math.abs(t.clientX - lpStart.x) > 10 || Math.abs(t.clientY - lpStart.y) > 10)) cancelLp();
}
function onTouchEnd(e: TouchEvent) {
  // 长按已触发 → 阻止浏览器合成的那次 click（否则会立刻点到遮罩把刚开的菜单关掉）。
  if (longPressed) e.preventDefault();
  cancelLp();
}
function cancelLp() {
  if (lpTimer) {
    clearTimeout(lpTimer);
    lpTimer = undefined;
  }
}
function ctxExport() {
  if (ctxMenu.value) { remember(ctxMenu.value.c.id); emit('export', ctxMenu.value.c.id); }
  ctxMenu.value = null;
}
function ctxPin() {
  if (ctxMenu.value) { remember(ctxMenu.value.c.id); emit('pin', ctxMenu.value.c.id); }
  ctxMenu.value = null;
}
function ctxRename() {
  if (ctxMenu.value) startRename(ctxMenu.value.c);
  ctxMenu.value = null;
}
function ctxJournal() {
  if (ctxMenu.value) emit('journal', ctxMenu.value.c.id);
  ctxMenu.value = null;
}
function ctxDelete() {
  if (ctxMenu.value) confirmId.value = ctxMenu.value.c.id; // 复用行内确认条，防误删
  ctxMenu.value = null;
}
// 「复制会话 id」菜单项已按用户 2026-08-15 指令去掉（没啥用）——菜单只留 置顶/导出/重命名/删除。

// —— 响应式：宽屏左侧悬浮常驻；窄屏(<1100)作抽屉浮层（带遮罩），避免遮挡居中对话 ——
const WIDE = '(min-width: 1100px)';
const isWide = ref(window.matchMedia(WIDE).matches);
let mql: MediaQueryList | undefined;
function onMql(e: MediaQueryListEvent) {
  isWide.value = e.matches;
  drawerOpen.value = false;
}

// 只记住桌面侧栏偏好。窄屏抽屉是临时状态，不跨界面尺寸或刷新。
const STORE = 'owlagent.convPanel';
const desktopClosed = ref(localStorage.getItem(STORE) === 'closed');
const drawerOpen = ref(false);
const collapsed = computed(() => isWide.value ? desktopClosed.value : !drawerOpen.value);
function setCollapsed(v: boolean) {
  if (!isWide.value) {
    drawerOpen.value = !v;
    return;
  }
  desktopClosed.value = v;
  localStorage.setItem(STORE, v ? 'closed' : 'open');
}
const handle = ref<HTMLButtonElement>();
function dismissDrawer() {
  if (isWide.value || collapsed.value) return;
  setCollapsed(true);
  nextTick(() => handle.value?.focus({ preventScroll: true }));
}

function openDrawer() {
  if (!isWide.value) setCollapsed(false);
}
defineExpose({ dismissDrawer, openDrawer });
const listEl = ref<HTMLElement | null>(null);

const query = ref('');
const wrapTitles = ref(true);
const { hits: serverHits, busy: searching, failed: searchFailed, next: nextResult, fetchResults } =
  useHistorySearch(query, () => props.history?.scope || '');

// 远端结果在点开或操作时才登记，关闭搜索后不会把未看的旧记录全塞进首页。
function remember(id: string) {
  const record = serverHits.value.get(id);
  if (!record) return;
  const { where: _where, snippet: _snippet, ...meta } = record;
  emit('remember', [meta]);
}
const removed = new Set<string>();
function removeRows(ids: string[]) {
  for (const id of ids) {
    removed.add(id);
    serverHits.value.delete(id);
  }
  emit('remove', ids);
}
watch(query, () => {
  clearSel();
  confirmId.value = null;
  ctxMenu.value = null;
  if (listEl.value) listEl.value.scrollTop = 0;
});
// 每次输入只扫一遍已打开的正文。思考过程和正文分开，摘要只显示用户在对话里能看到的内容。
const localHits = computed(() => {
  const q = query.value.trim().toLowerCase();
  const results = new Map<string, string>();
  if (!q) return results;
  for (const c of props.conversations) {
    if (conversationLabel(c.title).toLowerCase().includes(q)) {
      results.set(c.id, '');
      continue;
    }
    for (const m of c.messages || []) {
      const raw = m.content || '';
      const text = m.role === 'assistant' && raw.includes('<') ? stripThink(raw) : raw;
      const idx = text.toLowerCase().indexOf(q);
      if (idx < 0) continue;
      const start = Math.max(0, idx - 16);
      const end = Math.min(text.length, idx + q.length + 24);
      const excerpt = text.slice(start, end).replace(/\s+/g, ' ').trim();
      results.set(c.id, (start > 0 ? '…' : '') + excerpt + (end < text.length ? '…' : ''));
      break;
    }
  }
  return results;
});
function snippetFor(c: ConvMeta): string {
  return localHits.value.get(c.id) ?? serverHits.value.get(c.id)?.snippet ?? '';
}
const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  let list: ConvMeta[];
  if (q) {
    const byId = new Map<string, ConvMeta>();
    for (const c of serverHits.value.values()) if (!removed.has(c.id)) byId.set(c.id, c);
    for (const c of props.conversations) {
      if (localHits.value.has(c.id) || serverHits.value.get(c.id)?.where === 'content') byId.set(c.id, c);
      else byId.delete(c.id);
    }
    list = [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  } else {
    const limit = props.history?.next ? props.history.limit : Infinity;
    let count = 0;
    list = props.conversations.filter(c => c.pinned || ++count <= limit || c.id === props.currentId || generatingSet.value.has(c.id));
  }
  return list.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
});

// 只标出相邻日期分组的开头，不改变会话顺序或框选索引。
const sections = computed(() => {
  if (shown.value.length < 9 || query.value.trim()) return [];
  const today = new Date();
  const since = (days: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days).getTime();
  const week = since(6), month = since(29);
  let previous = '';
  return shown.value.map(c => {
    const label = c.pinned ? uiText('置顶') : c.updatedAt >= week ? uiText('近 7 天') : c.updatedAt >= month ? uiText('近 30 天') : uiText('更早');
    const heading = label === previous ? '' : label;
    previous = label;
    return heading;
  });
});

// —— 选择 / 框选 ——
const selected = ref<Set<string>>(new Set());
const confirmingDel = ref(false); // 批量删除二次确认（应用内行内确认，替代浏览器原生弹框、与全站风格一致）
// 选择数一变（含删除后清空、或又改了勾选）就撤销待确认态——避免"待确认数"与实际选择对不上。
watch(
  () => selected.value.size,
  () => {
    confirmingDel.value = false;
  },
);
function toggleSel(id: string) {
  const s = new Set(selected.value);
  s.has(id) ? s.delete(id) : s.add(id);
  selected.value = s;
}
function clearSel() {
  selected.value = new Set();
}
/**
 * 「点任何地方的空白处取消框选」（用户 2026-06）：全局 mousedown——
 * 列表内(框选/点记录)交给 onDown/onItemClick/onUp；其余只要不是按钮/输入/选择工具条，一律取消框选。
 */
function onGlobalMouseDown(e: MouseEvent) {
  if (!selected.value.size) return;
  const t = e.target as HTMLElement | null;
  if (!t) return;
  if (t.closest('.cs-list, .cs-selbar, button, input')) return;
  clearSel();
}
function doRemoveSelected() {
  const ids = Array.from(selected.value);
  if (!ids.length) return;
  removeRows(ids);
  clearSel();
}

const mq = reactive({ active: false, left: 0, top: 0, w: 0, h: 0 });
let p0 = { x: 0, y: 0 };
let dragging = false;
let justMarqueed = false;
let downOnItem = false; // 本次按下是否落在某条记录上（用于「点空白取消框选」）

function localPt(e: MouseEvent) {
  const el = listEl.value!;
  const r = el.getBoundingClientRect();
  return { x: e.clientX - r.left + el.scrollLeft, y: e.clientY - r.top + el.scrollTop };
}
function onDown(e: MouseEvent) {
  if (e.button !== 0) return;
  justMarqueed = false; // 新一次交互开始，清掉可能残留的抑制标记
  confirmId.value = null; // 开始框选时收起可能残留的删除确认
  const t = e.target as HTMLElement;
  // 落在按钮/输入/勾选圈上时，交给它们自己处理，不启动框选。
  if (t.closest('button, input, .cs-check')) return;
  // 记录这次按下是否落在某条记录上——用于「点空白处取消框选」（用户 2026-06）。
  downOnItem = !!t.closest('.cs-item');
  p0 = localPt(e);
  dragging = false;
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}
function onMove(e: MouseEvent) {
  const p = localPt(e);
  if (!dragging) {
    if (Math.abs(p.x - p0.x) < 5 && Math.abs(p.y - p0.y) < 5) return;
    dragging = true;
  }
  const left = Math.min(p0.x, p.x);
  const top = Math.min(p0.y, p.y);
  mq.active = true;
  mq.left = left;
  mq.top = top;
  mq.w = Math.abs(p.x - p0.x);
  mq.h = Math.abs(p.y - p0.y);
  // 命中检测：列表为单列，按各项 offsetTop 区间与框选 Y 范围相交判定。
  const bottom = top + mq.h;
  const next = new Set<string>();
  listEl.value?.querySelectorAll<HTMLElement>('.cs-item').forEach((el) => {
    const it = el.offsetTop;
    const ib = el.offsetTop + el.offsetHeight;
    if (ib > top && it < bottom) {
      const id = el.dataset.id;
      if (id) next.add(id);
    }
  });
  selected.value = next;
}
function onUp() {
  window.removeEventListener('mousemove', onMove);
  window.removeEventListener('mouseup', onUp);
  if (dragging) justMarqueed = true; // 抑制随后的 click（避免误打开）
  // 纯点击（没框选拖动）且落在列表空白处 → 取消已有框选（用户：点空白可取消框选）。
  else if (!downOnItem && selected.value.size) clearSel();
  mq.active = false;
  dragging = false;
}

// 单条删除的行内确认（防手滑误删）：点垃圾桶先进入确认态，再点"删除"才真删。
const confirmId = ref<string | null>(null);
function askDelete(id: string) {
  confirmId.value = id;
}
function doDelete(id: string) {
  confirmId.value = null;
  removeRows([id]);
}

function onItemClick(c: ConvMeta) {
  if (longPressed) {
    longPressed = false; // 刚长按打开了菜单——别再把这次"点"当成打开对话
    return;
  }
  if (confirmId.value === c.id) return; // 本条正在确认删除，交给确认条处理
  confirmId.value = null; // 点别处 → 收起可能残留的确认
  if (justMarqueed) {
    justMarqueed = false;
    return;
  }
  if (selected.value.size) {
    toggleSel(c.id); // 选择模式下单击切换选择，而非打开
    return;
  }
  remember(c.id);
  emit('open', c.id);
  if (!isWide.value) setCollapsed(true); // 窄屏：打开后收起抽屉，露出对话
}
function onNew() {
  emit('new');
  clearSel();
  if (!isWide.value) setCollapsed(true);
}

// —— 重命名 ——
const editingId = ref<string | null>(null);
const editTitle = ref('');
function startRename(c: ConvMeta) {
  confirmId.value = null;
  editingId.value = c.id;
  editTitle.value = c.title || '';
  // 重命名输入框在 v-for 内，用查询拿当前那个（避免 v-for 模板 ref 收集成数组）。
  nextTick(() => {
    const el = listEl.value?.querySelector<HTMLInputElement>('.cs-rename');
    el?.focus();
    el?.select();
  });
}
function commitRename() {
  if (editingId.value === null) return; // 取消后 blur 再次触发时跳过
  const id = editingId.value;
  const title = editTitle.value.trim();
  editingId.value = null;
  const orig = props.conversations.find((c) => c.id === id)?.title || serverHits.value.get(id)?.title || '';
  if (title && title !== orig) { remember(id); emit('rename', { id, title }); }
}
function cancelRename() {
  editingId.value = null;
}
/** 回车提交守卫：中文输入法用回车「确认候选词」时不该当成"提交改名"（与主输入框同款：isComposing 为现代标准、
 *  keyCode===229 是部分输入法/浏览器的兜底信号）。对话标题多是中文，最容易踩这个坑——半截名被回车提交掉。 */

function fmt(ts: number): string {
  const [day, time] = formatConvTime(ts).split(' ');
  if (day === '今天') return time;
  if (day === '昨天') return uiText('昨天');
  // 往年的日期分两行保留年份。
  return day.replace(/^(\d{4})\//, '$1\n');
}

function onCtxEsc(e: KeyboardEvent) {
  if (e.key === 'Escape' && ctxMenu.value) ctxMenu.value = null;
}
function onToggleSidebar(): void {
  setCollapsed(!collapsed.value);
}
onMounted(() => {
  mql = window.matchMedia(WIDE);
  isWide.value = mql.matches;
  mql.addEventListener('change', onMql);
  window.addEventListener('keydown', onCtxEsc);
  window.addEventListener('mousedown', onGlobalMouseDown);
  window.addEventListener('owlagent:toggle-sidebar', onToggleSidebar);
});
onBeforeUnmount(() => {
  mql?.removeEventListener('change', onMql);
  window.removeEventListener('mousemove', onMove);
  window.removeEventListener('mouseup', onUp);
  window.removeEventListener('keydown', onCtxEsc);
  window.removeEventListener('mousedown', onGlobalMouseDown);
  window.removeEventListener('owlagent:toggle-sidebar', onToggleSidebar);
});
</script>

<template>
  <!-- 收起时：左侧把手，点开侧栏 -->
  <button v-if="collapsed" ref="handle" class="cs-handle" title="对话记录与工作区菜单" aria-label="对话记录" @click="setCollapsed(false)">
    <span class="ic" v-html="ICONS.sidebar"></span>
  </button>

  <slot v-if="collapsed && isWide" name="footer" :compact="true" />
  <!-- 窄屏抽屉遮罩 -->
  <div v-if="!collapsed && !isWide" class="cs-scrim" @click="setCollapsed(true)"></div>

  <aside v-if="!collapsed" class="cs-panel" :class="{ drawer: !isWide, 'menu-open': menuOpen }"
         @keydown.esc="!isWide && !ctxMenu && !editingId && !query && dismissDrawer()">
    <div class="cs-brand" data-drag>
      <span class="cs-brand-name"><OwlSign />OwlAgent</span>
      <button class="cs-collapse" title="收起" aria-label="收起" @click="setCollapsed(true)">
        <span class="ic" v-html="ICONS.sidebar"></span>
      </button>
    </div>
    <button class="cs-new" @click="onNew">
      <span class="ic" v-html="ICONS.new"></span>
      <span>新对话</span>
    </button>

    <div v-if="conversations.length || history?.next || query" class="cs-searchwrap">
      <span class="ic" aria-hidden="true" v-html="ICONS.search"></span>
      <input
        v-model="query"
        class="cs-search"
        type="text"
        placeholder="搜索对话" aria-label="搜索对话标题或内容"
        spellcheck="false"
        @keydown.esc="query && onEscape($event, () => query = '')"
      />
      <!-- 一键清除搜索：有输入才现（无输入不占视线）。搜到"没有匹配"是死角、原先只能手动删字才能回到全部——这里点一下即回。 -->
      <button
        v-if="query"
        class="cs-search-clear"
        type="button"
        title="清除搜索"
        aria-label="清除搜索"
        @click="query = ''"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>

    <div class="cs-bar">
      <button class="cs-bar-title" type="button" :aria-pressed="wrapTitles"
        :title="wrapTitles ? '单行显示标题' : '显示完整标题'" @click="wrapTitles = !wrapTitles">
        对话记录
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.4" aria-hidden="true">
          <path d="M2 3h12M2 8h9a2 2 0 0 1 0 4H9m2-2-2 2 2 2M2 12h3"/>
        </svg>
      </button>
      <button
        class="cs-channels"
        title="外部通道 · 对话记录"
        aria-label="外部通道"
        @click="emit('open-channels')"
      >
        <span class="ic" v-html="ICONS.channel"></span>
        <span>外部通道</span>
      </button>
    </div>

    <!-- 选择工具条（框选/勾选后出现） -->
    <div v-if="selected.size" class="cs-selbar">
      <template v-if="!confirmingDel">
        <span role="status">{{ $ui('已选 {0} 项', [selected.size]) }}</span>
        <span class="cs-selbar-ops">
          <button class="cs-del" @click="confirmingDel = true">删除</button>
          <button class="cs-cancel" @click="clearSel">取消</button>
        </span>
      </template>
      <template v-else>
        <span role="status">{{ $ui('删除这 {0} 项？不可撤销', [selected.size]) }}</span>
        <span class="cs-selbar-ops">
          <button class="cs-del sure" @click="doRemoveSelected">确认删除</button>
          <button class="cs-cancel" @click="confirmingDel = false">取消</button>
        </span>
      </template>
    </div>

    <div ref="listEl" class="cs-list" @mousedown="onDown" @scroll.passive="ctxMenu = null">
      <!-- 空状态（15 篇三）：不是冷冰冰"暂无数据"，而是讲清"这是什么" + 给一个能直接点的召唤动作 -->
      <div v-if="!conversations.length && !history?.next && !query.trim()" class="cs-empty cs-empty-rich">
        <span class="ic cs-empty-ic" v-html="ICONS.history"></span>
        <p class="cs-empty-title">还没有对话</p>
        <p class="cs-empty-sub">发送第一条消息后，对话会显示在这里。</p>
        <button class="cs-empty-cta" type="button" @click="onNew">＋ 开始新对话</button>
      </div>
      <div v-else-if="query.trim() && !shown.length && !searching && !searchFailed" class="cs-empty" role="status">没有匹配的对话</div>

      <template v-for="(c, index) in shown" :key="c.id">
        <div v-if="sections[index]" class="cs-period">{{ sections[index] }}</div>
        <div
          class="cs-item"
          :class="{ on: c.id === currentId, sel: selected.has(c.id), editing: editingId === c.id }"
          :data-id="c.id"
          role="group"
          :aria-label="conversationLabel(c.title)"
          :aria-current="c.id === currentId ? 'true' : undefined"
          :tabindex="editingId === c.id ? -1 : 0"
          aria-keyshortcuts="Enter Space"
          @keydown.enter.self.prevent="onItemClick(c)"
          @keydown.space.self.exact.stop.prevent="!$event.repeat && !$event.isComposing && toggleSel(c.id)"
          @click="onItemClick(c)"
          @contextmenu.prevent="openCtx($event, c)"
          @touchstart.passive="onTouchStart($event, c)"
          @touchmove.passive="onTouchMove($event)"
          @touchend="onTouchEnd($event)"
          @touchcancel="cancelLp"
        >
          <button type="button" role="checkbox" class="cs-check" :class="{ checked: selected.has(c.id) }" title="选择"
            :aria-checked="selected.has(c.id)" :aria-label="'选择 ' + conversationLabel(c.title)" @click.stop="toggleSel(c.id)"></button>
          <span v-if="generatingSet.has(c.id)" class="cs-gen" title="生成中…"></span>

          <!-- 删除确认条（防手滑）：点垃圾桶进入此态，需再点"删除"才真删 -->
          <!-- @mousedown.stop：阻止冒泡到列表的框选处理，否则 mousedown 会先清掉确认态、把"删除"按钮卸载，导致点击落空 -->
          <div v-if="confirmId === c.id" class="cs-confirm" @mousedown.stop @click.stop>
            <span class="cs-confirm-q">删除？</span>
            <button class="cs-confirm-yes" @click.stop="doDelete(c.id)">删除</button>
            <button class="cs-confirm-no" @click.stop="confirmId = null">取消</button>
          </div>
          <input
            v-else-if="editingId === c.id"
            v-model="editTitle"
            class="cs-rename"
            maxlength="40"
            @click.stop
            @keydown.enter="onEnter($event, commitRename)"
            @keydown.esc="onEscape($event, cancelRename)"
            @blur="commitRename"
          />
          <template v-else>
            <span class="cs-title">
              <span class="cs-name" :class="{ wrapping: wrapTitles || query.trim() }" :title="conversationLabel(c.title)"
                ><span v-if="c.pinned" class="cs-pin" title="已置顶" v-html="ICONS.pin"></span
                ><template v-for="(tp, ti) in highlightParts(conversationLabel(c.title), query)" :key="'t' + ti"
                  ><mark v-if="tp.hit" class="cs-hit">{{ tp.text }}</mark
                  ><template v-else>{{ tp.text }}</template></template
                ></span
              ><span v-if="snippetFor(c)" class="cs-snippet"
                ><template v-for="(sp, si) in highlightParts(snippetFor(c), query)" :key="'s' + si"
                  ><mark v-if="sp.hit" class="cs-hit">{{ sp.text }}</mark
                  ><template v-else>{{ sp.text }}</template></template
                ></span
              ><span v-if="draftHint(c.id)" class="cs-draft" title="这条对话里还有没发完的草稿"
                ><span class="cs-draft-tag">草稿</span>{{ draftHint(c.id) }}</span
              >
            </span>
            <span class="cs-meta">
              <span class="cs-time" :title="formatFullTimeMin(c.updatedAt)">{{ fmt(c.updatedAt) }}</span>
              <span class="cs-ops">
                <button class="cs-op" title="重命名" @click.stop="startRename(c)">
                  <span class="ic" v-html="ICONS.edit"></span>
                </button>
                <button class="cs-op del" title="删除" @click.stop="askDelete(c.id)">
                  <span class="ic" v-html="ICONS.trash"></span>
                </button>
                <button class="cs-op more" title="更多操作" aria-haspopup="menu" :aria-expanded="ctxMenu?.c.id === c.id" @click.stop="openCtxFrom($event, c)">
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
                </button>
              </span>
            </span>
          </template>
        </div>
      </template>

      <template v-if="query.trim()">
        <div v-if="searching" class="cs-progress" role="status">正在搜索全部对话…</div>
        <button v-else-if="nextResult || searchFailed" type="button" class="cs-more" @click="fetchResults">
          {{ searchFailed ? '历史搜索未完成，重试' : '显示更多搜索结果' }}
        </button>
      </template>
      <button v-else-if="history?.next" type="button" class="cs-more" :disabled="history.loading" @click="emit('earlier')">
        {{ history.loading ? '正在加载…' : history.error ? '加载失败，重试' : '加载更早的对话' }}
      </button>

      <!-- 框选矩形 -->
      <div
        v-if="mq.active"
        class="cs-marquee"
        :style="{ left: `${mq.left}px`, top: `${mq.top}px`, width: `${mq.w}px`, height: `${mq.h}px` }"
      ></div>
    </div>

    <slot name="footer" :compact="false" />
  </aside>

  <!-- 右键菜单 -->
  <template v-if="ctxMenu">
    <div class="cs-ctx-backdrop" @click="ctxMenu = null" @contextmenu.prevent="ctxMenu = null"></div>
    <div ref="ctxPanel" class="cs-ctx" role="menu" tabindex="-1" :aria-label="conversationLabel(ctxMenu.c.title) + '的操作'"
         :style="{ '--x': `${ctxMenu.x}px`, '--y': `${ctxMenu.y}px` }" @keydown="ctxPanel && stepMenuFocus($event, ctxPanel)" @keydown.tab.prevent="ctxMenu = null" @keydown.esc.stop.prevent="ctxMenu = null">
      <div class="cs-ctx-title">{{ conversationLabel(ctxMenu.c.title) }}</div>
      <button class="cs-ctx-item" type="button" role="menuitem" @click="ctxPin">
        <span class="ic" v-html="ICONS.pin"></span>{{ ctxMenu.c.pinned ? '取消置顶' : '置顶' }}
      </button>
      <button class="cs-ctx-item" type="button" role="menuitem" @click="ctxExport">
        <span class="ic" v-html="ICONS.history"></span>导出此对话
      </button>
      <button class="cs-ctx-item" type="button" role="menuitem" @click="ctxJournal">
        <span class="ic" v-html="ICONS.logs"></span>会话日志（按来源查看 / 分叉）
      </button>
      <button class="cs-ctx-item" type="button" role="menuitem" @click="ctxRename">
        <span class="ic" v-html="ICONS.edit"></span>重命名
      </button>
      <button class="cs-ctx-item del" type="button" role="menuitem" @click="ctxDelete">
        <span class="ic" v-html="ICONS.trash"></span>删除
      </button>
    </div>
  </template>
</template>

<style scoped>
.cs-more, .cs-progress {
  display: block;
  width: 100%;
  margin: 8px 0;
  padding: 10px 8px;
  color: var(--fg-dim);
  font: inherit;
  font-size: 13px;
  text-align: center;
  border: 0;
  border-radius: 9px;
  background: transparent;
}
.cs-more { color: var(--action-ink); cursor: pointer; }
.cs-more:hover { background: var(--nav-active); }
.cs-more:disabled { cursor: progress; }
.cs-item:focus-visible, .cs-more:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
/* 把手（收起态） */
.cs-handle {
  position: fixed;
  z-index: 5;
  top: 7px;
  left: 9px;
  width: 40px;
  height: 40px;
  display: grid;
  place-items: center;
  background: transparent;
  border: 0;
  cursor: pointer;
  color: var(--fg);
  border-radius: 50%;
}
.cs-handle:hover { background: var(--chip-bg); }
.cs-handle .ic { width: 20px; height: 20px; }
@media (max-height: 450px) { .cs-handle { top: 3px; } }
.cs-scrim {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: var(--overlay-bg);
}

.cs-panel {
  position: fixed;
  inset: 0 auto 0 0;
  z-index: 4;
  width: var(--sidebar-w);
  background: var(--rail-bg);
  border-right: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  padding: 0 10px max(8px, env(safe-area-inset-bottom));
}
.cs-panel.menu-open { z-index: 41; }
.cs-panel.drawer { width: min(304px, 87vw); z-index: 41; box-shadow: var(--ui-shadow); }
.cs-brand, .cs-new {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  padding-inline: 10px;
  color: var(--fg);
}
.cs-brand { height: 54px; font-size: 16px; font-weight: 600; letter-spacing: -.01em; }
.cs-brand-name { display: contents; }
.cs-brand .cs-collapse { margin-left: auto; }
.cs-new {
  background: var(--primary-fill);
  color: white;
  border: 0;
  border-radius: var(--button-radius);
  justify-content: center;
  margin: 8px 3px 9px;
  padding-inline: 13px;
  height: 36px;
  font: inherit;
  font-size: var(--font-control);
  font-weight: 600;
  cursor: pointer;
}
.cs-new:hover { background: var(--primary-hover); }
.cs-new .ic, .cs-searchwrap .ic { width: 17px; height: 17px; display: flex; }
.cs-searchwrap .ic { position: absolute; top: 9px; left: 11px; pointer-events: none; }
.cs-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 12px 7px 6px 11px; /* 和下面每一行的标题左对齐 */
}
.cs-bar-title:hover, .cs-bar-title[aria-pressed=true] { color: var(--action-ink); }
.cs-bar-title {
  display: flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  cursor: pointer;
  border: none;
  padding: 6px 0;
  margin-right: auto;
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg-dim);
  letter-spacing: 0.02em;
}
.cs-channels {
  display: flex; align-items: center; gap: 5px; padding: 5px;
  background: transparent; color: var(--fg-dim); font-size: 13px;
  border: 0; border-radius: 7px; cursor: pointer;
}
.cs-channels:hover { background: var(--nav-active); }
.cs-channels .ic { width: 15px; height: 15px; display: flex; }
.cs-collapse {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.cs-collapse:hover {
  color: var(--fg);
  background: var(--chip-bg);
}
.cs-collapse .ic {
  width: 16px;
  height: 16px;
  display: inline-flex;
}

.cs-selbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap; /* 「删除这几项？不可撤销」和按钮放不进一行时，按钮换到下一行 */
  gap: 6px 8px;
  padding: 6px 7px 6px 12px;
  margin-bottom: 8px;
  border-radius: 10px;
  background: var(--dialog-surface);
  box-shadow: var(--segment-shadow);
  font-size: var(--font-caption);
  color: var(--fg);
}
.cs-selbar-ops {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 100%;
  gap: 6px;
  margin-left: auto;
}
.cs-del,
.cs-cancel {
  flex: none;
  min-height: 26px;
  padding: 3px 8px;
  border-radius: var(--button-radius);
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.cs-cancel:hover { background: var(--chip-hover); }
.cs-del {
  order: 1; /* 要执行的在最右，取消在它左边 */
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.cs-del:hover { background: color-mix(in srgb, var(--danger) 13%, transparent); }
.cs-del.sure, .cs-del.sure:hover { color: #fff; background: var(--danger-fill); }

.cs-searchwrap {
  position: relative;
  color: var(--fg-dim);
  margin: 0 3px 3px;
}
.cs-search {
  width: 100%;
  padding: 0 32px 0 37px;
  height: 34px;
  border-radius: var(--button-radius);
  border: 1px solid transparent;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  font-family: inherit;
  outline: none;
}
.cs-search:focus {
  background: var(--input-bg);
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.cs-search::placeholder {
  color: var(--fg-dim);
}
/* 清除搜索的小×：贴在搜索框右内侧，安静的浅灰、悬停才亮起，不抢眼。 */
.cs-search-clear {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.cs-search-clear:hover {
  color: var(--fg);
  background: var(--chip-hover);
}
.cs-search-clear svg {
  width: 14px;
  height: 14px;
  display: block;
}
.cs-list {
  position: relative;
  flex: 1;
  overflow-y: auto;
  margin: 0 -4px;
  padding: 0 4px;
  user-select: none;
  /* 细滚动条（用户：滑块做细一些、更美观还省宽度；悬停手型）。
     只用 ::-webkit-scrollbar 定制宽度；不加 scrollbar-width（否则 Edge 忽略 webkit 宽度、滑块退回变粗）。 */
}
:root:not([data-ui='apple']) .cs-list::-webkit-scrollbar {
  width: 5px;
}
:root:not([data-ui='apple']) .cs-list::-webkit-scrollbar-track {
  background: transparent;
}
:root:not([data-ui='apple']) .cs-list::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--fg) 24%, transparent);
  border-radius: 999px;
  cursor: pointer;
}
:root:not([data-ui='apple']) .cs-list::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--fg) 42%, transparent);
  cursor: pointer;
}
.cs-empty {
  color: var(--fg-faint);
  font-size: 13px;
  text-align: center;
  padding: 28px 0;
}
/* 历史会话的"空状态"：温暖讲清这是什么 + 一个可直接点的"开始新对话"召唤动作（15 篇三） */
.cs-empty-rich {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  padding: 34px 16px;
}
.cs-empty-ic {
  width: 30px;
  height: 30px;
  margin-bottom: 6px;
  color: var(--fg-faint);
}
.cs-empty-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--fg-dim);
}
.cs-empty-sub {
  margin: 0;
  font-size: var(--font-caption);
  line-height: 1.55;
  color: var(--fg-faint);
}
.cs-empty-cta {
  margin-top: 14px;
  min-height: 32px;
  padding: 5px 16px;
  border-radius: var(--button-radius);
  border: 0;
  background: var(--chip-bg);
  color: var(--action-ink);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.cs-empty-cta:hover { color: var(--fg); background: var(--chip-hover); }

.cs-period {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 11px 5px;
  font-size: 12px;
  font-weight: 600;
  color: var(--fg-faint);
}
.cs-period:first-child { padding-top: 4px; }
.cs-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px; /* 标题与时间/操作的间距减半（用户 2026-06-11） */
  min-height: 38px;
  padding: 5px 10px;
  border-radius: 9px;
  color: var(--fg);
  cursor: pointer;
  border: 1px solid transparent;
}
.cs-item:hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
.cs-item.on { background: var(--nav-active); color: var(--action-ink); font-weight: 500; }
/* 选中：左侧亮边表示（替代原紫色小圆点，省下圆点占的宽度——用户 2026-06-11）。 */
.cs-item.sel {
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border-color: transparent;
  box-shadow: inset 3px 0 0 0 var(--accent);
}
/* 选择圆点：鼠标端隐藏（不占宽、选中用左侧亮边）；触屏端在 @media(hover:none) 显示以便多选。 */
.cs-check {
  display: none;
  position: relative;
  padding: 0;
  background: transparent;
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 1.5px solid var(--glass-border);
  transition: background 0.15s, border-color 0.15s;
}
.cs-check.checked {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 30%, transparent);
}
.cs-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cs-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: 1.5;
  font-size: var(--font-control);
}
.cs-name.wrapping {
  white-space: normal;
  word-break: break-all;
  overflow-wrap: anywhere;
}
/* 搜索命中的那几个字：主题高亮（覆盖浏览器给 <mark> 的默认亮黄），安静不刺眼、随主题走、稍加粗更好认。
   标题命中与内容片段命中共用它——命中处一眼可见，不必再逐字扫。 */
.cs-hit {
  padding: 0 1px;
  border-radius: 3px;
  color: inherit;
  font-weight: 600;
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
/* 命中词可能出现在片段末尾，窄屏也要能看全。 */
.cs-snippet {
  font-size: var(--font-caption);
  line-height: 1.55;
  color: var(--fg-dim);
  white-space: normal;
  overflow-wrap: anywhere;
}
.cs-snippet .cs-hit { display: inline-block; max-width: 100%; vertical-align: bottom; color: var(--action-ink); }
.cs-item:has(.cs-snippet) { padding-block: 8px; }
/* "还有没发完的草稿"提示：一行、暖色小标签 + 预览文字，超出省略号（安静极简、不喧宾夺主）。
   用 block + nowrap + 省略号，标签 inline 放行首——比 flex 更能让整行文字稳定截断。 */
.cs-draft {
  display: block;
  margin-top: 1px;
  font-size: var(--font-caption);
  line-height: 1.4;
  color: var(--fg-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cs-draft-tag {
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 7px;
  margin-right: 5px;
  vertical-align: -3px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 10%, var(--dialog-surface)); /* 选中那行是灰底，用不透明的浅蓝，字才看得清 */
}
/* 置顶小图钉：标题前的轻提示 */
.cs-pin {
  display: inline-block;
  width: 11px;
  height: 11px;
  margin-right: 4px;
  vertical-align: -1px;
  color: var(--accent);
}
.cs-pin :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}
/* 右侧固定宽度槽：常态显示时间，悬停淡出时间、淡入操作按钮——尺寸恒定，悬停不跳动 */
.cs-meta {
  position: relative;
  flex: 0 0 auto;
  width: 49px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  overflow: hidden;
}
.cs-time {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  color: var(--fg-faint);
  white-space: pre-line;
  overflow-wrap: anywhere;
  line-height: 1.05;
  text-align: right;
  transition: opacity 0.15s;
}
@media (hover: hover) {
  .cs-meta:lang(en) { width: 64px; }
}
/* 选中的行底色深一点，时间和草稿也要深一档才看得清。 */
.cs-item:is(.on, .sel) :is(.cs-time, .cs-draft) { color: var(--fg-dim); }
.cs-item:is(:hover,:focus-within) .cs-time {
  opacity: 0;
}
.cs-ops {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  gap: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s;
}
.cs-item:is(:hover,:focus-within) .cs-ops {
  opacity: 1;
  pointer-events: auto;
}
.cs-op {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.cs-item:is(:hover, :focus-within) .cs-meta { width: 82px; } /* 三个操作按钮的宽度，平时把位置留给标题 */
.cs-op:hover {
  color: var(--fg);
  background: var(--chip-bg);
}
.cs-op.del:hover {
  color: var(--danger);
}
.cs-op .ic {
  width: 15px;
  height: 15px;
  display: inline-flex;
}
.cs-rename {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--primary-fill) 70%, transparent);
  background: var(--input-bg);
  box-shadow: var(--focus-ring);
  color: var(--fg);
  font-size: var(--font-control);
  font-family: inherit;
  outline: none;
}

/* 单条删除的行内确认条 */
.cs-confirm {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
}
.cs-confirm-q {
  overflow-wrap: anywhere;
  flex: 1;
  min-width: 0;
  font-size: var(--font-caption);
  color: var(--fg);
}
.cs-confirm-yes,
.cs-confirm-no {
  flex: 0 0 auto;
  min-height: 26px;
  padding: 3px 12px;
  border-radius: var(--button-radius);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
  border: 0;
  color: var(--fg);
  background: var(--chip-bg);
}
.cs-confirm-no:hover { background: var(--chip-hover); }
.cs-confirm-yes {
  order: 1;
  color: #fff;
  background: var(--danger-fill);
}

/* 生成中指示：右上角脉冲点（不影响布局），让用户看到哪些对话在并发生成 */
.cs-gen {
  position: absolute;
  right: 9px;
  top: 9px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  pointer-events: none;
  animation: cs-pulse 1.3s ease-in-out infinite;
}
@keyframes cs-pulse {
  0% {
    box-shadow: 0 0 0 0 var(--accent-glow);
    opacity: 1;
  }
  70% {
    box-shadow: 0 0 0 6px transparent;
    opacity: 0.55;
  }
  100% {
    box-shadow: 0 0 0 0 transparent;
    opacity: 1;
  }
}

.cs-marquee {
  position: absolute;
  z-index: 2;
  border: 1px solid var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border-radius: 4px;
  pointer-events: none;
}

/* 右键菜单 */
.cs-ctx-backdrop {
  position: fixed;
  inset: 0;
  z-index: 58;
}
.cs-ctx {
  outline: none;
  position: fixed;
  z-index: 59;
  width: min(264px, 100vw - 16px);
  max-height: calc(100dvh - 16px);
  overflow-y: auto;
  overscroll-behavior: contain;
  left: var(--x);
  top: var(--y);
  /* 百分比取菜单自身的实际尺寸，保证换行、缩放后仍留在可视区。 */
  transform: translate(min(0px, 100vw - 8px - var(--x) - 100%), min(0px, 100dvh - 8px - var(--y) - 100%));
  padding: 6px;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
}
.cs-ctx-title {
  overflow-wrap: anywhere;
  padding: 4px 10px 7px;
  margin-bottom: 4px;
  border-bottom: 1px solid var(--line-soft);
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.cs-ctx-item {
  min-height: 30px;
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 5px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-control);
  text-align: left;
  cursor: pointer;
}
.cs-ctx-item .ic {
  width: 15px;
  height: 15px;
  flex: 0 0 auto;
  color: var(--fg-dim);
}
.cs-ctx-item.del {
  color: var(--danger);
}
.cs-ctx-item.del .ic {
  color: var(--danger);
}
/* 指到哪行哪行变蓝底白字，和系统菜单一样。写在删除项后面，红字也要换白。 */
.cs-ctx-item:is(:hover, :focus-visible), .cs-ctx-item:is(:hover, :focus-visible) .ic {
  color: #fff;
  background: var(--primary-fill);
}
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.cs-ctx-item:is(:hover, :focus-visible) { outline: 2px solid transparent; outline-offset: -2px; }
.cs-ctx-item.del:is(:hover, :focus-visible), .cs-ctx-item.del:is(:hover, :focus-visible) .ic { background: var(--danger-fill); }
@media (hover: none) { .cs-ctx-item { min-height: 44px; } .cs-new { height: 40px; } }

.ic :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}

/* —— 触屏无"悬停"：把靠悬停才露出的操作常驻，否则手机/平板上重命名·删除·多选完全点不到（铁律5b：触屏可点）。 —— */
@media (max-height: 450px) {
  .cs-brand-name { display: none; }
  .cs-brand { position: absolute; top: 5px; right: 10px; height: 38px; padding: 0; }
  .cs-collapse { width: 38px; height: 38px; }
  .cs-new { margin: 5px 44px 5px 0; height: 38px; }
  .cs-bar { margin-block: 3px; }
  .cs-selbar { margin-bottom: 3px; padding: 3px 6px; }
}

@media (hover: none) {
  .cs-meta { width: 78px; height: 38px; }
  .cs-op { width: 38px; height: 38px; }
  .cs-item:is(:hover, :focus-within) .cs-meta { width: 78px; }
  .cs-op.more { display: none; } /* 触屏长按整行就能打开同一份菜单 */
  .cs-ops {
    opacity: 1;
    pointer-events: auto;
  }
  .cs-del, .cs-cancel, .cs-confirm-yes, .cs-confirm-no, .cs-empty-cta { min-height: 40px; }
  .cs-collapse { width: 40px; height: 40px; }
  .cs-search { height: 40px; }
  .cs-searchwrap .ic { top: 12px; }
  .cs-time {
    opacity: 0; /* 与操作按钮共用右侧槽位：露出操作时让位，避免重叠 */
  }
  .cs-check {
    display: block; /* 触屏没有框选(鼠标交互)：常显选择圈，靠点选发起多选 */
    margin-right: 6px;
    opacity: 1;
  }
  .cs-check::after {
    content: '';
    position: absolute;
    inset: -11px; /* 圆点看着小，点按范围放大到够手指点 */
  }
}
</style>
