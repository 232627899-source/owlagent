<script setup lang="ts">
import { ui } from '../i18n/ui';
import { hotkeyLabel } from '../utils/platform';
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import { loadPptSource, editPpt, loadPptRender, redrawPptBg, redrawPptBgInplace, writePptEdits } from '../api/chat';
import type {
  PptPage,
  PptLayoutOption,
  PptStyleOption,
  PptRenderResult,
  PptPageRole,
  PptLayoutPage,
  PptLayoutItem,
  PptParaLine,
  PptWriteEdit,
  PptEditResult,
} from '../api/chat';
import PptSlideView from './PptSlideView.vue';
import { normalizeTable } from '../utils/pptTableEdit';
import {
  normalizeChart,
  chartSetType,
  chartAddCat,
  chartDeleteCat,
  chartAddSeries,
  chartDeleteSeries,
  chartTypeGroups,
  chartNumStr,
  chartCatStr,
  chartSeriesName,
  type ChartSpec,
  type ChartSeries,
} from '../utils/pptChartEdit';
import { pptWaitKind, type PptWaitKind } from '../utils/pptWaitKind';
import { clampStageWidth } from '../utils/clampStageWidth';
import {
  moveContentPage,
  reorderContentPage,
  duplicateContentPage,
  deleteContentPage,
  insertContentPage,
  canDeleteContentPage,
  type DeckOpResult,
} from '../utils/pptDeckOps';
import { isEditableTarget, navIntentOf, nextSlideIndex, isUndoKey, isSaveKey, isRedoKey, movePageIntentOf, isDuplicateKey, unsavedNoteText } from '../utils/pptEditorNav';
import CloseGuardBar from './CloseGuardBar.vue'; // T172：关闭前的行内两步确认条（与剪辑器共用一处）
import { pushCommit, popUndo, popRedo } from '../utils/pptUndoRedo';
import { buildPageMenu, clampMenuPos, type PageMenuAction, type PptPageKind } from '../utils/pptPageMenu';
import { wheelFlipDir } from '../utils/pptPresent';
import { edgeScrollVelocity } from '../utils/edgeScroll';
import LineIcon from './studio/LineIcon.vue';
import {
  pptEditTargetOfSrc,
  nthNonEmptyBulletIndex,
  normalizePptEditText,
  normalizePptMultilineText,
  rebuildParasWithText,
} from '../utils/pptOnSlideEdit';
import { ICONS } from '../utils/icons';

/**
 * 编辑 PPT（三栏·所见即所得）：右键对话里生成好的 PPT 下载卡打开（右侧，与画布/内置浏览器同一块区域）。
 * 版式如同标准 PPT 编辑器：
 *  ① 最左侧＝真实「最终展示效果」的缩略图竖排——每张都是引擎按**与导出完全同一套**渲染真算出的版面，点选高亮。
 *  ② 中间＝上方放大预览选中的那一页（实时看到最终显示效果），下方只编辑**这一页**的内容（封面改标题/副标题、
 *     内容页改标题+逐条要点+小结+整页增删移复制；目录/结尾由系统自动排、只读说明）。
 *  ③ 最下方＝给选中的内容页换版式（分组画廊，每种带示意小图）。
 *  任何一处改动 → 600ms 防抖 → 交引擎重算版面清单 → 左侧缩略图 + 中间预览一起刷新（预览不配图、又快又不花钱：
 *  版式/坐标/配色/字号与导出分毫不差，只差 AI 背景大图，点「另存为」才配图导出）。
 * 缩略图↔可编辑源页的对应，用引擎在真实渲染时逐页记录的角色(roles：封面/目录/内容 section/结尾)精确回指——
 *  长内容被自动拆成多页时同一 section 会出现多张缩略图，都指回同一页源内容，绝不错位。
 * 诚实：① 逐页结构是从成品 PPT 反推的，可能与初稿细节略有出入（derived 时如实提示）；② 带表格/图表的页
 *   「结构锁定」，只改文字、不许换版式（换了会丢表/图）；③ 预览/重渲失败原样显示后端原因，绝不假装成功、
 *   绝不弄丢原来那份 PPT（原下载卡始终在对话里）。本编辑器为净室自研，只依赖本引擎权威给出的版式目录与版面清单。
 */
const props = defineProps<{
  doc: { url: string; name: string; mime?: string; ext?: string; savedPath?: string };
  closeAsk?: number; // T172：宿主 Esc 链请面板亮确认条的信号（每按一次 +1；判脏与弹条都归面板自己）
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'result', payload: { doc: { url: string; name: string; mime?: string; ext?: string; savedPath?: string }; note?: string; partial?: boolean; failed?: Array<{ code: string; error: string }> }): void;
  (e: 'doc-revert'): void;          // T172：切换被用户取消——请宿主把 pptEditDoc 退回画面上正编着的那份
  (e: 'unsaved', n: number): void;  // T172：未另存改动数（0＝干净）——宿主的 Esc 链据它决定拦不拦
}>();

type Mode = 'visual' | 'raw';
const mode = ref<Mode>('visual'); // 载入后按有无结构化数据定：有则可视化、没有回落改大纲

const loading = ref(true); // 正在反解取回大纲
const loadErr = ref('');
const derived = ref(false); // 大纲是从成品 PPT 反推出来的
const title = ref('');
const subtitle = ref('');
const markdown = ref(''); // 「直接改大纲」用
const pages = ref<PptPage[]>([]); // 「可视化逐页」用（可编辑副本）
const catalog = ref<PptLayoutOption[]>([]); // 可挑选的版式目录（引擎权威给）
const styles = ref<PptStyleOption[]>([]); // 可挑选的风格（命名主题）目录（引擎全部内置主题；空则下拉只留「自动」）
const style = ref(''); // 风格：留空＝自动（按内容定深浅）；或从下拉选一个内置主题名（引擎按名精确命中）
const withImages = ref(true); // 成品是否为每页智能配图（预览恒不配图）
const useLogo = ref(false); // 把品牌 LOGO 放上封面
// 「删除目录页」（用户 2026-07-12「目录页也可以删除」）：deck 级选项，右击目录缩略图删、右击封面可恢复。
// 它随预览/导出/重绘全程下发（不让目录悄悄回来），并纳入撤销/还原快照。缺省 false＝维持系统按 ≥2 节自动生成。
const skipToc = ref(false);
// 「封面排版三选」（用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」）：deck 级选项，右击封面缩略图切。
// 同样随预览/导出/重绘全程下发、纳入撤销/还原快照。缺省 'auto'＝维持引擎按背景重心自动判断（逐字节零回归）。
const coverAlign = ref<'auto' | 'left' | 'center' | 'right'>('auto');

const busy = ref(false); // 正在另存为（重出一份新成品回对话）
const genErr = ref('');
const ok = ref(false); // 刚成功的小提示（可继续改）

// 「重绘这一页背景」（用户 2026-07-09）：liveBaseUrl＝当前编辑底稿（成品）的同源地址——初始＝打开的那份；
// 每重绘一次背景就换成新底稿，后续预览/另存为都复用它那整套背景（含刚重绘那页），做到「重绘即所见、另存即所得」。
const liveBaseUrl = ref(props.doc.url);
const redrawBusy = ref(false); // 正在重绘这一页背景（真生成新图，慢一点）
const redrawErr = ref('');
const redrawOk = ref(false); // 刚重绘成功的小提示

// —— 实时预览（版面清单）——
const layout = ref<PptRenderResult | null>(null);
const previewing = ref(false);
const previewErr = ref('');
const sel = ref(0); // 选中的「渲染出的幻灯片」下标（驱动缩略图高亮 + 中间大预览）
const ready = ref(false); // 载入完成、之后编辑才触发防抖重渲

// —— 明显的「正在处理」提示（用户 2026-07-10：换版式 / 另存为要等几秒，用户会以为卡死，得让他一眼看到「在忙、不是死机」）——
// previewPending＝从「点了换版式 / 页面增删移」那一刻起就为真（连 600ms 防抖那段空档也算在内），一直到预览重渲完成——
//   好让提示**立刻**出现、不留「点了却半天没反应」的空窗（正是这段空窗最容易让人以为卡住）。busy＝正在另存为。
// bigWait＝这次重渲要不要弹「正中大遮罩」：只有**离散点按类动作**（换版式、加/删/移/复制页）才弹——它们是「点一下→等整份重排」，
//   最像卡死；而**连续打字改文字**绝不弹大遮罩（否则每敲一个字预览就被盖住、还把「已等待 N 秒」越数越吓人），打字仍只用顶部那颗小圆点轻提示、预览照常可见。
// waitKind＝当前在等什么（''＝没在等 / 'save'＝另存为 / 'preview'＝换版式等离散动作在重排）；waitSecs＝已等待秒数，**如实往上数**——
//   时长随页数多少而变、给不出精确倒计时数字，故老老实实显示「已等待 N 秒」+ 一条来回滑动的进度条表示在动，绝不假装一个准点倒计时。
const previewPending = ref(false);
const bigWait = ref(false);
const waitSecs = ref(0);
// —— 页内直接编辑（用户 2026-07-10：像 PowerPoint 那样点哪改哪）——
// slideEditing＝此刻有没有可编辑文字框正被聚焦（在预览里直接改标题 / 小结）。为真时**先按住重渲**：预览一重排就会把
// 正在编辑的框连光标一起冲掉，所以编辑期间不渲、等真正编辑完再渲（renderDeferredWhileEditing 记着「欠一次渲」）。
const slideEditing = ref(false);
let renderDeferredWhileEditing = false;
let slideEditBlurTimer: ReturnType<typeof setTimeout> | null = null;
// 决策抽到纯函数 utils/pptWaitKind（同一逻辑只留一处·后端门禁真跑真钉「打字不弹大遮罩·离散动作才弹」这条crux）
const waitKind = computed<PptWaitKind>(() =>
  pptWaitKind({
    busy: busy.value,
    bigWait: bigWait.value,
    previewPending: previewPending.value,
    previewing: previewing.value,
  }),
);
let waitTimer: ReturnType<typeof setInterval> | null = null;
let waitStart = 0;
watch(
  () => waitKind.value !== '',
  (on) => {
    if (on) {
      waitStart = Date.now();
      waitSecs.value = 0;
      if (waitTimer) clearInterval(waitTimer);
      waitTimer = setInterval(() => {
        waitSecs.value = Math.max(0, Math.floor((Date.now() - waitStart) / 1000));
      }, 500);
    } else if (waitTimer) {
      clearInterval(waitTimer);
      waitTimer = null;
    }
  },
);

// —— 撤销 / 重做 / 还原（用户：要「返回上一步」撤销上一步操作、「重做」找回撤多了的一步、「还原初始版本」回到刚打开的样子）——
const history = ref<string[]>([]); // 过往状态快照栈（past·每份是编辑态的 JSON，体量小：只存大纲文字不存版面图）
const future = ref<string[]>([]); // 被撤销掉、可「重做」回去的快照栈（一有新改动就清空·标准撤销/重做语义）
const dirty = ref(false); // 当前是否已偏离「初始版本」
const canUndo = computed(() => history.value.length > 0 && !busy.value);
const canRedo = computed(() => future.value.length > 0 && !busy.value);
const canRestore = computed(() => dirty.value && !busy.value);

// 中间大预览的自适应宽度
const rootEl = ref<HTMLElement | null>(null); // 面板根 <aside>（tabindex=-1）：一打开就把焦点落这里，让方向键翻页 / Ctrl+Z / Ctrl+S 立刻可用（不必先点一下面板）
const stageWrap = ref<HTMLElement | null>(null);
const railScroll = ref<HTMLElement | null>(null); // 左侧缩略图竖排容器（键盘翻页后把新选中页滚进视野 + 焦点跟手）
const stageW = ref(560);
const stageH = ref(0);
let ro: ResizeObserver | null = null;

// 模块级（非响应式）：防抖 + 取消 + 重渲后要重选哪个源页
let renderAbort: AbortController | null = null;
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSelectPageIdx: number | null = null;

// 撤销/还原（模块级）：初始/最近快照、回放守卫、历史去抖、首屏那份「直读成品」的完美版面（还原时原样回放、不再反读重渲）
let initialSnapshot = ''; // 「初始版本」快照（首屏载入完成时定格）
let lastCommitted = ''; // 最近一次「落定」的快照（去抖后记录，作历史基线）
let restoring = false; // 正在回放快照——期间不记历史、不触发反读重渲
let histTimer: ReturnType<typeof setTimeout> | null = null;
let pristineLayout: PptRenderResult | null = null; // 首屏直读成品的版面（含背景图）：「还原初始版本」时原样回放
// 外部/老 PPT 直接编辑模式的「待写回」累积：键＝`${page}:${sid}`（0 基页序 + 页内 shape_id），值＝该框的最终文字（含 \n 多段）。
// 同框多次改以最后一次为准（Map 覆盖）；「另存为」时把全部值一次性交引擎写回**原件**（幂等：每次都对原件套全量，反复存也稳）。
// 换一份 PPT 从头载入时清空（见 fetchSource）。
let directEdits = new Map<string, PptWriteEdit>();
const directEditCount = ref(0); // 直接编辑模式「已改动几处文字」（Map 非响应式，另用 ref 反映给界面看）
// T172 关闭守卫的判脏尺子：**自「上次成功另存 / 刚打开这一份」以来动过没有**。
//   为什么不直接用 dirty：dirty 是「偏离初始版本」，另存成功后面板留着继续改、dirty/directEditCount 一个都不清（设计如此），
//   拿它当「未另存」看会在刚存完点 ✕ 时还追着问一遍——假警报会把守卫训练成噪音，用户学会无脑点「放弃」，守卫就废了。
const unsavedSince = ref(false);
const unsavedAsk = ref<null | 'close' | 'switch'>(null); // 行内确认条：null＝没开；'close'＝要关面板；'switch'＝要切另一份 PPT
// 当前预览是不是「直读成品本身」（首屏 doRender(true) 后为真；一旦按大纲重渲 doRender(false) 就变假）。
// 为真＝直读原件·分毫不差编辑态：任意带 oid 的文字框都能点改、按框写回真 pptx；为假＝大纲重渲（重新设计）态。
// 这是「所有 PPT 统一都能点任意一处直接改」的总开关（不再看有没有源大纲/owl 记号）——用户 2026-07-11。
const previewIsPristine = ref(true);

const thumbWidth = ref(150);

// ——— 版面清单 / 角色派生 ———
const slides = computed<PptLayoutPage[]>(() => layout.value?.pages || []);
const roles = computed<PptPageRole[]>(() => layout.value?.roles || []);
const pageW = computed(() => layout.value?.w || 12192000);
const pageH = computed(() => layout.value?.h || 6858000);
const slideRatio = computed(() => pageW.value / pageH.value);
const previewWidth = computed(() => {
  const fitHeight = Math.floor(stageH.value * slideRatio.value);
  return fitHeight > 0 ? Math.min(stageW.value, fitHeight) : stageW.value;
});
const canVisual = computed(() => pages.value.length > 0 && catalog.value.length > 0);

// 一页源内容是否会真正渲出幻灯片（镜像引擎「空页过滤」：有要点/表格/图表才留），好让 roles.section 精确回指
function hasContent(p: PptPage): boolean {
  const b = (p.bullets || []).some((x) => (x.text || '').trim());
  const t = !!(p.table || (Array.isArray(p.tables) && p.tables.length));
  const c = !!(p.chart || (Array.isArray(p.charts) && p.charts.length));
  return b || t || c;
}
// 会渲出幻灯片的源页下标序列（section 就是在这个序列上取）
const survivingIdx = computed<number[]>(() => {
  const idx = pages.value.map((p, i) => (hasContent(p) ? i : -1)).filter((i) => i >= 0);
  return idx.length ? idx : pages.value.map((_, i) => i);
});

// 某张幻灯片的角色（引擎给了就用；没给时按位置兜底，不崩即可）
function roleAt(i: number, list: PptPageRole[], n: number): PptPageRole {
  const r = list[i];
  if (r) return r;
  if (i === 0) return { role: 'cover' };
  if (i === n - 1) return { role: 'closing' };
  return { role: 'content', section: Math.max(0, i - 1), first: true };
}
function roleOf(i: number): PptPageRole {
  return roleAt(i, roles.value, slides.value.length);
}
// 某张幻灯片对应「哪一页可编辑源内容」的下标（内容页才有；封面/目录/结尾返回 -1）
function pageIdxOfSlide(i: number, list: PptPageRole[], n: number): number {
  const r = roleAt(i, list, n);
  if (r.role !== 'content') return -1;
  const surv = survivingIdx.value;
  if (!surv.length) return -1;
  const s = Math.min(Math.max(0, Number(r.section) || 0), surv.length - 1);
  return surv[s];
}

