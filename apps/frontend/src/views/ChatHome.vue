<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import MessageMenu from '../components/chat/MessageMenu.vue';
// ★共享消息样式（2026-08-28 修复：<style src> 在 Vite 构建中不生效·改用标准 import 确保进产物）
import '../styles/chat-messages.css';
import { defineAsyncComponent, ref, shallowRef, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick, provide, type Ref } from 'vue';
import { useRouter } from 'vue-router';
import { historyHeaders } from '../utils/conversationHistory';
import { useAppStore } from '../stores/app';
import { apiGet, apiPost } from '../api/client';
import {
  forkConversation,
  listJobs,
  type JobInfo,
} from '../api/chat';
import type { MediaCapabilities } from '../api/media';
import { addMemory } from '../api/memory';
import { switchUser, PENDING_OPEN_CONV_KEY } from '../utils/switchUser';
import { exitImpersonationFully } from '../utils/impersonation';
import {
  dedupeRepeatedBlocks,
  renderMarkdownPlain,
  stripHarnessTags,
  stripMarkdownToText,
} from '../utils/markdown';
import { lazyView } from '../utils/lazyView';
import { nextFeedback as nextFeedbackState } from '../utils/feedback';
import { clampStepIndex, nextUnanswered, answeredChips as answeredChipsOf, fillMissingWithRecommended as fillRecommended } from '../utils/planWizard';
import { plansLeftText as planLeftTextOf, plansLeftPct as planLeftPctOf } from '../utils/planProgress';
import { docFileNameFrom } from '../utils/docFileName';
import { settlePlanTerminal as settlePlanTerminalOf, settleLoadedPlans } from '../utils/planSettle';
import { collectChangedFiles, buildDeliveryNote, isVerifyFailed, hasOwlSelfChange, previewFileUrl, type ChangedFile } from '../utils/workbenchReview';
import { confirmationTurn } from '../utils/dockTasks';
import { isCurrentBackup, latestFileRevisions, sourceRevision, type FileRevision } from '../utils/fileRestoreGuard';
import { dockHtmlPages, type DockHtmlPage } from '../utils/dockServers';
import { canSubmitEdited, canEditMessage } from '../utils/msgEdit';
import { useAttachmentPipeline, useComposerFileDrop, useSessionAttachments, type Attachment } from '../utils/attachments';
import { runEscCloseChain, boolLayer, valueLayer, isTypingTarget, type EscLayer, isImeEvent } from '../utils/panelStack';
import { useImageViewer } from '../utils/imageview';
import { idbSet } from '../utils/idb';
import { copyText } from '../utils/clipboard';
import { saveBlob } from '../utils/textfile';
import { mdToPlainText, inlineImg, copyImageAsPng, copyMessageRich } from '../utils/msgcopy'; // 复制族（与外部通道记录页同一份）
import { createMicInput } from '../utils/micinput'; // 麦克风语音输入控制器（2026-08-24 第八片状态下沉·状态机整族在 utils/micinput）
import { createSpeakController } from '../utils/speakrun'; // 语音朗读控制器（2026-08-24 第七片状态下沉·状态机整族在 utils/speakrun）
import { draftPreview, dropDraftsIn, sameDraftPayload } from '../utils/drafts';
import { useDraftManagement } from '../utils/draftManage'; // 草稿生命周期组合式（2026-08-23 拆出·2026-08-25 修语义偏差后正式接线）
import { useConversationCrud } from '../utils/conversationCrud'; // 会话列表 CRUD 组合式（2026-08-23 拆出·2026-08-25 对齐生产语义后正式接线）
import { useAuthStore } from '../stores/auth';
// 召唤式重面板一律按需异步加载（只在 v-if 打开时才下对应 chunk），首屏主包不再背它们。
// 首屏交互骨架（侧栏/命令面板/确认卡/模型引导卡/技能快捷菜单）保持同步，召唤手感零延迟。
import ConversationSidebar from '../components/ConversationSidebar.vue';
import SideDock from '../components/chat/SideDock.vue';
import WorkspaceMenu from '../components/chat/WorkspaceMenu.vue';
import LanguageSwitch from '../components/LanguageSwitch.vue';
import { ui, uiLocale } from '../i18n/ui';
import { localAccess, serviceHost } from '../utils/deviceAccess';
import { hostOs, hotkeyAria, hotkeyLabel, isNewChatKey, modPressed, newChatKeys } from '../utils/platform';
import { panelFromUrl } from '../utils/macShell';
import { backendDownText } from '../utils/backendStatus';
import { overlayDepth } from '../directives/backdropClose';
import OwlSign from '../components/chat/OwlSign.vue';
import WarnSign from '../components/chat/WarnSign.vue';
import WorkbenchDock from '../components/chat/WorkbenchDock.vue';
import ChatComposer from '../components/chat/ChatComposer.vue';
import ChatThread from '../components/chat/ChatThread.vue';
import ChatPreviewLayer from '../components/chat/ChatPreviewLayer.vue';
import { MODEL_PICKER, useModelPicker } from '../components/chat/useModelPicker';
import { SIDE_DOCK_CTX, WORKBENCH_DOCK_CTX, CHAT_COMPOSER_CTX, CHAT_THREAD_CTX, CHAT_PREVIEW_CTX } from '../components/chat/ctx';
import ConfirmCard from '../components/ConfirmCard.vue';
import WelcomeBackdrop from '../components/WelcomeBackdrop.vue';
import ChatWelcome from '../components/chat/ChatWelcome.vue';
import { listPersonas } from '../api/personas';
import type { Command } from '../components/command';
import { ICONS } from '../utils/icons';
import { PANEL_PLUGINS, ESC_PANEL_ORDER, LAYER_PLUGINS } from '../panels/registry';
import { escOwner, fullLayerOpen } from '../panels/registry';
import { PANEL_PREFETCH } from '../panels/prefetch';
import { prefetchOnIdle, shouldPrefetch } from '../utils/panelPrefetch'; // 面板插件注册表（三处入口同源·用户「UI 也是插件」第一刀）
import { scheduleResumeOnLoad, resumeText, resumeCooldownOk, resumeEndedAtMs } from '../utils/resumeAfterInterrupt'; // 2026-10-21：刚被中断的任务，重开时替用户接着做
import { isPanelEnabled, initPanelPrefs, hydratePanelPrefsFromServer } from '../panels/panel-prefs'; // 面板级开关（2026-10-18）：停用的入口不再出现在搜索结果和设置分类
import { cloneMessages, type Conversation, type ViewMessage, type GenDoc, type PlanStep, type PlansWizard } from '../utils/conversation';
import { createSendPipeline, loadStoppedConvs } from '../utils/chatSend';
import { createConvStore } from '../utils/chatConvs';
import { createSchedPreview } from '../utils/chatSched';
import { createDeliveries, shouldShowLastExitBanner, type LastExitInfo } from '../utils/chatDeliveries'; // ★T11：上次异常退出的读数照旧取；文案与「知道了」2026-09-20 起搬进「运行日志」的系统提醒块（页面不再弹横幅），这里只借同一处判断给顶栏铃铛数数
import { diskBannerText, shouldShowDiskBanner } from '../utils/diskfmt';
import { isPptDoc } from '../utils/mediaDoc';
import { mergeSourceItems } from '../utils/sources';
import { selectWatchableJobs, selectScheduledPreviews } from '../utils/coopWatch';
import { isTimedStatus, fmtElapsed } from '../utils/timedStatus';
// 录屏创作面板的开合开关（宿主已提到 App 顶层的 GlobalStudioLayer·路由树之外）——这里只借它开 / 收页面，
//   面板本体与那台录制器都不在首页里，故代登重挂首页时录制不受影响。沿用 showStudio 这个名，下面的入口 / Esc 收起照旧。
import { studioOpen as showStudio, studioRecordingActive } from '../utils/recsession';
import { createAsyncScope } from '../utils/asyncScope';
import { createObjectUrlScope } from '../utils/objectUrlScope';



// isAudioDoc（音频交付物内联播放判定）+ videoFileName（视频下载文件名）已抽到 ../utils/mediaDoc（同一逻辑只留一处·见文件顶部 import、后端回归门禁真跑钉死）。





const app = useAppStore();
const auth = useAuthStore();
watch(() => auth.user?.username, username => {
  initPanelPrefs(username, !app.publicMode && auth.user?.role === 'admin');
  if (username) void hydratePanelPrefsFromServer();
}, { immediate: true, flush: 'sync' });
const router = useRouter();
const asyncScope = createAsyncScope();
const downloadObjectUrls = createObjectUrlScope();
const screenshotObjectUrls = createObjectUrlScope();
const assetObjectUrls = createObjectUrlScope();

const threadEl = ref<HTMLElement | null>(null);
const input = ref('');
const messages = ref<ViewMessage[]>([]);

// —— 长对话折叠（用户 2026-08-15）：几百条消息全量渲染越聊越卡——只渲染最近 visibleCount 条，
//    点「加载更早」一次多放 60 条。ChatThread 只遍历已展开的消息，菜单、编辑和生成状态仍使用完整会话下标。
//    引擎侧上下文与后端发送不受影响（那两处都不看 DOM）。切对话/开新对话重置回默认窗口。
const FOLD_STEP = 60;
const visibleCount = ref(FOLD_STEP);
const foldFrom = computed(() => Math.max(0, messages.value.length - visibleCount.value)); // 之前的这些条不渲染
const hiddenCount = computed(() => foldFrom.value);
function loadEarlier(): void {
  const el = threadEl.value;
  const prevHeight = el?.scrollHeight ?? 0;
  const prevTop = el?.scrollTop ?? 0;
  visibleCount.value += FOLD_STEP;
  if (el) {
    void nextTick(() => {
      const target = threadEl.value;
      if (target) {
        target.scrollTop = prevTop + Math.max(0, target.scrollHeight - prevHeight);
      }
    });
  }
}
function resetFold(): void {
  visibleCount.value = FOLD_STEP;
}
// 消息列表稳定 key（用户 2026-08-11）：v-for 原用数组下标 :key="i" 作 key——retryTurn 用 splice 删中间消息、
//   coopWatch 插占位等操作会让下标错位，Vue 复用错 DOM 节点（气泡内容/图片错位、输入态串位）。改用**对象身份**做 key：
//   按消息对象引用在 WeakMap 里发一个稳定唯一 id（首次访问即分配、同一对象恒返回同一 id）。splice/reorder 时对象引用不变、
//   key 就不变，Vue 正确搬 DOM 而非错误复用；整表替换（切换对话/深拷贝重建）时对象换新、key 自然全新（本就该全量重渲）。
//   零创建点改动（不用给几十处 push 补 id），WeakMap 不触发响应式、不泄漏（对象回收即失效）。
const _msgKeys = new WeakMap<object, string>();
let _msgKeySeq = 0;
function msgKey(m: ViewMessage): string {
  let k = _msgKeys.get(m as object);
  if (!k) {
    k = 'm' + ++_msgKeySeq;
    _msgKeys.set(m as object, k);
  }
  return k;
}
// 按对话维度的"生成中"状态：支持多个对话并发生成；当前对话是否在生成由 sending 派生。
const inflight = reactive<Record<string, boolean>>({});
const sending = computed(() => !!inflight[currentId.value]);
const generatingIds = computed(() => Object.keys(inflight).filter((id) => inflight[id]));

// ★「中途补充」是编程任务专属（用户 2026-08-04「非编程任务，不可以中途补充信息，只能排队任务」）：
//   只有当前这条运行中的任务**已经挂出编程档计划**（coding_plan 有未完成步骤且 kind 为 coding/缺省）才算编程任务——
//   抓取/写文档等非编程任务运行中发消息一律走「排队」，输入框也不显示「补充给正在干活的 AI」。
//   2026-08-14 计划卡泛化办公（kind=office）：办公计划卡只展示进度，不开启中途补充（仍走排队·明令不变）。
const isCodingRun = computed(() => {
  for (let i = messages.value.length - 1; i >= 0; i--) {
    const m = messages.value[i];
    if (m.role !== 'assistant') continue;
    if (m.codingPlanKind === 'office') return false; // 办公计划卡不算编程任务——中途补充不开启
    const steps = m.codingPlan;
    if (steps && steps.length) {
      return steps.some((s) => !['done', 'failed', 'skip', 'unchecked'].includes(s.status));
    }
    if (m.coding) return true;
    return false;
  }
  return false;
});

// ══════════════ 任务工作台（2026-08-14·右侧栏）已整族迁至 components/chat/WorkbenchDock.vue（T52 拆分·行为零变化）。
// 聚合数据全部自 messages 实时算出；messages/sending/entered 经 WORKBENCH_DOCK_CTX 注入。nowTs/markStatus/elapsedLabel 留在
// 本文件（消息流与定时旁观共用的「已用时」心跳，见下方）。══════════════


// —— "长阶段"显示「已用时」心跳：转写、识图/识别、文档逐段翻译校对、PDF 就地翻译、扫描件逐页 OCR 叠译文、长文分段提炼汇总、
//    以及视频/图片/文档生成都可能让人干等，每秒跳动告诉用户它在动、还要等多久（用户原话痛点："死等、不知道要等多久"）——
//    判定名单与"为何这些都要认、扫描件 OCR 为何整串一起认"见 ../utils/timedStatus 顶部注释——
const nowTs = ref(Date.now()); // 每秒跳动的"现在"，仅在长阶段进行时才驱动，结束即停、绝不空转重渲染
// isTimedStatus（该状态文案是否属于"会让人干等"的长阶段）已抽到 ../utils/timedStatus（同一逻辑只留一处·见文件顶部 import、
// 后端回归门禁真跑钉死）。血泪：状态文案两种词序（"视频生成中…" ⇄ "正在生成视频…"）早先只认了一半，
// 计时器在工具刚起时闪一下、被引擎第一条进度播报当场抹掉——恰在真正开始等的那刻消失；现对两种词序都认、配图/会诊也认上。
/** 设置流式状态文案；从"非长阶段"切入长阶段时记下起始时刻，供显示「已用时」。 */
function markStatus(m: ViewMessage, s: string) {
  if (isTimedStatus(s)) {
    if (!isTimedStatus(m.status)) m.statusSince = Date.now();
  } else {
    m.statusSince = undefined;
  }
  m.status = s;
}
/** 这条回复从发出到现在等了多少秒（2026-10-21：云端首响实测 33~100 秒，界面上得看得见在等）。 */
function waitedSeconds(m: ViewMessage): number {
  const at = Number(m.at || 0);
  if (!at) return 0;
  return Math.max(0, Math.round((nowTs.value - at) / 1000));
}

/** 这条消息当前长阶段已用时的人话标签（"42 秒" / "2:05"）；非长阶段返回空串。 */
function elapsedLabel(m: ViewMessage): string {
  if (m.statusSince == null || !isTimedStatus(m.status)) return '';
  return fmtElapsed(nowTs.value - m.statusSince);
}
// 每秒跳 nowTs 驱动「已用时」刷新的心跳，挪到了下方定时任务旁观预览（currentScheduledPreview）声明之后——见 needElapsedTick。
// 因为它既要照看正文里的长阶段、也要照看「定时任务到点替你干活」那条旁观预览的已用时，而后者声明在更靠下处；
// 提前引用会在 setup 期撞上「尚未初始化」（watch 建立时会先求一次源值），故统一放到两者都就位处。

// —— 浏览器标签页标题：有对话在生成时标成「● 生成中…」（多个并发再标出数量），切到别的标签页也能一眼看到还在不在跑、何时跑完；空闲即恢复。
//    （用户常一边等长文档 / PPT 生成、一边切去别的标签页干活——标题给个安静的进度信号。）
watch(
  [() => generatingIds.value.length, uiLocale],
  ([n]) => {
    document.title = n > 1 ? ui('● 生成中（{0}）… · OwlAgent', [n]) : n ? ui('● 生成中… · OwlAgent') : ui('OwlAgent · AI业务助手');
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  clearPlansTimer(); // 方案选择器倒计时随组件卸载**全清**（T116：全清只许在这一处——切换对话绝不清，否则等于砍掉无人值守自动补齐）
  document.title = ui('OwlAgent · AI业务助手');
});

/**
 * 最后一条助手消息收到生成信号后才显示运行状态。
 */
function isGenerating(i: number): boolean {
  if (!sending.value || i !== messages.value.length - 1) return false;
  return messages.value[i]?.status !== '排队中…';
}
/** 是否应停用动效：尊重"减少动效"开关与系统偏好。 */
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
const systemReduced = ref(motionPreference.matches);
const pageVisible = ref(!document.hidden);
const reduceMotionActive = computed(() => app.reduceMotion || systemReduced.value);
function updateMotion() {
  systemReduced.value = motionPreference.matches;
  pageVisible.value = !document.hidden;
}
onMounted(() => {
  motionPreference.addEventListener('change', updateMotion);
  document.addEventListener('visibilitychange', updateMotion);
});
onBeforeUnmount(() => {
  motionPreference.removeEventListener('change', updateMotion);
  document.removeEventListener('visibilitychange', updateMotion);
});
// 正在生成的对话的"活数组"：切回该对话时直接复用它（而非快照克隆），从而看到后台实时进度。
const liveArrays = new Map<string, ViewMessage[]>();
const aborters = new Map<string, AbortController>(); // 发送管线共享状态（T52：父级持、两组合式共用）
const activeJobs = new Map<string, string>();
const stoppedConvs = loadStoppedConvs();


const showModels = ref(false);
const showUsers = ref(false);
const showProjects = ref(false); // 用户分析面板（2026-08-30 第三阶段；当晚并入「运行分析」全部区块后改名）
const showMemory = ref(false);
const showLessons = ref(false); // 经验账本（Harness² 借鉴·2026-10-19）
const sidebar = ref<InstanceType<typeof ConversationSidebar>>();
const workbenchOpen = ref(false);
const workspaceExpanded = ref(false);
watch(workspaceExpanded, open => {
  if (!open && workbenchOpen.value && !detailLayout.matches) sidebar.value?.dismissDrawer();
});
const detailLayout = window.matchMedia('(min-width: 1280px)');
function adjustDetails() { workbenchOpen.value = entered.value && detailLayout.matches; }
onMounted(() => detailLayout.addEventListener('change', adjustDetails));
onBeforeUnmount(() => detailLayout.removeEventListener('change', adjustDetails));

function toggleDetails() {
  sidebar.value?.dismissDrawer();
  if (!entered.value) {
    entered.value = true;
    nextTick(() => { workbenchOpen.value = true; });
  }
  else workbenchOpen.value = !workbenchOpen.value;
}
// 模块E §7 / PRD §4.3：品牌风格已并入「我的记忆」面板的子页——这里只记初始子页，命令面板「品牌风格」直达 brand。
const memoryTab = ref<'memory' | 'brand'>('memory');
const showJobs = ref(false);
const showProfiles = ref(false);
/** ⑧ 当前选中角色名（空＝默认助手/未选角色）；左下角工作区菜单与对话工作台共用，切角色后整页刷新会重新拉取。 */
const activeRoleName = ref('');
/** ⑧ 当前选中角色 id（空＝默认助手）：给「自动朗读」等语音偏好按(用户+角色)分区隔离用。 */
const activeRoleId = ref('');
/** 代登退出进行中（防连点·代登态退出钮用）。 */
const impExitBusy = ref(false);
/** 工作区菜单和账号页使用相同的退出流程。 */
async function onExitImpersonation(): Promise<void> {
  if (impExitBusy.value) return;
  impExitBusy.value = true;
  const ok = await exitImpersonationFully(auth);
  impExitBusy.value = false;
  if (!ok) showToast(uiText('退出代登没成功，请再试一次'));
}
async function loadActiveRole(): Promise<void> {
  try {
    const r = await listPersonas();
    const active = r.personas.find((p) => p.id === r.activeId);
    // 选中角色→其名；未选→默认助手的自定义名（⑧ 默认助手可改名）。
    activeRoleName.value = active ? active.name : r.defaultRole?.name || '';
    activeRoleId.value = active ? active.id : '';
    // 自动朗读等语音偏好按(登录用户 + 当前角色)各记各的：拿到当前角色后即把作用域细化到它。
    app.applyVoiceScope(auth.user?.username || '', activeRoleId.value);
  } catch {
    /* 取角色失败不影响主流程 */
  }
}
const showFiles = ref(false);
const showSkills = ref(false);
const showChannels = ref(false);
// 外部通道·对话记录：全屏视图（与主对话同观感），ChannelRecordsView 内部用 Teleport→body 挂载，绝不被玻璃面板的 backdrop-filter 困住。
const showChannelRecords = ref(false);
const showGateways = ref(false);
const showGroupChat = ref(false);
const showBigData = ref(false);
const showPlugins = ref(false);
const showRpa = ref(false); // RPA 流程自动化面板（第十大类插件·2026-08-16）

/** RPA 面板「问 AI 分析」（2026-08-17·插件协作）：把失败/暂停账带进对话，调 rpa_analyze_failure 出修复建议。 */
function onRpaAnalyze(flowName: string): void {
  showRpa.value = false;
  input.value = `请用 rpa_analyze_failure 分析 RPA 流程「${flowName}」最近一次失败或暂停的原因，并给我具体修复建议。`;
  nextTick(() => void onSend());
}

