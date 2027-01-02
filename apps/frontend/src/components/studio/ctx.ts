// T53 StudioEditor 拆分（2026-09-03）·子组件上下文钥匙集。章法与 SkillsPanel 拆分一致：
// 模板与样式从 StudioEditor.vue 逐字节搬进子组件，脚本逻辑留父级、经 inject 拿同名响应式状态/函数——模板绑定零改动。
import type { InjectionKey, Ref, ComputedRef, CSSProperties, ComponentPublicInstance } from 'vue';
import type { SubDragKind } from '../../utils/dragmath';
import type { clipBorder, clipSubtitleStyle } from '../../utils/timeline';
import type {
  Clip, ClipEffect, ClipEffectType, ClipShape, CanvasKind, CanvasResTier, CanvasFit,
  OverlayBox, TrackKind, Project, SubtitleColor, SubtitlePos, SubtitleSize, OutputEffectType, Material, MaterialKind,
} from '../../utils/timeline';

export type GenAspectSel = 'auto' | '16:9' | '9:16' | '1:1' | 'custom';
import type { StudioProjectSummary, StudioCapabilities, StudioOneclickStep, StudioRoleCap } from '../../api/studio';
import type { StudioEdlSegment, EdlSummary } from '../../utils/studio-edl';

export type QuickOpKind = 'video' | 'image' | 'audio';
/** 快捷处理产物（父级 opResults 的元素类型·2026-09-03 随属性面板拆分上收）。 */
export interface QuickOpResult {
  key: string;
  label: string;
  kind: QuickOpKind;
  url: string;
  dlName: string;
  sizeMB: number;
  note: string;
}

/** 属性面板（StudioPropsPanel.vue）：多选批量 / 整段草稿参数 / 单选片段属性（字幕样式·TTS·裁剪·变速·自动剪停顿·画中画框·效果链·智能封面/海报）。状态全在父级。 */
export interface StudioPropsPanelCtx {
  multiCount: ComputedRef<number>;
  selectedClipId: ComputedRef<string | null>;
  selectedClip: ComputedRef<Clip | null>;
  selectedExisting: ComputedRef<string[]>;
  selectedIsImage: ComputedRef<boolean>;
  selectedTrackKind: ComputedRef<TrackKind | null>;
  selVideoClip: ComputedRef<Clip | null>;
  selEffects: ComputedRef<ClipEffect[]>;
  selHasCrop: ComputedRef<boolean>;
  selIsFullCanvasClip: ComputedRef<boolean>;
  selSubIsFree: ComputedRef<boolean>;
  selSubStyle: ComputedRef<ReturnType<typeof clipSubtitleStyle> | null>;
  selTrackSiblingCount: ComputedRef<number>;
  selSpeedRate: ComputedRef<number>;
  selOpacity: ComputedRef<number | null>;
  selRotate: ComputedRef<number | null>;
  selShape: ComputedRef<ClipShape | undefined>;
  selBorder: ComputedRef<ReturnType<typeof clipBorder>>;
  selBox: ComputedRef<OverlayBox | null>;
  selBoxLabel: ComputedRef<string>;
  selCanRestoreAspect: ComputedRef<boolean>;
  canVisualFx: ComputedRef<boolean>;
  canvasFit: ComputedRef<CanvasFit>;
  canvasPoster: ComputedRef<string>;
  activeCanvasKind: ComputedRef<CanvasKind>;
  activeCanvasRes: ComputedRef<CanvasResTier>;
  project: Ref<Project>;
  batchAudioCount: ComputedRef<number>;
  batchAllHaveEffect: (type: ClipEffectType) => boolean;
  batchToggleEffect: (type: ClipEffectType) => void;
  removeSelEffect: (type: ClipEffectType) => void;
  removeSelected: () => void;
  rippleDeleteSelected: () => void;
  cropMode: Ref<string>;
  toggleCropMode: () => void;
  resetSelCrop: () => void;
  resetSubTransform: () => void;
  restoreSelAspect: () => void;
  applyLookToAllTrackClips: () => void;
  applySubStyleAll: () => void;
  setSubStyle: (patch: Partial<{ color: SubtitleColor; pos: SubtitlePos; size: SubtitleSize }>) => void;
  applyAllNote: Ref<string>;
  applyText: (raw: string) => void;
  applyStart: (raw: string) => void;
  applyInPoint: (raw: string) => void;
  applyDuration: (raw: string) => void;
  subtitleTextEl: Ref<HTMLTextAreaElement | null>;
  ASPECT_PRESETS: Array<{ v: GenAspectSel; label: string; title: string }>;
  genAspectSel: Ref<GenAspectSel>;
  genAspectW: Ref<number>;
  genAspectH: Ref<number>;
  pickGenAspect: (v: GenAspectSel) => void;
  pickSpeed: (rate: number) => void;
  SPEED_PRESETS: { f: number; label: string }[];
  liveRotate: (raw: string | number) => void;
  liveOpacityPct: (raw: string | number) => void;
  applyRotate: (raw: string | number) => void;
  applyOpacityPct: (raw: string | number) => void;
  applyBoxPct: (axis: 'x' | 'y' | 'w' | 'h', raw: string) => void;
  pickShape: (shape: ClipShape | undefined) => void;
  pickBorder: (border: 'glass' | undefined) => void;
  CANVAS_KINDS: { key: CanvasKind; label: string }[];
  CANVAS_RES: { key: CanvasResTier; label: string; title: string }[];
  pickCanvasKind: (kind: CanvasKind) => void;
  pickCanvasRes: (tier: CanvasResTier) => void;
  pickCanvasFit: (fit: CanvasFit) => void;
  applyAspectToSelBox: () => void;
  visualFxTitle: (desc: string) => string;
  opBusy: Ref<string>;
  opStage: Ref<string>;
  autocutErr: Ref<string>;
  autocutNote: Ref<string>;
  autocutResults: ComputedRef<QuickOpResult[]>;
  doAutocut: () => Promise<void>;
  ttsBusy: Ref<string>;
  ttsNote: Ref<string>;
  generateSubtitleForClip: () => Promise<void>;
  clipSubBusy: Ref<boolean>;
  clipSubNote: Ref<string>;
  i2vBusy: Ref<string>;
  i2vNote: Ref<string>;
  imageToVideoSelected: () => Promise<void>;
  illustrateBusy: Ref<string>;
  illustrateNote: Ref<string>;
  illustrateSelected: () => Promise<void>;
  voiceoverSelected: () => Promise<void>;
  coverBusy: Ref<boolean>;
  coverDl: Ref<{ url: string; name: string } | null>;
  coverNote: Ref<string>;
  makeSmartCover: () => Promise<void>;
  posterBusy: Ref<boolean>;
  posterDlUrl: ComputedRef<{ url: string; name: string } | null>;
  posterNote: Ref<string>;
  posterPrompt: Ref<string>;
  posterReady: ComputedRef<boolean>;
  makeSmartPoster: () => Promise<void>;
  removeSmartPoster: () => void;
}
export const STUDIO_PROPS_PANEL_CTX: InjectionKey<StudioPropsPanelCtx> = Symbol('studio-props-panel-ctx');

