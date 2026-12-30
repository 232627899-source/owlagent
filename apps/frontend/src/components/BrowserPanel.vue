<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { appleKeys, hostOs, hostText } from '../utils/platform';
import { forwardedKey } from '../utils/browserKeys';
import { isImeEvent, onEnter } from '../utils/panelStack';
import { ref, onMounted, onBeforeUnmount } from 'vue';
import {
  browserNavigate,
  browserStatus,
  browserNav,
  browserGetMode,
  browserSetMode,
  browserScroll,
  browserClose,
  browserWheel,
  browserKey,
  browserInsert,
  browserMouse,
  browserScreenshotBlob,
  type BrowserStatus,
  type BrowserQueued,
} from '../api/browser';
import { createAsyncScope, type AsyncToken } from '../utils/asyncScope';
import { createObjectUrlScope } from '../utils/objectUrlScope';
import LineIcon from './studio/LineIcon.vue';
import { ICONS } from '../utils/icons';

/**
 * 篇18§6「内置浏览器」右侧实时画面面板（仅管理员）：
 * 不停取后端截图把内置独立浏览器的画面投在右侧；可输网址打开。**人工像操作正常浏览器一样**——
 * 直接在画面里点链接/按钮、**按住拖动**（解滑块验证、拖选文字）、滚轮滚动、点中网页输入框**直接打字（含中文输入法）**，
 * 无任何"另开输入框"的区别。**关面板≠关浏览器**——关面板只是停止观看（浏览器留着给 AI 继续用），要释放资源点「关闭浏览器」。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const url = ref('');
const urlFocused = ref(false); // 地址栏是否在编辑中：编辑时不自动同步当前网址，免打扰
const busy = ref(false);
const error = ref('');
const status = ref<BrowserStatus>({ up: false, url: '', title: '' });
const expanded = ref(false); // 面板放大/还原：放大后画面更接近 1:1，小目标（链接/滑块）更好点更好拖
const headed = ref(false); // 真窗口模式：开了下次会在桌面弹真 Edge 窗口（零延迟、可直接上手）；默认无窗口（云端也能用）
const frameUrl = ref(''); // 当前帧的 object URL（带登录态 fetch 来的 blob）
const kbd = ref<HTMLTextAreaElement | null>(null); // 覆盖在画面上的隐形输入框：接住键盘/输入法，直接打进网页
const composing = ref(false); // 中文输入法组合中

const asyncScope = createAsyncScope();
const frameUrls = createObjectUrlScope();
let frameTimer: number | undefined;
let statusTimer: number | undefined;
let frameRequest: { token: AsyncToken; controller: AbortController } | null = null;
const deferredTimers = new Set<number>();
let dragging = false; // 指针是否按下中（拖拽）
let lastMove = 0; // pointermove 节流时间戳
let mouseChain: Promise<unknown> = Promise.resolve(); // 鼠标动作顺序串行化，保证 按下→移动→松开 不乱序

const NORMAL_MS = 400; // 平时约 2.5 帧/秒
const DRAG_MS = 110; // 拖拽/交互时约 9 帧/秒：拖滑块时能看清实时位置

function setFrame(blob: Blob, token: AsyncToken): void {
  if (!asyncScope.isCurrent(token)) return;
  const next = frameUrls.create(blob);
  const prev = frameUrl.value;
  frameUrl.value = next;
  frameUrls.revoke(prev);
}

function clearFrame(): void {
  asyncScope.invalidate('frame');
  asyncScope.invalidate('status');
  frameRequest?.controller.abort();
  frameRequest = null;
  const prev = frameUrl.value;
  frameUrl.value = '';
  frameUrls.revoke(prev);
}

async function pollFrame() {
  // 标签页被切走/最小化、或浏览器根本没开（空面板/AI 已关掉）时不取画面：否则会对 /screenshot 空打一堆 409，白耗流量与后端（长时间挂着抓取、或面板空开时尤甚）。
  if (asyncScope.disposed || frameRequest || document.hidden || !status.value.up) return;
  const token = asyncScope.next('frame');
  const controller = new AbortController();
  frameRequest = { token, controller };
  try {
    const blob = await browserScreenshotBlob(controller.signal);
    if (!asyncScope.isCurrent(token)) return;
    if (blob) setFrame(blob, token);
  } finally {
    if (frameRequest?.token === token) frameRequest = null;
  }
}

function startFrames(ms: number): void {
  if (asyncScope.disposed) return;
  if (frameTimer !== undefined) clearInterval(frameTimer);
  frameTimer = window.setInterval(pollFrame, ms);
}

function schedule(callback: () => void, ms: number): void {
  if (asyncScope.disposed) return;
  const timer = window.setTimeout(() => {
    deferredTimers.delete(timer);
    if (!asyncScope.disposed) callback();
  }, ms);
  deferredTimers.add(timer);
}

async function refreshStatus() {
  if (asyncScope.disposed || document.hidden) return; // 不可见时不轮询状态；切回可见由 visibilitychange 立即补刷
  const token = asyncScope.next('status');
  try {
    const s = await browserStatus();
    if (!asyncScope.isCurrent(token)) return;
    const wasUp = status.value.up;
    status.value = s;
    // 地址栏跟随当前页（像真浏览器）；正在编辑（聚焦）时不打扰。
    if (s.up && s.url && !urlFocused.value && s.url !== url.value) {
      url.value = s.url;
    }
    // 浏览器已被关掉（AI 关掉 / 崩了）→ 清掉停留的旧画面、回到空态，别让人盯着一张已失效的截图。
    if (wasUp && !s.up) clearFrame();
    // 浏览器刚起来（多半是 AI/引擎打开的，而非面板手动打开）→ 立刻补取一帧，别等下个帧轮询，免得"AI 已开网页、面板却空着等几秒"。
    if (!wasUp && s.up) void pollFrame();
  } catch {
    /* 取状态失败忽略 */
  }
}

