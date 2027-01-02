<!-- 消息流（T52 2026-09-03 从 ChatHome.vue 拆出·行为零变化）：整段 main.thread 模板与全部样式逐字节迁入；
     脚本全留父级，绑定经 CHAT_THREAD_CTX 注入（threadEl 模板 ref 同为注入的 Ref 对象，父级滚动逻辑零改动）。 -->
<script setup lang="ts">
import MessageText from './MessageText.vue';
import MessageEditor from './MessageEditor.vue';
import { firstHtmlChange } from '../../utils/workbenchReview';
import { changeCount } from '../../utils/changeLedger';
import { computed, inject, ref, reactive, shallowRef, onBeforeUnmount } from 'vue';
import { wideTableReader } from './wideTable';
import TableReader from './TableReader.vue';
import ModelPreview from './ModelPreview.vue';
import OwlSign from './OwlSign.vue';
import ChatWelcome from './ChatWelcome.vue';
import TaskOutcome from './TaskOutcome.vue';
import { onEnter, onEscape } from '../../utils/panelStack';
import { renderMarkdownCached, stripMarkdownToText, stripThink, extractThinkCached, renderThinkCached } from '../../utils/markdown';
import { onCodeCopyClick, copyText } from '../../utils/clipboard';
import { ICONS } from '../../utils/icons';
import { toolChips, toolRunSummary, toolTargetHint } from '../../utils/toolChips';
import { isAudioDoc, videoFileName, isPptDoc, isModelDoc } from '../../utils/mediaDoc';
import { fmtElapsed, isWaitingStatus } from '../../utils/timedStatus';
import { progressLabel, toolLabel, toolIcon, cleanToolSummary, skillsCountText, skillConfLabel, isHttpUrl, fmtTime, fmtCount, mediaKindText, elapsedText, delegateTotalElapsed, failedFirst, shellOpen, shellFailCount, displayDocs, documentName, hasWorkFailure, needsReview, shouldShowEmptyNote, hasWorkbench, workbenchTitle, workbenchMeta, planFrozenElapsed, effectivePlanStatus, effectivePlanNote } from '../../utils/chatfmt';
import { CHAT_THREAD_CTX } from './ctx';
import { changeGlyph, fileGlyph, sourceGlyph } from './glyphs';
import LineIcon from '../studio/LineIcon.vue';
import WarnSign from './WarnSign.vue';
import { useAuthStore } from '../../stores/auth';
import { groupSources, splitSources } from '../../utils/sources';
import type { ViewMessage } from '../../utils/conversation';
import { visibleMessageRows } from '../../utils/lazyChunk';

defineProps<{ animateWelcome?: boolean }>();
const auth = useAuthStore();
const ctx = inject(CHAT_THREAD_CTX)!;
const {
  FOLD_STEP,
  acceptanceShot,
  answeredChips,
  assetThumb,
  cancelConfirm,
  cancelEditMsg,
  closeFeedbackReason,
  closeWizard,
  confirmRun,
  continueProject,
  copiedIdx,
  copyDeliveryNote,
  copyMsg,
  curStep,
  currentScheduledPreview,
  editingIdx,
  editingText,
  elapsedLabel,
  entered,
  loadingConv,
  exportExcel,
  exportWord,
  exportingIdx,
  feedbackReasonIdx,
  feedbackReasonText,
  foldFrom,
  goRelogin,
  goStep,
  goStepTo,
  hasMarkdownTable,
  canRestartFor,
  hiddenCount,
  imgFailed,
  imgFailReason,
  waitedSeconds,
  imgDisplaySrc,
  lightbox,
  onImgError,
  onImgLoad,
  retryImg,
  imgCutout,
  isGenerating,
  isImageFile,
  loadEarlier,
  messages,
  msgKey,
  onDocContext,
  onThreadScroll,
  openCanvas,
  openChangesOverview,
  openFileDiff,
  openImgMenu,
  openMsgMenu,
  openPptEdit,
  pickOption,
  plansAuto,
  plansCur,
  plansDone,
  plansLeftPct,
  plansLeftText,
  plansStepsCount,
  previewHtml,
  reduceMotionActive,
  rememberFromFeedback,
  restartBackend,
  retryTurn,
  retryVerifyFix,
  fileReadOnlyReason,
  revertFile,
  revertedFiles,
  revertingFiles,
  savingPref,
  schedElapsedLabel,
  sending,
  setFeedback,
  setWizDraft,
  showModels,
  skipStep,
  speakMsg,
  speakingIdx,
  submitCustomStep,
  submitEditMsg,
  submitFeedbackReason,

  ttsSupported,
  verifyFailed,
  wizDraft,
} = ctx;
const visibleMessages = computed(() => visibleMessageRows(messages.value, foldFrom.value));

// —— 以下两族为消息流专属脚本（T52 自 ChatHome 逐字节迁入·闭包引用经上方注入绑定解析）——
// AI 生成的视频在个别机器上会"点了播放没反应、卡在首帧"——绝大多数是那台浏览器的硬件加速/解码出了问题：
// 容器信息能读到（所以显示了时长和首帧），但解码器推不动画面，而且这种卡顿不会抛 error 事件，于是看着像坏了。
// 视频文件本身是好的（后端已落盘、能完整下载）。这里只做一件事——真卡住时给一句人话提示，指向"下载用本地
// 播放器打开 / 关掉硬件加速重试"，别让它变成一个沉默的黑框让人误以为坏了。只加提示、绝不动视频源与后端逻辑。
const stuckVideos = reactive<Record<string, boolean>>({});
const videoStallTimers = new Map<string, ReturnType<typeof setTimeout>>();
function clearVideoStall(url: string) {
  const t = videoStallTimers.get(url);
  if (t) {
    clearTimeout(t);
    videoStallTimers.delete(url);
  }
}
function onVideoPlay(url: string, e: Event) {
  const el = e.target as HTMLVideoElement;
  const from = el.currentTime;
  clearVideoStall(url);
  if (stuckVideos[url]) delete stuckVideos[url];
  // 点了播放后给足 3 秒：若画面完全没往前走（且没被暂停/没放完），判为"这台浏览器解码卡住"，才给提示。
  videoStallTimers.set(
    url,
    setTimeout(() => {
      if (!el.paused && !el.ended && el.currentTime - from < 0.1) stuckVideos[url] = true;
    }, 3000),
  );
}
function onVideoProgress(url: string, e: Event) {
  const el = e.target as HTMLVideoElement;
  if (el.currentTime > 0.1) {
    // 真播起来了 → 撤掉计时器与提示（哪怕之前误判过也自愈）。
    clearVideoStall(url);
    if (stuckVideos[url]) delete stuckVideos[url];
  }
}
function onVideoError(url: string) {
  // 浏览器明确报"解不了这个源"（缺编解码器等）→ 直接给提示。
  clearVideoStall(url);
  stuckVideos[url] = true;
}

const copiedShellKey = ref('');
let shellCopyTimer: ReturnType<typeof setTimeout> | null = null;
function copyShell(r: { cmd: string; out: string; err: string }, key: string) {
  const parts = [`$ ${r.cmd}`];
  if (r.out) parts.push(r.out.trimEnd());
  if (r.err) parts.push(r.err.trimEnd());
  void copyText(parts.join('\n')).then((ok) => {
    if (!ok) return;
    copiedShellKey.value = key;
    if (shellCopyTimer) clearTimeout(shellCopyTimer);
    shellCopyTimer = setTimeout(() => {
      if (copiedShellKey.value === key) copiedShellKey.value = '';
    }, 1500);
  });
}

onBeforeUnmount(() => {
  for (const t of videoStallTimers.values()) clearTimeout(t);
  videoStallTimers.clear();
  if (shellCopyTimer) clearTimeout(shellCopyTimer);
});

// 相邻同名工具合并成「×N」行的 toolChips + ToolChip 已抽到 ../utils/toolChips（同一逻辑只留一处·见文件顶部 import、后端回归门禁真跑钉死）。