/** AI 剪辑清单复核结果（父级 aiCutReview 的元素类型·随智能剪辑抽屉拆分上收）。 */
export interface AiCutReview {
  source: 'ai' | 'idle-fallback' | 'silence-fallback';
  segments: StudioEdlSegment[];
  summary: EdlSummary;
  beforeSec: number;
  afterSec: number;
  validation: { ok: boolean; errors: string[]; cut_ratio: number };
  note: string;
}
/** 高消耗预确认：先免费取好抽帧计划，把「这一趟大概花多少」摆给用户看；点「开始」才真抽帧识图。 */
export interface AiCutPreflight {
  frameCount: number;
  framePlan: number[];
  srcUrl: string;
  durSec: number;
  totalMs: number;
}

/** 「我的工程」面板（StudioOpenPanel.vue）：列出已存工程、打开、两步确认删除。状态全在父级。 */
export interface StudioOpenPanelCtx {
  openPanelShown: Ref<boolean>;
  openLoading: Ref<boolean>;
  openErr: Ref<string>;
  projectsList: Ref<StudioProjectSummary[]>;
  projectId: Ref<string | null>;
  pendingDeleteId: Ref<string | null>;
  openProject: (id: string) => Promise<void>;
  confirmDeleteProject: (id: string) => Promise<void>;
}
export const STUDIO_OPEN_PANEL_CTX: InjectionKey<StudioOpenPanelCtx> = Symbol('studio-open-panel-ctx');