// 判断地址栏输入像「网址」还是「搜索词」——像真浏览器地址栏：带协议 / 合法域名(纯 ASCII·含点) / IP / localhost 当网址，其余（含中文、含空格、无点）当搜索词。
function looksLikeUrl(s: string): boolean {
  if (/^https?:\/\//i.test(s)) return true; // 已带协议
  if (/\s/.test(s)) return false; // 含空格 → 搜索词（网址不含空格）
  const host = s.split(/[/?#]/)[0].replace(/:\d+$/, ''); // 取主机部分、去端口
  if (host === 'localhost') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
  return /^[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(host); // 形如 域名.tld（纯 ASCII、有点、顶级是字母）
}

/**
 * T105（云端公开模式）：内置浏览器全后端只有一个实例。别人正在用时后端回的是 **202 + {queued:true,…}**，
 * 不是 4xx（apiPost 不会抛）——不接就会「点了没任何反应」。这里把后端那句话（含还要等多久）原样亮出来；
 * 返回 true 即「本次被排队了」，调用方当场 return、不要把面板改成「仿佛干成了」的样子。本地/桌面模式恒不出现。
 */
function queuedNote(r: BrowserQueued | undefined | null): boolean {
  if (!r?.queued) return false;
  error.value = r.error || uiText('内置浏览器正被别人使用，已为您排队，稍后再试。');
  return true;
}

async function open() {
  if (busy.value) return; // 正在打开就别再发：连按回车 / 重复点「打开」不叠加导航
  const raw = url.value.trim();
  if (!raw) return;
  // 像网址就直接打开（没写协议补 https）；不像网址就当搜索词走百度——和真浏览器地址栏一致，免得输"减速机 厂家"被拼成 https://… 打不开。
  let u: string;
  if (looksLikeUrl(raw)) {
    u = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
  } else {
    u = 'https://www.baidu.com/s?wd=' + encodeURIComponent(raw);
  }
  const token = asyncScope.next('browser-open');
  busy.value = true;
  error.value = '';
  try {
    const r = await browserNavigate(u);
    if (!asyncScope.isCurrent(token)) return;
    if (queuedNote(r)) return; // T105：云端别人正占着实例 → 后端回 202 排队，如实说出来（绝不静默什么都不发生）
    status.value = { up: true, url: r.url, title: r.title };
    await pollFrame(); // 开完立刻取一帧，别等下个轮询
  } catch (e) {
    if (asyncScope.isCurrent(token)) error.value = (e as Error).message || uiText('打开失败');
  } finally {
    busy.value = false;
  }
}

async function scroll(dy: number) {
  try {
    await browserScroll(dy);
    schedule(pollFrame, 200); // 滚完稍候取一帧看效果
  } catch {
    /* 滚动失败忽略 */
  }
}

// 后退 / 前进 / 刷新（像真浏览器的导航按钮）。失败别静默——点了没反应会以为按钮坏了。
async function nav(action: 'back' | 'forward' | 'reload') {
  try {
    if (queuedNote(await browserNav(action))) return;
    schedule(pollFrame, 250);
    schedule(() => void refreshStatus(), 300); // 地址/标题随之更新
  } catch (e) {
    error.value = (action === 'reload' ? uiText('刷新没成功') : action === 'back' ? uiText('后退没成功') : uiText('前进没成功'))
      + uiText('——浏览器可能已断开，试试重新接管。') + ((e as Error).message || '');
  }
}

async function closeBrowser() {
  const token = asyncScope.next('browser-close');
  try {
    const r = await browserClose();
    if (!asyncScope.isCurrent(token)) return;
    if (queuedNote(r)) return; // 别人正占着：关不掉也别装作关掉了（面板状态得跟真实一致）
  } catch {
    if (!asyncScope.isCurrent(token)) return;
  }
  status.value = { up: false, url: '', title: '' };
  clearFrame();
}

async function loadMode() {
  const token = asyncScope.next('browser-mode-load');
  try {
    const mode = await browserGetMode();
    if (asyncScope.isCurrent(token)) headed.value = mode.headed;
  } catch {
    /* 取模式失败忽略 */
  }
}
async function toggleHeaded() {
  const next = !headed.value;
  const token = asyncScope.next('browser-mode');
  try {
    const r = await browserSetMode(next);
    if (!asyncScope.isCurrent(token)) return;
    if (queuedNote(r)) return; // 切模式会关掉别人正在用的浏览器 → 被挡住时如实告知、开关不动
    headed.value = next;
    // 切换即关浏览器：面板回空态、提示用户重新打开（新模式生效；登录态留在 profile 不丢）
    status.value = { up: false, url: '', title: '' };
    clearFrame();
  } catch {
    /* 切换失败：保持原状 */
  }
}

// —— 人工像用真浏览器一样操作：指针(点击/拖拽)、滚轮、键盘、输入法，全部如实转发进内置浏览器 ——
// 截图视口固定 1280×800，按显示尺寸把鼠标坐标换算回视口坐标。
function toViewport(e: PointerEvent, img: HTMLImageElement) {
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return { x: ((e.clientX - r.left) * 1280) / r.width, y: ((e.clientY - r.top) * 800) / r.height };
}

// 鼠标动作串行发送（保证按下→移动→松开顺序，不被并发 HTTP 打乱）。
function sendMouse(action: 'down' | 'move' | 'up', x: number, y: number) {
  mouseChain = mouseChain.then(() => browserMouse(action, x, y).catch(() => {}));
  return mouseChain;
}

function onPointerDown(e: PointerEvent) {
  const img = e.currentTarget as HTMLImageElement;
  const p = toViewport(e, img);
  if (!p) return;
  e.preventDefault();
  try {
    img.setPointerCapture(e.pointerId); // 拖出画面也继续收到 move/up
  } catch {
    /* 忽略 */
  }
  dragging = true;
  kbd.value?.focus(); // 聚焦隐形输入框：键盘/输入法随即可直接打进网页
  startFrames(DRAG_MS); // 拖拽时提高帧率，看得清
  void sendMouse('down', p.x, p.y);
}

function onPointerMove(e: PointerEvent) {
  if (!dragging) return;
  const now = Date.now();
  if (now - lastMove < 30) return; // 节流：约 33 次/秒
  lastMove = now;
  const img = e.currentTarget as HTMLImageElement;
  const p = toViewport(e, img);
  if (!p) return;
  void sendMouse('move', p.x, p.y);
}

function onPointerUp(e: PointerEvent) {
  if (!dragging) return;
  dragging = false;
  const img = e.currentTarget as HTMLImageElement;
  const p = toViewport(e, img);
  startFrames(NORMAL_MS); // 恢复平时帧率
  if (p) void sendMouse('up', p.x, p.y).then(() => schedule(pollFrame, 120));
  schedule(() => void refreshStatus(), 450); // 点击可能触发跳转 → 顺带更新地址栏/标题
  try {
    img.releasePointerCapture(e.pointerId);
  } catch {
    /* 忽略 */
  }
}

function onWheel(e: WheelEvent) {
  void browserWheel(e.deltaX, e.deltaY)
    .then(() => schedule(pollFrame, 100))
    .catch(() => {});
}

// 键盘：控制键（回车/退格/方向/快捷键）走按键转发；可打印字符与粘贴走 input 事件（下方）；中文输入法走 compositionend。
function onKbdKey(e: KeyboardEvent) {
  if (composing.value || isImeEvent(e)) return; // 组合中交给输入法
  const sent = forwardedKey(e, appleKeys, hostOs.value);
  if (!sent) return; // 文字和粘贴：让它落进隐形输入框，由 onKbdInput 转发
  e.preventDefault();
  const { key, ...mods } = sent;
  void browserKey(key, mods)
    .then(() => schedule(pollFrame, 120))
    .catch(() => {});
}
function onKbdInput(e: Event) {
  if (composing.value) return;
  const ie = e as InputEvent;
  if (ie.inputType !== 'insertText' && ie.inputType !== 'insertFromPaste') return; // 删除/组合等不在此处理
  const el = kbd.value;
  if (!el) return;
  const t = el.value;
  if (t) {
    el.value = '';
    void browserInsert(t)
      .then(() => schedule(pollFrame, 120))
      .catch(() => {});
  }
}
function onComposEnd(e: CompositionEvent) {
  composing.value = false;
  const t = e.data || '';
  const el = kbd.value;
  if (el) el.value = '';
  if (t) {
    void browserInsert(t)
      .then(() => schedule(pollFrame, 120))
      .catch(() => {});
  }
}

// 标签页切回可见时：立刻补取一帧 + 刷新状态——做到"切走时静默、切回来秒追上"，不让人看到一张切走前的旧画面。
function onVisibilityChange() {
  if (document.hidden) return;
  void pollFrame();
  void refreshStatus();
}

onMounted(() => {
  void refreshStatus();
  void loadMode();
  void pollFrame();
  startFrames(NORMAL_MS);
  statusTimer = window.setInterval(refreshStatus, 3000);
  document.addEventListener('visibilitychange', onVisibilityChange);
});
function disposePanel(): void {
  // 关面板只停"看"，不关浏览器（留给 AI 继续用）。
  asyncScope.dispose();
  if (frameTimer !== undefined) clearInterval(frameTimer);
  if (statusTimer !== undefined) clearInterval(statusTimer);
  frameTimer = undefined;
  statusTimer = undefined;
  for (const timer of deferredTimers) clearTimeout(timer);
  deferredTimers.clear();
  document.removeEventListener('visibilitychange', onVisibilityChange);
  clearFrame();
  frameUrls.dispose();
}

function closePanel(): void {
  disposePanel();
  emit('close');
}

onBeforeUnmount(disposePanel);
</script>

<template>
  <aside class="bd" :class="{ 'bd-wide': expanded }">
    <header class="bd-head" data-drag>
      <div class="bd-title">
        <strong>内置浏览器</strong>
        <span class="bd-sub">与日常浏览器分开运行</span>
      </div>
      <div class="bd-actions">
        <button
          class="bd-x"
          type="button"
          @click="expanded = !expanded"
          :aria-label="expanded ? '还原面板大小' : '放大面板'"
          :title="expanded ? '还原' : '放大（更好操作）'"
        >
          <LineIcon :name="expanded ? 'shrink' : 'expand'" />
        </button>
        <button class="bd-x" type="button" @click="closePanel" aria-label="关闭面板" v-html="ICONS.close"></button>
      </div>
    </header>

    <div class="bd-bar">
      <button class="bd-nav" type="button" :disabled="!status.up" aria-label="后退" title="后退" @click="nav('back')"><LineIcon name="back" /></button>
      <button class="bd-nav" type="button" :disabled="!status.up" aria-label="前进" title="前进" @click="nav('forward')"><LineIcon name="forward" /></button>
      <button class="bd-nav" type="button" :disabled="!status.up" aria-label="刷新" title="刷新" @click="nav('reload')"><LineIcon name="refresh" /></button>
      <input
        v-model="url"
        class="bd-url"
        type="text"
        spellcheck="false"
        aria-label="网址或搜索词" placeholder="网址或搜索词"
        @keydown.enter="onEnter($event, open)"
        @focus="urlFocused = true"
        @blur="urlFocused = false"
      />
      <button class="bd-go" type="button" :disabled="busy" @click="open">{{ busy ? '打开中…' : '打开' }}</button>
    </div>

    <p v-if="status.url" class="bd-status" :title="status.url">当前：{{ status.title || status.url }}</p>
    <p v-if="error" class="bd-err">{{ error }}</p>

    <div class="bd-view" @wheel.prevent="onWheel">
      <img
        v-if="frameUrl"
        :src="frameUrl"
        class="bd-img"
        alt="浏览器实时画面"
        draggable="false"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
      />
      <div v-else class="bd-empty">
        {{ busy ? '正在打开…' : '输入网址或搜索词，打开网页后可在这里操作。' }}
      </div>
      <!-- 覆盖在画面上的隐形输入框：指针穿透到画面、键盘/输入法落在这里转发，故"直接在浏览器里打字"、无另开输入框 -->
      <textarea
        ref="kbd"
        class="bd-kbd"
        spellcheck="false"
        autocomplete="off"
        aria-label="在网页里输入"
        @keydown="onKbdKey"
        @input="onKbdInput"
        @compositionstart="composing = true"
        @compositionend="onComposEnd"
      ></textarea>
    </div>

    <div class="bd-foot">
      <button class="bd-mini" type="button" :disabled="!status.up" @click="scroll(-600)"><LineIcon name="up" />上滚</button>
      <button class="bd-mini" type="button" :disabled="!status.up" @click="scroll(600)"><LineIcon name="down" />下滚</button>
      <span class="bd-spacer"></span>
      <label
        class="bd-headed"
        :title="
          headed
            ? '真窗口已开：下次打开会在桌面弹出' + hostText.window + '（零延迟、可直接上手操作）；云端无桌面会自动回退无窗口。'
            : '默认无窗口（只在此面板看，云端也能用）。勾上「真窗口」下次打开会弹' + hostText.window + '：零延迟、可手动导航/解验证。'
        "
      >
        <input type="checkbox" :checked="headed" @change="toggleHeaded" />
        真窗口
      </label>
      <button class="bd-mini danger" type="button" :disabled="!status.up" @click="closeBrowser">关掉浏览器</button>
    </div>
  </aside>
</template>

<style scoped>
.bd {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 50;
  height: 100vh;
  height: 100dvh;
  width: min(760px, 64vw);
  max-width: 100vw;
  display: flex;
  flex-direction: column;
  padding: 14px 18px;
  box-sizing: border-box;
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  color: var(--fg);
  transition: width 0.28s cubic-bezier(0.2, 0.85, 0.25, 1);
}
.bd-wide {
  width: min(1400px, 95vw); /* 放大：画面更接近 1:1，链接/滑块等小目标更好点更好拖 */
}
.bd-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 13px;
}
.bd-title {
  min-width: 0;
  margin-right: auto;
}
.bd-title strong {
  font-size: 17px;
  font-weight: 600;
}
.bd-sub {
  display: block;
  font-size: 12px;
  color: var(--fg-dim);
  margin-top: 1px;
}
/* 外层不占格子，关闭按钮才能排到最左，放大按钮留在最右。 */
.bd-actions {
  display: contents;
}
.bd-x {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: 14px;
  cursor: pointer;
}
.bd-x:last-child {
  order: -1;
}
.bd-x:last-child :deep(svg) { width: 14px; height: 14px; }
.bd-x:hover {
  color: var(--fg);
  background: var(--chip-hover);
}
.bd-bar {
  display: flex;
  align-items: center;
  gap: 4px;
}
.bd-nav {
  flex-shrink: 0;
  display: inline-grid;
  place-items: center;
  width: 34px;
  height: 34px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--fg);
  font-size: 15px;
  cursor: pointer;
}
.bd-nav:hover:not(:disabled) {
  background: var(--chip-bg);
}
.bd-nav:disabled {
  opacity: 0.4;
  cursor: default;
}
.bd-url {
  flex: 1;
  min-width: 0;
  height: 36px;
  padding: 0 16px;
  border: 1px solid transparent;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 14px;
  outline: none;
}
.bd-url::placeholder {
  color: var(--fg-dim);
}
.bd-url:focus {
  background: var(--input-bg);
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.bd-go {
  flex-shrink: 0;
  margin-left: 2px;
  padding: 0 20px;
  height: 36px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--primary-fill);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.bd-go:not(:disabled):hover {
  background: var(--primary-hover);
}
.bd-go:disabled {
  opacity: 0.55;
  cursor: default;
}
.bd-status {
  margin: 10px 2px 0;
  font-size: 12px;
  color: var(--fg-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bd-err {
  margin: 9px 2px 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--danger);
  overflow-wrap: anywhere;
}
.bd-view {
  position: relative;
  flex: 1;
  min-height: 0;
  margin: 12px 0;
  border-radius: var(--ui-radius);
  overflow: auto;
  background: color-mix(in srgb, black 5%, var(--page-bg));
  display: flex;
  align-items: flex-start;
  justify-content: center;
}
.bd-view:focus-within {
  outline: 2px solid var(--primary-fill);
  outline-offset: -2px;
}
.bd-img {
  width: 100%;
  height: auto;
  display: block;
  touch-action: none; /* 触屏拖拽不被页面滚动抢走 */
  user-select: none;
  -webkit-user-select: none;
}
.bd-kbd {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  resize: none;
  opacity: 0;
  pointer-events: none; /* 指针穿透到画面 img；本框只靠程序聚焦接住键盘/输入法 */
  background: transparent;
  color: transparent;
  caret-color: transparent;
  overflow: hidden;
}
.bd-empty {
  margin: auto;
  padding: 24px;
  text-align: center;
  font-size: 14px;
  line-height: 1.7;
  color: var(--fg-dim);
}
.bd-foot {
  display: flex;
  align-items: center;
  gap: 8px;
}
.bd-spacer {
  flex: 1;
}
.bd-headed {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-right: 6px;
  font-size: 13px;
  color: var(--fg);
  cursor: pointer;
  user-select: none;
}
.bd-headed input {
  width: 15px;
  height: 15px;
  margin: 0;
  cursor: pointer;
}
.bd-mini {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 32px;
  padding: 5px 14px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.bd-mini:not(:disabled):hover {
  background: var(--chip-hover);
}
.bd-mini:disabled {
  opacity: 0.45;
  cursor: default;
}
.bd-mini.danger {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.bd-mini.danger:not(:disabled):hover {
  color: #fff;
  background: var(--danger-fill);
}

/* 从右侧边缘滑入并淡入。过渡类由外层加在本面板根元素上，所以写在这里。 */
.browser-expand-enter-active {
  transition: transform 0.32s cubic-bezier(0.2, 0.85, 0.25, 1), opacity 0.32s ease;
}
.browser-expand-leave-active {
  transition: transform 0.24s ease, opacity 0.24s ease;
}
.browser-expand-enter-from,
.browser-expand-leave-to {
  transform: translateX(46px) scale(0.97);
  opacity: 0;
  transform-origin: right center;
}

@media (prefers-reduced-motion: reduce) {
  .bd { transition: none; }
}
@media (hover: none) {
  .bd-x, .bd-nav { width: 40px; height: 40px; }
  .bd-url, .bd-go { height: 40px; }
  .bd-url { font-size: 16px; }
  .bd-mini, .bd-headed { min-height: 40px; }
}
@media (max-width: 900px), (max-height: 520px) {
  .bd, .bd.bd-wide { width: 100%; padding: max(12px, env(safe-area-inset-top)) 14px max(12px, env(safe-area-inset-bottom)); overflow: auto; overscroll-behavior: contain; }
  /* 铺满整窗时，左上角要给 Mac 窗口的三个圆按钮让位。 */
  :root[data-shell='mac']:not([data-fullscreen]) .bd-head { padding-left: calc(var(--traffic) - 14px); }
  .bd-actions .bd-x:first-child { display: none; }
  .bd-bar { gap: 4px; flex-wrap: wrap; }
  .bd-nav, .bd-x { width: 40px; height: 40px; }
  .bd-url { min-width: 100px; padding: 0 14px; font-size: 16px; height: 40px; }
  .bd-go { padding: 0 14px; height: 40px; }
  .bd-view { min-height: 155px; }
  .bd-foot { flex-wrap: wrap; gap: 6px; }
  .bd-mini, .bd-headed { min-height: 40px; }
  .bd-mini { padding: 4px 11px; }
}
/* 再窄一行放不下，网址和「打开」占第一行，三枚导航排到下面。 */
@media (max-width: 370px) {
  .bd-url { order: -2; flex: 1 0 calc(100% - 70px); }
  .bd-go { order: -1; }
  .bd-mini.danger { margin-left: auto; }
}
</style>