// 工具气泡的悬浮说明：用自定义浮层取代浏览器原生 title——原生 title 会被系统截断成两行加省略号，
// 看不全「查看目录」这类很长的结果摘要。这里把完整内容整段显示、需要时还能滚动（用户 2026-06-18）。
const hoverTip = ref<{ text: string; x: number; y: number; above: boolean } | null>(null);
function showTip(e: MouseEvent, text: string) {
  if (!text) {
    hoverTip.value = null;
    return;
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const above = r.bottom > window.innerHeight * 0.55; // 气泡在屏幕下半 → 浮层朝上弹，免被视口底边切掉
  const x = Math.max(8, Math.min(r.left, window.innerWidth - 432));
  hoverTip.value = { text, x, y: above ? r.top - 6 : r.bottom + 6, above };
}
function hideTip() {
  hoverTip.value = null;
}


/** 模块H·依据来源（开发文档 §10.5/§10.6）：把多次 emit 的来源累加进该条消息——后端起始（本地三类 + stats）、引擎运行时（联网 items）。
 *  按 source+ref 去重；stats 取带它的那次（后端那次）。绝不覆盖丢失先到的项（联网来源后到，要并进来不能顶掉本地三类）。 */

/** 「依据来源」分组（记忆 / 知识库[专属+共享] / 技能 / 联网），空组不显示。
 *  分组逻辑（知识库两种来源都归此组·空组隐藏·截断标记透传）已抽到 ../utils/sources（真跑钉死）。
 *  模块H·截断透明（开发文档 §10.2）：显示的==真注入的；truncated 由后端与真注入同一次算出，前端只如实呈现、绝不另算。 */
function groupedSources(m: ViewMessage) {
  return groupSources(m.sources, m.sourceStats);
}
/** 2026-10-19（审查 P1-3）：依据来源只放**本轮检索到的证据**；长期记忆是人设与画像、每轮都注入，单列一行折叠。 */
/**
 * 2026-10-19（审查 P1-4）：**收尾未收口的安全网**（显示层，不改数据）。
 * 病根：任务已交付、消息也不再生成，但计划里仍留着 doing/pending——后端本该在收尾时落 unchecked，
 *   实测有一条路径没落上，于是步骤卡永远转圈、时间一直涨。
 * 这里只把「已结束的消息里还挂着的 doing/pending」按终态显示（未完成·需核对）：
 *   不动 done/failed/skip；生成中一律原样；后端哪天修好收口，这里自然不再触发。
 */
/** 显示层兜底：逻辑在 utils/chatfmt（纯函数·单测钉住），这里只负责把「是否生成中」喂进去。 */
function effStatus(st: { status: string }, i: number): string {
  return effectivePlanStatus(st.status, isGenerating(i));
}
function effNote(st: { status: string; note?: string }, i: number): string {
  return effectivePlanNote(st.status, st.note, isGenerating(i));
}
function retrievalGroups(m: ViewMessage) {
  return groupedSources(m).filter((g) => g.key !== 'mem');
}
function retrievalCount(m: ViewMessage) {
  return splitSources(m.sources).retrieval.length;
}
function memoryItems(m: ViewMessage) {
  return splitSources(m.sources).memory;
}
/** 列表一行预览用：去 Markdown 记号、折成干净一行、再截断——预览是给人看的，不该露出 # * ` > | 这些机器记号（铁律5c）。
 *  去记号统一走 utils/markdown 的 stripMarkdownToText（含表格 |---| 处理），与知识库片段共用一套口径。 */
/**
 * 生成中正文的「可见字数」——只数剥掉 <think>…</think> 思考过程后、真正渲染给用户看的那部分文字。
 *
 * 铁律（修用户 2026-06-27 实测 bug）：生成中计数**绝不能用 content.length 原始长度**。推理模型会先吐
 * 一大段 <think> 思考（产品按 stripThink 对用户隐藏、不渲染成正文），原始长度会把这段隐藏内容也算进去，
 * 于是出现「气泡只显示『已写 4211 字』却没有正文」的假象（正文其实还没开始、模型还在思考）。
 * 故按"渲染口径"只数可见正文：思考阶段可见为 0 → 不显示计数、改由打字指示显示「思考中…」；正文一开始
 * 流出来，可见字数才开始涨、用户一边生成一边看正文 + 实时字数。
 *
 * 性能：1 条记忆化——同一帧里 v-if 判定与数字显示复用同一次计算；且只有"正在生成那一条"会调到它
 * （模板里都用 isGenerating(i)/sending&&末条 短路在前），绝不在整列每条消息上每帧重算。
 */
let _visKey = '';
let _visVal = 0;
function visibleLen(text: string): number {
  if (!text) return 0;
  if (text === _visKey) return _visVal;
  _visKey = text;
  _visVal = stripThink(text).length;
  return _visVal;
}
/**
 * 「深度思考」展示（用户 2026-06-27：思考过程要让用户看见、别干等）。
 * 抽取与渲染都走 markdown 里的有界缓存：旧消息命中缓存 O(1)，只有正在生成那条每帧重算一次。
 */
function thinkInfo(text: string): { think: string; open: boolean } {
  return extractThinkCached(text || '');
}
function renderThink(text: string): string {
  return renderThinkCached(text);
}
// 旧记录只待核对时显示待核对的步数，实际执行失败仍直接展开。
function workExpanded(m: ViewMessage, i: number) {
  return m.workbenchOpen ?? (isGenerating(i) || hasWorkFailure(m));
}
/**
 * 思考卡片是否展开：用户点过就听用户（m.thinkOpen）；没点过按阶段给默认——
 * 正在思考（生成中且还没出正文）默认展开、让人实时看；正文一开始/已完成默认收起、保持清爽、随时可点开回看。
 */
function thinkExpanded(m: ViewMessage, i: number): boolean {
  if (m.thinkOpen !== undefined) return m.thinkOpen;
  return isGenerating(i) && !visibleLen(m.content);
}
function toggleThink(m: ViewMessage, i: number): void {
  m.thinkOpen = !thinkExpanded(m, i);
}
/**
 * 思考流式时让思考框自动滚到底，最新一行始终可见——但**只在"用户本来就贴着底部"时**跟随。
 * 用户中途上滑回看更早的思考时绝不把他强行拽回底部（与主消息列表 scrollToBottom 同一口径、同 80px 容差·体验第一）：
 * 原实现每来一段思考就无条件拽回底部，和这里"不抢用户手动翻看"的承诺打架——上滑想读早一点的思考会被反复弹回。
 * 故在新内容补进 DOM 之前（beforeUpdate）先记下用户是否还贴着底部，补完（updated）只有"本来在底部"才跟随。
 * 仅「正在思考」(binding.value=true) 时生效，思考结束/正文阶段不抢滚动。
 */
const vThinkScroll = {
  mounted(el: HTMLElement, binding: { value: boolean }) {
    if (binding.value) el.scrollTop = el.scrollHeight; // 首次出现：直接停在最新一行
  },
  beforeUpdate(el: HTMLElement & { _thinkStick?: boolean }, binding: { value: boolean }) {
    // 新思考补进 DOM 之前，按旧高度量一次：用户此刻是否还贴着底部（容差 80px，与主列表 atBottom 完全一致）
    el._thinkStick = binding.value && el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  },
  updated(el: HTMLElement & { _thinkStick?: boolean }, binding: { value: boolean }) {
    if (binding.value && el._thinkStick) el.scrollTop = el.scrollHeight; // 只有"本来在底部"才跟随；上滑回看不打扰
  },
};
/**
 * 已完成正文的「可读字数」——剥掉 # * ` > | 等排版记号、去空白后的长度，更接近用户眼里真正的字数
 * （与列表预览同一口径 stripMarkdownToText），方便对照"是否够我要的篇幅"。
 *
 * 有界 LRU 缓存：已完成、内容稳定的消息算一次即命中（之后复渲染 O(1)），绝不无限涨内存。
 * 铁律：只对「已完成」的消息调它；正在生成那条改用 content.length（O(1)）实时显示，
 * 绝不在流式里每帧 stripMarkdownToText 整段重算——那正是 streamingText 攒帧要躲开的 O(n²) 热路径。
 */
const readableLenCache = new Map<string, number>();
const READABLE_LEN_CACHE_MAX = 300;
function readableLen(text: string): number {
  if (!text) return 0;
  const hit = readableLenCache.get(text);
  if (hit !== undefined) {
    readableLenCache.delete(text);
    readableLenCache.set(text, hit); // 移到末尾＝最近使用
    return hit;
  }
  const n = stripMarkdownToText(text).replace(/\s+/g, '').length;
  readableLenCache.set(text, n);
  if (readableLenCache.size > READABLE_LEN_CACHE_MAX) {
    const oldest = readableLenCache.keys().next().value; // 插入序首个＝最久未用
    if (oldest !== undefined) readableLenCache.delete(oldest);
  }
  return n;
}

const openTable = shallowRef<HTMLTableElement>();
const vWideTable = wideTableReader(table => {
  openTable.value = table;
});
</script>

<template>
    <main v-if="entered" :ref="ctx.threadEl" class="thread" @scroll.passive="onThreadScroll">
      <div v-if="loadingConv" class="thread-loading">正在打开这条对话…</div>
      <div v-else-if="!messages.length" class="thread-empty">
        <ChatWelcome compact :animate="animateWelcome" />
      </div>
      <div v-else class="thread-inner">
        <!-- 只为已展开的消息创建节点，i 仍是整段会话中的下标。 -->
        <button v-if="hiddenCount > 0" class="fold-more" type="button" @click="loadEarlier">
          ↑ 加载更早的 {{ Math.min(hiddenCount, FOLD_STEP) }} 条（还有 {{ hiddenCount }} 条未展开）
        </button>
        <div
          v-for="{ m, i } in visibleMessages"
          :key="msgKey(m)"
          class="msg"
          :data-turn="i"
          :class="m.role"
          @contextmenu="openMsgMenu($event, i)"
        >
          <div v-if="m.role === 'user'" class="bubble user" :class="{ editing: editingIdx === i }">
            <div v-if="m.images && m.images.length" class="img-grid">
              <button
                v-for="(src, j) in m.images"
                :key="j"
                type="button"
                class="img-card"
                :class="{ 'is-failed': imgFailed[src] }"
                :title="imgFailed[src] ? '点击重试' : '点击放大'"
                @click="imgFailed[src] ? retryImg(src) : (lightbox = src)"
              >
                <img
                  v-if="!imgFailed[src]"
                  :src="imgDisplaySrc(src)"
                  alt="图片"
                  loading="lazy"
                  @error="onImgError(src)"
                  @load="onImgLoad(src)"
                />
                <span v-else class="img-failed">
                  <span class="img-failed-ic">!</span>
                  <span class="img-failed-tip">{{ imgFailReason[src] ? '图片暂时无法加载（' + imgFailReason[src] + '）' : '图片暂时无法加载' }}</span>
                  <span class="img-failed-retry">点此重试</span>
                </span>
              </button>
            </div>
            <div v-if="m.files && m.files.length" class="file-list">
              <div v-for="(f, j) in m.files" :key="j" class="file-chip-msg" :title="f.name">
                <span class="glyph" aria-hidden="true" v-html="fileGlyph(f.mime, f.name)"></span>
                <span class="file-chip-name">{{ f.name }}</span>
              </div>
            </div>
            <MessageEditor v-if="editingIdx === i" v-model="editingText" :has-following="i < messages.length - 1"
              @cancel="cancelEditMsg" @submit="submitEditMsg" />
            <MessageText v-if="m.content" v-show="editingIdx !== i" :text="m.content" @reading="ctx.pauseAutoScroll"><span v-if="m.steer" class="steer-tag">补充</span></MessageText>
            <div v-if="m.steer && editingIdx !== i" class="steer-ack">已送达，将在下一步处理</div>
          </div>
          <div
            v-else
            class="bubble ai"
            :class="{ generating: isGenerating(i), 'gen-pulse': isGenerating(i) }"
          >
            <div class="assistant-line">
              <OwlSign /> OwlAgent
              <time v-if="m.at" :title="fmtTime(m.at)">{{ fmtTime(m.at).slice(11, 16) }}</time>
              <!-- ★ 首响耗时（other-1-26）：后端一直在记但界面没展示——补到页脚（实测口径：从发出到第一条正文出现） -->
              <span
                v-if="m.firstDeltaMs != null && m.firstDeltaMs >= 0"
                class="msg-ttft"
                title="首响：从发出到第一条回复正文出现的耗时（含排队）"
              >首响 {{ (m.firstDeltaMs / 1000).toFixed(1) }} 秒</span>
              <span v-if="m.replyModel && auth.can('models')" class="reply-model" :class="{ 'is-backup': m.replyModel.fallback }">
                <span v-if="m.replyModel.fallback" class="reply-mode">备用模型</span>
                <bdi>{{ m.replyModel.model }}</bdi>
                <span v-if="m.replyModel.provider" class="reply-provider"><bdi>{{ m.replyModel.provider }}</bdi></span>
              </span>
              <span v-if="m.coding" class="reply-mode" @mouseenter="showTip($event, m.coding.signal || '已切换到编程模式')" @mouseleave="hideTip">编程模式</span>
              <span v-if="m.minimal" class="reply-mode minimal-badge" @mouseenter="showTip($event, '仅带最近 8 轮对话，不自动加载技能、记忆和知识库。')" @mouseleave="hideTip">极简</span>
              <span v-if="m.stoppedByUser" class="reply-mode stopped-badge" title="回复已手动停止，内容可能不完整">已停止</span>
            </div>
            <!-- 等待首个响应时，通用思考提示位于本卡片顶部；思考内容、正文或具体进度到达后由对应区域接替。 -->
            <div
              v-if="
                isGenerating(i) &&
                (!m.status || isWaitingStatus(m.status)) &&
                !m.pending &&
                !(m.images && m.images.length) &&
                !(m.tools && m.tools.length) &&
                !visibleLen(m.content) &&
                !thinkInfo(m.content).think &&
                !thinkInfo(m.content).open
              "
              class="typing"
            >
              <span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>
              <span class="typing-word">思考中…</span>
              <span v-if="waitedSeconds(m) >= 3" class="typing-wait">已等 {{ waitedSeconds(m) }} 秒</span>
              <button
                v-if="waitedSeconds(m) >= 20"
                type="button"
                class="typing-slow"
                title="模型响应偏慢：可继续等，或换个更快的模型"
                @click.stop="showModels = true"
              >模型响应较慢 · 换个模型</button>
            </div>
            <div class="run-notes">
              <div v-if="hasWorkbench(m)" class="workbench">
                <div class="workbench-head-row">
                  <button type="button" class="workbench-head" :title="workbenchTitle(m)" :aria-expanded="workExpanded(m, i)" @click="m.workbenchOpen = !workExpanded(m, i)">
                    <span v-if="hasWorkFailure(m)" class="review-flag">需检查</span>
                    <span class="workbench-meta" :class="{ pending: needsReview(m, isGenerating(i)) && !hasWorkFailure(m) }">{{ workbenchMeta(m, isGenerating(i)) || workbenchTitle(m) }}</span>
                    <span class="plan-caret" aria-hidden="true"></span>
                  </button>
                  <button v-if="firstHtmlChange(m)" class="plan-preview wb-act" type="button" @click.stop="previewHtml(firstHtmlChange(m))" aria-label="预览本任务网页" title="预览本任务网页">▶</button>
                  <button v-if="changeCount(m)" class="plan-preview wb-act" type="button" @click.stop="openChangesOverview(m)" aria-label="查看本任务改动" title="查看本任务改动">⇄</button>
                </div>
                <div v-if="workExpanded(m, i)" class="workbench-body">
                  <div v-if="m.codingSummary || m.codingPlan?.length || m.codingVerify?.cmd" class="plan-badge">
                    <div v-if="m.codingPlan?.length" class="plan-head">
                      <span class="plan-title">{{ m.codingPlanKind === 'office' ? '任务计划' : '编程计划' }} · {{ m.codingPlan.length }} 步</span>
                      <span v-if="isGenerating(i)" class="img-spinner think-spin"></span>
                      <span v-else-if="planFrozenElapsed(m)" class="plan-ended">{{ needsReview(m) ? '起止间隔' : '用时' }} {{ planFrozenElapsed(m) }}</span>
                    </div>
                    <div class="plan-body">
                      <div
                        v-for="(st, si) in m.codingPlan"
                        :key="si"
                        class="plan-step task-step"
                        :class="effStatus(st, i)"
                      >
                        <span class="plan-status">
                          <span v-if="effStatus(st, i) === 'doing'" class="img-spinner tool-spin"></span>
                          <span v-else-if="effStatus(st, i) === 'done'">✓</span>
                          <span v-else-if="effStatus(st, i) === 'failed'">×</span>
                          <span v-else-if="effStatus(st, i) === 'skip'">–</span>
                          <span v-else-if="effStatus(st, i) === 'unchecked'" aria-label="需核对">!</span>
                          <span v-else>○</span>
                        </span>
                        <span class="plan-text">{{ st.text }}</span>
                        <span v-if="effStatus(st, i) === 'doing' && st.doing_since" class="plan-elapsed">{{ elapsedText(st.doing_since) }}</span>
                        <span v-if="effNote(st, i)" class="plan-note">{{ effNote(st, i) }}</span>
                      </div>
                      <!-- ② 验证证据（2026-07-30）：真跑过的命令与成败钉在步骤卡上——跑没跑、跑了什么，一眼看见 -->
                      <div v-if="m.codingVerify?.cmd?.trim()" class="plan-verify" :class="m.codingVerify.ok ? 'ok' : 'bad'">
                        {{ m.codingVerify.ok ? '✔' : '✘' }} 验证：{{ m.codingVerify.cmd }}（{{ m.codingVerify.ok ? '通过' : '未通过' }}）
                      </div>
                      <!-- ① 完成总结卡（2026-07-31）：全部步骤有终态时一行收口——不用翻卡片找结论 -->
                      <div v-if="m.codingSummary" class="plan-summary">
                        <TaskOutcome :task="m" />
                        <span v-if="m.codingSummary.media">素材 {{ mediaKindText(m.codingSummary.mediaByKind, m.codingSummary.media) }}</span>
                        <button
                          v-if="firstHtmlChange(m)"
                          class="plan-preview"
                          type="button"
                          @click.stop="previewHtml(firstHtmlChange(m))"
                          title="在内置浏览器里真打开这个网页（预览刚做完的项目）"
                        >▶ 预览</button>
                        <button
                          v-if="changeCount(m)"
                          class="plan-preview"
                          type="button"
                          @click.stop="openChangesOverview(m)"
                          title="本次改动的全部文件：逐个对比、批量还原"
                        >⇄ 改动总览</button>
                        <button
                          v-if="canRestartFor(m) && i === messages.length - 1 && !sending"
                          class="plan-preview"
                          type="button"
                          @click.stop="restartBackend"
                          title="改了 OwlAgent 自身代码——一键重启后端让改动生效（仅管理员）"
                        >↻ 重启后端生效</button>
                        <button
                          v-if="verifyFailed(m) && i === messages.length - 1 && !sending"
                          class="plan-preview"
                          type="button"
                          @click.stop="retryVerifyFix(m)"
                          title="核对当前任务，修复已确认的问题并重新验证"
                        >↺ 重试验证并修复</button>
                        <button
                          class="plan-preview"
                          type="button"
                          @click.stop="copyDeliveryNote(m)"
                          title="复制任务状态、改动文件和验证结果"
                        >复制交付说明</button>
                        <button
                          v-if="firstHtmlChange(m)"
                          class="plan-preview"
                          type="button"
                          @click.stop="acceptanceShot(firstHtmlChange(m))"
                          title="真打开项目首页并截图——亲眼验收"
                        >验收截图</button>
                        <button
                          class="plan-preview"
                          type="button"
                          v-if="i === messages.length - 1 && !sending"
                          @click.stop="continueProject(m)"
                          title="接着上次继续做（断点续做）"
                        >▶ 继续完善</button>
                      </div>
                    </div>
                  </div>
                  <!-- ★ 子代理编排·子任务进度（2026-08-15）：delegate_task 派出的子任务及实时状态 -->
                  <div v-if="m.delegateProgress && m.delegateProgress.length" class="plan-badge">
                    <div class="plan-head">
                      <span class="glyph" aria-hidden="true" v-html="ICONS.group"></span>
                      <span class="plan-title">{{ m.delegateKind === 'code' ? '编程子代理' : '子代理' }}并行 · {{ m.delegateProgress.filter(t => t.status !== 'doing').length }}/{{ m.delegateProgress.length }} 个子任务</span>
                      <span v-if="delegateTotalElapsed(m)" class="plan-note">总耗时 {{ delegateTotalElapsed(m) }}</span>
                      <span v-if="m.delegateProgress.some(t => t.status === 'doing')" class="img-spinner think-spin"></span>
                    </div>
                    <div class="plan-body">
                      <div
                        v-for="(t, ti) in m.delegateProgress"
                        :key="ti"
                        class="plan-step"
                        :class="t.status"
                      >
                        <span class="plan-status">
                          <span v-if="t.status === 'doing'" class="img-spinner tool-spin"></span>
                          <span v-else-if="t.status === 'done'">✓</span>
                          <span v-else-if="t.status === 'failed'">×</span>
                          <span v-else>○</span>
                        </span>
                        <span class="plan-text">{{ t.title }}</span>
                        <span v-if="t.note" class="plan-note">{{ t.note }}</span>
                        <span v-if="typeof t.elapsed === 'number'" class="plan-note">用时 {{ fmtElapsed(t.elapsed * 1000) }}</span>
                      </div>
                    </div>
                  </div>
                  <!-- ★ 编程工作台·文件改动：本轮写/改/复制/删过哪些文件，看得见 -->
                  <div v-if="m.filesChanged && m.filesChanged.length" class="plan-badge">
                    <div class="plan-head">
                      <span class="glyph" aria-hidden="true" v-html="ICONS.edit"></span>
                      <span class="plan-title">文件改动 · {{ m.filesChanged.length }}<template v-if="changeCount(m) > m.filesChanged.length"> 条明细（含其他产物共 {{ changeCount(m) }} 个文件）</template></span>
                      <button
                        v-if="changeCount(m) > 1"
                        class="plan-overview"
                        type="button"
                        @click.stop="openChangesOverview(m)"
                        title="查看这条任务的文件，勾选后可批量还原"
                      >
                        本任务 {{ changeCount(m) }} 处 · 总览
                      </button>
                    </div>
                    <div class="plan-body">
                      <div v-for="(f, fi) in m.filesChanged" :key="fi" class="plan-step">
                        <img v-if="isImageFile(f.path) && assetThumb(f.path)" :src="assetThumb(f.path)" class="asset-thumb" alt="" />
                        <span class="plan-status"><span class="glyph" aria-hidden="true" v-html="changeGlyph(f.op)"></span></span>
                        <span class="plan-text">{{ f.path }}</span>
                        <button
                          v-if="f.op !== 'delete' && /\.html?$/i.test(f.path)"
                          class="plan-preview"
                          type="button"
                          @click.stop="previewHtml(f.path)"
                          title="在内置浏览器里打开这个网页"
                        >
                          ▶ 预览
                        </button>
                        <button
                          v-if="isImageFile(f.path)"
                          class="plan-preview"
                          type="button"
                          @click.stop="previewHtml(f.path)"
                          title="在内置浏览器里看这张图" aria-label="在内置浏览器里看这张图"
                        >
                          <span class="glyph" aria-hidden="true" v-html="ICONS.image"></span>
                        </button>
                        <button
                          v-if="f.backup"
                          class="plan-diff"
                          type="button"
                          @click.stop="openFileDiff(f.path, f.backup, m)"
                          title="查看这次改动的前后对比（红=删/绿=增/灰=未改）"
                        >
                          ⇄ 对比
                        </button>
                        <span v-if="f.backup && fileReadOnlyReason(m, f.path, f.backup)" class="plan-ended">
                          {{ fileReadOnlyReason(m, f.path, f.backup) }}
                        </span>
                        <button
                          v-else-if="f.backup"
                          class="plan-revert"
                          type="button"
                          :disabled="revertingFiles.has(f.path)"
                          @click.stop="revertFile(f.path, f.backup, m)"
                          :title="revertingFiles.has(f.path) ? '还原中…' : '把覆盖前备份恢复回原文件（一键撤销这次改动）'"
                        >
                          {{ revertingFiles.has(f.path) ? '还原中…' : (revertedFiles.has(f.path) ? '✓ 已还原' : '↩ 还原') }}
                        </button>
                      </div>
                    </div>
                  </div>
                  <!-- ★ 终端可见化（用户 2026-07-31）：本轮真执行过的命令，命令+退出码+输出直接摆出来。
                       2026-09-26（用户：云端「终端 · 13 条命令挤在一起看不清了」）：一条命令一行——失败的排前、默认展开并带一句人话说明，
                       成功的默认收起、点那一行展开；整块不再压进 240px 的小滚动框（框里再套输出框就看不清了）。 -->
                  <details v-if="m.shellRuns?.length" class="plan-badge command-log" :open="!!shellFailCount(m.shellRuns)">
                    <summary>已运行 {{ m.shellRuns.length }} 条命令<span v-if="shellFailCount(m.shellRuns)" class="review-flag"> · {{ shellFailCount(m.shellRuns) }} 条失败</span></summary>
                    <div class="shell-list">
                      <div v-for="(r, ri) in failedFirst(m.shellRuns)" :key="ri" class="shell-card" :class="{ failed: r.code !== 0, open: shellOpen(r) }">
                        <button type="button" class="shell-cmd" :aria-expanded="shellOpen(r)" @click="r.open = !shellOpen(r)">
                          <span class="shell-dollar">$</span>
                          <span class="shell-cmd-text">{{ r.cmd }}</span>
                          <span class="shell-copy" role="button" tabindex="0" title="复制命令与输出" @click.stop="copyShell(r, i + '-' + ri)" @keydown.enter.stop.prevent="copyShell(r, i + '-' + ri)">{{ copiedShellKey === (i + '-' + ri) ? '✓ 已复制' : '复制' }}</span>
                          <span class="shell-code" :class="r.code === 0 ? 'ok' : 'bad'">{{ r.code === 0 ? '✓ 成功' : '✘ 退出码 ' + r.code }}</span>
                          <span v-if="r.out || r.err || r.saved" class="shell-caret" aria-hidden="true"></span>
                        </button>
                        <div v-if="r.hint" class="shell-hint">{{ r.hint }}</div>
                        <template v-if="shellOpen(r)">
                          <pre v-if="r.out" class="shell-out">{{ r.out }}</pre>
                          <pre v-if="r.err" class="shell-out err">{{ r.err }}</pre>
                          <div v-if="r.saved" class="shell-saved">完整输出已存：{{ r.saved }}</div>
                        </template>
                      </div>
                    </div>
                  </details>
                </div>
              </div>
              <div v-if="m.skills && m.skills.length" class="skills-badge">
                <button type="button" class="skills-head" :aria-expanded="m.skillsOpen ?? isGenerating(i)" @click="m.skillsOpen = !(m.skillsOpen ?? isGenerating(i))">
                  <span class="skills-title">技能 · {{ skillsCountText(m.skills) }}</span>
                </button>
                <div v-if="m.skillsOpen ?? isGenerating(i)" class="skills-body">
                  <span
                    v-for="(sk, si) in m.skills"
                    :key="si"
                    class="skills-chip"
                    :class="['conf-' + (sk.confidence || 'medium'), { 'name-only': sk.nameOnly }]"
                    @mouseenter="showTip($event, (skillConfLabel(sk.confidence) ? '置信度：' + skillConfLabel(sk.confidence) + '。' : '') + (sk.reason ? '为什么触发了它：' + sk.reason : sk.name))"
                    @mouseleave="hideTip"
                    ><span v-if="skillConfLabel(sk.confidence)" class="skills-conf">{{ skillConfLabel(sk.confidence) }}</span>{{ sk.name }}<span v-if="sk.nameOnly" class="skills-nameonly">只列名字</span></span
                  >
                </div>
              </div>
              <div v-if="m.tools?.length" class="tool-list">
                <button class="tool-collapsed" type="button" :aria-expanded="m.toolsOpen ?? isGenerating(i)"
                        @click="m.toolsOpen = !(m.toolsOpen ?? isGenerating(i))">
                  <span class="tool-name">运行过程 · {{ m.tools.length }} 步</span>
                  <span v-if="isGenerating(i)" class="img-spinner tool-spin"></span>
                </button>
                <div
                  v-if="m.toolsOpen ?? isGenerating(i)"
                  class="tool-expanded-body"
                >
                  <!-- 长串汇总（用户 2026-07-31「341 步翻不到头」）：>20 步时顶部一行按类型汇总，明细仍全列 -->
                  <div v-if="toolRunSummary(m.tools, toolLabel)" class="tool-summary-line">
                    {{ toolRunSummary(m.tools, toolLabel) }}
                  </div>
                  <div
                    v-for="(tl, k) in toolChips(m.tools)"
                    :key="k"
                    class="tool-line"
                    :class="{ running: !tl.done }"
                    @mouseenter="showTip($event, toolLabel(tl.name) + (toolTargetHint(tl.name, tl.args) ? ' · ' + toolTargetHint(tl.name, tl.args) : '') + (tl.dryRun ? '（试运行·未扣费）' : '') + (tl.summary ? ' — ' + cleanToolSummary(tl.summary) : ''))"
                    @mouseleave="hideTip"
                  >
                    <span class="tool-ic" aria-hidden="true" v-html="toolIcon(tl.name)"></span>
                    <span class="tool-name">{{ toolLabel(tl.name) }}{{ tl.count > 1 ? ' ×' + tl.count : '' }}{{ tl.done ? '' : '…' }}</span>
                    <span v-if="toolTargetHint(tl.name, tl.args)" class="tool-arg">{{ toolTargetHint(tl.name, tl.args) }}</span>
                    <span v-if="tl.dryRun" class="tool-dry">试运行·未扣费</span>
                    <span v-if="tl.summary" class="tool-sum">— {{ cleanToolSummary(tl.summary) }}</span>
                    <span v-if="!tl.done" class="img-spinner tool-spin"></span>
                  </div>
                </div>
              </div>
              <!-- 深度思考过程（推理模型先想后写）：思考时实时滚动给用户看、别让人对着空气泡干等；
                   正文一开始默认收起、保持清爽，标题随时可点开回看。思考内容由 extractThink 从原文抽出（与隐藏正文的 stripThink 互补）。 -->
              <div
                v-if="thinkInfo(m.content).think || (isGenerating(i) && thinkInfo(m.content).open)"
                class="think-panel"
              >
                <button type="button" class="think-head" :aria-expanded="thinkExpanded(m, i)" @click="toggleThink(m, i)">
                  <span class="think-title">{{
                    isGenerating(i) && !visibleLen(m.content) ? '正在思考…' : '思考过程'
                  }}</span>
                  <span v-if="isGenerating(i) && !visibleLen(m.content)" class="img-spinner think-spin"></span>
                </button>
                <div
                  v-if="thinkExpanded(m, i) && thinkInfo(m.content).think"
                  class="think-body"
                  v-think-scroll="isGenerating(i) && thinkInfo(m.content).open"
                  v-html="renderThink(thinkInfo(m.content).think)"
                ></div>
              </div>
            </div>
            <!-- 正文：生成中那条要等"出现可见正文"才显示，避免思考阶段渲染出一个空的 .md 占位（visibleLen 仅对生成中那条算） -->
            <div
              v-if="m.content && (!isGenerating(i) || visibleLen(m.content))"
              class="md"
              v-wide-table="isGenerating(i) ? '' : m.content"
              v-html="renderMarkdownCached(m.content)"
              @click="onCodeCopyClick"
            ></div>
            <!-- 长正文流式时的"写了多少"进度感（图片生成有「已用时」，正文也该有）。短答(<120字)不显示，免打扰；
                 只数剥掉 <think> 后真正可见的正文（visibleLen），绝不把隐藏的思考算进去——否则会"只显示字数没正文"。 -->
            <div v-if="isGenerating(i) && visibleLen(m.content) >= 120" class="gen-count">
              <span class="gen-count-dot"></span>已写 {{ fmtCount(visibleLen(m.content)) }} 字…
            </div>
            <div v-if="(m.status && !isWaitingStatus(m.status)) || m.pending" class="img-pending">
              <span class="img-spinner"></span> {{ m.status ? progressLabel(m.status) : '正在生成图片…'
              }}<span v-if="elapsedLabel(m)" class="status-elapsed"> · 已用时 {{ elapsedLabel(m) }}</span>
            </div>
            <div v-if="m.images && m.images.length" class="img-grid">
              <button
                v-for="(src, j) in m.images"
                :key="j"
                type="button"
                class="img-card"
                :class="{ 'is-failed': imgFailed[src] }"
                :title="imgFailed[src] ? '点击重试' : '点击放大 · 右键在画布上标注改图'"
                @click="imgFailed[src] ? retryImg(src) : (lightbox = src)"
                @contextmenu.stop.prevent="!imgFailed[src] && openImgMenu($event, src)"
              >
                <img
                  v-if="!imgFailed[src]"
                  :src="imgDisplaySrc(src)"
                  alt="生成的图片"
                  :loading="i === messages.length - 1 ? 'eager' : 'lazy'"
                  @error="onImgError(src)"
                  @load="onImgLoad(src)"
                />
                <!-- 悬停快捷钮（2026-08-15 可发现性）：画布改图/抠图不再只藏在右键——悬停即见、一点即用 -->
                <span v-if="!imgFailed[src]" class="img-quick" @click.stop>
                  <span class="img-quick-btn" title="在画布上标注改图" @click.stop="openCanvas(src)"><span class="glyph" aria-hidden="true" v-html="ICONS.edit"></span>改图</span>
                  <span class="img-quick-btn" title="抠出主体（透明背景）" @click.stop="imgCutout(src)"><span class="glyph" aria-hidden="true" v-html="ICONS.scissors"></span>抠图</span>
                </span>
                <span v-else class="img-failed">
                  <span class="img-failed-ic">!</span>
                  <span class="img-failed-tip">{{ imgFailReason[src] ? '图片暂时无法加载（' + imgFailReason[src] + '）' : '图片暂时无法加载' }}</span>
                  <span class="img-failed-retry">点此重试</span>
                </span>
              </button>
            </div>
            <!-- AI 生成的视频（make_video）：内联播放器 + 显眼的下载按钮（和音频/文档卡片一致，别只藏在原生 ⋮ 菜单里） -->
            <div v-if="m.videos && m.videos.length" class="video-grid">
              <div v-for="(vsrc, vj) in m.videos" :key="vj" class="video-card-wrap">
                <video
                  class="video-card"
                  :src="vsrc"
                  controls
                  preload="none"
                  playsinline
                  @play="onVideoPlay(vsrc, $event)"
                  @timeupdate="onVideoProgress(vsrc, $event)"
                  @error="onVideoError(vsrc)"
                ></video>
                <a
                  class="video-card-dl"
                  :href="vsrc"
                  :download="videoFileName(vsrc)"
                  :title="'下载 ' + videoFileName(vsrc)"
                  >⬇ 下载视频</a
                >
                <div v-if="stuckVideos[vsrc]" class="video-stuck-hint">
                  这台浏览器没能把视频播起来（多半是浏览器"硬件加速/解码"的问题，视频本身是好的）。可点上方"⬇
                  下载视频"用电脑自带播放器打开；或到浏览器设置里关闭"使用硬件加速"后刷新页面重试。
                </div>
              </div>
            </div>
            <!-- AI 直接生成的可下载文档（Word 等交付物）：点卡片即下载（中文友好文件名） -->
            <div v-if="m.docs && m.docs.length" class="doc-cards">
              <template v-for="(doc, di) in displayDocs(m)" :key="di">
                <!-- 音频交付物（生成的音乐/歌曲/语音）：内联播放器，可直接在对话里播放 + 下载 -->
                <div v-if="isAudioDoc(doc)" class="audio-card">
                  <div class="audio-card-head">
                    <span class="audio-card-ic" aria-hidden="true" v-html="ICONS.audio"></span>
                    <span class="audio-card-name">{{ documentName(doc) }}</span>
                    <a
                      class="audio-card-dl"
                      :href="doc.url"
                      :download="documentName(doc)"
                      :title="'下载 ' + documentName(doc)"
                      >⬇ 下载</a
                    >
                  </div>
                  <audio class="audio-card-player" :src="doc.url" controls preload="metadata"></audio>
                  <span
                    v-if="doc.savedPath"
                    class="audio-card-saved"
                    :title="doc.savedPath"
                    >✓ 已保存到：{{ doc.savedPath }}</span
                  >
                </div>
                <div v-else-if="isModelDoc(doc)" :key="doc.url" class="doc-card model-card">
                  <span class="doc-card-ic" aria-hidden="true" v-html="ICONS.models"></span>
                  <span class="doc-card-col">
                    <span class="doc-card-name">{{ documentName(doc) }}</span>
                    <span class="doc-card-hint" :class="{ saved: doc.savedPath }">{{ doc.savedPath ? '已保存到 ' + doc.savedPath : 'GLB · 三维模型' }}</span>
                  </span>
                  <ModelPreview :url="doc.url" :name="documentName(doc)" :reduce-motion="reduceMotionActive" />
                  <a class="doc-card-dl" :href="doc.url" :download="documentName(doc)" :aria-label="'下载 ' + documentName(doc)" title="下载模型" v-html="ICONS.download"></a>
                </div>
                <!-- 其余可下载文档（Word/PDF/Excel 等）：点卡片即下载；PPT 额外支持「右键在线编辑」（改大纲重渲染回到对话里） -->
                <a
                  v-else
                  class="doc-card"
                  :class="{ 'is-ppt': isPptDoc(doc) }"
                  :href="doc.url"
                  :download="documentName(doc)"
                  :title="
                    isPptDoc(doc)
                      ? '点击下载 · 右键在线编辑（改大纲重新生成）'
                      : '下载 ' + documentName(doc)
                  "
                  @contextmenu="onDocContext($event, doc)"
                >
                  <span class="doc-card-ic" aria-hidden="true" v-html="ICONS.files"></span>
                  <span class="doc-card-col">
                    <span class="doc-card-name" :title="documentName(doc)">{{ documentName(doc) }}</span>
                    <span class="doc-card-hint" :class="{ saved: doc.savedPath }" :title="doc.savedPath || ''">{{
                      doc.savedPath
                        ? '已保存到 ' + doc.savedPath
                        : isPptDoc(doc)
                          ? '点击下载 · 右键在线编辑'
                          : doc.ext ? doc.ext.toUpperCase() + ' · 下载文件' : '下载文件'
                    }}</span>
                  </span>
                  <!-- PPT 在线编辑可见入口（2026-08-15 可发现性）：不再只藏在右键——点卡片下载、点这个钮直接改大纲重新生成 -->
                  <span v-if="isPptDoc(doc)" class="doc-edit-btn" title="在线编辑：改大纲重新生成这份 PPT" @click.stop.prevent="openPptEdit(doc)">编辑</span>
                  <span class="doc-card-dl" aria-hidden="true" v-html="ICONS.download"></span>
                </a>
              </template>
            </div>
            <!-- 篇18 §7.2 / 篇19：AI 提议一步"需确认"的动作（run_command 命令 / operate_computer 真点击打字）→ 确认卡片（点「确认执行」即回"确认"放行；灾难级/敏感落点已被引擎直接拒、不会到这） -->
            <div v-if="m.confirm" class="confirm-card">
              <div class="confirm-head"><WarnSign />{{ m.confirm.title || '需要你确认' }}</div>
              <code class="confirm-cmd">{{ m.confirm.command || m.confirm.human }}</code>
              <div v-if="m.confirm.risk" class="confirm-risk">{{ m.confirm.risk }}</div>
              <div class="confirm-acts">
                <button type="button" class="confirm-ok" @click="confirmRun(m)">确认执行</button>
                <button type="button" class="confirm-cancel" @click="cancelConfirm(m)">取消</button>
              </div>
            </div>
            <!-- 已结束但这条是空的（非生成中）→ 老实说明，别让人误以为还在执行 -->
            <div
              v-if="shouldShowEmptyNote(m, isGenerating(i))"
              class="empty-note"
            >
              <span>此回复没有可显示的内容（若这里原本是生成的图片，可能是早前的图片记录已丢失）。</span>
              <button class="retry-btn" type="button" :disabled="sending" @click="retryTurn(m)">↻ 重新生成</button>
            </div>
            <div v-if="m.error" class="err-actions">
              <!-- 本产品登录过期：给「请重新登录」一键跳登录（点「重试」也没用、得先登录），其余错误照旧给可用的「重试」。 -->
              <button
                v-if="m.authExpired"
                class="retry-btn relogin-btn"
                type="button"
                @click="goRelogin()"
              >
                请重新登录
              </button>
              <!-- 还没配模型：重试也是死路（没模型可调）——给「去配置模型」直达按钮，配完回来点重试即可 -->
              <button
                v-else-if="m.noModel"
                class="retry-btn relogin-btn"
                type="button"
                @click="showModels = true"
              >
                去配置模型
              </button>
              <button v-else class="retry-btn" type="button" :disabled="sending" @click="retryTurn(m)">
                ↻ 重试
              </button>
              <details v-if="m.errorDetail" class="err-detail">
                <summary>查看详情</summary>
                <div class="err-detail-body">{{ m.errorDetail }}</div>
              </details>
            </div>
            <!-- ★ 方案选择向导（2026-08-17 多步形态·用户截图定稿）：编号选项+自定义+跳过+上一步/下一步+✕按推荐执行 -->
            <div v-if="m.plans && !plansDone(m)" class="plans-card">
              <div class="wiz-head">
                <span class="plans-q">{{ curStep(m).question || '这个任务有几种做法，选一个：' }}</span>
                <span v-if="plansStepsCount(m) > 1" class="wiz-nav">
                  <button type="button" :disabled="plansCur(m) <= 0" @click="goStep(m, -1)" aria-label="上一步" title="上一步">‹</button>
                  <span class="wiz-of">{{ plansCur(m) + 1 }} / {{ plansStepsCount(m) }}</span>
                  <button type="button" :disabled="plansCur(m) >= plansStepsCount(m) - 1" @click="goStep(m, 1)" aria-label="下一步" title="下一步">›</button>
                </span>
                <button type="button" class="wiz-x" aria-label="按推荐方案直接执行" title="不等了·未答的按推荐补齐直接执行" @click="closeWizard(m)" v-html="ICONS.close"></button>
              </div>
              <!-- 已答步骤回执条（多步且前面有答案才显示）：点 chip 直接跳回那步改 -->
              <div v-if="plansStepsCount(m) > 1 && answeredChips(m).length" class="wiz-chips">
                <button
                  v-for="c in answeredChips(m)"
                  :key="c.idx"
                  type="button"
                  class="wiz-chip"
                  :title="'回到第 ' + (c.idx + 1) + ' 步改选'"
                  @click="goStepTo(m, c.idx)"
                >{{ ['①','②','③','④'][c.idx] }} {{ c.answer }}</button>
              </div>
              <Transition name="wizfade" mode="out-in">
                <div :key="plansCur(m)" class="plans-grid">
                  <button
                    v-for="(pl, pi) in curStep(m).items"
                    :key="pi"
                    type="button"
                    class="plans-item"
                    :class="{ chosen: curStep(m).answer === pl.title, rec: pi === curStep(m).recommended }"
                    @click="pickOption(m, pi)"
                  >
                    <span class="wiz-num">{{ pi + 1 }}</span>
                    <span class="wiz-item-main">
                      <span class="plans-title">{{ pl.title }}<span v-if="pi === curStep(m).recommended" class="plans-rec">推荐</span></span>
                      <span class="plans-detail">{{ pl.detail }}</span>
                    </span>
                    <span v-if="curStep(m).answer === pl.title" class="wiz-check">✓</span>
                  </button>
                </div>
              </Transition>
              <div class="plans-custom">
                <input :value="wizDraft(m)" type="text" placeholder="或自己写一句要怎么做…" maxlength="200" @input="setWizDraft(m, ($event.target as HTMLInputElement).value)" @keydown.enter="onEnter($event, () => submitCustomStep(m))" />
                <button type="button" @click="submitCustomStep(m)">按我的来</button>
                <button type="button" class="wiz-skip" title="这一步不挑、跳过" @click="skipStep(m)">跳过</button>
              </div>
              <div class="wiz-foot">
                <span class="dim wiz-hint">{{ plansLeftText(m) }}没选完，系统自动按推荐补齐执行（有点选/输入会重新计时）</span>
                <span class="wiz-timer"><i :style="{ width: plansLeftPct(m) + '%' }"></i></span>
              </div>
            </div>
            <div v-else-if="m.plans && plansDone(m)" class="plans-done">✓ {{ plansDone(m) }}{{ plansAuto(m) ? '（超时未选完·按推荐补齐）' : '' }}</div>
            <!-- ★ 模块H·依据来源（开发文档 §10.5/§10.6）：本轮回答所依据的检索来源，分组折叠（记忆/知识库/技能/联网），
                 让"凭什么这么说"看得见、可核对。默认折叠不打扰；本地无召回也无联网时整块不显示（不在闲聊里堆"无来源"噪声）。 -->
            <div v-if="!isGenerating(i) && m.sources && m.sources.length" class="src-panel">
              <!-- 2026-10-19（审查 P1-3）：有检索才叫「依据来源」；只有长期记忆时明说「本轮没有检索外部资料」，
                   记忆单独折叠成一行——数字不再被 18 条人设记忆撑大，用户能一眼判断这答到底查没查。 -->
              <button v-if="retrievalCount(m)" type="button" class="src-head" :aria-expanded="!!m.sourcesOpen" @click="m.sourcesOpen = !m.sourcesOpen">
                引用来源 · {{ retrievalCount(m) }}
              </button>
              <div v-else class="src-none">本轮没有检索外部资料</div>
              <div v-if="m.sourcesOpen && retrievalCount(m)" class="src-body">
                <div v-for="g in retrievalGroups(m)" :key="g.key" class="src-group">
                  <div class="src-group-head">
                    <span class="glyph" aria-hidden="true" v-html="sourceGlyph(g.key)"></span>{{ g.label }} · {{ g.items.length
                    }}<span
                      v-if="g.truncated"
                      class="src-more"
                      title="本轮因注入预算所限，这类里还有与你问题相关的内容未全部纳入模型；可把问题问得更聚焦，或在对应面板精简些无关条目。"
                      >· 还有更多未全部纳入</span
                    >
                  </div>
                  <ul class="src-list">
                    <li v-for="(it, k) in g.items" :key="k" class="src-item">
                      <a
                        v-if="(g.key === 'web' || g.key === 'dataset') && isHttpUrl(it.ref)"
                        class="src-link"
                        :href="it.ref"
                        target="_blank"
                        rel="noopener noreferrer"
                        :title="it.ref"
                        >{{ it.title || it.ref }}</a
                      >
                      <span v-else class="src-ref" :title="it.ref"
                        >{{ it.ref
                        }}<span v-if="it.source === 'kb-shared'" class="src-shared">· 共享标准库</span
                        ><span v-if="it.note" class="src-shared" :title="'这条记忆的时效：' + it.note">· {{ it.note }}</span></span
                      >
                    </li>
                  </ul>
                </div>
              </div>
              <!-- 长期记忆：每轮都注入的人设与画像，单独折叠成一行（默认收起，不占「依据来源」的数） -->
              <details v-if="memoryItems(m).length" class="src-mem">
                <summary>长期记忆 · {{ memoryItems(m).length }}</summary>
                <ul class="src-list">
                  <li v-for="(it, k) in memoryItems(m)" :key="k" class="src-item">
                    <span class="src-ref" :title="it.ref"
                      >{{ it.ref
                      }}<span v-if="it.note" class="src-shared" :title="'这条记忆的时效：' + it.note">· {{ it.note }}</span></span
                    >
                  </li>
                </ul>
              </details>
            </div>
            <!-- 生成中若正被自动朗读：单独给一个「停止朗读」钮（下方按钮排要等生成完才出现，没有它中途就静不下来）；生成继续不受影响 -->
            <div v-if="isGenerating(i) && speakingIdx === i" class="msg-foot">
              <button class="msg-copy speaking" type="button" title="停止朗读（生成继续）" @click="speakMsg(m, i)">■ 停止朗读</button>
            </div>
            <div
              v-if="
                !isGenerating(i) &&
                (m.content ||
                  (m.images && m.images.length) ||
                  (m.videos && m.videos.length) ||
                  (m.docs && m.docs.length))
              "
              class="msg-foot"
            >
              <!-- 复制：只在有「文字或图片」可复制时才显示——纯视频/纯音频/纯文档消息无可复制内容，不放空按钮 -->
              <button
                v-if="m.content || (m.images && m.images.length)"
                class="msg-copy"
                type="button"
                :aria-label="copiedIdx === i ? '已复制' : '复制'"
                :title="copiedIdx === i ? '已复制' : '复制此回复（含图片）'"
                @click="copyMsg(m, i)"
              >
                <span class="ic" aria-hidden="true" v-html="ICONS.copy"></span>
                  <span v-if="copiedIdx === i">已复制</span>
              </button>
              <!-- 朗读（模块20 语音TTS·v1 浏览器内置嗓音）：把这条回复念出来；无该能力时按钮不显示 -->
              <button
                v-if="ttsSupported && m.content && m.content.trim()"
                class="msg-copy"
                :class="{ speaking: speakingIdx === i }"
                type="button"
                :aria-label="speakingIdx === i ? '停止朗读' : '朗读'"
                :title="speakingIdx === i ? '停止朗读' : '朗读这条回复'"
                @click="speakMsg(m, i)"
              >
                <span class="ic" aria-hidden="true" v-html="ICONS.voice"></span>
                  <span v-if="speakingIdx === i">停止朗读</span>
              </button>
              <!-- 下载为 Word：把这条整理好的回复存成可双击打开的 .docx（导出用 Word 不用 md，篇18/铁律5c） -->
              <button
                v-if="m.content && m.content.trim()"
                class="msg-copy msg-export"
                type="button"
                :disabled="exportingIdx === i"
                aria-label="下载 Word 文档"
                title="把这条整理结果下载成 Word 文档"
                @click="exportWord(m, i)"
              >
                <span class="ic" aria-hidden="true" v-html="ICONS.download"></span>
                  {{ exportingIdx === i ? '生成中…' : 'Word' }}
              </button>
              <!-- 下载为 Excel：回复里有表格时才显示——表格内容导成 Excel 才是真表格（可计算/可编辑），导成 Word 只是文字表 -->
              <button
                v-if="m.content && m.content.trim() && hasMarkdownTable(m)"
                class="msg-copy msg-export"
                type="button"
                :disabled="exportingIdx === i"
                aria-label="下载 Excel 表格"
                title="把这条回复里的表格下载成 Excel 表格"
                @click="exportExcel(m, i)"
              >
                <span class="ic" aria-hidden="true" v-html="ICONS.download"></span>
                  {{ exportingIdx === i ? '生成中…' : 'Excel' }}
              </button>
              <!-- 重新生成：只对"最新一条已完成回复"开放（重做最后一轮，安全；不动历史中段） -->
              <button
                v-if="i === messages.length - 1 && !sending"
                class="msg-regen"
                type="button"
                aria-label="重新生成" title="重新生成"
                @click="retryTurn(m)"
              >
                <span class="ic" aria-hidden="true" v-html="ICONS.refresh"></span>
              </button>
              <!-- 赞/踩反馈（13 篇五·显式反馈）：低摩擦采集"这条答得好不好"，可选附一句原因；随消息持久化 -->
              <button
                class="msg-fb"
                :class="{ active: m.feedback?.rating === 'up' }"
                type="button"
                title="有帮助"
                aria-label="有帮助"
                @click="setFeedback(m, i, 'up')"
              >
                <span class="ic" v-html="ICONS.thumbUp"></span>
              </button>
              <button
                class="msg-fb down"
                :class="{ active: m.feedback?.rating === 'down' }"
                type="button"
                title="不满意"
                aria-label="不满意"
                @click="setFeedback(m, i, 'down')"
              >
                <span class="ic" v-html="ICONS.thumbDown"></span>
              </button>
              <!-- 篇幅参考：较长回复给个字数（已去排版记号），方便对照"是否够我要的篇幅"；短回复不显示、保持清爽 -->
              <span
                v-if="m.content && readableLen(m.content) >= 400"
                class="msg-len"
                title="这条回复的大致字数（已去掉 # * | 等排版记号，更接近真实字数）"
              >{{ fmtCount(readableLen(m.content)) }} 字</span>
            </div>
            <!-- 踩之后的"说说原因（可选）"：一句话即可，回车/完成保存；不填也已记下这一踩 -->
            <div v-if="feedbackReasonIdx === i" class="msg-fb-reason">
              <input
                v-model="feedbackReasonText"
                class="msg-fb-input"
                type="text"
                maxlength="200"
                placeholder="可选：哪里不满意？一句话帮我改进…"
                @keydown.enter="onEnter($event, () => submitFeedbackReason(m))"
                @keydown.esc="onEscape($event, closeFeedbackReason)"
              />
              <button class="msg-fb-done" type="button" @click="submitFeedbackReason(m)">完成</button>
              <!-- 让反馈真正驱动改进：一键把这点存成长期偏好，下次自动照做（透明、可在「我的记忆」改删） -->
              <button
                v-if="feedbackReasonText.trim()"
                class="msg-fb-learn"
                type="button"
                :disabled="savingPref"
                title="把这点存进「我的记忆 · 偏好」，我以后都照着改"
                @click="rememberFromFeedback(m)"
              >
                <template v-if="savingPref">记住中…</template><template v-else><LineIcon name="bulb" /> 记住并改进</template>
              </button>
            </div>
          </div>
        </div>
        <!-- 定时任务·瞬态旁观浮层（用户 2026-07-05「包括定时任务也是一样的看到 AI 干活过程」）：
             另一端（定时任务到点）在本账号里替你干活时，这条对话顶上淡淡飘一句「AI 正在处理…」＋实时过程预览。
             纯瞬态、不入库；干完由收件箱把权威结果补进对话，这条自动撤下。两边都还能继续打字。 -->
        <div v-if="currentScheduledPreview" class="sched-preview" :class="{ 'no-motion': reduceMotionActive }">
          <div class="sched-preview-head">
            <span class="sched-dot"></span>
            <span class="sched-title">{{ currentScheduledPreview.status || 'AI 正在处理…' }}</span>
            <span v-if="schedElapsedLabel" class="status-elapsed">· 已用时 {{ schedElapsedLabel }}</span>
            <span class="sched-tag">定时任务</span>
          </div>
          <div v-if="currentScheduledPreview.tools.length" class="sched-tools">
            <span
              v-for="(tl, ti) in currentScheduledPreview.tools"
              :key="ti"
              class="tool-chip sched-tool"
              :class="{ running: !tl.done }"
            >
              <span class="tool-ic" aria-hidden="true" v-html="toolIcon(tl.name)"></span>
              <span class="tool-name">{{ toolLabel(tl.name) }}{{ tl.done ? '' : '…' }}</span>
            </span>
          </div>
          <div v-if="currentScheduledPreview.text" class="sched-text">{{ currentScheduledPreview.text }}</div>
        </div>
      </div>
    </main>
    <TableReader v-if="openTable" :table="openTable" @close="openTable = undefined" />
    <Teleport to="body">
      <div
        v-if="hoverTip"
        class="tool-tip-pop"
        :class="{ above: hoverTip.above }"
        :style="{ left: hoverTip.x + 'px', top: hoverTip.y + 'px' }"
      >
        {{ hoverTip.text }}
      </div>
    </Teleport>
</template>

<style scoped>
/* 以下样式从 ChatHome.vue 逐字节迁入（T52）——主体类只出现在消息流里的规则。共享类（首屏与消息流同时用）已上移全局 chat-messages.css。 */
/* T171（2026-09-04）补迁 T52 漏下的 9 组状态修饰规则：tool-tip-pop / tool-tip-pop.above / plans-item.rec|chosen / wizfade-* /
   doc-card-hint.saved / tool-line.running / plan-step.doing|done|failed|unchecked / shell-card.failed；
   并补回拆分时被逗号分组拆丢的 .wizfade-enter-active / .tool-line .tool-ic / .sched-preview.no-motion / .doc-card:hover .doc-edit-btn 四条。
   位置一律按拆分前 ChatHome 里的相对顺序摆，别挪——同特异度规则靠先后定胜负。 */
/* 进入对话页后、空对话的内联问候（输入框仍常驻底部，不跳回首屏） */
.thread-empty{
  margin-top: var(--thread-gap-top);
  min-height: calc(100% - var(--thread-gap-top));
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 16px clamp(14px, 3vw, 24px) 2vh;
}
/* —— 对话流 —— */
.thread{
  margin-inline: var(--rail) var(--inspector);
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0; /* 关键：在固定高的 .home 内允许收缩，让本区自己滚动；否则内容超高会撑破 .home 由顶层滚动把顶栏带走 */
  overflow-y: auto;
  --thread-gap-top: 24px;
  padding: 0 0 16px;
  /* 关键对齐修复（用户 2026-06-11）：内容列 margin:0 auto 居中，若滚动条只占右侧会把内容整体挤左 ~半个滚动条宽，
     导致 AI 回复比下方输入框偏左。both-edges 在两侧都预留等宽留白 → 内容仍居中于整幅，左边正好与输入框对齐。 */
  scrollbar-gutter: stable both-edges;
  /* ⚠️ 只用下面的 ::-webkit-scrollbar 定制细滑块；绝不加 scrollbar-width/scrollbar-color（用户 2026-06-30）：
     一旦有标准属性，本机 Edge 就忽略 webkit 宽度→滑块退回 10px，配 both-edges 两侧各留 10px、合计 20px 的右侧粗带
     （正是用户说的「右侧那条粗滑块」）。删掉后 webkit 6px 生效，两侧各留 6px、内容仍居中。 */
}
:root:not([data-ui='apple']) .thread::-webkit-scrollbar{
  width: 6px;
}
:root:not([data-ui='apple']) .thread::-webkit-scrollbar-track{
  background: transparent;
}
:root:not([data-ui='apple']) .thread::-webkit-scrollbar-thumb{
  background: color-mix(in srgb, var(--fg) 24%, transparent);
  border-radius: 999px;
}
:root:not([data-ui='apple']) .thread::-webkit-scrollbar-thumb:hover{
  background: color-mix(in srgb, var(--fg) 42%, transparent);
}
.thread-inner{
  /* 系统滚动条常驻时，两边预留的宽度可能比底栏外侧留白还大。
     这时从左右内边距各扣一半差额，让正文仍与输入框对齐。 */
  width: var(--thread-width);
  max-width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 28px;
  padding: var(--thread-gap-top) 16px 0;
  padding-inline: clamp(8px, 16px + (100% - var(--thread-width)) / 2, 16px);
}
/* 夹在文字行里的线条小图标 */
.glyph{
  display: inline-block;
  flex: none;
  width: 15px;
  height: 15px;
  color: var(--fg-dim);
}
/* 工具图标的颜色跟着那行字走 */
.tool-ic{
  display: inline-block;
  width: 15px;
  height: 15px;
}
:is(.glyph, .tool-ic, .audio-card-ic) :deep(svg){ display: block; width: 100%; height: 100%; }
/* —— 方案选择器卡（用户 2026-08-15）：三方案+自定义+30秒自动选推荐 —— */
.plans-card{
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.plans-q{
  font-size: var(--font-control);
  font-weight: 600;
  color: var(--fg);
}
.plans-grid{
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.plans-item{
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  gap: 10px;
  text-align: left;
  position: relative;
  padding: 10px 12px;
  border-radius: 10px;
  border: 0;
  background: var(--glass);
  color: var(--fg);
  cursor: pointer;
  font-family: inherit;
}
.wiz-item-main{
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.plans-item:hover:not(:disabled){
  background: color-mix(in srgb, var(--fg) 5%, var(--glass));
}
.plans-item:disabled{
  cursor: default;
  opacity: 0.85;
}
.plans-item.rec{
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary-fill) 55%, transparent);
}
.plans-item.chosen{
  box-shadow: inset 0 0 0 2px var(--ok);
}
.plans-title{
  font-size: 13px;
  font-weight: 600;
}
.plans-rec{
  margin-left: 6px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: var(--font-caption);
  color: var(--accent);
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
}
.plans-detail{
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.5;
}
.plans-custom{
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.plans-custom input{
  flex: 1 1 180px;
  min-width: 0;
  height: 36px;
  padding: 0 12px;
  border-radius: var(--control-radius);
  border: 1px solid var(--glass-border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 13px;
  font-family: inherit;
  outline: none;
}
.plans-custom input:focus{
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.plans-custom button{
  order: 1; /* 「跳过」在左，「按我的来」在最右 */
  height: 34px;
  padding: 0 16px;
  border-radius: var(--button-radius);
  border: 0;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--action-ink);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.plans-custom button:hover{
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
}
/* —— 方案选择向导（2026-08-17 多步形态）：头部导航/编号/勾选/跳过/提示 —— */
.wiz-head{
  display: flex;
  align-items: center;
  gap: 10px;
}
.wiz-head .plans-q{
  flex: 1;
  min-width: 0;
}
.wiz-nav{
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.wiz-nav button, .wiz-x{
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 50%;
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
  font-family: inherit;
}
.wiz-nav button:hover:not(:disabled), .wiz-x:hover{
  background: var(--chip-hover);
}
.wiz-nav button:disabled{
  opacity: 0.35;
  cursor: default;
}
.wiz-of{
  font-size: var(--font-caption);
  color: var(--fg-dim);
  white-space: nowrap;
}
.wiz-x{ display: grid; place-items: center; }
.wiz-x :deep(svg){ width: 13px; height: 13px; }
.wiz-num{
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  flex-shrink: 0;
}
.plans-item.chosen .wiz-num{
  color: var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, transparent);
}
.wiz-check{
  position: absolute;
  top: 8px;
  right: 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ok);
}
.plans-custom button.wiz-skip{
  order: 0;
  background: var(--chip-bg);
  color: var(--fg);
}
.plans-custom button.wiz-skip:hover{
  background: var(--chip-hover);
}
.wiz-hint{
  font-size: var(--font-caption);
}
/* 已答步骤回执 chip（点它跳回那步改选） */
.wiz-chips{
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.wiz-chip{
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-height: 26px;
  padding: 2px 12px;
  border-radius: 999px;
  border: 0;
  background: color-mix(in srgb, var(--ok) 12%, transparent);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
  font-family: inherit;
}
.wiz-chip:hover{
  background: color-mix(in srgb, var(--ok) 20%, transparent);
}
/* 底部：倒计时文案 + 真走秒的进度条 */
.wiz-foot{
  display: flex;
  align-items: center;
  flex-wrap: wrap; /* 一行放不下时，进度条换到提示下面 */
  gap: 6px 10px;
}
.wiz-timer{
  flex: 1 1 120px;
  height: 3px;
  border-radius: 999px;
  background: var(--switch-off);
  overflow: hidden;
}
.wiz-timer i{
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 1s linear;
}
/* 换步过渡（轻推一下，不花哨） */
.wizfade-enter-active,
.wizfade-leave-active{
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.wizfade-enter-from{
  opacity: 0;
  transform: translateX(10px);
}
.wizfade-leave-to{
  opacity: 0;
  transform: translateX(-10px);
}
.plans-done{
  font-size: var(--font-caption);
  color: var(--ok);
}
/* 紧凑模式（设置·显示开关，用户 2026-06-13）：收紧气泡间距/内边距/行高，一屏看更多；默认关、零影响；字号不动保可读性。 */
/* 不能写成 :global(...) .thread-inner：编译后只剩前半截，间距一点没变。生成中的蓝环往外伸 8.5px，间距留到 12px 才不碰上一条。 */
html[data-compact='1'] .thread-inner{
  gap: 12px;
}
/* 定时任务·瞬态旁观浮层（用户 2026-07-05）：定时任务到点在本账号里替你干活时，对话顶上淡淡飘的「AI 正在处理…」＋实时过程预览。
   刻意做得安静、非侵入（浅灰底 / 呼吸小圆点）——它是过程预告不是正式消息；干完自动撤下、由送达的权威结果接棒。 */
.sched-preview{
  align-self: stretch;
  background: var(--tile-bg);
  border-radius: var(--ui-radius);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  animation: sched-fade-in 0.4s ease both;
}
.sched-preview-head{
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--fg);
}
.sched-dot{
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  flex: 0 0 auto;
  animation: sched-pulse 1.6s ease-in-out infinite;
}
.sched-title{
  font-weight: 600;
}
.sched-tag{
  margin-left: auto;
  font-size: var(--font-caption);
  padding: 2px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--action-ink);
  flex: 0 0 auto;
}
.sched-tools{
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sched-tool .tool-ic{
  margin-right: 5px;
  vertical-align: -3px;
}
.sched-text{
  font-size: 14px;
  line-height: 1.6;
  color: var(--fg-dim);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: hidden;
  /* 预览而已，长了就柔和淡出下边——完整正文以干完后送达的那条权威消息为准。 */
  mask-image: linear-gradient(to bottom, #000 78%, transparent);
  -webkit-mask-image: linear-gradient(to bottom, #000 78%, transparent);
}
/* 开「减少动效」时：预览卡自身与卡里的呼吸点一起停（T52 拆分把逗号分组拆丢了半条，T171 补回） */
.sched-preview.no-motion,
.sched-preview.no-motion .sched-dot{
  animation: none;
}
/* 圆点全停会像卡死：换成原地慢慢变暗变亮，仍看得出任务在跑（动画定义在 theme.css） */
.sched-preview.no-motion .sched-dot{
  animation: busy-fade 2.4s ease-in-out infinite;
}
/* 打字指示：三个跳动圆点 + 横排「思考中…」 */
.typing{
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 2px;
}
/* 圆点用独立类，绝不用宽泛的 `.typing span`——否则会把同排的「思考中…」文字也当成圆点（高优先级覆盖）、
   逼成 7px 窄列致文字竖排、溢出气泡（用户 2026-06-27 实测 bug）。 */
.typing-dot{
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  opacity: 0.6;
  animation: blink 1.2s ease-in-out infinite;
}
.typing-dot:nth-child(2){
  animation-delay: 0.18s;
}
.typing-dot:nth-child(3){
  animation-delay: 0.36s;
}
.typing-word{
  margin-left: 4px;
  font-size: 13px;
  color: var(--fg-faint);
  white-space: nowrap;
}
.typing-slow{
  margin-left: 6px;
  min-height: 26px;
  font-size: var(--font-caption);
  font-weight: 500;
  color: var(--action-ink);
  background: var(--chip-bg);
  border: 0;
  border-radius: var(--button-radius);
  padding: 2px 11px;
  cursor: pointer;
}
.typing-slow:hover{ background: var(--chip-hover); }
.typing-wait{
  margin-left: 6px;
  font-size: var(--font-caption);
  color: var(--fg-faint);
  font-variant-numeric: tabular-nums;
}
.empty-note{
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--fg-faint);
}
.retry-btn{
  margin-top: 8px;
  min-height: 32px;
  padding: 5px 16px;
  border-radius: var(--button-radius);
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.retry-btn:hover:not(:disabled){
  background: var(--chip-hover);
}
.retry-btn:disabled{
  opacity: 0.5;
  cursor: default;
}
/* 「请重新登录」「去配置模型」：这时只有它能走通，用主按钮的蓝底。 */
.relogin-btn{
  color: #fff;
  background: var(--primary-fill);
}
.relogin-btn:hover:not(:disabled){
  background: var(--primary-hover);
}
/* 错误态：重试按钮 + 可折叠的"查看详情"（人话在正文，技术原文收进这里给高级用户看）。 */
.err-actions{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}
.err-actions .retry-btn{
  margin-top: 0;
}
.err-detail{
  font-size: var(--font-caption);
  color: var(--fg-faint);
  min-width: 0;
}
.err-detail summary{
  cursor: pointer;
  user-select: none;
  list-style: none;
}
.err-detail summary::-webkit-details-marker{
  display: none;
}
.err-detail summary::before{
  content: '▸ ';
}
.err-detail[open] summary::before{
  content: '▾ ';
}
.err-detail summary:hover{
  color: var(--fg-dim);
}
.err-detail-body{
  margin-top: 6px;
  padding: 8px 10px;
  max-height: 160px;
  overflow: auto;
  border-radius: 8px;
  background: var(--tile-bg);
  color: var(--fg-dim);
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
/* 输入框（两态共用） 样式已随组件迁至 components/chat/ChatComposer.vue（T52 拆分）。 */
/* AI 生成的视频：内联播放器 */
.video-grid{
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 6px;
}
.video-card-wrap{
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: min(480px, 86vw);
}
.video-card{
  max-width: 100%;
  /* 竖屏(9:16)视频不再撑成超高一条挤占整屏：限高 + contain 等比放进框（黑底当信箱边，像播放器）。 */
  max-height: min(60vh, 520px);
  width: 100%;
  object-fit: contain;
  border-radius: 14px;
  background: #000;
}
.video-card-dl, .audio-card-dl{
  align-self: flex-start;
  flex-shrink: 0;
  white-space: nowrap;
  font-size: var(--font-caption);
  font-weight: 500;
  line-height: 20px;
  color: var(--fg);
  background: var(--chip-bg);
  text-decoration: none;
  padding: 4px 13px;
  border-radius: 999px;
}
:is(.video-card-dl, .audio-card-dl):hover{
  background: var(--chip-hover);
}
/* 视频在这台浏览器里播不动时的人话提示（多为硬件加速/解码问题，文件本身没坏）——指向下载/关硬件加速。 */
.video-stuck-hint{
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
  background: color-mix(in srgb, var(--warn) 9%, transparent);
  border-radius: 10px;
  padding: 8px 12px;
  max-width: 100%;
}
/* AI 生成文档的下载卡片 */
.doc-cards{
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 8px;
}
.doc-card{
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: min(490px, 100%);
  min-width: min(240px, 100%);
  padding: 12px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  text-decoration: none;
  color: var(--fg);
}
.doc-card:hover{
  background: color-mix(in srgb, var(--fg) 5%, var(--tile-bg));
}
.doc-card-ic, .doc-card-dl { display: flex; flex: none; color: var(--fg-dim); }
.doc-card-ic { width: 34px; height: 38px; border-radius: 7px; color: var(--action-ink); background: color-mix(in srgb,var(--primary-fill) 12%,transparent); align-items: center; justify-content: center; }
.doc-card-ic :deep(svg) { width: 19px; height: 19px; }
.doc-card-dl :deep(svg) { width: 17px; height: 17px; }
.doc-card-col{
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 2px;
}
.doc-card-name {
  font-size: var(--font-control);
  font-weight: 500;
  color: var(--fg);
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.doc-card-hint{
  overflow-wrap: anywhere;
  font-size: var(--font-caption);
  color: var(--fg-faint);
  max-width: 280px;
}
.doc-card-hint.saved{
  color: var(--ok);
}
.doc-card-dl { margin-left: auto; }
.model-card { gap: 8px; padding: 10px 12px; }
.model-card .doc-card-col { margin-right: auto; }
.model-card .doc-card-dl { margin: 0; padding: 8px; border-radius: 50%; }
.model-card .doc-card-dl:hover { color: var(--fg); background: var(--chip-bg); }
@media (max-width: 500px) {
  .model-card .doc-card-ic { display: none; }
}
/* PPT 在线编辑可见入口：不占常驻视线，悬停卡片时亮起（触屏常显） */
.doc-edit-btn{
  flex-shrink: 0;
  font-size: var(--font-caption);
  font-weight: 500;
  padding: 3px 12px;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--fg);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}
/* 桌面端就靠悬停这一条把「✏️ 编辑」显出来（T52 拆分把逗号分组拆丢了半条 → 桌面端入口彻底看不见，T171 补回） */
.doc-card:hover .doc-edit-btn,
.doc-edit-btn:focus-visible{
  opacity: 1;
}
.doc-edit-btn:hover{
  background: var(--chip-hover);
}
/* AI 生成的音频（音乐/歌曲/语音）：内联播放器卡片——可直接在对话里播放，也能下载 */
.audio-card{
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(420px, 86vw);
  max-width: 100%;
  padding: 12px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.audio-card-head{
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.audio-card-ic{
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  color: var(--action-ink);
}
.audio-card-name{
  overflow-wrap: anywhere;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
  flex: 1 1 auto;
  min-width: 0;
}
.audio-card-dl{
  align-self: center;
  margin-left: auto;
}
.audio-card-player{
  width: 100%;
  height: 38px;
}
.audio-card-saved{
  overflow-wrap: anywhere;
  font-size: var(--font-caption);
  color: var(--ok);
}
/* ★ 首响耗时（other-1-26）：与时间同款弱化灰 */
.msg-ttft{
  order: 1;
  font-weight: 400;
  color: var(--fg-faint);
  font-size: var(--font-caption);
  margin-left: 0;
  cursor: default;
  user-select: none;
}
@media (hover: hover) and (pointer: fine) {
  .assistant-line:not(:hover):not(:focus-within) .msg-ttft { opacity: 0; }
}
.skills-conf{
  margin-right: 5px;
  padding-right: 5px;
  font-size: 11px;
  font-weight: 600;
  border-right: 1px solid color-mix(in srgb, currentColor 32%, transparent);
}
/* 只列了名字的技能（本轮没塞全文，AI 要用时自取）：去掉底色并标明，列表一条不少（2026-09-24 自检 P05/U05） */
.skills-body .skills-chip.name-only{
  color: var(--fg-dim);
  background: none;
  box-shadow: inset 0 0 0 1px var(--line-soft);
}
.skills-nameonly{
  margin-left: 5px;
  font-size: 11px;
}
/* ★ 模块H·依据来源面板：默认折叠、点开看分组（记忆/知识库/技能/联网），安静极简、不抢正文 */
.src-panel { margin-top: 7px; display: flex; align-items: flex-start; flex-wrap: wrap; column-gap: 20px; }
.src-panel .src-body { order: 3; flex: 0 0 100%; min-width: 0; }
.src-mem[open] { flex-basis: 100%; }
.src-body{
  margin-top: 8px;
  padding: 12px 14px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  /* 用户 2026-07-22：展开内容右边框与输出框右边框靠齐（原 560px 上限导致右边留一大截空档） */
  max-width: 100%;
}
.src-group + .src-group{
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line-soft);
}
.src-group-head{
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 5px;
}
.src-list{
  margin: 0;
  padding: 0 0 0 2px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.src-item{
  font-size: var(--font-caption);
  line-height: 1.5;
  color: var(--fg);
  word-break: break-word;
}
.src-ref{
  color: var(--fg-dim);
}
.src-shared{
  margin-left: 5px;
  font-size: var(--font-caption);
  color: var(--action-ink);
}
/* 截断透明小注：安静、不抢分组标题，鼠标悬浮给出"如何让它全被纳入"的提示（cursor:help） */
.src-more{
  margin-left: 6px;
  font-size: var(--font-caption);
  font-weight: 400;
  color: var(--fg-dim);
  cursor: help;
}
.src-link{
  color: var(--action-ink);
  text-decoration: none;
}
.src-link:hover{
  text-decoration: underline;
}
.confirm-card{
  margin-top: 8px;
  padding: 14px;
  border-radius: 14px;
  background: color-mix(in srgb, var(--warn) 11%, var(--glass));
  max-width: min(520px, 100%);
}
.confirm-head{
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 9px;
}
.confirm-head svg{ color: var(--warn); }
.confirm-cmd{
  display: block;
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
  color: var(--fg);
  background: var(--input-bg);
  border-radius: 8px;
  padding: 8px 11px;
  white-space: pre-wrap;
  word-break: break-all;
}
.confirm-risk{
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.5;
  margin-top: 7px;
}
.confirm-acts{
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
.confirm-ok,
.confirm-cancel{
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  min-height: 32px;
  padding: 5px 18px;
  border: none;
  border-radius: var(--button-radius);
  cursor: pointer;
}
.confirm-ok{
  order: 1; /* 确定在最右，取消在它左边 */
  color: #fff;
  background: var(--primary-fill);
}
.confirm-ok:hover{ background: var(--primary-hover); }
.confirm-cancel{
  color: var(--fg);
  background: var(--chip-bg);
}
.confirm-cancel:hover{ background: var(--chip-hover); }
/* 悬停快捷钮：画布改图/抠图（不再只藏在右键）；触屏无 hover 时常显（可点性优先） */
.img-quick{
  position: absolute;
  left: 8px;
  bottom: 8px;
  display: flex;
  gap: 6px;
  opacity: 0;
  transition: opacity 0.15s;
  pointer-events: none;
}
.img-quick-btn{
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--font-caption);
  padding: 5px 12px;
  border-radius: 999px;
  /* 压在图片上（图可能纯黑/纯白）→ 不随主题的玻璃浅色：固定深底白字，什么图上都看清（用户 2026-08-17「改图/抠图字看不清」） */
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(18, 24, 40, 0.78);
  color: #ffffff;
  cursor: pointer;
}
.img-quick-btn .glyph{ color: inherit; }
.img-quick-btn:hover{
  background: rgba(18, 24, 40, 0.92);
}
/* —— 工具调用展示（让用户看得见 AI 在做什么） —— */
.tool-list{
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
}
.tool-expanded-body{
  width: 100%;
  margin: -2px 0 8px; /* 上面已有 6px 行距，和「技能」「思考过程」展开后的间距一致 */
  padding: 8px 14px 10px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  max-height: 240px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tool-line{
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  padding: 3px 0;
  color: var(--fg-faint);
  font-size: 13px;
  line-height: 1.55;
}
.tool-line.running{
  color: var(--fg);
}
/* 图标与名字都不许被摘要挤扁（T52 拆分把逗号分组拆丢了 .tool-ic 半条，T171 补回） */
.tool-line .tool-ic,
.tool-line .tool-name{
  flex-shrink: 0;
}
.tool-line .tool-arg{
  flex-shrink: 1;
  min-width: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
  padding: 0 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--fg) 6%, transparent);
  color: var(--fg-dim);
}
.tool-line .tool-sum{
  color: var(--fg-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 试运行（dry_run·只核对不花钱）：步骤上一眼看得出没真扣费（2026-09-24 自检 U03） */
.tool-line .tool-dry{
  flex-shrink: 0;
  font-size: var(--font-caption);
  line-height: 1.5;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--fg-dim);
}
/* 工具气泡悬浮浮层：整段显示完整结果摘要，永不截断（取代会被系统切两行的原生 title）。
   Teleport 到 body 的节点仍带本 SFC 的 data-v，scoped 照样命中。 */
.tool-tip-pop{
  position: fixed;
  z-index: 9999;
  max-width: min(420px, 92vw);
  max-height: 60vh;
  overflow-y: auto;
  padding: 9px 13px;
  border-radius: 10px;
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  color: var(--fg);
  font-size: var(--font-caption);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
  pointer-events: none;
}
.tool-tip-pop.above{
  transform: translateY(-100%);
}
/* 编程工作台·步骤卡/文件改动卡（2026-07-22）：与「运行过程」同款软卡观感 */
/* 编程工作台聚合卡：三卡收进一个可折叠容器 */
.workbench { margin: 0; }
.workbench-head-row { display: flex; align-items: center; gap: 8px; }
.workbench-head-row .wb-act{ position: relative; flex: none; min-height: 24px; padding: 0 10px; }
.workbench-head {
  display: flex; align-items: center; gap: 8px; min-width: 0; padding: 6px 0;
  background: transparent; border: none; cursor: pointer; text-align: left; color: var(--fg-dim); font: inherit; font-size: var(--font-caption);
}
.workbench-meta { min-width: 0; overflow-wrap: anywhere; color: var(--fg-dim); }
.review-flag { flex: none; color: var(--danger); font-weight: 600; }
.command-log summary { display: flex; align-items: center; gap: 4px; padding: 8px 14px; cursor: pointer; list-style: none; font-size: var(--font-caption); color: var(--fg-dim); }
.command-log summary::-webkit-details-marker { display: none; }
/* 这一张卡里的展开箭头都和上面「计划」那行同一种。 */
.command-log summary::after, .shell-caret {
  content: ''; flex: none; width: 6px; height: 6px; margin: 0 3px;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg);
}
.command-log[open] summary::after, .shell-card.open .shell-caret { transform: rotate(45deg) translate(-1px, -1px); }
.plan-badge{
  margin: 0 0 10px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  overflow: hidden;
}
.plan-head{
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  color: var(--fg-faint);
  font-size: var(--font-caption);
}
.plan-title{
  font-weight: 600;
}
.plan-body{
  max-height: 240px;
  overflow-y: auto;
  padding: 4px 14px 10px;
  border-top: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.plan-step{
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end; /* 一行放不下时，换到下一行的按钮和备注靠右 */
  align-items: baseline;
  gap: 7px;
  padding: 3px 0;
  color: var(--fg-faint);
  font-size: 13px;
  line-height: 1.55;
}
.plan-step.doing{
  color: var(--fg);
}
.plan-step.done{
  color: var(--fg-dim);
}
.plan-step.failed{
  color: var(--danger);
}
/* unchecked＝运行收尾时仍未收口、后端落定的「未完成·需核对」（OA-20260819-01）：琥珀色示警、不再转圈 */
.plan-step.unchecked{
  color: var(--warn);
}
/* 计划已收口的冻结总耗时（「· 共用时 X」）：安静小字，不再跳动 */
.plan-ended{
  color: var(--fg-faint);
  font-size: var(--font-caption);
  margin-left: 6px;
}
.plan-status{
  flex-shrink: 0;
  width: 18px;
  display: inline-flex;
  justify-content: center;
}
.plan-status .glyph{ position: relative; top: 2px; }
.plan-text{
  flex: 1 1 60%;
  word-break: break-word;
}
/* ① 完成总结卡（计划卡底部收口行） */
.plan-summary{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  margin-top: 8px;
  padding: 9px 0 2px;
  border-top: 1px solid var(--line-soft);
  font-size: var(--font-control);
  color: var(--fg);
}
.plan-summary > :first-child { flex-basis: 100%; }
@media (max-width: 560px) {
  .workbench .plan-body { padding: 6px 9px 10px; max-height: min(420px, 57dvh); }
  .workbench .plan-summary > button { flex: 1 1 auto; }
  /* 文件名占满一行，几个按钮一起换到下一行靠右，不拆成两处。 */
  .plan-step:has(> button) .plan-text { flex-basis: calc(100% - 25px); }
  .plan-step > button { margin-left: 0; }
  .shell-cmd { flex-wrap: wrap; justify-content: flex-end; }
  .shell-cmd .shell-cmd-text { flex-basis: calc(100% - 20px); }
}
/* ② 验证证据行（步骤卡底部） */
.plan-verify{
  margin-top: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  font-size: var(--font-caption);
  font-family: var(--ui-mono);
  word-break: break-all;
}
.plan-verify.ok{
  background: color-mix(in srgb, var(--ok) 10%, transparent);
  color: var(--ok);
}
.plan-verify.bad{
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
}
.steer-tag{
  display: inline-block;
  margin-right: 6px;
  padding: 0 6px;
  border-radius: 6px;
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 10%, var(--page-bg)); /* 气泡是灰底，用不透明的浅蓝，字才看得清 */
  font-size: var(--font-caption);
  vertical-align: 1px;
}
/* ★ 补充即时回执（用户 2026-08-03）：补充气泡下常驻小字，让用户确定「它收到了」 */
.steer-ack{
  margin-top: 4px;
  font-size: var(--font-caption);
  color: var(--fg-dim);
  text-align: right;
  letter-spacing: 0.2px;
}
/* ① 改动总览 */
.plan-overview{
  position: relative;
  margin-left: auto;
  min-height: 26px;
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  border-radius: var(--button-radius);
  padding: 2px 12px;
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.plan-overview:hover{ background: var(--chip-hover); }
/* 🖥️ 终端卡（命令+退出码+输出直接摆出来）——深浅主题都按 --fg/--glass 取色（2026-08-01 真机「浅色主题叠在一起看不清」） */
.shell-card.failed{
  background: color-mix(in srgb, var(--danger) 5%, var(--glass));
}
.shell-list{
  max-height: 60vh;
  overflow-y: auto;
  padding: 4px 12px 10px;
  border-top: 1px solid var(--line-soft);
}
.shell-card{
  margin: 6px 0;
  border-radius: 8px;
  overflow: hidden;
  background: var(--glass);
}
.shell-cmd{
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.shell-card.open .shell-cmd{
  border-bottom: 1px solid var(--line-soft);
}
.shell-caret{
  color: var(--fg-faint);
}
.shell-hint{
  padding: 4px 10px 6px 26px;
  font-size: var(--font-caption);
  line-height: 1.5;
  color: var(--fg-faint);
}
.shell-dollar{
  color: var(--action-ink);
  font-family: var(--ui-mono);
  font-weight: 600;
}
.shell-cmd-text{
  flex: 1;
  min-width: 0;
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
  word-break: break-all;
  color: var(--fg);
  /* 收起时命令最多两行（多行脚本也不撑满屏）；展开后整条原样换行显示 */
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.shell-card.open .shell-cmd-text{
  display: block;
  white-space: pre-wrap;
  -webkit-line-clamp: unset;
  line-clamp: unset;
}
.shell-copy{
  position: relative;
  flex-shrink: 0;
  font-size: var(--font-caption);
  font-weight: 500;
  color: var(--fg);
  padding: 1px 10px;
  border-radius: 999px;
  background: var(--chip-bg);
}
.shell-copy:hover{
  background: var(--chip-hover);
}
.shell-code{
  flex-shrink: 0;
  font-size: var(--font-caption);
  border-radius: 999px;
  padding: 1px 9px;
}
.shell-code.ok{
  background: color-mix(in srgb, var(--ok) 11%, transparent);
  color: var(--ok);
}
.shell-code.bad{
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.shell-out{
  margin: 0;
  padding: 8px 10px;
  max-height: 180px;
  overflow-y: auto;
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  background: color-mix(in srgb, var(--fg) 7%, transparent);
  color: var(--fg);
}
.shell-out.err{
  color: var(--danger);
  border-top: 1px solid var(--line-soft);
}
.shell-saved{
  padding: 4px 10px 8px;
  font-size: var(--font-caption);
  color: var(--fg-faint);
  word-break: break-all;
}
/* 长串运行过程顶部汇总行（用户 2026-07-31「341 步翻不到头」） */
.tool-summary-line{
  padding: 6px 10px;
  margin: 4px 0;
  border-radius: 8px;
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  line-height: 1.5;
}
.asset-thumb{
  width: 34px;
  height: 34px;
  object-fit: cover;
  border-radius: 6px;
  flex-shrink: 0;
}
.plan-elapsed{
  flex-shrink: 0;
  color: var(--accent);
  font-size: var(--font-caption);
}
.plan-note{
  flex-shrink: 0;
  max-width: 40%;
  color: var(--fg-faint);
  font-size: var(--font-caption);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 折叠态摘要"运行过程 · N 步 展开 ▾"：一行、可点开 */
.tool-spin{
  width: 12px;
  height: 12px;
  flex-shrink: 0;
}
.img-pending{
  display: flex;
  align-items: center;
  gap: 9px;
  color: var(--fg-faint);
  font-size: 14px;
  padding: 4px 0;
}
/* 转写/分析的「已用时」：等宽数字让秒数跳动时宽度不抖。 */
.status-elapsed{
  color: var(--fg-faint);
  font-variant-numeric: tabular-nums;
}
.img-spinner{
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 2px solid var(--switch-off);
  border-top-color: var(--accent);
  animation: img-spin 0.8s linear infinite;
}
/* 输入区按钮族 样式已随组件迁至 components/chat/ChatComposer.vue（T52 拆分）。 */
/* 操作电脑呼吸亮点（.operate-dot）样式已随组件迁至 components/chat/SideDock.vue（T52 拆分）。 */
/* 附件状态条 样式已随组件迁至 components/chat/ChatComposer.vue（T52 拆分）。 */
/* 用户气泡里的文件附件标签 */
.file-list{
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 6px;
}
.file-chip-msg{
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: min(100%, 420px);
  padding: 5px 10px;
  border-radius: 8px;
  background: var(--chip-bg);
  font-size: var(--font-caption);
}
.file-chip-name{
  overflow-wrap: anywhere;
}
/* .attach-x 样式已随组件迁至 components/chat/ChatComposer.vue（T52 拆分）。 */
@keyframes sched-fade-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: none; }
}
@keyframes sched-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent); opacity: 1; }
  70% { box-shadow: 0 0 0 7px transparent; opacity: 0.65; }
  100% { box-shadow: 0 0 0 0 transparent; opacity: 1; }
}
@keyframes blink {
  0%, 100% {
    transform: scale(0.7);
    opacity: 0.35;
  }
  50% {
    transform: scale(1);
    opacity: 1;
  }
}
@keyframes img-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 640px) {
  /* 问题占满第一行，翻步和关闭在下一行靠右 */
  .wiz-head{ flex-wrap: wrap; justify-content: flex-end; }
  .wiz-head .plans-q{ flex-basis: 100%; }
  /* 输入框独占一行，「跳过」「按我的来」在下一行靠右，不拆散 */
  .plans-custom{ justify-content: flex-end; }
  .plans-custom input{ flex-basis: 100%; }
}
@media (prefers-reduced-motion: reduce) {
.sched-dot{
    animation: none;
  }
}
@media (hover: none) {
.doc-edit-btn{
    opacity: 1;
  }
.img-quick{
    opacity: 1;
    pointer-events: auto;
  }
  .wiz-nav button, .wiz-x { width: 40px; height: 40px; }
  .plans-custom :is(input, button), .wiz-chip, .retry-btn, .confirm-ok, .confirm-cancel, .typing-slow { min-height: 40px; }
  .doc-edit-btn, .video-card-dl, .audio-card-dl { padding-block: 10px; }
  /* 这几颗夹在文字行里或压在图片上，看着照旧小巧，点按范围放大到够手指点。 */
  :is(.wb-act, .shell-copy, .img-quick-btn, .plan-overview)::after { content: ''; position: absolute; inset: -8px -4px; }
}
.thread-loading {
  padding: 32px 0 8px;
  text-align: center;
  font-size: 13px;
  color: var(--fg-faint);
  letter-spacing: 0.02em;
}

.src-none { padding: 6px 2px; font-size: var(--font-caption); color: var(--fg-faint); }
.src-mem { min-width: 0; font-size: var(--font-caption); }
.src-mem > summary:hover { color: var(--fg); }
/* 较早的消息会裁掉伸出自己范围的内容。两侧各放宽 8px，左移的操作按钮和焦点圈才不会被切掉一边。 */
.thread .msg { margin-inline: -8px; padding-inline: 8px; border-radius: 6px; }
.thread .msg:nth-last-child(-n+2) { content-visibility: visible; }
.assistant-line {
  display: flex; flex-wrap: wrap; align-items: center; gap: 7px;
  margin-bottom: 8px; line-height: 1.5; font-size: var(--font-control); font-weight: 600;
}
.reply-model {
  display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 2px 7px;
  max-width: 100%; min-width: 0; font-size: var(--font-caption);
  font-weight: 500; color: var(--fg-dim); overflow-wrap: anywhere;
}
.reply-model > * { min-width: 0; max-width: 100%; white-space: normal; }
.reply-provider { font-weight: 400; }
.reply-provider::before { content: '·'; margin-right: 7px; }
.reply-model.is-backup > bdi { color: var(--action-ink); }
.assistant-line :deep(.owl-sign) { color: var(--action-ink); }
.assistant-line time { color: var(--fg-faint); font-weight: 400; font-size: var(--font-caption); margin-left: 4px; }
.generating .assistant-line { color: var(--action-ink); }
.thread .msg-foot { margin: 4px 0 0 -7px; gap: 2px; }
.thread .msg-len { margin-left: auto; }

.thread :is(.confirm-card,.plans-card):focus { outline: 2px solid color-mix(in srgb, var(--primary-fill) 70%, transparent); outline-offset: -2px; }
@media (max-width: 680px) {
  .thread { --thread-gap-top: 16px; }
  .thread-inner { gap: 20px; }
}

/* .reply-mode 基础样式单源住共享文件 chat-messages.css（主对话与通道记录两视图同款）；这里只留「已停止」的语义色。 */
.reply-mode.stopped-badge{ color: var(--warn); }
.workbench-meta.pending { color: var(--warn); }
.task-step {
  display: grid;
  grid-template-columns: 18px minmax(0,1fr) auto;
  gap: 2px 7px;
  padding: 7px 0;
  color: var(--fg);
}
.task-step + .task-step { border-top: 1px solid var(--line-soft); }
.task-step .plan-note {
  grid-column: 2 / -1;
  max-width: none;
  white-space: normal;
  overflow-wrap: anywhere;
  color: var(--fg-dim);
}
.task-step.unchecked .plan-status { font-weight: 600; }
.thread .msg-foot button {
  font-size: var(--font-caption);
  padding: 5px 8px;
  min-width: 32px;
  min-height: 32px;
  justify-content: center;
}
.thread .msg-foot .ic :deep(svg) { width: 15px; height: 15px; }
@media (max-width: 760px), (pointer: coarse) {
  .thread .msg-foot { column-gap: 1px; }
  .thread .msg-foot button { min-width: 37px; min-height: 40px; }
}
@media (max-width: 360px) {
  .thread .msg-foot button { min-width: 32px; padding-inline: 4px; }
  .thread .msg-foot .msg-export .ic { display: none; }
  .thread .msg-foot .msg-export { color: var(--action-ink); }
}

</style>