const selRole = computed<PptPageRole>(() => roleOf(sel.value));
const selPageIdx = computed<number>(() => pageIdxOfSlide(sel.value, roles.value, slides.value.length));
const selPage = computed<PptPage | null>(() => {
  const i = selPageIdx.value;
  return i >= 0 && i < pages.value.length ? pages.value[i] : null;
});
// —— 整页重排「按钮该不该亮」（可视化模式补上「上移 / 下移 / 复制 / 删除」·纯下标算术在 utils/pptDeckOps，门禁真跑）——
// selPage 非空＝当前选中的是一张「可编辑内容页」（封面 / 目录 / 结尾 selPage 为 null、由系统自动排、不参与重排）。
const selSurvPos = computed<number>(() => survivingIdx.value.indexOf(selPageIdx.value)); // 选中页在「可见页序列」里排第几（-1＝非内容页）
const canMoveUp = computed<boolean>(() => selPage.value != null && selSurvPos.value > 0);
const canMoveDown = computed<boolean>(
  () => selPage.value != null && selSurvPos.value >= 0 && selSurvPos.value < survivingIdx.value.length - 1,
);
const canDeleteSlide = computed<boolean>(() => selPage.value != null && canDeleteContentPage(survivingIdx.value));
// —— 右键缩略图弹出的「页面菜单」（用户 2026-07-12：把「新增 / 上移 / 下移 / 复制 / 删除」那一排按钮撤掉、改为右击任意缩略图就地弹出）——
// 只存「开没开 + 弹在屏幕哪个坐标」；列哪几项、每项亮不亮、底部说明都交给纯函数 buildPageMenu 按选中页处境算（门禁真跑）。
const pageMenu = ref<{ open: boolean; x: number; y: number }>({ open: false, x: 0, y: 0 });
const PAGE_MENU_W = 210; // 菜单宽（估位用·与 CSS min-width 对齐，靠右点开时据它把菜单夹回屏内）
// 右击那张缩略图是什么角色页（引擎权威角色 role → 菜单据此列不同动作）：cover/toc/closing 各有专属项，其余一律当内容页。
const selKind = computed<PptPageKind>(() => {
  const r = selRole.value.role;
  return r === 'cover' || r === 'toc' || r === 'closing' ? r : 'content';
});
const pageMenuC = computed(() =>
  buildPageMenu({
    canRedesign: canRedesign.value,
    pageKind: selKind.value,
    canMoveUp: canMoveUp.value,
    canMoveDown: canMoveDown.value,
    canDelete: canDeleteSlide.value,
    tocRemoved: skipToc.value, // 目录页已删 → 封面/结尾菜单给「恢复目录页」的回头路
    coverAlign: coverAlign.value, // 封面当前排版 → 右击封面时在三选里给当前档打勾
  }),
);
// 菜单估高（据项数 + 有没有底部说明）：靠屏幕下缘点开时据它把菜单上移、不让下缘探出屏幕被裁。
const pageMenuEstH = computed<number>(() => pageMenuC.value.items.length * 40 + (pageMenuC.value.note ? 46 : 0) + 12);
// ——— 原生图表数据编辑（用户「制作能出图表·在线编辑就得能改」）———
// 图表是按数据画出来的 SVG——**点不了、也没法像文字/表格那样 contenteditable**，所以这里给一张「类别 × 系列」
// 数据网格来改（改标题/类型、逐格改数字、增删类别·系列）。selPage.charts（多张）/ selPage.chart（单张）在载入
// normalizePage 时已规整成「值全字符串、类别/系列名安全」的可编辑规格；spec＝当前规格（v-model 直接改标题/类别名/
// 系列名/单元格数字 → pages 的 deep watch 触发防抖重渲，预览与导出同一套渲染·分毫不差）；set＝把「换类型 / 增删类别·
// 系列」变换后的新规格整体赋回那张图。改图会走大纲重渲一份（和换版式同理·诚实落回重排态），故只对「带源大纲」的 PPT 提供。
interface ChartRef {
  spec: ChartSpec;
  set: (v: ChartSpec) => void;
  label: string;
}
const editableCharts = computed<ChartRef[]>(() => {
  const p = selPage.value;
  if (!p) return [];
  const refs: ChartRef[] = [];
  const arr = Array.isArray(p.charts) ? (p.charts as ChartSpec[]) : [];
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    if (!c || typeof c !== 'object') continue;
    const idx = i; // 按真实下标建句柄（绝不因过滤而错位）
    refs.push({
      spec: c,
      set: (v) => {
        (p.charts as ChartSpec[])[idx] = v;
      },
      label: '',
    });
  }
  if (p.chart && typeof p.chart === 'object') {
    refs.push({
      spec: p.chart as ChartSpec,
      set: (v) => {
        p.chart = v;
      },
      label: '',
    });
  }
  refs.forEach((r, i) => {
    r.label = refs.length > 1 ? ui('图表 {0}', [i + 1]) : ui('图表'); // 多张才编号，单张不啰嗦
  });
  return refs;
});
const hasEditableChart = computed<boolean>(() => editableCharts.value.length > 0);
// 换类型 / 增删类别·系列：都走 pptChartEdit 的纯变换（返回新规格）再整体赋回 → deep watch 触发防抖重渲；
// 删到底线（≥1 类 / ≥1 系列）由纯函数守住，绝不把一张图删成空图（重渲时凭空丢整张）。
function ceType(ch: ChartRef, t: string): void {
  ch.set(chartSetType(ch.spec, t));
}
function ceAddCat(ch: ChartRef): void {
  ch.set(chartAddCat(ch.spec));
}
function ceDelCat(ch: ChartRef, k: number): void {
  ch.set(chartDeleteCat(ch.spec, k));
}
function ceAddSeries(ch: ChartRef): void {
  ch.set(chartAddSeries(ch.spec));
}
function ceDelSeries(ch: ChartRef, si: number): void {
  ch.set(chartDeleteSeries(ch.spec, si));
}
// 离开单元格即把值/类别名/系列名「落定成干净形态」（空数字→0、类别去分隔符、系列名去 :：= 并限长），
// 让看到的网格始终是最终会渲的样子；纯函数复用同一套规整，绝不各写一份（回传前 pagesForSend 再兜一次·双保险）。
function ceCleanVal(vals: string[], k: number): void {
  vals[k] = chartNumStr(vals[k]);
}
function ceCleanCat(spec: ChartSpec, k: number): void {
  spec.cats[k] = chartCatStr(spec.cats[k], k);
}
function ceCleanName(ser: ChartSeries, si: number): void {
  ser[0] = chartSeriesName(ser[0], si);
}
const selSlide = computed<PptLayoutPage | null>(() => slides.value[sel.value] || null);
// 这张幻灯片是否允许「页内直接编辑」（像 PowerPoint 点哪改哪）——**整页总闸**：只挡「带原生表/图被结构锁住的内容页」
// （换/改会丢表图，整页禁编）。封面/目录/结尾无源页对象（selPage 为 null·非锁），一律放行——封面大标题/副标题就此可点改
// （用户 2026-07-10 真机：在线编辑默认落在封面，此前封面整页无可编辑框，点大标题「没有任何反应」，根因即此）。
// 真正「哪个框能点」仍由 PptSlideView 按 pptEditTargetOfSrc(src) 逐框判定（只有引擎盖了出身记号的框才可编辑），
// 故给目录/结尾放行也不会凭空冒出可编辑框（它们的框没盖记号＝实为只读）；这里只负责「锁住的内容页整页禁编」这一层。
const selCanInlineEdit = computed<boolean>(() => mode.value === 'visual' && !(selPage.value && selPage.value.locked));
// ——— 统一的「所有 PPT 都能点任意一处直接改·分毫不差」（用户 2026-07-11：所有 PPT 都是 OwlAgent 做的，
//     在线编辑体验要统一、跟《软翼》一样点哪改哪——不再分「自研 / 外部」两套「能改 / 只能看」）———
// previewIsPristine＝当前预览是「直读成品本身」（首屏、以及每次重绘背景后都如此）：任意带 oid 的框都能点改、
//   「另存为」按框写回真 pptx，与原件分毫不差。这是**所有 PPT 统一**的默认编辑态（见 onSlideEdit / saveEdit）。
// canRedesign＝这份 PPT 有没有「源大纲旁车」（derived=false＝有）——只有它才**额外**提供「换版式 / 换风格 /
//   重绘背景 / 改大纲」这类重新设计能力（重渲会重排整份）。外部 / 老 PPT（derived=true·无源大纲）不给这些重设计入口，
//   但**照样能**点任意一处直接改（统一的字节级编辑不依赖它）——绝不因为「能不能重设计」而少了「能不能编辑」。
const canRedesign = computed<boolean>(() => !derived.value);
// 中间大预览是否可编辑：直读成品态恒可编（每个带 oid 的框都能点改，不看 mode/锁）；一旦进了大纲重渲态，
// 才沿用老口径 selCanInlineEdit（锁住的带表/图内容页整页禁编）。
const centerEditable = computed<boolean>(() => (previewIsPristine.value ? true : selCanInlineEdit.value));
// 「另存为」走哪条路：只看「预览是不是直读**当前底稿本身**」（previewIsPristine）——是就按框写回真 pptx、与预览分毫不差
// （saveDirect）。底稿是不是**最初**那份原件已不重要：重绘背景现在也在成品上就地字节级换（liveBaseUrl 换成新成品但仍是
// 逐字保真的底稿），照样走 saveDirect 直接交付所见。只有进了大纲重渲态（previewIsPristine=false）才按大纲重排再另存。
const isByteFaithfulSave = computed<boolean>(() => previewIsPristine.value);
// 「另存为」按钮文案：字节级写回＝「另存为」；大纲重渲＝「重新排版并另存为」（如实告知这次会按大纲重排、非逐字保真）。
const saveBtnLabel = computed<string>(() => (busy.value ? ui('正在另存…') : isByteFaithfulSave.value ? ui('另存为') : ui('重新排版并另存为')));
// 底部一句操作提示：字节级态如实说「只把你改过的字写回、其余分毫不动」；重渲态如实说「会按大纲/风格重排」，并指路「还原初始版本」回到逐字保真。
const footHint = computed<string>(() =>
  isByteFaithfulSave.value
    ? ui('另存为会在对话中生成副本，保留原文件。')
    : ui('将按当前大纲和风格重新排版，另存为副本。要恢复原版式，请选择“还原初始版本”。'),
);
// 封面 / 目录 / 结尾**共用同一张封面背景**（引擎里这三页都画 cover_bg）：所以「重绘」选中它们中任一页，
// 三页会一起换新背景——按钮文案/提示要如实说清，别让人以为只动了当前这一页（诚实·体验第一）。
const selIsCoverFamily = computed<boolean>(() => {
  const r = selRole.value.role;
  return r === 'cover' || r === 'toc' || r === 'closing';
});
// 「背景重绘」按钮上的文案（用户 2026-07-09：从「重绘这一页背景 · 第 N 页」改名为「背景重绘」、更短更醒目）：
// 内容页＝只动这一页；封面系＝三页共用的封面背景（用副标一眼看清作用范围，详尽提示仍在 title 里）。
const redrawBtnLabel = computed<string>(() =>
  redrawBusy.value ? ui('正在重绘背景…') : ui('背景重绘'),
);
// 副标：一句话点明这次背景重绘作用在哪一页（内容页＝当前页；封面系＝封面/目录/结尾一起）。
const redrawBtnScope = computed<string>(() =>
  selIsCoverFamily.value ? ui('封面 / 目录 / 结尾') : roleLabel(sel.value),
);
const redrawBtnTitle = computed<string>(() =>
  selIsCoverFamily.value
    ? ui('重绘封面 / 目录 / 结尾共用的这张封面背景（这三页会一起换新，其余内容页不变）')
    : ui('为「{0}」重新设计一张背景（其余页背景不变）', [roleLabel(sel.value)]),
);
const redrawOkText = computed<string>(() =>
  selIsCoverFamily.value ? ui('已重绘封面背景（封面 / 目录 / 结尾一起更新）✓') : ui('已重绘这一页背景 ✓'),
);

// 缩略图角标（人话）
function roleLabel(i: number): string {
  const r = roleOf(i);
  if (r.role === 'cover') return ui('封面');
  if (r.role === 'toc') return ui('目录');
  if (r.role === 'closing') return ui('结尾');
  const no = (Number(r.section) || 0) + 1;
  return r.first === false ? ui('第 {0} 页 · 续', [no]) : ui('第 {0} 页', [no]);
}

// ——— 版式目录：按「分类」归拢，每类点开一个「上拉弹框」挑版式（用户 2026-07-09：
//     41 种版式挤成一条横排、还得拉横向滑块太丑——改成每个分类一个按钮、点开上拉弹框铺开该类全部，绝无横向滑动）———
// 「自动」单列成一个快捷钮（默认项，一点即回自动）；其余分类各成一个按钮，点开弹框铺开本类版式。
// ——— 风格（命名主题）下拉：把引擎给的全部内置主题按「浅色系 / 深色系」分组，供 <optgroup> 铺开（用户 2026-07-09：
//     「风格」从手填改成下拉、可选全部内置主题）。选中即把主题名原样当 style 回传，引擎按名精确命中那一套。———
const styleGroups = computed<{ name: string; opts: PptStyleOption[] }[]>(() => {
  const map = new Map<string, PptStyleOption[]>();
  const order: string[] = [];
  for (const o of styles.value) {
    if (!map.has(o.group)) {
      map.set(o.group, []);
      order.push(o.group);
    }
    map.get(o.group)!.push(o);
  }
  return order.map((name) => ({ name, opts: map.get(name) as PptStyleOption[] }));
});
const styleNames = computed<string[]>(() => styles.value.map((o) => o.name));
// 老 PPT / 真源旁车里 style 可能是「路演」「科技深色」等自由填写值——不在内置主题名里也**原样保留**成一个选项，
// 下拉里选中它、零回归（引擎照旧走 kw 关键词那条路），用户想换内置主题再从下面各组里挑。
const styleIsCustom = computed<boolean>(() => !!style.value.trim() && !styleNames.value.includes(style.value));

const autoOpt = computed<PptLayoutOption | null>(() => catalog.value.find((o) => o.id === '') || null);
const layoutGroups = computed<{ name: string; opts: PptLayoutOption[] }[]>(() => {
  const map = new Map<string, PptLayoutOption[]>();
  const order: string[] = [];
  for (const o of catalog.value) {
    if (o.id === '') continue; // 「自动」不进分类弹框、单列成快捷钮
    if (!map.has(o.group)) {
      map.set(o.group, []);
      order.push(o.group);
    }
    map.get(o.group)!.push(o);
  }
  return order.map((name) => ({ name, opts: map.get(name) as PptLayoutOption[] }));
});
const openGroup = ref<string | null>(null); // 当前展开的分类弹框（null＝都收起）；弹层现贴各分类按钮正上方（每类各渲一个）
function toggleGroup(name: string): void {
  openGroup.value = openGroup.value === name ? null : name;
}
function isPicked(p: PptPage, id: string): boolean {
  const cur = p.layout_hint;
  return (cur === undefined || cur === null ? '' : String(cur)) === id;
}
// 这一类里是否有「当前选中的版式」（有则该分类按钮高亮、并显出所选版式名）
function groupPickName(g: { opts: PptLayoutOption[] }): string {
  const p = selPage.value;
  if (!p) return '';
  const hit = g.opts.find((o) => isPicked(p, o.id));
  return hit ? hit.name : '';
}
// 换版式：**只改这一页的「版式」这一个字段，绝不碰标题/正文一个字**（用户明令：换版式时文字内容不能有任何修改）。
// 文字（title / bullets）始终原样留在源里——换到数据图版式只是「换个呈现」、源文字分毫不动，换回来一字不差；
// 重渲/导出都回传这份未改动的文字，故「换版式改了文字」的事从源头就不可能发生。
function pickLayout(p: PptPage, id: string): void {
  if (p.locked) return;
  bigWait.value = true; // 换版式＝离散点按、要等整份重排：弹正中大遮罩（用户 2026-07-10 明确要「一眼看到在等」的正是这一步）
  // 记下「整份重排后要回选哪一源页」＝正被换版式的这一页：换版式常改变拆页/页数，若不记，重渲后 doRender 会保留会漂移的
  // 视觉幻灯片序号、看起来就跳到了邻页（用户 2026-07-10 亲遇）。重渲落地时 doRender 再按 pageIdxOfSlide 找回映射到这一
  // 源页的首张幻灯片、精确回选（记→消费→落地一条链）。换版式、整页重排（上移/下移/复制/删除）都走这条「记→消费→落地」链。
  pendingSelectPageIdx = selPageIdx.value;
  p.layout_hint = id; // '' ＝回到自动，交引擎按内容判；deep watch 触发重渲（只重排版面、不动一个字）
  openGroup.value = null; // 选完即收起弹框
}
// —— 整页重排动作（离散点按·与「换版式」同属一类：弹大遮罩→整份重排→精确回选被操作的那页）——
// 纯下标算术在 utils/pptDeckOps（门禁真跑真钉）；这里只负责接线：记→消费→落地同一条链——
// bigWait 弹遮罩 + pendingSelectPageIdx 记住回选哪一源页 + 替换 pages 触发 deep watch 防抖重渲 + scheduleHistory 记进撤销。
// 只在「可视化 + 自研 PPT（canRedesign·非反解的已有 PPT）+ 选中的是内容页」时露出按钮；锁住的表/图页也能整页移/复制/删（不动其内部结构）。
function applyDeckOp(r: DeckOpResult): void {
  if (!r.changed) return; // 到顶/到底/独苗禁删：什么都不做（按钮本已置灰，这里再兜一层·§5g 认不得就不动）
  bigWait.value = true; // 离散动作、要等整份重排：弹正中大遮罩（与换版式同款「一眼看到在等」）
  pendingSelectPageIdx = r.selectPageIdx; // 重渲落地后按 pageIdxOfSlide 找回映射这一源页的首张幻灯片、精确回选（视觉不跳页）
  pages.value = r.pages; // 替换整份源页：deep watch 触发 scheduleHistory（可撤销）+ scheduleRender（防抖重渲）
}
function moveSlide(dir: 'up' | 'down'): void {
  const t = selPageIdx.value;
  if (t < 0) return; // 非内容页（封面/目录/结尾）不参与
  applyDeckOp(moveContentPage(pages.value, survivingIdx.value, t, dir));
}
function duplicateSlide(): void {
  const t = selPageIdx.value;
  if (t < 0) return;
  applyDeckOp(duplicateContentPage(pages.value, t));
}
function deleteSlide(): void {
  const t = selPageIdx.value;
  if (t < 0) return;
  applyDeckOp(deleteContentPage(pages.value, survivingIdx.value, t));
}
// 新增一页：不像上移/下移/删除那样要求「选中的是内容页」——封面/目录/结尾选着时也能加（此时落在末张内容页后）。
// insertContentPage 恒 changed=true（总归多出一页），新页自带占位标题＋一条要点、必渲出一张幻灯片，回选到它随手改。
function addSlide(): void {
  applyDeckOp(insertContentPage(pages.value, survivingIdx.value, selPageIdx.value));
}
// 右击某张缩略图弹出「页面菜单」：先选中右击的这一页（各项按它算可用性），再把菜单夹进屏幕内、在鼠标处弹出。
// 只在「可视化 + 自研 PPT」时弹（反解的已有 PPT 无整页增删能力）——其余情况连浏览器右键菜单一起吞掉（全屏模态里不需要）。
function openPageMenu(i: number, ev: MouseEvent): void {
  ev.preventDefault();
  if (mode.value !== 'visual' || !canRedesign.value) return; // 无整页操作能力：不弹菜单
  selectSlide(i); // 先选中右击这页 → selPage / canMove* / canDelete 随即反映它，菜单各项据此亮 / 灰
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const pos = clampMenuPos(ev.clientX, ev.clientY, PAGE_MENU_W, pageMenuEstH.value, vw, vh);
  pageMenu.value = { open: true, x: pos.x, y: pos.y };
}
function closePageMenu(): void {
  if (pageMenu.value.open) pageMenu.value = { open: false, x: 0, y: 0 };
}
// 「删除/恢复目录页」这类 deck 级选项改动（后续「封面排版」也走这里）：与「换版式/加删移复制」同属离散点按——点一下→整份重排。
// 它们不改 pages（改的是 skipToc / coverAlign 这类 deck 选项、不进 pages 的 deep watch），故这里显式弹大遮罩 + 触发重渲
// （scheduleRender 防抖重渲会读到新选项）+ 记进撤销（scheduleHistory 把这步纳入撤销/还原·快照已含 skipToc / coverAlign）。非破坏·可 Ctrl+Z 找回。
function applyDeckOption(): void {
  bigWait.value = true; // 离散动作、要等整份重排：弹正中大遮罩（与换版式/加删移复制同款「一眼看到在等」）
  scheduleRender();
  scheduleHistory();
}
// 点了菜单某项：先收起菜单，正忙则不动，否则走与原按钮同一条既有路径（都非破坏·可撤销）。
function runPageMenu(action: PageMenuAction): void {
  closePageMenu();
  if (busy.value) return;
  if (action === 'add') addSlide();
  else if (action === 'up') moveSlide('up');
  else if (action === 'down') moveSlide('down');
  else if (action === 'duplicate') duplicateSlide();
  else if (action === 'delete') deleteSlide();
  else if (action === 'delete-toc') { skipToc.value = true; applyDeckOption(); } // 删目录页：这份不再排目录、整份重排
  else if (action === 'restore-toc') { skipToc.value = false; applyDeckOption(); } // 恢复目录页：让系统按 ≥2 节重新排上
  // 封面排版三选：改了才重排（点已选中的那档＝无变化·不白重渲）
  else if (action === 'cover-left') { if (coverAlign.value !== 'left') { coverAlign.value = 'left'; applyDeckOption(); } }
  else if (action === 'cover-center') { if (coverAlign.value !== 'center') { coverAlign.value = 'center'; applyDeckOption(); } }
  else if (action === 'cover-right') { if (coverAlign.value !== 'right') { coverAlign.value = 'right'; applyDeckOption(); } }
}
// —— 缩略图拖拽重排（用户续「继续优化」：上移/下移一格一格挪太慢，拖着缩略图直接拉到想要的位置一步到位）——
// 只对「可视化 + 自研 PPT + 内容页」开放：封面/目录/结尾由系统自动排、不参与（既拖不起、也不作落点）。走与上移/下移同一条
// 「记 pendingSelectPageIdx → 整份重排 → 精确回选被拖那页」链（applyDeckOp + reorderContentPage 纯下标算术·门禁真跑）。
const dragFrom = ref(-1); // 正被拖的那张渲染幻灯片下标（-1＝没在拖）
const dragOver = ref(-1); // 当前悬停、可作落点的那张渲染幻灯片下标（-1＝无合法落点·据此高亮落点缩略图）
// 这张渲染幻灯片能不能拖 / 能不能当落点：可视化 + 自研 PPT + 它是一张可编辑内容页（pageIdxOfSlide≥0；封面/目录/结尾返回 -1）。
function canDragThumb(i: number): boolean {
  return mode.value === 'visual' && canRedesign.value && pageIdxOfSlide(i, roles.value, slides.value.length) >= 0;
}
function onThumbDragStart(i: number, ev: DragEvent): void {
  if (!canDragThumb(i)) { ev.preventDefault(); return; } // 非内容页：压根拖不起（封面/目录/结尾不参与重排）
  closePageMenu(); // 万一右键菜单还开着，一拖即收
  dragFrom.value = i;
  dragPtX = ev.clientX;
  dragPtY = ev.clientY;
  startRailAutoScroll(); // 开边缘自动滚动循环（只有能拖的内容页才走到这·非内容页上面已 preventDefault 早退）
  if (ev.dataTransfer) {
    ev.dataTransfer.effectAllowed = 'move';
    try { ev.dataTransfer.setData('text/plain', String(i)); } catch { /* 个别浏览器 setData 会抛·不影响·dragFrom 已记住 */ }
  }
}
function onThumbDragOver(i: number, ev: DragEvent): void {
  if (dragFrom.value < 0) return; // 没在拖缩略图（比如从桌面拖文件进来）：不接管
  if (!canDragThumb(i) || i === dragFrom.value) { dragOver.value = -1; return; } // 落点非内容页 / 就是自己：无合法落点、不高亮
  ev.preventDefault(); // HTML5 拖放：不 preventDefault 就不会触发 drop（允许在此释放）
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
  dragOver.value = i;
}
function onThumbDrop(i: number, ev: DragEvent): void {
  ev.preventDefault();
  const from = dragFrom.value;
  resetThumbDrag();
  if (from < 0 || i === from || busy.value) return; // 拖到自己头上 / 没在拖 / 正另存为：不动（busy 与 runPageMenu 同一道闸）
  const n = slides.value.length;
  const fromPi = pageIdxOfSlide(from, roles.value, n);
  const toPi = pageIdxOfSlide(i, roles.value, n);
  if (fromPi < 0 || toPi < 0) return; // 被拖 / 落点里有非内容页：不动（只有内容页参与重排）
  applyDeckOp(reorderContentPage(pages.value, survivingIdx.value, fromPi, toPi)); // 一步挪到位·可 Ctrl+Z 撤销
}
function resetThumbDrag(): void {
  dragFrom.value = -1;
  dragOver.value = -1;
  stopRailAutoScroll(); // 拖拽结束（松手 / 取消）：停掉边缘自动滚动，撤掉 document 级指针追踪
}
// —— 拖到列表上/下边缘，缩略图竖排自动滚动（用户续「继续优化」）——
// 页数一多、竖排要滚才能看全时，光靠「拖到眼前这几张之间」挪不到看不见的远处。这里在拖拽期间开一条 rAF 循环：
// 每帧读「当前指针位置」，只要它探进容器顶部/底部那条边缘带就把 scrollTop 往那个方向推一把（越贴边越快·edgeScrollVelocity 纯函数定速），
// 于是拖着缩略图顶住下边，列表就稳稳自己往下卷，把第 30 页卷进视野再松手落下。指针位置用 document 级 dragover 实时记（HTML5 拖放里
// 指针停住不动就不再触发子元素的 dragover，唯有自持的 rAF 循环＋全局指针追踪能保证「停在边上也持续滚」、且拖离这一栏立刻停）。
let dragPtX = 0; // 拖拽中指针的视口横坐标（判它还在不在缩略图这一竖栏里，拖到中间大预览就别滚）
let dragPtY = 0; // 拖拽中指针的视口纵坐标（喂给 edgeScrollVelocity 定这一帧滚多少）
let autoScrollRaf = 0; // 边缘自动滚动的 requestAnimationFrame 句柄（0＝没在跑）
function onDocDragMove(ev: DragEvent): void {
  dragPtX = ev.clientX;
  dragPtY = ev.clientY;
}
function startRailAutoScroll(): void {
  if (autoScrollRaf) return; // 已在跑：别叠第二条循环
  document.addEventListener('dragover', onDocDragMove);
  const tick = (): void => {
    if (dragFrom.value < 0) { autoScrollRaf = 0; return; } // 拖拽已收尾：自然停（不再续帧）
    const el = railScroll.value;
    if (el) {
      const r = el.getBoundingClientRect();
      const overRail = dragPtX >= r.left && dragPtX <= r.right; // 指针横向也得落在这一栏内，才认它是「在缩略图列表上拖」
      const v = overRail ? edgeScrollVelocity(dragPtY, r.top, r.bottom) : 0;
      if (v) el.scrollTop += v; // 这一帧推一把（浏览器已自动夹在 [0, 最大可滚] 内，到顶/到底自然停）
    }
    autoScrollRaf = requestAnimationFrame(tick);
  };
  autoScrollRaf = requestAnimationFrame(tick);
}
function stopRailAutoScroll(): void {
  if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = 0; }
  document.removeEventListener('dragover', onDocDragMove); // 未挂时是空操作·无害
}
// 选中源页**真正渲出**的版式 id（引擎权威回执 roles[].layout）：找到映射到该源页的**首张**幻灯片、取它的 layout。
// 强制的结构版式（维恩/象限…）容量都小、不会拆页，首张即那唯一一张；单一真源在引擎、前端只忠实反映。
const selActualLayout = computed<string>(() => {
  const pi = selPageIdx.value;
  if (pi < 0) return '';
  const list = roles.value;
  const n = slides.value.length;
  for (let i = 0; i < n; i++) {
    if (pageIdxOfSlide(i, list, n) === pi) return (list[i]?.layout || '').trim();
  }
  return '';
});
// 「你挑的版式这页放不下、已自动换成 X 呈现」——只在**用户主动选了版式**且引擎实际渲成的版式与所选**不一致**时提示，
// 让"换版式"这件事所见即所得、诚实（引擎的 _fits 会把装不下的强制版式回落成中性版式，绝不渲染崩坏版面）。
// 表格/图表页本就锁版式、无 layout_hint，不进此提示；拿不到实际版式（首屏直读成品/对不齐）时也不打扰。
const layoutOverrideNote = computed<string>(() => {
  const p = selPage.value;
  if (!p || p.locked) return '';
  const hint = (p.layout_hint || '').trim();
  if (!hint) return ''; // 没主动挑版式（走自动）→ 无所谓"回落"
  const actual = selActualLayout.value;
  if (!actual || actual === hint || actual === 'table' || actual === 'chart') return '';
  const nameOf = (id: string): string => catalog.value.find((o) => o.id === id)?.name || id;
  return ui('你选的「{0}」这页放不下，已自动按「{1}」呈现（换回「自动」或增减条目即可用它）。', [nameOf(hint), nameOf(actual)]);
});