/** 智能剪辑抽屉（StudioAicutDrawer.vue）：能力探测 + 一键智能剪辑（预确认/复核/应用）+ 一键成片。状态机在父级 aiCut、one、caps 三族。 */
export interface StudioAicutDrawerCtx {
  aiCutBusy: Ref<boolean>;
  aiCutStage: Ref<string>;
  aiCutErr: Ref<string>;
  aiCutReview: Ref<AiCutReview | null>;
  aiCutPreflight: Ref<AiCutPreflight | null>;
  aiCutEmptyLead: ComputedRef<string>;
  aiCutMarkNote: ComputedRef<string>;
  aiCutSrcLabel: ComputedRef<string>;
  applyAiCut: () => void;
  cancelAiCut: () => void;
  cancelAiCutPreflight: () => void;
  discardAiCut: () => void;
  confirmAiCut: () => Promise<void>;
  doAiSmartCut: () => Promise<void>;
  aiAutoBusy: Ref<boolean>;
  aiAutoNote: Ref<string>;
  aiAutoStage: Ref<string>;
  caps: Ref<StudioCapabilities | null>;
  capsErr: Ref<string>;
  capsLoading: Ref<boolean>;
  capDialogue: ComputedRef<StudioRoleCap | null>;
  capsSecondaryOff: ComputedRef<StudioRoleCap[]>;
  loadCaps: () => Promise<void>;
  doOneclick: () => Promise<void>;
  oneBusy: Ref<boolean>;
  oneRestoring: Ref<boolean>;
  oneTracker: import('../../utils/studioTracker').StudioTracker;
  oneNote: Ref<string>;
  oneReport: Ref<StudioOneclickStep[]>;
  oneStage: Ref<string>;
  exporting: Ref<boolean>;
  opBusy: Ref<string>;
}
export const STUDIO_AICUT_DRAWER_CTX: InjectionKey<StudioAicutDrawerCtx> = Symbol('studio-aicut-drawer-ctx');

/** 快捷处理抽屉（StudioOpsDrawer.vue）：转换取图/增强美化/画面变换/声音处理 + 产物结果卡。状态机在父级 op* 族。 */
export interface StudioOpsDrawerCtx {
  activeTool: Ref<string>;
  SPEED_PRESETS: { f: number; label: string }[];
  opBusy: Ref<string>;
  opErr: Ref<string>;
  opResults: Ref<QuickOpResult[]>;
  opStage: Ref<string>;
  canGif: ComputedRef<boolean>;
  canVisualFx: ComputedRef<boolean>;
  canSoundFx: ComputedRef<boolean>;
  canTimeFx: ComputedRef<boolean>;
  canBoomerangFx: ComputedRef<boolean>;
  canDetachAudio: ComputedRef<boolean>;
  autoDeblack: ComputedRef<boolean>;
  beautifyNote: Ref<string>;
  selVideoClip: ComputedRef<Clip | null>;
  selSpeedRate: ComputedRef<number>;
  selHasEffect: (type: ClipEffectType) => boolean;
  hasOutEffect: (type: OutputEffectType) => boolean;
  toggleSelEffect: (type: ClipEffectType) => void;
  toggleOutEffect: (type: OutputEffectType) => void;
  toggleDeblack: () => void;
  toggleBeautifySmart: () => void;
  detachSelectedAudio: () => void;
  doTranscode: () => void;
  doGif: () => void;
  doCompress: () => void;
  doStoryboard: () => void;
  doCoverFrame: () => void;
  pickSpeed: (rate: number) => void;
  beautifyTitle: () => string;
  boomerangFxTitle: () => string;
  detachAudioTitle: () => string;
  soundFxTitle: (desc: string) => string;
  visualFxTitle: (desc: string) => string;
}
export const STUDIO_OPS_DRAWER_CTX: InjectionKey<StudioOpsDrawerCtx> = Symbol('studio-ops-drawer-ctx');

/** 素材/字幕抽屉（StudioMaterialsDrawer.vue）：素材导入/拖上轨 + 字幕四件套（加一段/批量/自动字幕/一键配音）。状态机在父级。 */
export interface StudioMaterialsDrawerCtx {
  activeTool: Ref<string>;
  materials: ComputedRef<Material[]>;
  selectedMaterialId: ComputedRef<string | null>;
  materialFileInput: Ref<HTMLInputElement | null>;
  materialNote: Ref<string>;
  autosubNote: Ref<string>;
  autosubTranscript: Ref<string>;
  batchSubText: Ref<string>;
  batchSubNote: Ref<string>;
  ttsBatchBusy: Ref<boolean>;
  ttsBatchProgress: Ref<string>;
  ttsBusy: Ref<string>;
  ttsNote: Ref<string>;
  noAudioHintTail: ComputedRef<string>;
  showNoAudioWarning: ComputedRef<boolean>;
  thumbUndrawable: (id: string) => boolean;
  markThumbUndrawable: (id: string) => void;
  materialDeletable: (id: string) => boolean;
  materialRes: (mm: Material) => string;
  pickMaterialFile: () => void;
  selectMaterial: (id: string) => void;
  addTextAtPlayhead: () => void;
  addAllSubtitles: () => void;
  onMaterialDragEnd: () => void;
  onMaterialDragStart: (e: DragEvent, id: string) => void;
  onMaterialFilePicked: (e: Event) => Promise<void>;
  openMaterialMenu: (e: MouseEvent, materialId: string) => void;
  appendMaterialToTimeline: (materialId: string, targetTrackId?: string) => void;
  appendMaterialAsOverlay: (materialId: string, targetTrackId?: string) => void;
  doAutoSubtitle: () => Promise<void>;
  voiceoverAllCues: () => Promise<void>;
  opBusy: Ref<string>;
  opErr: Ref<string>;
  opStage: Ref<string>;
}
export const STUDIO_MATERIALS_DRAWER_CTX: InjectionKey<StudioMaterialsDrawerCtx> = Symbol('studio-materials-drawer-ctx');