// RPA 模块库「需配置」徽章 → 直达模型设置（2026-08-17）。
// 2026-10-18 审查 P1-11：原先在 setup 顶层裸挂、任何卸载都不摘——代登进出/切角色会按 identityEpoch 重建 ChatHome，
// 旧实例连同整段会话状态被这个闭包钉住（聊得越多泄漏越大）。改成具名 handler，挂载时加、卸载时摘。
const onOpenModels = () => { if (auth.can('models') && isPanelEnabled('models')) showModels.value = true; };
const showMcp = ref(false);
const showExpert = ref(false); // 专家模式（多模型会诊 + 循环深度思考）配置面板
const showKnowledge = ref(false);
// 首次打开才加载翻译面板。成功后保留实例，关闭时仍由 open=false 停止收音并保留字幕。
const translateLoaded = ref(false);
const TranslateLive = lazyView(async () => {
  const view = await import('../components/TranslateLive.vue');
  translateLoaded.value = true;
  return view;
});
const showTranslate = ref(false); // 实时翻译面板（独立功能·用户 2026-08-04 明令）
const showLogs = ref(false);
const showCleanup = ref(false);
// 录屏创作页面的开合＝上面 import 的 showStudio（= 模块级 studioOpen）。面板本体连同「录着就别拆」的保活逻辑、
//   「录制中·点此返回」浮标，都已随宿主提到 App 顶层的 GlobalStudioLayer；这里只留「开 / 收」两个动作（入口与 Esc）。
const showBrowser = ref(false); // 篇18§6 内置浏览器面板（右侧实时画面，仅管理员）
// 画布·标注改图：右键聊天里生成的图片打开，src＝那张图（同源 /api/media 或 data:）。与内置浏览器同占右侧一块区域。
const canvasSrc = ref<string | null>(null);
function openCanvas(src: string): void {
  showBrowser.value = false; // 右侧一次只显一个面板，开画布先让位浏览器
  canvasSrc.value = src;
}
// 图片右键小菜单（用户 2026-08-02「✂️ 抠图」入口）：画布标注改图 / 抠图，两选其一。
const imgMenu = ref<{ x: number; y: number; src: string } | null>(null);
function openImgMenu(ev: MouseEvent, src: string): void {
  imgMenu.value = { x: ev.clientX, y: ev.clientY, src };
}
function imgMenuCanvas(): void {
  const src = imgMenu.value?.src;
  imgMenu.value = null;
  if (src) openCanvas(src);
}
/** 抠图（按图直呼：右键菜单与图片卡 hover 快捷钮共用一处，别抄两份）。 */
function imgCutout(src: string): void {
  // ★ 把这张图的引用一并随消息发出去（用户 2026-08-02「是否有必要把图片和抠图两个字一起发」——有，带上才稳）：
  //   后端/引擎优先认**这条消息带的图**，右键的是旧图也抠得准、绝不「找不到图片」。
  const sendIt = (dataUrl?: string) => {
    if (dataUrl) {
      attachments.value = [{ name: '待抠图.png', mime: 'image/png', kind: 'image', dataUrl }];
    }
    input.value = '抠图';
    void onSend();
  };
  if (src.startsWith('data:')) {
    sendIt(src);
    return;
  }
  // 同源 /api/media/... → 取回转 dataUrl 再带上（失败就光发「抠图」，走后端最近图兜底）
  fetch(src)
    .then((r) => r.blob())
    .then((b) => {
      const fr = new FileReader();
      fr.onload = () => sendIt(String(fr.result));
      fr.onerror = () => sendIt();
      fr.readAsDataURL(b);
    })
    .catch(() => sendIt());
}
function imgMenuCutout(): void {
  const src = imgMenu.value?.src || '';
  imgMenu.value = null;
  imgCutout(src);
}
/** 画布「重绘」成功：把（标注图＝用户这次的请求）与（改后图＝助手产出）作为一来一回落进当前对话。 */
function onCanvasResult(payload: { result: string; annotated: string; note: string }): void {
  const convId = currentId.value;
  const workingMsgs = messages.value;
  workingMsgs.push({
    role: 'user',
    content: payload.note || '（在画布上标注后重绘这张图）',
    images: [payload.annotated],
    at: Date.now(),
  });
  workingMsgs.push({ role: 'assistant', content: '按你的标注改好了：', images: [payload.result], at: Date.now() });
  persistConv(convId, workingMsgs);
  scrollToBottom(true);
  const probe = new Image();
  probe.onload = probe.onerror = () => {
    if (currentId.value === convId) scrollToBottom(true);
  };
  probe.src = payload.result;
}
// PPT · 在线编辑：右键对话里生成好的 PPT 下载卡打开本面板（右侧，与画布/浏览器同占一块区域）。
// 面板把这份 .pptx 反解成一段大纲 Markdown 供编辑，改完点「重新生成」→ 同一套 markdown_to_pptx 重渲染，
// 更新后的 PPT 作为新下载卡回到对话里（原卡不动、绝不弄丢原来那份）。doc＝那张卡（含同源 url/名字）。
const pptEditDoc = ref<GenDoc | null>(null);
// T172 未保存守卫接线（判脏与弹条都归面板自己，这里只当传声筒）：
//   pptUnsaved＝面板报上来的「未另存改动数」（0＝干净），Esc 链据它决定这枚 Esc 拦不拦；
//   pptCloseAsk＝递增计数器，+1 就是「请面板亮出它自己的关闭确认条」；
//   pptEditLoaded＝面板画面上真正载着的那份（用户取消切换时把 doc 退回它）。
const pptUnsaved = ref(0);
const pptCloseAsk = ref(0);
const pptEditLoaded = ref<GenDoc | null>(null);
function openPptEdit(doc: GenDoc): void {
  showBrowser.value = false; // 右侧一次只显一个面板，开 PPT 编辑先让位浏览器/画布
  canvasSrc.value = null;
  pptEditDoc.value = doc;
}
/** 下载卡右键：只有 PPT 才拦下浏览器原生菜单弹出编辑面板；Word/PDF/Excel 等保留「另存为」等原生右键。 */
function onDocContext(e: MouseEvent, doc: GenDoc): void {
  if (!isPptDoc(doc)) return;
  e.preventDefault();
  e.stopPropagation();
  openPptEdit(doc);
}
/** PPT 编辑结果：只把已读回验证的成品落进对话；部分保存必须明确显示失败项。 */
function onPptEditResult(payload: { doc: GenDoc; note?: string; partial?: boolean; failed?: Array<{ error: string }> }): void {
  const convId = currentId.value;
  const workingMsgs = messages.value;
  const failed = payload.failed || [];
  const detail = failed.length ? uiText('有 {0} 处没有写入。{1}', [failed.length, failed.slice(0, 2).map((f) => f.error).join('；')]) : '';
  workingMsgs.push({ role: 'user', content: payload.note || '（在线编辑了这份 PPT 的大纲）', at: Date.now() });
  workingMsgs.push({ role: 'assistant', content: payload.partial ? `这份 PPT 只保存了已验证的部分，不是全部成功。${detail}` : '已按你的编辑重新生成这份 PPT：', docs: [payload.doc], at: Date.now() });
  persistConv(convId, workingMsgs);
  scrollToBottom(true);
}
// 知识库面板打开时定位到哪个分页：'entries'（资料条目）/ 'organize'（批量整理文件夹）/ 'materials'（微信资料整理）。
const knowledgeTab = ref<'entries' | 'organize' | 'materials'>('entries');
const showSettings = ref(false); // 工作区、首页、Ctrl+K 共用设置入口。
const showConversation = ref(false); // 「对话」二级子页面（新对话/导出/清空收进这一个面板，命令面板一级只留「对话」入口）
const AccountPanel = defineAsyncComponent(() => import('../components/chat/AccountPanel.vue'));
const accountOpen = ref(false);

// 触屏设备（无物理键盘）：首屏提示别再主打"按 ⌘K"——改成"点此/点⚙"，按 A9 手机好用。
const isTouchDevice =
  typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches;
const pendingConfirm = ref<Command | null>(null); // 危险动作待确认
const hasModel = ref(true); // 是否已配置大模型（默认 true 避免闪现，挂载后核对）
let modelRequest: AbortController | undefined;
async function checkModel(forceNetwork = false) {
  // 关闭模型配置会重新查询，首次进入时的慢响应不能覆盖本次结果。
  if (asyncScope.disposed) return;
  const check = asyncScope.next('model-state');
  // 仅忽略旧结果还不够，过期请求的 401 也不能让当前用户退出登录。
  modelRequest?.abort();
  modelRequest = undefined;
  if (!auth.can('models')) return;
  const initialState = auth.bootHasModel;
  auth.bootHasModel = undefined;
  if (!forceNetwork && typeof initialState === 'boolean') {
    hasModel.value = initialState;
    return;
  }
  const request = new AbortController();
  modelRequest = request;
  // 自管取消时仍保留 API 默认的120秒超时。
  const timeout = setTimeout(() => request.abort(), 120_000);
  try {
    const r = await apiGet<{ hasModel: boolean }>('/api/models/state', { signal: request.signal });
    if (asyncScope.isCurrent(check)) hasModel.value = !!r.hasModel;
  } catch {
    if (asyncScope.isCurrent(check)) hasModel.value = true; // 查不到（如无 models 权限）就不打扰
  } finally {
    clearTimeout(timeout);
    if (modelRequest === request) modelRequest = undefined;
  }
}
/** 当前对话里所有图片（按消息顺序），供放大查看时上一张/下一张浏览（连环画/系列图）。 */
const convImages = computed<string[]>(() => messages.value.flatMap((m) => m.images || []));
// —— 图片查看/取回（2026-08-23 拆出 utils/imageview.ts·方案 7.8 状态下沉第五片）——
// 灯箱（←→翻看·显示真实分辨率）、缩略图墙（全选/反选/Shift 连选/懒加载·批量下载三档：单张直下→选文件夹直存→zip 兜底）、
// 坏图重试兜底。选择数学/翻页/命名原语为纯函数，可独立单测（imageview.test）。
const {
  lightbox, lightboxDim, onLightboxLoad, lightboxNav,
  gallery, galleryList, gallerySel, galleryBusy, galleryDone, galleryTotal, galleryLoaded,
  openGallery, onGalleryCellClick, gallerySelectAll, galleryInvert,
  downloadImage, downloadSelectedImages, zipSelectedImages, zipBusy,
  imgFailed, imgFailReason, imgDisplaySrc, onImgError, onImgLoad, retryImg,
} = useImageViewer(convImages, showToast);
watch(lightbox, (next, prev) => {
  if (prev && prev !== next) screenshotObjectUrls.revoke(prev);
}, { flush: 'sync' });
const copiedIdx = ref(-1); // 复制反馈：刚复制的消息下标，短暂显示"已复制"

function mergeSources(
  msg: ViewMessage,
  items: Array<{ source: string; ref: string; score?: number; title?: string }>,
  stats?: { mem: number; kb: number; skill: number; memTruncated: boolean; kbTruncated: boolean; empty: boolean } | null,
): void {
  // 去重合并逻辑已抽到 ../utils/sources（先到绝不被后到顶掉·真跑钉死）；这里只把结果写回消息（持久化让刷新后仍在）。
  msg.sources = mergeSourceItems(msg.sources, items);
  if (stats) msg.sourceStats = stats;
}

function plainPreview(text: string, max: number): string {
  const s = stripMarkdownToText(text);
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function flashCopied(idx: number) {
  copiedIdx.value = idx;
  setTimeout(() => {
    if (copiedIdx.value === idx) copiedIdx.value = -1;
  }, 1500);
}
/**
 * 复制整条 AI 回复——文字 + 图片一起（富文本 + 纯文本 + 第一张图的 PNG 三种口味，粘贴目标各取所需）。
 * 实现住 utils/msgcopy（与外部通道记录页同一份）。
 */
async function copyMsg(m: ViewMessage, idx: number) {
  const copied = await copyMessageRich(m.content || '', m.images || []);
  if (messages.value[idx] !== m) return;
  if (copied) flashCopied(idx);
  else showToast(uiText('复制失败'));
}
onBeforeUnmount(() => {
  stopSpeaking(); // 卸载时停掉浏览器嗓音 + 服务器音频 + 在途合成请求
  disposeMic(); // 卸载/切走时确保麦克风被释放，绝不留着红点常亮
});


const exportingIdx = ref(-1); // 正在导出 Word 的消息下标（按钮显"生成中…"、防重复点）
/** 把一条 AI 整理结果导出成真文档（Word/Excel）：交后端引擎用纯标准库生成真文件，再以中文友好名触发下载。 */
async function exportDoc(m: ViewMessage, idx: number, format: 'docx' | 'xlsx') {
  if (exportingIdx.value >= 0) return;
  const content = dedupeRepeatedBlocks(stripHarnessTags(m.content || '')).trim();
  if (!content) return;
  const convTitle = (conversations.value.find((c) => c.id === currentId.value)?.title || '').trim();
  const token = asyncScope.next('export-doc');
  exportingIdx.value = idx;
  try {
    const resp = await fetch('/api/chat/export', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
      },
      body: JSON.stringify({ content, title: '', format }),
    });
    if (!resp.ok) {
      let msg = uiText('导出失败 ({0})', [resp.status]);
      try {
        const d = (await resp.json()) as { error?: string };
        if (d?.error) msg = d.error;
      } catch {
        /* 非 JSON 响应 */
      }
      showToast(msg);
      return;
    }
    const blob = await resp.blob();
    if (!asyncScope.isCurrent(token)) return;
    saveBlob(blob, docFileName(content, convTitle) + (format === 'xlsx' ? '.xlsx' : '.docx'), downloadObjectUrls);
  } catch (e) {
    showToast(uiText('导出失败：') + ((e as Error).message || uiText('网络错误')));
  } finally {
    exportingIdx.value = -1;
  }
}
/** 该条回复是否含 Markdown 表格（有就同时给「导出 Excel」按钮——表格内容导出成 Word 会退化成文字表，Excel 才是真表格）。 */
function hasMarkdownTable(m: ViewMessage): boolean {
  return hasMarkdownTableText(m.content || ''); // 判据与缓存都在 utils/chatfmt（与外部通道记录页同一份）
}
function exportWord(m: ViewMessage, idx: number) { return exportDoc(m, idx, 'docx'); }
function exportExcel(m: ViewMessage, idx: number) { return exportDoc(m, idx, 'xlsx'); }
// —— 回复反馈：赞/踩（13 篇五·显式反馈）——
// 低摩擦地把"这条答得好不好"采下来，随消息持久化、按用户隔离（复用既有对话同步通道，无需新接口）。
const feedbackReasonIdx = ref(-1); // 正在填"踩"原因的消息下标（-1＝没展开）
const feedbackReasonText = ref('');
function closeFeedbackReason() {
  feedbackReasonIdx.value = -1;
  feedbackReasonText.value = '';
}
function persistFeedback() {
  // 反馈改的是"当前打开对话"的消息——按当前对话 id 落盘 + 同步服务端（已有通道）。
  persistConv(currentId.value, messages.value);
}
function setFeedback(m: ViewMessage, idx: number, rating: 'up' | 'down') {
  // 2026-10-19：状态迁移抽到 utils/feedback（纯函数·单测钉住「再点撤销 / 原因只跟踩走」两条规矩）。
  const next = nextFeedbackState(m.feedback, rating, Date.now());
  m.feedback = next;
  if (!next) {
    if (feedbackReasonIdx.value === idx) closeFeedbackReason();
  } else if (rating === 'down') {
    feedbackReasonIdx.value = idx; // 踩 → 展开「说说原因（可选）」
    feedbackReasonText.value = next.reason || '';
  } else {
    closeFeedbackReason(); // 赞 → 收起原因框
  }
  persistFeedback();
}
function submitFeedbackReason(m: ViewMessage) {
  if (m.feedback) {
    const r = feedbackReasonText.value.trim();
    m.feedback = { ...m.feedback, reason: r || undefined };
    persistFeedback();
  }
  closeFeedbackReason();
}
/** 回车提交守卫：中文输入法用回车「确认候选词」时不该当成"提交"（与主输入框同款：isComposing 为现代标准、keyCode===229 兜底）。
 *  反馈理由是一句中文，最容易半截被回车提交掉。 */
const savingPref = ref(false);
/**
 * 把这条"踩 + 原因"沉淀成一条长期偏好——让反馈真正驱动改进（13 篇五 → 05 篇长期记忆）。
 * 用户一句"哪里不满意"既是反馈、也是改进方向：存进「我的记忆·偏好」后，它会被**每轮注入系统提示**
 * （后端 memory.renderBlock → 引擎 run_agent(memory_block)），AI 下次**自动照着改**。
 * 全程透明可干预（范式六）：存的就是用户原话，且在「我的记忆」里随时可看/改/删——绝不偷偷学。
 */
async function rememberFromFeedback(m: ViewMessage) {
  const text = feedbackReasonText.value.trim();
  if (!text || savingPref.value) return;
  savingPref.value = true;
  if (m.feedback) {
    m.feedback = { ...m.feedback, reason: text }; // 反馈本身也一并存下（等同点"完成"）
    persistFeedback();
  }
  try {
    await addMemory('preference', text);
    showToast(uiText('已记住——我以后会照这点改进。可在「我的记忆」里查看或删除。'));
    closeFeedbackReason();
  } catch (e) {
    showToast(
      uiText('没能记住：') + ((e as Error).message || uiText('网络错误')) + uiText('——你的反馈已记下，可稍后在「我的记忆」手动添加。'),
    );
  }
  savingPref.value = false;
}
/** 把一段对话按"任务类型"粗分（13 篇 4.2 维度拆分）：扫该对话的用户消息关键词；拿不准就归"其它"——
 *  宁可少分类也不误导。纯本地判断、不外发。 */

/** 跨全部对话的赞/踩汇总（13 篇四 质量度量）：喂给「运行分析 · 质量」标签页。纯前端从本地会话聚合、不外发。 */
const feedbackStats = computed(() => {
  let up = 0;
  let down = 0;
  const recentDowns: { reason?: string; at: number; title: string }[] = [];
  const typeMap = new Map<string, { up: number; down: number }>();
  for (const c of conversations.value) {
    let cu = 0;
    let cd = 0;
    for (const m of c.messages || []) {
      const f = m.feedback;
      if (!f) continue;
      if (f.rating === 'up') {
        up++;
        cu++;
      } else if (f.rating === 'down') {
        down++;
        cd++;
        recentDowns.push({ reason: f.reason, at: f.at, title: c.title || uiText('新对话') });
      }
    }
    if (cu || cd) {
      const userText = (c.messages || [])
        .filter((m) => m.role === 'user')
        .map((m) => (m.content || '').toLowerCase())
        .join(' ');
      const type = classifyTask(userText);
      const e = typeMap.get(type) || { up: 0, down: 0 };
      e.up += cu;
      e.down += cd;
      typeMap.set(type, e);
    }
  }
  recentDowns.sort((a, b) => b.at - a.at);
  const byType = [...typeMap.entries()]
    .map(([type, v]) => ({ type, up: v.up, down: v.down, total: v.up + v.down }))
    .filter((t) => t.total > 0)
    .sort((a, b) => b.total - a.total);
  return { up, down, recentDowns: recentDowns.slice(0, 12), byType };
});
/** 运行日志 / 活动（13 篇 模块13 运行日志）：把本地各对话的 AI 回复汇成一条时间线——
 *  何时、哪个对话、用了什么工具、被赞/踩、是否失败。纯前端从本地会话聚合、按用户隔离、不外发。 */
const activityLog = computed(() => {
  const rows: {
    at: number;
    convId: string;
    title: string;
    preview: string;
    tools: string[];
    rating?: 'up' | 'down';
    error: boolean;
  }[] = [];
  for (const c of conversations.value) {
    const title = c.title || uiText('新对话');
    for (const m of c.messages || []) {
      if (m.role !== 'assistant') continue;
      const hasTools = !!(m.tools && m.tools.length);
      if (!m.at && !m.content && !hasTools && !m.error) continue; // 跳过空壳/占位
      // 工具调用按友好名归并计数（同名多次 → "联网搜索×3"）
      const counts = new Map<string, number>();
      for (const t of m.tools || []) {
        const n = toolLabel(t.name);
        counts.set(n, (counts.get(n) || 0) + 1);
      }
      rows.push({
        at: m.at || 0,
        convId: c.id,
        title,
        preview: plainPreview(m.content || '', 70),
        tools: [...counts.entries()].map(([n, k]) => (k > 1 ? `${n}×${k}` : n)),
        rating: m.feedback?.rating,
        error: !!m.error,
      });
    }
  }
  rows.sort((a, b) => b.at - a.at);
  return rows.slice(0, 50);
});
/** 我的交付物（11 篇 文件与交付物）：把各对话里 AI 生成的文档(docs)、图片(images)、视频(videos)汇总按时间倒序，
 *  喂给「我的交付物」面板（面板再按扩展名分成 图片/视频/音频/Word/PPT/Excel/PDF/其他 选项卡）。
 *  纯前端从本地会话聚合（对话里只存同源小链接）、按用户隔离、不外发。
 *  docs 带上 mime——音频交付物（生成的音乐/语音）就藏在 docs 里，面板据 mime/扩展名把它归到「音频」页。 */
const deliverables = computed(() => {
  const docs: { url: string; name: string; ext?: string; mime?: string; savedPath?: string; title: string; at: number; convId: string }[] = [];
  const images: { src: string; title: string; at: number; convId: string }[] = [];
  const videos: { src: string; title: string; at: number; convId: string }[] = [];
  for (const c of conversations.value) {
    const title = c.title || uiText('新对话');
    for (const m of c.messages || []) {
      if (m.role !== 'assistant') continue;
      const at = m.at || 0;
      for (const d of m.docs || [])
        docs.push({ url: d.url, name: d.name, ext: d.ext, mime: d.mime, savedPath: d.savedPath, title, at, convId: c.id });
      for (const s of m.images || []) images.push({ src: s, title, at, convId: c.id });
      for (const v of m.videos || []) videos.push({ src: v, title, at, convId: c.id });
    }
  }
  docs.sort((a, b) => b.at - a.at);
  images.sort((a, b) => b.at - a.at);
  videos.sort((a, b) => b.at - a.at);
  return { docs, images, videos };
});
/**
 * 我的交付物「批量删除」：把选中的同源 URL 交后端删盘（POST /api/media/delete，只删属于本人、存在的文件、幂等），
 * 删盘成功后再把这些 URL 从各对话消息的 images/videos/docs 引用里抹掉，并落盘 IndexedDB + 同步服务端——
 * 面板据这些引用聚合，引用一抹卡片即消失。**次序不能反**：先删盘再抹引用；
 * 删盘失败（网络/权限）就明说、绝不动引用，杜绝"卡片没了、文件还占着盘"的假象（篇11 交付物治理）。
 */
async function onDeleteDeliverables(urls: string[]): Promise<void> {
  const list = Array.from(new Set((urls || []).filter((u) => typeof u === 'string' && u)));
  if (!list.length) return;
  try {
    await apiPost('/api/media/delete', { urls: list });
  } catch (e) {
    window.alert(uiText('删除失败：') + ((e as Error)?.message || uiText('请检查网络后重试')) + uiText('。文件未删除，可稍后再试。'));
    return;
  }
  await ensureAllLoaded(); // T55：清引用要覆盖全部会话（未加载的也藏着引用），先拉齐再扫
  const gone = new Set(list);
  const touched: Conversation[] = [];
  for (const c of conversations.value) {
    let changed = false;
    for (const m of c.messages || []) {
      if (Array.isArray(m.images) && m.images.some((s) => gone.has(s))) {
        m.images = m.images.filter((s) => !gone.has(s));
        changed = true;
      }
      if (Array.isArray(m.videos) && m.videos.some((s) => gone.has(s))) {
        m.videos = m.videos.filter((s) => !gone.has(s));
        changed = true;
      }
      if (Array.isArray(m.docs) && m.docs.some((d) => gone.has(d.url))) {
        m.docs = m.docs.filter((d) => !gone.has(d.url));
        changed = true;
      }
    }
    if (changed) touched.push(c);
  }
  if (touched.length) {
    await writeConversations();
    for (const c of touched) pushConvToServer(c);
  }
}
/** 取中文友好文件名：优先内容首个标题行，否则对话标题，再不行"整理结果"；净化非法字符 + 附日期时间。 */
function docFileName(content: string, titleOverride?: string): string {
  const fallback = titleOverride !== undefined
    ? titleOverride
    : (conversations.value.find((c) => c.id === currentId.value)?.title || '').trim();
  return docFileNameFrom(content, fallback);
}
// 代码块「复制」键的点击处理已抽到 utils/clipboard.ts 的共享 onCodeCopyClick（三处渲染面共用·模板里 @click 直接挂它）。

const attachments = ref<Attachment[]>([]);
// 篇19·操作电脑·该会话开关：开着才让助手「看屏幕 + 在你逐步确认下真点击/打字」。**默认关、且刻意不持久化**——
//   每次刷新都回到关（fail-closed：高危能力绝不悄悄留在开的状态），由机主每次有意打开（对应「我现在不用电脑」那个有意的窗口）。
//   仅本机管理员可见可用（后端也只对 admin 放行）；开关开＝同时给「看屏幕」与「真动手」，但每个改动动作仍逐个弹确认卡。
const operateOn = ref(false);
// —— 草稿持久化（治"刷新就丢" + "串对话"）：把"已上传待发送的音视频附件 + 草稿文字"按**对话**分表存本地。——
// 音视频上传到服务端后只是个小 URL（原文件在服务端硬盘上），存下这个 URL，刷新就能接着发；
// 不存大图/大文件的 base64（怕撑爆本地库，那类丢了也容易重加）。按用户命名空间隔离，别串号。
// ★按对话分表（用户 2026-07-08）：以前是"整个账号一条全局草稿"，在 A 对话打了半句没发、点开 B，
//   那半句会跟着跑进 B 的输入框（乱、还可能误发到 B）。现在每个对话各自记住自己的草稿，切对话各回各的。
//   分表读写/修剪的纯逻辑在 utils/drafts.ts（可被门禁直接跑）；这里只管 localStorage 存取与输入区联动。
// 最近活跃对话的"同步快照"键：发送那一刻同步写一条到 localStorage，异步落库(IndexedDB/服务端)
// 若没来得及（发出即极快刷新），加载时从这里把对话捞回来 → 在飞作业能重连、音频卡/进度不丢。
const LIVE_KEY = (): string => 'owlagent-live:' + (auth.user?.username || 'default');
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let restoringDraft = false;
function cancelDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = undefined;
  window.removeEventListener('beforeunload', flushDraft);
}
function flushDraft() {
  if (draftTimer === undefined) return;
  cancelDraftSave();
  persistDraft();
}
function onDraftVisibilityChange() {
  if (document.hidden) flushDraft();
}
// 给侧栏的"一眼预览"：对话 id → 一小段草稿预览文字（只把预览下发给侧栏，不外泄附件内部结构）。
const sessionAttachments = useSessionAttachments(() => auth.user?.username || '', showToast);
const draftSlot = (id: string) => isListedConv(id) ? id : '';
const draftPreviews = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {};
  for (const [id, d] of Object.entries(draftMap.value)) {
    const p = draftPreview(d);
    if (p) out[id] = p;
  }
  for (const [id, { files }] of sessionAttachments.entries) {
    if (id && !out[id]) out[id] = draftPreview({ atts: files });
  }
  return out;
});
/** 把某对话的草稿恢复进输入区（切到该对话/刷新后调用）。**先清空当前输入区再填**，避免上一个对话的残留串过来。 */
function loadDraftInto(convId: string): void {
  readDraftPayload(convId, (d) => {
    input.value = d.input || '';
    const cached = sessionAttachments.take(draftSlot(convId), d);
    if (cached) {
      attachments.value = cached;
      return;
    }
    attachments.value = [];
    for (const a of d.atts || []) {
      if (a.kind === 'media' && a.mediaUrl)
        attachments.value.push(
          reactive<Attachment>({ name: a.name || '音视频', mime: a.mime || '', kind: 'media', mediaUrl: a.mediaUrl, durationSec: a.durationSec }),
        );
      else if (a.kind === 'text' && a.text)
        attachments.value.push(reactive<Attachment>({ name: a.name || '文件', mime: a.mime || '', kind: 'text', text: a.text }));
    }
  });
}
/** 切换对话：先把"离开的这个对话"的草稿存好，再把"进入的对话"的草稿取回输入区。放在 currentId 变更点统一调。 */
function switchDraft(nextConvId: string, discard = false): void {
  // 没真的换对话（点了正打开着的这个）→ 什么都不动：避免在原地把输入区/附件重建，反而把正在上传的附件弄丢。
  if (nextConvId === currentId.value) return;
  // 只保存真正编辑过的内容。自动打开历史记录不能拿本页的旧快照覆盖别的标签页。
  if (!discard && draftSlot(currentId.value) === draftSlot(nextConvId)) return;
  flushDraft();
  pauseAttachments();
  if (!discard) sessionAttachments.keep(draftSlot(currentId.value), currentDraftPayload(), attachments.value);
  restoringDraft = true;
  try { loadDraftInto(nextConvId); }
  finally { restoringDraft = false; }
}
const fileInput = ref<HTMLInputElement | null>(null);
// 添加音视频或 GLB 时由附件管线按需探测。打开历史对话时无需先加载本地语音服务的网络客户端。
const mediaCaps = ref<MediaCapabilities>({
  pipeline: false,
  packagePresent: false,
  asrUp: false,
  canTranscribe: false,
});
// 是否已进入"对话页"（首屏问候只在首次进入前出现；进入后点新对话不再跳回首屏）。
const entered = ref(false);
watch(entered, adjustDetails);