// 回传后端前把图表规格「落定成干净、可安全往返的形态」（值非空数字串、类别无分隔符、系列名合法），绝不让编辑中途的
// 空格 / 半个数字漏到后端被 _chart_numbers 抽数时跳过而整行错位——预览、另存为、重绘都走这一处，口径一致（无图表页原样返回、省克隆）。
function pagesForSend(): PptPage[] {
  return pages.value.map((p) => {
    const hasCharts = Array.isArray(p.charts) && p.charts.length > 0;
    const hasChart = !!p.chart && typeof p.chart === 'object';
    if (!hasCharts && !hasChart) return p;
    const q: PptPage = { ...p };
    if (hasCharts) q.charts = (p.charts as ChartSpec[]).map((c) => normalizeChart(c));
    if (hasChart) q.chart = normalizeChart(p.chart);
    return q;
  });
}

// ——— 实时预览：防抖重渲 ———
// pristine＝首屏：直读**成品 PPT 本身**（所见即成品·含背景图·绝不漂移，用户明令「编辑时要和原来的一模一样」）；
// 非 pristine＝编辑后：按大纲重渲，但**复用**成品那份的整套背景（背景纹丝不动、不再花钱生图）。两者都带 baseUrl 指向成品。
function currentRenderInput(pristine: boolean) {
  const base = {
    title: title.value.trim() || props.doc.name || 'PPT',
    subtitle: subtitle.value.trim() || undefined,
    style: style.value.trim() || undefined,
    withImages: false, // 预览永远不配图：又快又不花钱，版式/坐标/配色/字号与导出一致
    useLogo: useLogo.value,
    baseUrl: liveBaseUrl.value, // 当前编辑底稿的同源地址：首屏直读它、编辑后复用它的整套背景（重绘背景后换成新底稿）
    pristine, // 首屏 true＝直读成品；编辑后 false＝复用背景重渲
    skipToc: skipToc.value, // 「删除目录页」：这份不排目录页（预览与导出同口径·纳入撤销）
    coverAlign: coverAlign.value, // 「封面排版三选」：预览与导出同口径（缺省 auto＝引擎自动判断·纳入撤销）
  };
  if (mode.value === 'raw') return { ...base, markdown: markdown.value };
  return { ...base, markdown: '', pages: pagesForSend() };
}
function hasVisualContent(): boolean {
  return pages.value.some((p) => (p.title || '').trim() || (p.bullets || []).some((b) => (b.text || '').trim()));
}
// 数字卡/对比条实时回填：把引擎权威判定（渲染回执 bulletFmts）刷到每条要点的只读标记 b.stat/b.bar 上——
// 让灰标签（数字卡/对比条）与「能否配图标」随手打字**实时准**，不再沿用载入那一刻的旧判定（改了文字标签却不动、
// 或把数字卡改成普通句后仍配不了图标）。单一真源在引擎一处，前端只忠实反映、绝不另写启发式而与渲染漂移。
// 逐页逐条**条数对得上**才动，对不上宁可不动、绝不错位串条；只改变化了的那几条；回填期间置 restoring，既不记撤销
// 历史、也不再触发一次多余重渲（引擎判定幂等，回执与刷完后一致、自稳）。
function syncBulletFmts(fmts: string[][]): void {
  if (mode.value === 'raw' || !Array.isArray(fmts) || fmts.length !== pages.value.length) return;
  let changed = false;
  restoring = true;
  try {
    pages.value.forEach((pg, pi) => {
      const row = fmts[pi];
      const bs = pg.bullets;
      if (!Array.isArray(row) || !Array.isArray(bs) || row.length !== bs.length) return;
      bs.forEach((b, bi) => {
        const wantStat = row[bi] === 'stat';
        const wantBar = row[bi] === 'bar';
        if (!!b.stat !== wantStat) { b.stat = wantStat; changed = true; }
        if (!!b.bar !== wantBar) { b.bar = wantBar; changed = true; }
      });
    });
  } finally {
    if (changed) void nextTick(() => { restoring = false; });
    else restoring = false;
  }
}
async function doRender(pristine = false): Promise<void> {
  // 内容空就不打扰（也避免后端 400）——但**首屏直读成品**读的是文件本身、不看大纲，故 pristine 时不受此限。
  if (!pristine && (mode.value === 'raw' ? !markdown.value.trim() : !hasVisualContent())) {
    previewPending.value = false; // 没内容可渲：把「正在忙」提示收掉，别让它空转挂着
    bigWait.value = false;
    return;
  }
  if (renderAbort) renderAbort.abort();
  const ac = new AbortController();
  renderAbort = ac;
  previewing.value = true;
  previewErr.value = '';
  try {
    const out = await loadPptRender(currentRenderInput(pristine), ac.signal);
    if (ac.signal.aborted) return;
    layout.value = out;
    // 记住这一份预览是不是「直读成品本身」：是＝任意带 oid 的框都能点改、另存为按框写回真 pptx（分毫不差）；
    // 否＝大纲重渲态（换版式/换风格/改大纲触发），此时旧的按 oid 待写回已对不上新文件，一并清掉、改走大纲字段回写。
    previewIsPristine.value = pristine;
    if (!pristine && directEdits.size) {
      directEdits = new Map();
      directEditCount.value = 0;
    }
    syncBulletFmts(out.bulletFmts); // 数字卡/对比条只读标记随引擎权威判定实时刷新（不记历史、不再触发多余重渲）
    // 重选：优先回到刚编辑/操作的那个源页对应的**首张**幻灯片
    const want = pendingSelectPageIdx;
    pendingSelectPageIdx = null;
    if (want != null) {
      const found = out.pages.findIndex((_, i) => pageIdxOfSlide(i, out.roles, out.pages.length) === want);
      sel.value = found >= 0 ? found : Math.min(sel.value, Math.max(0, out.pages.length - 1));
    } else {
      sel.value = Math.min(sel.value, Math.max(0, out.pages.length - 1));
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return; // 被新一次重渲取消，忽略
    previewErr.value = (e as Error).message || ui('预览生成失败，可继续编辑后重试。');
  } finally {
    if (renderAbort === ac) {
      renderAbort = null;
      previewing.value = false;
      previewPending.value = false; // 这一轮预览真正结束：把「正在忙」提示收掉
      bigWait.value = false; // 离散动作那次大遮罩到此为止（下一次打字重渲不再弹大遮罩）
    }
  }
}
function scheduleRender(): void {
  if (!ready.value || restoring) return;
  // 页内正在编辑标题 / 小结：先别重渲，否则预览一重排就把正在编辑的框连光标一起冲掉。记下「欠一次渲」，编辑一结束就补上。
  if (slideEditing.value) {
    renderDeferredWhileEditing = true;
    return;
  }
  previewPending.value = true; // 一有编辑动作就**立刻**亮起「正在忙」，把 600ms 防抖那段空窗也盖住（那正是最像卡死的一段）
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    renderTimer = null;
    void doRender();
  }, 600);
}
function renderNow(): void {
  if (!ready.value) return;
  previewPending.value = true; // 同上：立刻亮起「正在忙」
  bigWait.value = true; // renderNow 只由离散动作触发（切换编辑模式 / 撤销）——弹大遮罩
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  void doRender();
}

// ——— 页内直接编辑（在中间大预览上点标题 / 小结 / 某条要点直接改，像 PowerPoint）———
// 提交（失焦 / 回车）：把出身记号（src）映射成页对象目标，写回**与右侧表单同一个字段**（同一逻辑只留一处），
// 写回后 watch(pages,deep) 自动触发防抖重渲；解析 / 换算下标 / 规整都走纯函数 utils/pptOnSlideEdit（后端门禁真跑真钉）。
function onSlideEdit(src: string, text: string): void {
  // 统一入口（用户 2026-07-11「所有 PPT 都能点任意一处直接改」）：
  //   · 直读成品态（首屏及重绘背景后·所有 PPT 默认）→ 按框（oid）就地写回真 pptx，分毫不差（onSlideEditDirect）；
  //   · 大纲重渲态（用户主动换了版式 / 风格 / 改大纲后）→ 走大纲字段回写、随重渲刷新（writeEditIntoOutline）。
  if (previewIsPristine.value) {
    onSlideEditDirect(src, text);
    return;
  }
  writeEditIntoOutline(src, text);
}

// 把一次页内编辑写回**大纲**对应字段（封面 title/subtitle、内容页 标题/小结/第 k 条要点）。两处复用：
//   ① 大纲重渲态下直接回写（改动随重渲刷新）；
//   ② 直读成品态下把 owl 框（能映射回大纲的：标题/副标题/小结/要点）的改动**静默**同步进大纲——好让之后
//      「换版式 / 换风格 / 重绘背景」重渲时带着这次改动一起重排（见 reconcileOwlEditIntoOutline·restoring 守卫）。
// 认不出的记号（如数字卡/页脚等只有 shape:{id} 的框）返回即无操作——它们只按 oid 字节级写回、不进大纲（§5g 认不得就不动）。
function writeEditIntoOutline(src: string, text: string): void {
  // 先解析目标 + 规整文本（不依赖 selPage），再按 kind 分流——封面大标题/副标题写的是**整份 PPT** 的
  // title/subtitle（deck），它没有源页对象（selPage 为 null），故必须**赶在 selPage 判空之前**处理，
  // 否则封面永远被下面的 `if (!p) return` 挡掉、点了白点（用户 2026-07-10 真机「点封面没反应」根因之一）。
  const target = pptEditTargetOfSrc(src);
  if (!target) return; // 认不出的记号绝不误改
  const val = normalizePptEditText(text);
  if (target.kind === 'deck') {
    // 封面大标题 / 副标题：写回整份 PPT 的 title / subtitle（与右侧表单顶部同名 input 同一字段·同一逻辑只留一处）
    if (target.field === 'title') {
      if (title.value === val) return; // 没真变化就不写（免无谓重渲、免把撤销历史撑长）
      title.value = val;
    } else {
      if (subtitle.value === val) return;
      subtitle.value = val;
    }
    return;
  }
  // 以下 field / bullet 都写「某一内容页」的字段——需要源页对象；封面系无源页（selPage 为 null）到不了这里。
  const p = selPage.value;
  if (!p || p.locked) return;
  if (target.kind === 'field') {
    // 标题 / 小结：写回页对象的单值字段（与右侧表单同一个 input 同一字段）
    const field = target.field;
    if ((p[field] || '') === val) return; // 没真变化就不写（免无谓重渲、免把撤销历史撑长）
    p[field] = val;
    return;
  }
  // 正文要点：把「第 seq 条**非空**要点」换成 bullets 真实下标，与右侧表单第 idx 条 <input> 同一条；
  //  对不上（拆页错位 / 空条漂移 / 越界）宁可不写，绝不误落到别条（§绝不静默改错——最危险）。
  const bs = Array.isArray(p.bullets) ? p.bullets : [];
  const idx = nthNonEmptyBulletIndex(bs, target.seq);
  if (idx < 0 || idx >= bs.length) return;
  const b = bs[idx];
  if (!b || (b.text || '') === val) return; // 没真变化就不写
  b.text = val;
}

// ——— 外部/老 PPT「直接编辑」：点框改字 → 只换被点这一个框的文字（客户端就地重排预览·所见即所得），并按 (页, shape_id) 记一条待写回 ———
// 预览就是**直读原件**、绝不走大纲重渲：改字只动被点框的 paras（逐段保原样式，与将写回的成品同口径），其余版式/背景/图片/别的框
// 分毫不动，故编辑期间预览与原件仍分毫不差。累积的待写回在「另存为」（saveDirect）时一次性交引擎按框写进真 pptx。
/** 读一个版面元素当前的纯文本（逐段拼 run、段间以 \n 连）——用于判「有没有真改动」。 */
function itemText(it: PptLayoutItem): string {
  const paras = (it as { paras?: PptParaLine[] }).paras;
  if (!Array.isArray(paras)) return '';
  return paras.map((p) => (Array.isArray(p.runs) ? p.runs.map((r) => r.t || '').join('') : '')).join('\n');
}
function onSlideEditDirect(src: string, text: string): void {
  const page = sel.value; // 直读原件时 slides[i] ⟷ pptx 第 i 页（0 基），故当前选中页序即写回页序
  const slide = layout.value?.pages?.[page];
  if (!slide || !Array.isArray(slide.shapes)) return;
  // 定位被点的**那一个**框（页内 src 唯一：owl 记号每页至多一个 / shape:{id} 页内唯一）：只换它的文字，绝不误改同页别的框。
  const it = slide.shapes.find((s) => (s as { src?: string }).src === src) as
    | (PptLayoutItem & { oid?: number; paras?: PptParaLine[] })
    | undefined;
  if (!it) return;
  const oid = it.oid;
  if (typeof oid !== 'number') return; // 没有数字身份（oid）的框绝不写回（§5g 认不得就不动）——正常每个文字框都带 oid
  const val = normalizePptMultilineText(text);
  if (itemText(it) === val) return; // 没真变化就不动（免无谓重排、免把待写回列表越记越长）
  it.paras = rebuildParasWithText(it.paras, val); // 就地重排：所见即将写回的样子
  // 统一按 (页序, shape_id=oid) 记一条待写回——**任意**框都走这条路（含 owl 框：标题/要点/小结与数字卡/目录条/页脚一个口径），
  // 「另存为」时一次性交引擎按框写进真 pptx（保留原样式、其余分毫不动）。同框多次改以最后一次为准（Map 覆盖）。
  directEdits.set(`${page}:${oid}`, { page, sid: oid, text: val });
  directEditCount.value = directEdits.size; // 给界面看「已改动几处」
  dirty.value = true; // 已偏离初始版本 →「还原初始版本」可一键回到原件
  unsavedSince.value = true; // T172：用户真动了字——关闭/切换前要先问一句
  // 这个框若是 owl 框（能映射回大纲：标题/副标题/小结/要点），把这次改动**静默**同步进大纲——
  // 好让之后「换版式 / 换风格 / 重绘背景」重渲时带着它一起重排（非 owl 框自然无操作，见 writeEditIntoOutline）。
  reconcileOwlEditIntoOutline(src, text);
}

