<script setup lang="ts">
import { ui } from '../i18n/ui';
/**
 * PPT 单页「所见即所得」渲染器：把引擎反读出的一页「版面清单」1:1 画成 HTML（绝对定位）。
 * — 同一个组件，传不同的 width 即可复用：左侧缩略图=小 width、中间大预览=大 width（缩略图就是最终效果的缩小版）。
 * — 几何用**百分比**定位（与 width 解耦、天然自适应）；字号/描边/圆角按 width 折算成 px（sz 是 pt，整页宽=960pt）。
 * — 纯展示、不拦截交互（点击选页交给外层包裹层）；作者可控内容，无三方注入风险。
 */
import { isImeEvent } from '../utils/panelStack';
import { computed } from 'vue';
import type {
  PptLayoutPage,
  PptLayoutItem,
  PptItemText,
  PptItemShape,
  PptItemImage,
  PptItemTable,
  PptItemChart,
  PptItemLine,
  PptItemPoly,
  PptGradStop,
} from '../api/chat';
import { pptEditTargetOfSrc } from '../utils/pptOnSlideEdit';

const props = defineProps<{
  page: PptLayoutPage;
  /** 整份页宽/页高（EMU），用于把元素坐标换算成百分比。 */
  pageW: number;
  pageH: number;
  /** 目标渲染宽度（px）；高度按 16:9 自动推。 */
  width: number;
  /** 是否允许「页内直接编辑」：为真时，带出身记号（src=title/takeaway）的文字框可点进去直接改（像 PowerPoint）。
   *  缺省 false——缩略图、纯展示场景一律不可编辑，只有中间大预览的当前页才传 true。 */
  editable?: boolean;
  /** 「直读原件·分毫不差编辑」态（不再分自研 / 外部——用户 2026-07-11「所有 PPT 都是 OwlAgent 做的，编辑要统一」）：
   *  为真时预览＝直读成品本身，**任意**带「数字身份 oid」的文字框（含自选图形里的文字）都可点改，回车＝换行不提交
   *  （点别处 / 失焦才提交），改动按 shape_id 就地写回真 pptx；为假＝大纲重渲（重新设计）态，只认能映射回大纲的 owl 框。缺省 false。 */
  directEdit?: boolean;
}>();

const emit = defineEmits<{
  /** 页内直接编辑「提交」（失焦 / 回车）：把出身记号（标题 / 小结 / 第 k 条要点 bullet:{k}）与框里最新纯文本交给外层写回对应字段。
   *  src 为原始记号字符串，外层用 pptEditTargetOfSrc 解析成写回目标（同一解析源，绝不各写各的）。 */
  edit: [src: string, text: string];
  /** 页内编辑「焦点态」变化：true＝有可编辑框获得焦点、false＝失焦。外层据此在「正在页内编辑」时先按住重渲，
   *  免得预览半路被重排冲掉正在编辑的框（从一个框点到另一个框，靠外层那一拍延时区分「换框」与「彻底点走」）。 */
  editing: [active: boolean];
  /** 表格单元格「点格直接改」提交（失焦 / 回车）：把表格数字身份 oid + (行,列) + 该格最新纯文本交外层，按格就地写回真 pptx。
   *  只在直读成品态（directEdit）且表格带 oid 时才会触发；改动按 (页, oid, 行, 列) 记一条待写回、只换那一格、保留格样式。 */
  cellEdit: [oid: number, row: number, col: number, text: string];
}>();

/** 这个框此刻要不要做成可编辑的「写回句柄」——两套口径按 directEdit 分流，且都要求 editable 为真（缩略图/纯展示恒不可编辑）：
 *  · 直读原件态（默认·所有 PPT 统一）：只要这个框带「数字身份 oid」就可点改——**任意**文字框（含自选图形里的数字卡/目录条/页脚）
 *    都能就地按 shape_id 写回真 pptx（用户 2026-07-11：不管哪份 PPT、点任意一处直接改，跟《软翼》完全一样）；
 *  · 大纲重渲（重新设计）态：只认能映射回大纲的 owl 记号（title/takeaway/bullet…），改动进大纲随重渲更新。
 *  认不得一律返回 null（绝不误改·§5g）。返回原始 src 字符串，交外层用同一套纯函数解析（同一逻辑只留一处）。 */
function editableSrcOf(it: PptItemText | PptItemShape): string | null {
  if (!props.editable) return null;
  const src = it.src;
  if (typeof src !== 'string') return null;
  if (props.directEdit) return typeof it.oid === 'number' ? src : null;
  return pptEditTargetOfSrc(src) !== null ? src : null;
}
/** 纯文本框此刻是否可点进去改（两套口径见 editableSrcOf）。 */
function isEditableText(it: PptItemText): boolean {
  return editableSrcOf(it) !== null;
}
/** 自选图形里的文字此刻是否可点进去改：只要它带**认得的写回句柄**就放开——两套口径都收敛到 editableSrcOf：
 *  · 直接编辑模式：认 'shape:{id}' 句柄（任意文字框都能点改，按 shape_id 写回真 pptx）；
 *  · 自研 PPT（老口径）：认 owl 记号（如正文卡片盖的 owl:bullet:{k}），让**所有猫头鹰自己生成的 PPT** 都能直接
 *    在预览上点着改（用户 2026-07-11：在线编辑页面要统一、每份都要能实时编辑，绝不再分「能改 / 只能看」两套）。
 *  没盖记号的框仍恒只读（认不得一律不放开·绝不误改·§5g）。 */
function isEditableShape(it: PptItemShape): boolean {
  return editableSrcOf(it) !== null;
}
/** 可编辑框失焦＝提交本次修改：读出框里最新纯文本（innerText 天然只取可见文字、按可见换行给 \n、忽略样式标签），连同句柄抛给外层。
 *  只对认得的句柄提交（owl 记号 / shape:{id}）；认不得的框不提交（绝不误改）。 */
function onSlideEditBlur(it: PptItemText | PptItemShape, ev: FocusEvent): void {
  emit('editing', false);
  const src = editableSrcOf(it);
  if (!src) return;
  const el = ev.target as HTMLElement | null;
  emit('edit', src, el ? el.innerText : '');
}
/** 回车行为按模式分流：
 *  · 直接编辑模式（外部/老 PPT 文字框天然多段）：回车＝换行、**不提交**（点别处/失焦才提交）——交给浏览器默认插入换行，不拦；
 *  · 老口径（标题/小结是单行）：回车＝提交（失焦），绝不插入换行。
 *  两模式下正在用输入法拼字（isComposing）时回车都是确认候选词、绝不当提交。 */
function onSlideEditKeydown(ev: KeyboardEvent): void {
  if (props.directEdit) return; // 多行框：不拦回车，让它自然换行
  if (ev.key === 'Enter' && !isImeEvent(ev)) {
    ev.preventDefault();
    (ev.target as HTMLElement).blur();
  }
}
/** 可编辑框的悬浮提示：直接编辑模式是多行框（回车换行、点别处保存），老口径是单行（回车或点别处保存）。 */
const editHint = computed(() =>
  props.directEdit
    ? ui('点这里直接改文字（回车换行，改完点别处即保存）')
    : ui('点这里直接改这段文字（回车或点别处保存）'),
);
/** 表格单元格此刻可否「点格直接改」：仅直读成品态（directEdit）且表格带数字身份 oid 才放开——按格就地写回真 pptx、
 *  保留格样式。大纲重渲态下表格是重渲出来的、无法按格写回，故恒只读（认不得一律不放开·§5g）。 */
function isEditableCell(it: PptItemTable): boolean {
  return !!props.editable && !!props.directEdit && typeof it.oid === 'number';
}
/** 单元格失焦＝提交本格修改：读出该格最新纯文本（innerText），连同表格 oid + (行,列) 抛给外层按格写回。 */
function onSlideCellBlur(it: PptItemTable, ri: number, ci: number, ev: FocusEvent): void {
  emit('editing', false);
  if (typeof it.oid !== 'number') return;
  const el = ev.target as HTMLElement | null;
  emit('cellEdit', it.oid, ri, ci, el ? el.innerText : '');
}

const heightPx = computed(() => Math.round((props.width * props.pageH) / props.pageW));
/** 1pt 对应多少 px：整页宽固定为 960pt（12192000 EMU ÷ 12700 EMU/pt）。 */
const ptToPx = computed(() => props.width / 960);
/** 1 EMU 对应多少 px。 */
const emuToPx = computed(() => props.width / props.pageW);

const CJK_STACK =
  '"Microsoft YaHei","PingFang SC","Source Han Sans SC","Noto Sans CJK SC","Hiragino Sans GB","Source Han Sans CN",sans-serif';
/** 整份默认字体（成品主题字体，如「微软雅黑 Light」/品牌字体）→ 字体栈；反读没带则回落 CJK_STACK（零回归）。
 *  用户 2026-07-09「字体也没统一」：成品整份是微软雅黑 Light，预览此前写死常规雅黑显得更粗、品牌字体也丢，故这里按成品字体渲染。 */
const baseFont = computed(() =>
  props.page.font ? `"${props.page.font}",${CJK_STACK}` : CJK_STACK,
);
/** run 有自己的真实字体就用它、否则回落整份默认字体——预览字体与成品一模一样。 */
function famOf(font?: string): string {
  return font ? `"${font}",${CJK_STACK}` : baseFont.value;
}

