<script setup lang="ts">
import { ui } from '../i18n/ui';
import { ref, onMounted, watch, nextTick } from 'vue';
import { onEnter, isImeEvent, onEscape } from '../utils/panelStack'; // 回车提交守卫（输入法上屏的回车不提交·与主输入框同一份）
import { redrawImage } from '../api/chat';
import { friendlyError } from '../utils/friendlyError';
import LineIcon, { type LineIconName } from './studio/LineIcon.vue';
import { ICONS } from '../utils/icons';

/**
 * 画布·按标注改图：右键聊天里生成的图片打开本面板（右侧，与内置浏览器同一块区域）。
 * 在原图上用画笔/箭头/方框/文字标出「想怎么改」，点「重绘」——前端把（原图 + 标注）拍平成一张 PNG，
 * 连同可选的补充说明送后端 /api/chat/image/edit，由当前生效的生图模型按标注改图，
 * 改后的图回到对话窗口里（本面板 emit('result')，由 ChatHome 落进对话）。面板不关，可继续标注再改。
 * 诚实：改图失败如实显示后端给的原因，绝不假装成功、也绝不退化成凭空文生图（那条铁律在引擎/后端守）。
 */
const props = defineProps<{ src: string }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'result', payload: { result: string; annotated: string; note: string }): void;
}>();

type Tool = 'pen' | 'arrow' | 'rect' | 'text';
interface Shape {
  tool: Tool;
  color: string;
  width: number;
  points?: { x: number; y: number }[]; // pen
  x0: number;
  y0: number;
  x1?: number; // arrow/rect 终点
  y1?: number;
  text?: string; // text
}

const canvas = ref<HTMLCanvasElement | null>(null);
const textBox = ref<HTMLInputElement | null>(null);
const tool = ref<Tool>('pen');
const color = ref('#ff3b30'); // 默认红——最醒目的标注色
const width = ref(5);
const note = ref('');
const busy = ref(false);
const error = ref('');
const ok = ref(false); // 刚成功的小提示（可继续改）
const loaded = ref(false);
const shapes = ref<Shape[]>([]);

let baseImg: HTMLImageElement | null = null;
let cw = 0; // 画布内部分辨率（不随 CSS 显示尺寸变）
let ch = 0;
let drawing = false;
let cur: Shape | null = null;

// 文字标注：点击处弹一个内联输入框（cx/cy 为画布内部坐标，x/y 为相对 wrap 的显示坐标）
const textAt = ref<{ x: number; y: number; cx: number; cy: number } | null>(null);
const textVal = ref('');
let textOpenedAt = 0; // 刚弹出的时刻——用于识别"开局伪失焦"（见 onTextBlur）
let textRefocused = false; // 本框是否已补救过一次焦点（至多补一次，绝不困住焦点）

const TOOLS: { id: Tool; label: string; ic: LineIconName }[] = [
  { id: 'pen', label: '画笔', ic: 'edit' },
  { id: 'arrow', label: '箭头', ic: 'arrow' },
  { id: 'rect', label: '方框', ic: 'box' },
  { id: 'text', label: '文字', ic: 'letter' },
];
const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#111111'];
const MAX_SIDE = 1536; // 拍平上限：标注够清晰、又把发送负载压在合理范围

function loadImage(): void {
  loaded.value = false;
  error.value = '';
  const img = new Image();
  img.onload = () => {
    const long = Math.max(img.naturalWidth, img.naturalHeight) || 1024;
    const scale = long > MAX_SIDE ? MAX_SIDE / long : 1;
    cw = Math.max(1, Math.round(img.naturalWidth * scale));
    ch = Math.max(1, Math.round(img.naturalHeight * scale));
    baseImg = img;
    loaded.value = true;
    void nextTick(render);
  };
  img.onerror = () => {
    error.value = ui('这张图片加载不出来（可能链接已过期），换一张再试。');
  };
  // 同源 /api/media 或 data: 图都可直接绘制；同源不污染画布，toDataURL 可用（不设 crossOrigin 以免服务端无 CORS 头反而失败）。
  img.src = props.src;
}