// ——— 表格「点格直接改」：点某一格改字 → 只换被点这一格的文字（客户端就地改预览），并按 (页, 表格 shape_id, 行, 列) 记一条待写回 ———
// 只在直读成品态触发（大纲重渲态的表格无 oid、恒只读）。与 onSlideEditDirect 同口径：只动被点那一格、其余分毫不动，
// 「另存为」时一次性交引擎按格写进真 pptx（保留格样式）。同格多次改以最后一次为准（Map 覆盖）。
function onSlideCellEdit(oid: number, row: number, col: number, text: string): void {
  const page = sel.value; // 直读原件时 slides[i] ⟷ pptx 第 i 页（0 基）
  const slide = layout.value?.pages?.[page];
  if (!slide || !Array.isArray(slide.shapes)) return;
  // 按 oid 定位被点的**那一张**表格（页内 oid 唯一）：只换它 (row,col) 那一格，绝不误改同页别的表/别的框。
  const it = slide.shapes.find(
    (s) => (s as { kind?: string; oid?: number }).kind === 'table' && (s as { oid?: number }).oid === oid,
  ) as (PptLayoutItem & { oid?: number; rows?: string[][] }) | undefined;
  if (!it || !Array.isArray(it.rows)) return;
  if (row < 0 || row >= it.rows.length) return; // 越界（行）：不写（合并单元格/行列变动都安全）
  const r = it.rows[row];
  if (!Array.isArray(r) || col < 0 || col >= r.length) return; // 越界（列）：不写
  const val = normalizePptMultilineText(text);
  if ((r[col] || '') === val) return; // 没真变化就不动（免无谓重排、免把待写回列表越记越长）
  r[col] = val; // 就地改预览：所见即将写回的样子
  // 按 (页序, 表格 shape_id=oid, 行, 列) 记一条待写回——键带上 row/col，与整框编辑（键 `${page}:${oid}`）天然不撞。
  directEdits.set(`${page}:${oid}:${row}:${col}`, { page, sid: oid, text: val, row, col });
  directEditCount.value = directEdits.size; // 给界面看「已改动几处」
  dirty.value = true; // 已偏离初始版本 →「还原初始版本」可一键回到原件
  unsavedSince.value = true; // T172：用户真动了字——关闭/切换前要先问一句
}

// 把「直读成品态」下对 owl 框的字节级编辑**静默**同步进大纲（不记历史、不触发重渲）：restoring 期间
// scheduleRender / scheduleHistory 都提前 return（与 applySnapshot / syncBulletFmts 同一套守卫），故此处对
// title/subtitle/pages 的赋值不会引起预览重排、也不会污染撤销历史——纯粹让大纲跟上字节级改动。restoring 于 nextTick
// 复位（待本批赋值触发的 watcher 全部略过后）。非 owl 框在 writeEditIntoOutline 里因 pptEditTargetOfSrc 返回 null 自然无操作。
function reconcileOwlEditIntoOutline(src: string, text: string): void {
  if (!pptEditTargetOfSrc(src)) return; // 只有 owl 框才需要同步进大纲；非 owl 框直接跳过（连 restoring 都不必动）
  const prev = restoring;
  restoring = true;
  try {
    writeEditIntoOutline(src, text);
  } finally {
    void nextTick(() => {
      restoring = prev;
    });
  }
}

// ——— 外部/老 PPT「另存为」：把累积的待写回按框写进**原件**真 pptx（保留原样式、其余分毫不动），回一份新 PPT 到对话 ———
// 每次都对原件套**全量**待写回（幂等：反复存也稳、结果＝当前预览）；空改动则如实提示先改再存，绝不产无谓副本。
async function saveDirect(): Promise<void> {
  if (busy.value || loading.value) return;
  const edits = Array.from(directEdits.values());
  // 空改动分两种：底稿仍是最初那份原件 → 确实没啥可存，如实提示先改再存（绝不产无谓副本）；
  // 底稿已因「重绘背景·就地换」变成新成品（liveBaseUrl≠原件）→ 即便没再改字，也要把这份换了背景的成品交付到对话，
  // 故放行空改动、走 writePptEdits（空 edits＝把当前成品逐字节复制一份落到对话、背景就是刚重绘那张）。
  if (!edits.length && liveBaseUrl.value === props.doc.url) {
    genErr.value = ui('还没有在预览上改动任何文字——直接点某个文字框改几处，再点「另存为」。');
    return;
  }
  genErr.value = '';
  ok.value = false;
  redrawOk.value = false;
  redrawErr.value = '';
  busy.value = true;
  try {
    const out = await writePptEdits({
      baseUrl: liveBaseUrl.value, // 就在打开的这份原件上按框换字（保留版式/背景/图片/表格/别的框）
      edits,
      name: title.value.trim() || props.doc.name,
    });
    const failed = out.failed || [];
    const resultDoc = { url: out.url, name: out.name.replace(/\.pptx$/i, ''), mime: out.mime, ext: out.ext || 'pptx', savedPath: out.savedPath };
    if (failed.length) {
      emit('result', {
        doc: resultDoc,
        note: `（PPT 部分保存：${title.value.trim() || props.doc.name}）`,
        partial: true,
        failed,
      });
      ok.value = false;
      unsavedSince.value = true;
      genErr.value = ui('已保存并重开读回确认 {0} 处；还有 {1} 处未写入。失败项仍在编辑台，请修正后重试。{2}', [out.applied?.length || 0, failed.length, failed.slice(0, 2).map((f) => f.error).join('；')]);
      return;
    }
    emit('result', {
      doc: resultDoc,
      note: `（在线编辑 PPT：${title.value.trim() || props.doc.name}）`,
    });
    ok.value = true; // 面板留着，可继续改再存
    unsavedSince.value = false; // T172：这一版真交付到对话了——刚存完别再追着问「未另存」
  } catch (e) {
    genErr.value = (e as Error).message || ui('另存为失败，请稍后再试（原来那份 PPT 仍在对话里，没有丢）。');
  } finally {
    busy.value = false;
  }
}
// ——— 统一的「另存为」（用户 2026-07-11：所有 PPT 一个按钮、一套体验）———
// · 直读成品态且底稿就是这份原件（isByteFaithfulSave）→ 按框写回真 pptx，与原件分毫不差（saveDirect）；
// · 否则（进了大纲重渲态，或底稿已因重绘背景换成新文件）→ 按大纲重新排版再另存（regenerate）。
function saveEdit(): void {
  if (isByteFaithfulSave.value) void saveDirect();
  else void regenerate();
}
// 焦点态：有可编辑框获得 / 失去焦点。失焦不立刻放行重渲——从一个框点到另一个框中间会「先 blur 再 focus」，
// 用一拍延时把「换框继续编辑」和「彻底点走」区分开；确认真的编辑完了，才把编辑期间欠下的那次重渲补上。
function onSlideEditing(active: boolean): void {
  if (slideEditBlurTimer) {
    clearTimeout(slideEditBlurTimer);
    slideEditBlurTimer = null;
  }
  if (active) {
    slideEditing.value = true;
    return;
  }
  slideEditBlurTimer = setTimeout(() => {
    slideEditBlurTimer = null;
    slideEditing.value = false;
    if (renderDeferredWhileEditing) {
      renderDeferredWhileEditing = false;
      scheduleRender(); // 补上编辑期间欠的那次重渲：现在编辑真结束了，安全重排、不会冲掉编辑框
    }
  }, 140);
}

// ——— 编辑动作（改可编辑副本；deep watch 自动触发防抖重渲）———
function selectSlide(i: number): void {
  sel.value = i;
  openGroup.value = null; // 切页即收起版式弹框，避免停在上一页的分类上
  redrawOk.value = false; // 切到别的页：上一页的「已重绘 ✓ / 重绘失败」提示随即清掉，不让它挂在无关页上
  redrawErr.value = '';
  closePageMenu(); // 切页（左键点选 / 键盘翻页 / 重渲回选）即收起右键页面菜单，别让它停在旧页旧坐标上
}

// 载入时把反解回来的页做成安全的可编辑副本（标题/小结兜底成字符串、要点补齐 text/level、表格规整成矩形全字符串网格）
function normalizePage(p: PptPage): PptPage {
  const np: PptPage = {
    ...p,
    title: p.title || '',
    takeaway: p.takeaway || '',
    bullets: (Array.isArray(p.bullets) ? p.bullets : []).map((b) => ({
      ...b,
      text: b.text || '',
      level: Number(b.level) || 0,
    })),
  };
  // 表格反读回来可能行长参差 / 含非字符串 → 规整成「矩形、全字符串」，好让单元格 v-model 直接编辑（改完原样往返回同一套渲染）。
  if (Array.isArray(p.tables) && p.tables.length) {
    np.tables = p.tables.map((t) => normalizeTable(t)).filter((t) => t.length > 0);
  }
  if (p.table) {
    const nt = normalizeTable(p.table);
    if (nt.length) np.table = nt;
    else delete np.table;
  }
  // 图表反读回来值是数字、可能参差 → 规整成「值全字符串、类别/系列名安全」的可编辑规格，好让 v-model 直接改（改完原样往返回同一套渲染）。
  if (Array.isArray(p.charts) && p.charts.length) {
    np.charts = p.charts.filter((c) => c && typeof c === 'object').map((c) => normalizeChart(c));
  }
  if (p.chart && typeof p.chart === 'object') {
    np.chart = normalizeChart(p.chart);
  }
  return np;
}

// ——— 撤销 / 还原：把整份「编辑态」定格成一份快照（体量小：只序列化大纲文字/选项，不含版面图）———
function snapshot(): string {
  return JSON.stringify({
    title: title.value,
    subtitle: subtitle.value,
    markdown: markdown.value,
    pages: pages.value,
    style: style.value,
    useLogo: useLogo.value,
    withImages: withImages.value,
    skipToc: skipToc.value, // 「删除目录页」纳入撤销/还原：撤销能把目录页找回、还原初始版本也回到有目录的样子
    coverAlign: coverAlign.value, // 「封面排版三选」纳入撤销/还原：撤销/还原初始版本能回到之前那种封面排版
  });
}
// 回放一份快照到各响应式源；restoring 期间的赋值不记历史、不触发反读重渲（由 scheduleRender/scheduleHistory 守卫）。
function applySnapshot(s: string): void {
  let o: {
    title?: string; subtitle?: string; markdown?: string; pages?: PptPage[];
    style?: string; useLogo?: boolean; withImages?: boolean; skipToc?: boolean;
    coverAlign?: 'auto' | 'left' | 'center' | 'right';
  };
  try {
    o = JSON.parse(s);
  } catch {
    return; // 坏快照：忽略，绝不破坏当前编辑
  }
  restoring = true;
  title.value = o.title || '';
  subtitle.value = o.subtitle || '';
  markdown.value = o.markdown || '';
  pages.value = Array.isArray(o.pages) ? o.pages.map(normalizePage) : [];
  style.value = o.style || '';
  useLogo.value = !!o.useLogo;
  withImages.value = o.withImages !== false;
  skipToc.value = !!o.skipToc; // 「删除目录页」随快照回放：撤销/还原能把目录页找回或再删
  coverAlign.value = o.coverAlign || 'auto'; // 「封面排版三选」随快照回放：撤销/还原回到之前那种封面排版（旧快照无此字段＝auto）
  lastCommitted = snapshot(); // 以回放后的规范化态为新基线（规范化幂等，避免下一次去抖误记一步）
  void nextTick(() => {
    restoring = false; // 待本批赋值触发的 watcher 全部略过后再解禁
  });
}
// 编辑「落定」后（去抖 500ms）把上一份基线压进历史、更新基线与「是否已偏离初始」标记。
function scheduleHistory(): void {
  if (!ready.value || restoring) return;
  if (histTimer) clearTimeout(histTimer);
  // 历史可以合并，关闭保护必须从第一次编辑起生效。
  unsavedSince.value = true;
  histTimer = setTimeout(() => {
    histTimer = null;
    const cur = snapshot();
    if (cur !== lastCommitted) {
      history.value = pushCommit(history.value, lastCommitted, 60); // 压进旧基线、上限 60 防超长编辑无限积累（纯栈算术在 utils/pptUndoRedo）
      future.value = []; // 一有新改动落定就丢弃「重做」分支（标准语义：另走一条路后旧的重做链作废，绝不跳回已分叉的旧未来）
      lastCommitted = cur;
    }
    dirty.value = cur !== initialSnapshot;
  }, 500);
}
// 撤销：从 past 弹出上一份、当前正离开的这份压进 future（好让「重做」原路返回）。栈算术全在 utils/pptUndoRedo（门禁真跑真钉）。
function undo(): void {
  const step = popUndo(history.value, future.value, lastCommitted);
  if (!step) return; // past 空＝无可撤销（按钮本就置灰，这里再兜一层）
  if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  history.value = step.past;
  future.value = step.future;
  applySnapshot(step.applied);
  dirty.value = lastCommitted !== initialSnapshot;
  void nextTick(() => renderNow()); // 回放后刷新预览（restoring 已解禁）
}
// 重做：撤销的逆操作——从 future 弹出、当前正离开的这份压回 past（好让再「撤销」一次）。与撤销完全对称。
function redo(): void {
  const step = popRedo(history.value, future.value, lastCommitted);
  if (!step) return; // future 空＝无可重做（没撤销过、或撤销后又有新改动清了 future）
  if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  history.value = step.past;
  future.value = step.future;
  applySnapshot(step.applied);
  dirty.value = lastCommitted !== initialSnapshot;
  void nextTick(() => renderNow());
}
function restoreOriginal(): void {
  if (!dirty.value && !history.value.length) return;
  if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  if (renderAbort) { renderAbort.abort(); renderAbort = null; }
  history.value = [];
  future.value = []; // 硬回初始版本：撤销/重做两条链一并清空（回到基线、之前的重做分支已无意义）
  applySnapshot(initialSnapshot);
  dirty.value = false;
  unsavedSince.value = false; // T172：硬回初始版本＝台面回到原件，没有待另存的东西了
  // 直接编辑模式（外部/已有 PPT）：预览刚回到原件，累积的「按框待写回」也必须一并清空——
  // 否则「另存为」会把已撤销的改动又写回去（预览已回原样、写回却不是原样＝所见非所得）。
  directEdits = new Map();
  directEditCount.value = 0;
  // 「重绘这一页背景」也一并撤回：编辑底稿回到刚打开的原成品，后续预览/另存为复用原件那套背景（不再带任何重绘）。
  liveBaseUrl.value = props.doc.url;
  redrawErr.value = '';
  redrawOk.value = false;
  // 直接回放首屏那份「直读成品」的完美版面（含背景图、与原件分毫不差）；不再反读重渲，避免又不保真。
  if (pristineLayout) {
    layout.value = JSON.parse(JSON.stringify(pristineLayout)) as PptRenderResult;
    sel.value = Math.min(sel.value, Math.max(0, (layout.value.pages?.length || 1) - 1));
  }
  // 回到了「直读成品本身」态：任意带 oid 的框重新可点改、另存为按框写回（哪怕之前动过换版式进了大纲重渲态，这里一并复位）。
  previewIsPristine.value = true;
  previewing.value = false;
  previewPending.value = false; // 还原＝原样回放、不重渲：把「正在忙」提示收掉
  bigWait.value = false;
}

function setupRO(): void {
  if (ro) {
    ro.disconnect();
    ro = null;
  }
  const el = stageWrap.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  const measure = () => {
    const w = el.clientWidth;
    thumbWidth.value = Number(getComputedStyle(el).getPropertyValue('--thumbnail-size')) || 150;
    if (w > 0) stageW.value = Math.min(w, clampStageWidth(w));
    stageH.value = el.clientHeight;
  };
  ro = new ResizeObserver(measure);
  ro.observe(el);
  measure();
}

async function fetchSource(): Promise<void> {
  loading.value = true;
  loadErr.value = '';
  ok.value = false;
  genErr.value = '';
  previewErr.value = '';
  previewPending.value = false; // 换一份 PPT 从头载入：清掉上一份可能挂着的「正在忙」提示
  bigWait.value = false;
  ready.value = false;
  if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  layout.value = null;
  sel.value = 0;
  pendingSelectPageIdx = null;
  liveBaseUrl.value = props.doc.url; // 换了一份 PPT：编辑底稿回到这份新打开的成品（清掉上一份的重绘底稿）
  redrawBusy.value = false;
  redrawErr.value = '';
  redrawOk.value = false;
  history.value = []; // 换了一份 PPT：清空撤销历史与还原基线
  future.value = []; // 连重做链一起清（新的一份 PPT·旧的撤销/重做都作废）
  dirty.value = false;
  unsavedSince.value = false; // T172：换一份 PPT 从头载入＝干净台面（上一份的未另存标记绝不带过来）
  pristineLayout = null;
  directEdits = new Map(); // 换了一份 PPT：清空外部/老 PPT 的「待写回」累积（绝不把上一份的改动带过来）
  directEditCount.value = 0;
  try {
    const src = await loadPptSource({ url: props.doc.url, name: props.doc.name });
    title.value = src.title || props.doc.name || '';
    subtitle.value = src.subtitle || '';
    markdown.value = src.markdown || '';
    pages.value = (src.pages || []).map(normalizePage);
    catalog.value = src.catalog || [];
    styles.value = src.styles || []; // 风格下拉的全部内置主题（引擎权威给；空则下拉只留「自动」）
    derived.value = !!src.derived;
    // 读到「真·源大纲」旁车时，把首次生成的整份选项（风格 / 配图 / LOGO）也恢复成原件同口径——
    // 这样重渲不只文字结构保真、连风格配图也与原件一致。老 PPT（反读、这些字段为 undefined）保持面板默认值、零回归。
    if (typeof src.style === 'string') style.value = src.style;
    if (typeof src.withImages === 'boolean') withImages.value = src.withImages;
    if (typeof src.useLogo === 'boolean') useLogo.value = src.useLogo;
    // 有结构化逐页 + 版式目录才默认走可视化；否则回落「直接改大纲」（老后端/空数据零回归）
    mode.value = canVisual.value ? 'visual' : 'raw';
  } catch (e) {
    loadErr.value = (e as Error).message || ui('这份 PPT 打不开来编辑（可能链接已过期），可重新生成一份后再试。');
    loading.value = false;
    return;
  }
  loading.value = false;
  await nextTick();
  setupRO();
  await doRender(true); // 首屏＝直读成品 PPT 本身（含背景图、与原件分毫不差、绝不漂移）
  // 定格「初始版本」：编辑态快照 + 首屏那份完美版面（含背景图），供「还原初始版本」原样回放。
  pristineLayout = layout.value ? (JSON.parse(JSON.stringify(layout.value)) as PptRenderResult) : null;
  initialSnapshot = snapshot();
  lastCommitted = initialSnapshot;
  history.value = [];
  future.value = []; // 定格初始版本：撤销/重做两条链都从空开始
  dirty.value = false;
  unsavedSince.value = false; // T172：首屏定格完毕＝画面就是盘上那一版
  loadedUrl = props.doc.url; // T172：记住画面上真正载着的那份（切换被取消时据它退回）
  ready.value = true; // 之后编辑才触发防抖重渲（复用成品背景）
}

async function regenerate(): Promise<void> {
  if (busy.value || loading.value) return;
  if (mode.value === 'raw') {
    if (!markdown.value.trim()) {
      genErr.value = ui('大纲不能是空的——先在上面写好每页内容，再点「另存为」。');
      return;
    }
  } else if (!hasVisualContent()) {
    genErr.value = ui('每页至少写一个标题或一条要点，再点「另存为」。');
    return;
  }
  genErr.value = '';
  ok.value = false;
  redrawOk.value = false; // 另存为时把重绘那条提示收掉，两条成功提示不叠显
  redrawErr.value = '';
  busy.value = true;
  try {
    const base = {
      title: title.value.trim() || props.doc.name || 'PPT',
      subtitle: subtitle.value.trim() || undefined,
      style: style.value.trim() || undefined,
      withImages: withImages.value,
      useLogo: useLogo.value,
      name: title.value.trim() || props.doc.name,
      baseUrl: liveBaseUrl.value, // 导出＝在当前底稿上改：复用其整套背景图（含已重绘的页），下载到的＝预览看到的
      skipToc: skipToc.value, // 「删除目录页」：导出这份也不排目录页（与预览同口径）
      coverAlign: coverAlign.value, // 「封面排版三选」：导出与预览同口径（缺省 auto＝引擎自动判断）
    };
    // 可视化回传 pages（markdown 留空，后端据此走逐页→大纲→同一套渲染）；改大纲回传 markdown。
    const out =
      mode.value === 'raw'
        ? await editPpt({ ...base, markdown: markdown.value })
        : await editPpt({ ...base, markdown: '', pages: pagesForSend() });
    emit('result', {
      doc: { url: out.url, name: out.name.replace(/\.pptx$/i, ''), mime: out.mime, ext: out.ext || 'pptx', savedPath: out.savedPath },
      note: `（在线编辑 PPT：${title.value.trim() || props.doc.name}）`,
    });
    ok.value = true; // 面板留着，可继续改再生成
    unsavedSince.value = false; // T172：同上，重排另存成功即算落了盘
  } catch (e) {
    genErr.value = (e as Error).message || ui('重新生成失败，请稍后再试（原来那份 PPT 仍在对话里，没有丢）。');
  } finally {
    busy.value = false;
  }
}

