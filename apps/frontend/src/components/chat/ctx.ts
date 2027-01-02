// T52 对话界面拆分（2026-09-03）·子组件上下文钥匙集。
// 拆法与 ChatThread/ChatComposer 等一致：模板与样式从 ChatHome.vue 逐字节照搬，
// 子组件通过 inject 拿到父级同名响应式状态/函数——模板绑定一个字都不用改（行为零变化的根基）。
// 父级（ChatHome）在 setup 顶部 provide；钥匙集中一处，防各写一份漂移。
import type { InjectionKey, Ref } from 'vue';
import type { ViewMessage, GenDoc, PlanStep } from '../../utils/conversation';
import type { DockHtmlPage } from '../../utils/dockServers';

/** 右侧能力坞：操作电脑开关 + 内置浏览器入口（SideDock.vue）。showBrowser/operateOn 都是父级共享态（层栈/发送管线也在读写）。 */
export interface SideDockCtx {
  showBrowser: Ref<boolean>;
  operateOn: Ref<boolean>;
}
export const SIDE_DOCK_CTX: InjectionKey<SideDockCtx> = Symbol('side-dock-ctx');

/** 右栏共用对话、权限、服务状态和任务计时，避免各区块独立轮询。 */
export interface WorkbenchDockCtx {
  roleName: Ref<string>;
  availablePanels: Ref<readonly { key: string }[]>;
  onMenuSelect: (key: string) => void;
  backendDown: Ref<boolean>;
  supervisorMissing: Ref<boolean>;
  mediaUnavailable: Ref<boolean>;
  dockPages: Ref<readonly DockHtmlPage[]>;
  previewDockPage: (page: DockHtmlPage) => Promise<void>;
  activeJobs: ReadonlyMap<string, string>;
  nowTs: Ref<number>;
  messages: Ref<import('../../utils/conversation').ViewMessage[]>;
  sending: Ref<boolean>;
  entered: Ref<boolean>;
  workbenchOpen: Ref<boolean>;
  currentId: Ref<string>;
  openFileDiff: (target: string, backup: string, message: ViewMessage) => Promise<void>;
  revertFile: (target: string, backup: string, message: ViewMessage) => Promise<void>;
  fileReadOnlyReason: (message: ViewMessage, target: string, backup: string) => string;
  revertedFiles: Ref<Set<string>>;
  revertingFiles: Ref<Set<string>>;
}
export const WORKBENCH_DOCK_CTX: InjectionKey<WorkbenchDockCtx> = Symbol('workbench-dock-ctx');

/** 输入区（ChatComposer.vue）：三条状态条（附件/已选技能/排队）+ 输入框本体 + `/` 与 `@` 快捷补全。 */
export interface ChatComposerCtx {
  attachments: Ref<import('../../utils/attachments').Attachment[]>;
  removeAttachment: (i: number) => void;
  retryAttachment: (att: import('../../utils/attachments').Attachment) => void;
  activeSkills: Ref<Array<{ id?: string; name: string; prompt: string }>>;
  removeSkillAt: (i: number) => void;
  queuedTasks: Ref<import('../../utils/chatSend').QueuedTask[]>;
  cancelQueued: (i: number) => void;
  dragOver: Ref<boolean>;
  onComposerDragOver: (e: DragEvent) => void;
  onComposerDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
  input: Ref<string>;
  sending: Ref<boolean>;
  isCodingRun: Ref<boolean>;
  onKeydown: (e: KeyboardEvent) => void;
  onPaste: (e: ClipboardEvent) => void;
  pickFiles: () => void;
  micState: Ref<string>;
  onMicClick: () => void;
  onStopClick: (event: MouseEvent) => void;
  currentId: Ref<string>;
  onSendClick: (event: MouseEvent) => void;
  messages: Ref<ViewMessage[]>;
  allChangedFiles: Ref<Array<{ path: string; op: string; backup?: string; backup2?: string; at?: number }>>;
  selectSkill: (skill: { id?: string; name: string; prompt: string }) => void;
  runSlashCommand: (cmdKey: string) => void;
}
export const CHAT_COMPOSER_CTX: InjectionKey<ChatComposerCtx> = Symbol('chat-composer-ctx');

/** 定时任务「到点替你干活」旁观预览（原 ChatHome 内局部 interface·T52 上收一处真源）。 */
export interface SchedPreview {
  jobId: string;
  text: string;
  status: string;
  tools: Array<{ name: string; done: boolean; summary?: string }>;
  startedAt: number;
}

/** 消息流（ChatThread.vue）：模板从 ChatHome 逐字节迁入，脚本留父级、绑定经此注入。
 *  threadEl 为注入的模板 ref——子组件 ref="threadEl" 直接挂回父级同名 ref，父级滚动逻辑零改动。 */