function render(): void {
  const cv = canvas.value;
  if (!cv || !baseImg) return;
  if (cv.width !== cw) cv.width = cw;
  if (cv.height !== ch) cv.height = ch;
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, cw, ch);
  ctx.drawImage(baseImg, 0, 0, cw, ch);
  for (const s of shapes.value) drawShape(ctx, s);
  if (cur) drawShape(ctx, cur);
}

function drawShape(ctx: CanvasRenderingContext2D, s: Shape): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  if (s.tool === 'pen' && s.points && s.points.length) {
    ctx.beginPath();
    ctx.moveTo(s.points[0].x, s.points[0].y);
    for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y);
    ctx.stroke();
  } else if (s.tool === 'rect' && s.x1 != null && s.y1 != null) {
    ctx.strokeRect(s.x0, s.y0, s.x1 - s.x0, s.y1 - s.y0);
  } else if (s.tool === 'arrow' && s.x1 != null && s.y1 != null) {
    drawArrow(ctx, s.x0, s.y0, s.x1, s.y1, s.width);
  } else if (s.tool === 'text' && s.text) {
    const fs = Math.max(18, s.width * 5);
    ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'top';
    ctx.lineWidth = Math.max(2, fs / 7);
    ctx.strokeStyle = s.color === '#111111' ? '#ffffff' : '#111111'; // 与文字反色描边，任何底色上都看得清
    ctx.strokeText(s.text, s.x0, s.y0);
    ctx.fillStyle = s.color;
    ctx.fillText(s.text, s.x0, s.y0);
  }
}