// ——— 「重绘这一页背景」（用户 2026-07-09）：为**当前选中的这一页**重新设计一张 PPT 背景，其余各页背景分毫不动。———
// 内容页 → 按其标题重画自己那张配图；封面/目录/结尾 → 重画它们共用的封面背景。生成的新成品成为新的「编辑底稿」
// （liveBaseUrl），随后预览/另存为都复用它那整套背景（含刚重绘那页）——做到「重绘即所见、另存即所得」。
// 不推回对话（避免刷屏）：只有点「另存为」才把最终成品落到对话里。没配生图模型 / 没选页 → 后端如实拦、绝不假装。
async function redrawBg(): Promise<void> {
  if (busy.value || loading.value || redrawBusy.value) return;
  if (!selSlide.value) return; // 没选任何页：按钮本就隐藏，这里再兜一层
  const role = selRole.value;
  let regenCover = false;
  let regenIndices: number[] = [];
  let regenTitles: string[] = [];
  if (role.role === 'content') {
    // 页级精确（用户 2026-07-09 亲踩「重绘第 6 页把同标题第 7 页也改了」）：只按**这一节的序号**重画，
    // 同标题的另一页各占一个节序号、绝不跟着变。节序号就在这张幻灯片的角色里（与引擎渲染时逐节对齐）。
    const sec = Number(role.section);
    if (Number.isInteger(sec) && sec >= 0) {
      regenIndices = [sec];
    } else {
      // 极端兜底：万一拿不到节序号，才退回「按标题重画」（老路径·同标题多页会一起换，但至少能重绘）。
      const t = (selPage.value?.title || '').trim();
      if (!t) {
        redrawOk.value = false;
        redrawErr.value = ui('这一页还没有标题——先给它写个标题，重绘背景才知道该画什么。');
        return;
      }
      regenTitles = [t];
    }
  } else {
    regenCover = true; // 封面 / 目录 / 结尾：共用同一张封面背景，重绘即重画这张
  }
  redrawErr.value = '';
  redrawOk.value = false;
  ok.value = false; // 换个操作了：把「另存为」那条成功提示收掉，免得两条提示叠着看着乱
  genErr.value = '';
  redrawBusy.value = true;
  try {
    let out: PptEditResult;
    if (previewIsPristine.value) {
      // 保真态（默认·含外部/老 PPT）：直接在**当前成品**上就地换这一页的满幅背景图——换图不换框，
      // 其余每个文字框/图表/别的图逐字节不动（shape_id 全保留）；顺带把还没落盘的页内直接编辑一并烤进去。
      out = await redrawPptBgInplace({
        baseUrl: liveBaseUrl.value, // 在当前成品上就地换背景（复用其整套背景，只重贴被点这一页那张底图）
        edits: Array.from(directEdits.values()), // 累积的按框待写回一起打进去（换背景 + 改字一次落地，绝不丢）
        style: style.value.trim() || undefined,
        name: title.value.trim() || props.doc.name,
        regenCover,
        regenIndices, // 主·页级精确：只重画这一节（同标题另一页各占一号绝不串）
        regenTitles, // 兼容·兜底：拿不到节序号才按标题重画
      });
    } else {
      // 重排态（做过换版式/换风格/改大纲）：预览本就是按大纲实时重排、还没落成文件——只能按大纲重渲一份带新背景的。
      const base = {
        title: title.value.trim() || props.doc.name || 'PPT',
        subtitle: subtitle.value.trim() || undefined,
        style: style.value.trim() || undefined,
        useLogo: useLogo.value,
        name: title.value.trim() || props.doc.name,
        baseUrl: liveBaseUrl.value, // 在当前底稿上重绘：复用其整套背景，只换被点这一页
        regenCover,
        regenIndices,
        regenTitles,
        skipToc: skipToc.value, // 「删除目录页」：重排态重绘背景时也保持不排目录页（不让目录悄悄回来）
        coverAlign: coverAlign.value, // 「封面排版三选」：重排态重绘背景时保持同一封面排版（不让排版悄悄回弹）
      };
      out =
        mode.value === 'raw'
          ? await redrawPptBg({ ...base, markdown: markdown.value })
          : await redrawPptBg({ ...base, markdown: '', pages: pagesForSend() });
    }
    liveBaseUrl.value = out.url; // 换成新底稿（含刚重绘那页的新背景）：后续预览/另存为都复用它
    dirty.value = true; // 已偏离初始版本 → 「还原初始版本」可用（一键撤回这次重绘、回到原背景）
    unsavedSince.value = true; // T172：重绘出来的新背景也是没另存的改动，关掉/切走前要问一句
    const failed = out.failed || [];
    if (failed.length) {
      const failedIndices = new Set(failed.map((item) => item.index));
      directEdits = new Map(Array.from(directEdits.entries()).filter((_, index) => failedIndices.has(index)));
      directEditCount.value = directEdits.size;
      redrawErr.value = ui('背景已更新；{0} 处文字已写入，{1} 处未写入。失败项仍在编辑台，请修正后重试。{2}', [out.applied?.length || 0, failed.length, failed.slice(0, 2).map((item) => item.error).join('；')]);
      emit('result', {
        doc: { url: out.url, name: out.name.replace(/\.pptx$/i, ''), mime: out.mime, ext: out.ext || 'pptx', savedPath: out.savedPath },
        note: `（PPT 背景部分完成：${title.value.trim() || props.doc.name}）`,
        partial: true,
        failed,
      });
      void nextTick(() => doRender(true));
      return;
    }
    redrawOk.value = true;
    // 换了底稿＝换了文件：旧的「按 oid 待写回」保真态已在上面随重绘烤进新成品、重排态则本就对不上新文件——两种都清掉，
    // 免得「另存为」把旧 oid 套到新文件上写错框（重绘后直读新底稿，会按新文件的框重新接受编辑·与首屏直读成品同一条路）。
    directEdits = new Map();
    directEditCount.value = 0;
    void nextTick(() => doRender(true)); // 直读新底稿刷新预览：所见即刚重绘出来的背景（与首屏直读成品同一条路、分毫不差）
  } catch (e) {
    redrawErr.value = (e as Error).message || ui('重绘这一页背景失败，请稍后再试（原来的背景没有丢）。');
  } finally {
    redrawBusy.value = false;
  }
}

// 版式示意小图（有限词表→统一画一张示意图，不用逐一手绘 40 种版式）。都是本组件内静态、作者可控的 SVG 串，
// 用 currentColor 继承主题色（选中变强调色）；v-html 注入的是这些常量、无任何用户数据，安全。
const THUMB_SVGS: Record<string, string> = {
  auto:
    '<path d="M24 7l1.9 4.7L30.6 13l-4.7 1.3L24 19l-1.9-4.7L17.4 13l4.7-1.3z" fill="currentColor"/>' +
    '<circle cx="33" cy="9" r="1.6" fill="currentColor" opacity="0.7"/>' +
    '<circle cx="15" cy="24" r="2" fill="currentColor" opacity="0.5"/>',
  cards:
    '<rect x="8" y="6" width="6" height="6" rx="1.4" fill="currentColor" opacity="0.85"/>' +
    '<rect x="17" y="7.5" width="23" height="3" rx="1.5" fill="currentColor" opacity="0.5"/>' +
    '<rect x="8" y="15" width="6" height="6" rx="1.4" fill="currentColor" opacity="0.85"/>' +
    '<rect x="17" y="16.5" width="23" height="3" rx="1.5" fill="currentColor" opacity="0.5"/>' +
    '<rect x="8" y="24" width="6" height="6" rx="1.4" fill="currentColor" opacity="0.85"/>' +
    '<rect x="17" y="25.5" width="18" height="3" rx="1.5" fill="currentColor" opacity="0.5"/>',
  row:
    '<rect x="7" y="8" width="9" height="16" rx="1.6" fill="currentColor" opacity="0.8"/>' +
    '<rect x="19.5" y="8" width="9" height="16" rx="1.6" fill="currentColor" opacity="0.55"/>' +
    '<rect x="32" y="8" width="9" height="16" rx="1.6" fill="currentColor" opacity="0.8"/>',
  grid:
    '<rect x="9" y="6" width="13" height="9" rx="1.6" fill="currentColor" opacity="0.8"/>' +
    '<rect x="26" y="6" width="13" height="9" rx="1.6" fill="currentColor" opacity="0.55"/>' +
    '<rect x="9" y="18" width="13" height="9" rx="1.6" fill="currentColor" opacity="0.55"/>' +
    '<rect x="26" y="18" width="13" height="9" rx="1.6" fill="currentColor" opacity="0.8"/>',
  focus:
    '<rect x="12" y="8" width="24" height="16" rx="2.4" fill="currentColor" opacity="0.2"/>' +
    '<circle cx="24" cy="16" r="4.6" fill="currentColor"/>',
  bullets:
    '<circle cx="10" cy="8" r="1.8" fill="currentColor"/>' +
    '<rect x="15" y="6.6" width="25" height="2.8" rx="1.4" fill="currentColor" opacity="0.5"/>' +
    '<circle cx="10" cy="16" r="1.8" fill="currentColor"/>' +
    '<rect x="15" y="14.6" width="25" height="2.8" rx="1.4" fill="currentColor" opacity="0.5"/>' +
    '<circle cx="10" cy="24" r="1.8" fill="currentColor"/>' +
    '<rect x="15" y="22.6" width="20" height="2.8" rx="1.4" fill="currentColor" opacity="0.5"/>',
  number:
    '<rect x="9" y="6" width="30" height="20" rx="2.4" fill="currentColor" opacity="0.16"/>' +
    '<rect x="14" y="10" width="15" height="7" rx="1.5" fill="currentColor"/>' +
    '<rect x="14" y="20" width="20" height="2.6" rx="1.3" fill="currentColor" opacity="0.55"/>',
  // 编号要点：左侧大号序号块（01/02/03 递减明度示次序）+ 每行一条标题
  steps:
    '<rect x="7" y="5" width="8" height="7" rx="1.4" fill="currentColor"/>' +
    '<rect x="18" y="6.6" width="22" height="3.4" rx="1.6" fill="currentColor" opacity="0.5"/>' +
    '<rect x="7" y="14.5" width="8" height="7" rx="1.4" fill="currentColor" opacity="0.72"/>' +
    '<rect x="18" y="16.1" width="22" height="3.4" rx="1.6" fill="currentColor" opacity="0.5"/>' +
    '<rect x="7" y="24" width="8" height="7" rx="1.4" fill="currentColor" opacity="0.5"/>' +
    '<rect x="18" y="25.6" width="18" height="3.4" rx="1.6" fill="currentColor" opacity="0.5"/>',
  // 支柱要点：3 根立柱，每根顶部一顶实色帽
  pillars:
    '<rect x="8" y="8" width="9" height="19" rx="1.6" fill="currentColor" opacity="0.28"/>' +
    '<rect x="8" y="8" width="9" height="4.5" rx="1.6" fill="currentColor"/>' +
    '<rect x="19.5" y="8" width="9" height="19" rx="1.6" fill="currentColor" opacity="0.28"/>' +
    '<rect x="19.5" y="8" width="9" height="4.5" rx="1.6" fill="currentColor" opacity="0.7"/>' +
    '<rect x="31" y="8" width="9" height="19" rx="1.6" fill="currentColor" opacity="0.28"/>' +
    '<rect x="31" y="8" width="9" height="4.5" rx="1.6" fill="currentColor"/>',
  // 主次聚焦：左一张主角大卡 + 右侧 3 张配角小卡
  spotlight:
    '<rect x="7" y="7" width="20" height="20" rx="2.4" fill="currentColor" opacity="0.9"/>' +
    '<rect x="30" y="7" width="11" height="5.4" rx="1.3" fill="currentColor" opacity="0.5"/>' +
    '<rect x="30" y="14.3" width="11" height="5.4" rx="1.3" fill="currentColor" opacity="0.5"/>' +
    '<rect x="30" y="21.6" width="11" height="5.4" rx="1.3" fill="currentColor" opacity="0.5"/>',
  // 图标特性：整行"方形图标 + 标题 + 副说明"两行特性行
  iconrows:
    '<rect x="8" y="7" width="8" height="8" rx="1.8" fill="currentColor" opacity="0.85"/>' +
    '<rect x="19" y="7.6" width="21" height="2.6" rx="1.3" fill="currentColor" opacity="0.55"/>' +
    '<rect x="19" y="11.6" width="14" height="2.2" rx="1.1" fill="currentColor" opacity="0.32"/>' +
    '<rect x="8" y="19" width="8" height="8" rx="1.8" fill="currentColor" opacity="0.6"/>' +
    '<rect x="19" y="19.6" width="21" height="2.6" rx="1.3" fill="currentColor" opacity="0.55"/>' +
    '<rect x="19" y="23.6" width="14" height="2.2" rx="1.1" fill="currentColor" opacity="0.32"/>',
  bars:
    '<rect x="8" y="7" width="30" height="4" rx="2" fill="currentColor" opacity="0.85"/>' +
    '<rect x="8" y="14" width="20" height="4" rx="2" fill="currentColor" opacity="0.6"/>' +
    '<rect x="8" y="21" width="26" height="4" rx="2" fill="currentColor" opacity="0.75"/>',
  line:
    '<polyline points="8,25 17,18 25,21 33,12 40,8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<line x1="8" y1="27" x2="40" y2="27" stroke="currentColor" stroke-width="1" opacity="0.4"/>',
  pie:
    '<circle cx="23" cy="16" r="10" fill="currentColor" opacity="0.28"/>' +
    '<path d="M23 16 L23 6 A10 10 0 0 1 32 20 Z" fill="currentColor"/>',
  radar:
    '<polygon points="24,6 37,14 32,27 16,27 11,14" fill="none" stroke="currentColor" stroke-width="1.4" opacity="0.5"/>' +
    '<polygon points="24,12 31,16 28,23 19,22 17,16" fill="currentColor" opacity="0.65"/>',
  compare:
    '<rect x="7" y="7" width="14" height="18" rx="1.8" fill="currentColor" opacity="0.75"/>' +
    '<rect x="27" y="7" width="14" height="18" rx="1.8" fill="currentColor" opacity="0.5"/>' +
    '<line x1="24" y1="6" x2="24" y2="26" stroke="currentColor" stroke-width="1.4" opacity="0.55" stroke-dasharray="2 2"/>',
  timeline:
    '<line x1="9" y1="16" x2="39" y2="16" stroke="currentColor" stroke-width="1.6" opacity="0.5"/>' +
    '<circle cx="11" cy="16" r="2.6" fill="currentColor"/>' +
    '<circle cx="21" cy="16" r="2.6" fill="currentColor" opacity="0.7"/>' +
    '<circle cx="31" cy="16" r="2.6" fill="currentColor"/>' +
    '<circle cx="39" cy="16" r="2.6" fill="currentColor" opacity="0.7"/>',
  funnel:
    '<path d="M9 7 H39 L32 14 H16 Z" fill="currentColor" opacity="0.85"/>' +
    '<path d="M16 16 H32 L27 23 H21 Z" fill="currentColor" opacity="0.6"/>' +
    '<path d="M21 25 H27 L25.5 29 H22.5 Z" fill="currentColor" opacity="0.8"/>',
  cycle:
    '<path d="M33 12 A10 10 0 1 1 24 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
    '<path d="M24 3 L27.5 6.5 L23 8 Z" fill="currentColor"/>' +
    '<circle cx="24" cy="16" r="2.4" fill="currentColor" opacity="0.6"/>',
  tree:
    '<rect x="18" y="5" width="12" height="6" rx="1.4" fill="currentColor" opacity="0.85"/>' +
    '<line x1="24" y1="11" x2="24" y2="15" stroke="currentColor" stroke-width="1.3"/>' +
    '<line x1="13" y1="15" x2="35" y2="15" stroke="currentColor" stroke-width="1.3"/>' +
    '<line x1="13" y1="15" x2="13" y2="20" stroke="currentColor" stroke-width="1.3"/>' +
    '<line x1="35" y1="15" x2="35" y2="20" stroke="currentColor" stroke-width="1.3"/>' +
    '<rect x="7" y="20" width="12" height="6" rx="1.4" fill="currentColor" opacity="0.6"/>' +
    '<rect x="29" y="20" width="12" height="6" rx="1.4" fill="currentColor" opacity="0.6"/>',
};
function thumbSvg(kind: string): string {
  const inner = THUMB_SVGS[kind] || THUMB_SVGS.bullets;
  return `<svg viewBox="0 0 48 32" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${inner}</svg>`;
}

// ——— 编辑触发重渲（都在 ready 之后才生效）———
watch([title, subtitle, style, useLogo], () => {
  scheduleRender();
  scheduleHistory();
});
watch(pages, () => {
  scheduleRender();
  scheduleHistory();
}, { deep: true });
watch(markdown, () => {
  if (mode.value === 'raw') scheduleRender();
  scheduleHistory();
});
watch(withImages, () => scheduleHistory()); // 「成品配图」开关也纳入撤销/还原（不触发预览重渲）
watch(mode, () => {
  openGroup.value = null; // 切换模式收起版式弹框
  renderNow();
});

// —— 演示播放（全屏放映）：复用 PptSlideView 把这份 PPT 一页页铺满屏放映，补齐「在线编辑」原先缺的放映能力。
//    纯前端、纯展示（editable 恒关）：作者可控内容、无三方注入；退出后停在放映停留的那页、左侧高亮跟手。
const present = ref(false); // 是否在放映
const presentIdx = ref(0); // 放映到第几页（0 基）
const presentW = ref(960); // 放映页渲染宽度（px）：按窗口 16:9 撑到最大
const presentPage = computed<PptLayoutPage | null>(() => slides.value[presentIdx.value] || null);

/** 放映页宽＝在窗口内按 16:9 撑到最大（宽或高谁先顶到边谁定尺寸）；页高由 PptSlideView 自动按 16:9 推。 */
function fitPresentWidth(): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  return Math.max(320, Math.floor(Math.min(vw, (vh * 16) / 9)));
}
function syncPresentW(): void {
  presentW.value = fitPresentWidth();
}
function presentNext(): void {
  if (presentIdx.value < slides.value.length - 1) presentIdx.value += 1;
}
function presentPrev(): void {
  if (presentIdx.value > 0) presentIdx.value -= 1;
}
// 放映态鼠标滚轮翻页（用户 2026-07-12「点击演示播放，也可以通过滑动鼠标滑轮来翻页」）：往下滚→下一页、往上滚→上一页。
// 滚轮事件又密又碎（一记实体滚轮常连发好几个、触控板惯性更是一长串），交给纯函数 wheelFlipDir 用「门槛+冷却」两道闸
// 压成顺手的节奏（绝不一记滚穿好几页）；这里只管记「上次翻页时刻」并把判定落地成翻页。
let lastPresentWheelAt = 0;
function onPresentWheel(ev: WheelEvent): void {
  if (!present.value) return;
  ev.preventDefault(); // 吞掉滚动、只拿来翻页（放映层铺满全屏、背后本也无处可滚）
  const now = Date.now();
  const dir = wheelFlipDir(ev.deltaY, now, lastPresentWheelAt);
  if (!dir) return; // 门槛没过 / 还在冷却窗口：这记不翻
  lastPresentWheelAt = now;
  if (dir === 'next') presentNext();
  else presentPrev();
}
/** 放映键位：→/↓/空格/PageDown＝下一页；←/↑/PageUp＝上一页；Home/End＝首/末页；Esc＝退出。命中即阻止默认，免页面滚动。 */
function onPresentKey(ev: KeyboardEvent): void {
  if (!present.value) return;
  const k = ev.key;
  if (k === 'Escape') {
    stopPresent();
  } else if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ' || k === 'Spacebar') {
    presentNext();
  } else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') {
    presentPrev();
  } else if (k === 'Home') {
    presentIdx.value = 0;
  } else if (k === 'End') {
    presentIdx.value = Math.max(0, slides.value.length - 1);
  } else {
    return;
  }
  ev.preventDefault();
}
/** 开始放映：从当前选中页起、进全屏放映态，挂上键盘与窗口尺寸监听。 */
function startPresent(): void {
  if (!slides.value.length) return;
  presentIdx.value = Math.min(Math.max(0, sel.value), slides.value.length - 1);
  lastPresentWheelAt = 0; // 新一轮放映：清空滚轮冷却计时，第一记滚轮就即时响应
  syncPresentW();
  present.value = true;
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', onPresentKey);
    window.addEventListener('resize', syncPresentW);
  }
}
/** 退出放映：收起全屏、摘掉监听，并把左侧选中页同步到放映停留的那页（退出后高亮跟手）。 */
function stopPresent(): void {
  if (!present.value) return;
  present.value = false;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onPresentKey);
    window.removeEventListener('resize', syncPresentW);
  }
  sel.value = Math.min(Math.max(0, presentIdx.value), Math.max(0, slides.value.length - 1));
  // 退出放映后把焦点收回面板根：放映用的是全局键盘监听，退出后回到面板作用域的 @keydown，焦点不在面板里方向键 / Ctrl+Z / Ctrl+S 就不冒泡到这
  // ——和「一打开就聚焦」同一道收口，让放映→编辑来回切时键盘始终顺手（与打开即可用是同一个焦点故事的两端）。
  void nextTick(() => rootEl.value?.focus());
}