/* —— 表格单元格样式：优先用反读出的真实值（字号随列数自适应/首列左其余居中/表头白正文主题色），
 *    反读没带则回落此前的近似值（12pt / 表头居中正文左 / 纯白），保证零回归。
 *    用户 2026-07-09「除了排版，字体也没统一」：成品 3 列表格是 14pt、首列左其余居中，预览此前写死 12pt 且对齐不对。 */
function tblCellStyle(it: PptItemTable, ri: number, ci: number) {
  return it.styles?.[ri]?.[ci] ?? null;
}
/** 整页背景 hex（无显式字色时挑可读默认色用）：solid 本色 / gradient 首档 / 兜底主题深底（与 bgStyle 同口径）。 */
function pageBgHex(): string {
  const bg = props.page.bg;
  if (bg?.kind === 'solid' && bg.color) return bg.color;
  if (bg?.kind === 'gradient' && Array.isArray(bg.stops) && bg.stops.length && bg.stops[0]?.color) return bg.stops[0].color;
  return '0F2B46';
}
/** 感知亮度（0~255）：>150 视为浅底。 */
function lum(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}
/** 给定有效背景挑一个「读得清」的默认字色：深底→白字、浅底→深字。仅当反读没带真实字色时才用（零回归）。 */
function readableText(bgHex: string): string {
  return lum(bgHex) > 150 ? '#333333' : '#ffffff';
}
/** 本格「有效背景」hex：本格填充优先；无填充回落整页背景。 */
function tblCellBgHex(it: PptItemTable, ri: number, ci: number): string {
  return it.fills?.[ri]?.[ci] || pageBgHex();
}
function tblColor(it: PptItemTable, ri: number, ci: number): string {
  const s = tblCellStyle(it, ri, ci);
  if (s?.color) return '#' + s.color; // 反读拿到了真字色＝逐字用（零回归）
  // 没带该格字色（外部/老 PPT 常把正文留作主题默认色＝反读拿不到）：按本格有效背景挑可读默认色。
  // 旧逻辑一律回落白字：浅表格/无填充数据格的白字落在浅底上整片看不见（用户 2026-07-11 无头自验实拍：外部表格数据行消失）。
  return readableText(tblCellBgHex(it, ri, ci));
}
function tblFontSize(it: PptItemTable, ri: number, ci: number): string {
  const s = tblCellStyle(it, ri, ci);
  const pt = s?.sz ?? 12;
  return Math.max(1, pt * ptToPx.value).toFixed(2) + 'px';
}
function tblAlign(it: PptItemTable, ri: number, ci: number): 'left' | 'center' | 'right' | 'justify' {
  const s = tblCellStyle(it, ri, ci);
  return s?.align ?? (ri === 0 ? 'center' : 'left');
}
function tblWeight(it: PptItemTable, ri: number, ci: number): number {
  const s = tblCellStyle(it, ri, ci);
  if (s && typeof s.bold === 'boolean') return s.bold ? 700 : 400;
  return ri === 0 ? 700 : 400;
}