/** 时间线拖拽意图（父级拖拽族用·随时间线拆分上收）。 */
export type DragKind = 'move' | 'trim-l' | 'trim-r';

/** 底部多轨时间线（StudioTimeline.vue）：工具条/标尺/轨道/片段/画中画落区/播放头/框选。状态与拖拽族在父级。 */
export interface StudioTimelineCtx {
  project: Ref<Project>;
  playhead: Ref<number>;
  pxPerSec: Ref<number>;
  snapEnabled: Ref<boolean>;
  contentWidthPx: ComputedRef<number>;
  ruler: ComputedRef<number[]>;
  marquee: Ref<{ x: number; y: number; w: number; h: number } | null>;
  dragMaterialId: Ref<string | null>;
  dragOverTrackId: Ref<string | null>;
  dragToNewTrack: Ref<boolean>;
  noVideoOnTimeline: ComputedRef<boolean>;
  canUndo: ComputedRef<boolean>;
  canRedo: ComputedRef<boolean>;
  canSplit: ComputedRef<boolean>;
  canDelete: ComputedRef<boolean>;
  scrollEl: Ref<HTMLElement | null>;
  seTracksEl: Ref<HTMLElement | null>;
  px: (t: number) => number;
  isSelected: (id: string) => boolean;
  clipMaterialKind: (clip: Clip) => MaterialKind | undefined;
  beginDrag: (e: PointerEvent, clipId: string, kind: DragKind) => void;
  editClip: (clipId: string, kind: TrackKind) => void;
  openClipMenu: (e: MouseEvent, clipId: string, kind: TrackKind) => void;
  onTracksPointerDown: (e: PointerEvent) => void;
  seekFromEvent: (e: PointerEvent) => void;
  onTimelineWheel: (e: WheelEvent) => void;
  onTrackDragOver: (e: DragEvent) => void;
  onTrackDrop: (e: DragEvent) => void;
  onOverlayLaneDrop: (e: DragEvent) => void;
  undo: () => void;
  redo: () => void;
  splitAtPlayhead: () => void;
  removeSelected: () => void;
  rippleDeleteSelected: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomFit: () => void;
}
export const STUDIO_TIMELINE_CTX: InjectionKey<StudioTimelineCtx> = Symbol('studio-timeline-ctx');

/** 双右键菜单（StudioClipMenus.vue·Teleport body）：片段菜单（编辑/拆分/静音/拆音轨/删/波纹删/配音/配图/图生视频/自动剪停顿）+ 素材菜单。 */
export interface StudioClipMenusCtx {
  clipMenu: Ref<{ x: number; y: number; clipId: string; kind: TrackKind } | null>;
  materialMenu: Ref<{ x: number; y: number; materialId: string; name: string } | null>;
  clipMenuIsText: ComputedRef<boolean>;
  clipMenuIsImage: ComputedRef<boolean>;
  clipMenuMuted: ComputedRef<boolean>;
  clipMenuCanSplit: ComputedRef<boolean>;
  canDetachAudio: ComputedRef<boolean>;
  clipMenuAct: (action: 'editText' | 'split' | 'duplicate' | 'toggleMute' | 'detachAudio' | 'delete' | 'rippleDelete' | 'voiceover' | 'illustrate' | 'imageToVideo' | 'autocut') => void;
  closeClipMenu: () => void;
  closeMaterialMenu: () => void;
  deleteMaterialFromMenu: () => void;
  downloadMaterialFromMenu: () => void;
  detachAudioTitle: () => string;
  ttsBusy: Ref<string>;
  i2vBusy: Ref<string>;
  illustrateBusy: Ref<string>;
  opBusy: Ref<string>;
}
export const STUDIO_CLIP_MENUS_CTX: InjectionKey<StudioClipMenusCtx> = Symbol('studio-clip-menus-ctx');