/** 当前选中页对应的缩略图按钮（缩略图与 slides 一一对应，按 sel 取第 sel 个）；容器没挂好 / 越界时返回 null。 */
function selThumbEl(): HTMLElement | null {
  const btns = railScroll.value?.querySelectorAll<HTMLElement>('.pe-thumb');
  return (btns && btns[sel.value]) || null;
}
/** 把当前选中的缩略图滚进视野（block:'nearest'·已在视野内则不动）——所有「选中页变了」的路径共用，长 deck 也总能看到当前在哪页。 */
function scrollSelThumbIntoView(): void {
  selThumbEl()?.scrollIntoView({ block: 'nearest' });
}
// 选中页一变都把那张缩略图滚进视野：鼠标点选 / 键盘翻页 / 新增·复制·删除·换版式后回选 / 退出放映回选，全走这一处。
// 尤其「新增一页 / 复制此页」在长 deck 末尾插页时，选中了新页却在视野外 = 以为没反应；这里统一收口，一处保证「选中即可见」。
watch(sel, () => void nextTick(scrollSelThumbIntoView));

/**
 * 编辑态键盘快捷键（用户「继续优化在线编辑」）：焦点在编辑器里时，方向键 / PageUp·PageDown / Home·End 走幻灯片、Ctrl/⌘+Z 撤销上一步、
 * Ctrl/⌘+S 另存为——和放映态同款手感，不必一直点鼠标 / 找按钮。**铁律：正在改文字（contenteditable / 输入框）时绝不抢方向键、也绝不抢 Ctrl/⌘+Z**
 * （isEditableTarget 命中就早退、把键留给文字光标与浏览器原生文本撤销）；撤销与「返回上一步」按钮同一道门 canUndo（空栈 / 正忙都不动）。
 * **Ctrl/⌘+S 例外：改文字时也照存**（文本框里没有原生保存·浏览器 Ctrl+S 只会弹「保存网页」纯属打扰），认领掉那个对话框直接触发「另存为」。
 * 只处理焦点在本面板内冒泡上来的键（监听挂在根 <aside> 上，非全局 window），放映态另有自己的键位、未就绪不接管、翻页带修饰键不接管。
 */
function onEditorKey(ev: KeyboardEvent): void {
  // 右键页面菜单开着时按 Esc：先关菜单（并拦下冒泡，别让 Esc 顺带把整个面板也关了）——菜单是「就地临时浮层」，Esc 只收它。
  if (pageMenu.value.open && ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    closePageMenu();
    return;
  }
  if (present.value || loading.value || loadErr.value) return; // 放映有自己的键位；未就绪不接管
  // 撤销 Ctrl/⌘+Z：先于「带修饰键就早退」处理。**只在没在改文字时接管**——光标在 contenteditable / 输入框里时
  // 留给浏览器原生「文本撤销」（绝不抢，否则打字撤不回上一个字）。接管后与「返回上一步」按钮同一道门：canUndo（空栈 / 正忙 busy 都不动）。
  if (isUndoKey(ev)) {
    if (isEditableTarget(ev.target)) return; // 正在改文字：原生文本撤销优先
    ev.preventDefault(); // 认领这次 Ctrl/⌘+Z：别触发浏览器自身的后退/撤销
    if (canUndo.value) undo(); // 无可撤销 / 正忙：按钮本就置灰，这里同样静止不动
    return;
  }
  // 重做 Ctrl+Y / Ctrl/⌘+Shift+Z：撤销的对称件，同样先于「带修饰键就早退」。改文字时同理留给浏览器原生文本重做（绝不抢）。
  if (isRedoKey(ev)) {
    if (isEditableTarget(ev.target)) return; // 正在改文字：原生文本重做优先
    ev.preventDefault();
    if (canRedo.value) redo(); // 无可重做 / 正忙：按钮本就置灰，这里同样静止不动
    return;
  }
  // 保存 Ctrl/⌘+S：认领掉浏览器「保存网页」对话框，直接触发「另存为」。**改文字时也照存**（文本框里没有原生保存·别拦着）；
  // 与「另存为」按钮同一道门：正忙 / 加载中不重复触发（saveEdit 内部还会对「没改动 / 大纲空」友好提示，不会存出空东西）。
  if (isSaveKey(ev)) {
    ev.preventDefault(); // 认领这次 Ctrl/⌘+S：别弹浏览器「保存网页」对话框
    if (!busy.value && !loading.value) saveEdit();
    return;
  }
  // 复制此页 Ctrl/⌘+D：「复制此页」按钮的键盘版（非破坏·可撤销·同一条 duplicateSlide→applyDeckOp 路径）。它是 Ctrl/⌘ 组合，
  // 故必须先于下面「带修饰键就早退」处理。Ctrl/⌘+D 在浏览器里＝「收藏此页」——全屏模态编辑器里收藏没意义，故**无论在不在改文字都
  // preventDefault 掉那个对话框**（和 Ctrl/⌘+S 同理：这组合键没有值得留给文本框的原生用途）。但**只在不改文字时才真复制**——
  // 半截编辑里插一次整页重排会打断输入上下文，故改文字时只吞掉浏览器收藏、不动页（既不弹烦人对话框、也不打断编辑）。
  // 与「复制此页」按钮同一副可用条件：可视化 + 自研 PPT；选中非内容页由 duplicateSlide 内部（selPageIdx<0）兜住原样不动。
  if (isDuplicateKey(ev)) {
    ev.preventDefault(); // 认领这次 Ctrl/⌘+D：别弹浏览器「收藏此页」对话框
    if (isEditableTarget(ev.target)) return; // 正在改文字：只吞收藏、不在半截编辑里插整页复制
    if (mode.value === 'visual' && canRedesign.value && !busy.value) duplicateSlide(); // 与「复制此页」按钮同源：走 applyDeckOp 记撤销+重渲精确回选
    return;
  }
  // 整页上移 / 下移 Alt+↑/↓：「上移 / 下移」按钮的键盘版（非破坏·可撤销·同一条 moveSlide 路径）。它需要 Alt，故必须
  // 先于下面「带修饰键就早退」处理。守两条：①**只在「页面」动作真露出时**才接管（可视化 + 自研 PPT·与按钮同一副可用条件，
  // 按钮没露出键盘也绝不偷偷移页）②正在改文字（isEditableTarget）时不抢——把 Alt+方向键留给文本上下文。到顶/到底/非内容页由
  // moveSlide→applyDeckOp 自身兜住（原样不动），这里只管把意图接到那条已被门禁钉死的路径上。
  const moveIntent = movePageIntentOf(ev);
  if (moveIntent && mode.value === 'visual' && canRedesign.value) {
    if (isEditableTarget(ev.target)) return; // 正在改文字：别抢 Alt+方向键
    ev.preventDefault(); // 认领这次 Alt+↑/↓：别触发浏览器可能的默认行为
    moveSlide(moveIntent); // 与「上移/下移」按钮同源：内部守非内容页/到顶到底、走 applyDeckOp 记撤销+重渲精确回选
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // 让给别的快捷键（复制粘贴等）
  if (isEditableTarget(ev.target)) return; // 正在改文字：方向键留给光标，绝不抢来翻页（铁律）
  const intent = navIntentOf(ev.key);
  if (!intent) return;
  const total = slides.value.length;
  if (!total) return;
  const next = nextSlideIndex(sel.value, total, intent);
  ev.preventDefault(); // 认领了这次按键：别让页面/缩略图容器跟着滚
  if (next === sel.value) return; // 到顶再上 / 到底再下：停在原地
  selectSlide(next); // 选中页变了 → watch(sel) 会把新页滚进视野；键盘翻页再额外把焦点也挪过去、手感连贯
  void nextTick(() => selThumbEl()?.focus());
}

onMounted(() => {
  fetchSource();
  // 一打开就把焦点落到面板根（tabindex=-1·不进 Tab 序列），键盘立刻能用——否则 @keydown 挂在 <aside> 上、
  // 焦点没进面板时方向键 / Ctrl+Z / Ctrl+S 都不冒泡到这，用户按了没反应会以为快捷键坏了（这是模态面板的标准聚焦收口）。
  void nextTick(() => rootEl.value?.focus());
});
onBeforeUnmount(() => {
  if (histTimer) clearTimeout(histTimer);
  if (renderTimer) clearTimeout(renderTimer);
  if (renderAbort) renderAbort.abort();
  if (slideEditBlurTimer) {
    clearTimeout(slideEditBlurTimer);
    slideEditBlurTimer = null;
  }
  if (waitTimer) {
    clearInterval(waitTimer);
    waitTimer = null;
  }
  if (ro) {
    ro.disconnect();
    ro = null;
  }
  // 放映中被卸载：摘掉全屏放映挂的窗口监听（removeEventListener 未挂时是空操作、无害）。
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onPresentKey);
    window.removeEventListener('resize', syncPresentW);
  }
  stopRailAutoScroll(); // 拖拽途中被卸载：停掉 rAF 循环、撤掉 document 级指针追踪，不留悬挂监听
});
// T172 关闭守卫：直接编辑的那几处文字还没另存时，✕ / Esc / 换一份 PPT 三条路都先问一句。
const hasUnsaved = computed(() => unsavedSince.value);
const unsavedWord = computed(() => unsavedNoteText(directEditCount.value, ui));
/** ✕ / Esc / 切换另一份 PPT 的统一出口：有没另存的改动就亮确认条并回报「没让走」，绝不悄悄丢。 */
function requestClose(kind: 'close' | 'switch' = 'close'): boolean {
  if (!hasUnsaved.value) {
    if (kind === 'close') emit('close');
    return true;
  }
  // 正在问「要不要切到另一份」时，别被后来一枚 Esc 改写成「要不要关面板」——
  //   改写了的话点「取消」就不知道该把 doc 退回哪一份，宿主会停在「以为已经换了、画面还是上一份」的错位上。
  if (!(unsavedAsk.value === 'switch' && kind === 'close')) unsavedAsk.value = kind;
  return false;
}
/** 确认条「放弃并关闭 / 放弃并切换」：用户已知情。 */
function guardDiscard(): void {
  const kind = unsavedAsk.value;
  unsavedAsk.value = null;
  unsavedSince.value = false;
  if (kind === 'switch') { ok.value = false; pendingSwitchUrl = ''; void fetchSource(); } // 这才真去取新那份
  else emit('close');
}
/** 确认条「取消」：什么都不丢——切换那路请宿主把 doc 退回画面上正编着的那份（画面本来就没动过）。 */
function guardCancel(): void {
  const wasSwitch = unsavedAsk.value === 'switch';
  unsavedAsk.value = null;
  if (wasSwitch && pendingSwitchUrl) { pendingSwitchUrl = ''; emit('doc-revert'); }
}
/** 确认条「另存为」：走既有统一「另存为」（字节写回或重排另存，由 isByteFaithfulSave 决定）；
 *  **存成了再接着办用户本来那件事**（关面板 / 换那份 PPT）——存完把人停在原地，那次点击等于白点，
 *  切换那路更会卡成「宿主以为已经换了、画面还是上一份」。没存成就什么都不动（genErr 已如实显示、改动还在）。 */
async function guardSave(): Promise<void> {
  const kind = unsavedAsk.value;
  unsavedAsk.value = null;
  await (isByteFaithfulSave.value ? saveDirect() : regenerate()); // 与 saveEdit 同一把尺，只是这里要等它有没有成
  if (unsavedSince.value) { unsavedAsk.value = kind; return; } // 没存成：把条原样放回来（genErr 已如实说明），改动一字不少，用户可重试或改点「放弃」
  if (kind === 'switch') { ok.value = false; pendingSwitchUrl = ''; void fetchSource(); }
  else if (kind === 'close') emit('close');
}
// 未另存改动数实时报给宿主（0＝干净）：首页 Esc 链据它决定这枚 Esc 该不该拦。
watch([hasUnsaved, directEditCount], () => emit('unsaved', hasUnsaved.value ? (directEditCount.value || 1) : 0), { immediate: true });
// 宿主请面板亮出确认条（Esc 命中守卫层时递增一个计数器）——面板自己判脏、自己弹条，判脏尺子只有这一把。
watch([unsavedAsk, genErr], ([ask, error]) => {
  // 手机大纲区可纵向滚动，关闭确认和保存失败原因都要立即进入视野。
  if ((ask || error) && rootEl.value) rootEl.value.scrollTop = 0;
}, { flush: 'post' });
watch(() => props.closeAsk, () => { requestClose('close'); });

// 右键了另一张 PPT 卡（doc 变）：重新取回它的大纲。
// T172：有没另存的改动先问一句——**画面停在原来那份不动**（根本不 fetch），用户点「放弃并切换」才真去取。
let loadedUrl = '';        // 画面上真正载着的那份（fetchSource 首屏定格后记）
let pendingSwitchUrl = ''; // 用户点开、但被守卫拦下还没真切过去的那份
watch(
  () => props.doc.url,
  (u) => {
    if (u === loadedUrl) { pendingSwitchUrl = ''; unsavedAsk.value = null; return; } // 「取消」把 doc 退回来触发的这一轮：什么都不做
    if (!requestClose('switch')) { pendingSwitchUrl = u; return; }                   // 被拦下：不取新那份，画面原样停在旧的
    ok.value = false;
    fetchSource();
  },
);
</script>