// 面板显隐状态表（注册表 showKey → show* ref）：注册表驱动的分发经这里改状态；模板 v-if 照旧读 show* ref·零改动。
const panelState: Record<string, Ref<boolean>> = {
  showConversation, showSettings, showModels, showExpert, showTranslate, showMemory, showLessons,
  showJobs, showProfiles, showFiles, showStudio, showSkills, showChannels, showPlugins, showRpa,
  showMcp, showKnowledge, showLogs, showGateways, showGroupChat, showBigData, showUsers, showCleanup, showProjects,
};
// 面板插件的「循环挂载」三件套（2026-08-23·「UI 也是插件」第二刀）：模板一处循环，属性/事件在这里按 key 配线。
const panelMounts = PANEL_PLUGINS.filter((p) => p.component && p.showKey);
const historyReady = ref(false);
const motionAllowed = computed(() => pageVisible.value && !reduceMotionActive.value &&
  !accountOpen.value && !showBrowser.value && !Object.values(panelState).some(panel => panel.value));
const animateWelcome = computed(() => historyReady.value && !messages.value.length && motionAllowed.value);

// T55 懒加载配套：用户分析（projects）与交付物（files）两面板要扫全部会话体——打开前先全量拉齐，
// 面板 props 是响应式重算的（conversations 一变即刷新），不会因异步加载而少数据；关闭后 LRU 自然回收。
watch(showProjects, (on) => { if (on) void ensureAllLoaded(); });
watch(showFiles, (on) => { if (on) void ensureAllLoaded(); });
function closePanelByKey(key: string): void {
  const p = PANEL_PLUGINS.find((x) => x.key === key);
  if (p?.showKey && panelState[p.showKey]) {
    panelState[p.showKey].value = false;
    // 设置弹窗由浏览器恢复焦点。只有入口已经卸载时才回到对话输入框。
    if (key === 'settings') {
      nextTick(() => {
        if (document.activeElement === document.body) focusComposerInput();
      });
    } else {
      focusComposerInput();
    }
  }
}
function panelPropsOf(key: string): Record<string, unknown> {
  // 内容层：把状态值传给组件的对应 prop（journal→convId / canvas→src / pptedit→doc）
  const lp = LAYER_PLUGINS.find((x) => x.key === key);
  if (lp?.valueProp) {
    const base = { [lp.valueProp]: layerState[lp.stateKey]?.value };
    if (key === 'journal') return { ...base, scope: historyDirectory.scope };
    // T172：带未保存守卫的层多收一个 closeAsk 信号（Esc 命中时 +1，请它亮自己的确认条）。
    return lp.guarded ? { ...base, closeAsk: pptCloseAsk.value } : base;
  }
  switch (key) {
    case 'settings':
      return { commands: commands.value };
    case 'conversation':
      return {
        canExport: messages.value.length > 0,
        clearCount: Math.max(0, Math.max(conversations.value.length, historyDirectory.total) - generatingIds.value.length),
      };
    case 'plugins':
      return { panels: authorizedPanels.value.filter(p => !p.route) };
    case 'memory':
      return { initialTab: memoryTab.value };
    case 'knowledge':
      return { initialTab: knowledgeTab.value };
    case 'projects':
      // 用户分析（原「运行分析」并入）：质量/活动数据照旧由本地会话聚合传入——面板内只在「看本人」时显示这两块。
      return { feedback: feedbackStats.value, activity: activityLog.value, selfName: auth.user?.username || '' };
    case 'files':
      return { docs: deliverables.value.docs, images: deliverables.value.images, videos: deliverables.value.videos };
    default:
      return {};
  }
}
function panelEventsOf(key: string): Record<string, (...args: never[]) => void> {
  const base = { close: () => closePanelByKey(key) };
  switch (key) {
    case 'settings':
      return { ...base, run: runCommand, logout: logoutAndReturnToLogin };
    case 'models':
      return { close: () => { showModels.value = false; void checkModel(true); } };
    case 'plugins':
      return { ...base, 'open-mcp': () => {
        if (!auth.can('plugins') || !isPanelEnabled('mcp')) return;
        showPlugins.value = false;
        showMcp.value = true;
      } };
    case 'profiles':
      return { ...base, switched: onRoleSwitched };
    case 'files':
      return {
        ...base,
        'open-image': (src: string) => { lightbox.value = src; },
        'open-conv': (id: string) => { showFiles.value = false; openConversation(id); },
        delete: onDeleteDeliverables,
      };
    case 'projects':
      return { ...base, 'open-conv': (id: string, owner: string) => { showProjects.value = false; void openProjectConversation(id, owner); } };
    case 'lessons':
      return { ...base, 'open-conv': (id: string) => { showLessons.value = false; openConversation(id); } };
    case 'skills':
      return { ...base, use: selectSkill };
    case 'rpa':
      return { ...base, analyze: onRpaAnalyze };
    case 'conversation':
      return { ...base, new: onConvNew, export: onConvExport, clear: onConvClearAll };
    case 'journal':
      return { close: () => closeLayerByKey(key), forked: onJournalForked };
    case 'canvas':
      return { close: () => closeLayerByKey(key), result: onCanvasResult };
    case 'pptedit':
      return {
        close: () => closeLayerByKey(key),
        result: onPptEditResult,
        // T172：面板报「未另存几处」（0＝干净）；干净那一刻顺手记下画面上载着的这份，供取消切换时退回。
        unsaved: (n: number) => { pptUnsaved.value = n; if (!n) pptEditLoaded.value = pptEditDoc.value; },
        'doc-revert': () => { pptEditDoc.value = pptEditLoaded.value; },
      };
    case 'browser':
    case 'channel-records':
      return { close: () => closeLayerByKey(key) };
    default:
      return base;
  }
}

// 工作区、设置搜索与实际分发共用同一份可用面板列表。
const authorizedPanels = computed(() => PANEL_PLUGINS.filter((p) =>
  (!p.adminOnly || auth.user?.role === 'admin') && (!p.perm || auth.can(p.perm)),
).map((panel) => ({
  ...panel,
  label: uiText(panel.label),
  hint: uiText(panel.hint),
  keywords: [panel.keywords, panel.label, uiText(panel.label)].join(' '),
})));
const availablePanels = computed(() => authorizedPanels.value.filter(p => isPanelEnabled(p.key)));
const canLogout = computed(() => app.publicMode && !auth.isImpersonating);
/**
 * 退出登录（云端版·2026-09-17 补上：此前界面上根本没有这个入口，普通用户退不出、也换不了账号）：
 * 通知服务端作废这次登录并清掉看图 cookie → 清本地登录态 → 整页重载回登录页（内存里的对话、面板状态一并清干净）。
 * 正在录屏时先拦下：整页重载会打断录制。
 */
async function logoutAndReturnToLogin(): Promise<void> {
  if (!canLogout.value) return;
  if (studioRecordingActive.value) {
    showToast(uiText('正在录屏，先停止录制再退出登录'));
    return;
  }
  if (!window.confirm(uiText('确定退出登录吗？'))) return;
  try {
    await apiPost('/api/auth/logout', {});
  } catch {
    /* 服务端没接到也照常退出：本地登录态照清，下次登录会重新下发 */
  }
  auth.clear();
  window.location.hash = '#/login';
  window.location.reload();
}
function onMenuSelect(key: string) {
  if (key === 'act:theme') { app.toggleTheme(); return; }
  if (key === 'act:workbench') {
    if (entered.value) workbenchOpen.value = !workbenchOpen.value;
    else {
      toggleDetails();
      nextTick(() => sidebar.value?.openDrawer());
    }
    return;
  }
  sidebar.value?.dismissDrawer();
  if (key === 'settings') { showSettings.value = true; return; }
  if (key === 'exit-impersonation') { void onExitImpersonation(); return; }
  if (!detailLayout.matches) workbenchOpen.value = false;
  if (key === 'account') {
    accountOpen.value = !!auth.user;
    return;
  }
  executeCommand(key);
}

const themeAction = computed(() => app.theme === 'dark' ? uiText('切换为浅色外观') : uiText('切换为深色外观'));
const commands = computed<Command[]>(() => {
  const quick: Command[] = [
    { key: 'act:new', label: uiText('新建对话'), hint: uiText('开启一条全新对话（/new · {0}）', [hotkeyLabel(newChatKeys)]), icon: ICONS.chat, group: 'search', keywords: 'new 新建对话 xinduihua 新聊天 reset altn ' + uiText('new 新建对话 xinduihua 新聊天 reset altn') },
    { key: 'act:diff', label: uiText('查看本次改动总览'), hint: uiText('列出本次对话改过的全部文件，对比或批量还原（/diff）'), icon: ICONS.files, group: 'chat', keywords: 'diff 改动总览 gaidong 对比 duibi 还原 revert changes ' + uiText('diff 改动总览 gaidong 对比 duibi 还原 revert changes') },
    { key: 'act:workbench', label: uiText('展开或收起对话工作台'), hint: uiText('切换右侧对话工作台（/workbench · {0}）', [hotkeyLabel('Mod+J')]), icon: ICONS.motion, group: 'search', keywords: 'workbench 任务工作台 gongzuotai 进度 步骤 ctrlj ' + uiText('workbench 任务工作台 gongzuotai 进度 步骤 ctrlj') },
    { key: 'act:sidebar', label: uiText('展开 / 收起左侧对话栏'), hint: uiText('切换左侧历史对话列表（{0}）', [hotkeyLabel('Mod+B')]), icon: ICONS.history, group: 'chat', keywords: 'sidebar 侧栏 celan 对话列表 历史 ctrlb ' + uiText('sidebar 侧栏 celan 对话列表 历史 ctrlb') },
    { key: 'act:minimal', label: app.minimalMode ? uiText('关闭极简模式') : uiText('开启极简模式'), hint: uiText('切换极速直答模式（/minimal）'), icon: ICONS.skill, group: 'chat', keywords: 'minimal 极简模式 jijian 极速 fast ' + uiText('minimal 极简模式 jijian 极速 fast') },
    { key: 'act:theme', label: themeAction.value, hint: uiText('一键切换深色 / 浅色界面主题'), icon: ICONS.palette, group: 'search', keywords: 'theme 深色 浅色 外观 dark light 主题 ' + uiText('theme 深色 浅色 外观 dark light 主题') },
  ];
  const panels = availablePanels.value.map(({ key, label, hint, icon, group, keywords, perm }) =>
    ({ key, label, hint, icon, group, keywords, perm }));
  if (auth.user) quick.push({
    key: 'act:account', label: auth.canSwitchUser ? uiText('切换用户') : uiText('我的账号'),
    hint: uiText('查看当前账号与登录身份'), icon: ICONS.users, group: 'accounts', keywords: '账号 用户 切换用户 account ' + uiText('账号 用户 切换用户 account'),
  });
  if (canLogout.value) quick.push({
    key: 'act:logout', label: uiText('退出登录'), hint: uiText('结束当前登录并返回登录页'),
    icon: ICONS.logout, group: 'accounts', keywords: '登出 logout ' + uiText('登出 logout'),
  });
  return [...panels, ...quick];
});
function runCommand(key: string) {
  const cmd = commands.value.find((c) => c.key === key);
  if (!cmd) return;
  showSettings.value = false;
  if (cmd.danger) {
    pendingConfirm.value = cmd; // 危险动作：先弹确认卡（14 篇 2.3）
    return;
  }
  executeCommand(key);
}
function confirmPending() {
  const cmd = pendingConfirm.value;
  pendingConfirm.value = null;
  if (cmd) executeCommand(cmd.key);
}
// 「对话」二级子页面里三个动作的处理（面板只发事件、逻辑在这里）：先收起面板再执行。
function onConvNew() {
  showConversation.value = false;
  newChat(true);
}
function onConvExport() {
  showConversation.value = false;
  exportConversation();
}
let clearSnapshot: string[] = [];
let checkingClear = false;
async function onConvClearAll() {
  if (checkingClear) return;
  checkingClear = true;
  try {
    const ids = await allConversationIds();
    const jobs = await listJobs(ids, historyHeaders(historyDirectory.scope), true);
    if (!showConversation.value || asyncScope.disposed) return;
    const keep = new Set([...generatingIds.value, ...jobs.filter(j => !j.done).map(j => j.convId)]);
    clearSnapshot = ids.filter(id => !keep.has(id));
    if (!clearSnapshot.length) { showToast(uiText('暂无可清空的对话')); return; }
    showConversation.value = false;
    pendingConfirm.value = {
      key: 'clearAll',
      label: uiText('清空全部对话记录'),
      group: '对话',
      danger: true,
      confirm: {
        title: '清空当前角色的全部对话？',
        detail: (uiText('将删除') + ' ') + clearSnapshot.length + (' ' + uiText('条对话及其独有附件，包含置顶和更早的记录。正在生成的对话会保留。此操作不可撤销。')),
        okText: uiText('清空'),
      },
    };
  } catch {
    showToast(uiText('未能核对全部历史，请检查连接后重试。未删除任何对话。'));
  } finally {
    checkingClear = false;
  }
}
function executeCommand(key: string) {
  if (key === 'act:account') { onMenuSelect('account'); return; }
  if (key === 'clearAll') { void clearAllConversations(); return; }
  if (key === 'act:new') { newChat(true); return; }
  if (key === 'act:diff') { openChangesOverview(); return; }
  if (key === 'act:workbench') { toggleDetails(); return; }
  if (key === 'act:sidebar') {
    if (!detailLayout.matches) workbenchOpen.value = false; // 窄窗口里工作台是盖上来的，不收起就挡住侧栏
    entered.value = true;
    nextTick(() => window.dispatchEvent(new CustomEvent('owlagent:toggle-sidebar')));
    return;
  }
  if (key === 'act:minimal') {
    app.setMinimalMode(!app.minimalMode);
    showToast(app.minimalMode ? uiText('已开启极简模式') : uiText('已切回标准模式'));
    return;
  }
  if (key === 'act:theme') { app.toggleTheme(); return; }
  // 注册表驱动分发（2026-08-23）：子页签预设（tab）→ 跳路由（route）→ 开面板（showKey 经 panelState 改显隐）。
  const p = availablePanels.value.find((x) => x.key === key);
  if (!p) return;
  if (p.tab) {
    if (p.tab.ref === 'memoryTab') memoryTab.value = p.tab.value as 'memory' | 'brand';
    else knowledgeTab.value = p.tab.value as 'entries' | 'organize' | 'materials';
  }
  if (p.route) {
    void router.push(p.route);
    return;
  }
  if (p.showKey && panelState[p.showKey]) panelState[p.showKey].value = true;
}

function runSlashCommand(cmdKey: string): void {
  if (cmdKey === 'new') { newChat(true); return; }
  if (cmdKey === 'diff') { openChangesOverview(); return; }
  if (cmdKey === 'workbench') {
    toggleDetails();
    return;
  }
  if (cmdKey === 'minimal') {
    app.setMinimalMode(!app.minimalMode);
    showToast(app.minimalMode ? uiText('已开启极简模式') : uiText('已切回标准模式'));
    return;
  }
  executeCommand(cmdKey);
}
async function clearAllConversations() {
  // 只处理用户确认时的那一批。确认期间别的窗口也可能启动了任务。
  const snapshot = clearSnapshot;
  clearSnapshot = [];
  if (!snapshot.length || checkingClear) return;
  checkingClear = true;
  try {
    const jobs = await listJobs(snapshot, historyHeaders(historyDirectory.scope), true);
    if (asyncScope.disposed) return;
    const keep = new Set([...generatingIds.value, ...jobs.filter(j => !j.done).map(j => j.convId)]);
    const removed = snapshot.filter(id => !keep.has(id));
    if (!removed.length) { showToast(uiText('正在生成的对话已保留')); return; }
    removeConversations(removed);
    historyDirectory.next = '';
    historyDirectory.total = conversations.value.length;
  } catch {
    showToast(uiText('无法核对正在运行的任务，未删除任何对话。请稍后再试。'));
  } finally {
    checkingClear = false;
  }
}
/** 复制一张图片到剪贴板（可直接粘贴到微信/文档等）：一律转成 PNG（剪贴板只收 PNG）·实现住 utils/msgcopy。 */
async function copyImage(src: string | null) {
  if (!src) return;
  try {
    await copyImageAsPng(src);
    showToast(uiText('图片已复制，可直接粘贴'));
  } catch (e) {
    showToast(uiText('复制失败（可改用"下载"）：') + ((e as Error).message || uiText('该环境不支持复制图片')));
  }
}
/**
 * 导出当前对话为「可阅读的网页文档」(.html)：双击用浏览器打开就是一篇排版干净的对话，
 * 文字是渲染好的（无 Markdown 记号）、图片内嵌（inlineImg·取不到保留原地址），方便保存与阅读，也可一键打印成 PDF。
 * 纯前端 Blob 下载：同源、UTF-8、文件名净化，不碰服务器路径。
 */