export interface ThreadCtx {
  FOLD_STEP: number;
  acceptanceShot: (path: string) => Promise<void>;
  answeredChips: (m: ViewMessage) => Array<{ idx: number; answer: string }>;
  assetThumb: (path: string) => string;
  cancelConfirm: (m: ViewMessage) => void;
  cancelEditMsg: () => void;
  closeFeedbackReason: () => void;
  closeWizard: (m: ViewMessage) => void;
  confirmRun: (m: ViewMessage) => void;
  continueProject: (message: ViewMessage) => void;
  copiedIdx: Ref<number>;
  copyDeliveryNote: (m: ViewMessage) => Promise<void>;
  copyMsg: (m: ViewMessage, idx: number) => void;
  curStep: (m: ViewMessage) => PlanStep;
  currentScheduledPreview: Ref<SchedPreview | null>;
  editingIdx: Ref<number | null>;
  editingText: Ref<string>;
  elapsedLabel: (m: ViewMessage) => string;
  entered: Ref<boolean>;
  /** T55 懒加载：该会话消息体正在按需加载（thread 顶部安静亮一行「正在打开」）。 */
  loadingConv: Ref<boolean>;
  exportExcel: (m: ViewMessage, idx: number) => void;
  exportWord: (m: ViewMessage, idx: number) => void;
  exportingIdx: Ref<number>;
  feedbackReasonIdx: Ref<number>;
  feedbackReasonText: Ref<string>;
  foldFrom: Ref<number>;
  goRelogin: () => void;
  goStep: (m: ViewMessage, d: number) => void;
  goStepTo: (m: ViewMessage, idx: number) => void;
  imgFailed: Record<string, boolean>;
  /** 两把自动重试都失败后探到的原因（文件已不在 N / 暂时取不到 N / 网络未答复）——给人能分辨的一句话。 */
  imgFailReason: Record<string, string>;
  /** 这条回复从发出到现在等了多少秒（只在「思考中…」时显示·2026-10-21 云端首响 33~100 秒，得让人看得见）。 */
  waitedSeconds: (m: ViewMessage) => number;
  imgDisplaySrc: (src: string) => string;
  lightbox: Ref<string | null>;
  onImgError: (src: string) => void;
  onImgLoad: (src: string) => void;
  retryImg: (src: string) => void;
  hasMarkdownTable: (m: ViewMessage) => boolean;
  hasModel: Ref<boolean>;
  canRestartFor: (message: ViewMessage) => boolean;
  hiddenCount: Ref<number>;
  imgCutout: (src: string) => void;
  isGenerating: (i: number) => boolean;
  isImageFile: (path: string) => boolean;
  isTouchDevice: boolean;
  loadEarlier: () => void;
  messages: Ref<ViewMessage[]>;
  msgKey: (m: ViewMessage) => string;
  onDocContext: (e: MouseEvent, doc: GenDoc) => void;
  onThreadScroll: () => void;
  pauseAutoScroll: () => void;
  openCanvas: (src: string) => void;
  openChangesOverview: (message?: ViewMessage) => void;
  openFileDiff: (target: string, backup: string, message: ViewMessage) => Promise<void>;
  openImgMenu: (ev: MouseEvent, src: string) => void;
  openMsgMenu: (e: MouseEvent, i: number) => void;
  openPptEdit: (doc: GenDoc) => void;
  pickOption: (m: ViewMessage, pi: number) => Promise<void>;
  plansAuto: (m: ViewMessage) => boolean;
  plansCur: (m: ViewMessage) => number;
  plansDone: (m: ViewMessage) => string;
  plansLeftPct: (m: ViewMessage) => number;
  plansLeftText: (m: ViewMessage) => string;
  plansStepsCount: (m: ViewMessage) => number;
  previewHtml: (filePath: string) => Promise<void>;
  reduceMotionActive: Ref<boolean>;
  rememberFromFeedback: (m: ViewMessage) => void;
  restartBackend: () => Promise<void>;
  retryTurn: (failed: ViewMessage) => void;
  retryVerifyFix: (m: ViewMessage) => void;
  revertFile: (target: string, backup: string, message: ViewMessage) => Promise<void>;
  fileReadOnlyReason: (message: ViewMessage, target: string, backup: string) => string;
  revertedFiles: Ref<Set<string>>;
  revertingFiles: Ref<Set<string>>;
  savingPref: Ref<boolean>;
  schedElapsedLabel: Ref<string>;
  sending: Ref<boolean>;
  setFeedback: (m: ViewMessage, idx: number, rating: 'up' | 'down') => void;
  setWizDraft: (m: ViewMessage, v: string) => void;
  showModels: Ref<boolean>;
  showSettings: Ref<boolean>;
  skipStep: (m: ViewMessage) => void;
  speakMsg: (m: ViewMessage, idx: number) => void;
  speakingIdx: Ref<number>;
  submitCustomStep: (m: ViewMessage) => Promise<void>;
  submitEditMsg: () => void;
  submitFeedbackReason: (m: ViewMessage) => void;
  threadEl: Ref<HTMLElement | null>;
  ttsSupported: boolean;
  useExample: (text: string) => void;
  verifyFailed: (m: ViewMessage) => boolean;
  wizDraft: (m: ViewMessage) => string;
}
export const CHAT_THREAD_CTX: InjectionKey<ThreadCtx> = Symbol('chat-thread-ctx');