<template>
  <aside ref="rootEl" class="pe" tabindex="-1" @keydown="onEditorKey">
    <header class="pe-head" data-drag>
      <div class="pe-primary">
        <div class="pe-title">
          <strong>编辑 PPT</strong>
          <span class="pe-sub">用方向键翻页，选中文字即可修改。</span>
        </div>
        <button
          v-if="!loading && !loadErr && slides.length"
          type="button"
          class="pe-present-btn"
          title="全屏演示播放（→ / 空格 翻页，Esc 退出）"
          @click="startPresent"
        >
          播放
        </button>
        <button v-if="!loading && !loadErr" class="pe-go" type="button" :disabled="busy"
                :title="`${isByteFaithfulSave ? '另存为' : '重新排版并另存为'}（${hotkeyLabel('Mod+S')}）`" :aria-label="saveBtnLabel" @click="saveEdit">
          <span v-if="busy" class="pe-spin"></span>{{ busy ? '另存中' : ok && !hasUnsaved ? '已另存' : isByteFaithfulSave ? '另存为' : '排版另存' }}
        </button>
        <button class="pe-x" type="button" @click="requestClose('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </div>
      <div class="pe-head-right">
        <span v-if="waitKind === 'preview'" class="pe-live"><span class="pe-live-dot"></span>正在刷新预览…</span>
        <div v-if="!loading && !loadErr" class="pe-undo">
          <button type="button" class="pe-undo-btn" :disabled="!canUndo" :title="`撤销上一步操作（${hotkeyLabel('Mod+Z')}）`" @click="undo">撤销</button>
          <button type="button" class="pe-undo-btn" :disabled="!canRedo" :title="`重做刚撤销的一步（${hotkeyLabel('Mod+Y')} 或 ${hotkeyLabel('Mod+Shift+Z')}）`" @click="redo">重做</button>
          <button type="button" class="pe-undo-btn" :disabled="!canRestore" title="还原成刚打开这份 PPT 时的样子" @click="restoreOriginal">还原初始版本</button>
        </div>
        <div v-if="!loading && !loadErr && canVisual && canRedesign" class="pe-modes" role="group" aria-label="编辑方式">
          <button type="button" class="pe-mode" :aria-pressed="mode === 'visual'" :class="{ on: mode === 'visual' }" :disabled="busy" @click="mode = 'visual'">
            逐页编辑
          </button>
          <button type="button" class="pe-mode" :aria-pressed="mode === 'raw'" :class="{ on: mode === 'raw' }" :disabled="busy" @click="mode = 'raw'">
            编辑大纲
          </button>
        </div>
      </div>
    </header>

    <!-- T172 关闭守卫：直接编辑的那几处文字还没另存时，✕ / Esc / 换一份 PPT 三条路都先问一句，绝不悄悄丢 -->
    <CloseGuardBar
      v-if="unsavedAsk"
      class="pe-guard"
      :text="unsavedWord + (unsavedAsk === 'switch' ? '，切换后将丢失这些改动' : '')"
      :primary="unsavedAsk === 'switch' ? '另存并切换' : '另存并关闭'"
      :discard="unsavedAsk === 'switch' ? '放弃并切换' : '放弃并关闭'"
      cancel="取消"
      :busy="busy || loading"
      @primary="guardSave"
      @discard="guardDiscard"
      @cancel="guardCancel"
    />

    <p v-if="genErr" class="pe-err pe-save-error" role="alert">{{ genErr }}</p>
    <div v-if="loading" class="pe-loading">正在打开这份 PPT 来编辑…</div>
    <p v-else-if="loadErr" class="pe-err pe-err-load">{{ loadErr }}</p>

    <div v-else class="pe-body">
      <p v-if="derived" class="pe-derived">
        可在预览中直接修改文字，另存为副本。
      </p>

      <div class="pe-work">
        <!-- 左：真实「最终效果」缩略图竖排 -->
        <div class="pe-rail">
          <div ref="railScroll" class="pe-rail-scroll">
            <button
              v-for="(sld, i) in slides"
              :key="i"
              type="button"
              class="pe-thumb"
              :class="{ on: i === sel, 'is-dragging': i === dragFrom, 'is-drop': i === dragOver }"
              :draggable="canDragThumb(i)"
              @click="selectSlide(i)"
              @contextmenu="openPageMenu(i, $event)"
              @dragstart="onThumbDragStart(i, $event)"
              @dragover="onThumbDragOver(i, $event)"
              @drop="onThumbDrop(i, $event)"
              @dragend="resetThumbDrag"
            >
              <span class="pe-thumb-no">{{ i + 1 }}</span>
              <PptSlideView :page="sld" :page-w="pageW" :page-h="pageH" :width="thumbWidth" />
              <span class="pe-thumb-role">{{ roleLabel(i) }}</span>
            </button>
            <div v-if="!slides.length" class="pe-rail-empty">
              {{ previewing ? '正在生成预览…' : previewErr ? '预览没出来' : '还没有可预览的页面' }}
            </div>
          </div>
          <!-- 右键即得（用户 2026-07-12）：整页增删移不再占一整排按钮，改成右击任意缩略图就地弹出——这行小灰字提示怎么用。 -->
          <button v-if="mode === 'visual' && canRedesign && slides.length" class="pe-page-tools" type="button" @click="openPageMenu(sel, $event)">
            第 {{ sel + 1 }} 页 · 页面操作
          </button>
          <p v-if="mode === 'visual' && canRedesign && slides.length" class="pe-rail-tip">
            右键任意页可<strong>新增 / 上移 / 下移 / 复制 / 删除</strong>，或<strong>拖动内容页缩略图</strong>直接调整顺序
          </p>
        </div>

        <!-- 中：大预览 + 编辑选中的这一页 -->
        <div class="pe-center">
          <div ref="stageWrap" class="pe-stage" :style="{ aspectRatio: slideRatio }">
            <PptSlideView
              v-if="selSlide"
              :page="selSlide"
              :page-w="pageW"
              :page-h="pageH"
              :width="previewWidth"
              :editable="centerEditable"
              :direct-edit="previewIsPristine"
              @edit="onSlideEdit"
              @editing="onSlideEditing"
              @cell-edit="onSlideCellEdit"
            />
            <div v-else class="pe-stage-empty">
              <span v-if="previewing">正在生成预览…</span>
              <span v-else-if="previewErr" class="pe-stage-err">{{ previewErr }}</span>
              <span v-else>选择一页查看预览</span>
            </div>
            <!-- 明显的「正在忙」遮罩（用户 2026-07-10）：换版式 / 另存为要等几秒，就盖在预览正中一眼看到「在处理、不是卡死」。
                 如实计时显示「已等待 N 秒」+ 一条来回滑动的进度条表示在动（时长随页数而变、给不出精确倒计时，故不假装准点数字）。 -->
            <div v-if="waitKind" class="pe-wait" role="status" aria-live="polite">
              <div class="pe-wait-card">
                <span class="pe-wait-spin"></span>
                <div class="pe-wait-tx">
                  <strong>{{ waitKind === 'save' ? '正在另存为新的 PPT…' : '正在刷新预览…' }}</strong>
                  <span class="pe-wait-sub">已等待 {{ waitSecs }} 秒 · 正在为整份 PPT 重新排版，页数越多稍久一点，请稍候</span>
                </div>
                <div class="pe-wait-bar"><i></i></div>
              </div>
            </div>
          </div>

          <!-- 版式选择器上移到大预览正下方（用户 2026-07-11：版式按钮放到预览下方我标注的位置）。
               「版式」二字与类别同一行；每个分类的弹框**向上**弹（用户 2026-07-11「版式下拉框改为上拉框，否则会看不到全部的选项」）：
               按钮在预览下方、往下弹会伸出屏幕底看不全，故往上浮在预览之上、高度封顶内部滚动，一眼看全所有版式。 -->
          <div v-if="canRedesign" class="pe-bottom pe-bottom-top">
            <span class="pe-cats-h">版式</span>
            <template v-if="mode === 'visual' && selPage && !selPage.locked">
              <!-- 自动：默认项，一点即回自动（不进弹框，单列成快捷钮）-->
              <button
                v-if="autoOpt"
                type="button"
                class="pe-cat pe-cat-auto"
                :class="{ on: isPicked(selPage, '') }"
                :title="autoOpt.name"
                @click="pickLayout(selPage, '')"
              >
                <span class="pe-cat-thumb" v-html="thumbSvg('auto')"></span>
                <span class="pe-cat-label">自动</span>
              </button>
              <!-- 每个分类＝一个按钮 + 贴其**正上方**弹出的弹框（右半区的分类靠右对齐，绝不越出面板、绝不横向滑动）-->
              <div v-for="(g, gi) in layoutGroups" :key="g.name" class="pe-cat-wrap">
                <button
                  type="button"
                  class="pe-cat"
                  :class="{ on: !!groupPickName(g), open: openGroup === g.name }"
                  :title="`${g.name}：${g.opts.length} 种版式`"
                  @click="toggleGroup(g.name)"
                >
                  <span class="pe-cat-label">{{ g.name }}</span>
                  <span v-if="groupPickName(g)" class="pe-cat-pick">{{ groupPickName(g) }}</span>
                  <LineIcon class="pe-cat-caret" :class="{ up: openGroup === g.name }" name="up" />
                </button>
                <div
                  v-if="openGroup === g.name && g.opts.length"
                  class="pe-pop"
                  :class="{ right: gi >= layoutGroups.length / 2 }"
                  role="menu"
                >
                  <button
                    v-for="opt in g.opts"
                    :key="opt.id"
                    type="button"
                    class="pe-pop-item"
                    :class="{ on: isPicked(selPage, opt.id) }"
                    :title="opt.name"
                    @click="pickLayout(selPage, opt.id)"
                  >
                    <span class="pe-pop-thumb" v-html="thumbSvg(opt.thumb)"></span>
                    <span class="pe-pop-name">{{ opt.name }}</span>
                  </button>
                </div>
              </div>
              <!-- 点空白处收起弹框 -->
              <div v-if="openGroup" class="pe-pop-backdrop" @click="openGroup = null"></div>
            </template>
            <p v-else-if="mode === 'visual' && selPage && selPage.locked" class="pe-bottom-note">
              这一页带了表格/图表，保持原版式即可（换版式会丢表/图）。
            </p>
            <p v-else-if="mode === 'raw'" class="pe-bottom-note">切到“逐页编辑”可为当前页更换版式。</p>
            <p v-else class="pe-bottom-note">选择内容页可更换版式。封面、目录和结尾统一排版。</p>
          </div>
          <!-- 版式回落如实提示：你挑的版式这页装不下（如 5 段硬选维恩），引擎自动换了个中性版式呈现——
               把这层"所见非所得"如实说清（引擎权威回执），既不让人以为没生效反复点，也不渲染崩坏版面。 -->
          <p v-if="layoutOverrideNote" class="pe-layout-note">⚠ {{ layoutOverrideNote }}</p>

          <div class="pe-edit">
            <!-- 直接改大纲（只有「带源大纲」的 PPT 才能切到这里）：编辑 markdown → 实时重渲 -->
            <template v-if="mode === 'raw'">
              <div class="pe-edit-h">大纲（每页内容）</div>
              <p class="pe-edit-note">`## 页标题`、要点每行一条、可写「版式：…」「小结：…」。改动会实时刷新左侧缩略图与上方预览。</p>
              <textarea
                v-model="markdown"
                class="pe-md"
                spellcheck="false"
                placeholder="## 第一页标题&#10;- 要点一&#10;- 要点二&#10;小结：一句话总结&#10;&#10;## 第二页标题&#10;- …"
                :disabled="busy"
              ></textarea>
            </template>

            <!-- 直读成品·字节级编辑（**所有 PPT** 的默认态·用户 2026-07-11「统一、都能点任意一处直接改·像软翼」）：
                 不出任何表单，任意带 oid 的框（标题/要点/小结、数字卡/目录条/页脚都行）都直接在大预览上点着改，另存为按框写回、分毫不差。 -->
            <template v-else-if="previewIsPristine">
              <div class="pe-edit-h">直接在预览上改</div>
              <p class="pe-edit-note">
                点击文字修改，按回车换行，点空白处完成编辑。
              </p>
              <p v-if="directEditCount" class="pe-edit-note pe-direct-count">已改动 {{ directEditCount }} 处文字，随时可点「另存为」。</p>
              <p v-if="canRedesign" class="pe-edit-note pe-edit-note-sub">
                要增删页面或调整结构，请切换到“编辑大纲”。
              </p>
            </template>

            <!-- 原生图表数据编辑：制作 PPT 出的图表是按数据画的 SVG（点不了改·没法像文字/表格那样 contenteditable），
                 这里给一张「类别 × 系列」数据网格改标题/类型、逐格改数字、增删类别·系列；改完整份按大纲重排回同一套渲染
                 （预览＝导出·分毫不差）。只对「带源大纲」的 PPT 有图表可编辑（外部/老 PPT 无重渲入口·不出这网格）。 -->
            <div v-if="mode !== 'raw' && canRedesign && hasEditableChart" class="pe-charts">
              <div v-for="(ch, ci0) in editableCharts" :key="'chart' + ci0" class="pe-chart-edit">
                <div class="pe-chart-h">
                  <span class="pe-chart-lb">{{ ch.label }}</span>
                  <span class="pe-chart-hint">改标题 / 类型，逐格改数字，可加删类别·系列</span>
                </div>
                <div class="pe-chart-meta">
                  <select
                    class="pe-chart-type"
                    :value="ch.spec.type"
                    :disabled="busy"
                    title="图表类型"
                    @change="ceType(ch, ($event.target as HTMLSelectElement).value)"
                  >
                    <optgroup v-for="g in chartTypeGroups(ch.spec.type)" :key="g.name" :label="g.name">
                      <option v-for="o in g.opts" :key="o.id" :value="o.id">{{ o.name }}</option>
                    </optgroup>
                  </select>
                  <input v-model="ch.spec.title" type="text" class="pe-chart-title" placeholder="图表标题（可留空）" :disabled="busy" />
                </div>
                <div class="pe-chart-grid" :style="{ '--cats': ch.spec.cats.length }">
                  <!-- 表头行：角落占位 ＋ 每个类别（标签输入 + 删该类别）＋ 末尾占位（对齐删系列钮列）。按类别数铺格（1 起、k-1 取真实下标）。 -->
                  <span class="pe-cc-corner" aria-hidden="true"></span>
                  <div v-for="k in ch.spec.cats.length" :key="'cat' + k" class="pe-cc-cat">
                    <input
                      v-model="ch.spec.cats[k - 1]"
                      type="text"
                      class="pe-cc-catin"
                      placeholder="类别"
                      :disabled="busy"
                      @change="ceCleanCat(ch.spec, k - 1)"
                    />
                    <button
                      type="button"
                      class="pe-cc-colx"
                      :disabled="busy || ch.spec.cats.length <= 1"
                      aria-label="删除这一类别" title="删除这一类别"
                      @click="ceDelCat(ch, k - 1)"
                    >✕</button>
                  </div>
                  <span class="pe-cc-corner" aria-hidden="true"></span>
                  <!-- 每个系列一行：系列名 ＋ 各类别数值 ＋ 行尾删系列钮（只剩一系列时禁用） -->
                  <template v-for="(ser, si) in ch.spec.series" :key="'ser' + si">
                    <input
                      v-model="ser[0]"
                      type="text"
                      class="pe-cc-name"
                      placeholder="系列名"
                      :disabled="busy"
                      @change="ceCleanName(ser, si)"
                    />
                    <input
                      v-for="k in ch.spec.cats.length"
                      :key="si + '-' + k"
                      v-model="ser[1][k - 1]"
                      type="text"
                      inputmode="decimal"
                      class="pe-cc-val"
                      :disabled="busy"
                      @change="ceCleanVal(ser[1], k - 1)"
                    />
                    <button
                      type="button"
                      class="pe-cc-rowx"
                      :disabled="busy || ch.spec.series.length <= 1"
                      aria-label="删除这一系列" title="删除这一系列"
                      @click="ceDelSeries(ch, si)"
                    >✕</button>
                  </template>
                </div>
                <div class="pe-chart-ops">
                  <button type="button" :disabled="busy" @click="ceAddCat(ch)">＋ 加一类别</button>
                  <button type="button" :disabled="busy" @click="ceAddSeries(ch)">＋ 加一系列</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 底部动作区（用户 2026-07-11「统一、都能点任意一处直接改·像软翼」）：一份底栏两态自适应——
           · 保真态（previewIsPristine）：只把改过的字按框写回原样式、其余分毫不动 → saveEdit 走字节级另存；重绘背景也在此态
             直接在成品上就地换图（换背景后仍是保真态·不落回重排）。
           · 重排态（做过换版式/换风格/改大纲后）：按当前大纲与风格重排一份新的 → saveEdit 走重新排版另存。
           重绘背景现在**任何** PPT（含外部/老 PPT）选中某页都能点（保真态就地换）；「风格」下拉才只在带源大纲的 PPT 上出现。 -->
      <div class="pe-opts">
        <!-- 「背景重绘」（用户 2026-07-09 起；2026-07-11 起改为在成品上就地换）：选中某一页就能点。
             保真态（previewIsPristine·含外部/老 PPT）＝在这份成品上就地字节级只换这一页的满幅背景图、其余分毫不动；
             带源大纲的 PPT 进了重排态则按大纲重渲一份带新背景的。门槛＝选了页 且（保真态 或 可重设计）。没选页则隐藏。 -->
        <div v-if="selSlide && (previewIsPristine || canRedesign)" class="pe-redraw">
          <button
            type="button"
            class="pe-redraw-btn"
            :disabled="busy || loading || redrawBusy"
            :title="redrawBtnTitle"
            @click="redrawBg"
          >
            <span v-if="redrawBusy" class="pe-spin"></span>
            <LineIcon v-else name="sparkle" />
            <span class="pe-redraw-tx">{{ redrawBtnLabel }}</span>
            <span class="pe-redraw-scope">{{ redrawBtnScope }}</span>
          </button>
          <span v-if="redrawOk" class="pe-redraw-ok">{{ redrawOkText }}</span>
          <span v-else-if="redrawErr" class="pe-redraw-err">{{ redrawErr }}</span>
        </div>
        <!-- 「风格」下拉只对「带源大纲」的 PPT 有意义（换风格会按它把整份重渲排版）：外部/老 PPT 没有重渲入口，不摆这个下拉。 -->
        <template v-if="canRedesign">
          <label class="pe-style" title="留空＝自动按内容定深浅；或从内置主题里选一个风格（浅色系 / 深色系）">
            <span>风格</span>
            <select v-model="style" class="pe-style-in" :disabled="busy">
              <option value="">自动（按内容定深浅）</option>
              <option v-if="styleIsCustom" :value="style">{{ style }}（自定义）</option>
              <optgroup v-for="g in styleGroups" :key="g.name" :label="g.name">
                <option v-for="o in g.opts" :key="o.name" :value="o.name">{{ o.name }}</option>
              </optgroup>
            </select>
          </label>
        </template>
      </div>
      <p class="pe-hint pe-hint-foot">{{ footHint }}</p>

      <p v-if="previewErr" class="pe-err">预览：{{ previewErr }}</p>
      <p v-if="ok && !hasUnsaved && !genErr" class="pe-ok" role="status">已将 PPT 副本添加到对话。</p>
    </div>

    <!-- 演示播放（全屏放映）：Teleport 到 body、盖住整个应用；复用 PptSlideView 铺满，点击/方向键/空格/鼠标滚轮翻页、Esc 退出。
         挂 v-focus-layer：Esc 只退出放映，不会连编辑面板一起关掉。 -->
    <Teleport to="body">
      <div
        v-if="present"
        v-focus-layer="stopPresent"
        class="pe-show"
        role="dialog"
        aria-modal="true"
        aria-label="PPT 演示播放"
        @wheel="onPresentWheel"
      >
        <div class="pe-show-stage" title="点击、按 → / 空格 或滚动鼠标滚轮翻页" @click="presentNext">
          <PptSlideView
            v-if="presentPage"
            :page="presentPage"
            :page-w="pageW"
            :page-h="pageH"
            :width="presentW"
          />
        </div>
        <button
          type="button"
          class="pe-show-nav prev"
          :disabled="presentIdx === 0"
          aria-label="上一页"
          @click.stop="presentPrev"
        >
          ‹
        </button>
        <button
          type="button"
          class="pe-show-nav next"
          :disabled="presentIdx >= slides.length - 1"
          aria-label="下一页"
          @click.stop="presentNext"
        >
          ›
        </button>
        <div class="pe-show-bar" @click.stop>
          <span class="pe-show-no">{{ presentIdx + 1 }} / {{ slides.length }}</span>
          <button type="button" class="pe-show-exit" @click="stopPresent"><LineIcon name="close" /> 退出放映（Esc）</button>
        </div>
      </div>
    </Teleport>

    <!-- 右键缩略图弹出的「页面菜单」（用户 2026-07-12：整页增删移改成右击就地弹出，不再占一整排按钮）。
         ⚠️ 必须 Teleport 到 body：面板根 .pe 带 backdrop-filter，它和 transform 一样会给 position:fixed 子元素另开「包含块」——
         菜单若留在 .pe 内，left/top 会以面板左上角为原点算（右击左侧缩略图，菜单反被推到面板右侧正中间去·用户 2026-07-12 实测）。
         挪到 body 后 position:fixed 才真正相对视口，clampMenuPos(clientX/clientY) 就精确落在鼠标点开处（贴着右击那张缩略图）。
         透明遮罩铺满一层接住「点别处即关」；列哪几项、亮不亮全由 buildPageMenu 纯函数算。 -->
    <Teleport to="body">
      <template v-if="pageMenu.open">
        <div class="pe-pagemenu-mask" @click="closePageMenu" @contextmenu.prevent="closePageMenu"></div>
        <div
          class="pe-pagemenu"
          :style="{ left: pageMenu.x + 'px', top: pageMenu.y + 'px' }"
          @click.stop
          @contextmenu.prevent
        >
          <button
            v-for="it in pageMenuC.items"
            :key="it.action"
            type="button"
            class="pe-pagemenu-item"
            :class="{ 'is-del': it.danger, 'is-active': it.active }"
            :disabled="!it.enabled || busy"
            @click="runPageMenu(it.action)"
          >
            <span class="pe-pagemenu-ic" aria-hidden="true">{{ it.icon }}</span>
            <span class="pe-pagemenu-tx">{{ it.label }}</span>
            <span v-if="it.kbd" class="pe-pagemenu-kbd">{{ hotkeyLabel(it.kbd.replace('Ctrl', 'Mod')) }}</span>
            <span v-if="it.active" class="pe-pagemenu-chk" aria-hidden="true">✓</span>
          </button>
          <p v-if="pageMenuC.note" class="pe-pagemenu-note">{{ pageMenuC.note }}</p>
        </div>
      </template>
    </Teleport>
  </aside>
</template>

<style scoped>
.pe {
  position: fixed;
  top: 0;
  right: 0;
  z-index: 50;
  height: 100vh;
  height: 100dvh;
  width: min(1200px, 94vw);
  display: flex;
  flex-direction: column;
  padding: 14px 20px 14px;
  box-sizing: border-box;
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  color: var(--fg);
}
/* 面板根靠 tabindex=-1 承接键盘（一打开就能用方向键、撤销和保存），它不是可点的控件，不画轮廓。
   里面的按钮和输入框照旧有焦点样式。 */