async function exportConversation(convId?: string) {
  // 指定对话则导出那一条（右键某条记录用）；不指定则导出当前对话（命令面板用）。
  const id = convId || currentId.value;
  const token = asyncScope.next(`export-conversation:${id}`);
  const conv = conversations.value.find((c) => c.id === id);
  if (id !== currentId.value && conv && !Array.isArray(conv.messages)) await ensureConvLoaded(id); // T55：导出未加载会话先拉体
  const msgs = id === currentId.value ? messages.value : conversations.value.find((c) => c.id === id)?.messages;
  if (!msgs?.length) { showToast(uiText('这条对话暂无可导出的消息')); return; }
  const title = conv?.title || '对话';
  const esc = (s: string) =>
    s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] || c);
  const blocks: string[] = [];
  for (const m of msgs) {
    const who = m.role === 'user' ? '我' : 'AI';
    const cls = m.role === 'user' ? 'me' : 'ai';
    // 导出用"干净渲染"：导出的静态文档里绝不该出现界面用的"复制"按钮/语言标签（它们在导出文件里不可用、还会乱排版）。
    let body = m.content ? renderMarkdownPlain(m.content) : '';
    if (m.images?.length) {
      // 把图片内嵌进导出文件——离线打开也能看（自包含，不依赖服务器）。
      const inlined = await Promise.all(m.images.map((s) => inlineImg(s)));
      body += inlined.map((s) => `<img src="${esc(s)}" alt="图片"/>`).join('');
    }
    if (m.files?.length) body += `<div class="files">附件：${esc(m.files.map((f) => f.name).join('、'))}</div>`;
    blocks.push(`<div class="msg ${cls}"><div class="who">${who}</div><div class="body">${body}</div></div>`);
  }
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
body{font-family:system-ui,'Microsoft YaHei','PingFang SC',sans-serif;max-width:760px;margin:30px auto;padding:0 18px;line-height:1.75;color:#1b2333;background:#f6f8ff}
h1{font-size:22px;margin-bottom:18px}
.msg{margin:16px 0;padding:14px 16px;border-radius:14px;background:#fff;box-shadow:0 2px 12px rgba(60,80,160,.08)}
.msg.me{background:#eef2ff}
.who{font-weight:700;color:#5b7cf0;margin-bottom:6px;font-size:13px}
.body img{max-width:100%;border-radius:10px;margin:8px 0;display:block}
.body pre{background:#0d1117;color:#e6edf3;padding:12px;border-radius:8px;overflow:auto}
.body code{background:#eef1ff;padding:1px 5px;border-radius:4px}
.body table{display:block;width:max-content;max-width:100%;overflow-x:auto;border-collapse:collapse;margin:8px 0}
.body th,.body td{border:1px solid #d5dcec;padding:6px 10px}
.body th{background:#eef2ff}
.files{color:#5a6680;font-size:13px;margin-top:6px}
.foot{color:#8a94a8;font-size:12px;margin-top:26px;text-align:center}
</style></head><body><h1>${esc(title)}</h1>${blocks.join('')}<div class="foot">由 OwlAgent 导出</div></body></html>`;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  if (!asyncScope.isCurrent(token)) return;
  const safe = title.replace(/[\\/:*?"<>|\n\r]/g, '_').slice(0, 40) || '对话';
  saveBlob(blob, `${safe}.html`, downloadObjectUrls);
}

const conversations = ref<Conversation[]>([]);
const topbar = ref<HTMLElement>();
watch(topbar, (bar, _, clear) => {
  if (!bar) return;
  const size = new ResizeObserver(([entry]) => {
    // WebKit 首次布局前可能先发 0×0 通知。此时读取几何尺寸会在同一帧重排。
    if (!entry.contentRect.width && !entry.contentRect.height) return;
    const height = entry.borderBoxSize?.[0]?.blockSize ?? bar.getBoundingClientRect().height;
    bar.parentElement?.style.setProperty('--chat-header-height', height + 'px');
  });
  size.observe(bar, { box: 'border-box' });
  clear(() => size.disconnect());
});

const chatTitle = computed(() => conversations.value.find(c => c.id === currentId.value)?.title || uiText('新对话'));
const actionTurn = computed(() => confirmationTurn(messages.value));

function locateTurn(index: number) {
  if (!messages.value[index]) return;
  const session = currentId.value;
  if (!detailLayout.matches) workbenchOpen.value = false;
  visibleCount.value = Math.max(visibleCount.value, messages.value.length - index);
  nextTick(() => {
    if (session !== currentId.value) return;
    const turn = threadEl.value?.querySelector<HTMLElement>('[data-turn="' + index + '"]');
    if (!turn) return;
    turn.tabIndex = -1;
    turn.focus({ preventScroll: true });
    turn.scrollIntoView({ block: 'center' });
    if (motionAllowed.value) turn.animate([ // 同色阴影往外多铺 6px，字不顶着色块的边
      { backgroundColor: 'var(--accent-glow)', boxShadow: '0 0 0 6px var(--accent-glow)' },
      { backgroundColor: 'transparent', boxShadow: '0 0 0 6px transparent' },
    ], 1100);
  });
}

function copyTurn(index: number) {
  const message = messages.value[index];
  if (message) void copyMsg(message, index);
}

function draftReview(index: number, taskTitle: string, reason: string) {
  if (sending.value || !messages.value[index]) return;
  if (input.value.trim() || attachments.value.length) {
    showToast(uiText('输入框已有草稿或附件，请先处理后再起草核对请求'));
    return;
  }
  const title = taskTitle.trim().slice(0, 90);
  const item = reason.trim().slice(0, 160);
  input.value = '请核对' + (title ? '「' + title + '」的执行结果' : '这次任务的执行结果') +
    (item && item !== title ? '，重点检查「' + item + '」' : '') +
    '。对照已有文件和记录，说明哪些已完成、哪些还缺证据，并给出下一步建议。先不要修改文件或重新执行操作。';
  if (!detailLayout.matches) workbenchOpen.value = false;
  focusComposerInput(true);
}

function locateLiveTurn() {
  const index = actionTurn.value;
  if (!detailLayout.matches) workbenchOpen.value = false;
  if (index < 0) { scrollToBottom(true); return; }
  visibleCount.value = Math.max(visibleCount.value, messages.value.length - index);
  nextTick(() => {
    const turn = threadEl.value?.querySelector('[data-turn="' + index + '"]');
    const card = turn?.querySelector<HTMLElement>('.confirm-card, .plans-card');
    if (!card) return;
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  });
}
// 本地离线缓存的常规容量。首页按页加载，服务端保留完整历史。
const MAX_CONVERSATIONS = 300;
// 会话列表可能晚于用户输入。先给首屏草稿自己的 ID，避免草稿短暂归在空键下。
const currentId = ref(newId());
/** —— 语音朗读（模块20 语音TTS）—— 状态机整族在 utils/speakrun（2026-08-24 第七片状态下沉）：
 *  这里只挂一台控制器、拿回模板与流式层的接线件；依赖（语音偏好/登录态/当前对话/markdown→纯文本）注入。 */
const { ttsSupported, speakingIdx, speakMsg, autoSpeakOnDelta, speakFeedDone, speakFeedAbort, stopSpeaking, stopSpeakForConv } =
  createSpeakController({ app, auth, currentId, mdToPlainText });
/** —— 麦克风语音输入·流式 —— 状态机整族在 utils/micinput（2026-08-24 第八片状态下沉）：
 *  这里只挂一台控制器、拿回模板接线件；依赖（登录态/输入框草稿）注入。 */
const { micState, onMicClick, disposeMic } = createMicInput({ auth, input });
// 中途切换会话或关闭语音输入，权限结果及在途识别不得落入下一个草稿。
watch(currentId, disposeMic, { flush: 'sync' });
watch(() => app.voiceInput, enabled => { if (!enabled) disposeMic(); }, { flush: 'sync' });
// 草稿生命周期（打字保存→切对话恢复→发出清掉→全新对话专槽）已收口到 utils/draftManage 组合式（2026-08-23 拆出·
//   2026-08-25 修两处语义偏差后正式接线：真对话从没存过草稿也进分表·全新空对话从待发专槽接得回）；这里只挂一台、拿回接线件。
/** 会话列表 CRUD（在列表判定/重命名/置顶/移除/插入）已收口到 utils/conversationCrud 组合式（2026-08-23 拆出·2026-08-25 对齐生产语义后接线）。 */
const { isListedConv, renameConversation: crudRename, togglePin: crudTogglePin, removeFromList, prependConv } = useConversationCrud(conversations);
const {
  draftMap, draftSaveFailed, retryDraftSave, readDraftMap, writeDraftMap, writePendingNewDraft,
  persistDraft, currentDraftPayload, clearDraft: clearSavedDraft, loadDraftInto: readDraftPayload,
} = useDraftManagement(input, attachments, currentId, () => auth.user?.username || '', isListedConv);
function clearDraft() {
  cancelDraftSave();
  clearSavedDraft();
}
function retrySavingDrafts() {
  flushDraft();
  const result = retryDraftSave();
  if (result === 'saved') {
    showToast(uiText('草稿已保存'));
    focusComposerInput();
  } else if (result === 'conflict') {
    showToast(uiText('另一页更新了同一份草稿。本页内容暂时单独保留，关闭前请先复制。'));
  } else {
    showToast(uiText('仍然无法保存草稿。请检查浏览器的存储权限和剩余空间。'));
  }
}

// 读取本用户的待发草稿后再监听输入。首次打开历史对话时，空白占位不能覆盖该草稿。
loadDraftInto(currentId.value);
let editedDuringLoad = false;
// 组词期间 v-model 还没有收到汉字。目录若刚返回，保留新对话；正文若已在加载，等上屏再换输入框。
let welcomeComposition: Promise<void> | undefined;
let resolveComposition: (() => void) | undefined;
function beginWelcomeComposition(event: CompositionEvent) {
  if (historyReady.value || !(event.target instanceof HTMLTextAreaElement) || !event.target.classList.contains('composer-input')) return;
  editedDuringLoad = true;
  welcomeComposition ??= new Promise<void>(done => { resolveComposition = done; });
}
function endWelcomeComposition() {
  resolveComposition?.();
  welcomeComposition = undefined;
  resolveComposition = undefined;
}
watch(entered, endWelcomeComposition);
onBeforeUnmount(endWelcomeComposition);
watch(
  currentDraftPayload,
  (next, previous) => {
    if (restoringDraft) return;
    if (!historyReady.value) editedDuringLoad = true;
    if (sameDraftPayload(next, previous)) return;
    // 只在有待保存的改动时监听离开，不弹确认框。切页和移动端后台仍由下方事件兜底。
    if (draftTimer === undefined) window.addEventListener('beforeunload', flushDraft);
    else clearTimeout(draftTimer);
    draftTimer = setTimeout(flushDraft, 400);
  },
  { flush: 'sync' },
);
onMounted(() => {
  window.addEventListener('pagehide', flushDraft);
  document.addEventListener('visibilitychange', onDraftVisibilityChange);
});
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', flushDraft);
  document.removeEventListener('visibilitychange', onDraftVisibilityChange);
  flushDraft();
});

// 旧的全局缓存键（升级前未按用户隔离）——只用于一次性迁移，迁移后清掉。
const LEGACY_CONV_KEY = 'owlagent-conversations';
// —— 身份守卫（用户 2026-07-25 真机·第二次串号：代登退出时工业温度计的对话被写到管理员下）——
//   bumpIdentityEpoch 替了 location.reload 后，ChatHome 卸载/代登切换瞬间 auth.token 立刻切到新身份、
//   但老 ChatHome 的 async streaming 收尾/persistConv/pushConvToServer/writeConversations 仍在跑——
//   用新 token PUT 老身份的对话，**双向污染**（不只写错 IDB，还把老对话 upsert 到新身份的服务端库）。
//   mount 时快照 token+username，下面所有"跟用户身份绑定"的持久化/上传入口都先过 isMySession() 闸：
//   身份变了＝老 ChatHome 已被废弃、正在跑的 async 该丢弃（不串号）；身份没变＝当前会话，照常执行。
/** 本地缓存键按用户命名空间隔离：同一浏览器多账号各存各的，互不串数据（04 篇隔离）。 */
function convKey(): string {
  return 'owlagent-conv:' + (auth.user?.username || 'default');
}
/**
 * ⑧ 切换角色 = 切换整个工作区：本地对话缓存属于「上一个角色」，必须先清掉再重挂——
 * 否则 loadConversations 会把上一个角色的本地对话并入/回传到新角色（跨角色串数据）。
 * 服务端是各角色对话的权威源，重挂后拉到新角色自己的对话（默认角色＝既有数据，零丢失）。
 *
 * 收尾分两种：正录着屏时走「身份纪元自增」让路由子树按新角色干净重挂（与代登同一条不刷新通道·
 * 各分区数据照样重载、绝不串台），网页文档不销毁、屏幕录制一秒不断；没在录时仍走整页刷新（最彻底、
 * 零回归——切角色是日常高频动作，不录时没必要改动它）。清本地缓存这步两种收尾都先做，跨角色绝不串数据（用户 2026-07-18）。
 */
async function onRoleSwitched(): Promise<void> {
  try {
    sessionStorage.removeItem('owlagent.history.scope:' + (auth.user?.username || ''));
    await idbSet(convKey(), []);
    await idbSet(LEGACY_CONV_KEY, []);
    localStorage.removeItem(LIVE_KEY());
  } catch {
    /* 清缓存失败也照常收尾：服务端权威，最坏多一次合并 */
  }
  if (studioRecordingActive.value) auth.bumpIdentityEpoch();
  else window.location.reload();
}
// 本地保存失败时的提示文案（非空即弹横幅）——绝不让对话在用户毫不知情中丢失。
const saveError = ref('');
// ★ 后端失联守望状态（2026-08-21）：backendDown=是否正亮失联横幅；misses=连续失败计数；计时器卸载即清。
const backendDown = ref(false);
// ★ 监督器失联（T91）：后端还活着，但外层看护（监督器进程）的锁已死或心跳过期——
//   后端一旦崩就没人拉起，必须让用户看见并能一键补救。
const supervisorMissing = ref(false);
const isAdmin = computed(() => auth.user?.role === 'admin');
const backendDownNote = computed(() => backendDownText({ os: hostOs.value, local: localAccess, admin: isAdmin.value }));
// 给读屏软件报回复的开始和结束，不逐字念正文。
const replyNotice = ref('');
watch([currentId, sending], ([id, busy], [lastId, wasBusy]) => {
  if (busy) replyNotice.value = uiText('正在回复');
  else if (id !== lastId) replyNotice.value = '';
  else if (wasBusy) replyNotice.value = messages.value.at(-1)?.error ? uiText('回复出错') : uiText('回复完成');
});
const mediaUnavailable = ref(false);
const mediaWarningDismissed = ref(false);
watch(mediaUnavailable, offline => { if (!offline) mediaWarningDismissed.value = false; });
// ★T143 系统健康告警（密钥失效 / VPN 节点宕 / 后端崩过一次…）：IM 触达之外，网页当场也看得见。
//   同 key 只留最新一条、最多 5 条；点 ✕ 只关这一条（服务端条目仍在，问题恢复后自然不再推）。
const systemAlerts = ref<Array<{ key: string; text: string; at: number }>>([]);
// ★T133 磁盘低水位：/api/health.disk 读数 + 「用户关掉的是哪个档位」。关掉 low 之后掉进 critical 会再弹一次
//   （档位恶化绝不压掉）；磁盘一恢复就把关闭记忆清空，下次再坏照常弹。只提醒、绝不拦任何写入。
const diskLow = ref<{ tier: string; freeBytes?: number; totalBytes?: number } | null>(null);
const diskLowDismissedTier = ref('');
watch(diskLow, (v) => { if (!v) diskLowDismissedTier.value = ''; });
// ★T11 上次异常退出：程序上一次不是正常关的（崩了/被强杀/卡死自救），重开之后界面得说一声——
//   否则用户只知道「刚才怎么没了」，也不知道现场记录留在哪、能拿什么去查。记录由监督器落盘、/api/health 带出来。
//   关闭记忆记的是「哪一次」（码:时刻）而不是布尔：再崩一次照样提醒；后端一确认，记录没了就把记忆清空。
const lastExit = ref<LastExitInfo | null>(null);
// （原来这里有「本地已收起」的记号与 watch：横幅撤掉后不再需要，「知道了」在运行日志那块直接落盘）
// —— 顶栏系统提醒入口（2026-09-20）：提醒改收进「运行日志」之后，得有个**安静**的地方告诉你「有」——
//    否则「不弹了」就等于「再也看不见了」（尤其「通道连不上」这类提醒，恰恰是推不出去、只能在网页看见的那种）。
//    这颗铃铛：有没读过的提醒才出现、只是一颗小图标、绝不挡任何内容，点一下直接打开「运行日志」。
//    条数取后端权威读数（/api/health.issueUnread），在那儿点过「知道了」下一次探活就自动少一条。
const issueUnread = ref(0);
//    「上次异常退出」算不算一条：与「运行日志」那块用**同一处判断**（shouldShowLastExitBanner）——
//    同一次崩溃若已经有系统提醒在列，它自动让位，铃铛上的数字就不会比面板里多出一条。
const noticeCount = computed(() => issueUnread.value + (shouldShowLastExitBanner(lastExit.value, '', systemAlerts.value) ? 1 : 0));
const workspaceProps = computed(() => ({
  shortcuts: ['memory', 'knowledge', 'skills'].flatMap(key => availablePanels.value.filter(item => item.key === key)),
  roleName: activeRoleName.value || uiText('默认助手'),
  dark: app.theme === 'dark',
  detailsOpen: workbenchOpen.value,
  notices: auth.user?.role === 'admin' && isPanelEnabled('logs') ? noticeCount.value : 0,
  exiting: impExitBusy.value,
}));
let launchingSupervisor = false;
// 轻提示（自动消失）：如"文件太大已跳过"等即时反馈，不打断操作。
const toast = ref('');
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(msg: string, ms = 6000) {
  toast.value = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = ''), ms);
}

// ★ 编程工作台·一键还原（用户 2026-07-30）：filesChanged 卡上的「还原」按钮——把覆盖前备份恢复回原文件。
//   revertingFiles＝正在还原中的文件路径（按钮转圈·防重复点）；revertedFiles＝已还原过的（按钮变 ✓）。
//   点一次把 backup copyFileSync 到 target（备份不删·用户可再次还原或手动清理）。
const revertingFiles = ref<Set<string>>(new Set());
const revertedFiles = ref<Set<string>>(new Set());
const latestRevisions = computed(() => latestFileRevisions(messages.value));
const fileOwner = { user: auth.user?.username, token: auth.token, epoch: auth.identityEpoch };
let fileSession = 0;
const pendingRestores = reactive(new Map<string, boolean>()); // 跨会话同一路径只发一次；收到新写入后旧回执失效。
function canReadChatFiles() {
  return !asyncScope.disposed && auth.can('chat') && auth.token === fileOwner.token &&
    auth.user?.username === fileOwner.user && auth.identityEpoch === fileOwner.epoch;
}
const fileHistoryReady = computed(() => {
  const conv = conversations.value.find(c => c.id === currentId.value);
  return !loadingConv.value && (!conv || Array.isArray(conv.messages)); // 取不到正文时展示的旧缓存仅供核对。
});
const readOnlyHistory = computed(() => {
  if (!canReadChatFiles()) return uiText('只读 · 无还原权限');
  if (sending.value) return uiText('只读 · 生成中');
  return fileHistoryReady.value ? '' : uiText('只读 · 未获取最新记录');
});
function readOnlyReason(target: string, backup: string | undefined, revision?: FileRevision, earlier = false) {
  return readOnlyHistory.value || (isCurrentBackup(revision, latestRevisions.value.get(target), backup, earlier)
    ? '' : uiText('只读 · 非最新改动'));
}
function fileReadOnlyReason(message: ViewMessage, target: string, backup: string) {
  return readOnlyHistory.value || readOnlyReason(target, backup, sourceRevision(latestRevisions.value.get(target), message));
}
async function restoreBackup(target: string, backup: string, revision?: FileRevision, earlier = false, batch = false): Promise<boolean> {
  const reason = readOnlyReason(target, backup, revision, earlier);
  if (asyncScope.disposed || pendingRestores.has(target) || (!batch && changesOverview.value.busy) || reason) {
    if (!batch && !asyncScope.disposed) showToast(reason || uiText('只读'));
    return false;
  }
  const id = currentId.value;
  const pending = revertingFiles.value;
  const current = () => !asyncScope.disposed && currentId.value === id && pending === revertingFiles.value &&
    pendingRestores.get(target) && !readOnlyReason(target, backup, revision, earlier);
  pendingRestores.set(target, true);
  pending.add(target);
  try {
    const r = await apiPost<{ ok?: boolean; restored?: string; backupKept?: string; error?: string }>('/api/chat/revert-file', { backup, target });
    if (!current()) return false;
    if (r?.ok !== true || (r.restored !== undefined && r.restored !== target) || (r.backupKept !== undefined && r.backupKept !== backup)) {
      throw new Error(r?.error || uiText('还原未成功'));
    }
    revertedFiles.value.add(target);
    if (!batch) showToast(uiText('已把覆盖前备份恢复回「') + target.split(/[\\/]/).pop() + uiText('」（备份原样留着、可再次还原）'));
    return true;
  } catch (e) {
    if (!batch && current()) showToast(uiText('还原失败：') + (e instanceof Error ? e.message : String(e)));
    return false;
  } finally {
    pending.delete(target);
    pendingRestores.delete(target);
  }
}
async function revertFile(target: string, backup: string, message: ViewMessage): Promise<void> {
  await restoreBackup(target, backup, sourceRevision(latestRevisions.value.get(target), message));
}
async function revertDockFile(target: string, backup: string, message: ViewMessage): Promise<void> {
  // DockTasks 已核对选中任务、最新改动与二次确认；提交及回包仍需复核同一份备份。
  if (!revertedFiles.value.has(target)) await revertFile(target, backup, message);
}

interface DiffHunk { type: 'del' | 'add' | 'same'; lines: string[] }
const diffModal = ref<{ open: boolean; target: string; backup: string; hunks: DiffHunk[]; loading: boolean; error: string }>({
  open: false, target: '', backup: '', hunks: [], loading: false, error: '',
});
const diffExpanded = ref<Set<number>>(new Set());
const diffMode = ref<'unified' | 'side'>('unified');
import { hlLine, langOf, pairHunks, numberUnified } from '../utils/diffhl';
import { toolLabel, classifyTask, hasMarkdownTableText } from '../utils/chatfmt';
const diffSideRows = computed(() => diffExpanded.value.size ? pairHunks(diffModal.value.hunks, diffExpanded.value) : pairHunks(diffModal.value.hunks));
const diffUnifiedRows = computed(() => diffExpanded.value.size ? numberUnified(diffModal.value.hunks, diffExpanded.value) : numberUnified(diffModal.value.hunks));
const diffLang = computed(() => langOf(diffModal.value.target || 'x.ts'));
function hlSegs(line: string) {
  return hlLine(line, diffLang.value);
}
function toggleDiffHunk(hunkIdx: number): void {
  const next = new Set(diffExpanded.value);
  next.add(hunkIdx);
  diffExpanded.value = next;
}
function copyDiffPath(path: string): void {
  const reqId = diffReqSeq;
  void copyText(path).then((ok) => {
    if (reqId === diffReqSeq && canReadChatFiles()) showToast(ok ? uiText('文件路径已复制') : uiText('复制失败'));
  });
}

// ① 改动总览+批量还原（用户 2026-07-30 优化①）：本次对话改过的全部文件（跨消息去重、最新操作为准），
// 勾选后一键批量还原（循环走单文件还原那一条安全闸，零新后端面）。
const allChangedFiles = computed(() => collectChangedFiles(messages.value)); // 合并口径在 utils/workbenchReview（纯函数·单测钉住）
const changesOverview = ref({ open: false, sel: new Set<string>(), busy: false, scoped: false });
const overviewFiles = ref<ChangedFile[]>([]);
const overviewRevisions = shallowRef(new Map<string, FileRevision>());
const canRestartFor = (m: ViewMessage) => auth.user?.role === 'admin' && hasOwlSelfChange(m);
watch([currentId, () => auth.token, () => auth.user?.username, () => auth.identityEpoch, () => auth.can('chat')], () => {
  fileSession++;
  asyncScope.invalidate('acceptance-shot');
  revertingFiles.value = new Set();
  revertedFiles.value = new Set();
  changesOverview.value = { open: false, sel: new Set(), busy: false, scoped: false };
  overviewFiles.value = [];
  overviewRevisions.value = new Map();
  closeFileDiff();
}, { flush: 'sync' });

// 改动时间线（用户 2026-08-01）：总览里显示改动时刻
function timeText(at: number): string {
  const d = new Date(at * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ② 素材分类计数显示（用户 2026-08-01）：图 2 · 音 1 · 视频 1




/** 计划终态·前端兜底收口（黑盒 OA-20260819-01）：流结束（完成/出错/被用户停止）时若计划还有 doing/pending 步骤——
 *  多半是后端收口事件没到（点「停止」时流被主动掐断，end 前的收口事件收不到）——就地落定终态：
 *  一律 unchecked「未完成·需核对」（与后端 closePlanSnapshot 同一口径·同一措辞）+ 落 endedAt，计时冻结、绝不无限旋转。
 *  后端收口已到的（无 doing/pending 或已有 endedAt）→ 幂等不动。返回是否真改动（供决定是否落盘）。 */
function settlePlanTerminal(m: ViewMessage): boolean {
  // 2026-10-19：收口口径抽到 utils/planSettle（纯函数·单测钉住「只动 doing/pending / 终态不动 / 幂等」）。
  const changed = settlePlanTerminalOf(m);
  if (changed) m.codingPlanEndedAt = m.codingPlanEndedAt || Date.now() / 1000;
  return changed;
}

// 子代理并行·总耗时：全部收尾后显示（并行墙钟 ≈ 最慢那个子任务，省时一眼可见）；还在跑/没耗时数据 → 不显示










function openChangesOverview(message?: ViewMessage): void {
  if (!canReadChatFiles() || changesOverview.value.busy || (message && !messages.value.includes(message))) return;
  // 固定弹窗打开时的范围和备份。对话中随后到达的事件不能替换已经选中的还原目标。
  overviewFiles.value = message ? collectChangedFiles([message]) : allChangedFiles.value;
  const revisions = new Map<string, FileRevision>();
  for (const file of overviewFiles.value) {
    const latest = latestRevisions.value.get(file.path);
    if (latest && (!message || latest.message === message)) revisions.set(file.path, latest);
  }
  overviewRevisions.value = revisions;
  changesOverview.value = { open: true, sel: new Set(), busy: false, scoped: !!message };
}
function overviewReadOnlyReason(target: string, backup?: string, earlier = false) {
  return readOnlyReason(target, backup, overviewRevisions.value.get(target), earlier);
}
function canRestoreOverview(target: string, backup?: string, earlier = false) {
  return changesOverview.value.open && !changesOverview.value.busy && !pendingRestores.has(target) &&
    !overviewReadOnlyReason(target, backup, earlier);
}
async function revertOverviewFile(target: string, backup: string, earlier = false) {
  if (canRestoreOverview(target, backup, earlier)) await restoreBackup(target, backup, overviewRevisions.value.get(target), earlier);
}
const selectedFiles = computed(() => overviewFiles.value.filter(f => changesOverview.value.sel.has(f.path)));
const canRestoreSelection = computed(() => !!selectedFiles.value.length &&
  selectedFiles.value.every(f => canRestoreOverview(f.path, f.backup)));
function toggleOverviewSel(path: string): void {
  if (!changesOverview.value.open || changesOverview.value.busy) return;
  const s = new Set(changesOverview.value.sel);
  if (s.has(path)) s.delete(path);
  else if (canRestoreOverview(path, overviewFiles.value.find(f => f.path === path)?.backup)) s.add(path);
  changesOverview.value.sel = s;
}
async function revertSelectedFiles(): Promise<void> {
  const dialog = changesOverview.value;
  const picked = selectedFiles.value;
  if (!canRestoreSelection.value) return;
  if (!window.confirm((uiText('将用备份覆盖所选的') + ' ') + picked.length + (' ' + uiText('个文件，之后的改动可能丢失。确认还原？')))) return;
  if (dialog !== changesOverview.value || !canRestoreSelection.value) return;
  dialog.busy = true;
  let okCount = 0;
  for (const f of picked) {
    if (dialog !== changesOverview.value || !dialog.open || sending.value || !canReadChatFiles()) break;
    if (f.backup && await restoreBackup(f.path, f.backup, overviewRevisions.value.get(f.path), false, true)) {
      okCount++;
      dialog.sel.delete(f.path);
    }
  }
  if (dialog !== changesOverview.value) return;
  dialog.busy = false;
  if (!canReadChatFiles()) return;
  if (!dialog.sel.size) dialog.open = false;
  showToast((uiText('已还原') + ' ') + okCount + '/' + picked.length + (' ' + uiText('个文件')) + (dialog.sel.size ? uiText('，未还原的文件仍保留勾选。') : '。'));
}

/** ② 复制交付说明（用户 2026-08-01）：把本次编程的完成情况生成一段人话 Markdown，一键复制发给老板/同事。 */
function deliveryNote(m: ViewMessage): string {
  return buildDeliveryNote(m);
}
async function copyDeliveryNote(m: ViewMessage): Promise<void> {
  showToast(await copyText(deliveryNote(m)) ? uiText('交付说明已复制，直接粘贴发出去即可') : uiText('复制失败，请手动复制'));
}

/** ② 验证失败判定（用户 2026-08-01）：验证未通过、没跑验证、或体检有问题 → 给「重试验证并修复」。 */
function verifyFailed(m: ViewMessage): boolean {
  return isVerifyFailed(m);
}
function canResumeTask(m: ViewMessage): boolean {
  if (input.value.trim() || attachments.value.length || sending.value) {
    showToast(uiText('请先处理当前草稿、附件或正在运行的任务。'));
    return false;
  }
  if (m !== messages.value[messages.value.length - 1]) {
    showToast(uiText('这条记录后已有新的对话，请在当前任务中说明要复核的版本。'));
    return false;
  }
  return true;
}
function retryVerifyFix(m: ViewMessage): void {
  if (!canResumeTask(m)) return;
  input.value = '请只复核上一项任务，保持原目标和约束。先检查步骤和验证记录，失败时读取具体报错，做最小修复并重新验证。没有记录时先运行适用的检查。列出实际运行的命令、结果和仍未验证的部分。';
  void onSend();
}

/** ② 验收截图（用户 2026-08-02）：内置浏览器真打开项目首页 → 等 2.5 秒渲染 → 截图放大看（亲眼验收）。 */
async function acceptanceShot(path: string): Promise<void> {
  const token = asyncScope.next('acceptance-shot');
  try {
    const target = await openPreview(path);
    if (!asyncScope.isCurrent(token)) return;
    showBrowser.value = true;
    showToast(uiText('正在等待当前网页完成渲染…'));
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const checkTarget = async () => {
      const state = await apiGet<{ url?: string }>('/api/browser/status');
      if (state.url !== target) throw new Error(uiText('页面已切换，请重新预览目标文件。'));
    };
    if (!asyncScope.isCurrent(token)) return;
    await checkTarget();
    if (!asyncScope.isCurrent(token)) return;
    const r = await fetch('/api/browser/screenshot', { headers: auth.token ? { Authorization: 'Bearer ' + auth.token } : {} });
    if (!r.ok || !r.headers.get('Content-Type')?.startsWith('image/')) throw new Error(uiText('未获取到网页画面。'));
    const b = await r.blob();
    if (!asyncScope.isCurrent(token)) return;
    await checkTarget();
    if (asyncScope.isCurrent(token)) lightbox.value = screenshotObjectUrls.create(b);
  } catch (e) {
    if (asyncScope.isCurrent(token)) showToast(uiText('无法验收截图，') + (e instanceof Error ? e.message : String(e)));
  }
}

function continueProject(m: ViewMessage): void {
  if (!canResumeTask(m)) return;
  input.value = '继续完善这个项目。仅处理上一项任务中未完成或验证失败的部分，沿用既定目标与限制。先核对当前文件和验证结果，完成后说明已验证和仍待确认的内容。';
  void onSend();
}

/** ★ 一键重启后端生效（自进化闭环·用户 2026-08-01）：自修改代码改完 → 一键重启让改动生效。 */
let restartingBackend = false;
async function restartBackend(): Promise<void> {
  if (restartingBackend) return;
  if (!window.confirm(uiText('确定重启后端让改动生效吗？约 15~25 秒，本页会自动重连（必要时刷新一次）。'))) return;
  restartingBackend = true;
  try {
    const r = await apiPost<{ ok?: boolean; note?: string; error?: string }>('/api/chat/system/restart-backend', {});
    showToast(r?.note || r?.error || uiText('已发起重启'));
  } catch (e) {
    showToast(uiText('重启没能发起：') + (e instanceof Error ? e.message : String(e)));
  } finally {
    setTimeout(() => { restartingBackend = false; }, 8000);
  }
}

/** ★ 本机一键拉起监督器（T91）：失联横幅上的按钮。监督器自带单例锁，重复点是幂等的（已在跑就自动让位）。 */
async function launchSupervisor(): Promise<void> {
  if (launchingSupervisor) return;
  launchingSupervisor = true;
  try {
    const r = await apiPost<{ ok?: boolean; note?: string; error?: string }>('/api/chat/system/supervisor/launch', {});
    showToast(r?.note || r?.error || uiText('已发起拉起'));
  } catch (e) {
    showToast(uiText('监督器没能拉起：') + (e instanceof Error ? e.message : String(e)));
  } finally {
    setTimeout(() => { launchingSupervisor = false; }, 8000);
  }
}


/** 是否图片文件（素材预览用·用户 2026-08-01）。 */
function isImageFile(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(path);
}

/** 素材缩略图（用户 2026-08-02）：经 /api/chat/asset-preview 带鉴权 fetch 成 blob URL，按路径缓存。 */
const assetThumbs = ref<Record<string, string>>({});
function assetThumb(path: string): string {
  if (asyncScope.disposed) return '';
  const hit = assetThumbs.value[path];
  if (hit) return hit;
  if (assetThumbs.value[path] === undefined) {
    assetThumbs.value[path] = ''; // 占位防重取
    const token = asyncScope.next(`asset:${path}`);
    const auth = useAuthStore();
    fetch(`/api/chat/asset-preview?path=${encodeURIComponent(path)}`, {
      headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
    })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (!asyncScope.isCurrent(token)) return;
        const next = assetObjectUrls.create(b);
        const prev = assetThumbs.value[path];
        assetThumbs.value = { ...assetThumbs.value, [path]: next };
        if (prev) assetObjectUrls.revoke(prev);
      })
      .catch(() => { /* 取不到就不显示缩略图 */ });
  }
  return '';
}

/** ★ 预览（用户 2026-07-31 编程功能加「预览」）：网页类文件一键在内置浏览器真打开——
 *  Windows 绝对路径转合法 file:///（与引擎 _local_file_url 同口径），打开后自动亮起右侧浏览器面板。 */
async function openPreview(filePath: string): Promise<string> {
  const url = previewFileUrl(filePath);
  const result = await apiPost<{ ok: boolean; url: string }>('/api/browser/navigate', { url });
  if (!result.ok || result.url !== url) throw new Error(uiText('当前打开的页面与目标文件不一致。'));
  return url;
}
async function previewHtml(filePath: string, stillAvailable?: () => boolean): Promise<void> {
  const token = asyncScope.next('acceptance-shot');
  const current = () => asyncScope.isCurrent(token) && (!stillAvailable || stillAvailable());
  try {
    await openPreview(filePath);
    if (current()) showBrowser.value = true;
  } catch (e) {
    if (current()) showToast(uiText('预览打开失败，') + (e instanceof Error ? e.message : String(e)));
  }
}
const dockPages = computed(() => dockHtmlPages(messages.value,
  !!currentId.value && canReadChatFiles() && auth.can('browser') && fileHistoryReady.value));
async function previewDockPage(page: DockHtmlPage) {
  if (!workbenchOpen.value || !canReadChatFiles() || !dockPages.value.includes(page)) return;
  // 只接受当下这份列表的条目。导航中切换会话会使令牌失效，删除页面或撤销授权后也不再打开面板。
  await previewHtml(page.path, () => dockPages.value.some(item => item.path === page.path));
}
const diffableFiles = computed(() => (changesOverview.value.open ? overviewFiles.value : allChangedFiles.value).filter((f) => !!f.backup));
const diffNavCount = computed(() => diffableFiles.value.length);
// 工作区「对比」只读，按键切换也不能绕过任务卡的还原确认。原文/总览固定到打开时的那条改动。
const diffRevision = shallowRef<FileRevision>();
const dockDiff = ref(false);
const diffReadOnlyReason = computed(() => {
  const { open, target, backup, error } = diffModal.value;
  if (!open || error || changesOverview.value.busy) return uiText('只读');
  return dockDiff.value ? uiText('只读 · 工作区对比') : readOnlyReason(target, backup, diffRevision.value);
});
async function revertDiffFile() {
  if (diffReadOnlyReason.value || diffModal.value.loading) return;
  await restoreBackup(diffModal.value.target, diffModal.value.backup, diffRevision.value);
}
function stepDiffFile(delta: number): void {
  const list = diffableFiles.value;
  if (!diffModal.value.open || list.length <= 1) return;
  const curIdx = list.findIndex((f) => f.path === diffModal.value.target);
  const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + list.length) % list.length;
  const hit = list[nextIdx];
  if (!hit?.backup) return;
  const revisions = changesOverview.value.open ? overviewRevisions.value : latestRevisions.value;
  void loadFileDiff(hit.path, hit.backup, diffReadOnlyReason.value ? undefined : revisions.get(hit.path), dockDiff.value);
}

let diffReqSeq = 0;
async function openFileDiff(target: string, backup: string, message: ViewMessage, fromDock = false): Promise<void> {
  if (!messages.value.includes(message)) return;
  await loadFileDiff(target, backup, sourceRevision(latestRevisions.value.get(target), message), fromDock);
}
async function openOverviewDiff(target: string, backup: string) {
  if (changesOverview.value.open) await loadFileDiff(target, backup, overviewRevisions.value.get(target));
}
async function loadFileDiff(target: string, backup: string, revision?: FileRevision, fromDock = false): Promise<void> {
  if (!canReadChatFiles() || !target || !backup) return;
  const reqId = ++diffReqSeq;
  diffExpanded.value = new Set();
  dockDiff.value = fromDock;
  diffRevision.value = fromDock ? undefined : revision;
  if (/\.(docx?|xlsx?|pptx?|pdf)$/i.test(target)) {
    diffModal.value = { open: true, target, backup, hunks: [], loading: false, error: uiText('Word / Excel / PPT / PDF 没法逐行对比。') };
    return;
  }
  diffModal.value = { open: true, target, backup, hunks: [], loading: true, error: '' };
  try {
    const r = await apiGet<{ hunks: DiffHunk[]; error?: string; target?: string; backup?: string }>(`/api/chat/file-diff?backup=${encodeURIComponent(backup)}&target=${encodeURIComponent(target)}`);
    if (reqId !== diffReqSeq || !canReadChatFiles()) return;
    if (r.error || !Array.isArray(r.hunks) || (r.target !== undefined && r.target !== target) || (r.backup !== undefined && r.backup !== backup)) {
      throw new Error(r.error || uiText('预览打开失败，') + target);
    }
    diffModal.value.hunks = r.hunks;
    diffModal.value.loading = false;
  } catch (e) {
    if (reqId !== diffReqSeq || !canReadChatFiles()) return;
    diffModal.value.loading = false;
    diffModal.value.error = e instanceof Error ? e.message : String(e);
  }
}
function closeFileDiff(): void {
  diffReqSeq++;
  diffRevision.value = undefined;
  diffExpanded.value = new Set();
  diffModal.value = { open: false, target: '', backup: '', hunks: [], loading: false, error: '' };
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random();
}
function focusComposerInput(explicit = false): void {
  if (isTouchDevice && !explicit) return;
  nextTick(() => {
    // 还有面板盖着时，不选中背后的输入框：打的字看不见，再按 Esc 也关不掉面板。
    if (!explicit && overlayDepth() > 0) return;
    const els = Array.from(document.querySelectorAll<HTMLTextAreaElement>('.composer-input'));
    const el = els.find((item) => item.offsetParent !== null) || els[els.length - 1];
    el?.focus();
    if (explicit && el) el.setSelectionRange(el.value.length, el.value.length);
  });
}
/** 开新对话。enter=true 表示用户主动点的——进入对话页，不跳回居中首屏。 */
function newChat(enter = false, discardDraft = false) {
  ++openSeq;
  closeFeedbackReason();
  cancelEditMsg();
  clearSkill();
  const nid = newId();
  switchDraft(nid, discardDraft);
  messages.value = [];
  resetFold();
  currentId.value = nid;
  if (enter) {
    entered.value = true;
    focusComposerInput();
  }
}
function openConversation(id: string) {
  void openConversationAsync(id);
}
// T55 懒加载：打开会话时若消息体不在内存（非活跃会话已卸载/刚从 meta 拉来），按需加载后再换上。
// 已加载（绝大多数情况：当前会话/最近几条/热缓存命中）路径与原先完全一致，零新增等待。
// 只为当前正在等待正文的对话显示加载提示。用户切换对话后，旧请求无需复位新对话的状态。
const loadingConvId = ref<string | null>(null);
const loadingConv = computed(() => loadingConvId.value !== null && loadingConvId.value === currentId.value);
const recentOpenIds: string[] = []; // LRU：最近打开过的会话 id（新→旧）
// 同一对话在正文返回前可能被切走又切回（A→B→A），只允许最后一次打开接手界面。
let openSeq = 0;
async function openConversationAsync(id: string) {
  const mySeq = ++openSeq;
  if (!liveArrays.has(id) && !isListedConv(id)) {
    const found = await fetchLinkedConversation(id);
    if (openSeq !== mySeq || asyncScope.disposed) return;
    if (!found) {
      showToast(uiText('暂时无法打开这条对话，请核对当前角色或稍后重试。'));
      return;
    }
  }
  closeFeedbackReason();
  cancelEditMsg();
  clearSkill();
  switchDraft(id);
  resetFold();
  loadingConvId.value = null; // 每次打开先清陈迹：上一次「加载到一半被切走」的标记若留着，
  //   等那次加载在后台把 conv.messages 填好后再点回这条，就会走同步分支、判等又成立 → 出现「内容已在、
  //   却盖着一层『正在打开』」的第二种卡死。清在这里，三条分支（活数组/已加载/懒加载）都覆盖到。
  const live = liveArrays.get(id);
  if (live) {
    // 该对话正在生成：复用其活数组，切回即见后台实时进度（不被打断）。
    messages.value = live;
    currentId.value = id;
  } else {
    const conv = conversations.value.find((c) => c.id === id);
    if (!conv) return;
    if (Array.isArray(conv.messages)) {
      messages.value = cloneMessages(conv.messages); // 深拷贝，切断与存储/其它对话的别名
      currentId.value = id;
    } else {
      // T55 懒加载路径：先切上下文（侧栏/输入区立即跟上），正文一到即换上；期间安静地亮一行「正在打开」。
      currentId.value = id;
      messages.value = [];
      loadingConvId.value = id;
      const loaded = await ensureConvLoaded(id);
      if (asyncScope.disposed || currentId.value !== id || openSeq !== mySeq) return;
      // 2026-09-25：正文这会儿取不到（服务端连不上、本机也没有同一版本的缓存）——有本机旧版就先给看、没有就空着，都如实说：
      //   这份不是最新全文；发送时会先自动重取，取不到不让接着写（免得把服务端原有记录冲掉）。
      const stale = loaded ? null : await peekCachedBody(id);
      if (asyncScope.disposed || currentId.value !== id || openSeq !== mySeq) return;
      if (!loaded) showToast(stale ? uiText('这条对话的最新内容这会儿没取到，先给你看本机存的旧版本；要接着聊，发送时会先自动取最新的。') : uiText('这条对话的内容这会儿没取到（服务可能正在重启或网络不稳），稍后再点开看看；现在发送会先自动重取。'), 8000);
      // ChatThread 只渲染折叠窗口内的消息。这里始终保留全文，避免用户在首屏发送时丢失早期上下文。
      // 若等待期间已经开始生成，沿用实时数组，避免迟到的历史副本覆盖新消息。
      messages.value = liveArrays.get(id) ?? (loaded ? cloneMessages(loaded.messages || []) : stale || []);
      loadingConvId.value = null;
      // 2026-10-19（P1-4 兜底②）：落库时漏了收口的计划卡，打开时按同一口径就地落成 unchecked，并写回修正一次——
      //   否则刷新后这张卡会一直转圈（真机见过：落库里仍是 doing/pending）。只动助手消息、只动真改了的。
      if (settleLoadedPlans(messages.value)) persistConv(id, messages.value);
    }
  }
  // T116：打开会话时把「还悬着的方案卡」接上——刷新/重开后定时器是空的，不接就永远不会自动补齐。
  //   只认「后面再没有用户消息」的那张卡：对话已经往下走了的旧卡是废卡，绝不隔天点开一下就自己跑起来
  //   （废卡仍可点、可 ✕，能力一点不减）。deadline 没到 → 按剩余时间续挂；已过点 → 立刻按推荐补齐。
  {
    const arr = messages.value;
    let lastUser = -1;
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'user') { lastUser = i; break; }
    for (let i = lastUser + 1; i < arr.length; i++) {
      const w = arr[i].plans as unknown as PlansWizard | undefined;
      if (!w || w.done) continue;
      if (w.deadline && w.deadline <= Date.now()) void finishWizard(arr[i], true, id);
      else startPlansCountdown(arr[i], id);
    }
  }
  const ridx = recentOpenIds.indexOf(id);
  if (ridx >= 0) recentOpenIds.splice(ridx, 1);
  recentOpenIds.unshift(id);
  if (recentOpenIds.length > 4) recentOpenIds.length = 4;
  if (!entered.value && !historyReady.value && welcomeComposition) {
    await welcomeComposition;
    if (asyncScope.disposed || currentId.value !== id || openSeq !== mySeq) return;
  }
  // 自动恢复历史时用户可能已在首屏输入。两个输入框会随页面切换重建，只续接原来的焦点和选区。
  const previous = !isTouchDevice && !entered.value && !historyReady.value ? document.activeElement : null;
  entered.value = true;
  if (previous instanceof HTMLTextAreaElement && previous.matches('.stage .composer-input')) {
    const { value, selectionStart, selectionEnd, selectionDirection } = previous;
    nextTick(() => {
      if (asyncScope.disposed || currentId.value !== id || openSeq !== mySeq) return;
      if (workspaceExpanded.value || overlayDepth() > 0 || document.activeElement !== document.body) return;
      const field = document.querySelector<HTMLTextAreaElement>('.composer-dock .composer-input');
      if (!field || field.value !== value) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    });
  }
  atBottom.value = true; // 打开对话默认停在最新（符合聊天习惯），并让"回到底部"按钮状态正确
  scrollToBottom(true);
  drainQueue(id); // 回到某对话：若它已生成完且还有排队任务，接着把队列跑下去（用户 2026-06-13）
  maybeResumeInterrupted(id); // 2026-10-21：刚被中断（崩溃/重启）的任务，重开时替用户接着做
  unloadColdConvs();
}

/** 计划里未完成的步数（认 doing/pending/unchecked/空；done/failed/skipped 不算）。 */
function countOpenPlanSteps(plan: unknown): number {
  if (!Array.isArray(plan)) return 0;
  let n = 0;
  for (const s of plan) {
    const st = String((s as { status?: unknown })?.status ?? '');
    if (st === 'doing' || st === 'pending' || st === 'unchecked' || st === '') n += 1;
  }
  return n;
}
const resumedConvs = new Set<string>(); // 本页面会话内，哪些对话已经自动接续过（每条只接一次）
/**
 * 2026-10-21（目标：任务没做完就停）：后端崩溃/重启会让作业直接结束——服务端续跑没机会跑。
 * 重开对话时若「计划刚被中断（10 分钟内）」就替用户接着做一次；老计划绝不复活。
 */
function maybeResumeInterrupted(convId: string): void {
  try {
    if (resumedConvs.has(convId) || currentId.value !== convId) return;
    // 冷却：同一条对话 30 分钟内只自动接一次（防反复刷新一路续跑烧算力）
    const ck = "owl:autoresume:" + convId;
    let lastAt = 0;
    try { lastAt = Number(window.localStorage.getItem(ck) || 0); } catch { /* 存不了就按「没接过」 */ }
    const scheduled = scheduleResumeOnLoad(() => {
      if (currentId.value !== convId) return { openSteps: 0, now: Date.now() };
      const arr = messages.value;
      let last: ViewMessage | undefined;
      for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'assistant') { last = arr[i]; break; }
      return {
        openSteps: countOpenPlanSteps(last?.codingPlan),
        endedAt: resumeEndedAtMs(last?.codingPlanEndedAt),
        failed: last?.error === true,
        stopped: last?.stoppedByUser === true || stoppedConvs.has(convId),
        now: Date.now(),
        alreadyResumed: resumedConvs.has(convId),
        busy: !!(inflight[convId] || activeJobs.has(convId)),
        hasDraft: !!input.value.trim(),
      };
    }, (open) => {
      showToast(uiText('上次执行被中断，计划还有 {0} 步没做完——已自动接着做（说「先这样」可停）', [open]), 5000);
      input.value = resumeText(open);
      void onSend();
    }, (callback, delay) => window.setTimeout(callback, delay), () => resumeCooldownOk(lastAt, Date.now()));
    if (!scheduled) return;
    try { window.localStorage.setItem(ck, String(Date.now())); } catch { /* 存不了不拦本次 */ }
    resumedConvs.add(convId);
  } catch { /* 自动接续只是锦上添花，任何异常都不影响打开对话 */ }
}
// T55 非活跃会话卸载：内存里只保留「当前 + 最近打开的 4 条 + 忙碌中（在飞/活数组/旁观）」的消息体，
// 其余卸成 meta 桩（idb 缓存与服务端永远是全量，随时可再加载）。面板（用户分析/交付物）打开时会全量拉齐，关掉后自然回收。
function unloadColdConvs(keep = 4): void {
  const keepSet = new Set<string>([currentId.value, ...recentOpenIds.slice(0, keep)]);
  for (const c of conversations.value) {
    if (!c.id || !Array.isArray(c.messages)) continue;
    if (keepSet.has(c.id)) continue;
    if (liveArrays.has(c.id) || inflight[c.id] || activeJobs.has(c.id)) continue; // 忙碌中绝不卸
    c.messages = undefined; // 卸载（元数据保留；重开时 ensureConvLoaded 秒回）
  }
}

/** 「用户项目」面板·打开对话续接项目（2026-08-30 用户真机反馈：点「有机白菜」的对话却落在 admin 最近对话上——
 *  openConversation 只在**当前身份**的会话列表里找 id，异账号必然落空、静默留在原对话）。
 *  同账号→直接开；异账号（仅管理员本人视角可跨）→走既有代登机制切身份，重挂后由 onMounted 消费 pending 打开目标对话。 */
async function openProjectConversation(id: string, owner: string): Promise<void> {
  const cur = auth.user?.username || '';
  if (!owner || owner === cur) { openConversation(id); return; }
  if (!auth.canSwitchUser) {
    showToast(uiText('这条对话属于别的账号，请先退出代登、以管理员身份续接'));
    return;
  }
  if (auth.switchingTo) return;
  try {
    await switchUser(auth, router, owner, id);
  } catch (e) {
    showToast(uiText('切换用户失败，') + ((e as Error).message || uiText('请稍后重试')));
  }
}
// ⭐ 会话日志查看器（用户 2026-08-15「每一次运行都有迹可循」）：按来源查看/检索/分叉共用同一份事件流。
const journalConvId = ref('');
function openJournal(id: string): void {
  journalConvId.value = id;
}
async function onJournalForked(nid: string): Promise<void> {
  journalConvId.value = '';
  try {
    await syncConvsFromServer();
  } catch { /* 刷新失败也不拦：用户手动刷新即见 */ }
  await openConversationAsync(nid);
}

/** 「选用技能」（模块6·用户改版 + 需求文档 FR2 line157「要不要多个技能配合」）：选中技能＝把它设为"待应用"，
 *  **输入框只留用户自己的话**；发送时才把（可多个）技能指令按选用顺序拼到本轮内容前发给模型（前端气泡**不显示**那段指令）。
 *  ★多个技能配合：可同时选用多个技能，输入框上方并排显示多枚芯片、各自可 ✕ 取消；在快捷菜单里再次点同一技能＝取消选用(toggle)，
 *  便于"连选几个一起用"（如「翻译成英文」＋「正式商务语气」一起作用于这条消息）。按 id（无 id 退名称+指令）去重，绝不重复叠同一个。 */
const activeSkills = ref<Array<{ id?: string; name: string; prompt: string }>>([]);
/** 当前已选用技能的 id 集合（传给快捷菜单标「已选 ✓」、点了再点即取消）。 */
const activeSkillIds = computed(() => activeSkills.value.map((s) => s.id).filter((x): x is string => !!x));
/** 一条已选技能的去重键：优先用 id（同一技能跨菜单/面板一致），没有 id 才退「名称|指令」。 */
function skillKey(s: { id?: string; name: string; prompt: string }): string {
  return s.id || `${s.name}|${s.prompt}`;
}
function selectSkill(skill: { id?: string; name: string; prompt: string }) {
  const prompt = (skill?.prompt || '').trim();
  if (!prompt) return;
  const key = skillKey({ ...skill, prompt });
  const idx = activeSkills.value.findIndex((x) => skillKey(x) === key);
  if (idx >= 0) {
    // 再次点同一技能＝取消选用(toggle)：与快捷菜单「已选 ✓」对应，便于连选/连取消。
    activeSkills.value.splice(idx, 1);
    showToast(uiText('已取消技能「{0}」', [skill.name]));
    return;
  }
  activeSkills.value.push({ ...(skill.id ? { id: skill.id } : {}), name: skill.name, prompt });
  showSkills.value = false; // 仅关闭「技能管理面板」；快捷菜单是独立浮层、保持打开方便继续连选多个一起配合。
  showToast(
    activeSkills.value.length > 1
      ? uiText('已选用「{0}」，共 {1} 个技能将一起应用', [skill.name, activeSkills.value.length])
      : uiText('已选用技能「{0}」，可继续选其它一起用', [skill.name]),
  );
  nextTick(() => {
    const els = Array.from(document.querySelectorAll<HTMLTextAreaElement>('.composer-input'));
    const el = els.find((e) => e.offsetParent !== null) || els[els.length - 1];
    el?.focus();
  });
}
/** 取消某一枚已选技能（输入框上方芯片的 ✕）。 */
function removeSkillAt(i: number) {
  activeSkills.value.splice(i, 1);
}
/** 清空全部已选技能（开新对话 / 切换对话时调用：技能只对"本次对话"有效，不粘到别处）。 */
function clearSkill() {
  activeSkills.value = [];
}
function removeConversations(ids: string[]) {
  const set = removeFromList(ids);
  historyDirectory.total = Math.max(conversations.value.length, historyDirectory.total - set.size);
  dropLiveSnapshotIfRemoved(set); // 删的若是“实时快照”那条，清掉快照，否则刷新会被它捞回来复活
  saveConversations();
  deleteConvsOnServer(ids);
  if (set.has(currentId.value)) {
    // 已经不在列表的旧 ID 会被识别为新对话。取消待存的旧稿，避免覆盖待发新对话。
    cancelDraftSave();
    newChat(false, true);
  }
  for (const id of ids) sessionAttachments.entries.delete(id);
  const map = readDraftMap();
  const next = dropDraftsIn(map, ids);
  if (next !== map) writeDraftMap(next);
}
function renameConversation(id: string, title: string) {
  const conv = conversations.value.find((c) => c.id === id);
  if (!conv) return;
  crudRename(id, title); // 列表内修改收口组合式（截断 40/标 renamed·同一逻辑只留一处）
  saveConversations();
  pushConvToServer(conv);
}
function togglePin(id: string) {
  const conv = conversations.value.find((c) => c.id === id);
  if (!conv) return;
  crudTogglePin(id); // 置顶切换收口组合式
  saveConversations();
  pushConvToServer(conv);
}

/**
 * 右键单独删除一条对话消息（用户：每条输入/输出都可右键单删）。
 * 删当前显示的 messages[i] 并落库（persistConv：本地快照 + IndexedDB + 服务端），刷新不复活。
 * 删到空 → 整段对话一并清掉（removeConversations 会清列表/服务端并开新对话）。
 */
const msgMenu = ref<{ x: number; y: number; i: number } | null>(null);
function openMsgMenu(e: MouseEvent, i: number) {
  e.preventDefault();
  msgMenu.value = { x: e.clientX, y: e.clientY, i };
}
function closeMsgMenu() {
  msgMenu.value = null;
}
function delChatMsg() {
  const m = msgMenu.value;
  closeMsgMenu();
  if (!m || m.i < 0 || m.i >= messages.value.length) return;
  if (sending.value) {
    showToast(uiText('正在生成中，请先停止或等它完成再删除消息'));
    return;
  }
  if (editingIdx.value === m.i) cancelEditMsg();
  else if (editingIdx.value !== null && editingIdx.value > m.i) editingIdx.value -= 1;
  if (feedbackReasonIdx.value === m.i) closeFeedbackReason();
  else if (feedbackReasonIdx.value > m.i) feedbackReasonIdx.value -= 1;
  if (copiedIdx.value === m.i) copiedIdx.value = -1;
  else if (copiedIdx.value > m.i) copiedIdx.value -= 1;
  messages.value.splice(m.i, 1);
  if (messages.value.length) {
    persistConv(currentId.value, messages.value);
  } else {
    removeConversations([currentId.value]);
  }
}

let forkingMsg = false;
async function forkFromMsg(): Promise<void> {
  const mm = msgMenu.value;
  closeMsgMenu();
  if (!mm || forkingMsg) return;
  if (!conversations.value.some((c) => c.id === currentId.value)) {
    showToast(uiText('当前对话尚未保存，无法分叉'));
    return;
  }
  forkingMsg = true;
  try {
    const res = await forkConversation(currentId.value, mm.i, historyHeaders(historyDirectory.scope));
    await onJournalForked(res.id);
    showToast(uiText('已从该消息分叉出新对话'));
  } catch (e) {
    showToast(uiText('分叉失败：') + (e instanceof Error ? e.message : String(e)));
  } finally {
    forkingMsg = false;
  }
}

// —— 编辑并重新发送（用户消息）：把发过的那句话改一改、从这里重新生成，省得整条重打。 ——
// 右键自己的气泡 →「编辑并重新发送」：就地编辑；确认后截断这条之后的所有消息，用改后的内容**复用已验证的「重答」机制**
// 再跑一遍——不碰流式主链路那段历史易踩坑的回调，零回归风险。
const editingIdx = ref<number | null>(null);
const editingText = ref('');
/** 右键菜单里「编辑并重新发送」是否可用：仅对用户消息、且当前对话没在生成时（生成中先停止/等完成）。 */
const canEditMenuMsg = computed(() => {
  const mm = msgMenu.value;
  if (!mm) return false;
  const m = messages.value[mm.i];
  return !!m && m.role === 'user' && !sending.value;
});
function startEditMsg() {
  const mm = msgMenu.value;
  closeMsgMenu();
  if (!mm) return;
  const m = messages.value[mm.i];
  if (!canEditMessage(m)) return;
  if (sending.value) {
    showToast(uiText('正在生成，请先停止或等它完成，再编辑这条。'));
    return;
  }
  editingIdx.value = mm.i;
  editingText.value = m.content || '';
}
function cancelEditMsg() {
  editingIdx.value = null;
  editingText.value = '';
}
/** 右键菜单「复制」：用户/助手消息都能一键复制"用户看到的正文"（用户气泡本无复制按钮，这里补上）。
 *  与下方那颗「复制」按钮（朗读键旁）完全同一口径——都走 mdToPlainText：把 Markdown 先渲染成 HTML 再取 innerText，
 *  拷出来是干净纯文字，绝不带 #、*、`、| 这类机器记号（用户 2026-07-12：右键复制要和下面复制按钮一样，别出现 Markdown 字符）。
 *  mdToPlainText 内部走 renderMarkdownPlain，已连隐藏的 <think> 深度思考一并剥净，故右键复制既无记号也不会漏出内部思考。
 *  用户消息本无 Markdown 也无 think，走这条同样得到原文，两类消息统一一条即可。 */
function copyMenuMsg() {
  const mm = msgMenu.value;
  closeMsgMenu();
  if (!mm) return;
  const m = messages.value[mm.i];
  if (!m) return;
  const plain = m.content ? mdToPlainText(m.content) : '';
  void copyText(plain).then((ok) =>
    showToast(ok ? uiText('已复制') : uiText('复制失败，请手动选择文本复制')),
  );
}
async function submitEditMsg() {
  const i = editingIdx.value;
  if (i === null) return;
  const m = messages.value[i];
  if (!canEditMessage(m)) {
    cancelEditMsg();
    return;
  }
  const text = editingText.value.trim();
  if (!canSubmitEdited(m, text)) {
    showToast(uiText('改后的内容不能为空。'));
    return;
  }
  if (sending.value) {
    showToast(uiText('正在生成，请稍候再试。'));
    return;
  }
  if (modelPicker.saving.value) {
    showToast(uiText('请等模型设置保存后再修改并发送。'));
    return;
  }
  m.content = text;
  messages.value.splice(i + 1); // 截断：这条之后的旧回答与后续轮次都去掉，从这里重新开始
  cancelEditMsg();
  // 复用已验证的「重答」机制：放一个占位助手消息，retryTurn 会去掉它、按截断后的历史重新生成（流式回调原样复用，绝不重写易踩坑的主链路）。
  const placeholder: ViewMessage = { role: 'assistant', content: '', at: Date.now() };
  messages.value.push(placeholder);
  await retryTurn(placeholder);
}
function lastAssistant(arr: ViewMessage[]): ViewMessage | undefined {
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].role === 'assistant') return arr[i];
  return undefined;
}

/**
 * 协同旁观·一个 tick：问一下后台「我名下这几条对话现在有没有 AI 在跑」，把该接的自动接上。
 * 只查本端已知的对话；selectWatchableJobs 过滤掉「本端在忙的 / 停过的 / 已结束的」，一条对话只接一路。
 * 作业结束后也要对齐服务端：已保存的完整回复要补回当前页，不能只靠事件缓冲。
 */
async function coopWatchTick(): Promise<void> {
  if (!conversations.value.length) return;
  let running: JobInfo[];
  try {
    running = await listJobs(conversations.value.map((c) => c.id), historyHeaders(historyDirectory.scope));
  } catch {
    return;
  }
  const busy = new Set<string>([
    ...Object.keys(inflight).filter((k) => inflight[k]),
    ...activeJobs.keys(),
    ...liveArrays.keys(),
  ]);
  for (const j of selectWatchableJobs(running, busy, stoppedConvs)) void watchAttach(j);
  // 定时任务镜像：另起一条**瞬态旁观浮层**（绝不走 reconnectJob——那会盖掉这条对话里已有的真答案 / 凭空造占位）。
  for (const j of selectScheduledPreviews(running, scheduledWatching)) void attachScheduledPreview(j);
  const id = currentId.value;
  const seq = openSeq;
  await syncConvsFromServer(id, () => currentId.value === id && openSeq === seq);
}


// —— 附件管线（2026-08-23 拆出 utils/attachments.ts·方案 7.8 状态下沉第三片）——
// 各类文件→附件的完整分类/上传/中止/移除全在组合式里（图片压缩、Word/Excel 抽文字、原始文件卡体积、
// 音视频「上传→发送时转写」、超大文件人话提示绝不静默丢）；拖拽/粘贴入口事件同样拆出。
const { addFiles, removeAttachment, retryAttachment, pauseAttachments, abortAllMediaUploads } = useAttachmentPipeline(attachments, mediaCaps, showToast);
const { dragOver, onComposerDragOver, onComposerDragLeave, onDrop, onPaste } = useComposerFileDrop(addFiles);
// 系统选择器可能在切换对话后才返回。每次选择绑定当时的会话和附件列表，包括尚无历史的新对话。
const pickerOrigins = new WeakMap<HTMLInputElement, { session: number; list: Attachment[] }>();
function pickFiles() {
  const el = fileInput.value;
  if (!el) return;
  pickerOrigins.set(el, { session: fileSession, list: attachments.value });
  el.click();
}
function onFilePicked(e: Event) {
  const el = e.target as HTMLInputElement;
  const origin = pickerOrigins.get(el);
  pickerOrigins.delete(el);
  if (el === fileInput.value && canReadChatFiles() && (!origin || (origin.session === fileSession && origin.list === attachments.value))) {
    void addFiles(el.files);
  }
  el.value = '';
}
// Esc 模态关闭链（BUG-11 修复链序的**唯一处**·2026-08-23 拆出 utils/panelStack.ts）：一次只关一层、
// 按序命中即返回。会话日志/画布是有值即开（valueLayer 置空关）、其余是布板（boolLayer 置 false 关）、
// showStudio 是 App 顶层录屏模块的可写引用（import 进来同样挂链上）。改链序/加面板只改这一个数组。
// 内容层状态表（2026-08-23·第二循环用）：布板与「有值即开」层统一收这里（值可能是 string/对象/null）。
const layerState: Record<string, Ref<unknown>> = {
  showChannelRecords, journalConvId, showBrowser, canvasSrc, pptEditDoc,
};
const layerMounts = LAYER_PLUGINS;
function layerVisible(stateKey: string): boolean {
  const v = layerState[stateKey]?.value;
  return v !== false && v !== null && v !== '' && v !== undefined;
}
function closeLayerByKey(key: string): void {
  const p = LAYER_PLUGINS.find((x) => x.key === key);
  const r = p ? layerState[p.stateKey] : undefined;
  if (!r) return;
  r.value = typeof r.value === 'boolean' ? false : (p?.stateKey === 'journalConvId' ? '' : null);
}

// Esc 模态关闭链（2026-08-23 并入面板注册表）：会话日志/画布两个有值层固定最前，面板段按注册表
// ESC_PANEL_ORDER 派生——新面板进链＝注册表加 key（链序唯一处·不再手推 24 层）。
// 有值层的「空值」对照（链上置空即关）。
const LAYER_EMPTY: Record<string, unknown> = { journalConvId: '', canvasSrc: null, pptEditDoc: null };
const escChain: readonly EscLayer[] = [
  // 层段：注册表 LAYER_PLUGINS 带 esc 标记者按数组顺序进链（2026-08-23 补齐 BUG-11 类缺口——
  //   通道记录/浏览器/PPT 精修层原先按 Esc 纹丝不动，当年修复意图是全部弹层可 Esc）。
  ...LAYER_PLUGINS.filter((p) => p.esc).map((p) => {
    const r = layerState[p.stateKey];
    if (!r) throw new Error((uiText('内容层注册表 Esc 链含未登记状态:') + ' ') + p.stateKey);
    // T172：带未保存守卫的层（注册表 guarded 标记）挂上两只钩子——有没另存的改动时这枚 Esc 只请它弹确认条，
    //   绝不替它关掉、也绝不顺延去关后面那层（一枚 Esc 关两层正是 BUG-11）。
    const hooks = p.guarded
      ? { canClose: () => pptUnsaved.value === 0, onCloseRequested: () => { pptCloseAsk.value += 1; } }
      : undefined;
    return p.valueProp
      ? valueLayer(p.key, r as Ref<string | null>, LAYER_EMPTY[p.stateKey] as never, hooks)
      : boolLayer(p.key, r as Ref<boolean>, hooks);
  }),
  // 面板段：注册表 ESC_PANEL_ORDER 派生（漏登记当场炸·防 BUG-11 式纹丝不动）。
  ...ESC_PANEL_ORDER.map((key) => {
    const p = PANEL_PLUGINS.find((x) => x.key === key);
    const r = p?.showKey ? panelState[p.showKey] : undefined;
    if (!r) throw new Error((uiText('面板注册表 Esc 链序含未登记面板:') + ' ') + key);
    return boolLayer(key, r);
  }),
  boolLayer('workbench', workbenchOpen),
];
// 盖住整页的面板打开时，工作台、侧栏和新对话的快捷键不作用于背后的对话。
function pageCovered(): boolean {
  return Object.values(panelState).some(panel => panel.value) || overlayDepth() > 0 || fullLayerOpen(layerVisible);
}
// Mac 窗口顶部菜单里点的命令。和对应的快捷键一样：盖着面板或确认框时不动背后的对话。
function onShellMenu(e: Event): void {
  const key = String((e as CustomEvent).detail || '');
  if (key === 'settings') { openSettings(); return; }
  if (!key || showSettings.value || pendingConfirm.value || accountOpen.value || pageCovered()) return;
  executeCommand(key);
}
function openSettings(): void {
  if (pendingConfirm.value || accountOpen.value || document.querySelector('dialog[open]')) return;
  workspaceExpanded.value = false;
  sidebar.value?.dismissDrawer();
  showSettings.value = true;
}
function onEsc(e: KeyboardEvent) {
  if (isImeEvent(e)) return;
  const typing = isTypingTarget(document.activeElement);
  const mod = modPressed(e, typing) && !e.shiftKey && !e.altKey;
  const key = e.key.toLowerCase();
  // ⌘K / Ctrl+K：打开设置并搜索功能。苹果软件统一用 ⌘, 打开设置，也认。
  if ((key === 'k' && mod) || (key === ',' && e.metaKey && mod)) {
    e.preventDefault();
    if (!e.repeat) openSettings();
    return;
  }
  // 设置弹窗自己处理键盘。
  if (showSettings.value) return;
  const covered = pageCovered();
  // ⌘B / Ctrl+B：切换左侧对话侧栏（桌面高频快捷键）
  if (key === 'b' && mod && !covered) {
    if (entered.value && (!typing || document.activeElement?.classList.contains('composer-input'))) {
      if (!detailLayout.matches) workbenchOpen.value = false;
      e.preventDefault();
      window.dispatchEvent(new CustomEvent('owlagent:toggle-sidebar'));
      return;
    }
  }
  // ⌘J / Ctrl+J：展开或收起对话工作台
  if (key === 'j' && mod) {
    e.preventDefault();
    if (!covered) toggleDetails();
    return;
  }
  // Alt+N 或 Ctrl+Shift+O / ⇧⌘O：立即新建对话并聚焦输入框
  if (isNewChatKey(e, typing)) {
    e.preventDefault();
    if (!covered) newChat(true);
    return;
  }
  // 代码对比弹窗打开时：Alt+← / Alt+→ 快速切换上一个 / 下一个改动文件
  if (diffModal.value.open && e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    stepDiffFile(e.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  // 放大查看时 ←/→ 翻看上一张/下一张图（缩略图墙打开时交给它，不翻背后的灯箱）
  if (lightbox.value && !gallery.value && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    lightboxNav(e.key === 'ArrowLeft' ? -1 : 1);
    return;
  }
  if (e.key === 'Escape') {
    if (e.defaultPrevented) return;
    if (accountOpen.value || pendingConfirm.value) return;
    // 下面这几样都开在最上面，底下可能还有面板。这一下只关它，别让遮罩指令再把那个面板关掉。
    if (msgMenu.value || imgMenu.value || diffModal.value.open || changesOverview.value.open || gallery.value || lightbox.value) e.preventDefault();
    if (msgMenu.value) { closeMsgMenu(); return; }
    if (imgMenu.value) { imgMenu.value = null; return; }
    if (diffModal.value.open) { closeFileDiff(); focusComposerInput(); return; }
    if (changesOverview.value.open) { changesOverview.value.open = false; focusComposerInput(); return; }
    if (gallery.value) {
      gallery.value = false;
      return;
    }
    if (lightbox.value) {
      lightbox.value = null;
      return;
    }
    if (isTypingTarget(document.activeElement)) return;
    // 面板上面又开了一层（选文件夹、确认框、共享弹窗），或者面板下面还开着图片标注、PPT 精修、内置浏览器：
    // 最上面那层由 v-backdrop-close 关。这里再关一次，下面那层和里面没保存的内容就一起没了。
    const owner = escOwner(overlayDepth(), layerVisible);
    if (owner === 'overlay') return;
    if (owner === 'layer') e.preventDefault();
    if (runEscCloseChain(escChain)) return;
  }
}

function useExample(text: string) {
  if (!input.value.trim()) input.value = text;
  else if (!input.value.endsWith(text)) input.value += '\n' + text;
  focusComposerInput(true);
}

const atBottom = ref(true);
function pauseAutoScroll() {
  atBottom.value = false;
}
// 用户是否就停在顶部附近。决定「回到顶部」按钮要不要点亮、以及整条导航钮要不要浮现。
const atTop = ref(true);
const scrollNav = ref<HTMLElement>();
// 首次排版时 content-visibility 可能只给出预估高度。字体、附件和输入区也会改变可用高度。
watch([threadEl, () => !!messages.value.length, loadingConv], ([el], _, clear) => {
  if (!el) return;
  const inner = el.querySelector('.thread-inner');
  if (!inner) return;
  let readFrame = 0;
  function measureAfterLayout(follow = false) {
    cancelAnimationFrame(readFrame);
    readFrame = requestAnimationFrame(() => {
      if (follow && atBottom.value) el!.scrollTop = el!.scrollHeight;
      recomputeScrollEdges(el!, scrollNav.value);
    });
  }
  // 窄屏加附件时导航按钮会占用一行。等布局完成再更新滚动和按钮，否则 WebKit 会丢掉再次变高的通知。
  const sizes = new ResizeObserver(() => measureAfterLayout(atBottom.value));
  // 主动查看明细时保持当前阅读位置，不把新展开的长列表直接卷到末尾。
  function reading(event: Event) {
    if (!(event.target as Element)?.closest('summary, button[aria-expanded]')) return;
    pauseAutoScroll();
    // 原生 details 会在点击的默认动作中切换，捕获阶段的 nextTick 仍会读到旧高度。
    measureAfterLayout();
  }
  inner.addEventListener('click', reading, true);
  sizes.observe(el);
  sizes.observe(inner);
  clear(() => {
    cancelAnimationFrame(readFrame);
    sizes.disconnect();
    inner.removeEventListener('click', reading, true);
  });
}, { flush: 'post' });
// 字体、附件或可跳过绘制的旧消息重排时，浏览器可能先触发 scroll，再触发 ResizeObserver。
let bottomTop = 0;
function recomputeScrollEdges(el: HTMLElement, nav?: HTMLElement) {
  // 手机上的导航按钮独占一行。切换语言、缩小字号或移除附件后，如果腾出这一行就能
  // 看完全部消息，必须把它收起，避免按钮本身造成溢出，反过来让按钮一直显示。
  // 只在尺寸变化后的帧里读取按钮样式，常规滚动不用反复测量导航。
  const overflow = el.scrollHeight - el.clientHeight;
  if (nav && overflow > 0) {
    const style = getComputedStyle(nav);
    if (style.position !== 'absolute' && overflow <= nav.offsetHeight + (parseFloat(style.marginBottom) || 0)) {
      atTop.value = atBottom.value = true;
      bottomTop = 0;
      return;
    }
  }
  atTop.value = el.scrollTop < 3;
  atBottom.value = overflow - el.scrollTop < 4;
  if (atBottom.value) bottomTop = el.scrollTop;
}
function onThreadScroll() {
  const el = threadEl.value;
  if (!el) return;
  // 还在原来的底部位置或被布局推向下方时继续跟随。主动上滚、展开详情直接退出跟随。
  if (atBottom.value && el.scrollTop >= bottomTop && el.scrollHeight > el.scrollTop + el.clientHeight + 1) {
    el.scrollTop = el.scrollHeight;
  }
  recomputeScrollEdges(el);
}
/**
 * 滚到底部。force=false（流式生成时）只在"用户本来就在底部"时跟随——
 * 用户上滑看历史时绝不把他强行拽回底部（体验第一）；想回去点"回到底部"按钮即可。
 * force=true 用于用户自己的动作（发送、点回到底部）。
 */
function scrollToBottom(force = false) {
  if (!force && !atBottom.value) return;
  nextTick(() => {
    const el = threadEl.value;
    if (el) {
      el.scrollTop = el.scrollHeight;
      recomputeScrollEdges(el); // 同步 atBottom（=true）与 atTop（长内容到底后＝false，导航钮据此点亮「回到顶部」）
    }
  });
}

/** 一键回到最顶（用户自己的动作，直接置顶）。与顶栏的「回到最新」成对。 */
function scrollToTop() {
  nextTick(() => {
    const el = threadEl.value;
    if (el) {
      el.scrollTop = 0;
      recomputeScrollEdges(el);
    }
  });
}




/** 篇18 §7.2：点「确认执行」→ 清掉卡片、以"确认"作为下一条消息发送（触发后端确认注入 + 引擎执行那条命令；灾难级永拒）。 */
function confirmRun(m: ViewMessage): void {
  if (sending.value) {
    showToast(uiText('正在生成中，稍等它结束再确认'));
    return;
  }
  m.confirm = undefined;
  persistConv(currentId.value, messages.value);
  // 确认只提交卡片对应的文字。输入框和附件可能属于另一项工作。
  void onSend({ text: '确认' });
}
/** 取消确认：清掉卡片（并落盘防僵尸卡），不执行（什么都不做，命令不会跑）。 */
function cancelConfirm(m: ViewMessage): void {
  m.confirm = undefined;
  persistConv(currentId.value, messages.value); // 同上：清掉就别再让刷新把它唤回来
}
// —— ⭐ 方案选择器（用户 2026-08-15）：复杂且需求不明确 → 三方案卡；点击选择后执行，30 秒不选自动选推荐方案 ——
// T116（2026-09-05）：倒计时由「全局单例」改为「按卡登记」——单例的两条真凶：
//   ① A 对话的卡在倒计时，切到 B 又出一张卡 → A 的定时器被清掉，A 那张永远不会自动补齐；
//   ② 到点回调 finishWizard 只会写 input.value + onSend()，发的是**眼前那条**对话——
//      用户切走之后，A 的补齐落进了 B 里（B 平白多出一条「我的选择：…」）。
// 现在按 <对话 id>#<卡片 at> 登记，每张卡各走各的；到点回调带上卡片所在对话 id，定向发回去。
// 切换对话**不清**倒计时（无人值守自动补齐要接着走），只有组件卸载才全清。
const plansTimers = new Map<string, number>(); // key = convId + '#' + 卡片 at → setTimeout 句柄
let plansTick: number | undefined; // 秒针：全局只留一根（有卡在倒计时就走、全清完自停）
const nowTick = ref(Date.now()); // 让向导卡上的「还剩 N 秒」真走起来
/** 某条对话此刻的消息数组：当前对话＝视图数组；在跑的＝活数组；其余＝会话记录里的持久数组。 */
function convMessages(convId: string): ViewMessage[] | undefined {
  if (convId === currentId.value) return messages.value;
  return liveArrays.get(convId) ?? conversations.value.find((c) => c.id === convId)?.messages;
}
/** 按卡片 at 重新定位那张卡（会话卸载重载后消息对象会换新、cloneMessages 每次都造新 plans 对象，只能靠 at 认人）。 */
function findPlansMsg(convId: string, at: number): ViewMessage | undefined {
  return convMessages(convId)?.find((x) => {
    const w = x.plans as unknown as PlansWizard | undefined;
    return !!w && !w.done && (w.at || x.at || 0) === at;
  });
}
function plansKeyOf(m: ViewMessage, convId: string): string {
  const w = m.plans as unknown as PlansWizard | undefined;
  return convId + '#' + (w?.at || m.at || 0);
}
/** 清倒计时：给 key＝只清那一张卡；不给＝全清（只在组件卸载时用）。 */
function clearPlansTimer(key?: string): void {
  if (key === undefined) {
    for (const t of plansTimers.values()) window.clearTimeout(t);
    plansTimers.clear();
  } else {
    const t = plansTimers.get(key);
    if (t) window.clearTimeout(t);
    plansTimers.delete(key);
  }
  if (!plansTimers.size && plansTick) {
    window.clearInterval(plansTick);
    plansTick = undefined;
  }
}
function startPlansCountdown(m: ViewMessage, convId: string): void {
  const w = m.plans as unknown as PlansWizard | undefined;
  if (!w || w.done) return; // 已选完（刷新/重连回放）不再倒计时
  const cid = convId || currentId.value;
  const at = w.at || m.at || 0;
  const key = cid + '#' + at;
  clearPlansTimer(key); // 同一张卡重排（touchWizard 续时）先清它自己的旧定时器，别的卡一概不受影响
  // 按时限走：多步向导步多给时长（30s 打底·每多一步 +15s）；刷新后按存下来的 deadline 续算，绝不重新计时放水
  const left = w.deadline ? Math.max(800, w.deadline - Date.now()) : 30_000;
  plansTimers.set(
    key,
    window.setTimeout(() => {
      clearPlansTimer(key);
      const mm = findPlansMsg(cid, at) ?? m; // 会话卸载重载过 → 按 at 认人；认不到就用原对象兜底
      const ww = mm.plans as unknown as PlansWizard | undefined;
      if (ww && !ww.done) void finishWizard(mm, true, cid);
    }, left),
  );
  if (!plansTick) plansTick = window.setInterval(() => { nowTick.value = Date.now(); }, 1000);
}
function curStep(m: ViewMessage): PlanStep {
  const w = m.plans as unknown as PlansWizard;
  return w.steps[Math.min(w.current, w.steps.length - 1)];
}
// 模板只读辅助（模板里不做 as 断言——vue-tsc 模板坑）
function plansDone(m: ViewMessage): string { return (m.plans as unknown as PlansWizard | undefined)?.done || ''; }
function plansCur(m: ViewMessage): number { return (m.plans as unknown as PlansWizard).current; }
function plansStepsCount(m: ViewMessage): number { return (m.plans as unknown as PlansWizard).steps.length; }
function plansAuto(m: ViewMessage): boolean { return !!(m.plans as unknown as PlansWizard | undefined)?.auto; }
/** 剩余秒数文案（真走秒·刷新按 deadline 续算）；口径在 utils/planProgress（纯函数·单测钉住）。 */
function plansLeftText(m: ViewMessage): string {
  const w = m.plans as unknown as PlansWizard;
  return planLeftTextOf(w.deadline, nowTick.value);
}
/** 倒计时进度条百分比（0~100）；老数据没时限字段就不显示进度。 */
function plansLeftPct(m: ViewMessage): number {
  const w = m.plans as unknown as PlansWizard;
  return planLeftPctOf(w.deadline, w.timeoutMs, nowTick.value);
}
/** 已答步骤的回执 chip（点它跳回那步改选）。 */
function answeredChips(m: ViewMessage): Array<{ idx: number; answer: string }> {
  const w = m.plans as unknown as PlansWizard;
  return answeredChipsOf(w.steps, w.current);
}
function goStepTo(m: ViewMessage, idx: number): void {
  const w = m.plans as unknown as PlansWizard;
  w.current = clampStepIndex(w.steps.length, idx); // 口径在 utils/planWizard（纯函数·单测钉住）
  touchWizard(m);
}
/** 用户在卡上有任何操作（点选/翻步/打字）→ 重新给足一整轮时间（用户 2026-08-17 真机：正看着想着
 *  就「超时按推荐补齐」了——操作说明人在看，倒计时该让路而不是催命）。 */
function touchWizard(m: ViewMessage): void {
  const w = m.plans as unknown as PlansWizard | undefined;
  if (!w || w.done) return;
  w.deadline = Date.now() + (w.timeoutMs || 30_000);
  startPlansCountdown(m, currentId.value); // 按新 deadline 重排定时器（用户在卡上操作＝人就在这条对话里）
}
function goStep(m: ViewMessage, d: number): void {
  const w = m.plans as unknown as PlansWizard;
  w.current = clampStepIndex(w.steps.length, w.current + d);
  touchWizard(m);
}
function advanceWizard(m: ViewMessage): void {
  const w = m.plans as unknown as PlansWizard;
  const next = nextUnanswered(w.steps);
  if (next < 0) void finishWizard(m, false);
  else w.current = next;
}
async function pickOption(m: ViewMessage, pi: number): Promise<void> {
  const w = m.plans as unknown as PlansWizard;
  if (w.done) return;
  const st = curStep(m);
  const item = st.items[pi];
  if (!item) return;
  st.answer = item.title;
  touchWizard(m);
  advanceWizard(m);
}
// 自定义草稿按卡片各自存放（2026-08-17：原先全局一个 ref——同屏两张方案卡会串字）
function wizDraft(m: ViewMessage): string {
  return (m.plans as unknown as PlansWizard & { draft?: string }).draft || '';
}
function setWizDraft(m: ViewMessage, v: string): void {
  (m.plans as unknown as PlansWizard & { draft?: string }).draft = v;
  touchWizard(m);
}
async function submitCustomStep(m: ViewMessage): Promise<void> {
  const txt = wizDraft(m).trim();
  if (!txt) return;
  const w = m.plans as unknown as PlansWizard;
  if (w.done) return;
  curStep(m).answer = `自定义：${txt.slice(0, 60)}`;
  setWizDraft(m, '');
  advanceWizard(m);
}
function skipStep(m: ViewMessage): void {
  const w = m.plans as unknown as PlansWizard;
  if (w.done) return;
  curStep(m).answer = '（跳过）';
  touchWizard(m);
  advanceWizard(m);
}
/** ✕ ＝ 不等了：未答的步骤按推荐补齐，直接执行。 */
function closeWizard(m: ViewMessage): void {
  const w = m.plans as unknown as PlansWizard;
  fillRecommended(w.steps); // 只补没答的，已答的一个字不动（口径在 utils/planWizard）
  void finishWizard(m, false);
}
/** 方案卡收口：把选择汇总成一句指令发出去。
 *  convId＝这张卡属于哪条对话（不给＝当前对话；模板上的点选/跳过/✕ 都发生在当前对话）。
 *  T116：卡片所在对话 ≠ 眼前这条时（超时自动补齐最常见），走定向发送发回去——
 *  绝不再往用户眼前这条对话里塞一条「我的选择：…」。 */
async function finishWizard(m: ViewMessage, auto: boolean, convId?: string): Promise<void> {
  const w = m.plans as unknown as PlansWizard;
  if (!w || w.done) return;
  const cid = convId || currentId.value;
  clearPlansTimer(plansKeyOf(m, cid)); // 只清这张卡的倒计时，别的对话/别的卡接着走
  if (auto) {
    for (const s of w.steps) {
      if (!s.answer) s.answer = s.items[s.recommended]?.title || '';
    }
    w.auto = true;
  }
  const parts = w.steps.map((s, i) => {
    const q = s.question ? `「${s.question}」` : `第${i + 1}步`;
    return `${['①', '②', '③', '④'][i] || i + 1}${q}选 ${s.answer}`;
  });
  w.done = parts.join('；');
  // 卡片落定先落盘（本地快照 + idb + 服务端一把落）——原先只 saveConversations()、不推服务端，
  // 刷新后从服务端拉回来的还是「未选完」，卡片会再倒计时一次、甚至再补齐一次。
  const arr = convMessages(cid);
  if (arr?.length) persistConv(cid, arr);
  else void saveConversations();
  const text = (auto ? '（超时未选完，系统已按推荐补齐）' : '') + `我的选择：${w.done}——请直接按这些执行，不要再反问。`;
  if (cid !== currentId.value) {
    await sendToConv(cid, text); // 用户已经切走：发回卡片所在那条对话，绝不打扰他眼前这条
    return;
  }
  await onSend({ text });
}


/** 会话过期 → 一键重新登录：清掉失效令牌、跳到登录页（登录成功后会自动回到对话）。
 *  只有失败气泡被判定为「本产品登录过期」时才出现这个入口——比让用户对着一个点了也没用的「重试」干着急强。 */
function goRelogin() {
  auth.clear(); // 与统一请求层 401 即清登录态一致：先把死令牌清掉，避免带着它空跑
  router.push('/login');
}


function onKeydown(e: KeyboardEvent) {
  // ⚠️ 中文输入法（IME）合成期间的 Enter 是"确认选词"，绝不能当成"发送"——
  // 否则中文用户每次敲回车选字都会被中途误发半截内容（血泪第 9 条：中文输入最高频坑）。
  // isComposing 为现代标准；keyCode===229 是部分浏览器/输入法的兜底信号。
  if (isImeEvent(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) void onSend();
  }
}

/**
 * 定时任务「到点结果」实时送达（用户 2026-07-02 真机坑修复）：把一条到点结果**当场**弹进对话——
 * 「五分钟后提醒我吃药」到点直接冒在这条对话里，不用再跑去「定时任务」面板翻历史。
 * 权威副本永远在服务端会话库（刷新即在，`at` 与库里同一刻）；这里只是让**正开着页面**的用户当场看见。
 * 按 `at` 与会话里已有消息去重（刷新已拉过就不重复弹）；返回 true＝确实新注入了一条（用于轻提示）。
 */
let scheduledPollTimer: ReturnType<typeof setInterval> | undefined;
// 协同旁观定时器（用户 2026-07-05）：每几秒问一下后台「我名下的对话有没有 AI 在跑」（代登管理员/定时任务在本账号里干活），发现有就自动接上、把实时过程播到眼前。
let coopWatchTimer: ReturnType<typeof setInterval> | undefined;

const { currentScheduledPreview, schedElapsedLabel, attachScheduledPreview, scheduledPreviews, scheduledWatching } = createSchedPreview({ currentId, messages, nowTs, scrollToBottom });
const { history: historyDirectory, rememberHistory, fetchLinkedConversation, loadEarlier: loadOlderConversations, allConversationIds, loadConversations, ensureConvLoaded, peekCachedBody, ensureAllLoaded, normalizeImagesToDisk, saveConversations, writeConversations, pushConvToServer, deleteConvsOnServer, dropLiveSnapshotIfRemoved, reconcileLostImages, persistConv, syncConvsFromServer } = createConvStore({
  auth, messages, conversations, saveError, inflight, liveArrays, activeJobs, LEGACY_CONV_KEY, LIVE_KEY, MAX_CONVERSATIONS, convKey, prependConv, writePendingNewDraft,
}); // T52 会话持久化下沉（函数体逐字未动·deps 注入）
const { backendWatchTick, pollScheduledDeliveries, backendWatchTimer: backendWatchTimerRef } = createDeliveries({ messages, conversations, currentId, historyHeaders: () => historyHeaders(historyDirectory.scope), showToast, scrollToBottom, saveConversations, MAX_CONVERSATIONS, backendDown, supervisorMissing, mediaUnavailable, persistConv, scheduledPreviews, ensureConvLoaded, systemAlerts, diskLow, lastExit, issueUnread }); // T52 收件箱轮询+失联守望下沉（backendWatchTimer 经 getter/setter 桥接原两处直用）；systemAlerts＝T143 告警横幅、diskLow＝T133 磁盘低水位、lastExit＝T11 上次异常退出
const modelPicker = useModelPicker(activeRoleId);
const { onSend, sendToConv, retryTurn, reconnectJob, watchAttach, onStopClick, onSendClick, queuedTasks, cancelQueued, drainQueue, restoreQueues, disposeSendTimers } = createSendPipeline({
  pendingSelection: modelPicker.pendingSelection,
  expectedSelection: modelPicker.expectedSelection,
  app, messages, conversations, currentId, input, entered, sending, isCodingRun, operateOn, attachments, activeSkillIds, inflight, liveArrays, showToast, markStatus, settlePlanTerminal, startPlansCountdown, mergeSources, lastAssistant, scrollToBottom, clearDraft, persistConv, saveConversations, normalizeImagesToDisk, syncConvsFromServer, speakFeedDone, speakFeedAbort, autoSpeakOnDelta, stopSpeakForConv, ensureConvLoaded, auth, generatingIds, aborters, activeJobs, stoppedConvs,
  onFileTouched: (p: string) => {
    revertedFiles.value.delete(p);
    if (pendingRestores.has(p)) pendingRestores.set(p, false);
    if (diffModal.value.target === p) diffRevision.value = undefined;
    if (changesOverview.value.open && overviewRevisions.value.has(p)) {
      const keep = new Map(overviewRevisions.value);
      keep.delete(p);
      overviewRevisions.value = keep;
    }
  },
}); // T52 发送管线下沉

// —— T52 拆分·上下文注入（统一放发送管线挂回之后：全部依赖已就位）——
provide(MODEL_PICKER, modelPicker);
provide(SIDE_DOCK_CTX, { showBrowser, operateOn });
provide(WORKBENCH_DOCK_CTX, {
  messages, sending, entered, workbenchOpen, currentId, fileReadOnlyReason,
  openFileDiff: (target, backup, message) => openFileDiff(target, backup, message, true),
  revertFile: revertDockFile, revertedFiles, revertingFiles,
  dockPages, previewDockPage,
  roleName: computed(() => workspaceProps.value.roleName), availablePanels, onMenuSelect,
  backendDown, supervisorMissing, mediaUnavailable, activeJobs, nowTs,
});

// 详情展开后任务可能已经完成，也可能切到另一条对话。不能让旧按钮停止下一轮或清空队列。
function stopDockTask(id: string, job: string, event: MouseEvent) {
  if (!job || !sending.value || id !== currentId.value || activeJobs.get(id) !== job || queuedTasks.value.length) {
    showToast(uiText('任务状态已变化，请重新查看'));
    return;
  }
  onStopClick(event);
}
provide(CHAT_COMPOSER_CTX, {
  attachments, removeAttachment, retryAttachment, activeSkills, removeSkillAt, queuedTasks, cancelQueued,
  dragOver, onComposerDragOver, onComposerDragLeave, onDrop, input, sending, isCodingRun,
  onKeydown, onPaste, pickFiles, micState, onMicClick, onStopClick, currentId, onSendClick,
  messages, allChangedFiles, selectSkill, runSlashCommand,
});
provide(CHAT_THREAD_CTX, {
  fileReadOnlyReason,
  FOLD_STEP, acceptanceShot, answeredChips, assetThumb, cancelConfirm, cancelEditMsg, closeFeedbackReason, closeWizard, confirmRun, continueProject, copiedIdx, copyDeliveryNote, copyMsg, curStep, currentScheduledPreview, editingIdx, editingText, elapsedLabel, entered, loadingConv, exportExcel, exportWord, exportingIdx, feedbackReasonIdx, feedbackReasonText, foldFrom, goRelogin, goStep, goStepTo, imgFailed, imgFailReason, imgDisplaySrc, waitedSeconds, lightbox, onImgError, onImgLoad, retryImg, hasMarkdownTable, hasModel, canRestartFor, hiddenCount, imgCutout, isGenerating, isImageFile, isTouchDevice, loadEarlier, messages, msgKey, onDocContext, onThreadScroll, pauseAutoScroll, openCanvas, openChangesOverview, openFileDiff, openImgMenu, openMsgMenu, openPptEdit, pickOption, plansAuto, plansCur, plansDone, plansLeftPct, plansLeftText, plansStepsCount, previewHtml, reduceMotionActive, rememberFromFeedback, restartBackend, retryTurn, retryVerifyFix, revertFile, revertedFiles, revertingFiles, savingPref, schedElapsedLabel, sending, setFeedback, setWizDraft, showModels, showSettings, skipStep, speakMsg, speakingIdx, submitCustomStep, submitEditMsg, submitFeedbackReason, threadEl, ttsSupported, useExample, verifyFailed, wizDraft,
});
provide(CHAT_PREVIEW_CTX, {
  overviewFiles, changesOverview, overviewReadOnlyReason, canRestoreOverview, canRestoreSelection, closeFileDiff, convImages, copyDiffPath, copyImage,
  diffExpanded, diffModal, diffReadOnlyReason, revertDiffFile, diffMode, diffNavCount, diffSideRows, diffUnifiedRows, hlSegs, imgMenu, imgMenuCanvas, imgMenuCutout,
  openFileDiff: openOverviewDiff, previewHtml, revertFile: revertOverviewFile, revertSelectedFiles, revertedFiles, revertingFiles, stepDiffFile, timeText, toggleDiffHunk, toggleOverviewSel,
  downloadImage, downloadSelectedImages, gallery, galleryBusy, galleryDone, galleryInvert, galleryList, galleryLoaded, gallerySel, gallerySelectAll, galleryTotal, lightbox, lightboxDim, lightboxNav, onGalleryCellClick, onLightboxLoad, openGallery, zipBusy, zipSelectedImages,
});
let cancelPanelPrefetch: (() => void) | undefined;
onBeforeUnmount(() => cancelPanelPrefetch?.());
onMounted(async () => {
  window.addEventListener('keydown', onEsc);
  window.addEventListener('owlagent:menu', onShellMenu);
  const asked = panelFromUrl(location.href, availablePanels.value);
  if (asked) {
    history.replaceState(history.state, '', asked.href); // 只管这一次，刷新时不再打开
    if (asked.key) executeCommand(asked.key);
  }
  // 2026-10-20：空闲时把最常打开的几块面板 chunk 悄悄取回来（首次打开实测 559/577ms → 只剩渲染）。
  //   saveData / 2G 网络不预取（见 utils/panelPrefetch.ts 的三条边界），失败一律静默。
  try {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    // 2026-10-20 实测：预取若在挂载后立刻开跑，会和「首屏渲染 300 条消息」抢资源（性能基线 render300 163→308ms）。
    //   故先等 8 秒（用户已经能看到内容、也确实在空闲），间隔 500ms；数据证明快在「点开面板」那一刻，不在前几秒。
    //   （2026-10-20 实测：3 秒仍会与「升级后旧 chunk 被清」的恢复流程抢时序，8 秒才稳——宁可少快一点。）
    if (shouldPrefetch(conn)) {
      const allowed = PANEL_PREFETCH.filter(task => availablePanels.value.some(panel => panel.key === task.key));
      cancelPanelPrefetch = prefetchOnIdle(allowed, { gapMs: 500, delayMs: 8000 });
    }
  } catch { /* 预取只是锦上添花，任何异常都不影响页面 */ }
  // ★ 后端失联守望（2026-08-21·真机两次无声消失）：每 15s 轻探 /api/health（仅标签页可见时），
  //   连续 2 次不应答 → 亮失联横幅（自动重试中+指路启动器）；探通即收起并 toast「已恢复」。
  //   纯只读探测、绝不写任何东西；组件卸载即清计时器。
  backendWatchTimerRef.set(window.setInterval(() => void backendWatchTick(), 15000));
  // ★T11：进门先探一次，别等满 15 秒。「上次是意外退出的」这句话的价值全在**刚打开就看见**——
  //   等一刻钟才冒出来，用户早就把「刚才怎么没了」这件事翻篇了。同一次探测顺带把磁盘/看护两条横幅也提前就位。
  void backendWatchTick();
  void checkModel(); // 核对是否已配置模型，未配则在空态给引导卡
  // 自动朗读等语音偏好按(用户+角色)隔离：先按「默认助手」作用域就位（不管有没有角色权限都先隔离到本用户）；
  // 能管理角色的，再由 loadActiveRole 拿到当前角色后细化到该角色。切用户/切角色都整页刷新，作用域随之重来。
  app.applyVoiceScope(auth.user?.username || '', '');
  if (auth.can('profiles')) void loadActiveRole(); // ⑧ 拉当前角色名，头部指示用
  // 恢复本地对话：加载完会话目录立刻打开首条对话并恢复草稿，避免首屏被图片对账请求阻塞跳闪；
  // 历史丢链图片补回与大图转存放到后台紧接异步执行。
  const pendingOpen = sessionStorage.getItem(PENDING_OPEN_CONV_KEY);
  await loadConversations(pendingOpen || '');
  if (asyncScope.disposed) return;
  readDraftMap();
  // 先核对已有缓存中的图片。下面新打开的对话会单独核对，避免冷启动重复上报。
  void reconcileLostImages();
  sessionStorage.removeItem(PENDING_OPEN_CONV_KEY);
  if (pendingOpen && !editedDuringLoad) {
    await openConversationAsync(pendingOpen);
  } else if (!editedDuringLoad && !entered.value && conversations.value.length) {
    await openConversationAsync(conversations.value[0].id);
  }
  if (asyncScope.disposed) return;
  historyReady.value = true;
  void saveConversations();
  // 只恢复本页还未接管的对话。等列表返回时，用户可能已经发送了第一条消息。
  const recoverable = conversations.value.filter(c => !inflight[c.id] && !stoppedConvs.has(c.id)).map(c => c.id);
  if (recoverable.length) {
    const running = await listJobs(recoverable, historyHeaders(historyDirectory.scope));
    if (asyncScope.disposed) return;
    const byConversation = new Map<string, JobInfo[]>();
    for (const job of running) {
      if (job.kind === 'scheduled') continue;
      const group = byConversation.get(job.convId);
      if (group) group.push(job);
      else byConversation.set(job.convId, [job]);
    }
    for (const jobs of byConversation.values()) void reconnectJob(jobs);
  }
  // 恢复刷新前的排队任务（放在重连之后：在飞作业此刻已 inflight=true，排队不会抢在它前头跑）。
  restoreQueues();
  drainQueue(currentId.value); // 当前对话若空闲且有排队 → 立刻接着跑；若在生成则等其结束由 watch 放行
  // 定时任务「到点结果」实时送达：每 25 秒来后端收件箱取一次，把结果当场弹进对话（吃药提醒直接冒在对话里）。
  //   页面加载时会话库已随 loadConversations 拉过到点结果（刷新即在），故只需覆盖"页面开着期间"到点的那些。
  window.addEventListener('owlagent:open-models', onOpenModels);
  scheduledPollTimer = setInterval(() => void pollScheduledDeliveries(), 25000);
  // 协同旁观（用户 2026-07-05）：每 4 秒问一下后台「我名下的对话有没有 AI 在跑」——代登管理员/定时任务在本账号里干活时，
  //   自动接上那一路、把实时过程（正文/工具轨迹/图文…）播到眼前，既能看又不打断，两边都还能继续打字。
  coopWatchTimer = setInterval(() => void coopWatchTick(), 4000);
});
onBeforeUnmount(() => {
  asyncScope.dispose();
  modelRequest?.abort();
  downloadObjectUrls.dispose();
  screenshotObjectUrls.dispose();
  assetObjectUrls.dispose();
  assetThumbs.value = {};
  window.removeEventListener('keydown', onEsc);
  window.removeEventListener('owlagent:menu', onShellMenu);
  window.removeEventListener('owlagent:open-models', onOpenModels);
  if (scheduledPollTimer) clearInterval(scheduledPollTimer);
  if (coopWatchTimer) clearInterval(coopWatchTimer);
  if (toastTimer) clearTimeout(toastTimer);
  disposeSendTimers();
  if (backendWatchTimerRef.get()) { window.clearInterval(backendWatchTimerRef.get()); backendWatchTimerRef.set(0); } // 失联守望计时器随组件卸载清掉
  // 卸载时也中止在途的常规对话 SSE 与媒体上传（用户 2026-08-11）：先前只清了 scheduledAborters，
  //   常规 aborters（587）与 mediaAborters（媒体上传）没 abort——组件级卸载（登出/路由切走）会把在途请求悬着、短暂占用。
  //   整页刷新时浏览器会自动断，但组件卸载场景需主动清。已结束的作业其 controller.abort() 是空操作、无副作用。
  for (const ab of aborters.values()) { try { ab.abort(); } catch { /* 已结束/已中止 → 忽略 */ } }
  aborters.clear();
  abortAllMediaUploads(); // 在途媒体上传同样中止+清空（拆出的附件管线组合式提供·口径不变）
});
</script>

<template>
  <div class="home chatapp" :class="{ chatting: entered, inspecting: workbenchOpen }">
    <WelcomeBackdrop v-if="!entered && historyReady" :animate="animateWelcome" />

    <p class="reply-notice" role="status">{{ replyNotice }}</p>
    <!-- 顶部提示排成一列，同时出现时不互相盖住。 -->
    <div class="notices">
      <!-- 本地保存失败横幅：绝不让对话在用户毫不知情中丢失（出问题要讲清原因、给反馈入口） -->
      <div v-if="saveError" class="save-error" role="alert">
        <WarnSign class="save-error-ic" />
        <span class="save-error-txt">{{ saveError }}</span>
        <button class="save-error-x" type="button" aria-label="知道了" @click="saveError = ''" v-html="ICONS.close"></button>
      </div>

      <!-- 后端失联横幅（2026-08-21·用户真机两次「后端无声消失」的兜底可见化）：任何原因后端不应答，
           界面如实亮出来 + 自动重试 + 指路重启——绝不装没事。恢复后自动收起并报「已恢复」。 -->
      <!-- T91 变体：后端还活着、但外层看护（监督器）没了——后端一崩就没人拉起，同一条横幅如实亮出来 + 一键补上。 -->
      <!-- 看护失联只有管理员能处理，普通用户点了也会被拒绝，不给他看。 -->
      <div v-if="backendDown || (supervisorMissing && isAdmin)" class="save-error backend-down" role="alert" data-testid="backend-down-banner">
        <WarnSign class="save-error-ic" />
        <span v-if="backendDown" class="save-error-txt">{{ backendDownNote }}</span>
        <template v-else>
          <span class="save-error-txt">监督器失联：后端还在跑，但看护进程已经不在了——它一旦崩溃就没人自动拉起。点右边一键补上。</span>
          <button class="save-error-x" type="button" data-testid="supervisor-launch-btn" @click="launchSupervisor">本机一键拉起</button>
        </template>
      </div>

      <div v-if="!backendDown && mediaUnavailable && !mediaWarningDismissed" class="save-error system-alert" role="status" data-testid="media-offline-banner">
        <span class="save-error-txt">附件目录暂时不可用，文字对话可继续。{{ isAdmin ? '请检查存储盘、目录和读写权限。' : '请联系管理员检查。' }}</span>
        <button class="save-error-x" type="button" aria-label="关闭附件提醒" @click="mediaWarningDismissed = true" v-html="ICONS.close"></button>
      </div>

      <!-- ★T133 磁盘低水位横幅：只提醒、绝不拦任何写入、绝不删任何东西。点 ✕ 关掉的是**当前这个档位**——
           盘继续掉进「快满了」会再弹一次（情况恶化绝不压掉）；磁盘一恢复，关闭记忆自动清空。 -->
      <div v-if="shouldShowDiskBanner(diskLow, diskLowDismissedTier)" class="save-error system-alert" role="alert" data-testid="disk-low-banner">
        <WarnSign class="save-error-ic" />
        <span class="save-error-txt">{{ diskBannerText(diskLow!) }}</span>
        <button class="save-error-x" type="button" aria-label="知道了" @click="diskLowDismissedTier = diskLow!.tier" v-html="ICONS.close"></button>
      </div>

      <!-- ★T11 上次异常退出横幅：程序上一次不是正常关的（崩了/被强杀/卡死自救），重开后如实说一声——
           此前这一侧什么都不提示，用户只知道「刚才怎么没了」。点 ✕ 就是「知道了」：本地立刻收起 + 后端落盘，
           刷新/换设备都不再重复弹；再崩一次换了身份照样提醒。同一次崩溃的系统告警已在页面上时这条自动让位。 -->
      <!-- 系统提醒 / 上次异常退出：2026-09-20 起**不再弹页面横幅**（用户：「类似这样的提醒，不要弹出了」）——
           改成安静收在「运行日志」面板里（顶上一块「系统提醒」，一条一行、点「知道了」才消，刷新也还在）。
           一条都没少：产生提醒的判断、去重、IM 推送全都一字未动，只是不再打断你干活。 -->

      <!-- 轻提示（自动消失，可点关）：如"文件太大已跳过"等即时反馈 -->
      <div v-if="toast" class="toast" role="status" @click="toast = ''">{{ toast }}</div>
    </div>

    <header ref="topbar" class="topbar" data-drag>
      <div v-if="entered" class="chat-title" :title="chatTitle">{{ chatTitle }}</div>
      <div v-else class="brand">
        <OwlSign />OwlAgent
      </div>
      <button v-if="entered" v-show="!workbenchOpen" class="show-workbench" type="button" :title="`打开对话工作台 (${hotkeyLabel('Mod+J')})`"
        aria-label="打开对话工作台" :aria-keyshortcuts="hotkeyAria('Mod+J')" aria-controls="session-details" @click="toggleDetails">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
          <rect x="3" y="3.5" width="18" height="17" rx="3"/><path d="M14 4v16M6 9h5M6 13h3"/>
        </svg>工作台
      </button>
      <LanguageSwitch v-if="!entered" class="welcome-language" compact />
      <WorkspaceMenu v-if="!entered" v-model:expanded="workspaceExpanded" v-bind="workspaceProps" welcome @select="onMenuSelect" />
    </header>

    <ConversationSidebar
      v-if="entered"
      :menu-open="workspaceExpanded"
      ref="sidebar"
      :conversations="conversations"
      :history="historyDirectory"
      @remember="rememberHistory"
      @earlier="loadOlderConversations"
      :current-id="currentId"
      :generating-ids="generatingIds"
      :draft-previews="draftPreviews"
      @new="newChat(true)"
      @open="openConversation"
      @rename="renameConversation($event.id, $event.title)"
      @remove="removeConversations"
      @export="exportConversation"
      @journal="openJournal"
      @pin="togglePin"
      @open-channels="showChannelRecords = true"
    >
      <template #footer="{ compact }">
        <WorkspaceMenu v-model:expanded="workspaceExpanded" v-bind="workspaceProps" :compact="compact" @select="onMenuSelect" />
      </template>
    </ConversationSidebar>

    <!-- 空态：温暖首屏（仅首次进入前） -->
    <main v-if="!entered" class="stage" @compositionstart="beginWelcomeComposition"
      @compositionend="endWelcomeComposition" @focusout="endWelcomeComposition">
      <ChatWelcome :animate="animateWelcome">
        <ChatComposer :unsaved="draftSaveFailed" @retry-drafts="retrySavingDrafts" />
        <template #tools><SideDock /></template>
      </ChatWelcome>
    </main>

    <!-- 对话态：消息流（空对话则在原地显示内联问候，不跳回首屏） -->
    <!-- 消息流已拆至 components/chat/ChatThread.vue，通过 CHAT_THREAD_CTX 接收数据 -->
    <ChatThread :animate-welcome="animateWelcome" />

    <div v-if="entered" class="composer-dock">
      <div v-if="messages.length && !(atTop && atBottom)" class="scroll-nav" ref="scrollNav">
        <button type="button" aria-label="回到顶部" title="回到顶部" :disabled="atTop" @click="scrollToTop()">
          <span class="ic" v-html="ICONS.up"></span>
        </button>
        <button type="button" aria-label="回到最新" title="回到最新" :disabled="atBottom" @click="scrollToBottom(true)">
          <span class="ic" v-html="ICONS.down"></span>
        </button>
      </div>
      <div v-if="operateOn" class="device-notice" role="status">
        <span>允许查看{{ serviceHost }}屏幕</span>
        <button type="button" aria-label="关闭屏幕查看" title="关闭后仅影响后续消息，已发出的任务不受影响" @click="operateOn = false; focusComposerInput()">关闭</button>
      </div>
      <ChatComposer dock :unsaved="draftSaveFailed" @retry-drafts="retrySavingDrafts" />
    </div>

    <AccountPanel v-if="accountOpen && auth.user" :role-name="workspaceProps.roleName"
      @close="accountOpen = false" @exit="accountOpen = false; onMenuSelect('exit-impersonation')" />
    <WorkbenchDock :menu-open="workspaceExpanded" :session-title="chatTitle" :confirmation="actionTurn >= 0"
      @locate="locateTurn" @review="draftReview" @copy="copyTurn" @confirm="locateLiveTurn" @journal="openJournal"
      @stop="stopDockTask" @image="lightbox = $event" />

    <!-- 面板插件挂载（2026-08-23·注册表驱动渲染·「UI 也是插件」第二刀）：注册表登记的组件型面板
         全部经这一处循环挂载（v-if 显隐 + v-bind 属性 + v-on 事件）——新增面板只登记注册表，模板零改动。 -->
    <template v-for="p in panelMounts" :key="p.key">
      <component
        :is="p.component"
        v-if="p.showKey && panelState[p.showKey]?.value"
        v-bind="panelPropsOf(p.key)"
        v-on="panelEventsOf(p.key)"
      />
    </template>
    <!-- 内容层挂载（第二循环）：由内容驱动开合的层（通道记录/会话日志/浏览器/画布/PPT 精修）——注册表 LAYER_PLUGINS 统一挂载。 -->
    <template v-for="p in layerMounts" :key="p.key">
      <Transition :name="p.transition || ''" :css="!reduceMotionActive">
        <component
          :is="p.component"
          v-if="layerVisible(p.stateKey)"
          v-bind="panelPropsOf(p.key)"
          v-on="panelEventsOf(p.key)"
        />
      </Transition>
    </template>
    <TranslateLive v-if="showTranslate || translateLoaded" :open="showTranslate" @close="showTranslate = false" />
    <!-- 录屏创作面板与「录制中·点此返回」浮标已提到 App 顶层的 GlobalStudioLayer（路由树之外），代登重挂首页时录制不断。 -->

    <ConfirmCard
      v-if="pendingConfirm"
      :title="pendingConfirm?.confirm?.title || '确认操作？'"
      :detail="pendingConfirm?.confirm?.detail || ''"
      :ok-text="pendingConfirm?.confirm?.okText"
      @confirm="confirmPending"
      @cancel="pendingConfirm = null"
    />

    <MessageMenu v-if="msgMenu" prefix="msg" :point="msgMenu" @close="closeMsgMenu" :items="[
      { label: '编辑并重新发送', icon: 'edit', run: startEditMsg, visible: canEditMenuMsg },
      { label: '复制', icon: 'copy', run: copyMenuMsg },
      { label: '从这里分叉新对话', icon: 'chat', run: forkFromMsg },
      { label: '删除这条', icon: 'trash', run: delChatMsg },
    ]" />

    <!-- 隐藏的文件选择（点附件按钮触发；也支持拖拽/粘贴） -->
    <input :key="currentId" ref="fileInput" type="file" multiple style="display: none" @change="onFilePicked" />

    <!-- 工具气泡的悬浮说明浮层：自定义、整段显示、永不截断（贴到 body 上，免被聊天容器的滤镜/裁剪框住） -->
    <!-- 工具气泡悬浮浮层（tool-tip-pop）已随消息流迁至 ChatThread.vue（T52） -->
    <!-- 图片右键小菜单（用户 2026-08-02「✂️ 抠图」入口） -->
    <!-- ★ 文件改动 diff 视图（用户 2026-07-30 优化点②）：弹 modal 按红/绿/灰显示这次改动的前后对比——
         用户一眼看清 AI 到底改了哪几行、才敢放心。连续未改动区（same 块 >6 行）自动折叠显示「…N 行未改动…」防刷屏。
         2026-07-30 优化④：统一/并排两模式切换 + 行内轻语法高亮（关键字/字符串/注释/数字），大改动审起来更顺。 -->
    <!-- ★ 改动总览（用户 2026-07-30 优化①）：本次对话改过的全部文件一览——勾选后批量还原（走单文件还原同一安全闸） -->
    <!-- 预览浮层（lightbox/画廊/图右键/文件diff/改动总览）已拆至 components/chat/ChatPreviewLayer.vue（T52） -->
    <ChatPreviewLayer />
  </div>
</template>

<style scoped>
/* 录屏创作的「录制中·点此返回」浮标样式已随组件迁至 GlobalStudioLayer。 */
/* 右侧「能力坞」样式已随组件迁至 components/chat/SideDock.vue（T52 拆分）。 */
/* 消息流/预览浮层的状态修饰规则（tool-tip-pop / plan-step.* / plans-item.* / wizfade-* / diff-* / hl-* / ov-row.disabled /
   shell-card.failed / tool-line.running / doc-card-hint.saved）已迁至 components/chat/ChatThread.vue 与 ChatPreviewLayer.vue
   （T171 补 T52 漏迁——它们的元素早已不在本 SFC，留在这儿带的是 ChatHome 的 data-v，谁也选不中）。 */
.home{
  --thread-width: min(752px, 100vw - 12px);
  position: relative;
  /* 固定一屏高（用户 2026-06-30）：顶栏（LOGO／切换角色／设置）必须常驻最上方，绝不能因为往下滚动就被带走看不到。
     做法＝.home 永远等于一屏高且 overflow:hidden 自身绝不纵向滚动；正文（首屏 .stage／对话 .thread）在顶栏下方各自内部滚动，
     于是整屏只剩「正文」这一条滚动条，顶栏永远钉在顶部。
     ⚠️ 原先只写 overflow-x:hidden，按 CSS 规范会把 overflow-y 算成 auto → .home 变成可滚容器，内容超高时顶栏随之滚走（正是此 bug 根因）。 */
  height: 100vh;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--page-bg);
  transition: background 0.4s ease;
}
.reply-notice { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* 顶部提示居中靠上，逐条往下排。空白处不挡点击。 */
.notices {
  position: fixed;
  top: max(12px, env(safe-area-inset-top));
  left: 50%;
  transform: translateX(-50%);
  z-index: 90;
  width: max-content;
  max-width: min(680px, 94vw);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.notices > * { pointer-events: auto; }
.save-error{
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px 9px 14px;
  border-radius: var(--menu-radius);
  background: color-mix(in srgb, var(--danger) 12%, var(--dialog-surface));
  color: var(--fg);
  font-size: 13px;
  line-height: 1.5;
  box-shadow: var(--menu-shadow);
}
.save-error-ic{
  color: var(--danger);
}
.system-alert .save-error-ic{
  color: var(--warn);
}
.save-error-txt{
  flex: 1;
  min-width: 0;
}
.save-error-x{
  flex: 0 0 auto;
  min-width: 28px;
  min-height: 28px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  padding: 2px 9px;
}
.save-error-x :deep(svg){ display: block; width: 14px; height: 14px; margin: auto; }
.save-error-x:hover{
  background: var(--chip-hover);
}
/* T143 系统健康告警：与失联横幅同族，改暖橙（提醒而非断连），多条竖着叠不互相压 */
/* （原 .sys-alerts：系统提醒横幅的容器——2026-09-20 提醒改收进「运行日志」后没人用了，删掉免得留孤儿样式；
   .system-alert 留着：磁盘空间不足那条横幅还在用同一套外观） */
.system-alert{
  background: color-mix(in srgb, var(--warn) 12%, var(--dialog-surface));
  /* 这条会一直停在页面顶上，正好压着面板右上角的按钮。文字不接收点击，下面的按钮照样点得到 */
  pointer-events: none;
}
.system-alert .save-error-x{ pointer-events: auto; }
/* 轻提示可点按关闭。 */
.toast{
  max-width: min(560px, 92vw);
  padding: 10px 18px;
  border-radius: var(--menu-radius);
  width: max-content;
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  color: var(--fg);
  font-size: 13px;
  line-height: 1.55;
  text-align: center;
  cursor: pointer;
  box-shadow: var(--menu-shadow);
}
.topbar{
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: max(11px, env(safe-area-inset-top)) clamp(18px, 2vw, 36px);
  flex-shrink: 0;
}
.welcome-language { margin-inline: auto 4px; }
.brand {
  display: flex;
  align-items: center;
  flex: none;
  gap: 9px;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -.01em;
}
/* —— 空态首屏 —— */
.stage{
  position: relative;
  z-index: 1;
  flex: 1;
  min-height: 0; /* 在固定高的 .home 内允许收缩，正文超高时由本区滚动而非顶栏被带走 */
  overflow-y: auto; /* 首屏内容放不下时本区内部滚动；顶栏始终在上方不动 */
  display: flex;
  flex-direction: column;
  align-items: center;
  /* safe center：内容放得下就垂直居中；放不下时回退到顶部对齐再滚动，绝不把顶部裁掉够不着 */
  justify-content: safe center;
  padding: 18px 24px clamp(32px, 11dvh, 112px);
  text-align: center;
}
/* 对话态底部输入坞 */
.composer-dock{
  /* 消息列包含两侧各 16px 内边距。 */
  --composer-width: calc(var(--thread-width) - 32px);
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 12px 16px calc(16px + env(safe-area-inset-bottom));
  flex-shrink: 0;
}

.home.chatting {
  --rail: 0px;
  --inspector: 0px;
  --sidebar-w: clamp(228px, 16.2vw, 288px);
  --details-w: clamp(306px, 21vw, 360px);
  --thread-width: min(860px, calc(100vw - var(--rail) - var(--inspector) - 16px));
}
.home.chatting { color: var(--fg); transition: none; }
.home.chatting:has(:deep(.cs-panel:not(.drawer))) { --rail: var(--sidebar-w); }
@media (min-width: 1280px) {
  .home.chatting.inspecting { --inspector: var(--details-w); }
}
.chatting .topbar {
  margin-left: var(--rail);
  min-height: var(--titlebar, 54px); /* Mac 窗口里和左上角三个圆按钮同高 */
  padding: 4px 18px 4px 24px;
  border-bottom: 1px solid var(--line-soft);
  gap: 10px;
}
.chatting:has(:deep(.cs-handle)) .topbar { padding-left: 56px; }
.show-workbench {
  --size: 32px;
  /* 标题换成几行时，这颗按钮和左边的历史按钮都停在第一行的高度，不跟着往下掉。 */
  align-self: flex-start; margin-top: calc((var(--titlebar, 54px) - 9px - var(--size)) / 2);
  flex: none; display: inline-flex; align-items: center; gap: 6px; min-height: var(--size);
  padding: 0 13px 0 11px; border: 0; border-radius: var(--button-radius);
  font-size: 13px; font-weight: 500; white-space: nowrap;
  color: var(--fg); background: var(--chip-bg); cursor: pointer;
}
.show-workbench:hover { background: var(--chip-hover); }
.chat-title { min-width: 0; font-size: 15px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere;
  padding-block: 3px; max-height: max(calc(3lh + 6px), 24dvh); overflow-y: auto;
}
.composer-dock { margin-inline: var(--rail) var(--inspector); padding-top: 6px; }
.device-notice {
  width: min(100%,var(--composer-width));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 4px 3px 14px;
  background: color-mix(in srgb, var(--primary-fill) 10%, var(--page-bg));
  color: var(--action-ink);
  font-size: 13px;
  border-radius: var(--ui-radius);
  margin-bottom: 6px;
}
.device-notice button {
  color: inherit;
  background: transparent;
  font-size: inherit;
  font-weight: 600;
  border: 0;
  border-radius: var(--button-radius);
  padding-inline: 14px;
  min-height: 30px;
  cursor: pointer;
}
.device-notice button:hover { color: var(--fg); background: var(--chip-bg); }
/* 与正文、输入框共用列宽。两侧栏伸缩时，按钮随列右边缘一起移动。 */
.scroll-nav {
  display: flex;
  gap: 6px;
}
@media (min-width: 720px) {
  .home.chatting:has(.scroll-nav) {
    --thread-width: min(860px, calc(100vw - var(--rail) - var(--inspector) - 96px));
  }
  .scroll-nav {
    position: absolute;
    bottom: calc(100% + 4px);
    left: calc(50% + var(--composer-width) / 2 + 12px); /* 生成中的蓝环往外伸 8.5px，按钮不压着它 */
    flex-direction: column;
  }
}
@media (max-width: 719px) {
  /* 窄屏不缩短每行文字。给按钮单独留一行，贴齐输入框右边。 */
  .scroll-nav {
    width: var(--composer-width);
    justify-content: flex-end;
    margin-bottom: 5px;
  }
}
.scroll-nav button {
  display: grid;
  place-items: center;
  padding: 0;
  width: 34px;
  height: 34px;
  border: 0;
  border-radius: 50%;
  box-shadow: var(--segment-shadow);
  background: var(--tile-bg);
  color: var(--fg-dim);
  cursor: pointer;
}
.scroll-nav .ic, .scroll-nav :deep(svg) {
  display: block;
  width: 18px;
  height: 18px;
}
.scroll-nav button:enabled:hover { color: var(--fg); background: color-mix(in srgb, var(--fg) 8%, var(--tile-bg)); }
.scroll-nav button:disabled { opacity: .4; cursor: default; }

@media (hover: none) {
  .scroll-nav button { width: 40px; height: 40px; }
  .show-workbench { --size: 40px; }
  .save-error-x { min-height: 40px; min-width: 40px; }
  .device-notice button { min-height: 42px; }
}
@media (max-height: 450px) {
  .chatting .topbar { min-height: 46px; padding-block: 3px; }
  .show-workbench { margin-top: 0; }
  .device-notice { padding-block: 0; margin-bottom: 4px; }
  .device-notice button { min-height: 36px; }
  .composer-dock { padding-block: 3px max(4px,env(safe-area-inset-bottom)); }
}
@media (max-width: 640px) {
.topbar{
    padding: max(5px, env(safe-area-inset-top)) 14px;
    gap: 6px;
  }
  .brand { gap: 6px; }
  .stage { padding: 16px 14px max(28px, 8dvh, env(safe-area-inset-bottom)); }
}
/* —— 面板遮罩：本 scope 命中「注册表面板子组件的根元素」（面板根节点即 class="overlay"），非孤儿，勿删 —— */
.overlay:not(.nav-dialog) {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: clamp(8px, 2vw, 22px);
  background: var(--overlay-bg);
}
</style>