/** 预览浮层（ChatPreviewLayer.vue）：lightbox/画廊/图右键菜单/文件 diff/改动总览五个浮层，模板从 ChatHome 逐字节迁入。
 *  imageview 族字段类型直接取自控制器返回面（ImageViewerApi），零手写。 */
type ImageViewerApi = ReturnType<typeof import('../../utils/imageview').useImageViewer>;
export interface PreviewCtx {
  downloadImage: ImageViewerApi["downloadImage"];
  downloadSelectedImages: ImageViewerApi["downloadSelectedImages"];
  gallery: ImageViewerApi["gallery"];
  galleryBusy: ImageViewerApi["galleryBusy"];
  galleryDone: ImageViewerApi["galleryDone"];
  galleryInvert: ImageViewerApi["galleryInvert"];
  galleryList: ImageViewerApi["galleryList"];
  galleryLoaded: ImageViewerApi["galleryLoaded"];
  gallerySel: ImageViewerApi["gallerySel"];
  gallerySelectAll: ImageViewerApi["gallerySelectAll"];
  galleryTotal: ImageViewerApi["galleryTotal"];
  lightbox: ImageViewerApi["lightbox"];
  lightboxDim: ImageViewerApi["lightboxDim"];
  lightboxNav: ImageViewerApi["lightboxNav"];
  onGalleryCellClick: ImageViewerApi["onGalleryCellClick"];
  onLightboxLoad: ImageViewerApi["onLightboxLoad"];
  openGallery: ImageViewerApi["openGallery"];
  zipBusy: ImageViewerApi["zipBusy"];
  zipSelectedImages: ImageViewerApi["zipSelectedImages"];
  overviewFiles: Ref<Array<{ path: string; op: string; backup?: string; backup2?: string; at?: number }>>;
  changesOverview: Ref<{ open: boolean; scoped: boolean; sel: Set<string>; busy: boolean }>;
  canRestoreOverview: (target: string, backup?: string, earlier?: boolean) => boolean;
  overviewReadOnlyReason: (target: string, backup?: string, earlier?: boolean) => string;
  canRestoreSelection: Ref<boolean>;
  closeFileDiff: () => void;
  convImages: Ref<string[]>;
  copyImage: (src: string | null) => Promise<void>;
  copyDiffPath: (path: string) => void;
  diffExpanded: Ref<Set<number>>;
  diffReadOnlyReason: Ref<string>;
  revertDiffFile: () => Promise<void>;
  diffModal: Ref<{ open: boolean; target: string; backup: string; hunks: Array<{ type: 'del' | 'add' | 'same'; lines: string[] }>; loading: boolean; error: string }>;
  diffMode: Ref<'unified' | 'side'>;
  diffNavCount: Ref<number>;
  diffSideRows: Ref<import('../../utils/diffhl').SideRow[]>;
  diffUnifiedRows: Ref<import('../../utils/diffhl').UnifiedRow[]>;
  hlSegs: (line: string) => import('../../utils/diffhl').HlToken[];
  imgMenu: Ref<{ x: number; y: number; src: string } | null>;
  imgMenuCanvas: () => void;
  imgMenuCutout: () => void;
  openFileDiff: (target: string, backup: string) => Promise<void>;
  previewHtml: (filePath: string) => Promise<void>;
  revertFile: (target: string, backup: string, earlier?: boolean) => Promise<void>;
  revertSelectedFiles: () => Promise<void>;
  revertedFiles: Ref<Set<string>>;
  revertingFiles: Ref<Set<string>>;
  stepDiffFile: (delta: number) => void;
  timeText: (at: number) => string;
  toggleDiffHunk: (hunkIdx: number) => void;
  toggleOverviewSel: (path: string) => void;
}
export const CHAT_PREVIEW_CTX: InjectionKey<PreviewCtx> = Symbol('chat-preview-ctx');