.pe:focus {
  outline: none;
}
.pe-head {
  /* 切到大纲时预览区先变矮、幻灯片下一帧才跟着缩，这一瞬它会伸到标题栏上来。标题栏要压过幻灯片和「正在忙」遮罩，「另存为」才一直点得到。 */
  position: relative;
  z-index: 7;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
/* T172 关闭守卫条：紧贴标题栏下方（条身样式在共享件 CloseGuardBar 里） */
.pe-guard {
  margin-bottom: 12px;
}
.pe-title strong {
  font-size: 17px;
  font-weight: 600;
  color: var(--fg);
}
.pe-sub {
  display: block;
  font-size: 12px;
  color: var(--fg-dim);
  margin-top: 1px;
}
.pe-primary { display: contents; }
.pe-title { margin-right: auto; }
.pe-head-right {
  order: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.pe-present-btn, .pe-go { order: 2; flex: none; }
@media (max-width: 1200px) { .pe-head .pe-sub { display: none; } }
.pe-live {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--action-ink);
}
.pe-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  animation: pe-pulse 1s ease-in-out infinite;
}
@keyframes pe-pulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}
.pe-undo {
  display: inline-flex;
  gap: 2px;
}
.pe-undo-btn {
  min-height: 32px;
  padding: 4px 10px;
  border: none;
  border-radius: var(--control-radius);
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.pe-undo-btn:not(:disabled):hover {
  background: var(--chip-bg);
}
.pe-undo-btn:disabled {
  cursor: default;
  opacity: 0.4;
}
.pe-modes {
  display: inline-flex;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
  gap: 2px;
}
.pe-mode {
  min-height: 28px;
  padding: 3px 14px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  cursor: pointer;
}
.pe-mode:not(.on):not(:disabled):hover {
  background: color-mix(in srgb, var(--fg) 5%, transparent);
}
.pe-mode.on {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.pe-mode:disabled {
  cursor: default;
  opacity: 0.6;
}
.pe-x {
  order: -1; /* 关闭在左上角，读屏和 Tab 顺序仍排在最后 */
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin-right: 2px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: 14px;
  cursor: pointer;
}
.pe-x :deep(svg) { width: 14px; height: 14px; }
.pe-x:hover {
  color: var(--fg);
  background: var(--chip-hover);
}
.pe-loading {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  color: var(--fg-dim);
}
.pe-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.pe-derived {
  margin: 0;
  padding: 9px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  color: var(--fg);
  font-size: 13px;
  line-height: 1.5;
}
/* —— 三栏工作区 —— */
.pe-work {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 16px;
}
/* 左：缩略图竖排 */
.pe-rail {
  flex: 0 0 190px;
  width: 190px;
  display: flex;
  flex-direction: column;
  min-height: 0;
  gap: 8px;
}
.pe-rail-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 2px 6px 2px 2px;
}
.pe-thumb {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  padding: 5px;
  border-radius: 10px;
  border: 2px solid transparent;
  background: transparent;
  cursor: pointer;
  line-height: 0;
}
.pe-thumb:hover {
  background: var(--chip-bg);
}
.pe-thumb.on {
  border-color: var(--primary-fill);
  background: color-mix(in srgb, var(--primary-fill) 10%, transparent);
}
/* 拖着重排：拖起的那张变淡，落点那张描蓝边，顶上加一道线，看得清松手会落在哪。 */
.pe-thumb.is-dragging {
  opacity: 0.4;
  border-style: dashed;
  border-color: var(--fg-faint);
}
.pe-thumb.is-drop {
  border-color: var(--primary-fill);
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
}
.pe-thumb.is-drop::before {
  content: '';
  position: absolute;
  left: 6px;
  right: 6px;
  top: -6px;
  height: 3px;
  border-radius: 3px;
  background: var(--primary-fill);
  z-index: 3;
}
.pe-thumb-no {
  position: absolute;
  top: 9px;
  right: 9px;
  z-index: 2;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 6px;
  background: var(--material); /* 自带底色，压在什么颜色的幻灯片上都看得清 */
  color: var(--fg);
  font-size: 12px;
  line-height: 18px;
  text-align: center;
}
.pe-thumb-role {
  font-size: 12px;
  line-height: 1.2;
  color: var(--fg-dim);
}
.pe-thumb.on .pe-thumb-role {
  color: var(--action-ink);
}
.pe-rail-empty {
  padding: 20px 8px;
  font-size: 13px;
  color: var(--fg-dim);
  text-align: center;
  line-height: 1.5;
}
/* 中：大预览 + 编辑 */
.pe-center {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.pe-stage {
  position: relative; /* 供「正在忙」遮罩 pe-wait 绝对定位铺满这块预览区 */
  /* 先给版式、编辑和保存操作留出空间，再按可用高度等比缩放幻灯片。 */
  width: 100%;
  flex: 0 1 auto;
  contain: size;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 0;
}
.pe-stage-empty {
  width: 100%;
  max-height: 100%;
  aspect-ratio: 16 / 9;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  color: var(--fg-dim);
  font-size: 14px;
  text-align: center;
  padding: 12px;
  box-sizing: border-box;
}
.pe-stage-err {
  color: var(--danger);
}
.pe-edit {
  flex: 1 0 clamp(100px, 15dvh, 156px);
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 4px 4px;
}
.pe-edit:has(.pe-md) { flex-basis: clamp(172px, 30dvh, 360px); }
.pe-edit-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
}
.pe-edit-note {
  margin: 0;
  font-size: 13px;
  color: var(--fg-dim);
  line-height: 1.55;
}
.pe-md {
  flex: 1;
  min-height: 96px;
  width: 100%;
  padding: 11px 13px;
  box-sizing: border-box;
  border-radius: var(--control-radius);
  border: 1px solid var(--glass-border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 13.5px;
  line-height: 1.6;
  font-family: var(--ui-mono);
  resize: none;
  outline: none;
}
/* 图表数据网格：一张图一张卡片 */
.pe-charts {
  display: flex;
  flex-direction: column;
  gap: 11px;
  margin-top: 6px;
}
.pe-chart-edit {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 13px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.pe-chart-h {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.pe-chart-lb {
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
}
.pe-chart-hint {
  font-size: 12px;
  color: var(--fg-dim);
}
.pe-chart-meta {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.pe-chart-type,
.pe-chart-title,
.pe-cc-catin,
.pe-cc-name,
.pe-cc-val,
.pe-style-in {
  min-width: 0;
  box-sizing: border-box;
  border-radius: var(--control-radius);
  border: 1px solid var(--glass-border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 13px;
  outline: none;
}
:is(.pe-md, .pe-chart-type, .pe-chart-title, .pe-cc-catin, .pe-cc-name, .pe-cc-val, .pe-style-in):focus {
  outline: 2px solid transparent; /* 高对比度模式会抹掉光圈，由它画出停在哪个框 */
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.pe-chart-type {
  flex-shrink: 0;
  padding: 6px 8px;
}
.pe-chart-title {
  flex: 1;
  min-width: 120px;
  padding: 6px 10px;
}
/* 网格：名列 + N 个数值列 + 删钮列（--cats 由模板按类别数注入）。整行平铺、横向不溢出：数值列可挤。 */
.pe-chart-grid {
  display: grid;
  grid-template-columns: minmax(60px, 0.9fr) repeat(var(--cats, 1), minmax(44px, 1fr)) 24px;
  gap: 5px;
  align-items: center;
  padding: 3px; /* 给输入框聚焦时的外圈留位置，不被裁掉 */
  margin: -3px;
  overflow-x: auto;
}
.pe-cc-corner {
  min-width: 0;
}
.pe-cc-cat {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
}
.pe-cc-catin,
.pe-cc-name,
.pe-cc-val {
  width: 100%;
  padding: 5px 7px;
}
.pe-cc-catin,
.pe-cc-name {
  font-weight: 500;
}
.pe-cc-val {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.pe-cc-colx,
.pe-cc-rowx {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--fg-dim);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.pe-cc-colx:hover:not(:disabled),
.pe-cc-rowx:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
}
.pe-cc-colx:disabled,
.pe-cc-rowx:disabled {
  opacity: 0.35;
  cursor: default;
}
.pe-chart-ops {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pe-chart-ops button {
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
.pe-chart-ops button:hover:not(:disabled) {
  background: var(--chip-hover);
}
.pe-chart-ops button:disabled {
  opacity: 0.5;
  cursor: default;
}
/* 版式行：「版式」二字与类别按钮同一行（用户 2026-07-09），放不下就换行，不横向滑动。 */
.pe-bottom {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  padding: 9px 13px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.pe-cats-h {
  flex-shrink: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
  padding-right: 5px;
}
.pe-bottom-note {
  margin: 0;
  font-size: 13px;
  color: var(--fg-dim);
  line-height: 1.5;
}
/* 缩略图底下的小字，让人知道右键和拖动能用 */
.pe-rail-tip {
  flex-shrink: 0;
  margin: 6px 4px 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--fg-dim);
  text-align: center;
}
.pe-rail-tip strong {
  color: var(--fg);
  font-weight: inherit;
}
/* 右键缩略图弹出的页面菜单。透明遮罩铺满一层，接住「点菜单外就关」。 */
.pe-pagemenu-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
}
.pe-pagemenu {
  position: fixed;
  z-index: 61;
  min-width: 200px;
  padding: 5px;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
}
.pe-pagemenu-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 32px;
  padding: 4px 11px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.pe-pagemenu-item.is-active {
  color: var(--action-ink);
  font-weight: 500;
}
.pe-pagemenu-item.is-del {
  color: var(--danger);
}
.pe-pagemenu-item:not(:disabled):is(:hover, :focus-visible) {
  color: #fff;
  background: var(--primary-fill);
  outline: 2px solid transparent; /* 高对比度模式会抹掉蓝底，由它画出停在哪一行 */
  outline-offset: -2px;
}
.pe-pagemenu-item.is-del:not(:disabled):is(:hover, :focus-visible) {
  background: var(--danger-fill);
}
.pe-pagemenu-item:disabled {
  opacity: 0.45;
  cursor: default;
}
.pe-pagemenu-ic {
  flex-shrink: 0;
  width: 16px;
  text-align: center;
  font-size: 13px;
}
.pe-pagemenu-tx {
  flex: 1;
}
.pe-pagemenu-kbd,
.pe-pagemenu-chk {
  flex-shrink: 0;
  font-size: 12px;
}
.pe-pagemenu-item:not(:hover, :focus-visible) .pe-pagemenu-kbd {
  color: var(--fg-dim);
}
.pe-pagemenu-note {
  margin: 5px 10px 0;
  padding: 6px 0 3px;
  border-top: 1px solid var(--line-soft);
  font-size: 12px;
  line-height: 1.5;
  color: var(--fg-dim);
  max-width: 210px;
}
/* 选的版式这页装不下、自动换成别的版式时，说清楚。这是提醒，不是报错。 */
.pe-layout-note {
  margin: 0;
  padding: 8px 12px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-amber);
  background: color-mix(in srgb, var(--warn) 9%, transparent);
  border-radius: var(--control-radius);
}
/* 弹框以各自的分类按钮为准定位，点哪个就在哪个正上方出（用户 2026-07-09） */
.pe-cat-wrap {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
}
.pe-cat {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 32px;
  padding: 4px 13px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.pe-cat:hover,
.pe-cat.open {
  background: var(--chip-hover);
}
.pe-cat.on {
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
  color: var(--action-ink);
}
.pe-cat.on:is(:hover, .open) {
  background: color-mix(in srgb, var(--primary-fill) 20%, transparent);
  color: var(--fg);
}
.pe-cat-auto {
  gap: 6px;
}
.pe-cat-thumb {
  width: 26px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--action-ink);
}
.pe-cat-label {
  white-space: nowrap;
}
.pe-cat-pick {
  max-width: 140px;
  font-size: 12px;
  font-weight: 400;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pe-cat-caret {
  font-size: 11px;
  color: var(--fg-dim);
  transition: transform 0.15s ease;
}
.pe-cat-caret.up {
  transform: rotate(180deg);
}
/* 弹框从分类按钮正上方弹出。按钮在预览下方，往下弹会伸出屏幕底看不全（用户 2026-07-11）。
   右半区的分类靠右对齐，不越出面板。 */
.pe-pop {
  position: absolute;
  left: 0;
  bottom: calc(100% + 10px);
  z-index: 60;
  display: grid;
  grid-template-columns: repeat(4, 88px);
  gap: 4px;
  max-width: calc(100vw - 40px);
  max-height: 320px;
  overflow-y: auto;
  padding: 8px;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  animation: pe-pop-in 0.16s ease;
}
.pe-pop.right {
  left: auto;
  right: 0;
}
@keyframes pe-pop-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
.pe-pop-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 9px 4px;
  border: none;
  border-radius: var(--control-radius);
  background: transparent;
  color: var(--fg-dim);
  cursor: pointer;
}
.pe-pop-item.on {
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
  color: var(--action-ink);
}
.pe-pop-item:is(:hover, :focus-visible) {
  background: var(--primary-fill);
  color: #fff;
  outline: 2px solid transparent; /* 高对比度模式会抹掉蓝底，由它画出停在哪一行 */
  outline-offset: -2px;
}
.pe-pop-thumb {
  width: 48px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pe-pop-name {
  font-size: 12px;
  text-align: center;
  line-height: 1.3;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.pe-pop-item:not(.on, :hover, :focus-visible) .pe-pop-name {
  color: var(--fg);
}
/* 透明全屏遮罩：只用来接住外部点击、收起弹框（在弹框之下、其余之上） */
.pe-pop-backdrop {
  position: fixed;
  inset: 0;
  z-index: 55;
}
/* 选项 / 底部动作 */
.pe-opts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 18px;
  padding: 2px 0;
}
.pe-redraw {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
/* 「背景重绘」要醒目（用户 2026-07-09），又不能和「另存为」抢主次：用浅蓝底胶囊。 */
.pe-redraw-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 5px 7px 5px 16px;
  border: none;
  border-radius: var(--button-radius);
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
  color: var(--action-ink);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.pe-redraw-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--primary-fill) 20%, transparent);
  color: var(--fg);
}
.pe-redraw-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.pe-redraw-tx {
  white-space: nowrap;
}
/* 作用范围（第 N 页 / 封面…）：看清这次背景重绘作用在哪一页 */
.pe-redraw-scope {
  padding: 2px 10px;
  border-radius: 999px;
  background: var(--dialog-surface);
  color: var(--fg);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.pe-redraw-ok {
  font-size: 13px;
  color: var(--ok);
}
.pe-redraw-err {
  font-size: 13px;
  color: var(--danger);
}
.pe-style {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--fg);
}
.pe-style-in {
  width: 190px;
  height: 32px;
  padding: 0 10px;
  cursor: pointer;
}
.pe-err {
  margin: 2px 2px 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--danger);
}
.pe-save-error { margin-bottom: 8px; max-height: 18dvh; overflow: auto; overflow-wrap: anywhere; }
.pe-err-load {
  padding: 0 2px;
}
.pe-ok {
  margin: 2px 2px 0;
  font-size: 13px;
  color: var(--ok);
}
.pe-hint {
  flex: 1;
  font-size: 12px;
  color: var(--fg-dim);
}
/* 操作提示单占一行，排在「背景重绘 / 风格」那一行正下方（用户 2026-07-11）。 */
.pe-hint-foot {
  flex: none;
  margin: 2px 0 0;
  line-height: 1.5;
}
.pe-go,
.pe-present-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 18px;
  border: none;
  border-radius: var(--button-radius);
  font-size: 14px;
  white-space: nowrap;
  cursor: pointer;
}
.pe-go {
  background: var(--primary-fill);
  color: #fff;
  font-weight: 600;
}
.pe-go:not(:disabled):hover {
  background: var(--primary-hover);
}
.pe-go:disabled {
  opacity: 0.55;
  cursor: default;
}
.pe-present-btn {
  background: var(--chip-bg);
  color: var(--fg);
  font-weight: 500;
}
.pe-present-btn:hover {
  background: var(--chip-hover);
}
.pe-spin {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, currentColor 35%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: pe-spin 0.8s linear infinite;
}
@keyframes pe-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 「正在忙」遮罩：换版式、另存为要等几秒，盖在预览正中，看得出在处理、不是卡死（用户 2026-07-10）。
   给不出真百分比，用来回滑动的进度条加已等待秒数，不装作准点。 */
.pe-wait {
  position: absolute;
  inset: 0;
  z-index: 6;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--ui-radius);
  background: var(--overlay-bg);
}
.pe-wait-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 18px 24px;
  min-width: 236px;
  max-width: 82%;
  border-radius: 18px;
  background: var(--submenu-mask);
  box-shadow: var(--menu-shadow);
  text-align: center;
}
.pe-wait-spin {
  width: 26px;
  height: 26px;
  border: 3px solid color-mix(in srgb, var(--primary-fill) 24%, transparent);
  border-top-color: var(--primary-fill);
  border-radius: 50%;
  animation: pe-spin 0.8s linear infinite;
}
.pe-wait-tx {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.pe-wait-tx strong {
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
}
.pe-wait-sub {
  font-size: 12px;
  color: var(--fg-dim);
  line-height: 1.5;
}
.pe-wait-bar {
  width: 100%;
  height: 4px;
  margin-top: 2px;
  border-radius: 999px;
  background: var(--chip-bg);
  overflow: hidden;
}
.pe-wait-bar i {
  display: block;
  width: 38%;
  height: 100%;
  border-radius: 999px;
  background: var(--primary-fill);
  animation: pe-wait-slide 1.15s ease-in-out infinite;
}
@keyframes pe-wait-slide {
  0% {
    transform: translateX(-120%);
  }
  100% {
    transform: translateX(330%);
  }
}

/* —— 全屏放映（Teleport 到 body）。四周固定是黑的，不跟主题，这里的浅字和浅底都按黑底配。 —— */
.pe-show {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #000;
  animation: pe-show-in 0.16s ease;
}
@keyframes pe-show-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
.pe-show-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer; /* 点画面＝下一页 */
  overflow: hidden;
}
.pe-show-nav {
  position: fixed;
  top: 50%;
  transform: translateY(-50%);
  width: 48px;
  height: 48px;
  border: none;
  border-radius: 50%;
  background: rgba(60, 60, 64, 0.72);
  color: #fff;
  font-size: 28px;
  line-height: 1;
  cursor: pointer;
}
.pe-show-nav:hover:not(:disabled) {
  background: rgba(90, 90, 95, 0.85);
}
.pe-show-nav:disabled {
  opacity: 0.22;
  cursor: default;
}
.pe-show-nav.prev {
  left: 22px;
}
.pe-show-nav.next {
  right: 22px;
}
.pe-show-bar {
  position: fixed;
  left: 50%;
  bottom: 20px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 7px 5px 16px;
  border-radius: 999px;
  background: rgba(40, 40, 43, 0.88);
  white-space: nowrap;
}
.pe-show-no {
  color: #fff;
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.pe-show-exit {
  min-height: 30px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.85);
  font-size: 13px;
  cursor: pointer;
  padding: 3px 11px;
}
.pe-show-exit:hover {
  color: #fff;
  background: rgba(255, 255, 255, 0.14);
}
.pe-stage :deep(.ppt-slide) { outline: 1px solid var(--line-soft); box-shadow: 0 2px 14px var(--glass-shadow); }
.pe-thumb :deep(.ppt-slide) { outline: 1px solid var(--line-soft); } /* 白底的页在白面板上也看得出边界 */
.pe-page-tools { display: none; }

@media (max-width: 980px), (max-height: 560px) {
  .pe {
    width: 100%;
    padding: 0 14px max(12px, env(safe-area-inset-bottom));
    scroll-padding-top: 60px;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .pe-stage { flex: none; --thumbnail-size: 96; }
  .pe-edit:has(.pe-md) { flex-basis: auto; }
  .pe-page-tools { display: block; min-height: 40px; padding: 4px 14px; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; border: none; }
  .pe-head { display: contents; }
  .pe-primary {
    position: sticky; top: 0; z-index: 7; flex: none; /* 往下翻时也要压过「正在忙」遮罩 */
    display: flex; align-items: center; gap: 6px;
    padding-block: max(8px, env(safe-area-inset-top)) 8px;
    background: var(--dialog-surface);
  }
  /* 铺满整窗时，左上角要给 Mac 窗口的三个圆按钮让位。 */
  :root[data-shell='mac']:not([data-fullscreen]) .pe-primary { padding-left: calc(var(--traffic) - 14px); }
  .pe-head-right { order: 0; display: grid; grid-template-columns: 1fr; flex: none; margin-bottom: 10px; }
  .pe-head .pe-sub, .pe-rail-tip { display: none; }
  .pe-undo, .pe-modes, .pe-live { grid-column: 1 / -1; }
  .pe-head button { min-height: 40px; }
  .pe-primary .pe-x { width: 40px; height: 40px; }
  .pe-primary :is(.pe-go, .pe-present-btn) { padding-inline: 14px; }
  .pe-undo-btn, .pe-mode { flex: 1; padding-inline: 8px; }
  .pe-body, .pe-work, .pe-center, .pe-edit { flex: none; min-width: 0; gap: 12px; overflow: visible; }
  .pe-work { flex-direction: column; }
  .pe-rail { width: 100%; flex: none; }
  .pe-rail-scroll {
    flex: none;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: 6px;
    overflow: auto;
    max-height: 125px;
    padding: 3px;
  }
  .pe-thumb { justify-self: center; min-width: 0; padding: 4px; }
  .pe-thumb-no { top: 5px; right: 5px; }
  .pe-md { flex: none; font-size: 16px; height: 35dvh; }
  .pe-bottom { padding: 10px; }
  .pe-cat { min-height: 40px; }
  .pe-redraw, .pe-style { min-width: 0; max-width: 100%; }
  .pe-redraw-btn { min-height: 40px; max-width: 100%; }
  .pe-redraw-tx { white-space: normal; }
  .pe-opts { gap: 8px; }
  .pe-style { flex: 1 1 230px; }
  .pe-style-in { flex: 1; width: auto; min-width: 0; height: 40px; }
  .pe-hint-foot { margin-bottom: 8px; }
}
/* 平板宽度够，撤销和编辑方式并成一行。 */
@media (min-width: 560px) and (max-width: 980px), (min-width: 560px) and (max-height: 560px) {
  .pe-head-right { grid-template-columns: auto minmax(0, 1fr); gap: 8px 14px; }
  .pe-undo, .pe-modes { grid-column: auto; }
}
/* 手机上弹框改为贴着整条版式栏铺开，靠单个按钮定位会伸出屏幕。 */
@media (max-width: 560px) {
  .pe-cat-wrap { position: static; }
  .pe-pop, .pe-pop.right {
    left: 0; right: 0; max-width: none;
    grid-template-columns: repeat(auto-fill, minmax(80px, 1fr));
  }
}
@media (max-width: 390px) {
  .pe-title strong { font-size: 15px; }
  .pe-stage { --thumbnail-size: 72; }
  .pe-rail-scroll { grid-template-columns: repeat(3,minmax(0,1fr)); }
}
@media (hover: none) {
  .pe-head button, .pe-cat, .pe-redraw-btn { min-height: 40px; }
  .pe-head .pe-x { width: 40px; height: 40px; }
  .pe-style-in { height: 40px; }
  /* 再小，手机浏览器点一下会放大整页 */
  .pe-md, .pe-style-in, .pe-chart-type, .pe-chart-title, .pe-cc-catin, .pe-cc-name, .pe-cc-val { font-size: 16px; }
  .pe-pagemenu-item { min-height: 40px; }
  .pe-chart-ops button { min-height: 40px; }
  .pe-show-exit { min-height: 40px; }
}
</style>