function pct(v: number, total: number): string {
  return (total > 0 ? (v / total) * 100 : 0).toFixed(4) + '%';
}
function hexToRgb(hex: string | null | undefined): { r: number; g: number; b: number } {
  const s = (hex || '').replace('#', '');
  if (s.length === 6) {
    const n = parseInt(s, 16);
    if (!Number.isNaN(n)) return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }
  return { r: 27, g: 54, b: 88 }; // 兜底海军蓝，绝不给出非法色
}
function rgba(hex: string | null | undefined, alpha = 100): string {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(100, alpha)) / 100})`;
}
/** OOXML 渐变角度（自水平顺时针度）→ CSS linear-gradient 角度（自上顺时针）。 */
function cssAngle(deg: number): number {
  return (((deg || 0) + 90) % 360 + 360) % 360;
}
function gradString(stops: { pos: number; color: string; alpha?: number }[], angleDeg: number): string {
  const parts = stops
    .slice()
    .sort((a, b) => a.pos - b.pos)
    .map((s) => `${rgba(s.color, s.alpha == null ? 100 : s.alpha)} ${(s.pos * 100).toFixed(2)}%`);
  if (parts.length === 1) parts.push(parts[0]); // 单档兜底成合法两档
  return `linear-gradient(${cssAngle(angleDeg)}deg, ${parts.join(', ')})`;
}

/** 整页背景样式。 */
const bgStyle = computed(() => {
  const bg = props.page.bg;
  if (bg?.kind === 'solid' && bg.color) return { background: '#' + bg.color };
  if (bg?.kind === 'gradient' && Array.isArray(bg.stops) && bg.stops.length) {
    return { background: gradString(bg.stops as PptGradStop[], bg.angle || 60) };
  }
  return { background: '#0F2B46' }; // 无背景兜底成主题深底（绝不透出编辑器底色穿帮）
});

/** 元素外框（绝对定位·百分比）。 */
function boxStyle(it: PptLayoutItem) {
  return {
    position: 'absolute' as const,
    left: pct(it.x, props.pageW),
    top: pct(it.y, props.pageH),
    width: pct(it.w, props.pageW),
    height: pct(it.h, props.pageH),
  };
}
/** 形状填充/描边/圆角。 */
function shapeStyle(it: PptItemShape) {
  const st: Record<string, string> = { boxSizing: 'border-box' };
  if (it.grad && Array.isArray(it.grad.stops) && it.grad.stops.length) {
    st.background = gradString(it.grad.stops, it.grad.angle || 90);
  } else if (it.fill) {
    st.background = rgba(it.fill, it.alpha == null ? 100 : it.alpha);
  }
  if (it.geom === 'oval') {
    st.borderRadius = '50%';
  } else if (it.geom === 'round') {
    const minSide = Math.min(it.w, it.h) * emuToPx.value;
    const r = it.radius == null ? 0.08 : it.radius;
    st.borderRadius = Math.max(2, r * minSide).toFixed(1) + 'px';
  } else if (it.geom === 'round2top') {
    // 上两角圆角矩形（列头帽檐）：只圆上面两个角，下两角直角
    const minSide = Math.min(it.w, it.h) * emuToPx.value;
    const r = it.radius == null ? 0.08 : it.radius;
    const rp = Math.max(2, r * minSide).toFixed(1) + 'px';
    st.borderRadius = `${rp} ${rp} 0 0`;
  } else if (it.geom === 'plaque') {
    // 圆匾徽标（四角内凹，近似成柔和圆角方块——小号装饰徽标，圆角是最接近的简洁近似）
    const minSide = Math.min(it.w, it.h) * emuToPx.value;
    st.borderRadius = Math.max(2, 0.18 * minSide).toFixed(1) + 'px';
  }
  if (it.line && it.line.color) {
    const w = Math.max(0.4, (it.line.w || 0.75) * ptToPx.value);
    st.border = `${w.toFixed(2)}px solid ${'#' + it.line.color}`;
  }
  return st;
}
/** 形状柔和外阴影：还原成品导出（soffice）按主题 effectRef(idx=2) 给预设自选图形渲染的外阴影
 *  —— 黑色、35% 不透明、下移约 1.8pt、模糊约 3.15pt（对应主题 outerShdw dist=23000/blurRad=40000 EMU）。
 *  深色主题上黑影落在暗底几乎不可见、浅色主题上才显形，与「成品导出图」逐一致（用户 2026-07-11：浅色版式白卡缺投影）。
 *  只给「有可见填充、且不是整页铺底」的形状挂；用 drop-shadow 贴合圆角/多边形/弧的真实轮廓，绝不波及独立文字层。 */
function shapeShadow(it: { fill: string | null; grad?: { stops?: unknown[] } | null; w: number; h: number }): string {
  const hasFill = !!it.fill || !!(it.grad && Array.isArray(it.grad.stops) && it.grad.stops.length);
  if (!hasFill) return 'none';
  if (it.w >= props.pageW * 0.9 && it.h >= props.pageH * 0.9) return 'none'; // 整页背景/通栏铺底不挂影
  const dy = (1.81 * ptToPx.value).toFixed(2);
  const blur = (3.15 * ptToPx.value).toFixed(2);
  return `drop-shadow(0 ${dy}px ${blur}px rgba(0,0,0,0.35))`;
}
// ── 圆环(donut)/扇环(blockArc)：用 SVG 精确画环，绝不被拍平成方块（仪表盘进度弧、同心圈层等版式的核心保真）──
/** 是否弧形状（需走 SVG 路径而非方框填充）。 */
function isArcShape(it: PptItemShape): boolean {
  return it.geom === 'donut' || it.geom === 'blockArc';
}
/** 弧形状的填充色：优先纯色 fill+alpha；只有渐变时取中间档代表色；再兜底鎏金。 */
function arcFill(it: PptItemShape): string {
  if (it.fill) return rgba(it.fill, it.alpha == null ? 100 : it.alpha);
  if (it.grad && it.grad.stops && it.grad.stops.length) {
    const s = it.grad.stops[Math.floor(it.grad.stops.length / 2)] || it.grad.stops[0];
    return rgba(s.color, s.alpha == null ? 100 : s.alpha);
  }
  return 'rgba(198,161,91,1)';
}
/** 弧形状的描边色（层与层之间的细缝，如同心圈层的分隔线）；无描边返回 null。 */
function arcStroke(it: PptItemShape): string | null {
  return it.line && it.line.color ? '#' + it.line.color : null;
}
/** 孔径比（内径/外径，0..1）；缺省 0.5，夹到 (0,0.98)。 */
function donutHole(it: PptItemShape): number {
  const h = it.arc && typeof it.arc.hole === 'number' ? it.arc.hole : 0.5;
  return Math.min(0.98, Math.max(0, h));
}
/** 圆环带（viewBox 0..100）：用中线半径 r + 环宽 w 的描边圆一笔画出实心环带。 */
function donutBand(it: PptItemShape): { r: number; w: number } {
  const rO = 50;
  const rI = 50 * donutHole(it);
  return { r: (rO + rI) / 2, w: rO - rI };
}
/** 圆环内缘半径（用于画内圈细缝）。 */
function donutInnerR(it: PptItemShape): number {
  return 50 * donutHole(it);
}
/** OOXML 角度（东=0°、顺时针·SVG y 向下恰好同向）→ viewBox 0..100 坐标。 */
function arcXY(cx: number, cy: number, r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
/** 扇环（annular sector）path：外弧 start→end(顺时针) → 内弧 end→start，闭合成环带扇形。 */
function blockArcPath(it: PptItemShape): string {
  const cx = 50, cy = 50, rO = 50;
  const rI = rO * donutHole(it);
  const start = it.arc && typeof it.arc.start === 'number' ? it.arc.start : -90;
  const end = it.arc && typeof it.arc.end === 'number' ? it.arc.end : 0;
  let sweep = end - start;
  while (sweep <= 0) sweep += 360;
  while (sweep > 360) sweep -= 360;
  const large = sweep > 180 ? 1 : 0;
  const [ox1, oy1] = arcXY(cx, cy, rO, start);
  const [ox2, oy2] = arcXY(cx, cy, rO, end);
  const [ix2, iy2] = arcXY(cx, cy, rI, end);
  const [ix1, iy1] = arcXY(cx, cy, rI, start);
  const f = (n: number) => n.toFixed(3);
  return (
    `M ${f(ox1)} ${f(oy1)} ` +
    `A ${rO} ${rO} 0 ${large} 1 ${f(ox2)} ${f(oy2)} ` +
    `L ${f(ix2)} ${f(iy2)} ` +
    `A ${rI} ${rI} 0 ${large} 0 ${f(ix1)} ${f(iy1)} Z`
  );
}
// ── 多边形·箭头族：菱形/六角/八角/五角星/五边形/人字/上下右向箭头/凹口右向箭头 ──
// 用 SVG polygon（viewBox 0..100、preserveAspectRatio="none" 随框拉伸铺满、非缩放描边）精确画出真形状，
// 与 OOXML「预设几何拉伸到包围盒」完全同构，绝不再被拍平成正方形框（用户 2026-07-11：对比·痛点对策的箭头此前成两个方块）。
const POLY_POINTS: Record<string, string> = {
  diamond: '50,0 100,50 50,100 0,50',
  hexagon: '25,0 75,0 100,50 75,100 25,100 0,50',
  octagon: '29.3,0 70.7,0 100,29.3 100,70.7 70.7,100 29.3,100 0,70.7 0,29.3',
  pentagon: '0,0 75,0 100,50 75,100 0,100',            // 人字流程首块（右尖五边形）
  chevron: '0,0 75,0 100,50 75,100 0,100 25,50',        // 人字流程中/末块（左凹右尖）
  star5: '50,0 61.2,34.5 97.6,34.5 68.2,55.9 79.4,90.5 50,69.1 20.6,90.5 31.8,55.9 2.4,34.5 38.8,34.5',
  rightArrow: '0,30 60,30 60,10 100,50 60,90 60,70 0,70',
  notchedRightArrow: '0,30 60,30 60,10 100,50 60,90 60,70 0,70 15,50',  // 凹口右向箭头：尾部一个 V 凹口
  upArrow: '30,100 30,40 10,40 50,0 90,40 70,40 70,100',
  downArrow: '30,0 30,60 10,60 50,100 90,60 70,60 70,0',
};
/** 是否预设多边形/箭头形状（需走 SVG polygon 而非方框填充）。 */
function isPresetPoly(it: PptItemShape): boolean {
  return Object.prototype.hasOwnProperty.call(POLY_POINTS, it.geom);
}
/** 预设多边形顶点串（viewBox 0..100）。 */
function presetPolyPoints(it: PptItemShape): string {
  return POLY_POINTS[it.geom] || '';
}
/** 预设多边形填充色：优先纯色 fill+alpha；只有渐变时取中间档代表色；都没有则透明（fill-less 就该透明，绝不臆造鎏金）。 */
function presetPolyFill(it: PptItemShape): string {
  if (it.fill) return rgba(it.fill, it.alpha == null ? 100 : it.alpha);
  if (it.grad && it.grad.stops && it.grad.stops.length) {
    const s = it.grad.stops[Math.floor(it.grad.stops.length / 2)] || it.grad.stops[0];
    return rgba(s.color, s.alpha == null ? 100 : s.alpha);
  }
  return 'none';
}
/** 预设多边形描边宽（px·非缩放描边下就是最终像素宽）；无描边时给 0。 */
function presetPolyStrokeW(it: PptItemShape): number {
  if (!(it.line && it.line.color)) return 0;
  return Math.max(0.5, (it.line.w || 0.75) * ptToPx.value);
}
// PowerPoint 默认文本框内边距（EMU）：左右 0.1"＝91440、上下 0.05"＝45720。反读没带 margins 时回落它、与成品一致。
const DEF_MARGINS = { l: 91440, r: 91440, t: 45720, b: 45720 };
/** 文字容器（按锚点做纵向对齐；内边距＝成品文本框真实边距，tight 窄框边距为 0，两位数编号才不被挤成两行）。 */
function textWrapStyle(anchor?: string, margins?: { l: number; r: number; t: number; b: number }) {
  const justify = anchor === 'middle' ? 'center' : anchor === 'bottom' ? 'flex-end' : 'flex-start';
  const m = margins || DEF_MARGINS;
  const e = emuToPx.value;
  const px = (v: number) => (Math.max(0, v) * e).toFixed(1) + 'px';
  return {
    position: 'absolute' as const,
    inset: '0',
    display: 'flex',
    flexDirection: 'column' as const,
    justifyContent: justify,
    // 上 右 下 左：EMU→px，与成品文本框内边距分毫不差
    padding: px(m.t) + ' ' + px(m.r) + ' ' + px(m.b) + ' ' + px(m.l),
    overflow: 'hidden',
  };
}
/** 形状「有效背景」hex（供其内文字无显式字色时挑可读默认色用）：本形状不透明填充优先（solid 本色 / gradient 首档），
 *  全透明或无填充则回落整页背景。 */
function shapeBgHex(it: PptItemShape): string {
  if (it.fill && it.alpha !== 0) return it.fill;
  if (it.grad && Array.isArray(it.grad.stops) && it.grad.stops.length && it.grad.stops[0]?.color) return it.grad.stops[0].color;
  return pageBgHex();
}
/** run 内联样式。bgHex＝该文字所在的有效背景（文本框＝整页背景、形状内文字＝形状背景），仅当反读没带真实字色时据它挑可读默认色。 */
function runStyle(
  run: { sz: number | null; bold: boolean; color: string | null; font?: string },
  wrap = true,
  bgHex?: string,
) {
  return {
    fontSize: Math.max(1, (run.sz || 18) * ptToPx.value).toFixed(2) + 'px',
    fontWeight: run.bold ? 700 : 400,
    // 反读拿到真实字色＝逐字用（零回归）；没带（外部/老 PPT 常把正文留作主题默认色）＝按有效背景挑可读默认色，
    // 绝不再一律回落白字（否则浅底上的正文整片看不见·与表格数据行同一类毛病，用户 2026-07-11 无头自验实拍）。
    color: run.color ? '#' + run.color : readableText(bgHex || pageBgHex()),
    fontFamily: famOf(run.font),
    // 行距不在 run（内联）上写死；由所在段落 paraStyle 忠实还原成品真实行距（见 paraStyle）。
    // wrap=false（徽标数字等）→ 绝不换行；wrap=true → 正常自动换行（保留空白）。
    whiteSpace: (wrap ? 'pre-wrap' : 'pre') as 'pre-wrap' | 'pre',
    wordBreak: (wrap ? 'break-word' : 'normal') as 'break-word' | 'normal',
  };
}

// PowerPoint 行距「倍数」与 CSS line-height 的换算：实测（PowerPoint 出图逐像素量）为线性 ×1.2，
// 即 1.0→1.2、1.25→1.5、1.5→1.8。据此把成品真实行距一比一还原到预览，不再写死。
const LINE_NATURAL = 1.2;
function paraStyle(p: { align?: string; ls?: number; lsPt?: number }) {
  // 文字块都有自己的绝对字号。避免段落继承界面字号，给缩略图里的每一行撑出屏幕字号的高度。
  const st: Record<string, string | number> = { textAlign: (p.align as string) ?? 'left', margin: 0, fontSize: 0 };
  if (typeof p.lsPt === 'number') st.lineHeight = Math.max(1, p.lsPt * ptToPx.value).toFixed(2) + 'px';
  else if (typeof p.ls === 'number') st.lineHeight = (p.ls * LINE_NATURAL).toFixed(3);
  else st.lineHeight = String(LINE_NATURAL);
  return st;
}

/** 图片（含四边裁切比例：把可见区域铺满外框）。 */
function imageInner(it: PptItemImage) {
  const c = it.crop || { l: 0, r: 0, t: 0, b: 0 };
  const dw = Math.max(0.01, 1 - (c.l || 0) - (c.r || 0));
  const dh = Math.max(0.01, 1 - (c.t || 0) - (c.b || 0));
  return {
    position: 'absolute' as const,
    width: (100 / dw).toFixed(3) + '%',
    height: (100 / dh).toFixed(3) + '%',
    left: (-(c.l || 0) / dw * 100).toFixed(3) + '%',
    top: (-(c.t || 0) / dh * 100).toFixed(3) + '%',
    objectFit: 'fill' as const,
  };
}

/** 连线/多边形描边宽度（px·非缩放描边）：与形状描边同一 px 下限，缩略图里细线也不至于细到看不见。 */
function strokePx(wPt: number | null | undefined): string {
  return Math.max(0.4, (wPt || 0.75) * ptToPx.value).toFixed(2);
}
/** 连线描边色（缺色兜底鎏金，与引擎辐射细线同色系，绝不给非法色）。 */
function lineColor(it: PptItemLine): string {
  return it.line && it.line.color ? '#' + it.line.color : '#C8A55B';
}
/** 带箭头连线的三角箭头（在 EMU 视图坐标系里算，随 viewBox 等比缩放）：尖端落在 (x2,y2)、底边垂直于连线走向。 */
function arrowHead(it: PptItemLine): string {
  const dx = it.x2 - it.x1;
  const dy = it.y2 - it.y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const size = Math.max((it.line?.w || 1.5) * 12700 * 3.4, 64000); // 箭头长度（EMU）
  const bx = it.x2 - ux * size; // 底边中点
  const by = it.y2 - uy * size;
  const px = -uy; // 垂直方向
  const py = ux;
  const hw = size * 0.52; // 底边半宽
  return (
    `${it.x2},${it.y2} ` +
    `${(bx + px * hw).toFixed(0)},${(by + py * hw).toFixed(0)} ` +
    `${(bx - px * hw).toFixed(0)},${(by - py * hw).toFixed(0)}`
  );
}
/** 多边形顶点串（绝对 EMU）。 */
function polyPoints(it: PptItemPoly): string {
  return (it.pts || []).map((p) => `${p[0]},${p[1]}`).join(' ');
}
function polyFill(it: PptItemPoly): string {
  return it.fill ? rgba(it.fill, it.alpha == null ? 100 : it.alpha) : 'none';
}
function polyStroke(it: PptItemPoly): string {
  return it.line && it.line.color ? '#' + it.line.color : 'none';
}

/** 图表保真：按真实类型分画（柱/条/线/面积/饼/圆环/雷达），并用成品的真实颜色上色——
 *  读不回真色（老数据/异常）才回落这套默认盘，绝不因缺色而空白（§5d 防御式·零回归）。 */
const CHART_PALETTE = ['#B89A5E', '#4C7DB0', '#163C5E', '#8FB3D9', '#C9A96A', '#6E93B8'];

/** ctype 规整成干净类型名。引擎新版已给干净名，这里做防御式兜底（旧缓存/异常仍可能是原始枚举串）。 */
function chartKind(ctype: string): 'column' | 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'radar' {
  const s = String(ctype || '').toLowerCase();
  if (s.includes('doughnut') || s.includes('donut')) return 'doughnut';
  if (s.includes('pie')) return 'pie';
  if (s.includes('radar')) return 'radar';
  if (s.includes('area')) return 'area';
  if (s.includes('line')) return 'line';
  if (s.includes('bar')) return 'bar'; // 横向条形
  return 'column'; // 纵向柱状（含 clustered / 认不出的兜底）
}
function normHex(c: string | undefined | null): string | null {
  if (!c) return null;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(c).trim());
  return m ? '#' + m[1] : null;
}
/** 每系列颜色（柱/条/线/面积/雷达）：优先成品真实色，缺位回落默认盘。 */
function seriesColor(it: PptItemChart, si: number): string {
  return normHex(it.colors?.[si]) || CHART_PALETTE[si % CHART_PALETTE.length];
}
/** 每切片颜色（饼/圆环）：优先成品真实色，缺位回落默认盘。 */
function sliceColor(it: PptItemChart, i: number): string {
  return normHex(it.colors?.[i]) || CHART_PALETTE[i % CHART_PALETTE.length];
}
function chartSeriesList(it: PptItemChart) {
  return Array.isArray(it.series) ? it.series : [];
}
function chartCats(it: PptItemChart): string[] {
  const s = chartSeriesList(it);
  return Array.isArray(it.cats) && it.cats.length ? it.cats : (s[0]?.vals || []).map((_, i) => String(i + 1));
}
/** 好看刻度（与引擎 _nice_axis 同族）：无成品钉死轴时前端据数据自算，保证缺省也有一致刻度。 */
function niceAxis(vmin: number, vmax: number, target = 5): { min: number; max: number; unit: number } {
  const lo = Math.min(0, vmin);
  let hi = Math.max(vmax, 0);
  if (hi <= lo) hi = lo + 1;
  const span = hi - lo || 1;
  let raw = span / target;
  if (raw <= 0) raw = 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const min = Math.floor(lo / step) * step;
  let max = Math.ceil(hi / step) * step;
  if (max <= min) max = min + step;
  return { min, max, unit: step };
}
/** 图表数值轴：优先成品钉死的 it.axis（与导出分毫不差），缺省按数据自算；带刻度值数组。 */
function chartAxis(it: PptItemChart): { min: number; max: number; unit: number; pct: boolean; ticks: number[] } {
  let a = it.axis;
  if (!a) {
    const series = chartSeriesList(it);
    const stacked = /stacked/.test(String(it.ctype || '').toLowerCase());
    const vals: number[] = [];
    if (stacked) {
      const cats = chartCats(it);
      for (let ci = 0; ci < cats.length; ci++) vals.push(series.reduce((s, se) => s + (se.vals?.[ci] || 0), 0));
    } else {
      for (const s of series) for (const v of s.vals || []) vals.push(v);
    }
    const dmin = vals.length ? Math.min(...vals) : 0;
    const dmax = vals.length ? Math.max(...vals) : 1;
    a = { ...niceAxis(dmin, dmax), pct: false };
  }
  const unit = a.unit > 0 ? a.unit : (a.max - a.min) || 1;
  const ticks: number[] = [];
  for (let v = a.min; v <= a.max + unit * 1e-6; v += unit) ticks.push(Math.round(v * 1e6) / 1e6);
  return { min: a.min, max: a.max, unit, pct: !!a.pct, ticks };
}
/** 刻度值文本：百分比轴显示整百分比，否则去尾零。 */
function axisLabel(v: number, pct: boolean): string {
  if (pct) return Math.round(v * 100) + '%';
  return String(Math.round(v * 100) / 100);
}
/** 网格线颜色：成品同色，缺省中性灰（浅/深主题都可见——不再写死白色）。 */
function gridColorOf(it: PptItemChart): string {
  return normHex(it.gridColor) || 'rgba(140,150,165,0.45)';
}
/** 图表轴/类别标签「反读没拿到成品真实色」时的缺省色：按整页背景明暗二选一——
 *  浅底用深字（否则近白缺省色整片看不见·外部/老 PPT 的图表常把轴标签留作主题默认色＝反读拿不到），
 *  深底沿用原来的近白缺省（深色主题预览一字不改·零回归）。与表格/正文同一类修复。 */
function chartLabelDefault(darkThemeHex: string, lightThemeHex: string): string {
  return lum(pageBgHex()) > 150 ? lightThemeHex : darkThemeHex;
}
/** 数值刻度文字色：成品同色，缺省按底色明暗挑（浅底深字/深底浅字）。 */
function axisTextColor(it: PptItemChart): string {
  return normHex(it.axisColor) || chartLabelDefault('#9fb0c3', '#5b6673');
}
/** 类别标签文字色：成品同色，缺省按底色明暗挑（浅底深字/深底浅字）。 */
function catTextColor(it: PptItemChart): string {
  return normHex(it.catColor) || chartLabelDefault('#dfe7f0', '#333d47');
}
/** 饼/圆环切片上「类别名＋百分比」标签文字色：成品同色，缺省按底色明暗挑（深底白字/浅底深字）——
 *  不再写死白字（浅色主题上白标签压浅色切片会看不见，是老 bug）。 */
function dlblTextColor(it: PptItemChart): string {
  return normHex(it.dlblColor) || chartLabelDefault('#ffffff', '#333d47');
}
/** 成品是否出图例：反读到 legend 才画（多系列/组合图成品有·单系列常无→零回归）。 */
function chartHasLegend(it: PptItemChart): boolean {
  return !!it.legend;
}
/** 图例条目（色块+名字）：饼/圆环按「类别」逐切片列，其余按「系列」列——与成品图例一致。 */
function chartLegendItems(it: PptItemChart): { name: string; color: string }[] {
  const k = chartKind(it.ctype);
  if (k === 'pie' || k === 'doughnut') {
    return chartCats(it).map((c, i) => ({ name: String(c ?? ''), color: sliceColor(it, i) }));
  }
  return chartSeriesList(it).map((s, si) => ({ name: s.name || ui('系列{0}', [si + 1]), color: seriesColor(it, si) }));
}
/** 图例文字色：与类别标签同族——浅底深字/深底浅字，成品无图例专属反读色故复用缺省盘。 */
function legendTextColor(): string {
  return chartLabelDefault('#dfe7f0', '#333d47');
}
/** 图例位置短码：b底/t顶/l左/r右/tr右上角；缺省底部（自研成品一律底部→与导出一致·零回归）。 */
function chartLegendSide(it: PptItemChart): string {
  return it.legend || 'b';
}
/** 图例在左/右＝主体与图例并排（行布局）；顶/底/角＝上下叠放（列布局）。 */
function chartLegendRow(it: PptItemChart): boolean {
  const s = chartLegendSide(it);
  return chartHasLegend(it) && (s === 'l' || s === 'r');
}
/** 图例排在主体「之前」（顶/左/右上角）还是「之后」（底/右）：靠 flex order 摆位，主体永远填满剩余格。 */
function chartLegendBefore(it: PptItemChart): boolean {
  const s = chartLegendSide(it);
  return s === 't' || s === 'l' || s === 'tr';
}
/** 数值轴刻度在「0→1 归一位置」上的位置（frac＝(t-base)/range）：柱/条据此画网格线与刻度值。 */
function chartTicks(it: PptItemChart) {
  const ax = chartAxis(it);
  const base = Math.max(ax.min, 0);
  const range = ax.max - base || 1;
  return ax.ticks.map((t) => ({ v: t, frac: (t - base) / range, label: axisLabel(t, ax.pct) }));
}
/** 数值刻度栏宽度用：最长刻度文本的字符数（用来给左侧刻度栏留够宽度，别让刻度值被挤没）。 */
function chartYLabelW(it: PptItemChart): number {
  let m = 1;
  for (const t of chartTicks(it)) m = Math.max(m, t.label.length);
  return m;
}

/** 纵向柱状：每类别一组、组内每系列一柱（高度归一到成品钉死的数值轴 0→max，与导出等高）。
 *  single＝单系列（成品此时在柱顶标数值 OUTSIDE_END，预览据此在柱顶标 label）。 */
function chartColumns(it: PptItemChart) {
  const series = chartSeriesList(it);
  const ax = chartAxis(it);
  const base = Math.max(ax.min, 0);
  const range = ax.max - base || 1;
  const single = series.length === 1;
  return chartCats(it).map((cat, ci) => ({
    cat,
    single,
    bars: series.map((s, si) => {
      const v = s.vals?.[ci] || 0;
      const pct = ((v - base) / range) * 100;
      return { h: v > 0 ? Math.max(0.5, pct) : 0, color: seriesColor(it, si), label: axisLabel(v, ax.pct) };
    }),
  }));
}
/** 横向条形：每类别一行、行内每系列一条（宽度归一到成品钉死的数值轴 0→max，与导出等长）。
 *  · **类别自下而上翻转**：成品(soffice/PowerPoint 的 BAR_CLUSTERED)把首类别画在**最下**、自下而上排；预览据此把行序翻转，与导出一致（用户 2026-07-11：条形图类别顺序此前上下颠倒）。
 *  · single＝单系列（成品此时在条末标数值 OUTSIDE_END，预览据此在条末标 label）。 */
function chartBarsH(it: PptItemChart) {
  const series = chartSeriesList(it);
  const ax = chartAxis(it);
  const base = Math.max(ax.min, 0);
  const range = ax.max - base || 1;
  const single = series.length === 1;
  const rows = chartCats(it).map((cat, ci) => ({
    cat,
    single,
    bars: series.map((s, si) => {
      const v = s.vals?.[ci] || 0;
      const pct = ((v - base) / range) * 100;
      return { w: v > 0 ? Math.max(0.5, pct) : 0, color: seriesColor(it, si), label: axisLabel(v, ax.pct) };
    }),
  }));
  rows.reverse(); // 首类别落到最下：与成品条形图自下而上的类别顺序对齐
  return rows;
}

// —— SVG 极坐标小工具（0° 在正上方、顺时针）——
function polarXY(cx: number, cy: number, r: number, deg: number): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
/** 饼/圆环切片模型：绝对值累加分角 → 每片一段扇形/环形 path + 中位角类别百分比标签（hole>0＝圆环内半径比例）。 */
function chartPie(it: PptItemChart, hole: number) {
  const series = chartSeriesList(it);
  const cats = chartCats(it);
  const vals = (series[0]?.vals || []).map((v) => (v > 0 ? v : 0));
  const tot = vals.reduce((a, b) => a + b, 0) || 1;
  const cx = 50, cy = 50, rO = 42, rI = hole > 0 ? rO * hole : 0;
  let acc = 0;
  return vals.map((v, i) => {
    const a0 = (acc / tot) * 360;
    acc += v;
    const a1 = (acc / tot) * 360;
    const large = a1 - a0 > 180 ? 1 : 0;
    const [x0o, y0o] = polarXY(cx, cy, rO, a0);
    const [x1o, y1o] = polarXY(cx, cy, rO, a1);
    let d: string;
    if (rI > 0) {
      const [x0i, y0i] = polarXY(cx, cy, rI, a0);
      const [x1i, y1i] = polarXY(cx, cy, rI, a1);
      d = `M ${x0o.toFixed(2)} ${y0o.toFixed(2)} A ${rO} ${rO} 0 ${large} 1 ${x1o.toFixed(2)} ${y1o.toFixed(2)} L ${x1i.toFixed(2)} ${y1i.toFixed(2)} A ${rI} ${rI} 0 ${large} 0 ${x0i.toFixed(2)} ${y0i.toFixed(2)} Z`;
    } else {
      d = `M ${cx} ${cy} L ${x0o.toFixed(2)} ${y0o.toFixed(2)} A ${rO} ${rO} 0 ${large} 1 ${x1o.toFixed(2)} ${y1o.toFixed(2)} Z`;
    }
    const [lx, ly] = polarXY(cx, cy, rI > 0 ? (rO + rI) / 2 : rO * 0.62, (a0 + a1) / 2);
    const pct = Math.round((v / tot) * 100);
    return { d, color: sliceColor(it, i), lx, ly, label: (cats[i] ? cats[i] + ' ' : '') + pct + '%', show: a1 - a0 >= 18 };
  });
}
/** 折线/面积：归一坐标系（宽 100 高 60、非等比拉满绘图区）里每系列一条折线；面积图闭合到 0 基线（实心填充，与导出 AREA 一致）；
 *  数值按成品钉死的数值轴归一（与导出等高），并带水平网格线 y（供刻度线/刻度值对齐）与类别 x（供类别标签对齐）。 */
function chartLine(it: PptItemChart, filled: boolean) {
  const series = chartSeriesList(it);
  const cats = chartCats(it);
  const n = Math.max(1, cats.length);
  const ax = chartAxis(it);
  const range = ax.max - ax.min || 1;
  const W = 100, H = 60, mx = 4, mt = 3, mb = 3;
  const px = (i: number) => (n <= 1 ? W / 2 : mx + (i * (W - 2 * mx)) / (n - 1));
  const py = (v: number) => H - mb - (((v || 0) - ax.min) / range) * (H - mt - mb);
  const baseY = py(Math.max(ax.min, 0));
  const lines = series.map((s, si) => {
    const pts = cats.map((_, i) => `${px(i).toFixed(2)},${py(s.vals?.[i] || 0).toFixed(2)}`);
    const color = seriesColor(it, si);
    const area = filled ? `${px(0).toFixed(2)},${baseY.toFixed(2)} ${pts.join(' ')} ${px(n - 1).toFixed(2)},${baseY.toFixed(2)}` : '';
    return { points: pts.join(' '), dots: cats.map((_, i) => ({ x: px(i), y: py(s.vals?.[i] || 0) })), color, area };
  });
  const grid = ax.ticks.map((t) => ({ topPct: (py(t) / H) * 100, label: axisLabel(t, ax.pct) }));
  const catPos = cats.map((c, i) => ({ leftPct: px(i), text: c }));
  return { lines, grid, catPos };
}
/** 雷达：每类别一根轴（等分 360°），每系列一圈闭合多边形（描边+顶点标记、无填充，与导出 RADAR_MARKERS 一致）；
 *  同心参考环按成品数值轴的每个刻度画（半径＝(t-min)/range·R），并出类别标签；网格/描边走成品同色（浅色主题也可见）。 */
function chartRadar(it: PptItemChart) {
  const series = chartSeriesList(it);
  const cats = chartCats(it);
  const n = Math.max(1, cats.length);
  const ax = chartAxis(it);
  const range = ax.max - ax.min || 1;
  const cx = 50, cy = 50, R = 38;
  const axisPt = (i: number, r: number) => polarXY(cx, cy, r, (i * 360) / n);
  const rFrac = (v: number) => (((v || 0) - ax.min) / range) * R;
  const rings = ax.ticks
    .filter((t) => t > ax.min + 1e-9)
    .map((t) => cats.map((_, i) => axisPt(i, ((t - ax.min) / range) * R).map((x) => x.toFixed(2)).join(',')).join(' '));
  const axes = cats.map((_, i) => { const [x, y] = axisPt(i, R); return { x, y }; });
  const polys = series.map((s, si) => ({
    points: cats.map((_, i) => axisPt(i, rFrac(s.vals?.[i] || 0)).map((x) => x.toFixed(2)).join(',')).join(' '),
    dots: cats.map((_, i) => { const [x, y] = axisPt(i, rFrac(s.vals?.[i] || 0)); return { x, y }; }),
    color: seriesColor(it, si),
  }));
  const labels = cats.map((c, i) => { const [x, y] = axisPt(i, R + 6); return { x, y, text: c }; });
  return { rings, axes, polys, labels, cx, cy };
}
</script>

<template>
  <div
    class="ppt-slide"
    :style="{ position: 'relative', width: props.width + 'px', height: heightPx + 'px', overflow: 'hidden', ...bgStyle }"
  >
    <template v-for="(it, i) in props.page.shapes" :key="i">
      <!-- 形状（可含文字）。外部/老 PPT 大量正文长在自选图形（圆角矩形卡片/色块标题）里——直接编辑模式下，形状里的文字
           同样可点进去直接改（内层文字容器 contenteditable，外层保留填充/描边/圆角不受影响；老口径下形状恒只读·零回归）。
           圆环/扇环（仪表盘进度弧、同心圈层）走 SVG 精确画环，绝不拍平成方块；其余矩形/圆角/椭圆沿用方框填充。 -->
      <div v-if="it.kind === 'shape'" :style="boxStyle(it)">
        <!-- 弧形状：SVG 圆环带 / 扇环（viewBox 0..100，随方框等比铺满；方框在版心里是物理正方，圆不会被压扁） -->
        <svg
          v-if="isArcShape(it as PptItemShape)"
          viewBox="0 0 100 100"
          preserveAspectRatio="xMidYMid meet"
          :style="{ position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'visible', filter: shapeShadow(it as PptItemShape) }"
        >
          <template v-if="(it as PptItemShape).geom === 'donut'">
            <circle
              cx="50" cy="50"
              :r="donutBand(it as PptItemShape).r"
              fill="none"
              :stroke="arcFill(it as PptItemShape)"
              :stroke-width="donutBand(it as PptItemShape).w"
            />
            <template v-if="arcStroke(it as PptItemShape)">
              <circle cx="50" cy="50" r="49.7" fill="none" :stroke="arcStroke(it as PptItemShape)!" stroke-width="0.6" />
              <circle cx="50" cy="50" :r="donutInnerR(it as PptItemShape)" fill="none" :stroke="arcStroke(it as PptItemShape)!" stroke-width="0.6" />
            </template>
          </template>
          <path
            v-else
            :d="blockArcPath(it as PptItemShape)"
            :fill="arcFill(it as PptItemShape)"
            :stroke="arcStroke(it as PptItemShape) || 'none'"
            :stroke-width="arcStroke(it as PptItemShape) ? 0.6 : 0"
          />
        </svg>
        <!-- 多边形/箭头族：SVG polygon（随方框拉伸铺满、非缩放描边），与 OOXML 预设几何完全同构；绝不拍平成方块 -->
        <svg
          v-else-if="isPresetPoly(it as PptItemShape)"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          :style="{ position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'visible', filter: shapeShadow(it as PptItemShape) }"
        >
          <polygon
            :points="presetPolyPoints(it as PptItemShape)"
            :fill="presetPolyFill(it as PptItemShape)"
            :stroke="arcStroke(it as PptItemShape) || 'none'"
            :stroke-width="presetPolyStrokeW(it as PptItemShape)"
            vector-effect="non-scaling-stroke"
          />
        </svg>
        <!-- 非弧/非多边形：方框填充层（背景/描边/圆角，含上两角圆角 round2top、圆匾 plaque），与文字层叠放 -->
        <div v-else :style="{ position: 'absolute', inset: '0', ...shapeStyle(it as PptItemShape), filter: shapeShadow(it as PptItemShape) }"></div>
        <!-- 文字层（两类形状共用：仪表盘/圈层的文字其实是独立文本框，这里主要给外部 PPT 里长在形状内的正文用） -->
        <div
          v-if="(it as PptItemShape).paras && (it as PptItemShape).paras!.length"
          :style="textWrapStyle((it as PptItemShape).anchor, (it as PptItemShape).margins)"
          :class="{ 'ppt-editbox': isEditableShape(it as PptItemShape) }"
          :contenteditable="isEditableShape(it as PptItemShape) ? 'true' : undefined"
          :spellcheck="isEditableShape(it as PptItemShape) ? 'false' : undefined"
          :title="isEditableShape(it as PptItemShape) ? editHint : undefined"
          @focus="isEditableShape(it as PptItemShape) && emit('editing', true)"
          @blur="isEditableShape(it as PptItemShape) && onSlideEditBlur(it as PptItemShape, $event)"
          @keydown="isEditableShape(it as PptItemShape) && onSlideEditKeydown($event)"
        >
          <div v-for="(p, pi) in (it as PptItemShape).paras" :key="pi" :style="paraStyle(p)">
            <span v-for="(r, ri) in p.runs" :key="ri" :style="runStyle(r, (it as PptItemShape).wrap !== false, shapeBgHex(it as PptItemShape))">{{ r.t }}</span>
          </div>
        </div>
      </div>

      <!-- 纯文本框（带认得的句柄且 editable 时＝可点进去直接改，像 PowerPoint 页内编辑：老口径认 owl 记号、直接编辑模式认 shape:{id}） -->
      <div
        v-else-if="it.kind === 'text'"
        :style="boxStyle(it)"
        :class="{ 'ppt-editbox': isEditableText(it as PptItemText) }"
        :contenteditable="isEditableText(it as PptItemText) ? 'true' : undefined"
        :spellcheck="isEditableText(it as PptItemText) ? 'false' : undefined"
        :title="isEditableText(it as PptItemText) ? editHint : undefined"
        @focus="isEditableText(it as PptItemText) && emit('editing', true)"
        @blur="isEditableText(it as PptItemText) && onSlideEditBlur(it as PptItemText, $event)"
        @keydown="isEditableText(it as PptItemText) && onSlideEditKeydown($event)"
      >
        <div :style="textWrapStyle((it as PptItemText).anchor, (it as PptItemText).margins)">
          <div v-for="(p, pi) in (it as PptItemText).paras" :key="pi" :style="paraStyle(p)">
            <span v-for="(r, ri) in p.runs" :key="ri" :style="runStyle(r, (it as PptItemText).wrap !== false, pageBgHex())">{{ r.t }}</span>
          </div>
        </div>
      </div>

      <!-- 图片 -->
      <div v-else-if="it.kind === 'image'" :style="{ ...boxStyle(it), overflow: 'hidden' }">
        <img :src="(it as PptItemImage).data" :style="imageInner(it as PptItemImage)" alt="" draggable="false" />
      </div>

      <!-- 表格 -->
      <div v-else-if="it.kind === 'table'" :style="boxStyle(it)">
        <table class="ppt-tbl" :style="{ width: '100%', height: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }">
          <colgroup v-if="(it as PptItemTable).cols && (it as PptItemTable).cols!.length">
            <col v-for="(cw, ci) in (it as PptItemTable).cols" :key="ci" :style="{ width: (cw * 100).toFixed(3) + '%' }" />
          </colgroup>
          <tr v-for="(row, ri) in (it as PptItemTable).rows" :key="ri">
            <td
              v-for="(cell, ci) in row"
              :key="ci"
              :style="{
                border: '1px solid rgba(255,255,255,0.25)',
                background: (it as PptItemTable).fills?.[ri]?.[ci] ? '#' + (it as PptItemTable).fills[ri][ci] : 'transparent',
                color: tblColor(it as PptItemTable, ri, ci),
                fontSize: tblFontSize(it as PptItemTable, ri, ci),
                fontFamily: baseFont,
                padding: (1.5 * ptToPx).toFixed(1) + 'px ' + (3 * ptToPx).toFixed(1) + 'px',
                textAlign: tblAlign(it as PptItemTable, ri, ci),
                fontWeight: tblWeight(it as PptItemTable, ri, ci),
                overflow: 'hidden',
              }"
              :class="{ 'ppt-editbox': isEditableCell(it as PptItemTable) }"
              :contenteditable="isEditableCell(it as PptItemTable) ? 'true' : undefined"
              :spellcheck="isEditableCell(it as PptItemTable) ? 'false' : undefined"
              :title="isEditableCell(it as PptItemTable) ? '点这格直接改文字（回车换行，改完点别处即保存）' : undefined"
              @focus="isEditableCell(it as PptItemTable) && emit('editing', true)"
              @blur="isEditableCell(it as PptItemTable) && onSlideCellBlur(it as PptItemTable, ri, ci, $event)"
              @keydown="isEditableCell(it as PptItemTable) && onSlideEditKeydown($event)"
            >
              {{ cell }}
            </td>
          </tr>
        </table>
      </div>

      <!-- 图表：按真实类型分画（柱/条/线/面积/饼/圆环/雷达），用成品真实颜色上色（与导出分毫不差） -->
      <!-- flex 容器：主体 + 图例带（若成品有）按成品图例位置摆放（底/顶＝列布局、左/右＝行布局），互不遮挡；
           单系列无图例时主体独占整格＝与原来分毫不差·零回归 -->
      <div v-else-if="it.kind === 'chart'" :style="{ ...boxStyle(it), overflow: 'hidden', display: 'flex', flexDirection: chartLegendRow(it as PptItemChart) ? 'row' : 'column' }">
       <!-- 图表主体：吃掉除图例带以外的全部空间（cross 轴靠 align-items:stretch 自动铺满，内部各图按 width/height:100% 铺满本层）。
            order 让图例摆前/摆后（顶/左/右上角在前，底/右在后），主体总在另一侧填满剩余格。 -->
       <div :style="{ flex: '1 1 0', minHeight: '0', minWidth: '0', position: 'relative', order: chartLegendBefore(it as PptItemChart) ? 2 : 1 }">
        <!-- 纵向柱状：左侧数值刻度 + 水平网格线 + 底部类别（与导出坐标轴一致；柱高按成品钉死的数值轴归一） -->
        <div
          v-if="chartKind((it as PptItemChart).ctype) === 'column'"
          :style="{ width: '100%', height: '100%', boxSizing: 'border-box', display: 'grid', gridTemplateColumns: 'auto 1fr', gridTemplateRows: '1fr auto', padding: (6 * ptToPx).toFixed(1) + 'px ' + (8 * ptToPx).toFixed(1) + 'px ' + (4 * ptToPx).toFixed(1) + 'px ' + (5 * ptToPx).toFixed(1) + 'px' }"
        >
          <div :style="{ position: 'relative', minWidth: (chartYLabelW(it as PptItemChart) * 4.8 + 6).toFixed(0) + 'px' }">
            <div
              v-for="(t, ti) in chartTicks(it as PptItemChart)"
              :key="ti"
              :style="{ position: 'absolute', top: ((1 - t.frac) * 100).toFixed(2) + '%', right: (4 * ptToPx).toFixed(1) + 'px', transform: 'translateY(-50%)', fontSize: Math.max(1, 8 * ptToPx).toFixed(2) + 'px', color: axisTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', lineHeight: '1' }"
            >{{ t.label }}</div>
          </div>
          <div :style="{ position: 'relative' }">
            <div
              v-for="(t, ti) in chartTicks(it as PptItemChart)"
              :key="'g' + ti"
              :style="{ position: 'absolute', left: '0', right: '0', top: ((1 - t.frac) * 100).toFixed(2) + '%', borderTop: '1px solid ' + gridColorOf(it as PptItemChart) }"
            ></div>
            <div :style="{ position: 'absolute', inset: '0', display: 'flex', alignItems: 'flex-end', gap: (4 * ptToPx).toFixed(1) + 'px' }">
              <div
                v-for="(g, gi) in chartColumns(it as PptItemChart)"
                :key="gi"
                :style="{ flex: '1 1 0', display: 'flex', alignItems: 'flex-end', justifyContent: 'center', gap: '0px', height: '100%' }"
              >
                <div
                  v-for="(b, bi) in g.bars"
                  :key="bi"
                  :style="{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', height: '100%', flex: g.single ? '1 1 0' : '0 0 ' + (100 / (g.bars.length + 1.5)).toFixed(3) + '%' }"
                >
                  <span
                    v-if="g.single"
                    :style="{ marginBottom: (1 * ptToPx).toFixed(1) + 'px', fontSize: Math.max(1, 9 * ptToPx).toFixed(2) + 'px', color: catTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', lineHeight: '1' }"
                  >{{ b.label }}</span>
                  <div :style="{ width: g.single ? '40%' : '100%', height: b.h.toFixed(2) + '%', background: b.color, borderRadius: (1 * ptToPx).toFixed(1) + 'px' }"></div>
                </div>
              </div>
            </div>
          </div>
          <div></div>
          <div :style="{ display: 'flex', gap: (4 * ptToPx).toFixed(1) + 'px', marginTop: (2 * ptToPx).toFixed(1) + 'px' }">
            <div
              v-for="(g, gi) in chartColumns(it as PptItemChart)"
              :key="gi"
              :style="{ flex: '1 1 0', textAlign: 'center', fontSize: Math.max(1, 9 * ptToPx).toFixed(2) + 'px', color: catTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }"
            >{{ g.cat }}</div>
          </div>
        </div>

        <!-- 横向条形：底部数值刻度 + 竖向网格线 + 左侧类别（条长按成品钉死的数值轴归一） -->
        <div
          v-else-if="chartKind((it as PptItemChart).ctype) === 'bar'"
          :style="{ width: '100%', height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', padding: (6 * ptToPx).toFixed(1) + 'px ' + (8 * ptToPx).toFixed(1) + 'px ' + (4 * ptToPx).toFixed(1) + 'px ' + (6 * ptToPx).toFixed(1) + 'px' }"
        >
          <div :style="{ flex: '1 1 0', position: 'relative', display: 'flex', flexDirection: 'column', minHeight: '0' }">
            <div
              v-for="(t, ti) in chartTicks(it as PptItemChart)"
              :key="'g' + ti"
              :style="{ position: 'absolute', top: '0', bottom: '0', left: 'calc(22% + ' + (3 * ptToPx).toFixed(1) + 'px + (78% - ' + (3 * ptToPx).toFixed(1) + 'px) * ' + t.frac.toFixed(4) + ')', borderLeft: '1px solid ' + gridColorOf(it as PptItemChart) }"
            ></div>
            <div
              v-for="(g, gi) in chartBarsH(it as PptItemChart)"
              :key="gi"
              :style="{ flex: '1 1 0', minHeight: '0', display: 'flex', alignItems: 'center', gap: (3 * ptToPx).toFixed(1) + 'px', position: 'relative' }"
            >
              <div :style="{ flex: '0 0 22%', textAlign: 'right', fontSize: Math.max(1, 9 * ptToPx).toFixed(2) + 'px', color: catTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }">{{ g.cat }}</div>
              <div :style="{ flex: '1 1 0', height: '100%', minWidth: '0', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '0px' }">
                <div
                  v-for="(b, bi) in g.bars"
                  :key="bi"
                  :style="{ display: 'flex', alignItems: 'center', height: (g.single ? 40 : 100 / (g.bars.length + 1.5)).toFixed(3) + '%' }"
                >
                  <div :style="{ width: b.w.toFixed(2) + '%', height: '100%', background: b.color, borderRadius: (1 * ptToPx).toFixed(1) + 'px' }"></div>
                  <span
                    v-if="g.single"
                    :style="{ marginLeft: (3 * ptToPx).toFixed(1) + 'px', fontSize: Math.max(1, 9 * ptToPx).toFixed(2) + 'px', color: catTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', lineHeight: '1' }"
                  >{{ b.label }}</span>
                </div>
              </div>
            </div>
          </div>
          <div :style="{ display: 'flex', alignItems: 'center', gap: (3 * ptToPx).toFixed(1) + 'px', marginTop: (2 * ptToPx).toFixed(1) + 'px' }">
            <div :style="{ flex: '0 0 22%' }"></div>
            <div :style="{ flex: '1 1 0', position: 'relative', height: Math.max(1, 9 * ptToPx).toFixed(2) + 'px' }">
              <div
                v-for="(t, ti) in chartTicks(it as PptItemChart)"
                :key="ti"
                :style="{ position: 'absolute', left: (t.frac * 100).toFixed(2) + '%', transform: 'translateX(-50%)', fontSize: Math.max(1, 8 * ptToPx).toFixed(2) + 'px', color: axisTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap' }"
              >{{ t.label }}</div>
            </div>
          </div>
        </div>

        <!-- 折线 / 面积：左侧数值刻度 + 水平网格线 + 底部类别（面积＝实心填充无标记，折线＝描边+顶点标记，与导出一致） -->
        <div
          v-else-if="chartKind((it as PptItemChart).ctype) === 'line' || chartKind((it as PptItemChart).ctype) === 'area'"
          :style="{ width: '100%', height: '100%', boxSizing: 'border-box', display: 'grid', gridTemplateColumns: 'auto 1fr', gridTemplateRows: '1fr auto', padding: (6 * ptToPx).toFixed(1) + 'px ' + (8 * ptToPx).toFixed(1) + 'px ' + (4 * ptToPx).toFixed(1) + 'px ' + (5 * ptToPx).toFixed(1) + 'px' }"
        >
          <div :style="{ position: 'relative', minWidth: (chartYLabelW(it as PptItemChart) * 4.8 + 6).toFixed(0) + 'px' }">
            <div
              v-for="(t, ti) in chartLine(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'area').grid"
              :key="ti"
              :style="{ position: 'absolute', top: t.topPct.toFixed(2) + '%', right: (4 * ptToPx).toFixed(1) + 'px', transform: 'translateY(-50%)', fontSize: Math.max(1, 8 * ptToPx).toFixed(2) + 'px', color: axisTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap', lineHeight: '1' }"
            >{{ t.label }}</div>
          </div>
          <div :style="{ position: 'relative' }">
            <svg :style="{ position: 'absolute', inset: '0', width: '100%', height: '100%' }" viewBox="0 0 100 60" preserveAspectRatio="none">
              <line
                v-for="(t, ti) in chartLine(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'area').grid"
                :key="'g' + ti"
                x1="0" x2="100" :y1="(t.topPct * 0.6).toFixed(3)" :y2="(t.topPct * 0.6).toFixed(3)"
                :stroke="gridColorOf(it as PptItemChart)" stroke-width="0.4" vector-effect="non-scaling-stroke"
              />
              <template v-for="(ln, li) in chartLine(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'area').lines" :key="li">
                <polygon v-if="ln.area" :points="ln.area" :fill="ln.color" stroke="none" />
                <polyline :points="ln.points" fill="none" :stroke="ln.color" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />
                <template v-if="chartKind((it as PptItemChart).ctype) === 'line'">
                  <circle v-for="(d, di) in ln.dots" :key="di" :cx="d.x" :cy="d.y" r="0.7" :fill="ln.color" vector-effect="non-scaling-stroke" />
                </template>
              </template>
            </svg>
          </div>
          <div></div>
          <div :style="{ position: 'relative', height: Math.max(1, 9 * ptToPx).toFixed(2) + 'px', marginTop: (2 * ptToPx).toFixed(1) + 'px' }">
            <div
              v-for="(c, ci) in chartLine(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'area').catPos"
              :key="ci"
              :style="{ position: 'absolute', left: c.leftPct.toFixed(2) + '%', transform: 'translateX(-50%)', fontSize: Math.max(1, 8 * ptToPx).toFixed(2) + 'px', color: catTextColor(it as PptItemChart), fontFamily: baseFont, whiteSpace: 'nowrap' }"
            >{{ c.text }}</div>
          </div>
        </div>

        <!-- 饼 / 圆环：保持圆形居中（xMidYMid meet），切片上标类别 + 百分比 -->
        <svg
          v-else-if="chartKind((it as PptItemChart).ctype) === 'pie' || chartKind((it as PptItemChart).ctype) === 'doughnut'"
          :style="{ width: '100%', height: '100%' }"
          viewBox="0 0 100 100"
          preserveAspectRatio="xMidYMid meet"
        >
          <path
            v-for="(sl, si) in chartPie(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'doughnut' ? 0.55 : 0)"
            :key="si"
            :d="sl.d"
            :fill="sl.color"
            stroke="#163C5E"
            stroke-width="0.5"
          />
          <text
            v-for="(sl, si) in chartPie(it as PptItemChart, chartKind((it as PptItemChart).ctype) === 'doughnut' ? 0.55 : 0)"
            v-show="sl.show"
            :key="'t' + si"
            :x="sl.lx"
            :y="sl.ly"
            :fill="dlblTextColor(it as PptItemChart)"
            font-size="3.4"
            text-anchor="middle"
            dominant-baseline="central"
            :style="{ fontFamily: baseFont }"
          >{{ sl.label }}</text>
        </svg>

        <!-- 雷达：同心刻度环 + 放射轴 + 每系列描边多边形（无填充+顶点标记，与导出 RADAR_MARKERS 一致）；网格/描边随主题成品色 -->
        <svg
          v-else-if="chartKind((it as PptItemChart).ctype) === 'radar'"
          :style="{ width: '100%', height: '100%' }"
          viewBox="0 0 100 100"
          preserveAspectRatio="xMidYMid meet"
        >
          <polygon v-for="(rg, ri) in chartRadar(it as PptItemChart).rings" :key="'r' + ri" :points="rg" fill="none" :stroke="gridColorOf(it as PptItemChart)" stroke-width="0.4" />
          <line v-for="(axl, ai) in chartRadar(it as PptItemChart).axes" :key="'a' + ai" x1="50" y1="50" :x2="axl.x" :y2="axl.y" :stroke="gridColorOf(it as PptItemChart)" stroke-width="0.4" />
          <template v-for="(pl, pi) in chartRadar(it as PptItemChart).polys" :key="'p' + pi">
            <polygon :points="pl.points" fill="none" :stroke="pl.color" stroke-width="1.4" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
            <circle v-for="(d, di) in pl.dots" :key="'d' + di" :cx="d.x" :cy="d.y" r="0.8" :fill="pl.color" vector-effect="non-scaling-stroke" />
          </template>
          <text
            v-for="(lb, lbi) in chartRadar(it as PptItemChart).labels"
            :key="'l' + lbi"
            :x="lb.x"
            :y="lb.y"
            :fill="catTextColor(it as PptItemChart)"
            font-size="3"
            text-anchor="middle"
            dominant-baseline="central"
            :style="{ fontFamily: baseFont }"
          >{{ lb.text }}</text>
        </svg>
       </div>
        <!-- 图例带：成品多系列/组合图才出（位置按成品反读——底/顶＝横向条、左/右＝竖向列、右上角＝顶部右对齐）·每项＝色块+名字，与导出一致；
             单系列成品无图例＝chartHasLegend 假不渲染，主体独占整格·零回归。 -->
        <div
          v-if="chartHasLegend(it as PptItemChart)"
          :style="{ flex: '0 0 auto', order: chartLegendBefore(it as PptItemChart) ? 1 : 2, display: 'flex', flexDirection: chartLegendRow(it as PptItemChart) ? 'column' : 'row', flexWrap: chartLegendRow(it as PptItemChart) ? 'nowrap' : 'wrap', justifyContent: 'center', alignItems: chartLegendRow(it as PptItemChart) ? 'flex-start' : 'center', maxWidth: chartLegendRow(it as PptItemChart) ? '30%' : 'none', overflow: 'hidden', columnGap: (8 * ptToPx).toFixed(1) + 'px', rowGap: (2 * ptToPx).toFixed(1) + 'px', padding: (2 * ptToPx).toFixed(1) + 'px ' + (4 * ptToPx).toFixed(1) + 'px' }"
        >
          <div
            v-for="(lg, lgi) in chartLegendItems(it as PptItemChart)"
            :key="lgi"
            :style="{ display: 'inline-flex', alignItems: 'center', columnGap: (3 * ptToPx).toFixed(1) + 'px' }"
          >
            <span :style="{ width: (7 * ptToPx).toFixed(1) + 'px', height: (7 * ptToPx).toFixed(1) + 'px', background: lg.color, borderRadius: '1px', flex: '0 0 auto' }"></span>
            <span :style="{ fontSize: Math.max(1, 8 * ptToPx).toFixed(2) + 'px', color: legendTextColor(), fontFamily: baseFont, whiteSpace: 'nowrap', lineHeight: '1' }">{{ lg.name }}</span>
          </div>
        </div>
      </div>

      <!-- 连接线（辐射细线/循环带箭头连线/组织架构母线/时间线轴）：整幅 SVG 叠层·按 EMU viewBox 精确定位；
           非缩放描边保证细线在缩略图也可见；DOM 顺序＝原 PPT z 序（连线在节点之下，被节点圆盖住两端＝边到边相连）。 -->
      <svg
        v-else-if="it.kind === 'line'"
        :style="{ position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'visible', pointerEvents: 'none' }"
        :viewBox="'0 0 ' + props.pageW + ' ' + props.pageH"
        preserveAspectRatio="none"
      >
        <line
          :x1="(it as PptItemLine).x1"
          :y1="(it as PptItemLine).y1"
          :x2="(it as PptItemLine).x2"
          :y2="(it as PptItemLine).y2"
          :stroke="lineColor(it as PptItemLine)"
          :stroke-width="strokePx((it as PptItemLine).line?.w)"
          stroke-linecap="round"
          vector-effect="non-scaling-stroke"
        />
        <polygon
          v-if="(it as PptItemLine).arrow"
          :points="arrowHead(it as PptItemLine)"
          :fill="lineColor(it as PptItemLine)"
        />
      </svg>

      <!-- 自由多边形（漏斗/金字塔梯形）：整幅 SVG 叠层·polygon 精确顶点 + 填充/描边（相邻段共边＝连成漏斗轮廓）。 -->
      <svg
        v-else-if="it.kind === 'poly'"
        :style="{ position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'visible', pointerEvents: 'none', filter: shapeShadow(it as PptItemPoly) }"
        :viewBox="'0 0 ' + props.pageW + ' ' + props.pageH"
        preserveAspectRatio="none"
      >
        <polygon
          :points="polyPoints(it as PptItemPoly)"
          :fill="polyFill(it as PptItemPoly)"
          :stroke="polyStroke(it as PptItemPoly)"
          :stroke-width="strokePx((it as PptItemPoly).line?.w)"
          vector-effect="non-scaling-stroke"
        />
      </svg>
    </template>
  </div>
</template>

<style scoped>
.ppt-slide {
  user-select: none;
}
.ppt-slide img {
  pointer-events: none;
}
/* 页内可编辑文字框：悬停出蓝虚线，看得出这里能点着改；正在编辑时变实线。
   线底下垫一圈半透明白，蓝底的幻灯片上也看得见。
   覆盖整页的 user-select:none，让可编辑框里能正常选中/摆光标（否则点进去也改不了）。 */
.ppt-slide .ppt-editbox {
  cursor: text;
  user-select: text;
  outline: 1px dashed transparent;
  outline-offset: 2px;
  border-radius: 2px;
  transition: outline-color 0.15s ease, box-shadow 0.15s ease;
}
.ppt-slide .ppt-editbox:hover {
  outline-color: var(--primary-fill);
  box-shadow: 0 0 0 3px #ffffff80;
}
.ppt-slide .ppt-editbox:focus {
  outline: 1.5px solid var(--primary-fill);
  box-shadow: 0 0 0 4px #ffffff99;
}
</style>