function drawArrow(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, w: number): void {
  const head = Math.max(12, w * 3);
  const ang = Math.atan2(y1 - y0, x1 - x0);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x1 - head * Math.cos(ang - Math.PI / 6), y1 - head * Math.sin(ang - Math.PI / 6));
  ctx.lineTo(x1 - head * Math.cos(ang + Math.PI / 6), y1 - head * Math.sin(ang + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
}

function toCanvas(e: PointerEvent): { x: number; y: number } | null {
  const cv = canvas.value;
  if (!cv) return null;
  const r = cv.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return { x: ((e.clientX - r.left) * cw) / r.width, y: ((e.clientY - r.top) * ch) / r.height };
}

function onDown(e: PointerEvent): void {
  if (busy.value || !loaded.value) return;
  const p = toCanvas(e);
  if (!p) return;
  if (tool.value === 'text') {
    // 别让画布抢走焦点：点画布时浏览器的合成鼠标事件会把刚弹出的输入框"踢失焦"，
    //   导致 @blur 立刻把空框关掉、看起来"打不了字"。preventDefault + 开局伪失焦补救（onTextBlur）双保险。
    e.preventDefault();
    const cv = canvas.value as HTMLCanvasElement;
    const r = cv.getBoundingClientRect();
    const wrapR = (cv.parentElement as HTMLElement).getBoundingClientRect();
    textAt.value = { x: r.left - wrapR.left + (e.clientX - r.left), y: r.top - wrapR.top + (e.clientY - r.top), cx: p.x, cy: p.y };
    textVal.value = '';
    textOpenedAt = Date.now();
    textRefocused = false;
    void nextTick(() => textBox.value?.focus());
    return;
  }
  try {
    (e.target as HTMLCanvasElement).setPointerCapture(e.pointerId);
  } catch {
    /* 忽略：拖出画布也能继续收到 move/up 只是锦上添花 */
  }
  drawing = true;
  cur =
    tool.value === 'pen'
      ? { tool: 'pen', color: color.value, width: width.value, x0: p.x, y0: p.y, points: [p] }
      : { tool: tool.value, color: color.value, width: width.value, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  render();
}

function onMove(e: PointerEvent): void {
  if (!drawing || !cur) return;
  const p = toCanvas(e);
  if (!p) return;
  if (cur.tool === 'pen') cur.points?.push(p);
  else {
    cur.x1 = p.x;
    cur.y1 = p.y;
  }
  render();
}

function onUp(): void {
  if (!drawing || !cur) return;
  drawing = false;
  const valid =
    cur.tool === 'pen'
      ? (cur.points?.length ?? 0) > 1
      : Math.abs((cur.x1 ?? cur.x0) - cur.x0) + Math.abs((cur.y1 ?? cur.y0) - cur.y0) > 3;
  if (valid) shapes.value.push(cur); // 丢弃没位移的误点
  cur = null;
  render();
}

function commitText(): void {
  const t = textVal.value.trim();
  const pos = textAt.value;
  textAt.value = null;
  if (t && pos) {
    shapes.value.push({ tool: 'text', color: color.value, width: width.value, x0: pos.cx, y0: pos.cy, text: t });
    render();
  }
}
function cancelText(): void {
  textAt.value = null;
}
// 回车确认——但中文输入法按回车是"选词上屏"，此时 isComposing 为真，绝不当成提交（否则刚拼一半就被关掉）。
function onTextEnter(e: KeyboardEvent): void {
  if (isImeEvent(e)) return;
  e.preventDefault();
  commitText();
}
// 失焦：正常情况下＝点别处确认/取消。但"刚弹出就失焦"多半是合成鼠标事件抢焦点的伪失焦——
//   还没输入就补一次焦点让框留住（至多补一次，绝不困住焦点）。
function onTextBlur(): void {
  if (textAt.value && !textVal.value && !textRefocused && Date.now() - textOpenedAt < 400) {
    textRefocused = true;
    void nextTick(() => textBox.value?.focus());
    return;
  }
  commitText();
}

function undo(): void {
  shapes.value.pop();
  render();
}
function clearAll(): void {
  shapes.value = [];
  render();
}

async function redraw(): Promise<void> {
  if (busy.value || !canvas.value || !loaded.value) return;
  if (!shapes.value.length && !note.value.trim()) {
    error.value = ui('先在图上画出要改的地方（也可再写一句补充说明），然后点重绘。');
    return;
  }
  error.value = '';
  ok.value = false;
  busy.value = true;
  try {
    const annotated = canvas.value.toDataURL('image/png');
    const result = await redrawImage(annotated, note.value.trim());
    emit('result', { result, annotated, note: note.value.trim() });
    ok.value = true; // 面板留着，可继续标注再改
  } catch (e) {
    // 原始英文报错（如 spawn ENOENT）不再直出——统一走友好文案翻译，原文收进括号（与主对话同口径）
    const f = friendlyError(String((e as Error).message || ''));
    error.value = f.msg + (f.detail ? `（${f.detail}）` : '') || ui('改图失败，请稍后再试。');
  } finally {
    busy.value = false;
  }
}

onMounted(loadImage);
// 右键了另一张图（src 变）：清掉旧标注、重载新图
watch(
  () => props.src,
  () => {
    shapes.value = [];
    cur = null;
    ok.value = false;
    note.value = '';
    loadImage();
  },
);
</script>

<template>
  <aside class="cv">
    <header class="cv-head" data-drag>
      <div class="cv-title">
        <strong>图片标注</strong>
        <span class="cv-sub">标出要改的位置，重绘后在对话里查看。</span>
      </div>
      <button class="cv-x" type="button" @click="emit('close')" aria-label="关闭画布" v-html="ICONS.close"></button>
    </header>

    <div class="cv-tools">
      <div class="cv-grp">
        <button
          v-for="t in TOOLS"
          :key="t.id"
          type="button"
          class="cv-tool"
          :aria-pressed="tool === t.id"
          :class="{ on: tool === t.id }"
          :title="$ui(t.label)"
          @click="tool = t.id"
        >
          <LineIcon :name="t.ic" />
          <span class="cv-tool-tx">{{ $ui(t.label) }}</span>
        </button>
      </div>
      <div class="cv-grp">
        <button
          v-for="c in COLORS"
          :key="c"
          type="button"
          class="cv-color"
          :class="{ on: color === c }"
          :style="{ background: c }"
          :aria-label="'颜色 ' + c" :aria-pressed="color === c"
          @click="color = c"
        ></button>
      </div>
      <label class="cv-width" title="线条粗细">
        粗细
        <input type="range" min="2" max="16" step="1" v-model.number="width" />
      </label>
      <div class="cv-grp">
        <button class="cv-mini" type="button" :disabled="!shapes.length" @click="undo"><LineIcon name="undo" />撤销</button>
        <button class="cv-mini" type="button" :disabled="!shapes.length" @click="clearAll">清空</button>
      </div>
    </div>

    <div class="cv-view">
      <div class="cv-stage">
        <canvas
          ref="canvas"
          class="cv-canvas"
          :class="{ 'cv-text-mode': tool === 'text' }"
          @pointerdown="onDown"
          @pointermove="onMove"
          @pointerup="onUp"
          @pointercancel="onUp"
        ></canvas>
        <div v-if="!loaded && !error" class="cv-loading">正在载入图片…</div>
        <!-- 选了「文字」却还没在图上点：给一句引导，免得不知道要先点位置 -->
        <div v-if="loaded && tool === 'text' && !textAt" class="cv-texttip">点选文字位置</div>
        <!-- 文字标注的内联输入：点击处浮现，回车确认、Esc/失焦取消 -->
        <input
          v-if="textAt"
          ref="textBox"
          v-model="textVal"
          class="cv-textbox"
          :style="{ '--text-x': textAt.x + 'px', '--text-y': textAt.y + 'px', '--text-bg': color === '#111111' ? '#fffffff0' : '#000000e6', color }"
          type="text"
          placeholder="输入文字，回车确认"
          spellcheck="false"
          @keydown.enter="onTextEnter"
          @keydown.esc="onEscape($event, cancelText)"
          @blur="onTextBlur"
        />
      </div>
    </div>

    <div class="cv-note">
      <input
        v-model="note"
        type="text"
        class="cv-note-in"
        placeholder="补充修改要求（可选）"
        :disabled="busy"
        @keydown.enter="onEnter($event, redraw)"
      />
    </div>

    <p v-if="error" class="cv-err">{{ error }}</p>
    <p v-else-if="ok" class="cv-ok">已按标注改好，改后图已生成到对话里 ✓ 还能继续标注再改。</p>

    <div class="cv-foot">
      <span class="cv-hint">重绘结果不保留标注。</span>
      <button class="cv-go" type="button" :disabled="busy || !loaded" @click="redraw">
        <span v-if="busy" class="cv-spin"></span>{{ busy ? '正在重绘…' : '重绘' }}
      </button>
    </div>
  </aside>
</template>

<style scoped>
.cv {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 50;
  height: 100vh;
  height: 100dvh;
  width: min(760px, 64vw);
  display: flex;
  flex-direction: column;
  padding: 14px 18px;
  box-sizing: border-box;
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  color: var(--fg);
}
.cv-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
.cv-title {
  min-width: 0;
}
.cv-title strong {
  font-size: 17px;
  font-weight: 600;
}
.cv-sub {
  display: block;
  font-size: 12px;
  color: var(--fg-dim);
  margin-top: 1px;
}
.cv-x {
  order: -1; /* 关闭在左上角，读屏和 Tab 顺序仍在标题之后 */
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
.cv-x :deep(svg) { width: 14px; height: 14px; }
.cv-x:hover {
  color: var(--fg);
  background: var(--chip-hover);
}
.cv-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.cv-grp {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
/* 画笔、箭头、方框、文字是几选一，用分段选择 */
.cv-grp:first-child {
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.cv-tool {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 9px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  cursor: pointer;
}
.cv-tool:not(.on):hover {
  background: color-mix(in srgb, var(--fg) 5%, transparent);
}
.cv-tool.on {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.cv-grp:nth-child(2) {
  gap: 6px;
}
.cv-color {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 1px solid var(--glass-border);
  cursor: pointer;
  padding: 0;
}
.cv-color.on {
  box-shadow: 0 0 0 2px var(--dialog-surface), 0 0 0 4px var(--primary-fill);
}
.cv-width {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--fg-dim);
}
.cv-width input {
  width: 76px;
  cursor: pointer;
}
.cv-grp:last-child {
  margin-left: auto;
}
.cv-mini {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 13px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.cv-mini:not(:disabled):hover {
  background: var(--chip-hover);
}
.cv-mini:disabled {
  opacity: 0.4;
  cursor: default;
}
.cv-view {
  flex: 1;
  min-height: 0;
  margin: 14px 0 12px;
  border-radius: var(--ui-radius);
  overflow: auto;
  background: color-mix(in srgb, black 5%, var(--page-bg));
  display: flex;
  align-items: center;
  justify-content: center;
}
.cv-stage {
  position: relative;
  display: inline-block;
  margin: auto;
}
.cv-canvas {
  display: block;
  max-width: 100%;
  max-height: 100%;
  height: auto;
  touch-action: none; /* 触屏画线不被滚动抢走 */
  cursor: crosshair;
  user-select: none;
  -webkit-user-select: none;
}
.cv-canvas.cv-text-mode {
  cursor: text; /* 文字工具：光标变成"输入"样，提示可点击落字 */
}
.cv-texttip {
  position: absolute;
  left: 50%;
  top: 12px;
  transform: translateX(-50%);
  padding: 5px 14px;
  border-radius: 999px;
  background: var(--primary-fill);
  color: #fff;
  font-size: 13px;
  font-weight: 500;
  width: max-content;
  max-width: calc(100% - 8px);
  box-sizing: border-box;
  text-align: center;
  overflow-wrap: anywhere;
  pointer-events: none; /* 别挡住点击落字 */
}
.cv-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--fg-dim);
}
.cv-textbox {
  position: absolute;
  left: clamp(0px, var(--text-x), max(0px, 100% - 200px));
  top: clamp(0px, var(--text-y), max(0px, 100% - 40px));
  width: min(200px, 100%);
  min-width: 0;
  box-sizing: border-box;
  padding: 5px 9px;
  border: 2px solid var(--primary-fill);
  border-radius: var(--control-radius);
  background: var(--text-bg);
  font-size: 15px;
  font-weight: 600;
  outline: none;
}
.cv-textbox::placeholder {
  color: inherit;
  opacity: 0.85;
}
.cv-note-in {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  box-sizing: border-box;
  border-radius: var(--control-radius);
  border: 1px solid var(--glass-border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 14px;
  outline: none;
}
.cv-note-in:focus {
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.cv-err,
.cv-ok {
  margin: 9px 2px 0;
  font-size: 13px;
  line-height: 1.5;
}
.cv-err {
  color: var(--danger);
  overflow-wrap: anywhere;
}
.cv-ok {
  color: var(--ok);
}
.cv-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 12px;
}
.cv-hint {
  flex: 1;
  font-size: 12px;
  color: var(--fg-dim);
}
.cv-go {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0 24px;
  height: 36px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--primary-fill);
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.cv-go:not(:disabled):hover {
  background: var(--primary-hover);
}
.cv-go:disabled {
  opacity: 0.55;
  cursor: default;
}
.cv-spin {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, currentColor 40%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: cv-spin 0.8s linear infinite;
}
@keyframes cv-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (hover: none) {
  .cv-x { width: 40px; height: 40px; }
  .cv-tool, .cv-mini { min-height: 40px; }
  .cv-color { width: 32px; height: 32px; }
  .cv-note-in, .cv-go { height: 40px; }
  .cv-note-in { font-size: 16px; }
}
@media (max-width: 900px), (max-height: 520px) {
  .cv { width: 100%; padding: max(12px, env(safe-area-inset-top)) 14px max(12px, env(safe-area-inset-bottom)); overflow: auto; overscroll-behavior: contain; }
  /* 铺满整窗时，左上角要给 Mac 窗口的三个圆按钮让位。 */
  :root[data-shell='mac']:not([data-fullscreen]) .cv-head { padding-left: calc(var(--traffic) - 14px); }
  .cv-head { margin-bottom: 10px; }
  .cv-tools { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 10px; }
  .cv-grp:first-child { grid-column: 1/-1; }
  .cv-tool { padding: 7px 3px; justify-content: center; flex: 1; gap: 4px; min-height: 40px; }
  .cv-grp:nth-child(2) { grid-column: 1/-1; justify-content: space-around; }
  .cv-color { width: 30px; height: 30px; }
  .cv-width { white-space: nowrap; }
  .cv-width input { min-width: 0; width: 100%; }
  .cv-mini { min-height: 40px; }
  .cv-x { width: 40px; height: 40px; }
  .cv-view { min-height: 160px; }
  .cv-hint { line-height: 1.5; }
  .cv-note-in { height: 40px; font-size: 16px; }
  .cv-go { height: 40px; }
}
/* 平板宽度够，颜色、粗细和撤销并成一行。 */
@media (min-width: 560px) and (max-width: 900px), (min-width: 560px) and (max-height: 520px) {
  .cv-tools { grid-template-columns: auto minmax(0, 1fr) auto; gap: 10px 16px; }
  .cv-grp:nth-child(2) { grid-column: auto; gap: 8px; }
}
</style>