/** 预览画中画拖拽角（父级画中画框拖拽族用·随预览区拆分上收）。 */
export type BoxDragKind = 'move' | 'nw' | 'ne' | 'sw' | 'se';

/** 预览叠加层的模板使用面（父级 activeOverlays 的完整富类型经只读协变可赋入·这里只声明模板用到的字段）。 */
export interface StudioPreviewOverlayItem {
  id: string;
  key: string;
  url: string;
  purl: string;
  kind: 'image' | 'video';
  muted: boolean;
  glass: boolean;
  shape?: ClipShape | undefined;
  boxStyle: CSSProperties;
  style: CSSProperties;
  cropWrap: CSSProperties | null;
  cropImg: CSSProperties | null;
}
export interface StudioPreviewAudioItem {
  key: string;
  url: string;
  muted: boolean;
}

/** 预览区（StudioPreview.vue）：画布舞台（双播放器/画中画/字幕叠层/裁剪层/把手/模糊衬底）+ 传输条（播放/倍速/循环/全屏）。播放引擎在父级。 */
export interface StudioPreviewCtx {
  project: Ref<Project>;
  playhead: Ref<number>;
  playing: Ref<boolean>;
  previewMuted: Ref<boolean>;
  previewRate: Ref<number>;
  loopPlay: Ref<boolean>;
  isFullscreen: Ref<boolean>;
  activeVideoIdx: Ref<number>;
  activeSrcUrl: Ref<string>;
  activeHasAudio: Ref<boolean | undefined>;
  cropMode: Ref<string>;
  selectedClipId: ComputedRef<string | null>;
  canvasFit: ComputedRef<CanvasFit>;
  canvasPoster: ComputedRef<string>;
  sourceMissing: ComputedRef<boolean>;
  verticalOn: ComputedRef<boolean>;
  showBlurBg: ComputedRef<boolean>;
  previewBeautify: ComputedRef<boolean>;
  previewBoomerang: ComputedRef<boolean>;
  previewContentTransform: ComputedRef<string>;
  previewFadeOpacity: ComputedRef<number>;
  previewFreezeHold: ComputedRef<number>;
  previewProgress: ComputedRef<number>;
  timelineTotal: ComputedRef<number>;
  activeOverlays: ComputedRef<StudioPreviewOverlayItem[]>;
  activeAudios: ComputedRef<StudioPreviewAudioItem[]>;
  activeSubCues: ComputedRef<Array<{ clipId: string; text: string; color: SubtitleColor; pos: SubtitlePos; free: boolean; cssStyle: CSSProperties }>>;
  activeBaseHandle: ComputedRef<{ id: string; boxStyle: CSSProperties; selected: boolean } | null>;
  activeClipMuted: ComputedRef<boolean>;
  baseImageFrame: ComputedRef<{ clip: Clip; url: string } | null>;
  cropOverlay: ComputedRef<{ id: string; url: string; boxStyle: CSSProperties; areaStyle: CSSProperties; rectStyle: CSSProperties } | null>;
  stageStyle: ComputedRef<CSSProperties>;
  previewVideoStyle: ComputedRef<CSSProperties>;
  STANDBY_HIDE: CSSProperties;
  previewSectionEl: Ref<HTMLElement | null>;
  stageEl: Ref<HTMLElement | null>;
  previewEl: Ref<HTMLVideoElement | null>;
  previewBgEl: Ref<HTMLVideoElement | null>;
  cropAreaEl: Ref<HTMLElement | null>;
  registerAudioEl: (id: string, el: Element | ComponentPublicInstance | null) => void;
  registerOverlayEl: (id: string, el: Element | ComponentPublicInstance | null) => void;
  syncPreviewMedia: () => void;
  togglePlay: () => void;
  toggleMute: () => void;
  toggleFullscreen: () => void;
  toggleVertical: () => void;
  mirrorPreviewBg: () => void;
  cycleRate: () => void;
  seekTo: (t: number) => void;
  applySeek: (raw: string) => void;
  onTimeUpdate: (e: Event) => void;
  onPreviewPause: (e: Event) => void;
  onPreviewEnded: (e: Event) => void;
  onPreviewMediaError: (originalUrl: string, e: Event) => void;
  onPreviewMeta: () => Promise<void>;
  beginBoxDrag: (e: PointerEvent, clipId: string, kind: BoxDragKind) => void;
  beginCropDrag: (e: PointerEvent, kind: BoxDragKind) => void;
  beginSubDrag: (e: PointerEvent, clipId: string, kind: SubDragKind) => void;
}
export const STUDIO_PREVIEW_CTX: InjectionKey<StudioPreviewCtx> = Symbol('studio-preview-ctx');
