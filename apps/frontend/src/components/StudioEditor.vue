<!--
  录屏创作·专业时间线剪辑器（净室重做·参考桌面两份《视频剪辑功能集成》需求/开发文档，只据可观察行为独立设计）。
  版式对齐第一张参考图（主流剪辑式）：顶部工具栏（素材/音频/文本/贴纸/特效/转场/字幕/调节…）＋左侧素材库
  ＋中央预览播放器＋右侧属性面板＋底部多轨时间线（标尺/轨道/片段块/播放头）。替掉旧的竖排一键按钮列表。

  地基＝ ../utils/timeline 领域模型纯核（单一可信来源）：所有片段的建/切/移都走那套纯函数，
  这里只负责「把模型画出来 + 把交互翻译成对模型的纯操作」。开发文档§5.1「按时间点求值＋分层合成」——
  Loop 2 先把外壳、真预览、真渲染、播放头同步、播放头处分割做扎实（单段录像＝整条时间线，直接播原片即忠实）；
  多段合成的画布 compositor（clipsActiveAt 逐帧取样叠加）随「移动/裁剪/多轨」在后续 loop 接上，接上前绝不假装。
-->
<template>
  <div class="studio-editor" v-focus-layer role="dialog" aria-modal="true" aria-label="剪辑器" :data-pane="compactPane">
    <!-- 顶部工具栏。在 Mac 窗口里它盖住了原来的标题栏，空白处要能拖动窗口。 -->
    <div class="se-toolbar" data-drag>
      <div class="se-brand">
        <LineIcon class="se-logo" name="clapper" />
        <span class="se-title">剪辑器</span>
      </div>
      <!-- 智能剪辑、快捷处理（自动剪掉停顿 / 转换取图 / 增强美化 / 画面变换 / 声音处理）已并入左侧图标栏（素材·字幕下面），顶栏不再摆入口按钮 -->
      <div class="se-tools-spacer"></div>
      <div class="se-top-right">
        <div class="se-proj">
          <input
            class="se-proj-name" aria-label="工程名"
            v-model="projectName"
            @change="onProjectRenamed"
            @keydown.enter="onEnter($event, () => ($event.target as HTMLInputElement).blur())"
            maxlength="80"
            title="工程名——改完回车即用于保存"
          />
          <button
            class="se-proj-btn"
            @click="saveProject"
            :disabled="saveState === 'saving'"
            :title="canPersistSource ? '首次保存后，工程会自动保存。' : saveHint"
          >{{ saveState === 'saving' ? '保存中…' : '保存工程' }}</button>
          <button class="se-proj-btn" :class="{ on: openPanelShown }" @click="toggleOpenPanel" title="打开一份已保存的工程">打开工程</button>
          <span class="se-save-chip" :class="saveChip.cls" :title="saveErr || saveChip.text">{{ saveChip.text }}</span>
        </div>
        <button class="se-export" :class="{ busy: exporting }" @click="runExport" :disabled="exporting || !canExport" :title="exporting ? '正在导出成片…' : (canExport ? '按当前时间线导出成片' : '时间线上还没有可导出的视频片段——先保留至少一段再导出')">{{ exporting ? '导出中…' : '导出' }}</button>
        <button class="se-close" aria-label="退出剪辑器" @click="requestClose" title="退出剪辑器" v-html="ICONS.close"></button>
      </div>
    </div>

    <!-- T172 关闭守卫：还有没落盘的改动时先问一句，绝不一枚 ✕ / 一枚 Esc 把这一版吞掉。
         正在冲刷时「直接关闭」照样可点——想走随时能走，一点没比原来难走。 -->
    <CloseGuardBar
      v-if="closeAsk"
      class="se-closeask"
      :text="closeBusyAsk ? '任务还在处理。现在关闭，后端也会把它跑完，但结果不再回这个窗口。' : (closeFlushing ? '正在保存…' : (canPersistSource ? '关闭会丢失未保存的改动。' : '工程尚未保存，关闭会丢失剪辑。'))"
      :primary="closeBusyAsk ? '' : (canPersistSource ? '保存并关闭' : '')"
      :busy="closeFlushing || saveState === 'saving'"
      discard="直接关闭"
      cancel="取消"
      @primary="saveAndClose"
      @discard="closeAnyway"
      @cancel="closeAsk = false; closeBusyAsk = false"
    >
      <span v-if="!canPersistSource && !closeBusyAsk" class="se-closeask-tip">{{ saveHint }}</span>
    </CloseGuardBar>

    <!-- 保存出错时的诚实提示条（含本机文件不可存工程的指路）——正常保存/自动保存只在顶栏徽标静默反馈，不打扰 -->
    <div v-if="saveErr && !(closeAsk && saveErr === saveHint)" class="se-save-bar err">
      <span class="se-save-badge">✕ {{ saveState === 'saving' ? '保存中' : '未保存' }}</span>
      <span class="se-save-note">{{ saveErr }}</span>
    </div>

    <!-- 「我的工程」面板：列出已存工程（更新时间倒序），点开、删；空态如实说「还没存过」 -->
    <StudioOpenPanel />

    <!-- 导出进度/结果条：点「导出」后在这里边导边报，成片给同源下载链接 + 诚实边界注（v1 单轨顺拼·不夸大） -->
    <div v-if="exporting || exportUrl || exportErr" class="se-export-bar" :class="{ ok: !!exportUrl, err: !!exportErr }">
      <template v-if="exporting">
        <LineIcon name="busy" />
        <span class="se-export-stage">{{ exportStage || '按时间线导出中…' }}</span>
      </template>
      <template v-else-if="exportUrl">
        <span class="se-export-badge">✓ 成片已导出</span>
        <span v-if="exportBytes > 0" class="se-export-size" title="导出成片的文件大小">{{ fmtBytes(exportBytes) }}</span>
        <!-- ★S-04：导出按「点导出那一刻」的快照跑——导出中改过时间线就如实说一句，别让人以为成片里带上了新改动 -->
        <span v-if="exportSnapshotNote" class="se-export-note" style="color: var(--warn)">{{ exportSnapshotNote }}</span>
        <span class="se-export-note">按当前时间线导出：主视频轨顺拼、叠加轨叠成画中画（小窗叠在主画面上、各带原声一起混音）；空档不产黑场。画中画小窗可在预览里直接拖动改位、拖四角缩放，还能在属性栏调整旋转角度与不透明度，改完即所见即所得、导出一模一样。</span>
        <!-- 「下载 / 查看」靠右、落在顶栏「导出」按钮正下方（用户 2026-07-18）：说明文字占满中段把它挤到最右，右缘对齐「导出」右缘。 -->
        <a :href="exportUrl" :download="exportName" class="se-export-dl">下载 / 查看</a>
      </template>
      <template v-else-if="exportErr">
        <span class="se-export-badge is-err">✕ 导出未成功</span>
        <span class="se-export-note">{{ exportErr }}</span>
      </template>
    </div>

    <!-- 中部：图标栏 / 左侧工作区（素材·或抽屉） / 预览 / 属性面板 -->
    <nav class="se-panes" aria-label="剪辑视图">
      <button v-for="label in compactPanes" :key="label" type="button"
        :aria-pressed="compactPane === label" @click="compactPane = label">{{ $ui(label) }}</button>
    </nav>
    <div class="se-body">
      <!-- 左侧图标栏（主流剪辑式竖排）：素材 / 字幕 / 智能剪辑 / 自动剪掉停顿 / 转换取图 / 增强美化 / 画面变换 / 声音处理，点哪个左侧工作区就显示哪个 -->
      <nav class="se-rail" role="tablist" aria-label="素材类目">
        <button
          v-for="r in RAIL"
          :key="r.key"
          class="se-rail-btn"
          :class="{ on: activeTool === r.key }"
          role="tab"
          :aria-selected="activeTool === r.key"
          :title="$ui(r.hint)"
          @click="pickRail(r.key)"
        ><LineIcon class="se-rail-ico" :name="r.icon" /><span class="se-rail-label">{{ $ui(r.key) }}</span></button>
      </nav>

      <!-- 左侧工作区：图标栏点哪个类目就显示哪个（素材 / 字幕 / 智能剪辑 / 自动剪掉停顿 / 转换取图 / 增强美化 / 画面变换 / 声音处理）。右侧属性面板始终纯净、只显示选中片段属性 -->
      <aside class="se-left" :class="{ 'is-drawer': isToolPanel }">
        <!-- 智能剪辑：一键智能剪辑（落到时间线，用 aiCut* 自有状态） -->
        <template v-if="activeTool === '智能剪辑'">
        <StudioAicutDrawer />
        </template>

        <!-- 快捷处理族（自动剪掉停顿 / 转换取图 / 增强美化 / 画面变换 / 声音处理）：各自成一个左侧类目，对整段原录像另存新成片、或给时间线上选中片段挂实时效果，共用 op* 自有状态 -->
        <template v-else-if="isOpTool">
        <StudioOpsDrawer />
        </template>

        <!-- 素材区（默认）：这次录像 + 文本工具（图标栏切类目） -->
        <template v-else>
        <StudioMaterialsDrawer />
        </template>
      </aside>

      <!-- 中：预览播放器 -->
      <!-- 中部预览区：T53 已拆出 StudioPreview.vue（模板/样式逐字节·播放引擎留父级状态注入） -->
      <StudioPreview />

      <!-- 右：属性面板（开发文档 §4.2：只显示所选片段的属性；未选中片段时显示整段草稿参数） -->
      <StudioPropsPanel />
    </div>

    <!-- 底部：多轨时间线（T53 已拆出 StudioTimeline.vue·状态注入） -->
    <StudioTimeline />

    <StudioClipMenus />
  </div>
</template>

<script setup lang="ts">
import { createStudioTracker } from '../utils/studioTracker';
import { ui } from '../i18n/ui';
import { systemAudioNote } from '../utils/deviceAccess';
import { clientOs, macWindow } from '../utils/platform';
import { pinchSteps, timelineWheel } from '../utils/timelineWheel';
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick, provide, type CSSProperties, type ComponentPublicInstance } from 'vue';
import { onEnter, isImeEvent } from '../utils/panelStack'; // 回车提交守卫（输入法上屏的回车不提交·与主输入框同一份）
import {
  createStudioProject,
  defaultVideoClipEffects,
  addTrack,
  addClip,
  splitClipAt,
  moveClip,
  prependCoverOnLogoTrack,
  moveClipToTrack,
  moveClipToNewTrack,
  duplicateClip,
  trimClipStart,
  trimClipEnd,
  setClipInPoint,
  removeClip,
  removeMaterialClips,
  materialMustOverlay,
  rippleDelete,
  findClip,
  resolveMaterialUrl,
  resolveSubtitleAudioSources,
  buildAutoSubMixSpec,
  appendSubtitleCues,
  hasSubtitleCuesInRange,
  normalizeClipOverlaps,
  findMaterialById,
  addMaterialToList,
  sourceTimeAt,
  baseVideoFrameAt,
  nextBaseVideoStartAfter,
  tailClockStep,
  timeToPx,
  pxToTime,
  snapTime,
  totalDuration,
  trackEndTime,
  timelineExportSegments,
  timelineExportPlanMulti,
  timelineExportPlanComposite,
  imageSourcesOf,
  overlayFramesAt,
  audioFramesAt,
  placeClipOnFreeTrack,
  detachClipAudio,
  pipDefaultBox,
  pipTopCenterBox,
  baseFitBox,
  restoreBoxAspect,
  resolveOverlayBox,
  resolveClipBox,
  resolveClipRotate,
  clipShape,
  setClipShape,
  clipBorder,
  setClipBorder,
  type ClipShape,
  resolveClipOpacity,
  hasExplicitClipBox,
  logoPipBox,
  setClipBox,
  applyLookToTrackClips,
  resolveCrop,
  setClipCrop,
  hasExplicitCrop,
  cropPreviewStyle,
  FULL_FRAME_CROP,
  sameCropBox,
  circleAutoCrop,
  MIN_PX_PER_SEC,
  MAX_PX_PER_SEC,
  fitPxPerSec,
  rulerStepSec,
  setClipRotate,
  setClipOpacity,
  isOverlayClip,
  isBaseVideoClip,
  prevEdge,
  nextEdge,
  resolveClipDuration,
  needDurationPriming,
  canvasPresetSize,
  canvasTierForKindSwitch,
  setCanvas,
  setCanvasPoster,
  clearCanvasPoster,
  posterCoverZonesHint,
  addTextClip,
  addSubtitleTrack,
  splitScriptIntoCues,
  subtitleBaseFontPx,
  subtitleVMarginPct,
  activeSubtitleCuesAt,
  clipSubtitleStyle,
  setClipSubtitleStyle,
  resetClipSubtitleTransform,
  subtitleEffectivePct,
  applySubtitleStyleToAll,
  setClipText,
  exportSubtitleCues,
  clipEffects,
  hasClipEffect,
  toggleClipEffect,
  setClipEffect,
  removeClipEffect,
  clipSpeedRate,
  clipFreezeHold,
  clipHasBoomerang,
  hasOutputEffect,
  toggleOutputEffect,
  outputEffectList,
  hasAutoDeblack,
  toggleAutoDeblack,
  type Project,
  type Clip,
  type Track,
  type Material,
  type MaterialKind,
  type OverlayBox,
  type TrackKind,
  type CanvasKind,
  type CanvasResTier,
  type CanvasFit,
  type ClipEffect,
  type ClipEffectType,
  type OutputEffectType,
  type SubtitleCue,
  type SubtitleColor,
  type SubtitlePos,
  type SubtitleSize,
} from '../utils/timeline';
import StudioPreview from './studio/StudioPreview.vue'; // T53：预览区拆出（模板/样式逐字节·状态注入）
import StudioTimeline from './studio/StudioTimeline.vue'; // T53：多轨时间线拆出（模板/样式逐字节·状态注入）
import StudioClipMenus from './studio/StudioClipMenus.vue'; // T53：双右键菜单拆出（同上·Teleport 碎片根）
import StudioOpsDrawer from './studio/StudioOpsDrawer.vue'; // T53：快捷处理抽屉拆出（模板/样式逐字节·状态注入）
import StudioMaterialsDrawer from './studio/StudioMaterialsDrawer.vue'; // T53：素材/字幕抽屉拆出（同上）
import StudioOpenPanel from './studio/StudioOpenPanel.vue'; // T53：我的工程面板拆出（模板/样式逐字节·状态注入）
import StudioAicutDrawer from './studio/StudioAicutDrawer.vue'; // T53：智能剪辑抽屉拆出（同上）
import StudioPropsPanel from './studio/StudioPropsPanel.vue'; // T53：属性面板拆出（模板/样式逐字节·状态注入）
import LineIcon, { type LineIconName } from './studio/LineIcon.vue';
import CloseGuardBar from './CloseGuardBar.vue'; // T172：关闭前的行内两步确认条（与演示文稿精修共用一处）
import { acquireUnloadGuard, releaseUnloadGuard } from '../utils/unloadGuard'; // T172：浏览器级关闭守卫的唯一登记处
import { STUDIO_PROPS_PANEL_CTX, STUDIO_OPEN_PANEL_CTX, STUDIO_AICUT_DRAWER_CTX, type GenAspectSel, type QuickOpResult, type QuickOpKind, STUDIO_OPS_DRAWER_CTX, STUDIO_MATERIALS_DRAWER_CTX, STUDIO_TIMELINE_CTX, STUDIO_CLIP_MENUS_CTX, STUDIO_PREVIEW_CTX, type AiCutReview, type AiCutPreflight, type DragKind, type BoxDragKind } from './studio/ctx';
import { fmtBytes, clampAspectPart, extFromBlob, opDlName, autocutReportNote } from '../utils/studioformat';
import { pushCommit, popUndo, popRedo } from '../utils/pptUndoRedo';
import {
  studioTimelineExport,
  studioTimelineExportMulti,
  studioTimelineExportComposite,
  studioTts,
  studioIllustrate,
  studioCover,
  studioPoster,
  studioImageToVideo,
  studioImageUrl,
  studioAutocut,
  studioTranscode,
  studioGif,
  studioCompress,
  studioStoryboard,
  studioGrabFrame,
  studioAutoSubtitle,
  studioPickHighlights,
  studioStartOneclickJob, UnconfirmedStudioJob,
  studioGetJob,
  studioCancelJob,
  type StudioJob,
  studioListJobs,
  type StudioOneclickStep,
  studioCreateProject,
  studioListProjects,
  studioGetProject,
  studioSaveProject,
  studioAutosaveProject,
  studioUploadMaterial,
  studioDeleteProject,
  studioCapabilities,
  studioAnalyze,
  studioEdit,
  type StudioProjectSummary,
  type StudioCapabilities,
  type StudioRoleKey,
  type StudioAlignRow,
  type StudioExportSeg,
  type StudioExportSegMulti,
  type StudioTimelineExportResult,
  type StudioAspect,
  studioPreviewSrc,
  warmStudioPreview,
} from '../api/studio';
import { getVideoFormat, type VideoFormat } from '../api/memory';
import {
  toProjectContent,
  fromProjectContent,
  persistableSourceUrl,
  type StudioProjectContent,
  type StudioEditorState,
} from '../utils/studio-project-doc';
import { applyEdlToTimeline, summarizeEdl, type StudioEdlSegment } from '../utils/studio-edl';
import { extractFramesFromVideoUrl } from '../utils/studio-frames';
import { previewPointer } from '../utils/previewPointer';
import { dragBoxResult, subDragResult, type SubDragKind, type SubDragState } from '../utils/dragmath'; // 拖拽归一换算（画中画/裁剪/字幕共用·2026-08-24 拆出）
import { probeVideoMeta, probeImageDims, detectMediaKindAndMeta, primeVideoDuration, fetchAudioBlobs, urlToBase64, detectBlackBars, keyOutLogoBlackBackground } from '../utils/studiometa'; // 素材探测与媒体原语（真实分辨率/时长/类型/催时长/取字节·2026-08-24 拆出）
import { ICONS } from '../utils/icons';

const props = defineProps<{
  videoUrl: string;
  videoWidth: number;
  videoHeight: number;
  videoDuration: number; // 秒
  hasAudio?: boolean; // 这段素材有没有声音：true 有声 / false 确定没声（录制流一条音频轨都没有）/ undefined 未知（打开的本机文件没探过音轨）——未知时绝不瞎报「无声」
  // —— 同时录了摄像头时（REQ 4f）：把摄像头作为**独立的第二条视频轨**（叠加层）一并带进来，桌面铺满底轨、摄像头缩成小窗叠上去——
  //   不是烧死在一路画面里，而是两条真正独立的轨：进来即可在预览里拖动改位/拖四角缩放（REQ 4e）、各带原声导出时混音（REQ 4d）。没录摄像头就都不传＝单轨零回归。
  cameraUrl?: string;
  cameraWidth?: number;
  cameraHeight?: number;
  cameraDuration?: number; // 秒（摄像头与桌面同起同停·时长约等·作叠加片段长度）
  cameraHasAudio?: boolean; // 摄像头这路有没有录到声音（麦克风）——同 hasAudio 口径，未知绝不瞎报
  // —— 源的「可长期保存」同源地址 + 保存进度（修「刚录完误报本机文件·未保存」）——
  //   刚录完先进剪辑器的是一次性 blob: 地址（存不回工程），但这段其实正在后台自动存进「我的录像」；存好后拿到一条同源地址由此传进来，
  //   剪辑器据它把「本机文件·未保存」的拦截解除、正常保存工程。空＝还没拿到可持久地址（打开的本机文件本就存不回·如实拦）。
  persistUrl?: string;
  persisting?: boolean; // 这段是刚录完、正在后台存进「我的录像」（true＝显示「正在存进我的录像…」而非误报「本机文件·请先手动存」）
  audioMissReason?: string; // 没录到声音的具体原因（none-requested / window-share / not-captured）·据它给出对症的提示、绝不冤枉「你没开声音」
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

// 左侧竖排图标栏（主流剪辑式）：素材·字幕在上，其下并入智能剪辑与快捷处理各类目（用户 2026-07-16：把智能剪辑与快捷处理下的
// 转换取图 / 增强美化 / 画面变换 / 声音处理移到左侧素材·字幕下面、删掉原顶栏「快捷处理」入口）。自动剪掉停顿后于 2026-07-17
// 从图标栏挪进「视频片段属性 / 右键菜单」（见 se-props 视频分支与 se-clipmenu），故不在此列。只列点了确有内容的真类目、不摆空页签。
const RAIL: { key: string; icon: LineIconName; hint: string }[] = [
  { key: '素材', icon: 'film', hint: '这次录像与素材' },
  { key: '字幕', icon: 'caption', hint: '加字幕 / 自动字幕 / 由字幕生图·生视频·配音' },
  { key: '智能剪辑', icon: 'sparkle', hint: '让 AI 看懂整段画面、自动挑废段，顺带自动加字幕、剪口头禅，并为重点句自动配图/配视频（生成视频自动去声）' },
  { key: '转换取图', icon: 'convert', hint: '整段原录像转 MP4 / GIF、压缩变小、概览图、封面图' },
  { key: '增强美化', icon: 'palette', hint: '给选中片段挂淡入淡出 / 锐化 / 定格 / 来回循环，或给整片加进度条 / 美化衬底' },
  { key: '画面变换', icon: 'crop', hint: '给选中片段变速，或给整片去黑边（切竖屏用预览右下角的「竖屏」）' },
  { key: '声音处理', icon: 'sound', hint: '提取音频，或给选中片段去声 / 清理杂音 / 统一音量' },
];
// 当前选中的左侧类目。快捷处理族（这四个类目）共用一套 op* 状态与「整段原录像」跑法、结果卡；
// isToolPanel＝需要更宽版面的类目（智能剪辑与快捷处理族），素材 / 字幕则用窄栏。
const OP_TOOLS = ['转换取图', '增强美化', '画面变换', '声音处理'];
const compactPanes = ['预览', '工具', '属性'] as const;
const compactPane = ref<typeof compactPanes[number]>('预览');
const activeTool = ref('素材');
function pickRail(key: string) { activeTool.value = key; }
const isOpTool = computed(() => OP_TOOLS.includes(activeTool.value));
const isToolPanel = computed(() => activeTool.value === '智能剪辑' || isOpTool.value);

// 领域模型：单一可信来源。画布尺寸＝录像真实分辨率（读不到就退 1280×720）。
// 新工程走 createStudioProject＝出厂默认勾上「加进度条」（用户 2026-07-19·可在「增强美化」里点掉；打开的旧工程按存档原样、不走这条）。
const project = ref<Project>(createStudioProject(props.videoWidth || 1280, props.videoHeight || 720));
const videoDefaults = ref<VideoFormat | null>(null);
function applyVideoDefaults(p: Project): Project {
  const f = videoDefaults.value;
  return f?.enabled ? setCanvas(p, f.width, f.height, p.canvas.fit || 'contain') : p;
}
// 选中集合＝单一可信来源（主流剪辑式多选·用户 2026-07-17）：Ctrl/⌘ 点选逐个加减、在轨道空白处按住左键拖出一个框＝框选一批；单击某片段＝只选它。
//   selectedClipId＝集合里「最后选中的那一个」——右侧单条属性/操作面板仍针对它；选了两段及以上（multiCount≥2）时右侧改显「批量操作」条。
const selectedIds = ref<string[]>([]);
const selectedClipId = computed<string | null>(() => (selectedIds.value.length ? selectedIds.value[selectedIds.value.length - 1] : null));
const multiCount = computed<number>(() => selectedIds.value.length);
/** 某片段是否在选中集合里（时间线块据它加高亮描边）。 */
function isSelected(id: string): boolean { return selectedIds.value.includes(id); }
/** 只选中这一个片段（清掉其余多选）——单击片段、追加素材、复制副本、双击进编辑等「就选它」的场景统一走这一处。 */
function selectOnly(id: string) { selectedIds.value = [id]; }
/** 清空选中（回到草稿参数态）。 */
function clearSelection() { selectedIds.value = []; }
/** Ctrl/⌘ 点选：把某片段加进 / 移出选中集合（已选＝取消选它，未选＝把它也选上）——多选的唯一增删口。 */
function toggleInSelection(id: string) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((x) => x !== id)
    : [...selectedIds.value, id];
}
const playhead = ref(0); // 秒
const playing = ref(false);
// 尾段时钟：底轨（主视频）播完后，若配乐/画中画还没完（最典型＝背景音乐比视频长），底轨 <video> 就没时钟了——
//   改由这个自走定时时钟接着推播放头，让配乐/画中画继续放到整条真正的末尾（预览像导出成片一样完整，不再卡在主视频结尾早停）。
//   tailActive 一旦为真：底轨 <video> 的 @pause/@ended/timeupdate 都主动让位、不再把 playing 置否（否则配乐会跟着停）。
const tailActive = ref(false);
let tailRaf = 0; // 尾段时钟的 requestAnimationFrame 句柄（0＝没在跑）
let tailLastTs = 0; // 上一帧时间戳（算两帧间隔 dt 用；0＝本段刚起、下一帧才开始计时）
const previewMuted = ref(false); // 预览是否静音：只影响这里试听，绝不改导出成片里的声音
const loopPlay = ref(false); // 循环播放：放到片尾自动跳回整条开头继续放（反复看边改边看用）
const previewRate = ref(1); // 预览倍速：只加快/放慢这里的试听，绝不改导出成片的时长与节奏
const snapEnabled = ref(true); // 拖拽吸附：默认开（拖到边缘/播放头会「咬」上去对齐）；关掉可自由微调不被咬走
const pxPerSec = ref(80); // 时间线缩放
const previewEl = ref<HTMLVideoElement | null>(null);
const previewNextEl = ref<HTMLVideoElement | null>(null); // A/B 双播放器的备机（后台预 seek 下一段·段尾无缝换班）
const activeVideoIdx = ref(0); // 当前正班：0＝previewEl 播、1＝previewNextEl 播
const STANDBY_HIDE: CSSProperties = { visibility: 'hidden' }; // 备机藏而不卸（display:none 会停解码，visibility 照缓冲）
/** 当前正班的底轨 <video>（A/B 轮换：所有读写画面/时钟的操作都打它）。 */
function curVideo(): HTMLVideoElement | null { return activeVideoIdx.value === 0 ? previewEl.value : previewNextEl.value; }
/** 备机（另一台）：预 seek 下一段入点用。 */
function standbyVideo(): HTMLVideoElement | null { return activeVideoIdx.value === 0 ? previewNextEl.value : previewEl.value; }
const previewBgEl = ref<HTMLVideoElement | null>(null); // 「模糊铺满」预览的模糊背景层（仅该档存在·跟随前景时钟）
const stageEl = ref<HTMLElement | null>(null); // 预览画布容器（画中画拖拽改位/缩放时按它的像素尺寸把位移换算成归一框·REQ 4e）
const scrollEl = ref<HTMLElement | null>(null);
const seTracksEl = ref<HTMLElement | null>(null); // 时间线轨道容器（上下拖片段换轨时按各轨 DOM 的纵向范围命中目标轨·REQ D）
const dragOverTrackId = ref<string | null>(null); // 正把片段往它上头拖的那条目标轨 id（高亮落区用）；没在换轨＝null
const dragToNewTrack = ref(false); // 正把片段拖到「所有轨之下的空白处」＝松手要新建一条同类轨（高亮那条落区提示用）；否则 false
let built = false;
// 素材真实分辨率——竖/横/方预设都从它推（切了竖版后 project.canvas 变小，源尺寸不能丢，否则再切别的方向就算歪了）。
//   素材面板显示的「宽×高」走 materialRes(m)（读某条素材自己的尺寸），不再单列 srcResText——同一逻辑只留一处。
const srcDims = ref<{ w: number; h: number }>({ w: props.videoWidth || 1280, h: props.videoHeight || 720 });

// 撤销/重做：复用库内纯栈（不透明字符串快照＝JSON.stringify(project)）。改动前把当前项目压进 past、清空 future（另走一路重做链就作废）。
const HISTORY_CAP = 100;
const SNAP_PX = 8; // 拖拽吸附阈值（像素）：拖到播放头/相邻片段边缘/0 点 8px 内就「咬」上去
const past = ref<string[]>([]);
const future = ref<string[]>([]);
const canUndo = computed(() => past.value.length > 0);
const canRedo = computed(() => future.value.length > 0);

// 「按时间线导出成片」：算出首条视频轨各片段的素材区间→顺拼作底轨；其余视频轨作画中画叠加层→取各素材字节→打后端 ffmpeg 切+拼(+叠)→拿回同源 URL 可下载。
//   分层：无叠加层（只有底轨/单素材）走既有多素材/单素材路，逐字节零回归；有叠加层才走画中画合成路（timelineExportPlanComposite→studioTimelineExportComposite）。
//   叠加轨界面入口已就位：素材面板每条素材的「画中画」按钮 / 时间线下方的画中画落区（onOverlayLaneDrop→appendMaterialAsOverlay）都会新建一条叠加视频轨、
//     以按素材原始比例定形的小窗（pipDefaultBox·绝不压扁）把该素材叠在主画面上；分层预览（activeOverlays）实时所见即所得；导出走合成路把各叠加层叠进成片并各带原声混音。真能画中画、端到端可达。
//   预览里「拖拽改位/缩放」也已接通（画中画交互层→beginBoxDrag→setClipBox 写回 clip.box·松手 commitFrom 可撤销）：拖窗体移动、拖四角缩放、所见即所得。
//   画中画整体「旋转/不透明度」也已接通（属性栏滑块/数值→setClipRotate/setClipOpacity 写回·预览 CSS transform:rotate + opacity、导出引擎逐层套 rotate/colorchannelmixer·同口径所见即所得）：旋转/透明度只作用于画中画，底轨主视频不转不淡（与引擎一致）。
const exporting = ref(false);
const exportStage = ref('');
const exportUrl = ref('');
const exportName = ref('时间线成片.mp4'); // 每次导出带上时刻戳，反复出片不互相覆盖（也不出现「成片 (1)(2)」）
const exportBytes = ref(0);
const exportSnapshotNote = ref(''); // ★S-04：导出按「点导出那一刻」的快照跑——导出中时间线被改动就把快照口径说破（诚实红线）
const exportErr = ref('');
// 字幕**整片默认外观**（颜色/位置·base 底色）：作为没带逐句 style 的那些句的 force_style 基底；默认白字底部＝零回归（不碰＝导出与历史逐帧一致）。
//   逐句外观（颜色/位置/字号）走每个字幕段自己的 style（见 clipSubtitleStyle/setClipSubtitleStyle），预览与导出都逐句叠加在这层默认之上；此两 ref 随工程存下、重开还原。
const subColor = ref<'white' | 'yellow' | 'black'>('white');
const subPos = ref<'bottom' | 'top'>('bottom');
const subtitleTextEl = ref<HTMLTextAreaElement | null>(null); // 「字幕文字」输入框：新建字幕后自动聚焦，直接开打

// —— 素材来源（内部可改·区别于 props 只是「初次进来喂的那段」）——
//   打开一份存档工程时，源视频要换成存档里记下的那段（同源 URL），故预览/素材库/快捷处理都读这三个内部 ref、而非直接读 props。
//   初值＝父组件传进来的当前素材；打开工程后由 applyOpenedState 改指到存档里的源。
const activeSrcUrl = ref(props.videoUrl);
const activeSrcDur = ref(props.videoDuration);
const activeHasAudio = ref<boolean | undefined>(props.hasAudio);
// 源的可持久同源地址：刚录完这段先是 blob:，后台存进「我的录像」后父组件把同源地址经 persistUrl 传进来（剪辑器挂载后才变，故必须监听）；
//   打开一份存档工程时，源已是存档里的同源地址，这条要清空、别把上一段录像的地址串过来（applyOpenedState 里重置）。
const activePersistUrl = ref(props.persistUrl || '');
watch(() => props.persistUrl, (v) => { activePersistUrl.value = v || ''; });
// 没录到声音的原因：录制路径由父组件传（据它给对症提示）；打开存档工程 / 打开本机文件后这条不再适用，重置为空走「这段没有声音」的中性说法，绝不套用录制时那句「你没勾分享音频」冤枉人。
const activeAudioMiss = ref<string>(props.audioMissReason || '');
watch(() => props.audioMissReason, (v) => { activeAudioMiss.value = v || ''; });
// 「没录到声音」提示的后半句（前半句「这段录像没录到声音——」在模板里固定，好保留加粗）：按原因给对症的那句话，绝不一律说成「你没开系统声音」冤枉人。
//   共享单窗口→改共享整屏/标签页；开了声却没抓到→多半是弹窗里那个独立的「分享音频」小勾没勾；压根没开→下次记得开；其余（打开的老工程等）→中性说「这段没有声音」。
const noAudioHintTail = computed<string>(() => {
  // Mac 窗口用的是系统的共享面板，里面没有标签页，也没有「分享音频」那个勾。
  if (macWindow && (activeAudioMiss.value === 'window-share' || activeAudioMiss.value === 'not-captured')) {
    return ui('这次没抓到电脑里的声音。想连它一起录，请回到「录屏创作」，点「用浏览器打开来录」；要录讲解，请确认麦克风已允许。');
  }
  switch (activeAudioMiss.value) {
    case 'none-requested':
      return ui('录制时没开麦克风、也没勾「启用系统音频」。左侧「声音处理」对它无效；下次要录讲解记得开「麦克风」，要录电脑里的声音勾上「启用系统音频」。');
    case 'window-share':
      return ui('这次共享的是「某个窗口」，浏览器没法单独抓一个窗口里的声音。想连电脑里的声音一起录，下次共享时改选「整个屏幕」或「某个标签页」，并在弹窗里把那个「分享音频」也勾上。');
    case 'not-captured':
      return ui('声音其实开了，但浏览器共享弹窗里那个「分享系统音频 / 分享标签页音频」的小勾没勾上（它和选「整个屏幕」是两码事、要单独勾），所以没抓到。下次共享时把那个勾也勾上；要录讲解也确认麦克风已允许。') + systemAudioNote(clientOs);
    default:
      return ui('左侧「声音处理」对它无效。');
  }
});
// 该不该弹「这段录像没录到声音」这条警示：只有「整段真没声」才弹。
//   双轨录制时讲解录在摄像头轨（画中画），屏幕底轨本就常常没人声——底轨没声≠整段没声，此时摄像头轨有声就绝不弹这条，免得吓用户「我明明在讲话」。
//   摄像头轨确有录到声音（cameraHasAudio===true）→ 整段有声，不弹；其余情况按底轨口径：底轨没录到声才弹。
const showNoAudioWarning = computed(() => activeHasAudio.value === false && props.cameraHasAudio !== true);

// —— 素材库（单一可信来源）——
//   片段靠 clip.materialId 指到库里的一条素材取画面/声音。主素材「本次录像」由上面几个源 ref 派生（绝不双存·改一处全对）；
//   用户后续导入的额外素材进 addedMaterials。素材面板照库显示、预览按库解析地址——materialId 从此真正可解析，不再是写死的一条。
const addedMaterials = ref<Material[]>([]); // 用户额外导入的素材（拖进轨道做画中画/多轨用·从「导入素材」起有内容）
const materials = computed<Material[]>(() => {
  const primary: Material = {
    id: 'rec-0',
    name: '本次录像',
    kind: 'video',
    url: activeSrcUrl.value || undefined,
    width: srcDims.value.w || undefined,
    height: srcDims.value.h || undefined,
    durationSec: activeSrcDur.value > 0 ? activeSrcDur.value : undefined,
    hasAudio: activeHasAudio.value,
  };
  // 同时录了摄像头（REQ 4f）→ 摄像头作为库里第二条真素材「摄像头」：预览按它解析地址叠成小窗、导出取它字节合成画中画、材面板照列——与「导入的素材」一视同仁。
  const cam: Material[] = props.cameraUrl
    ? [{
        id: 'rec-cam',
        name: '摄像头',
        kind: 'video',
        url: props.cameraUrl,
        width: props.cameraWidth || undefined,
        height: props.cameraHeight || undefined,
        durationSec: props.cameraDuration && props.cameraDuration > 0 ? props.cameraDuration : undefined,
        hasAudio: props.cameraHasAudio,
      }]
    : [];
  // 去重（按 id·先出现的优先）：打开工程时摄像头（rec-cam）由存档恢复进 addedMaterials，一旁若又同时来自新录制的 props.cameraUrl 就会撞 id——
  //   正常两条路各自独占其一（新录制时无存档、打开工程时无 props.cameraUrl），这里只作兜底防重复。
  const merged = [primary, ...cam, ...addedMaterials.value];
  const seen = new Set<string>();
  const out: Material[] = [];
  for (const m of merged) { if (seen.has(m.id)) continue; seen.add(m.id); out.push(m); }
  return out;
});
/** 某条素材真实分辨率文本「宽×高」（读到才显示·读不到空着不硬凑）。 */
function materialRes(m: Material): string {
  return m.width && m.height ? `${m.width}×${m.height}` : '';
}
// 轻量预览片预热（用户 2026-07-21 预览卡顿根治）：素材一入库就叫后端后台转 720p H.264 轻量片——
//   还没转好时预览照常放原片（绝不等待），转好后重播/拖动/循环全走硬解轻量片、越剪越顺。
watch(materials, (list) => {
  for (const m of list) if (m.kind === 'video' && m.url) warmStudioPreview(m.url);
}, { immediate: true });
// 预览该显示哪条素材的地址：取播放头此刻顶层活跃片段的素材，经素材库解析出可取字节的地址。
//   单素材时它恒等于 activeSrcUrl（零回归）；多轨叠放后各片段各取各的素材——materialId 在这里真正落到实处。
const previewMaterialUrl = computed(() => {
  // 只认底轨（主视频）此刻的素材：底轨 <video> 绝不去显配乐/画中画的素材（配乐无画面、画中画不铺满）。
  // 底轨此刻没画面（结尾之后/空档）→ 回落录像本体 rec-0：单素材工程它恒等于当前底轨素材、地址不变故不触发下方重载（零回归）；
  //   配乐尾段里底轨 <video> 本就暂停定格，显不显这一帧无碍——声音由音频层继续放。
  const f = baseVideoFrameAt(project.value, playhead.value);
  // 底轨此刻是静图片段（智能封面·用户 2026-07-20）→ 回空串：绝不把图塞进 <video>（解不了会黑屏＋卡时钟）——画面由 se-preview-baseimg 层显示
  if (f && findMaterialById(materials.value, f.clip.materialId)?.kind === 'image') return '';
  const id = f?.clip.materialId || 'rec-0';
  return resolveMaterialUrl(materials.value, id, activeSrcUrl.value);
});
/** 底轨此刻活跃的是「静图片段」（智能封面落底轨·用户 2026-07-20「封面图在轨道上占用1秒时间」）：
 *  底轨 <video> 解不了静图——预览由这层 <img> 盖在两台 <video> 之上显示它（与导出 -loop 成定长视频流同一张图·所见即所得）；
 *  播放推进交尾段同款定时时钟（静图没有播放时钟·见 beginPlaybackAtPlayhead 的 isImageBaseClip 判定）。 */
const baseImageFrame = computed(() => {
  const f = baseVideoFrameAt(project.value, playhead.value);
  if (!f) return null;
  if (findMaterialById(materials.value, f.clip.materialId)?.kind !== 'image') return null;
  const url = resolveMaterialUrl(materials.value, f.clip.materialId, '');
  return url ? { clip: f.clip, url } : null;
});
/** 底轨这个片段是不是静图片段（素材库 kind==='image'）——播放推进/定帧/预换班共用这一处判定（同一逻辑只留一处）。 */
function isImageBaseClip(clip: Clip): boolean {
  return findMaterialById(materials.value, clip.materialId)?.kind === 'image';
}
/** 把该显示的素材地址**命令式**装到正班那台（带 dataset.curMat 去重）：watch 与 onMounted 共用这一处（同一逻辑只留一处）。
 *  ⚠️ 单靠 immediate watch 不够：它跑在挂载前（previewEl 还是 null）会漏掉首次装载——于是 @loadedmetadata 永不触发、
 *  元数据建工程永不发生，画布一直停在 1280×720 默认兜底（用户 2026-07-20「画布缩成 1280×720」的根因）。 */
function applyPreviewSrc(url: string) {
  const v = curVideo();
  if (!v || !url || v.dataset.curMat === url) return; // 正班已是这条素材（A/B 预换班常已提前装好）→ 不重复加载（防换班后又被重写引发卡顿）
  // 尾段时钟接管时底轨 <video> 该保持暂停（配乐在放、底轨没画面），此时即便素材地址回落到 rec-0 触发了重载，也绝不自动续播底轨（否则会在配乐尾段里凭空放起录像）。
  const wasPlaying = playing.value && !tailActive.value;
  const onLoaded = () => {
    v.removeEventListener('loadeddata', onLoaded);
    syncPreview();
    if (wasPlaying) { v.playbackRate = previewPlaybackRate.value; v.play().catch(() => {}); }
  };
  // 轻量代理取不到（后端没重启/代理异常）→ 一次性退回原片直链，绝不让预览黑着卡着（用户 2026-07-22 真机坑双保险；onLoaded 保持挂着·退回的原片载好照样对帧续播）
  const onErr = () => {
    v.removeEventListener('error', onErr);
    if (v.dataset.curMat !== url) return; // 这期间已切别的素材→不插手
    v.src = url;
    v.load();
  };
  v.addEventListener('loadeddata', onLoaded);
  v.addEventListener('error', onErr);
  v.dataset.curMat = url;
  // 预览走轻量代理（用户 2026-07-21「预览老是卡·彻底解决」）：同源媒体经 /preview-proxy 放 720p H.264 轻量片（硬解+短 GOP 拖动秒定位）；
  //   后端还没转好会自动 302 放原片并起后台转码——第一次播放绝不等待，之后越剪越顺。dataset.curMat 仍以原始地址为身份键（去重逻辑不变）。
  v.src = studioPreviewSrc(url);
  v.load();
}
// 预览要显示的素材地址一变（播放头跨进「引用别条素材」的片段·或拖新素材进来后跳过去）→ 正班那台的 src 随之命令式切换、异步重载；
//   新素材载入完成后再把画面帧对到该刻（syncPreview），播放中则续播——这样预览永远显示的是「该片段真正那条素材的画面」，
//   与导出逐段各取各素材完全一致（所见即所得·绝不糊一张旧素材的脸冒充）。src 没变（单素材/同素材多段）时此 watch 不触发，零回归。
watch(previewMaterialUrl, (url) => applyPreviewSrc(url));

/**
 * 预览此刻要叠的「画中画小窗」清单（所见即所得·画中画版）：站在播放头处取所有叠加层（第 2、3… 条视频轨）活跃片段，
 *   各解析出可取字节的素材地址 + 把归一叠加框换算成绝对定位样式（left/top/width/height 按框 ×100%）。
 *   objectFit:'fill'＝把画面拉伸填满整只框（用户 2026-07-18「等比例拉伸填满框、别一直保持原尺寸比例」）——与引擎 build_overlay_chain 没裁分支 scale=框宽:框高 逐像素对齐（所见即所得）；
 *     缺省框＝素材原始比例（pipDefaultBox·用户 2026-07-17）故默认铺满恰好不变形，只有用户把框拖成别的比例才按其意愿拉伸铺满、不再留黑边；裁过的图另走裁剪层（decrease 居中 letterbox·维持在线裁剪逐像素）。
 *   解析不出地址的叠加片段（素材丢了）直接略过（fallback 传空串故 resolveMaterialUrl 返回空→被 filter 掉），绝不摆一块黑窗/糊底轨的脸冒充。
 *   层序自下而上（overlayFramesAt 已按轨序：末轨在数组末＝画在最顶），与导出 timelineExportPlanComposite / 引擎「后叠者在上」一致。
 *   叠加轨界面入口已就位（素材面板「画中画」按钮 / 时间线下方画中画落区→appendMaterialAsOverlay 新建叠加轨），故播放头压到叠加片段时这里就实时列出对应小窗、所见即所得。
 *   boxStyle＝纯定位（left/top/width/height），画中画交互层（拖拽改位/缩放·REQ 4e）复用它盖在同一格上；style＝boxStyle 再加 objectFit:'fill' 给 <video>/<img>（div 上不放 objectFit）。
 */
const activeOverlays = computed(() =>
  overlayFramesAt(project.value, playhead.value)
    .map((f) => {
      const url = resolveMaterialUrl(materials.value, f.clip.materialId, '');
      // 图源用 <img> 静态渲染、视频用 <video>（静图无「时长」概念·不走 currentTime 帧同步·预览的这张图＝导出叠进画面的那张图）
      const kind = (findMaterialById(materials.value, f.clip.materialId)?.kind === 'image' ? 'image' : 'video') as 'image' | 'video';
      return {
      id: f.clip.id,
      // ★ 稳定的 Vue :key（用户 2026-07-26 真机「分割后预览非常卡」根因）：分割把一条 clip 切成两段（新 clip.id），
      //   原 :key=clip.id 会让 Vue 卸载旧 <video>、新建新 <video>——预览视频重新加载→播放卡顿。改用 trackIndex+materialId
      //   作 key（分割后两者都不变）：Vue 复用同一 <video> 元素、不重载，syncPreviewMedia 的 currentTime 纠偏负责切到新 sourceTime。
      key: `${f.trackIndex}:${f.clip.materialId}`,
      url,
      // 预览播放地址（用户 2026-07-21 预览卡顿根治）：视频小窗改指轻量代理（720p H.264 硬解·拖动秒定位）·图片/一次性地址原样。导出/取字节仍用 url 原片，分毫不受影响。
      purl: kind === 'video' ? studioPreviewSrc(url) : url,
      kind,
      sourceTime: f.sourceTime,
      box: f.box,
      // 画中画整体旋转/不透明度（与导出引擎同口径·所见即所得）：只作用在画面内容上·拖拽把手(boxStyle)保持轴对齐不转（REQ 4e 拖拽/缩放数学不受影响·零回归）。
      rotate: resolveClipRotate(f.clip),
      opacity: resolveClipOpacity(f.clip),
      // 源图裁剪（图片在线实时剪切·非破坏·用户 2026-07-18）：真裁过（非满幅）才给出裁剪框，配素材真实像素定视口比例（所见即所得地基）。
      crop: resolveCrop(f.clip),
      matW: findMaterialById(materials.value, f.clip.materialId)?.width || 0,
      matH: findMaterialById(materials.value, f.clip.materialId)?.height || 0,
      // 这条叠加片段本身是否该哑：挂了「去掉声音」或「来回循环」（与 activeClipMuted 同口径）。否则预览里放它自己的原声＝所见即所得。
      muted: hasClipEffect(f.clip, 'mute') || clipHasBoomerang(f.clip),
      // 小窗级美化衬底（用户 2026-07-22「选中画中画点美化衬底要生效」）：这个小窗自己裱进柔和深色衬底（内容缩进 0.88·与引擎小窗级垫衬同口径）。
      beautify: hasClipEffect(f.clip, 'beautify'),
      // 画中画效果所见即所得（用户 2026-07-23）：变速倍率（预览取帧/播放速率按倍率·与导出 setpts/atempo 同口径）；
      //   锐化（预览卷积近似·导出 unsharp 真锐化）；淡入淡出（预览不透明度淡·导出 fade 真淡——时长与引擎 _fade_duration_for 同式）。
      rate: clipSpeedRate(f.clip),
      // 小窗像素尺寸（衬底缩进按引擎边距式算·与导出 _beautify_chain 同口径）：边距≈短边 6%（最少 16px、不超短边 1/4）。
      pixW: Math.round(f.box.w * project.value.canvas.width),
      pixH: Math.round(f.box.h * project.value.canvas.height),
      sharpen: hasClipEffect(f.clip, 'sharpen'),
      fade: hasClipEffect(f.clip, 'fade'),
      clipDur: f.clip.duration, // 本段时长（淡出窗口定位用）
      clipStart: f.clip.start, // 本段起点（淡出窗口定位用）
      // 画中画外形（用户 2026-07-20「圆角、圆形按钮」）：rounded＝圆角矩形 / circle＝圆形（圆形头像式解说）；缺省矩形。
      shape: clipShape(f.clip),
      // 画中画边框（用户 2026-07-20「流动玻璃质感的边框」）：上了玻璃边框的片段预览加流动玻璃描边（导出烧同节奏呼吸亮边）。
      glass: clipBorder(f.clip) === 'glass',
      };
    })
    .filter((o) => !!o.url)
    .map((o) => {
      // 淡入淡出系数（与引擎 _fade_duration_for 同式：fd＝min(0.6, 时长/3)）：片头淡入、片尾淡出；没挂 fade 或不在窗口＝1（零回归）
      let fadeOp = 1;
      if (o.fade && o.clipDur > 0) {
        const fd = Math.max(0.1, Math.min(0.6, o.clipDur / 3));
        const rel = playhead.value - o.clipStart;
        if (rel < fd) fadeOp = Math.max(0, rel / fd);
        else if (rel > o.clipDur - fd) fadeOp = Math.max(0, (o.clipDur - rel) / fd);
      }
      const boxStyle = {
        left: (o.box.x * 100).toFixed(3) + '%',
        top: (o.box.y * 100).toFixed(3) + '%',
        width: (o.box.w * 100).toFixed(3) + '%',
        height: (o.box.h * 100).toFixed(3) + '%',
      } as CSSProperties;
      // 源图裁剪（**图片与视频画中画同款**·非破坏·所见即所得·与引擎 crop→scale=decrease→overlay 框内居中逐像素同口径）：真裁过的叠加层改用「框内居中 letterbox 视口(cropWrap·overflow:hidden) + 超大媒体平移(cropImg)」嵌套渲染。
      //   ★用户 2026-07-20「圆形被拉伸变形·横向变窄竖向变长」的病根：此前这路只接图片（o.kind==='image'），**视频叠加层带了 crop（点圆形自动方形裁）却被落到下面 objectFit:'fill' 全幅拉伸**——裁剪被预览完全忽略；现将视口渲染推广到一切带有效裁剪的叠加层。
      //   圆形兜底：外形＝圆形但**没显式裁剪**时按素材真实像素自动居中方形裁（circleAutoCrop·与引擎 build_overlay_chain 的 min(iw,ih) 表达式兜底同口径）——方形内容配方形框·圆形绝不拉伸，老工程（点圆形还没自动裁的版本存的）也一并救回。
      //   旋转/透明度上视口(cropWrap)而非媒体——与无裁时上媒体等效（视口＝可见的裁剪块）·且视口无外层 overflow:hidden 故旋转角落不被框裁（与引擎旋转在裁后流上、不被框裁一致）。
      const effCrop = o.crop ?? (o.shape === 'circle' ? circleAutoCrop(o.matW, o.matH) : null);
      if (effCrop) {
        const cw = project.value.canvas.width, ch = project.value.canvas.height;
        const boxAspect = (ch > 0 && o.box.h > 0) ? (cw / ch) * (o.box.w / o.box.h) : 1; // 叠加框像素宽高比＝画布比 × box.w/box.h（舞台按画布 1:1 呈现·无需实测）
        const cs = cropPreviewStyle(effCrop, o.matW, o.matH, boxAspect);
        const cropWrap = {
          position: 'absolute',
          left: cs.boxLeftPct.toFixed(4) + '%', top: cs.boxTopPct.toFixed(4) + '%',
          width: cs.boxWidthPct.toFixed(4) + '%', height: cs.boxHeightPct.toFixed(4) + '%',
          overflow: 'hidden',
        } as CSSProperties;
        if (o.shape) cropWrap.borderRadius = o.shape === 'circle' ? '50%' : '14%'; // 外形（圆角/圆形）上视口（它本就 overflow:hidden·正好裁住）——玻璃呼吸光（se-ov-glass-vp）也挂这只视口·box-shadow 跟着 border-radius 走（用户 2026-07-20「边框应该围着圆形而不是围着方形」）
        if (o.glass) { // 玻璃呼吸相位由播放头驱动（与导出呼吸层同节奏同相位·不再挂钟自走 CSS 动画）
          const pulse = 0.7 + 0.2 * Math.sin((Math.PI * 2 * playhead.value) / 3.2);
          cropWrap.boxShadow = `0 0 0 2px rgba(255,255,255,.8), 0 0 10px 1px rgba(150,190,255,${(0.45 * pulse).toFixed(3)})`;
          cropWrap.animation = 'none';
        }
        if (Math.abs(o.rotate) > 1e-6) cropWrap.transform = `rotate(${o.rotate}deg)`;
        if (o.beautify) { // 小窗级美化衬底：框内垫柔和深色衬底＋内容按引擎边距式缩进（边距≈短边 6%·最少 16px·不超 1/4——与导出 _beautify_chain 逐像素同口径）
          boxStyle.background = '#1E1B2E';
          const bs = Math.min(o.pixW, o.pixH);
          const m = Math.min(Math.max(16, Math.round(bs * 0.06)), Math.max(2, Math.floor(bs / 4)));
          const bf = Math.max(0.5, (bs - 2 * m) / bs);
          cropWrap.transform = (cropWrap.transform ? cropWrap.transform + ' ' : '') + `scale(${bf.toFixed(4)})`;
        }
        if (o.opacity < 1 - 1e-6 || fadeOp < 1 - 1e-6) cropWrap.opacity = Math.max(0, Math.min(1, o.opacity * fadeOp)); // 不透明度 × 淡入淡出系数（与导出 aa×fade 同口径）
        const cropImg = {
          position: 'absolute',
          width: cs.imgWidthPct.toFixed(4) + '%', height: cs.imgHeightPct.toFixed(4) + '%',
          left: cs.imgLeftPct.toFixed(4) + '%', top: cs.imgTopPct.toFixed(4) + '%',
          objectFit: 'fill', // 视口比例＝裁剪块比例·故 fill 铺满不变形（视口已按引擎口径居中 letterbox）
        } as CSSProperties;
        if (o.sharpen) cropImg.filter = 'url(#se-sharpen)'; // 锐化（预览卷积近似·导出 unsharp 真锐化·所见即所得）
        return { id: o.id, key: o.key, url: o.url, purl: o.purl, kind: o.kind, sourceTime: o.sourceTime, muted: o.muted, rate: o.rate, fadeOp, boxStyle, style: boxStyle, cropWrap, cropImg, glass: o.glass };
      }
      // 内容样式＝定位框 + fill 拉伸填满框 + 旋转/透明度（绕内容中心转·CSS 默认 transform-origin:center＝框中心，与引擎 rotate 绕框中心一致）。
      //   objectFit:'fill'＝把画面拉伸填满整只框（用户 2026-07-18「画面要等比例拉伸填满框、别一直保持原尺寸比例」·与引擎 build_overlay_chain 没裁分支 scale=框宽:框高 逐像素对齐·所见即所得）；
      //   缺省框就按素材原始比例定形（pipDefaultBox·用户 2026-07-17），故默认 fill 恰好不变形＝不拉伸；只有用户把框拖成别的比例才按其意愿铺满、不再留黑边。
      //   只在非缺省时才写 transform/opacity（零回归·没设过的叠加层样式一字不差）。旋转/透明度只上内容，不上 boxStyle（把手不跟着转·拖拽几何不变）。
      const style = { ...boxStyle, objectFit: 'fill' } as CSSProperties;
      if (o.shape) { style.borderRadius = o.shape === 'circle' ? '50%' : '14%'; style.overflow = 'hidden'; } // 外形（圆角/圆形）＝圆角裁边（与引擎 geq 遮罩同口径·所见即所得）
      if (o.glass) { // 玻璃呼吸相位由播放头驱动（与导出呼吸层同节奏同相位·不再挂钟自走）
        const pulse = 0.7 + 0.2 * Math.sin((Math.PI * 2 * playhead.value) / 3.2);
        style.boxShadow = `0 0 14px 2px rgba(150,190,255,${(0.55 * pulse).toFixed(3)}), inset 0 0 12px rgba(255,255,255,${(0.22 * pulse).toFixed(3)})`;
        style.animation = 'none';
      }
      if (Math.abs(o.rotate) > 1e-6) style.transform = `rotate(${o.rotate}deg)`;
      if (o.beautify) { // 小窗级美化衬底：媒体框垫柔和深色衬底＋内容按引擎边距式缩进（与导出 _beautify_chain 同口径·不再固定 0.88）
        boxStyle.background = '#1E1B2E';
        style.background = '#1E1B2E';
        const bs = Math.min(o.pixW, o.pixH);
        const m = Math.min(Math.max(16, Math.round(bs * 0.06)), Math.max(2, Math.floor(bs / 4)));
        const bf = Math.max(0.5, (bs - 2 * m) / bs);
        style.transform = (style.transform ? style.transform + ' ' : '') + `scale(${bf.toFixed(4)})`;
      }
      if (o.sharpen) style.filter = 'url(#se-sharpen)'; // 锐化（预览卷积近似·导出 unsharp 真锐化·所见即所得）
      if (o.opacity < 1 - 1e-6 || fadeOp < 1 - 1e-6) style.opacity = Math.max(0, Math.min(1, o.opacity * fadeOp)); // 不透明度 × 淡入淡出系数
      return { id: o.id, key: o.key, url: o.url, purl: o.purl, kind: o.kind, sourceTime: o.sourceTime, muted: o.muted, rate: o.rate, fadeOp, boxStyle, style, cropWrap: null, cropImg: null, glass: o.glass };
    }),
);

// 叠加 <video> 元素表（按片段 id 存·供 syncPreviewMedia 定位取帧）：函数式 ref 挂上/卸下时增删——v-for 里唯一可靠的拿元素法。
const overlayEls = new Map<string, HTMLVideoElement>();
function registerOverlayEl(id: string, el: Element | ComponentPublicInstance | null) {
  if (el instanceof HTMLVideoElement) overlayEls.set(id, el);
  else overlayEls.delete(id);
}
/** 画中画小窗/模糊背景的代理地址取不到时（后端没重启/代理异常）→ 一次性退回原片直链，绝不让小窗黑着（用户 2026-07-22 真机坑双保险）。 */
function onPreviewMediaError(originalUrl: string, e: Event) {
  const el = e.target as HTMLVideoElement | null;
  if (!el || !originalUrl || el.dataset.fellBack === '1') return;
  el.dataset.fellBack = '1';
  el.src = originalUrl;
  el.load();
}

// 音频轨此刻活跃的片段（字幕配音/配乐·所见即所得地基）：无画面，只解析出可放声的地址 + 此刻该取的源秒 + 该不该哑。
//   地址解析不出的片段直接不收（绝不摆个放不出声的空 <audio> 糊弄）；挂了「去掉声音」的这段预览里哑（与导出各音频轨口径一致）。
const activeAudios = computed(() =>
  audioFramesAt(project.value, playhead.value)
    .map((f) => ({
      id: f.clip.id,
      // ★ 稳定的 Vue :key（与 activeOverlays 同修法·同一逻辑只留一处）：分割产生新 clip.id 时 Vue 不重载 <audio>，
      //   syncPreviewMedia 的 currentTime 纠偏负责切到新 sourceTime。
      key: `${f.trackIndex}:${f.clip.materialId}`,
      url: resolveMaterialUrl(materials.value, f.clip.materialId, ''),
      sourceTime: f.sourceTime,
      muted: hasClipEffect(f.clip, 'mute'),
      rate: clipSpeedRate(f.clip), // 变速倍率（预览播放速率按倍率·与导出 atempo 同口径）
      fade: hasClipEffect(f.clip, 'fade'), // 淡入淡出（预览音量同步淡·与导出 afade 同口径）
      clipStart: f.clip.start,
      clipDur: f.clip.duration,
    }))
    .filter((a) => !!a.url),
);

// 音频 <audio> 元素表（按片段 id 存·供 syncPreviewMedia 定位放声）：与 overlayEls 同法，v-for 里函数式 ref 挂上/卸下时增删。
const audioEls = new Map<string, HTMLAudioElement>();
function registerAudioEl(id: string, el: Element | ComponentPublicInstance | null) {
  if (el instanceof HTMLAudioElement) audioEls.set(id, el);
  else audioEls.delete(id);
}

// —— 导入素材 + 拖到轨道（多素材/画中画地基·用户 2026-07-16「素材面板增加素材、拖动到轨道上」）——
//   导入的是本机视频文件：读真实分辨率/时长登记进素材库（addedMaterials），面板出一张可拖的卡；拖到时间线即在主视频轨末尾顺次接上一段。
//   诚实边界：本机文件走一次性 blob: 地址（关掉/重开就失效·与保存工程时的 canPersistSource 同一条诚实线），故导入素材是「本次会话内」编辑用；
//            音轨有无在元数据阶段浏览器无法可靠判定，一律记「未知」（undefined），绝不瞎报有声/无声。
const materialFileInput = ref<HTMLInputElement | null>(null); // 隐藏的文件选择框（点「导入素材」时代为触发）
const dragMaterialId = ref<string | null>(null); // 正从素材面板往轨道拖的那条素材 id（拖放高亮 + drop 落点用）；没在拖＝null
const materialNote = ref(''); // 素材面板一句人话回执（如：图片得先有主画面垫底才能叠上去）——空＝不显；成功放置即清空
let matSeq = 0; // 导入素材/新片段自增序号（拼唯一 id·绝不撞号）
const importedObjectUrls: string[] = []; // 本组件建过的 blob: 地址——退出时统一回收，杜绝内存泄漏
const undrawableThumbs = ref<Set<string>>(new Set()); // 浏览器画不出画面的图片素材 id（如 iPhone 的 HEIC）——缩略图改显占位而非裂图；这类格式预览、导出都可能不认，建议先转 JPG/PNG

/** 某图片素材缩略图浏览器画不出来（<img> onerror·如 HEIC/HEIF 这类浏览器不带解码器的格式）→记下它，卡片改显占位图标而非浏览器裂图（诚实：这种格式浏览器画不出、导出也未必认，建议先转 JPG/PNG 再导入·绝不假装能用）。 */
function markThumbUndrawable(id: string) { if (!undrawableThumbs.value.has(id)) { const n = new Set(undrawableThumbs.value); n.add(id); undrawableThumbs.value = n; } }
/** 这条图片素材的缩略图浏览器是否画不出来（据此决定显占位）。 */
function thumbUndrawable(id: string): boolean { return undrawableThumbs.value.has(id); }

/** 点「导入素材」＝代为唤起隐藏的文件选择框。 */
function pickMaterialFile() { materialFileInput.value?.click(); }


/** 选好本机文件（可多选·视频/图片/音频任意格式）→ 逐个探真身、登记进素材库（读真实分辨率/时长）。名字取文件名去扩展名；音轨未知不瞎报。 */
async function onMaterialFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  input.value = ''; // 清空，允许连选同一文件再次触发 change
  if (!files.length) return;
  // 并发探真身（读画面尺寸/时长互不依赖·音频探测每份最长 3s 超时兜底，N 份串行曾最长 30s——只等最慢那份）；
  // 入册严格按原选择顺序（matSeq 在拼装段递增·序号语义不变）。
  const probes = await Promise.all(
    files.map(async (file) => {
      const url = URL.createObjectURL(file);
      importedObjectUrls.push(url);
      const meta = await detectMediaKindAndMeta(url, file);
      return { file, url, meta };
    }),
  );
  for (const { file, url, meta } of probes) {
    matSeq += 1;
    const m: Material = {
      id: `mat-${Date.now()}-${matSeq}`,
      name: file.name.replace(/\.[^.]+$/, '') || `素材${matSeq}`,
      kind: meta.kind,
      url,
      width: meta.w || undefined,
      height: meta.h || undefined,
      durationSec: meta.dur > 0 ? meta.dur : undefined,
      hasAudio: undefined, // 本机文件音轨在元数据阶段无法可靠判定——记「未知」，绝不据未知瞎报有声/无声
    };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    // 导入的大视频：后台上传换同源地址→预览代理自动生效（blob: 大视频不经代理会卡·用户 2026-07-23）
    if (meta.kind === 'video' && file.size > 5_000_000) {
      void persistOneAssetUrl(url, 'video').then((persisted) => {
        if (persisted) addedMaterials.value = addedMaterials.value.map((mm) => mm.id === m.id ? { ...mm, url: persisted } : mm);
      });
    }
  }
}

/** 开始从素材卡往轨道拖：记下拖的是哪条素材（drop 时据它落点），并给拖拽一个「复制」语义。 */
function onMaterialDragStart(e: DragEvent, id: string) {
  dragMaterialId.value = id;
  if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'copy'; try { e.dataTransfer.setData('text/plain', id); } catch { /* 少数环境 setData 受限：靠 dragMaterialId 兜底 */ } }
}
function onMaterialDragEnd() { dragMaterialId.value = null; dragOverTrackId.value = null; }

/** 拖着的这条素材该落哪类轨（视频/图片→视频轨、音频→音频轨）；没在拖→null。 */
function draggingMaterialKind(): TrackKind | null {
  const m = dragMaterialId.value ? findMaterialById(materials.value, dragMaterialId.value) : null;
  if (!m) return null;
  return m.kind === 'audio' ? 'audio' : 'video';
}
/** 轨道区允许放下（必须 preventDefault 才会触发 drop）：只在确有素材在拖时接收，并高亮指针此刻压着的那条同类轨（落点预览）。 */
function onTrackDragOver(e: DragEvent) {
  if (!dragMaterialId.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  const mk = draggingMaterialKind();
  dragOverTrackId.value = mk ? materialDropTrackId(e.clientY, mk) : null; // 压在哪条同类轨上就高亮哪条
}
/** 素材落到轨道：按指针落点接到「压着的那条同类轨」末尾（用户 2026-07-16「导入素材要能拖到下面的轨道」）；没压在任何同类轨上→接第一条同类轨。 */
function onTrackDrop(e: DragEvent) {
  e.preventDefault();
  const id = dragMaterialId.value || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '') || '';
  const mk = draggingMaterialKind();
  const tid = mk ? materialDropTrackId(e.clientY, mk) : null; // 落点压着的同类轨（没有则 null＝接第一条同类轨）
  dragMaterialId.value = null;
  dragOverTrackId.value = null;
  if (id) appendMaterialToTimeline(id, tid || undefined);
}
/** 素材落到「画中画」落区：新建一条叠加轨、把它叠成 PiP 小窗（与点素材卡「画中画」钮同一处 appendMaterialAsOverlay）。 */
function onOverlayLaneDrop(e: DragEvent) {
  e.preventDefault();
  const id = dragMaterialId.value || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '') || '';
  dragMaterialId.value = null;
  if (id) appendMaterialAsOverlay(id);
}

/**
 * 把某条素材作为**新片段顺次接到某条轨末尾**（不与本轨已有片段重叠·一步可撤销）：
 *   落轨＝指定 targetTrackId 那条（须与素材同类型·否则忽略）；不指定＝第一条同类轨。视频/图片→视频轨、音频→音频轨（各归各·绝不把音频塞进视频轨）。
 *   落点＝该轨现有片段的最远末端（trackEndTime）；时长＝素材真实时长（未知给 5 秒安全缺省·可再拖裁）；入点 0（整段从头取）。
 *   没有同类轨（极端空工程 / 指定轨不合类型）就先建一条。落定后选中新片段、播放头跳到它起点，预览即刻显示这条素材（所见即所得）。
 * 拖到某条轨（按落点上到那条轨·用户 2026-07-16「导入素材要能拖到下面的轨道·不再只落第一轨」）、点素材卡上「＋轨道」都走这一处（同一逻辑只留一处）。
 */
function appendMaterialToTimeline(materialId: string, targetTrackId?: string) {
  const m = findMaterialById(materials.value, materialId);
  if (!m) return;
  // 图片素材绝不落主视频轨（主预览是 <video>：既解不了静图会整块显黑、又靠它当播放时钟·落主轨会黑屏＋卡住播放）——
  //   一律改叠成画中画（叠加轨用 <img> 正确渲染·与一键配图/品牌 LOGO 同一条「图片即叠加」的路子·同一逻辑只留一处）。
  //   targetTrackId 透传给 appendMaterialAsOverlay：拖到现有叠加轨就落那条，不再每次新建（用户 2026-07-26 真机）。
  if (materialMustOverlay(m.kind)) { appendMaterialAsOverlay(materialId, targetTrackId); return; }
  const kind: TrackKind = m.kind === 'audio' ? 'audio' : 'video'; // 视频落视频轨、音频落音频轨
  let p = project.value;
  let vt = targetTrackId ? p.tracks.find((t) => t.id === targetTrackId && t.kind === kind) : p.tracks.find((t) => t.kind === kind);
  if (!vt) { const r = addTrack(p, kind); p = r.project; vt = p.tracks.find((t) => t.id === r.trackId); }
  if (!vt) return;
  const start = trackEndTime(p, vt.id);
  const dur = m.durationSec && m.durationSec > 0 ? m.durationSec : 5;
  matSeq += 1;
  const clipId = `clip-m-${Date.now()}-${matSeq}`;
  // 导入的视频默认挂「锐化增清」（用户 2026-07-19·非破坏可摘）；音频片段无画面不挂。
  p = addClip(p, vt.id, { id: clipId, materialId, start, duration: dur, inPoint: 0, ...(kind === 'video' ? { effects: defaultVideoClipEffects() } : {}) });
  materialNote.value = '';
  commit(p);
  selectOnly(clipId);
  seekTo(start);
}

/**
 * 把某条素材**叠成画中画**（新建一条叠加视频轨，把它作为一块 PiP 小窗叠在底轨画面之上·一步可撤销）：
 *   落点＝当前播放头（夹 ≥0）；时长＝素材真实时长（未知给 5 秒缺省·可再拖裁）；入点 0；叠加框＝按素材原始比例定形的右上角小窗（pipDefaultBox·绝不压扁·摆好后即可在预览里拖窗体改位、拖四角缩放）。
 *   新轨总是追加到末尾——在「第一条视频轨＝底轨、其余视频轨＝叠加层」的约定下自动成为叠加层（与导出 timelineExportPlanComposite / 预览 overlayFramesAt 同一套划分·单一可信来源）。
 *   诚实边界：画中画得有底轨画面垫底才有意义。还没有底轨画面（没有视频轨、或首条视频轨还空着）时——
 *     视频可自己先作底轨（转走 appendMaterialToTimeline·第一块画面永远铺满底轨）；图片不能作底轨（主预览 <video> 显不了静图·会黑屏＋卡住播放），如实拦下并指路，绝不摆一块黑屏糊弄。
 * 拖到「画中画」落区、点素材卡上「画中画」钮、图片走 ＋ 都汇到这一处（同一逻辑只留一处）。
 */
function appendMaterialAsOverlay(materialId: string, targetTrackId?: string) {
  const m = findMaterialById(materials.value, materialId);
  if (!m) return;
  if (m.kind === 'audio') { appendMaterialToTimeline(materialId); return; } // 音频没有画面·叠不成画中画→直接落音频轨（同一逻辑只留一处）
  let p = project.value;
  const baseVt = p.tracks.find((t) => t.kind === 'video');
  if (!baseVt || baseVt.clips.length === 0) {
    // 没底轨画面垫底：视频先自己作底轨；图片作不了底轨（会黑屏+卡时钟）→ 如实拦、指路先放一段画面再叠图（也就此断开「图片↔叠加」的相互转派，绝不成环）。
    if (materialMustOverlay(m.kind)) { materialNote.value = ui('图片要叠在主画面上——请先在时间线放一段视频/录屏画面垫底，再把这张图片叠上去。'); return; }
    appendMaterialToTimeline(materialId); return;
  }
  // 用户 2026-07-26 真机：① 拖图片到现有空叠加轨，**每次都新建一条叠加轨**、空轨被忽略；
  //   ② 按素材卡 ＋ 按钮添加时同样每次新建（"哪怕上一个轨道是空的，也要放到下一个新轨道"）。
  //   根因＝此处无条件 addTrack。修：
  //   ① 拖放（targetTrackId 有值）：指到**现有叠加轨**（第 2、3…条 video 轨·第 1 条是底轨不算）→ 落到那条；
  //   ② ＋按钮/画中画落区（targetTrackId 无值）：**自动落到第一个空白叠加轨**（现有叠加轨里 clips 为空的那条）；
  //      一个空白叠加轨都没有 → 才新建叠加轨。
  let trackId: string;
  const videoTracks = p.tracks.filter((t) => t.kind === 'video');
  const overlayTracks = videoTracks.slice(1); // 第 2、3…条 video 轨 = 叠加轨（第 1 条是底轨）
  const tgtOverlay = targetTrackId ? overlayTracks.find((t) => t.id === targetTrackId) : undefined;
  const emptyOverlay = overlayTracks.find((t) => t.clips.length === 0);
  if (tgtOverlay) {
    trackId = tgtOverlay.id;       // ① 拖到现有叠加轨 → 落那条
  } else if (emptyOverlay) {
    trackId = emptyOverlay.id;     // ② 按 ＋ 按钮 → 落到第一个空白叠加轨（不再新建）
  } else {
    const r = addTrack(p, 'video'); p = r.project;                 // 没有空白叠加轨 → 才新建一条
    trackId = r.trackId;
  }
  const start = Math.max(0, playhead.value);
  const dur = m.durationSec && m.durationSec > 0 ? m.durationSec : 5;
  matSeq += 1;
  const clipId = `clip-ov-${Date.now()}-${matSeq}`;
  // 缺省叠加框＝按素材原始像素比例定形（右上角小窗·绝不把视频/图片压扁·用户 2026-07-17）；探不到素材尺寸时 pipDefaultBox 退方形兜底、等比装框仍不变形。
  const box = pipDefaultBox(m.width || 0, m.height || 0, p.canvas.width, p.canvas.height);
  // 导入的视频叠成画中画也默认挂「锐化增清」（真实拍摄画面）；图片（常是图形/带字素材）不默认挂，免得锐化光晕伤字。
  p = addClip(p, trackId, { id: clipId, materialId, start, duration: dur, inPoint: 0, box, ...(m.kind === 'video' ? { effects: defaultVideoClipEffects() } : {}) });
  materialNote.value = '';
  commit(p);
  selectOnly(clipId);
  seekTo(start);
}

// —— 工程存档（§7.4 自动保存与恢复）：当前工程身份 + 保存状态 + 「打开工程」面板 ——
//   单一可信来源＝上面那些编辑态 ref；存/取都经编解码纯核（studio-project-doc.ts）与后端不透明信封往返。
const projectId = ref<string | null>(null); // 当前工程 id（null＝还没存过·首次点保存才新建）
const projectName = ref('未命名工程'); // 工程名（可在顶栏改·下次保存即用新名）
const saveState = ref<'idle' | 'saving' | 'saved' | 'error'>('idle');
const saveErr = ref('');
// T172：有改动还没落盘——徽标口径 / 关闭守卫 / beforeunload 三处同一把尺，绝不各判各的。
const dirty = ref(false);
const closeAsk = ref(false);      // 关闭确认条开着没
const closeFlushing = ref(false); // 正在冲刷待存的那一版（条上显示「正在保存…」，但「直接关闭」全程可点）
let sysSync = false; // 这一轮状态变动来自系统侧（元数据探测 / 后台落盘拿到同源地址），照排自动保存但不算用户改动
let applyingOpened = false; // 正在把存档套进编辑器：其间的 ref 变动不触发自动保存（避免刚打开就回写一遍）
// 源能不能持久化：同源 /api… 与 http(s) 存得住；本机文件的 blob:/data: 是一次性的，存了下次也打不开——诚实拦在保存前。
//   刚录完这段虽先走 blob: 播放地址，但后台把它存进「我的录像」拿到的同源地址（activePersistUrl）一样存得住——优先认它，故录完稍候即可正常保存工程。
const canPersistSource = computed(() => !!persistableSourceUrl(activeSrcUrl.value || '', activePersistUrl.value));
const canAutosave = computed(() => !!projectId.value && canPersistSource.value);
const saveHint = computed(() => props.persisting
  ? ui('视频正在保存到“我的录像”，请稍后再保存工程。')
  : ui('如需保存工程，请先在录制页保存视频，再打开剪辑。'));
const sourceMissing = computed(() => !activeSrcUrl.value); // 打开的老工程没随存源视频时：时间线在、画面无法恢复（诚实提示）
const openPanelShown = ref(false);
const openLoading = ref(false);
const openErr = ref('');
const projectsList = ref<StudioProjectSummary[]>([]);
const pendingDeleteId = ref<string | null>(null); // 「删除？」两步确认：等待二次确认的工程 id（2.6 危险动作确认，删除永久不可撤销）

// 「快捷处理」（E·把录制结果页那排操作搬进剪辑器）：对「整段原录像」一键生成衍生产物（MP4/GIF/压缩件/概览图/封面图）。
//   诚实边界：这批作用于整段原录像本体，不含时间线上的裁剪——和上方「导出」的剪辑成片是两回事，绝不让用户误以为处理的是剪过的版本。
//   逻辑单一可信来源＝复用 api/studio.ts 同一批 studioXxx（→后端→引擎 ffmpeg）；剪辑器只做薄 UI 壳。
//   紧凑单态：opBusy 串记「正在跑哪一项」（干净互斥，替代结果页 22 项 busy 布尔那套）；产物都汇进 opResults 一条条给可下载卡。
const opBusy = ref(''); // 正在跑的操作名（''＝空闲）；任一在跑，其余键都禁用
const opStage = ref(''); // 当前操作的实时阶段文案（后端边做边推）
const opErr = ref(''); // 快捷处理出错的如实告知
const opResults = ref<QuickOpResult[]>([]); // 已产出的衍生产物（最新在前）
const autosubNote = ref(''); // 一键自动字幕 no_timing 软回退的诚实说明（识别到文字但没逐句时间轴·烧不了）
const autosubTranscript = ref(''); // no_timing 时识别到的整段文字（不带时间轴·原样带回、绝不丢）
const batchSubText = ref(''); // 「批量添加所有字幕」的整段讲解词输入框内容
const batchSubNote = ref(''); // 批量添加后的回执（生成了几句 / 断不出句 / 还没时长的诚实提示）
const autocutNote = ref(''); // 自动剪掉停顿 cut=false 的诚实说明（没有明显停顿废片·已经很紧凑·无需剪辑·绝不产没剪的假成片）
const autocutErr = ref(''); // 自动剪掉停顿 硬失败的诚实报错（2026-07-17 挪进片段属性后·报错就近显在属性面板·与其它快捷处理的 opErr 分开、互不串）
// 自动剪掉停顿的产物仍进 opResults 总线（与其余快捷处理同一条产物线），此处只筛出 autocut 那几张卡，就近显示在「视频片段属性」里
const autocutResults = computed(() => opResults.value.filter((r) => r.key.startsWith('autocut-')));
const ttsBusy = ref(''); // 「字幕→配音」正在为哪一句合成（''＝空闲·记片段 id 供按钮显「合成中…」并防重复点）
const ttsNote = ref(''); // 「字幕→配音」的人话回执（已生成落到音频轨 / 没配语音合成大模型 / 失败原因·诚实不假装）
const illustrateBusy = ref(''); // 「字幕→配图」正在为哪一句生图（''＝空闲·记片段 id 供按钮显「生成中…」并防重复点）
const illustrateNote = ref(''); // 「字幕→配图」的人话回执（已生成作画中画落到叠加轨 / 没配生图大模型 / 失败原因·诚实不假装）
const i2vBusy = ref(''); // 「图生视频」正在为哪张配图生成（''＝空闲·记片段 id 供按钮显「生成中…」并防重复点）
const i2vNote = ref(''); // 「图生视频」的人话回执（已生成落到叠加视频轨 / 没配视频大模型 / 失败原因·诚实不假装）
// 「画面比例」选择（用户 2026-07-18）：一键配图 / 图生视频共用同一处——两者在时间线上永不同时可选（配图属文字片段、图生视频属图片片段），一处状态即可。
//   'auto'＝跟随画布（配图按画布横竖朝向、图生视频跟随原图比例，与旧行为逐字节一致·零回归）；'16:9'|'9:16'|'1:1' 一点即用；'custom'＝下方「宽:高」两格任意整数比。
const genAspectSel = ref<GenAspectSel>('auto');
const genAspectW = ref(4); // 自定义宽比（默认 4:5 竖构图·与三个预设都不同，选「自定义」才有意义）
const genAspectH = ref(5); // 自定义高比
const ASPECT_PRESETS: Array<{ v: GenAspectSel; label: string; title: string }> = [
  { v: 'auto', label: '跟随画布', title: '默认：配图按画布横竖朝向、图生视频跟随原图比例（和以前一样）' },
  { v: '16:9', label: '16:9', title: '横屏 16:9' },
  { v: '9:16', label: '9:16', title: '竖屏 9:16' },
  { v: '1:1', label: '1:1', title: '方形 1:1' },
];
/** 当前**显式**选择的画面比例 "W:H"；'auto'（跟随画布）→ 空串＝走各自默认（配图跟画布朝向、图生视频跟原图·零回归）。 */
function explicitAspect(): string {
  const s = genAspectSel.value;
  if (s === 'auto') return '';
  if (s === 'custom') return `${clampAspectPart(genAspectW.value)}:${clampAspectPart(genAspectH.value)}`;
  return s; // '16:9' | '9:16' | '1:1'
}

/**
 * 「画面比例」对选中图片**真生效**（用户 2026-07-20「选中图片素材时右侧画面比例修改后不生效」）：
 * 选中的是图片片段时，选哪个比例就把这块画中画的框**重定形**成那个比例（宽度不变、高度按画布比例换算、中心不动）；
 * 「跟随画布」＝收回素材原始宽高比。字幕片段选它只用于生成配图（无框可定形），行为照旧。
 */
function pickGenAspect(v: GenAspectSel) {
  genAspectSel.value = v;
  applyAspectToSelBox();
}
/** 把当前选中的画面比例套到选中图片的叠加框上（可撤销一步）。 */
function applyAspectToSelBox() {
  const clip = selectedClip.value;
  const box = selBox.value;
  if (!selectedIsImage.value || !clip || !box) return; // 只在选中图片时定形（视频/字幕不动·零回归）
  const mat = findMaterialById(materials.value, clip.materialId);
  const cw = project.value.canvas.width;
  const ch = project.value.canvas.height;
  if (!(cw > 0) || !(ch > 0)) return;
  let r = 0; // 目标显示宽高比（宽÷高）
  const s = genAspectSel.value;
  if (s === 'auto') {
    if ((mat?.width || 0) > 0 && (mat?.height || 0) > 0) r = (mat!.width as number) / (mat!.height as number);
  } else if (s === 'custom') {
    r = clampAspectPart(genAspectW.value) / clampAspectPart(genAspectH.value);
  } else {
    const [a, b] = s.split(':').map(Number);
    if (a > 0 && b > 0) r = a / b;
  }
  if (!(r > 0)) return;
  const w = box.w;                                    // 宽不动（用户摆好的横向大小不擅自改）
  const h = Math.min(8, Math.max(0.02, (w * cw) / (ch * r))); // 高按目标比例换算（画布归一→显示比恰为 r）
  const y = box.y + (box.h - h) / 2;                  // 高度变化以中心为轴（位置不跑偏）
  commit(setClipBox(project.value, clip.id, { w, h, y }));
}
const posterBusy = ref(false); // 「智能海报」正在生成（防重复点·按钮显「生成中…」）
const posterNote = ref(''); // 「智能海报」的人话回执（已铺到画布 / 没字幕也没语音 / 没配生图大模型 / 失败原因·诚实不假装）
const posterDl = ref<{ url: string; name: string } | null>(null); // 刚生成的海报的下载入口（同源地址·跨会话可下·用户 2026-07-20）
/** 海报下载入口：已持久（同源）的海报地址直接从画布取（重开的老工程也能下）；本次刚生成还没存的走 posterDl。 */
const posterDlUrl = computed<{ url: string; name: string } | null>(() => {
  const p = project.value.canvas.poster || '';
  if (p && !p.startsWith('blob:') && !p.startsWith('data:')) return { url: p, name: '智能海报.png' };
  return posterDl.value;
});
const posterPrompt = ref(''); // 「智能海报」按钮下方的自定义提示词：填了就完全按它定制背景海报（最高优先·用户需求）；留空＝只按字幕/讲解自动生成

// —— 2.1 能力探测与前端灰显（开发计划二期 2.1·降级先行）——
//   进创作台就探一次「各智能用途是否已配置可用」，如实显示就绪 / 未配置 + 人话指引；探测口径与真调用同源（后端 studioCapabilities），
//   杜绝「探测说能用、真点又报错」。未配置只置灰对应智能功能并给指引——基础剪辑、快捷处理与导出出片一律不受影响、绝不阻塞。
const caps = ref<StudioCapabilities | null>(null);
const capsLoading = ref(false);
const capsErr = ref(''); // 探测失败的如实告知（不阻塞编辑器：拿不到能力矩阵时基础功能照常可用）
// 焦点收敛（用户 2026-07-15「不能一味堆砌功能」）：本页主行动只有一件——先配好「对话推理」，它解锁智能理解＋智能剪辑（识图也由它兼任），正是本页核心。
// 其余进阶用途（字幕 / 配音 / 封面 / 配乐）只收敛成一行安静提示，用到时再配；每个用途的完整指引仍保留在对应徽标的悬浮提示里，绝不平铺成一面墙。
const SECONDARY_KEYS: StudioRoleKey[] = ['asr', 'voice', 'image', 'music'];
const capDialogue = computed(() => (caps.value?.roles || []).find((r) => r.key === 'dialogue') || null);
const capsSecondaryOff = computed(() => (caps.value?.roles || []).filter((r) => SECONDARY_KEYS.includes(r.key) && !r.ready));

/** 探测当前用户创作台可用的智能能力（进台时 + 改了模型配置后手动刷新）。失败只如实记 capsErr、绝不阻塞编辑。 */
async function loadCaps() {
  if (capsLoading.value) return;
  capsLoading.value = true;
  capsErr.value = '';
  try {
    caps.value = await studioCapabilities();
  } catch (e) {
    capsErr.value = e instanceof Error ? e.message : ui('智能能力探测暂时失败——基础剪辑与出片不受影响，稍后可点「刷新」重试。');
  } finally {
    capsLoading.value = false;
  }
}

/** 把录像作为首个片段真载入时间线（视频轨 + clip-0）。分辨率优先用视频元数据的真实像素，其次外部传入，再退默认。
 *  出厂默认（用户 2026-07-21）：录制完自动进剪辑器＝**竖版画布**（2K 竖版·模糊铺满·与「竖屏」开关同一口径）；
 *  摄像头小窗默认**圆形 + 玻璃边框 + 上方居中**（pipTopCenterBox）——都可随时改/摘（非破坏·可撤销）。 */
function buildProject(durationSec: number, srcW?: number, srcH?: number) {
  // T172：把源录像铺成初始时间线是「进台就该有的那一版」，不是用户的改动——与「把存档套进来」同一把尺（applyingOpened），
  //   否则人刚进剪辑器一个字没动，点 ✕ 也要被关闭守卫拦一道。此时 projectId 必为 null（还没存过），
  //   本就轮不到自动保存，故一并压住不损失任何保存能力。
  applyingOpened = true;
  const w0 = srcW || props.videoWidth || 1280;
  const h0 = srcH || props.videoHeight || 720;
  srcDims.value = { w: w0, h: h0 }; // 记住素材真实分辨率，供竖/横/方预设换算
  let p = createStudioProject(w0, h0);
  // 出厂默认竖屏（用户 2026-07-21「录制完自动进入剪辑器的时候，默认是竖屏」）：与点「竖版」+「竖屏」开关同一条换算路
  //   （canvasPresetSize + canvasTierForKindSwitch·竖版默认 2K·模糊铺满与 toggleVertical 一致）；只在新录制进台时铺默认——打开的旧工程按存档原样（不走 buildProject）。
  const dTier = canvasTierForKindSwitch('portrait', 'source', activeCanvasRes.value);
  const dSize = canvasPresetSize('portrait', w0, h0, dTier);
  p = setCanvas(p, dSize.width, dSize.height, 'blur');
  p = applyVideoDefaults(p);
  const t = addTrack(p, 'video');
  p = addClip(t.project, t.trackId, {
    id: 'clip-0',
    materialId: 'rec-0',
    start: 0,
    duration: Math.max(0.1, durationSec),
    inPoint: 0,
    effects: defaultVideoClipEffects(), // 出厂默认挂「锐化增清」（用户 2026-07-19·非破坏效果层·可随时摘）
  });
  // 同时录了摄像头（REQ 4f）→ 再铺**第二条视频轨**（叠加层）：桌面铺满底轨、摄像头作小窗叠上去。
  //   在「首条视频轨＝底轨、其余＝叠加层」约定下它自动成叠加层——与「画中画」按钮/落区新建的叠加轨同一套（同一逻辑只留一处），
  //   进来即可拖动改位/拖四角缩放（REQ 4e）、导出各带原声合成画中画（REQ 4d）。摄像头与桌面同起同停、时长约等，取桌面时长作片段长度（cameraDuration 给了正值就用它）。
  //   出厂默认（用户 2026-07-21）：圆形 + 玻璃边框 + 上方居中（解说头像式小窗·与截图一致）——都可随时改/摘。
  if (props.cameraUrl) {
    const camDur = props.cameraDuration && props.cameraDuration > 0 ? props.cameraDuration : durationSec;
    const ct = addTrack(p, 'video');
    p = addClip(ct.project, ct.trackId, {
      id: 'clip-cam',
      materialId: 'rec-cam',
      start: 0,
      duration: Math.max(0.1, camDur),
      inPoint: 0,
      box: pipTopCenterBox(p.canvas.width, p.canvas.height), // 上方居中 + 像素正方形（配圆形才是正圆）
      effects: defaultVideoClipEffects(), // 摄像头真实拍摄画面同样默认挂「锐化增清」
    });
    p = setClipShape(p, 'clip-cam', 'circle');   // 默认圆形（没手动裁过时预览/导出自动居中方形裁·既有口径救回）
    p = setClipBorder(p, 'clip-cam', 'glass');   // 默认玻璃边框（预览流动发光·导出烧同节奏呼吸刻面玻璃边）
  }
  project.value = p;
  selectOnly('clip-0');
  // 同步「源录像总时长」：录制器没给正时长（MediaRecorder 的 WebM 常自报 Infinity）时，props.videoDuration=0，
  // 此处用探到的真实时长补齐。否则素材库时长显 0:00、且「一键智能剪辑」会误判「缺少时长」而拒跑。
  // clip-0 本就整段铺满源录像（入点 0、时长＝全长），故这里的 durationSec 即源录像真实总时长——单一可信来源就此对齐。
  if (!(activeSrcDur.value > 0)) activeSrcDur.value = Math.max(0.1, durationSec);
  built = true;
  fitTimelineSoon(); // 载入即把整条时间线缩放到正好铺满窗口——再长的录像也一眼看全，不必先手动缩小
  nextTick(() => { applyingOpened = false; }); // 首帧铺完即放行：此后任何一处改动都照常置脏 + 排自动保存（T172）
}

onMounted(() => {
  // 录制器给了正时长就同步建；没给（WebM 常自报 Infinity / 打开本机文件无时长口径）则由 onPreviewMeta 催出真实时长后再建——
  // 两条路都在 buildProject 末尾 fitTimelineSoon，故此处不必再显式 zoomFit（避免在时间线还没建好时空跑一次）。
  if (props.videoDuration > 0) buildProject(props.videoDuration);
  // immediate watch 跑在挂载前（previewEl 还是 null）会漏掉首次装载 → 挂载后立刻补装素材地址，
  // @loadedmetadata 才会触发 onPreviewMeta 用录像真实分辨率建画布（否则画布永远停在 1280×720 默认兜底）。
  applyPreviewSrc(previewMaterialUrl.value);
  void (async () => {
    try {
      const r = await getVideoFormat();
      videoDefaults.value = r.format;
      if (r.format.enabled && built && !projectId.value && !dirty.value) project.value = applyVideoDefaults(project.value);
    } catch { /* 配置读取失败时沿用原剪辑默认 */ }
  })();
  void loadCaps(); // 2.1 进台即探智能能力（灰显 / 诚实指引用）·失败不阻塞编辑
});


/**
 * 视频元数据就绪后建首帧片段——根治「进入剪辑器无法播放刚录的视频」：
 * 拿不到正时长（录制器口径没给、视频又自报 Infinity）时先催出真实时长再 buildProject，保证永远有 clip、播放键永不静默失灵。
 * （同一路也让「打开本机视频文件」能进来就播——文件没有录制器时长口径。）
 */
async function onPreviewMeta() {
  if (built) return;
  const v = previewEl.value;
  const videoDur = v ? v.duration : 0;
  let dur = resolveClipDuration(props.videoDuration, videoDur, 0);
  if (dur <= 0 && v && needDurationPriming(props.videoDuration, videoDur)) {
    const primed = await primeVideoDuration(v);
    try { v.currentTime = 0; } catch { /* 催完把播放头拉回 0（否则停在探末尾的超大值处） */ }
    dur = resolveClipDuration(props.videoDuration, v.duration, primed);
  }
  if (built) return; // 催时长是异步的：期间万一已被别处建好（如 onMounted 迟到），就不重复建
  if (dur > 0) buildProject(dur, v ? v.videoWidth : undefined, v ? v.videoHeight : undefined);
}

const selectedClip = computed(() => {
  if (!selectedClipId.value) return null;
  const loc = findClip(project.value, selectedClipId.value);
  return loc ? loc.clip : null;
});

/** 当前高亮的素材（＝选中片段所引用的那条素材）——素材面板据它给对应卡片加选中态。没选片段＝null。 */
const selectedMaterialId = computed<string | null>(() => selectedClip.value?.materialId ?? null);

/** 点素材卡：选中时间线上第一个引用这条素材的片段（让属性/操作对上）。素材还没被任何片段用到（刚导入、未拖进轨道）时不强选，等拖进轨道再说。 */
function selectMaterial(id: string) {
  for (const t of project.value.tracks) {
    const c = t.clips.find((x) => x.materialId === id);
    if (c) { selectClip(c.id); return; }
  }
}

/** 这条素材能不能删（单一口径·右键菜单显隐、护栏、卡片提示文字都用它）：本次录像 / 摄像头是本工程原始录像不可删，只有库里额外导入 / 生成的素材可删。 */
function materialDeletable(id: string): boolean {
  return id !== 'rec-0' && id !== 'rec-cam' && addedMaterials.value.some((m) => m.id === id);
}

/** 选中段所在轨的类型（字幕段＝'text'）：属性面板据它决定显「字幕文字」还是「素材入点」。 */
const selectedTrackKind = computed<TrackKind | null>(() => {
  if (!selectedClipId.value) return null;
  const loc = findClip(project.value, selectedClipId.value);
  return loc ? loc.track.kind : null;
});

/** 选中片段是否是一张图片（据它引用的素材 kind）——决定属性面板是否显「图生视频」这一项（图片片段独有）。非图片/没选＝false。 */
const selectedIsImage = computed<boolean>(() => {
  const c = selectedClip.value;
  if (!c) return false;
  return findMaterialById(materials.value, c.materialId)?.kind === 'image';
});

/** 某段引用素材的类型（图/视频/音频）——供时间线片段标签把「视频轨上的图片段」显示成「图片」而非「视频」（clipLabel/clipKindLabel 用）。查不到＝undefined（按轨道类型显·零回归）。 */
function clipMaterialKind(clip: Clip): MaterialKind | undefined {
  return findMaterialById(materials.value, clip.materialId)?.kind;
}

/** 预览叠字（带逐句外观·多位并存 + 自由定位/缩放）：按当前播放头取该刻应显示的字幕——档位定位的顶部一句、底部一句可同时并存（每槽只显最优先那句·绝不同位叠团），
 *  拖过位置的自由字幕各占一格都显。把纯核 cue 映成一份预览就绪的样式：字号统一由**有效字号** subtitleEffectivePct 算成内联 font-size（拖四角放大后一行更大·与导出切分/烧录同口径·单一可信来源）；
 *  自由定位的再补 left/top（归一中心×100%）+ translate(-50%,-50%) 把中心钉在该点（与导出 \pos 逐像素同位）。此刻无字幕＝空数组。纯读、零副作用。 */
const activeSubCues = computed(() => {
  return activeSubtitleCuesAt(project.value, playhead.value).map((cue) => {
    const st = cue.style;
    const free = st.x !== undefined && st.y !== undefined; // 拖过位置＝自由定位（各摆各的）；否则走档位槽 top/bottom
    const pct = subtitleEffectivePct(st) / 100; // 有效字号倍率（拖四角有 scale 就用 scale·否则档位 60/80/100/140）——与旧 .se-sub-s-* 逐字节一致（零回归）
    const cssStyle: CSSProperties = { fontSize: `calc(var(--se-sub-unit, 20px) * ${pct})` };
    if (free) {
      // 自由定位：内联覆盖基类的 left:50%/translateX(-50%)，把「归一中心」钉到 (x,y)（与导出 {\an5\pos(x·W,y·H)} 同位·所见即所得）
      cssStyle.left = (st.x! * 100).toFixed(3) + '%';
      cssStyle.top = (st.y! * 100).toFixed(3) + '%';
      cssStyle.right = 'auto';
      cssStyle.bottom = 'auto';
      cssStyle.transform = 'translate(-50%, -50%)';
    }
    return { clipId: cue.clipId, text: cue.text, color: st.color, pos: st.pos, free, cssStyle };
  });
});

/** 选中字幕段的逐句外观（旧工程没设过＝白/底/常规缺省·新建的出厂＝白/底/小字）——右侧「字幕样式」四档（小字/常规/大字/巨大）下拉读它显当前值。非字幕段＝null。 */
const selSubStyle = computed(() => (selectedClip.value ? clipSubtitleStyle(selectedClip.value) : null));

/** 改选中字幕段的某一档外观（颜色/位置/字号·逐句单独调·主流剪辑式所见即所得）：部分改、其余轴不动，落一步可撤销。 */
function setSubStyle(patch: Partial<{ color: SubtitleColor; pos: SubtitlePos; size: SubtitleSize }>) {
  const id = selectedClipId.value;
  if (!id) return;
  commit(setClipSubtitleStyle(project.value, id, patch));
}
/** 把选中字幕段的外观一键套到**全部字幕**（保留「统一设一次」的便利·免逐句点）。 */
function applySubStyleAll() {
  const id = selectedClipId.value;
  if (!id) return;
  commit(applySubtitleStyleToAll(project.value, id));
}
/** 选中的字幕是否被拖成过自由位置 / 自由缩放（有 x/y 或 scale）——右侧据它显「恢复默认位置大小」按钮（没拖过就不摆·保持面板干净）。 */
const selSubIsFree = computed<boolean>(() => {
  const s = selSubStyle.value;
  return !!s && (s.x !== undefined || s.y !== undefined || s.scale !== undefined);
});
/** 把选中字幕恢复默认摆放（去掉在预览里拖出来的自由位置 / 缩放·回到档位定位 + 档位字号）·落一步可撤销。 */
function resetSubTransform() {
  const id = selectedClipId.value;
  if (!id) return;
  commit(resetClipSubtitleTransform(project.value, id));
}

// 整条时间线的「实际时长」＝所有轨道从头到尾最远的片段末端（totalDuration·就是按当前编辑导出成片的真实长度）。
// 用户 2026-07-17：进度条与一切「总时长」口径都必须跟着用户的实际编辑走——把素材剪短 / 删掉片段后，按剪好的实际长度算，
//   绝不再拿初始素材（原录像）的原始时长兜底、把总长钉在原录像上（那会让预览进度条永远填不满、和真正导出的成片对不上）。
//   仅当时间线整条还空着（一段都没有·totalDuration=0）才退回活动源时长，免得标尺塌成 0；只要落了片段，一律以编辑后的实际末端为准（与 sourceDurationSec 同一口径）。
const timelineTotal = computed(() => { const t = totalDuration(project.value); return t > 0 ? t : Math.max(0, activeSrcDur.value || 0); });
// 时间线与「适应」共用右侧留白。小屏上为最后一条刻度和播放头保留读数空间。
function timelinePadding(width: number) {
  return Math.min(240, Math.max(76, Math.round(width * .18)));
}
const timelineViewport = ref(0);
let timelineObserver: ResizeObserver | undefined;
onMounted(() => {
  if (!scrollEl.value || typeof ResizeObserver === 'undefined') return;
  timelineObserver = new ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width);
    if (width > 0 && timelineViewport.value !== width) {
      const fitted = Math.abs(timelineViewport.value - contentWidthPx.value) < 2;
      timelineViewport.value = width;
      if (fitted) zoomFit();
    }
  });
  timelineObserver.observe(scrollEl.value);
});
onBeforeUnmount(() => timelineObserver?.disconnect());
const contentWidthPx = computed(() =>
  Math.max(timelineViewport.value, timeToPx(timelineTotal.value, pxPerSec.value) + timelinePadding(timelineViewport.value))
);

const ruler = computed(() => {
  const total = timelineTotal.value;
  // 步长跟着缩放走（rulerStepSec）：刻度间隔至少 ~120px 才看得清——「适应」后长片缩到几 px/s 时 10 秒一格会糊成一片，
  //   缩得越小步长越大（秒→分→时），再长的片刻度也疏朗可读（用户 2026-07-20「哪怕再长的视频都要一眼能看到全部轨道的素材」）。
  const step = rulerStepSec(pxPerSec.value);
  const marks: number[] = [];
  for (let t = 0; t <= total; t += step) marks.push(Math.round(t * 100) / 100);
  return marks;
});

/** 时间线上还有没有视频片段：全删光时给「撤销可找回」提示（只在已有编辑历史时显示→确系删除、而非刚打开尚未建轨）。 */
const noVideoOnTimeline = computed(() => !project.value.tracks.some((t) => t.kind === 'video' && t.clips.length > 0));

/** 能否导出：与 runExport 用同一把尺子（timelineExportSegments 非空），据此预先禁用「导出」钮、避免点了才弹「没片段」的空点击。 */
const canExport = computed(() => timelineExportSegments(project.value).length > 0);

// 预览舞台的实际渲染高（像素）——由 ResizeObserver 实时量出（见 onMounted）。字幕基准字号据它算（sh/22·所见即所得），
//   舞台随横竖版/窗口大小/全屏变化时自动重量、字幕大小随之自适应。0＝还没量出来（初始/未挂载），stageStyle 退回缺省字号。
const stagePxH = ref(0);
const stageStyle = computed(() => {
  const w = project.value.canvas.width || 16;
  const h = project.value.canvas.height || 9;
  // --se-ar：画布宽高比数值，供全屏时按比例把画面居中铺满屏幕（min(100vw, 100vh×ar) / min(100vh, 100vw÷ar)）用，绝不变形。
  // --se-sub-unit：字幕基准字号＝预览舞台实际渲染高 ÷22（与导出烧字幕 sh/22 同口径·所见即所得）——竖版舞台更高字更大、横版更矮字更小，
  //   切换横竖版字幕大小自动跟着画面变。舞台还没量出高（stagePxH=0）时退回 20px 缺省，绝不把字幕缩没。
  const unit = subtitleBaseFontPx(stagePxH.value);
  // --se-sub-vmargin：底 / 顶槽位字幕离画面对应边的竖直安全区——竖版留 24%（避开手机上下缘系统 UI·2026-07-21 三连上调「再往上挪」）、横版仍 6%（与导出 screencut._subtitle_vmargin_px 同口径·所见即所得）。
  return {
    aspectRatio: `${w} / ${h}`,
    '--se-ar': String(w / h),
    // 贴边字幕也要能抓住四角，外伸量限在画布高度的 2% 内。
    '--se-handle-offset': -Math.min(11, Math.floor(.02 * stagePxH.value)) + 'px',
    '--se-sub-unit': (unit > 0 ? unit : 20).toFixed(2) + 'px',
    '--se-sub-vmargin': subtitleVMarginPct(w, h).toFixed(3) + '%',
  } as CSSProperties;
});

// 画布方向切换（竖/横/方）——预览随画布比例即时变形，导出真按这块画布出片（不是只改预览的半截假功能）。
const CANVAS_KINDS: { key: CanvasKind; label: string }[] = [
  { key: 'source', label: '原始' },
  { key: 'landscape', label: '横版' },
  { key: 'portrait', label: '竖版' },
  { key: 'square', label: '方形' },
];

/** 导出清晰度档（用户 2026-07-18「导出横版竖版的 2K/4K 高清视频」）：横/竖/方画布可选 1080P/2K/4K；「原始」保留源真实分辨率、不吃这档（按钮组不显）。 */
const CANVAS_RES: { key: CanvasResTier; label: string; title: string }[] = [
  { key: '1080', label: '1080P', title: '全高清 1080P（横 1920×1080 / 竖 1080×1920）——发抖音/视频号/小红书通用，文件最小' },
  { key: '2k', label: '2K', title: '2K 超清（横 2560×1440 / 竖 1440×2560）——比 1080P 更锐，2K 屏录屏首选' },
  { key: '4k', label: '4K', title: '4K 超高清（横 3840×2160 / 竖 2160×3840）——最清晰、文件最大；源低于 4K 时属放大到 4K 规格（细节仍是源的底子）' },
];

/** 当前 fit（适应/填满/模糊铺满）——直接读项目画布，撤销/重做能原样回退。老快照无 fit 字段时按「适应」。 */
const canvasFit = computed<CanvasFit>(() => {
  const f = project.value.canvas.fit;
  return f === 'cover' || f === 'blur' ? f : 'contain';
});

/** 当前画布的「智能海报」衬底图地址（没设＝空串·预览据它决定显不显那层背景）。 */
const canvasPoster = computed(() => project.value.canvas.poster || '');
/** 「智能海报」按钮是否可点：要先配好一个生图大模型（与智能封面同一路能力探测·smartCover）。没配即置灰 + 诚实指引。 */
const posterReady = computed(() => !!caps.value?.features.smartCover);

/** 全部清晰度档（高→低比对·撤销/重做后高亮自然跟着回退）。 */
const CANVAS_RES_TIERS: CanvasResTier[] = ['4k', '2k', '1080'];

/** 当前画布方向：拿项目画布真尺寸与各预设（各清晰度档都比一遍）比对得出（从项目派生·撤销/重做后高亮自然跟着回退），认不出＝原始。 */
const activeCanvasKind = computed<CanvasKind>(() => {
  const cw = project.value.canvas.width;
  const ch = project.value.canvas.height;
  for (const k of ['landscape', 'portrait', 'square'] as CanvasKind[]) {
    for (const tier of CANVAS_RES_TIERS) {
      const s = canvasPresetSize(k, srcDims.value.w, srcDims.value.h, tier);
      if (s.width === cw && s.height === ch) return k;
    }
  }
  return 'source';
});

/** 当前清晰度档（横/竖/方画布时有效）：拿项目画布真尺寸比对得出；「原始」画布返回缺省 1080（按钮组本就不显）。 */
const activeCanvasRes = computed<CanvasResTier>(() => {
  const k = activeCanvasKind.value;
  if (k === 'source') return '1080';
  const cw = project.value.canvas.width;
  const ch = project.value.canvas.height;
  for (const tier of CANVAS_RES_TIERS) {
    const s = canvasPresetSize(k, srcDims.value.w, srcDims.value.h, tier);
    if (s.width === cw && s.height === ch) return tier;
  }
  return '1080';
});

/**
 * —— 预览「所见即所得」实时呈现（用户 2026-07-16：所有快捷处理/已挂效果/编辑都要能在预览播放时实时看到，否则用户不知是否生效、生效后什么样）——
 *   把挂在当前播放头处片段上的效果、以及整片输出效果，在中间预览里实时近似画出来，让用户一眼看出「挂了、大概长这样」。
 *   预览是**近似所见**：真正的像素级处理仍在导出时由引擎逐段套 ffmpeg 滤镜一次性烧进成片——这里只求所见即所得地反映「生效了、效果朝哪个方向」。
 *   诚实边界：能忠实近似的先做（淡入淡出 / 进度条 / 美化衬底 / 锐化增清）；去黑边（需逐帧探边）、清理杂音（音频降噪）在浏览器里无法忠实预览，绝不画假效果糊弄。
 */
/** 当前播放头处的视频片段（读它挂了哪些效果）——与 activeClipMuted 同一取法（sourceTimeAt 命中的即当前视频段）。 */
const activeFxClip = computed<Clip | null>(() => sourceTimeAt(project.value, playhead.value)?.clip ?? null);

/**
 * 底轨（主视频）也能像画中画一样拖动缩放（W6）—— 当前播放头处底轨这一段是否已被拖成「画中画小窗」（设过显式框）：
 *   底轨预览 <video> 显示的就是 activeFxClip 那段素材；它落在第一条视频轨（底轨）且设过框时→ 按框绝对定位、四周留黑（与导出/引擎口径一致·所见即所得）。
 *   没设框（绝大多数工程）→ false·照旧按装框方式铺满整块画布（零回归）。底轨有空档、此刻 <video> 其实在显某条叠加层素材时→ false（那由 activeOverlays 自己按框画·底轨 <video> 不掺和）。
 */
const baseClipBoxedNow = computed<boolean>(() =>
  !!activeFxClip.value && isBaseVideoClip(project.value, activeFxClip.value.id) && hasExplicitClipBox(activeFxClip.value));

/** 某片段所用素材的原始像素宽高（供「按原始比例摆放/恢复原始比例」用）：优先读素材登记的 width/height；底轨主视频素材没登记尺寸时退回整片真实分辨率 srcDims（最可靠）。探不到→0/0。 */
function clipMatWH(clip: Clip): { w: number; h: number } {
  const m = findMaterialById(materials.value, clip.materialId);
  let w = m?.width || 0, h = m?.height || 0;
  if ((!(w > 0) || !(h > 0)) && isBaseVideoClip(project.value, clip.id)) { w = srcDims.value.w; h = srcDims.value.h; }
  return { w, h };
}

/**
 * 某视频片段此刻在预览里「实际占的那只归一框」＝拖拽把手该罩住、拖动缩放该从之起算的框（单一可信来源·把手/起拖同读这里）：
 *   显式设过框（画中画、或已被拖过的底轨）→ 就是它自己的框（resolveClipBox）；
 *   底轨主视频**没拖过**→ 不再用「铺满画布」，改用**按素材原始比例居中的信箱框 baseFitBox**——把手正好罩住可视画面（横版录屏在竖版画布里就罩住中间那条），
 *     且从这只「框比例＝素材比例」的框起拖，默认平移/缩放都不变形（用户 2026-07-17）。
 *   画中画没显式框（罕见·新叠加都带 pipDefaultBox）→ 退缺省小窗。纯读不改。
 */
function effectiveClipBox(clip: Clip): OverlayBox {
  if (hasExplicitClipBox(clip)) return resolveClipBox(project.value, clip);
  if (isBaseVideoClip(project.value, clip.id)) {
    const { w, h } = clipMatWH(clip);
    return baseFitBox(w, h, project.value.canvas.width, project.value.canvas.height);
  }
  return resolveClipBox(project.value, clip);
}

/**
 * 底轨（主视频）拖拽把手（W6·主流剪辑式：主视频也能像画中画一样在预览里直接拖动改位、拖四角缩放）：
 *   用户 2026-07-17：**不再要求先在时间线选中**——只要播放头处底轨有活跃片段就常驻这层把手（像画中画那样：把手本体随时可抓拖，四角把手只在选中后冒出来），
 *   这样在预览里直接按住主视频就能拖、就能缩，竖版放横版录屏时也一样（把手罩在 effectiveClipBox＝可视信箱框上，不是整块画布）。
 *   把手罩住的是「画面实际占的那只框」：没拖过＝按原始比例的居中信箱框（横版录屏在竖版画布里＝中间那条）；拖过＝它自己的框。信箱四周的黑边仍留给舞台「点空白＝播放/暂停」。
 *   selected＝这段是否正被选中（据它决定描边＋四角把手显不显）。boxStyle＝绝对定位。拖拽/缩放复用与画中画同一套 beginBoxDrag/setClipBox（同一处写回·所见即所得）。null＝底轨此刻无活跃片段。
 */
const activeBaseHandle = computed<{ id: string; boxStyle: CSSProperties; selected: boolean } | null>(() => {
  const c = activeFxClip.value;
  if (!c || !isBaseVideoClip(project.value, c.id)) return null;
  const b = effectiveClipBox(c);
  return {
    id: c.id,
    selected: selectedClipId.value === c.id,
    boxStyle: {
      left: (b.x * 100).toFixed(3) + '%',
      top: (b.y * 100).toFixed(3) + '%',
      width: (b.w * 100).toFixed(3) + '%',
      height: (b.h * 100).toFixed(3) + '%',
    } as CSSProperties,
  };
});

/**
 * 淡入淡出遮罩不透明度（0＝全亮不挡·1＝全黑）：与引擎口径一致——淡窗 d＝clamp(0.1..0.6, 片段时长/3)，
 *   片头 [0,d] 从黑淡入、片尾 [时长-d,时长] 淡出到黑；没挂 fade 或不在窗口内一律 0（不挡画面）。
 */
const previewFadeOpacity = computed<number>(() => {
  const c = activeFxClip.value;
  if (!c || !hasClipEffect(c, 'fade') || !(c.duration > 0)) return 0;
  const d = Math.max(0.1, Math.min(0.6, c.duration / 3));
  const local = playhead.value - c.start;
  if (local < 0 || local > c.duration) return 0;
  if (local < d) return Math.max(0, Math.min(1, 1 - local / d));
  if (local > c.duration - d) return Math.max(0, Math.min(1, 1 - (c.duration - local) / d));
  return 0;
});

/** 进度条填充比例（-1＝不显示·0..1＝已播占比）：整片勾了进度条→按整条时间线进度；否则当前片段挂了→按这段内进度。 */
const previewProgress = computed<number>(() => {
  if (hasOutputEffect(project.value, 'progress')) {
    const tot = timelineTotal.value;
    return tot > 0 ? Math.max(0, Math.min(1, playhead.value / tot)) : 0;
  }
  const c = activeFxClip.value;
  if (c && hasClipEffect(c, 'progress') && c.duration > 0) {
    return Math.max(0, Math.min(1, (playhead.value - c.start) / c.duration));
  }
  return -1;
});

/** 是否呈现「美化衬底」（整片勾了·或当前片段挂了）：画面等比缩进柔和深蓝紫衬底、四周露边。 */
const previewBeautify = computed<boolean>(() => hasOutputEffect(project.value, 'beautify') || (!!activeFxClip.value && hasClipEffect(activeFxClip.value, 'beautify')));

/** 是否呈现「锐化增清」（当前片段挂了）：预览用 SVG 卷积核近似（真锐化仍在导出时由引擎 unsharp 烧进成片）。 */
const previewSharpen = computed<boolean>(() => !!activeFxClip.value && hasClipEffect(activeFxClip.value, 'sharpen'));

/**
 * 「定格结尾」预览提示的多停秒数（0＝此刻不提示）：播放头扫到挂了定格的片段、且已进到片尾窗口（最后 1.5 秒·短片则整段）时，返回该段的定格秒数。
 *   定格是**时间类**效果——把尾帧多停 N 秒、不改任何一帧的画面像素。时间线 footprint 里没有那 N 秒可放（放了反而与刻度/字幕对不上），
 *   故忠实做法＝正播到片尾时即时打出「尾帧将多停 N 秒」的提示，让用户一眼知道这段结尾会定格、停多久（导出时引擎逐段真烧）；绝不在预览里假装停顿糊弄。
 *   停多久读的是 clipFreezeHold——与导出逐段烧的**同一处**口径，绝不各算各的。
 */
const previewFreezeHold = computed<number>(() => {
  const c = activeFxClip.value;
  if (!c || !(c.duration > 0)) return 0;
  const hold = clipFreezeHold(c);
  if (hold <= 0) return 0;
  const local = playhead.value - c.start;
  const win = Math.min(1.5, c.duration); // 片尾窗口：最后 1.5 秒（短片则整段）内才提示——正播到结尾时自然浮现
  return local >= c.duration - win - 1e-6 ? hold : 0;
});

/**
 * 是否呈现「来回循环」预览提示：播放头扫到挂了来回循环的片段就为真——这段导出时会正放接倒放（时长翻倍、自动静音）。
 *   来回循环也是**时间类**效果，且倒放在浏览器里无法忠实回放（逐帧倒 seek 会卡顿、失帧、忽快忽慢），
 *   故忠实做法＝这段播放时即时打出「正放接倒放」的提示、并让预览这段随导出一起静音（见 activeClipMuted），而不是假装倒放糊弄；导出时引擎把正放帧接倒放帧真拼进成片。
 *   是否来回读的是 clipHasBoomerang——与导出逐段烧的**同一处**口径。
 */
const previewBoomerang = computed<boolean>(() => !!activeFxClip.value && clipHasBoomerang(activeFxClip.value));

/** 把定格秒数显示成人话：整秒去掉小数（2 秒），带零头留一位（1.5 秒）。 */
// fmtHold（定格秒数格式化）拆到 utils/studioformat（纯函数·可独立单测）。

/** 美化衬底对画面的等比缩进（引擎口径：边距约短边 6%，故内容缩到约 0.88）——预览的前景画面与淡入淡出遮罩共用同一变换，二者叠加时对齐。 */
const previewContentTransform = computed<string>(() => (previewBeautify.value ? 'scale(0.88)' : ''));

// —— 去黑边预览（所见即所得·用户 2026-07-23「导出与预览不一致」补齐）：此前只有导出端裁黑边、预览不裁——
//   开了「去黑边」导出和预览两个样。这里按素材抽一帧扫四边近黑行/列（与引擎 cropdetect 阈值 24 同口径），
//   检出后把前景视频按裁后区域等比放大（预览近似·真裁仍在导出由引擎 cropdetect+crop 完成）。
const deblackCrop = ref<{ l: number; t: number; r: number; b: number } | null>(null);
const deblackCropCache = new Map<string, { l: number; t: number; r: number; b: number } | null>();
/** 抽一帧扫黑边（≈1 秒处·缩小到 160 宽提速）：四边连续近黑行/列各自最多收 25%（与引擎 cropdetect=24:16 同阈值）。 */

/** 预览前景 <video> 样式：装框随 fit（填满＝cover / 适应·模糊铺满＝contain）＋叠加当前生效的画面效果（锐化＝SVG 卷积、美化＝等比缩进、去黑边＝按裁后区域等比放大）——与导出口径一致（所见即所得）。
 *   底轨被拖成画中画小窗时（baseClipBoxedNow·W6）：<video> 仍铺满舞台占位（不脱离文档流·保住舞台自身尺寸不塌），靠 transform 把它缩放平移到框内、objectFit:fill 拉伸填满框，
 *   框外自然露出舞台黑底——与引擎 scale=bw:bh,pad=color=black 一字对齐（所见即所得）。此时框定位优先，美化的等比缩进让位（导出仍由引擎逐段真烧·预览只是近似）。 */
const previewVideoStyle = computed<CSSProperties>(() => {
  const st: CSSProperties = { objectFit: canvasFit.value === 'cover' ? 'cover' : 'contain' };
  if (previewSharpen.value) st.filter = 'url(#se-sharpen)';
  let tf = previewContentTransform.value;
  if (deblackCrop.value) { // 去黑边：clip-path 裁掉黑边 + 按导出口径**等比**重归一（导出 crop 后 contain 重归一·绝不拉伸变形）
    const c = deblackCrop.value;
    const cw = project.value.canvas.width, ch = project.value.canvas.height;
    const sw = srcDims.value.w || cw, sh = srcDims.value.h || ch;
    const pre = Math.min(cw / sw, ch / sh); // 裁前装框比（contain）
    const post = Math.min(cw / (sw * Math.max(0.5, 1 - c.l - c.r)), ch / (sh * Math.max(0.5, 1 - c.t - c.b))); // 裁后重归一比
    const factor = pre > 0 ? post / pre : 1; // 等比放大系数（与引擎 crop→contain 逐帧一致）
    st.clipPath = `inset(${(c.t * 100).toFixed(2)}% ${(c.r * 100).toFixed(2)}% ${(c.b * 100).toFixed(2)}% ${(c.l * 100).toFixed(2)}%)`;
    if (Math.abs(factor - 1) > 1e-3) tf = `${tf ? tf + ' ' : ''}scale(${factor.toFixed(4)})`;
  }
  if (tf) st.transform = tf;
  if (baseClipBoxedNow.value && activeFxClip.value) {
    const b = resolveClipBox(project.value, activeFxClip.value); // 该段画面框（0..1 归一）——与导出/引擎同一处口径
    st.objectFit = 'fill'; // 拉伸填满框（自由拉伸盒·和画中画同款），非等比
    st.transformOrigin = '0 0';
    // 先 scale(w,h) 把铺满舞台的画面缩到框大小、再 translate(x,y) 平移到框左上角（translate 的百分比按 <video> 原始满舞台尺寸算＝x*画布宽/y*画布高，恰好落到框位置）。
    st.transform = `translate(${(b.x * 100).toFixed(3)}%, ${(b.y * 100).toFixed(3)}%) scale(${b.w.toFixed(5)}, ${b.h.toFixed(5)})`;
  }
  return st;
});

/**
 * 预览实际倍速＝手动预览倍速 × 当前播放头所在片段的「变速」倍率——挂了变速的片段，预览播放到这段就按该倍率快 / 慢放（所见即所得）。
 *   为何只调 playbackRate、不改「播放头→取帧」的映射：片段在时间线上占用的是**源时长** footprint，playbackRate=r 时素材以 r 倍速前进、
 *   播放头也以 r 倍速扫过这段 footprint，恰好用「footprint ÷ r」的墙上时间放完＝这段导出成片的真实时长，节奏与导出逐段 setpts 完全对齐。
 *   定格结尾 / 来回循环会**在 footprint 之外**再加输出时长（多停 2 秒 / 正放接倒放翻倍），时间线 footprint 装不下，故那两类预览另需坐标建模、暂不在此。
 */
const previewPlaybackRate = computed<number>(() => previewRate.value * (activeFxClip.value ? clipSpeedRate(activeFxClip.value) : 1));

/** 把预览实际倍速实时贴到前景 <video>：播放头切到不同变速的片段、或手动改了预览倍速，预览播放速度立刻跟上（所见即所得）。 */
watch(previewPlaybackRate, (r) => { const v = curVideo(); if (v) v.playbackRate = r; });

/** 是否显示预览背景模糊层：仅「模糊铺满」档，且素材还在（源丢了不放视频）。底轨此刻被拖成画中画小窗时（W6）不铺模糊——框外一律留黑（与引擎 pad=color=black 一致·所见即所得）。 */
const showBlurBg = computed<boolean>(() => canvasFit.value === 'blur' && !sourceMissing.value && !baseClipBoxedNow.value);

/** 切画布方向：按素材真实尺寸算出目标画布，保留当前 fit，走 commit（可撤销·单一可信来源）。 */
function pickCanvasKind(kind: CanvasKind) {
  // 清晰度档：真切到竖版→默认 2K（1440×2560·用户 2026-07-20）；其余沿用当前档（2K 横版切 2K 方形·体验连贯）；「原始」不吃清晰度档。
  const tier = canvasTierForKindSwitch(kind, activeCanvasKind.value, activeCanvasRes.value);
  const s = canvasPresetSize(kind, srcDims.value.w, srcDims.value.h, tier);
  commit(setCanvas(project.value, s.width, s.height, canvasFit.value));
}

/** 切导出清晰度档（1080P/2K/4K·用户 2026-07-18）：只对横/竖/方画布有效（「原始」保留源真实分辨率·不吃这档）；尺寸变、装框方式不动，走 commit（可撤销/随工程存下）。 */
function pickCanvasRes(tier: CanvasResTier) {
  const k = activeCanvasKind.value;
  if (k === 'source') return; // 原始画布按源真实尺寸导出·清晰度档不适用
  const s = canvasPresetSize(k, srcDims.value.w, srcDims.value.h, tier);
  commit(setCanvas(project.value, s.width, s.height, canvasFit.value));
}

/** 切装框方式（适应/填满）：画布尺寸不动、只换 fit，走 commit（可撤销）。 */
function pickCanvasFit(fit: CanvasFit) {
  commit(setCanvas(project.value, project.value.canvas.width, project.value.canvas.height, fit));
}

/** 预览是否已切成竖屏（画布＝9:16 竖版）——决定「竖屏」按钮是否高亮「已开」。从项目画布派生·撤销/重做后自然回退。 */
const verticalOn = computed<boolean>(() => activeCanvasKind.value === 'portrait');
/**
 * 「竖屏」一键切换：不是另出文件，而是把这块画布在「9:16 竖版 + 模糊铺满」与「横版（保留当前装框方式）」之间来回切——
 * 预览即时变成竖版、可继续在线剪辑、导出真按这块画布出片（与左侧属性面板改画布同一套·单一可信来源）。走 commit＝可撤销 / 重做、随工程存下重开不丢。
 */
function toggleVertical() {
  if (verticalOn.value) {
    const s = canvasPresetSize('landscape', srcDims.value.w, srcDims.value.h, activeCanvasRes.value); // 切回横版沿用当前档（体验连贯）
    commit(setCanvas(project.value, s.width, s.height, canvasFit.value));
  } else {
    // 切竖屏默认 2K（1440×2560·用户 2026-07-20·与取向按钮组同一口径 canvasTierForKindSwitch）
    const tier = canvasTierForKindSwitch('portrait', activeCanvasKind.value, activeCanvasRes.value);
    const s = canvasPresetSize('portrait', srcDims.value.w, srcDims.value.h, tier);
    commit(setCanvas(project.value, s.width, s.height, 'blur'));
  }
}

const canSplit = computed(() => {
  const t = playhead.value;
  for (const tr of project.value.tracks) {
    for (const c of tr.clips) if (t > c.start && t < c.start + c.duration) return true;
  }
  return false;
});

/** 秒→时间线像素（随缩放现算）。 */
function px(t: number): number {
  return timeToPx(t, pxPerSec.value);
}


/** 「导出成片」：按当前时间线导出。算段→取各源字节→按「有无叠加层/多素材」分流打后端（单素材 studio-timeline-export·多素材 -multi·画中画 -composite）→拿回同源 URL 可下载。 */
async function runExport() {
  if (exporting.value) return;
  exportErr.value = '';
  exportUrl.value = '';
  exportBytes.value = 0;
  // 先算画中画合成计划（单一可信来源）：第一条视频轨当底轨、其余视频轨当叠加层（画中画）、独立音频轨当配音/配乐（只混声不出画）。
  //   有叠加层（overlays 非空）或有独立音频轨（audios 非空·如字幕一键配音）→走画中画合成路（底轨顺拼 + 叠加层逐层叠 + 配音混入音轨）；都没有→回落到多素材/单素材路（与既有逐字节一致·零回归）。
  const comp = timelineExportPlanComposite(project.value);
  // 智能海报背景：仅「装框(contain)」时画面四周才有留白供海报透出（cover/blur 铺满整块画布·海报无处可露→不烧、省一路转码）。有海报要烧→也走合成路（把海报字节垫到底层）。
  const posterUrl = canvasFit.value === 'contain' && project.value.canvas.poster ? project.value.canvas.poster : '';
  // 底轨被拖成画中画小窗（W6·段带第 5 位画面框）→必走合成路：底轨要按框缩放、框外铺黑（多素材拼接路不带框、会丢框），故有一段带框就走合成（框在 comp.segments 里随段带过·所见即所得跨导出对齐）。
  const baseBoxed = comp.segments.some((s) => s.length >= 5);
  // 底轨含静图片段（智能封面·用户 2026-07-20）→必走合成路：静图要 -loop 1 -t 循环成定长视频流（多素材拼接路不带 imageSources·会把图读成一帧就断），
  //   合成路把静态图下标一并交后端/引擎（imageSourcesOf 已含底轨图源·引擎按底轨段长循环·零回归全按视频）。
  const baseHasImage = comp.segments.some((s) => findMaterialById(materials.value, comp.materialIds[Number(s[0])])?.kind === 'image');
  const composite = comp.overlays.length > 0 || comp.audios.length > 0 || !!posterUrl || baseBoxed || baseHasImage;
  // 底轨段清单：合成路用 comp（materialIds 含叠加层/音频素材）；非合成路用 timelineExportPlanMulti（与既有一致）。二者底轨同为第一条视频轨，故段清单口径一致。
  const plan = composite ? { materialIds: comp.materialIds, segments: comp.segments } : timelineExportPlanMulti(project.value);
  if (plan.segments.length === 0) {
    exportErr.value = composite
      ? ui('导出需要底轨（第一条视频轨）有画面垫底——先在第一条视频轨上保留至少一段画面，再导出。')
      : ui('时间线上还没有可导出的视频片段——先在时间线上保留至少一段再导出。');
    return;
  }
  // 合成路一定多素材（底轨 + 叠加层至少两处画面·各源尺寸不一必给画布归一）；非合成路按 materialIds 数定单/多（<=1 单素材直传·零回归）。
  const multi = composite || plan.materialIds.length >= 2;
  // 解析用到的每条素材的可取字节地址（多素材按 materialIds 顺序逐条；单素材就取当前源）。任一缺地址＝那条源没随工程存下·如实拦、绝不产半截假片。
  const srcUrls = multi
    ? plan.materialIds.map((id) => resolveMaterialUrl(materials.value, id, activeSrcUrl.value))
    : [activeSrcUrl.value];
  const missingAt = srcUrls.findIndex((u) => !u);
  if (missingAt >= 0) {
    exportErr.value = multi
      ? ui('第 {0} 条素材没有保存原始视频，画面无法导出；换回该素材的原始视频后再导出。', [missingAt + 1])
      : ui('这份工程没有保存原始视频，画面无法导出；时间线结构还在，换回原始视频后再导。');
    return;
  }
  // 字幕/整片效果——单素材、多素材两路共用（先备好）。
  //   字幕轨按「导出压缩后时间」重映射（跨空档/多片段/裁段都对得上画面）→后端硬烧进成片。每句 cue 自带逐句外观（颜色/位置/字号·非默认才带）。
  const cues = exportSubtitleCues(project.value);
  // 整片默认外观（cueStyle）：作为没带逐句 style 的那些句的底色；默认白字底部＝不带也一样。逐句样式在每句 cue 上，二者分层叠加。
  const cueStyle = cues.length ? { color: subColor.value, position: subPos.value } : undefined;
  // 整片输出效果（加进度条 / 美化衬底）：项目级开关·导出时对拼好的整条成片套一遍（先衬底后进度条·再烧字幕，故字幕永远在最上层不被缩）。没开就不带·零回归。
  const outputEffects = outputEffectList(project.value);
  exporting.value = true;
  exportStage.value = ui('准备导出…');
  exportSnapshotNote.value = '';
  // ★S-04 快照口径标记：撤销栈深 + 项目串长（导出是「点那一刻」的快照，导出中改动不进本次成片）。
  const revAtStart = `${past.value.length}|${JSON.stringify(project.value).length}`;
  try {
    // 取各源原始字节（录像＝同源 /api URL，本机文件＝blob: URL，都可直接 fetch 回读·组件自给自足不惊动父组件）
    const blobs: Blob[] = [];
    for (const u of srcUrls) {
      const resp = await fetch(u as string);
      blobs.push(await resp.blob());
    }
    let result: StudioTimelineExportResult;
    if (composite) {
      // —— 画中画合成路 ——：第一条视频轨顺拼成底轨，其余视频轨逐层叠成画中画（叠加层），独立音频轨（字幕配音/配乐）混进成片音轨。各源尺寸不一→必给画布归一。
      //   底轨段、叠加层、音频轨共用同一份素材（materialIds 顺序＝blobs 顺序·segments 的素材序号与 overlays/audios 的 source 都索引它）。叠加框缺省右上角小窗，之后可在预览里拖动改位、拖四角缩放（REQ 4e·已接通）。
      // 静态图源下标（字幕一键配图落成的图片素材·索引与 comp.materialIds/blobs 顺序一一对应）：图无「时长」，交后端 -loop 1 -t 循环成视频流当画中画叠上（没有配图＝空·零回归全按视频）。
      const imageSources = imageSourcesOf(comp.materialIds, materials.value);
      // 智能海报背景：把它的字节追加到所有素材字节**之后**（它不是时间线素材·单独垫在整片最底层），下标＝posterSource 交后端/引擎垫到每段黑边留白处透出。
      //   只在 contain 装框时才有 posterUrl（见上）；读不到海报字节就跳过、成片照出（四周留白回到黑边）——绝不因背景图失败而整条导出失败。
      let posterSource: number | undefined;
      if (posterUrl) {
        try {
          const presp = await fetch(posterUrl);
          const pblob = await presp.blob();
          posterSource = blobs.length; // 排在所有素材之后
          blobs.push(pblob);
        } catch { /* 海报字节读不到→跳过·不影响成片主体 */ }
      }
      result = await studioTimelineExportComposite(blobs, {
        exts: blobs.map((b) => extFromBlob(b)),
        segments: comp.segments as StudioExportSegMulti[],
        overlays: comp.overlays,
        audios: comp.audios.length ? comp.audios : undefined, // 字幕一键配音/配乐等独立音频轨·各自延迟到出现时刻后混入成片音轨（缺则不带·零回归）
        imageSources: imageSources.length ? imageSources : undefined, // 字幕一键配图落成的静态图源·交后端循环成定长视频流叠上（缺则不带·零回归全按视频）
        posterSource, // 智能海报背景下标（无海报＝undefined·API 层不带·零回归）
        leadGapS: comp.leadGapS || undefined, // 底轨开头空档（封面全轨后移 1 秒）·交引擎补黑场段（缺则不带·零回归）
        canvas: { width: project.value.canvas.width, height: project.value.canvas.height, fit: canvasFit.value },
        cues: cues.length ? cues : undefined,
        cueStyle,
        outputEffects,
        onStatus: (t) => { exportStage.value = t; },
      });
    } else if (multi) {
      // —— 多素材拼接路 ——：各源字节按 materialIds 顺序拼接交后端切成 N 段。多素材必给画布（各源尺寸不一·先归一到同一张画布才拼得齐）。
      //   诚实边界：只做顺序拼接（画中画/多轨叠放属后续叠层合成）；不做去黑边（逐素材各异·不一刀切错）。
      result = await studioTimelineExportMulti(blobs, {
        exts: blobs.map((b) => extFromBlob(b)),
        // 段形状 [取自第几个素材, 起, 止, 效果?]——直接就是计划里的段（同一逻辑只留一处·无需再转换）。
        segments: plan.segments as StudioExportSegMulti[],
        canvas: { width: project.value.canvas.width, height: project.value.canvas.height, fit: canvasFit.value },
        cues: cues.length ? cues : undefined,
        cueStyle,
        outputEffects,
        onStatus: (t) => { exportStage.value = t; },
      });
    } else {
      // —— 单素材直传路（就一条源·与 v1 逐字节一致·零回归）——
      const segs = timelineExportSegments(project.value);
      // 切了竖/横/方才把目标画布带给后端（原始＝按素材原尺寸导出·零多余转码）。导出真按画布出片，不是只改预览。
      const canvas = activeCanvasKind.value === 'source'
        ? undefined
        : { width: project.value.canvas.width, height: project.value.canvas.height, fit: canvasFit.value };
      result = await studioTimelineExport(blobs[0], {
        ext: extFromBlob(blobs[0]),
        // 段带上片段挂的效果链（主流剪辑式非破坏叠加）：有效果＝三元 [s,e,effects]、无效果＝二元 [s,e]（与 v1 形状一字不差·向后兼容）。引擎逐段套 seg_effect_filters 烧进成片。
        segments: segs.map((s) => (s.effects && s.effects.length ? [s.start, s.end, s.effects] : [s.start, s.end]) as StudioExportSeg),
        canvas,
        cues: cues.length ? cues : undefined,
        cueStyle,
        outputEffects,
        // 去黑边：项目级开关·导出时自动探测源四周纯黑边、在装画布之前裁掉（没开＝false 不带·零回归；源本身没黑边则照常导出、报表如实标注）。仅单素材路支持。
        deblack: autoDeblack.value,
        onStatus: (t) => { exportStage.value = t; },
      });
    }
    exportUrl.value = result.url;
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    exportName.value = `时间线成片-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.mp4`;
    exportBytes.value = result.bytes || 0;
    // ★S-04：导出期间时间线被碰过 → 如实标注这份成片是「开始那一刻」的快照（别让「按当前时间线导出」被误读成带上了新改动）
    exportSnapshotNote.value = `${past.value.length}|${JSON.stringify(project.value).length}` !== revAtStart
      ? ui('这份成片按导出开始那一刻的时间线制作——导出期间你的改动没进这份成片，再点一次导出即带上。')
      : '';
  } catch (e) {
    exportErr.value = (e as Error).message || ui('导出成片失败，请稍后重试');
  } finally {
    exporting.value = false;
    exportStage.value = '';
  }
}

/** 时长（秒）：与 timelineTotal 完全同一口径（优先时间线实际总长·空时间线退活动源时长·单一可信来源）。GIF/概览图等对时长有档位判断时用它。 */
function sourceDurationSec(): number {
  return timelineTotal.value;
}
const GIF_MAX_MS = 60000; // GIF 只对短录屏开放（与结果页同口径）：超 60 秒的 GIF 体积会大到没法「贴哪都能播」
const canGif = computed(() => { const d = sourceDurationSec(); return d > 0 && d <= GIF_MAX_MS / 1000; });

/**
 * 快捷处理统一跑法：取整段原录像字节（fetch(activeSrcUrl)→blob，同源/blob: URL 皆可回读·组件自给自足不惊动父组件）
 * → 调对应 studioXxx（status 实时上屏）→ 成功把产物压进 opResults 顶部、失败如实报错。任一在跑期间其余键禁用（opBusy 串）。
 */
async function runQuickOp(
  name: string,
  label: string,
  kind: QuickOpKind,
  call: (blob: Blob, ext: string, onStatus: (t: string) => void) => Promise<{ url: string; bytes?: number }>,
  dlName: string,
  note = '',
) {
  if (opBusy.value) return;
  if (!activeSrcUrl.value) {
    opErr.value = ui('这份工程没有保存原始视频，这类处理无从下手；换回原始视频后再用。');
    return;
  }
  opBusy.value = name;
  opErr.value = '';
  opStage.value = ui('准备中…');
  try {
    const resp = await fetch(activeSrcUrl.value);
    const blob = await resp.blob();
    const r = await call(blob, extFromBlob(blob), (t) => { opStage.value = t; });
    const sizeMB = typeof r.bytes === 'number' ? Math.round((r.bytes / 1024 / 1024) * 10) / 10 : 0;
    opResults.value.unshift({ key: name + '-' + Date.now(), label, kind, url: r.url, dlName, sizeMB, note });
  } catch (e) {
    opErr.value = (e as Error).message || (label + ui('未成功，请稍后重试'));
  } finally {
    opBusy.value = '';
    opStage.value = '';
  }
}


/** 「转成 MP4」：整段原录像原样重编码成通吃各端的 MP4（不剪辑、不改内容）。 */
function doTranscode() {
  runQuickOp('transcode', ui('转成 MP4'), 'video',
    (blob, ext, onStatus) => studioTranscode(blob, { ext, onStatus }),
    opDlName('MP4', 'mp4'), ui('整段原录像原样转成通用 MP4（可放 PPT / 发微信 / 老播放器直接播）。'));
}
/** 「转成 GIF」：整段短录屏降帧+缩宽转成到处能自动循环播放的动图。 */
function doGif() {
  runQuickOp('gif', ui('转成 GIF'), 'image',
    (blob, ext, onStatus) => studioGif(blob, { ext, onStatus }),
    opDlName('动图', 'gif'), ui('整段原录像转成自动循环的 GIF 动图（贴聊天 / 文档 / 工单即播）。'));
}
/** 「压缩变小」：整段原录像缩到 ≤1280 宽 + 提高压缩率重编码成小得多的 MP4。 */
function doCompress() {
  runQuickOp('compress', ui('压缩变小'), 'video',
    (blob, ext, onStatus) => studioCompress(blob, { ext, onStatus }),
    opDlName('压缩', 'mp4'), ui('整段原录像压小（发微信 / 邮件 / 上传更省事）；和「转成 MP4」不同——这条专为文件太大而生。'));
}
/** 「视频概览图」：整段原录像等距抽 9 帧拼成 3×3 缩略图墙，一眼看全讲了啥。 */
function doStoryboard() {
  runQuickOp('storyboard', ui('视频概览图'), 'image',
    (blob, ext, onStatus) => studioStoryboard(blob, { ext, onStatus }),
    opDlName('概览图', 'png'), ui('整段原录像抽 9 帧拼成九宫格总览（贴文档 / 汇报当目录页）。'));
}
/** 「截取封面图」：在播放头当前所在的「源时刻」截一张原生分辨率静帧 PNG。 */
function doCoverFrame() {
  const hit = sourceTimeAt(project.value, playhead.value);
  const atSec = hit ? hit.sourceTime : Math.max(0, playhead.value); // 播放头对应到原录像的真实秒（单轨即 currentTime）
  runQuickOp('frame', ui('截取封面图'), 'image',
    (blob, ext, onStatus) => studioGrabFrame(blob, { atSec, ext, onStatus }),
    opDlName('封面图', 'png'), ui('在原录像第 {0} 秒处截一张原生分辨率封面图（拖播放头选帧）。', [atSec.toFixed(1)]));
}

// —— 增强美化族（E·第二批）：多数仍作用于整段原录像本体、产出仍是一段视频，同复用 api/studio.ts 现成函数 ——
// 「首尾淡入淡出」已改成主流剪辑式可叠加片段效果（挂到时间线选中片段·画面+声音一起淡·导出时逐段烧进成片）——见下方 toggleSelEffect('fade') / canVisualFx。
// 「加进度条 / 美化衬底」已改成主流剪辑式可叠加的<b>整片输出效果</b>（项目级·点亮就一直挂着·导出时对剪好的整条成片整体套一遍·不再各自出文件）——见下方 hasOutEffect / toggleOutEffect。
/** 整条成片是否已挂某类整片输出效果（按钮高亮「已开」）。项目级——与选中哪一段无关。 */
function hasOutEffect(type: OutputEffectType): boolean {
  return hasOutputEffect(project.value, type);
}
/** 一键开关某类整片输出效果（开 / 关·主流剪辑式非破坏·导出时才对整条成片整体套一遍）。走 commit＝可撤销 / 重做、随工程存下重开不丢。 */
function toggleOutEffect(type: OutputEffectType) {
  commit(toggleOutputEffect(project.value, type));
}
/** 美化衬底（用户 2026-07-22「美化衬底只限于修改轨道中选中的那一个视频，不要把其他视频和智能海报以及背景图都改掉」）：
 *  只裱选中的那一段视频——其余视频段、智能海报、背景图一律不碰；没选中时绝不再裱整条成片（那正是把海报/背景一起框进去的老行为）。
 *  老工程若还挂着整条成片的衬底输出效果：点一下先把它关掉，再选中要裱的段单独裱。 */
const beautifyNote = ref('');
let beautifyNoteTimer: ReturnType<typeof setTimeout> | undefined;
function flashBeautifyNote(t: string) {
  beautifyNote.value = t;
  if (beautifyNoteTimer) clearTimeout(beautifyNoteTimer);
  beautifyNoteTimer = setTimeout(() => { beautifyNote.value = ''; }, 4000);
}
function toggleBeautifySmart() {
  if (hasOutEffect('beautify')) { // 老整条成片衬底还开着→先关掉（它会把其他视频/智能海报/背景图一起框进去）
    toggleOutEffect('beautify');
    flashBeautifyNote(ui('已关掉「整条成片」的衬底（它会把海报和背景也框进去）。想裱哪一段，选中那段再点我。'));
    return;
  }
  if (selVideoClip.value) {
    toggleSelEffect('beautify');
    return;
  }
  flashBeautifyNote(ui('先在时间线上选中要裱的那一段视频，再点「美化衬底」——只会裱那一段，不会动其他视频和海报、背景。'));
}
/** 美化衬底按钮提示语：只裱选中的那一段（没选中＝提示先选段·不再裱整条成片）。 */
function beautifyTitle(): string {
  if (hasOutEffect('beautify')) return ui('整条成片的衬底还开着（会把海报/背景也框进去）——点我先关掉它');
  if (selVideoClip.value) return ui('给选中的这段挂上 / 摘掉「美化衬底」——只把这一段裱进柔和深色衬底、四周留边距；其余视频段、智能海报、背景图一律不受影响');
  return ui('美化衬底只裱选中的那一段视频——先在时间线上选中要裱的那段，再点我（不会动其他视频和海报、背景）');
}
/** 整条成片是否已开「去黑边」（按钮高亮「已开」）。项目级——与选中哪一段无关。 */
const autoDeblack = computed<boolean>(() => hasAutoDeblack(project.value));
watch([autoDeblack, previewMaterialUrl], async ([on, url]) => {
  if (!on || !url) { deblackCrop.value = null; return; }
  if (deblackCropCache.has(url)) { deblackCrop.value = deblackCropCache.get(url) ?? null; return; }
  const crop = await detectBlackBars(url);
  deblackCropCache.set(url, crop);
  if (previewMaterialUrl.value === url) deblackCrop.value = crop; // 探测回来时素材没变才落定（防切了别的素材又盖回来）
}, { immediate: true });

/** 一键开关「去黑边」（开 / 关·主流剪辑式非破坏·导出时自动探测源四周纯黑边、在装画布前裁掉）。走 commit＝可撤销 / 重做、随工程存下重开不丢。 */
function toggleDeblack() {
  commit(toggleAutoDeblack(project.value));
}
// 「定格结尾」已改成主流剪辑式可叠加片段效果（挂到时间线选中片段·片尾把末帧多停 2 秒·这段时长跟着变长、字幕自动对齐·导出时逐段烧进成片），不再各自出文件——见上方 toggleSelEffect('freeze') / canVisualFx。
// 「来回循环」已改成主流剪辑式可叠加片段效果（挂到时间线选中片段·正放接倒放拼成无缝循环·这段自动静音、时长翻倍、字幕只留前半段·导出时逐段烧进成片），不再各自出文件——见上方 toggleSelEffect('boomerang') / canBoomerangFx / boomerangFxTitle。
// 「锐化增清」已改成主流剪辑式可叠加片段效果（挂到时间线选中片段·导出时逐段烧进成片），不再各自出文件——见下方 toggleSelEffect('sharpen') / canVisualFx。

// —— 声音处理族·其一：主流剪辑式「音频分离」——把选中这段视频的声音拆到一条独立音频轨、并给源片段去声（画面照播·声音改由音频轨出）。复用同一条素材、不另抽文件，纯时间线操作·秒开·可撤销·随工程存下重开不丢。定义在下方（与「去声/清理杂音/统一音量」共用 selVideoClip/canSoundFx/selHasEffect）。 ——

// —— 声音处理族·其二：「去掉声音 / 清理杂音 / 统一音量」＝主流剪辑式可叠加实时效果，挂到时间线选中片段上、预览即时体现、能与别的效果叠加，最后由「导出」逐段一次性烧进成片（引擎 seg_effect_filters 已能烧这三样·不再各自单独出文件）。同一逻辑只留一处：属性栏、预览、导出都读片段上的 effects。 ——
/** 选中的是否为一段视频片段（非字幕段·可挂声音效果）——默认建轨即选中 clip-0，故一进台就能挂。 */
const selVideoClip = computed<Clip | null>(() => (selectedTrackKind.value && selectedTrackKind.value !== 'text' ? selectedClip.value : null));
/** 声音效果能否挂：得选中一段视频、且这段录像确实有声音（没声音时声音效果用不上·诚实置灰，与预览静音钮同一把尺子 activeHasAudio!==false）。 */
const canSoundFx = computed(() => !!selVideoClip.value && activeHasAudio.value !== false);
/** 画面效果能否挂：只要选中一段视频就行（锐化等逐帧画面滤镜与声音有无无关·不看 activeHasAudio）。 */
const canVisualFx = computed(() => !!selVideoClip.value);
/** 时间类效果（定格结尾 / 来回循环）能否挂：**只限底轨主视频段**——画中画段挂这两类导出端不接
 * （挂了亮着却不生效＝违背「导出必须与预览一致」铁律，宁可如实置灰也不亮假按钮）。 */
const canTimeFx = computed(() => !!selVideoClip.value && isBaseVideoClip(project.value, selectedClipId.value || ''));
/** 选中视频段已挂的效果链（属性栏「已挂效果」列表·可逐层摘除）。非视频段 / 未选中＝空。 */
const selEffects = computed<ClipEffect[]>(() => (selVideoClip.value ? clipEffects(selVideoClip.value) : []));
/** 该段是否已挂某类效果（按钮高亮「已挂上」）。 */
function selHasEffect(type: ClipEffectType): boolean {
  const c = selVideoClip.value;
  return !!c && hasClipEffect(c, type);
}
/** 声音效果按钮的提示语：没选片段 / 没声音时说明为何用不上，否则给这颗效果的说明。 */
function soundFxTitle(desc: string): string {
  if (!selVideoClip.value) return ui('先在时间线上选中一段视频，再给它挂声音效果');
  if (activeHasAudio.value === false) return ui('这段录像没有声音，声音效果用不上');
  return desc;
}
/** 主流剪辑式「音频分离」：把选中这段视频的声音拆到一条独立音频轨、并给源片段去声（画面照播·声音改由音频轨发出·从此声音能单独移动/裁剪/删除）。
 *  复用同一条素材、不另抽文件（纯时间线操作·秒开·可撤销/重做·随工程存下重开不丢）。没选视频段 / 没声音 / 已去声＝不动（按钮已置灰·此处再兜一层幂等）。 */
function detachSelectedAudio() {
  const id = selectedClipId.value;
  if (!id || !selVideoClip.value) return;
  const r = detachClipAudio(project.value, id, activeHasAudio.value !== false);
  if (r.audioClipId) { commit(r.project); selectOnly(r.audioClipId); } // 选中拆出的音频片段·接着可拖/裁/删
}
/** 能否「音频分离」：选中一段有声音的视频、且这段还没「去声」（去声后声音已在别处 / 已分离过·再拆会叠双倍音量·故置灰）。 */
const canDetachAudio = computed<boolean>(() => canSoundFx.value && !selHasEffect('mute'));
/** 「音频分离」按钮的提示语：没选片段 / 没声音 / 已去声时说明为何用不上，否则给这颗动作的说明。 */
function detachAudioTitle(): string {
  if (!selVideoClip.value) return ui('先在时间线上选中一段视频，再做音频分离');
  if (activeHasAudio.value === false) return ui('这段视频没有声音，无法分离音频');
  if (selHasEffect('mute')) return ui('这段已去声（声音已分离到独立音频轨 / 或已手动静音）——无需再分离');
  return ui('把选中这段视频的声音分离到一条独立音频轨、并给这段视频去声：画面照播、声音改由音频轨发出，从此声音能单独移动 / 裁剪 / 删除（主流剪辑式·可撤销·随工程存下重开不丢）');
}
/** 画面效果按钮的提示语：没选片段时说明为何用不上（画面效果不看声音有无），否则给这颗效果的说明。 */
function visualFxTitle(desc: string): string {
  if (!selVideoClip.value) return ui('先在时间线上选中一段视频，再给它挂画面效果');
  return desc;
}
/** 来回循环单段上限（秒）：与引擎 _BOOMERANG_MAX_S 同口径——倒放要把整段解码帧缓存进内存，越长越吃内存，30 秒是稳妥上限。 */
const BOOMERANG_MAX_S = 30;
/** 来回循环能否挂：得选中一段视频、且这段够短（≤30 秒·倒放要整段缓存进内存）。已挂上的（哪怕后来这段变长）仍可点掉、不困住用户——见按钮 :disabled。 */
const canBoomerangFx = computed<boolean>(() => {
  const c = selVideoClip.value;
  return !!c && Number.isFinite(c.duration) && c.duration > 0 && c.duration <= BOOMERANG_MAX_S;
});
/** 来回循环按钮的提示语：没选片段 / 这段太长时说明为何挂不上，否则给这颗效果的说明。 */
function boomerangFxTitle(): string {
  const c = selVideoClip.value;
  if (!c) return ui('先在时间线上选中一段视频，再给它挂来回循环');
  if (!selHasEffect('boomerang') && !canBoomerangFx.value) return ui('这段超过 {0} 秒，来回循环要把整段缓存进内存做倒放，请先把它剪到 {1} 秒内再挂', [BOOMERANG_MAX_S, BOOMERANG_MAX_S]);
  return ui('给选中的这段挂上 / 摘掉「来回循环」——这段正放接着倒放、拼成无缝来回循环（网页 / 朋友圈自动播放不跳接缝）；这段自动静音（倒放声是鬼畜音）、时长跟着翻倍、字幕只留在正放的前半段并自动对齐，可与别的效果叠加，导出时才一起烧进成片；中间预览播到这段会即时标出「正放接倒放」并随之静音（倒放浏览器里无法忠实回放·故如实提示、不假装倒放）');
}
/** 一键开关选中视频段的某类效果（挂上／摘掉·主流剪辑式非破坏叠加·导出时才一起烧进成片）。走 commit＝可撤销 / 重做、预览即时刷新。 */
function toggleSelEffect(type: ClipEffectType) {
  const id = selectedClipId.value;
  if (!id || !selVideoClip.value) return;
  commit(toggleClipEffect(project.value, id, type));
}
/** 属性栏「×」：摘掉选中视频段的某层效果。 */
function removeSelEffect(type: ClipEffectType) {
  const id = selectedClipId.value;
  if (!id) return;
  commit(removeClipEffect(project.value, id, type));
}
/** 预览是否该静音：手动静音，或当前播放头所在片段挂了「去掉声音」，或挂了「来回循环」（导出时这段自动静音·倒放声是鬼畜音·预览随之静音才所见即所得）。denoise / loudnorm 是 ffmpeg 音频滤镜、HTML 预览无法实时套，仅导出成片生效。 */
const activeClipMuted = computed(() => {
  const hit = sourceTimeAt(project.value, playhead.value);
  return !!hit && (hasClipEffect(hit.clip, 'mute') || clipHasBoomerang(hit.clip));
});
// —— 画面变换族（E·第四批）：改的是整段原录像的「放法/画幅」、产出仍是一段视频，同复用 api/studio.ts 现成函数（与结果页同一批后端 API）。 ——
/** 变速倍率预设（与结果页 SPEED_PRESETS 同口径）：0.5× 慢放看手速、1.5×/2× 快进长教程、4× 极速略览。 */
const SPEED_PRESETS: { f: number; label: string }[] = [
  { f: 0.5, label: '0.5× 慢放' },
  { f: 1.5, label: '1.5×' },
  { f: 2, label: '2× 快进' },
  { f: 4, label: '4×' },
];
/** 选中视频段当前的变速倍率（没挂＝1 原速）：用来高亮当前那一档变速按钮（哪档亮＝这段正走哪个倍率）。非视频段 / 未选中＝1。 */
const selSpeedRate = computed<number>(() => (selVideoClip.value ? clipSpeedRate(selVideoClip.value) : 1));
/**
 * 「变速」挑一档（主流剪辑式非破坏叠加）：给选中视频段挂上 / 换成该倍率；再点当前那一档＝取回原速（摘掉变速层）。
 * 同一段至多一层变速——点别的倍率＝原位换倍率（不叠成两层）。走 commit＝可撤销 / 重做；变速会连带改这段成片时长、字幕导出时自动按倍率对齐（见 timeline.exportSubtitleCues）。
 */
function pickSpeed(rate: number) {
  const id = selectedClipId.value;
  if (!id || !selVideoClip.value) return;
  if (clipSpeedRate(selVideoClip.value) === rate) commit(removeClipEffect(project.value, id, 'speed'));
  else commit(setClipEffect(project.value, id, 'speed', { rate }));
}
// —— 画面·位置/大小（右侧属性面板可精确键入，与预览里拖窗体/拖角同一套框·导出真按此摆放）——
/** 选中段是否为「画中画（叠加层）」＝落在第 2、3… 条视频轨上（判定复用纯核 isOverlayClip·与导出同一套底轨/叠加划分）。 */
const selIsPip = computed<boolean>(() => !!selectedClipId.value && isOverlayClip(project.value, selectedClipId.value));
/** 选中段是否为「底轨主视频」＝落在第一条视频轨上（W6·所有视频都能像画中画一样拖动缩放，底轨也在此显「位置/大小」·没拖过＝铺满画布 100/100）。 */
const selIsBaseVideo = computed<boolean>(() => !!selectedClipId.value && isBaseVideoClip(project.value, selectedClipId.value));
/** 选中段的当前画面框（归一 {x,y,w,h}）——画中画/底轨主视频都显「位置 / 大小」四个数值框读它显当前值（百分比）。都不是＝null（音频/字幕轨不显这组控件）。
 *  与预览里的拖拽把手同读 effectiveClipBox（单一可信来源）：底轨没拖过＝按素材原始比例的居中信箱框（数值与画面里那条可视信箱一致·所见即所得），拖过＝它自己的框；画中画＝其框。 */
const selBox = computed<OverlayBox | null>(() => ((selIsPip.value || selIsBaseVideo.value) && selectedClip.value ? effectiveClipBox(selectedClip.value) : null));
/** 「位置/大小」这组控件的名头：画中画片段叫「画中画」，底轨主视频叫「主视频画面」——让用户一眼知道在调哪块画面。 */
const selBoxLabel = computed<string>(() => (selIsPip.value ? ui('画中画') : ui('主视频画面')));
/** 改选中画面框的某一维（位置 X/Y 或 大小 宽/高·部分改其余轴不动）：以 effectiveClipBox 为基准合并这一维——底轨没拖过时从「按原始比例的信箱框」起改（首次改任一维即定形成信箱、不会突然全屏拉伸），
 *  画中画/已拖过＝从其现框起改（与从前一致）。写回统一走纯核 setClipBox（自动收口画布内·至少留面积·拖不出画面外），落一步可撤销、预览即时刷新（与拖拽同一处写回）。 */
function applyBox(patch: Partial<OverlayBox>) {
  const c = selectedClip.value;
  if (!c) return;
  commit(setClipBox(project.value, c.id, { ...effectiveClipBox(c), ...patch }));
}
/** 属性面板「位置/大小」数值框：把用户键入的百分比（0–100）换成归一（0–1）交给 applyBox；空/非数字忽略（维持原值·绝不写 NaN）。 */
function applyBoxPct(axis: 'x' | 'y' | 'w' | 'h', raw: string) {
  const v = Number(raw);
  if (!Number.isFinite(v)) return;
  applyBox({ [axis]: v / 100 } as Partial<OverlayBox>);
}
// —— 套用到全部段（用户 2026-07-22：改名自「套用到全部同素材段」·并扩到效果链——同一轨道上的其他段把位置/大小和效果都统一成选中段）——
/** 选中段所在轨道上还有几段别的片段（>0 才显「套用到全部段」按钮·独一段无的可套）。 */
const selTrackSiblingCount = computed<number>(() => {
  if (!selectedClipId.value || !selVideoClip.value) return 0;
  const loc = findClip(project.value, selectedClipId.value);
  return loc ? loc.track.clips.filter((o) => o.id !== selectedClipId.value).length : 0;
});
/** 选中段是不是满画布片段（封面等·框≈{0,0,1,1}）——满画布片段不参与「套用到全部段」（会把同轨的 LOGO/配图也撑满画布·用户 2026-07-23）。 */
const selIsFullCanvasClip = computed<boolean>(() => {
  const c = selectedClip.value;
  if (!c) return false;
  const b = resolveClipBox(project.value, c);
  return b.x < 0.01 && b.y < 0.01 && b.w > 0.99 && b.h > 0.99;
});
const applyAllNote = ref(''); // 点完后的即时回执（几秒自动消）
let applyAllNoteTimer: ReturnType<typeof setTimeout> | undefined;
/** 一键把选中段的位置/大小＋效果链（美化衬底等）套用到同一条轨道上的所有其他段：走纯核 applyLookToTrackClips＋commit＝一步可撤销。 */
function applyLookToAllTrackClips() {
  const id = selectedClipId.value;
  if (!id) return;
  const r = applyLookToTrackClips(project.value, id);
  if (r.changed > 0) commit(r.project);
  applyAllNote.value = r.changed > 0 ? ui('已套用到另外 {0} 段', [r.changed]) : ui('其余各段已与这段一致');
  if (applyAllNoteTimer) clearTimeout(applyAllNoteTimer);
  applyAllNoteTimer = setTimeout(() => { applyAllNote.value = ''; }, 3000);
}
/** 选中画中画的当前旋转角度（度）——只对画中画（叠加层）显这组控件；底轨主视频不转（与导出引擎一致·底轨不套旋转/透明度）。非画中画＝null。 */
const selRotate = computed<number | null>(() => (selIsPip.value && selectedClip.value ? resolveClipRotate(selectedClip.value) : null));
/** 选中画中画的当前不透明度（0..1）——同上只对画中画显。非画中画＝null。 */
const selOpacity = computed<number | null>(() => (selIsPip.value && selectedClip.value ? resolveClipOpacity(selectedClip.value) : null));
/** 选中画中画的当前边框（用户 2026-07-20「流动玻璃质感的边框」）：undefined＝无边框（默认）。 */
const selBorder = computed(() => (selIsPip.value && selectedClip.value ? clipBorder(selectedClip.value) : undefined));
/** 一键给选中画中画上/摘玻璃边框：走 commit＝可撤销；预览流动玻璃光晕即时体现、导出烧同节奏呼吸的玻璃亮边（所见即所得）。 */
function pickBorder(border: 'glass' | undefined) {
  const id = selectedClipId.value;
  if (!id) return;
  commit(setClipBorder(project.value, id, border));
}
const selShape = computed<ClipShape | undefined>(() => (selIsPip.value && selectedClip.value ? clipShape(selectedClip.value) : undefined));
/** 一键改选中画中画的外形（矩形/圆角矩形/圆形）：走 commit＝可撤销/重做；预览按 border-radius 即时体现、导出由引擎 geq 遮罩真烧（所见即所得）。
 *  选「圆形」时两步保真（用户 2026-07-20）：①框定成正方形（保中心）；②**素材两边居中裁掉成方形**——
 *  方形内容配方形框，画面一丝不拉伸（不然框定了方、内容却被拉扁）。换回矩形/圆角时把自动加的居中方形裁撤掉（用户手动裁的别的不动）。 */
/** 点圆形时给素材算的「居中方形裁」（相对素材 0..1）；素材尺寸读不到/本就方→null（不裁）。 */
function centerSquareCrop(materialId: string): OverlayBox | null {
  const mat = findMaterialById(materials.value, materialId);
  if (!mat?.width || !mat?.height || mat.width === mat.height) return null;
  const side = Math.min(mat.width, mat.height);
  return { x: (mat.width - side) / 2 / mat.width, y: (mat.height - side) / 2 / mat.height, w: side / mat.width, h: side / mat.height };
}
/** 点圆形前的「用户手动裁剪」暂存（clipId → crop·一次性界面态·不入工程存档）：点圆形时自动方形裁会**替掉**用户此前手动裁的框——先记下，
 *  换回矩形/圆角时若当前裁的还是咱自动加的那个，就把用户的手动裁**原样恢复**（绝不偷偷丢用户的裁剪成果）。 */
const preCircleUserCrop = new Map<string, OverlayBox>();
function pickShape(shape: ClipShape | undefined) {
  const id = selectedClipId.value;
  if (!id) return;
  const clip = selectedClip.value;
  let p = setClipShape(project.value, id, shape);
  if (shape === 'circle') {
    const b = selBox.value;
    const cw = project.value.canvas.width;
    const ch = project.value.canvas.height;
    if (b && cw > 0 && ch > 0) {
      const side = Math.min(b.w * cw, b.h * ch);       // 取较小的显示边做正方形边长
      const w = side / cw;
      const h = side / ch;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      p = setClipBox(p, id, { w, h, x: cx - w / 2, y: cy - h / 2 }); // 方形框＝预览/导出都是真圆
    }
    const sq = clip ? centerSquareCrop(clip.materialId) : null;
    if (sq) {
      // 用户此前手动裁过（resolveCrop 给出真裁剪·且不是咱自动加的那个方形裁）→ 先记下，换回矩形/圆角时恢复
      const cur = clip ? resolveCrop(clip) : null;
      if (cur && !sameCropBox(cur, sq)) preCircleUserCrop.set(id, { ...cur });
      p = setClipCrop(p, id, sq); // 素材两边居中裁掉成方形：内容不被拉伸（用户的正解）
    }
  } else if (clip) {
    // 换回矩形/圆角：当前裁的还是点圆形时自动加的「居中方形裁」才动——有暂存的用户手动裁就原样恢复，没有才回满幅；用户手动裁过的别的形状绝不动
    const auto = centerSquareCrop(clip.materialId);
    const cur = resolveCrop(clip);
    if (auto && cur && sameCropBox(cur, auto)) {
      const saved = preCircleUserCrop.get(id);
      p = setClipCrop(p, id, saved ? { ...saved } : { ...FULL_FRAME_CROP });
    }
    preCircleUserCrop.delete(id);
  }
  commit(p);
}
// —— 画中画旋转/不透明度滑块：拖动时只实时预览、松手（change）才落定一步 ——
//   与画中画拖窗/拖角同一铁律（本文件 line 3881「拖时预览·松手压栈」）：一次连续拖动只压一步撤销，
//   绝不把滑块拖过的每一格都灌进历史（否则拖一次透明度 100→50 会塞进几十条撤销记录·撤销键按到手软）。
let scalarEditSnap: string | null = null; // 起拖那刻的项目快照（松手落定时当「改前快照」压栈）；null＝当前不在滑块拖动中
/** 滑块拖动中的一帧：首帧先记一次「改前快照」，之后每帧只把算好的新项目实时换上去预览（activeOverlays 重算·CSS transform/opacity 即时刷新·不进历史）。 */
function liveScalarEdit(next: Project) {
  if (scalarEditSnap === null) scalarEditSnap = JSON.stringify(project.value);
  project.value = next; // 与画中画拖窗 onBoxDragMove 同法：直接换 project.value·靠 activeOverlays 响应式刷预览·不 syncPreview 不进历史
}
/** 滑块松手 / 数值框回车失焦落定：以「拖动起点快照」（无拖动则取当前·数值框直接键入的情形）当改前快照——净值真变了才 commitFrom 压一步，没变则还原、绝不塞空历史。 */
function endScalarEdit(next: Project) {
  const before = scalarEditSnap ?? JSON.stringify(project.value);
  scalarEditSnap = null;
  if (JSON.stringify(next) === before) { project.value = JSON.parse(before) as Project; return; } // 没净变化：还原（撤掉过程预览）·不进历史
  commitFrom(before, next);
}
/** 滑块/数值框输入非法（空/NaN）：撤掉拖动过程的实时预览、还原到起拖前，维持原值不进历史。 */
function cancelScalarEdit() {
  if (scalarEditSnap === null) return;
  project.value = JSON.parse(scalarEditSnap) as Project;
  scalarEditSnap = null;
  if (!playing.value) syncPreview();
}
/** 旋转滑块拖动中（@input 连续触发）：把当前滑块度数实时画到预览（不进历史）。空/非数字忽略（维持上一帧）。 */
function liveRotate(raw: string | number) {
  const c = selectedClip.value;
  if (!c) return;
  const v = Number(raw);
  if (!Number.isFinite(v)) return;
  liveScalarEdit(setClipRotate(project.value, c.id, v));
}
/** 属性面板「旋转」落定（滑块 @change 松手 / 数值框回车失焦）：把度数交给纯核 setClipRotate（自动夹 [-360,360]）·整段拖动只压一步可撤销、预览即时刷新（与导出同口径）；空/非数字撤掉预览维持原值。 */
function applyRotate(raw: string | number) {
  const c = selectedClip.value;
  if (!c) { scalarEditSnap = null; return; }
  const v = Number(raw);
  if (!Number.isFinite(v)) { cancelScalarEdit(); return; }
  endScalarEdit(setClipRotate(project.value, c.id, v));
}
/** 不透明度滑块拖动中（@input 连续触发）：把当前百分比实时画到预览（不进历史）。 */
function liveOpacityPct(raw: string | number) {
  const c = selectedClip.value;
  if (!c) return;
  const v = Number(raw);
  if (!Number.isFinite(v)) return;
  liveScalarEdit(setClipOpacity(project.value, c.id, v / 100));
}
/** 属性面板「不透明度」落定（滑块 @change 松手 / 数值框回车失焦）：把百分比（0–100）换成归一（0–1）交给纯核 setClipOpacity（自动夹 [0,1]）·整段拖动只压一步可撤销；空/非数字撤掉预览维持原值。 */
function applyOpacityPct(raw: string | number) {
  const c = selectedClip.value;
  if (!c) { scalarEditSnap = null; return; }
  const v = Number(raw);
  if (!Number.isFinite(v)) { cancelScalarEdit(); return; }
  endScalarEdit(setClipOpacity(project.value, c.id, v / 100));
}
/** 选中片段所用素材的原始像素宽高（供「恢复原始比例」判定/换算）。没选中→0/0。 */
const selMatDims = computed<{ w: number; h: number }>(() => (selectedClip.value ? clipMatWH(selectedClip.value) : { w: 0, h: 0 }));
/**
 * 选中的这块画面「是否被拉伸变形了、可一键恢复原始比例」（用户 2026-07-17）：仅当①选中的是画中画/主视频②且设过显式框③框的实际宽高比偏离素材原始比例＞1% 才为真。
 *   没设框（底轨没拖过＝原始比例的信箱、画中画默认小窗＝原始比例）本就不变形→false（「恢复原始比例」按钮不显、按 Shift 也不打扰）；只有用户自己拖角改过比例致变形才现按钮/响应 Shift。
 *   框实际观感比例＝(框宽×画布宽)∶(框高×画布高)（框的 w/h 是占画布宽/高的比例·像素观感还要乘画布自身宽高比），与素材 matW∶matH 比较。
 */
const selCanRestoreAspect = computed<boolean>(() => {
  const c = selectedClip.value;
  if (!c || !(selIsPip.value || selIsBaseVideo.value) || !hasExplicitClipBox(c)) return false;
  const { w: mw, h: mh } = selMatDims.value;
  if (!(mw > 0) || !(mh > 0)) return false;
  const b = resolveClipBox(project.value, c);
  const cw = project.value.canvas.width || 1, ch = project.value.canvas.height || 1;
  if (!(b.h > 0) || !(ch > 0)) return false;
  const boxAR = (b.w * cw) / (b.h * ch); // 框的实际观感宽高比
  const matAR = mw / mh;                  // 素材原始宽高比
  return Math.abs(boxAR / matAR - 1) > 0.01; // 偏离＞1%＝确有拉伸变形
});
/**
 * 「恢复原始比例」：把选中的画中画/主视频画面框收回素材原始宽高比（保持中心不动·收进当前框范围内·所见即所得取消变形）——选中后按 Shift 键、或点属性面板按钮都走这里。
 *   已是原始比例（selCanRestoreAspect 为假）直接不动、不写历史（Shift 键因此不打扰「Shift＋方向键跳秒」这类常规操作）。写回统一走 setClipBox（自动收口画布内），落一步可撤销。
 */
function restoreSelAspect() {
  const c = selectedClip.value;
  if (!c || !selCanRestoreAspect.value) return;
  const { w: mw, h: mh } = selMatDims.value;
  const cur = resolveClipBox(project.value, c);
  const next = restoreBoxAspect(cur, mw, mh, project.value.canvas.width, project.value.canvas.height);
  commit(setClipBox(project.value, c.id, next));
}
/**
 * 「一键自动字幕」：自动识别整段原录像的讲解 → 逐句烧成硬字幕 MP4。形态特殊、不走 runQuickOp：
 * 成功＝产一段带硬字幕的成片（进 opResults）；识别到文字但没逐句时间轴＝no_timing 软回退（不当错误、把文字如实带回让用户去排时间轴，绝不瞎编时间硬烧假成品）；
 * 没配能出时间轴的语音识别 / 硬失败＝如实报错（走 catch，透后端人话）。
 */


async function doAutoSubtitle() {
  if (opBusy.value) return;
  opBusy.value = 'autosub';
  opErr.value = '';
  autosubNote.value = '';
  autosubTranscript.value = '';
  opStage.value = ui('准备中…');
  try {
    // 保留片段混音规格（用户 2026-07-22 双坑同根「音频轨人声漏识别 / 已删段落字幕残留」）：
    //   把时间线上**保留的**视频/音频片段（含画中画/摄像头/配音轨·挂了「去掉声音」的跳过）折成切片清单，
    //   服务端按清单切片+按出现时刻混音再识别——被剪掉的段落根本不参与识别、音频轨人声不漏、混出来就是剪辑后时间线（无需再重映射）。
    //   选中了某段→只收那一段；没选中→全时间线。
    const selId = selVideoClip.value ? selectedClipId.value : null;
    const run = async (onlyClip: string | null) => {
      const { materialIds, spec } = buildAutoSubMixSpec(project.value, materials.value, onlyClip);
      const urls = materialIds.map((id) => resolveMaterialUrl(materials.value, id, ''));
      const blobs: Blob[] = [];
      const indexMap = new Map<number, number>(); // 素材下标 → 上传 files 下标（取不到的素材被剔除·规格同步改写下标）
      for (let i = 0; i < materialIds.length; i++) {
        const u = urls[i];
        if (!u) continue;
        try {
          const b = await (await fetch(u)).blob();
          if (b && b.size > 0) { indexMap.set(i, blobs.length); blobs.push(b); }
        } catch { /* 这一路取不到就跳过（绝不连累整批） */ }
      }
      const specUp = spec.filter((m) => indexMap.has(m.source)).map((m) => ({ source: indexMap.get(m.source)!, s: m.s, e: m.e, t: m.t }));
      if (!blobs.length || !specUp.length) {
        return { ok: false as const, reason: 'extract_failed', message: ui('时间线上没有可识别声音的片段——先确认视频/音频里确有讲话声再试。') } as Awaited<ReturnType<typeof studioAutoSubtitle>>;
      }
      return studioAutoSubtitle(blobs, { ext: extFromBlob(blobs[0]), mixSpec: specUp, onStatus: (t) => { opStage.value = t; } });
    };
    let r = await run(selId);
    // 兜底（与旧「选中静音轨改全轨识别」同一精神）：选中的这段抽不出声音→改用全时间线保留片段再识别一次（讲解声多半在别的轨上）
    if (!r.ok && r.reason === 'extract_failed' && selId) {
      opStage.value = ui('选中的这段没有声音，改用时间线上全部保留片段识别…');
      r = await run(null);
    }
    if (r.ok && r.cues && r.cues.length) {
      // 逐句字幕（毫秒）→ 秒，在视频轨下方长出一条可编辑的「字幕轨」：每句一段，点选即可改字 / 改样式、预览实时可见、导出时随片一起烧。
      //   规格路径混出来的就是剪辑后时间线——无需再按底轨重映射（旧那条会把别轨的话丢掉/把已删段的话留下·已弃用）。
      const mapped: SubtitleCue[] = r.cues.map((c) => ({ start: c.start / 1000, end: c.end / 1000, text: c.text }));
      // 替换旧字幕轨（用户 2026-07-23「多次跑自动字幕会累积重复字幕轨」）：先把所有现有 text 轨删掉再加新的
      let pNoSub = { ...project.value, tracks: project.value.tracks.filter((t) => t.kind !== 'text') };
      const added = addSubtitleTrack(pNoSub, mapped);
      commit(added.project);
      selectOnly(`${added.trackId}-sub-1`); // 选中第一句，右侧随即变成字幕编辑器（改字 / 改样式）
      const first = mapped.find((c) => c.text.trim() !== '');
      if (first) playhead.value = Math.max(0, first.start); // 播放头落到第一句，预览立刻显示这句字幕（所见即所得）
      const n = added.project.tracks.find((t) => t.id === added.trackId)?.clips.length || mapped.length;
      let note = ui('已在视频轨下方生成可编辑的字幕轨，共 {0} 句。点字幕轨上的句子即可改字、改样式，中间预览会实时显示；导出时字幕会随片一起烧进画面。', [n]);
      if (typeof r.corrected === 'number' && r.corrected > 0) note += (' ' + ui('其中 {0} 处已对照画面校正了同音词 / 术语。', [r.corrected]));
      autosubNote.value = note;
    } else if (!r.ok && r.reason === 'no_timing') {
      // 诚实软回退：识别到文字但没逐句时间轴，切不出逐句字幕——把文字原样带回让用户手动切分，绝不瞎编时间轴假装出字幕
      autosubNote.value = r.message || ui('识别到文字，但没有逐句时间轴，无法切成逐句字幕。');
      autosubTranscript.value = r.transcript || '';
    } else if (!r.ok && r.reason === 'extract_failed') {
      // 全部保留片段仍抽不出声音——诚实、具体地告知（多半录制时没勾"分享系统声音"、也没接麦克风），并给一条能立刻用的替代路
      opErr.value = ui('时间线上保留下来的这些片段里没有找到声音，无法自动识别字幕。若是录屏，请确认录制时勾选了「分享系统声音」或开了麦克风；也可以用上面的「批量添加所有字幕」把讲解词直接粘进来生成字幕。');
    } else {
      opErr.value = r.message || ui('自动字幕未产出结果，请稍后重试');
    }
  } catch (e) {
    opErr.value = (e as Error).message || ui('自动字幕未成功，请稍后重试');
  } finally {
    opBusy.value = '';
    opStage.value = '';
  }
}

/** 右侧「生成字幕」按钮（用户 2026-07-22「发现某段视频没有自动生成字幕的时候，可以再单独点击生成字幕」）：
 *  只把选中这段（视频/音频）的讲话识别成字幕、追加进字幕轨（整轨已有字幕绝不被顶掉）；这段已有字幕则如实提示、不叠双份。 */
const clipSubBusy = ref(false);
const clipSubNote = ref('');
async function generateSubtitleForClip() {
  const clip = selectedClip.value;
  if (!clip || selectedTrackKind.value === 'text' || clipSubBusy.value) return;
  if (hasSubtitleCuesInRange(project.value, clip.start, clip.start + clip.duration)) {
    clipSubNote.value = ui('这段已经有字幕了（想重做请先删掉字幕轨上对应那几句）。');
    return;
  }
  clipSubBusy.value = true;
  clipSubNote.value = '';
  try {
    const { materialIds, spec } = buildAutoSubMixSpec(project.value, materials.value, clip.id);
    if (!spec.length) { clipSubNote.value = ui('这段没有可识别的声音来源（或已挂了「去掉声音」）。'); return; }
    const url = resolveMaterialUrl(materials.value, materialIds[spec[0].source], '');
    if (!url) { clipSubNote.value = ui('读不到这段的素材地址。'); return; }
    const blob = await (await fetch(url)).blob();
    if (!blob || !blob.size) { clipSubNote.value = ui('读不到这段的素材数据。'); return; }
    const rate = spec[0].rate;
    const singleSpec: Array<{ source: number; s: number; e: number; t: number; rate?: number }> = [{ source: 0, s: spec[0].s, e: spec[0].e, t: clip.start }];
    if (rate) singleSpec[0].rate = rate;
    const r = await studioAutoSubtitle([blob], { ext: extFromBlob(blob), mixSpec: singleSpec });
    if (r.ok && r.cues && r.cues.length) {
      const added = appendSubtitleCues(project.value, r.cues.map((c) => ({ start: c.start / 1000, end: c.end / 1000, text: c.text })));
      commit(added.project);
      clipSubNote.value = ui('已为这段生成 {0} 句字幕、追加到字幕轨（预览/导出都生效·可撤销）。', [r.cues.length]);
    } else if (!r.ok && r.reason === 'no_timing') {
      clipSubNote.value = ui('识别到文字但没有逐句时间轴，无法切成字幕（可用「批量添加所有字幕」手动贴入）。');
    } else {
      clipSubNote.value = r.message || ui('这段没有识别到人声。');
    }
  } catch (e) {
    clipSubNote.value = (e as Error).message || ui('生成字幕失败，请稍后重试');
  } finally {
    clipSubBusy.value = false;
  }
}


/**
 * 「自动剪掉停顿」：识别整段原录像里「静音且静止」的废片剪掉、拼成更紧凑的成片。形态特殊、不走 runQuickOp：
 * 成功（cut=true）＝产一段剪好的成片进 opResults（附「剪掉几处停顿·共几秒·从多长缩到多长」的人话报告）；
 * 没有明显停顿（cut=false）＝如实告知这段已经很紧凑、无需自动剪辑，绝不产原样没剪的假成片（走 autocutNote 诚实区）；
 * 硬失败＝如实报错（走 catch，透后端人话）。
 */
async function doAutocut() {
  if (opBusy.value) return;
  opBusy.value = 'autocut';
  autocutErr.value = '';
  autocutNote.value = '';
  opStage.value = ui('准备中…');
  try {
    const resp = await fetch(activeSrcUrl.value);
    const blob = await resp.blob();
    const r = await studioAutocut(blob, { ext: extFromBlob(blob), onStatus: (t) => { opStage.value = t; } });
    if (r.cut && r.url) {
      const sizeMB = typeof r.bytes === 'number' ? Math.round((r.bytes / 1024 / 1024) * 10) / 10 : 0;
      opResults.value.unshift({
        key: 'autocut-' + Date.now(), label: ui('自动剪掉停顿'), kind: 'video', url: r.url,
        dlName: opDlName('已剪', 'mp4'), sizeMB,
        note: autocutReportNote(r.report) || ui('已把整段原录像里静音且静止的停顿废片剪掉、拼成更紧凑的成片。'),
      });
    } else {
      // 诚实：没有可剪的明显停顿，如实告知、不产原样没剪的假成片
      autocutNote.value = r.message || ui('这段录像没有明显的停顿废片，已经很紧凑了，无需自动剪辑。');
    }
  } catch (e) {
    autocutErr.value = (e as Error).message || ui('自动剪辑未成功，请稍后重试');
  } finally {
    opBusy.value = '';
    opStage.value = '';
  }
}

const aiCutBusy = ref(false);
const aiCutStage = ref(''); // 实时阶段：规划抽帧 / 抽帧 3/12 / 理解画面 / 生成清单
const aiCutErr = ref('');
const aiCutReview = ref<AiCutReview | null>(null);
const aiCutPreflight = ref<AiCutPreflight | null>(null);
let aiCutAbort: AbortController | null = null;
// 智能剪辑顺带识别出的语音成果（自动字幕 + 口头禅剪切段·用户 2026-07-19）：与抽帧/出清单并行跑，确认应用时一并落时间线
const aiCutAsr = ref<{ cues: Array<{ start: number; end: number; text: string }>; fillerCuts: Array<{ start: number; end: number; action: string; reason?: string }> } | null>(null);
// 应用后接力：重点句自动配图/配视频（异步·各步失败如实记进小结、绝不连累其它步）
const aiAutoBusy = ref(false);
const aiAutoStage = ref('');
const aiAutoNote = ref('');

// —— 一键成片（Dev Plan 第四期 4.4 控制台）：把时间线上的视频素材交引擎按「剪辑→字幕→解说→配乐→封面海报→画中画」自动编排出一版成片 ——
//   诚实边界：缺创作模型的步骤引擎自动跳过（逐步小结里如实写明），零模型也能出「原片直通＋字幕」草稿；逐步进度与每步结果都摆给用户看。
const oneBusy = ref(false);
const oneStage = ref('');
const oneNote = ref('');
const oneReport = ref<StudioOneclickStep[]>([]);

const oneUpload = new AbortController();
const oneTracker = createStudioTracker({
  kind: 'oneclick', list: studioListJobs, read: studioGetJob, cancel: studioCancelJob,
  onLost(message) {
    oneBusy.value = false;
    oneStage.value = '';
    oneNote.value = message;
  },
  onUpdate(j) {
    oneBusy.value = j.status === 'running';
    oneStage.value = '';
    if (oneBusy.value) return;
    const report = Array.isArray(j.report) ? j.report as StudioOneclickStep[] : [];
    oneReport.value = report;
    if (j.status === 'cancelled') {
      oneNote.value = ui('任务已停止。');
    } else if (j.status === 'done' && j.url) {
      const sizeMB = typeof j.bytes === 'number' ? Math.round((j.bytes / 1024 / 1024) * 10) / 10 : 0;
      const key = 'oneclick-' + j.id;
      if (!opResults.value.some((r) => r.key === key)) opResults.value.unshift({
        key, label: ui('一键成片'), kind: 'video', url: j.url,
        dlName: opDlName('一键成片', 'mp4'), sizeMB,
        note: ui('按「剪辑→字幕→解说→配乐→封面海报→画中画」自动编排出的成片（缺模型的步骤已诚实跳过，逐步小结见下方）。'),
      });
      oneNote.value = ui('已出片并存进「我的交付物」，可直接下载/查看；时间线上的工程不受影响，可继续编辑。');
    } else {
      oneNote.value = j.error || ui('这次没有产出成片——逐步小结见下方，可按提示补齐模型后重试。');
    }
  },
});

const oneRestoring = oneTracker.restoring;
function watchOneJob(job: StudioJob) {
  if (!oneUpload.signal.aborted) oneTracker.watch(job);
}

/** 一键成片（4.4 + 4.3 后台化）：把素材先落盘成媒体 URL、发起后台任务（发起即回 id·引擎后台编排·关页/刷新不丢），
 *  轮询进度到出片——逐步小结如实摆出，成片落「我的交付物」。 */
async function doOneclick() {
  if (oneBusy.value || oneRestoring.value || oneTracker.restoreError.value || oneUpload.signal.aborted || exporting.value || aiCutBusy.value) return;
  oneNote.value = '';
  oneReport.value = [];
  // 收集时间线引用的视频素材（去重保序）：composite 计划的 materialIds 含底轨+叠加层+音频素材引用，只留视频类（编排器要的是画面素材）。
  const plan = timelineExportPlanComposite(project.value);
  const vidIds: string[] = [];
  for (const id of plan.materialIds) {
    if (vidIds.includes(id)) continue;
    const m = findMaterialById(materials.value, id);
    if ((m?.kind || 'video') === 'video') vidIds.push(id);
  }
  if (!vidIds.length) {
    oneNote.value = ui('时间线上还没有视频素材——先录制或导入一段视频，再一键成片。');
    return;
  }
  const urls0 = vidIds.map((id) => resolveMaterialUrl(materials.value, id, activeSrcUrl.value));
  const missAt = urls0.findIndex((u) => !u);
  if (missAt >= 0) {
    oneNote.value = ui('第 {0} 条素材没有保存原始视频，无法一键成片；换回该素材的原始视频或先保存工程。', [missAt + 1]);
    return;
  }
  oneBusy.value = true;
  oneStage.value = ui('正在上传素材…');
  try {
    const urls: string[] = [];
    for (let i = 0; i < urls0.length; i++) {
      const u0 = urls0[i] as string;
      // ★2026-09-12 审查发现⑨：已是媒体库同源地址（/api/media/…）的素材绝不重传——后端 resolveByUrl 本就反解得回
      //   磁盘路径；原先一律 fetch 字节再上传一份，每跑一次一键成片媒体库就多一整套重复副本（磁盘只增不减）。
      if (u0.startsWith('/api/media/')) {
        urls.push(u0);
        continue;
      }
      oneStage.value = ui('正在上传素材 {0}/{1}…', [i + 1, urls0.length]);
      const source = await fetch(u0, { signal: oneUpload.signal });
      if (!source.ok) throw new Error(ui('未能读取视频素材，请重新选择。'));
      const blob = await source.blob();
      if (oneUpload.signal.aborted) return;
      const up = await studioUploadMaterial(blob, blob.type || 'video/webm', oneUpload.signal);
      urls.push(up.url);
    }
    const durations = vidIds.map((id) => {
      const m = findMaterialById(materials.value, id);
      if (m?.durationSec && m.durationSec > 0) return m.durationSec;
      return id === 'rec-0' ? activeSrcDur.value || 0 : 0;
    });
    // 字幕轨（若有）作语音转写时间轴交引擎：字幕步据它给成片配字幕、剪辑步据它剪停顿（毫秒·与引擎 alignment 口径一致）。
    const alignment = exportSubtitleCues(project.value).map((c) => ({ t: Math.round(c.start * 1000), end: Math.round(c.end * 1000), text: c.text, kind: 'asr' }));
    const totalMs = activeSrcDur.value > 0 ? Math.round(activeSrcDur.value * 1000) : undefined;
    if (oneUpload.signal.aborted) return;
    const job = await studioStartOneclickJob(urls, {
      durations,
      canvas: { width: project.value.canvas.width, height: project.value.canvas.height, fit: canvasFit.value },
      totalMs,
      alignment: alignment.length ? alignment : undefined,
    });
    watchOneJob(job);
  } catch (e) {
    oneBusy.value = false;
    oneStage.value = '';
    if (e instanceof UnconfirmedStudioJob) await oneTracker.restore(e.requestId);
    else oneNote.value = (e as Error)?.message || ui('一键成片未成功，请稍后重试。');
  }
}

/** 复核卡诚实提示：本期不自动应用的 变速/高亮/章节 建议如实计数，让用户知道有这些、需手动处理（绝不假装已剪）。 */
const aiCutMarkNote = computed(() => {
  const s = aiCutReview.value?.summary;
  if (!s) return '';
  const parts: string[] = [];
  if (s.speed) parts.push(ui('{0} 处变速', [s.speed]));
  if (s.highlight) parts.push(ui('{0} 处高亮', [s.highlight]));
  if (s.chapter) parts.push(ui('{0} 处章节', [s.chapter]));
  return parts.length ? ui('另含 {0} 建议——本期暂不自动应用，需要的话请手动处理。', [parts.join(' / ')]) : '';
});

/** 清单来源标签（3 档）：AI 出的 vs 两种确定性降级；降级共用一套「醒目提示」样式，但如实标出降的是哪一档。 */
const aiCutSrcLabel = computed(() => {
  const s = aiCutReview.value?.source;
  if (s === 'silence-fallback') return ui('降级 · 剪停顿');
  if (s === 'idle-fallback') return ui('降级 · 光标空闲段');
  return ui('AI 生成');
});

/** 空清单文案：只有真跑过 AI 才能说「AI 看完整段」；两种降级都没跑 AI，如实说是确定性兜底没找到废段（绝不冒功）。 */
const aiCutEmptyLead = computed(() => {
  const s = aiCutReview.value?.source;
  if (s === 'idle-fallback') return ui('按光标空闲段自动检查，没发现明显可剪的废段——这段操作挺连贯的。');
  if (s === 'silence-fallback') return ui('按语音时间轴估算停顿，没发现明显可剪的长间隔——这段旁白挺连贯的。');
  return ui('AI 看完整段，没发现明显需要剪掉的废段——这段已经比较紧凑了。');
});

/** 现有字幕轨（若有）作为对齐上下文：时间线秒 → 毫秒（引擎 build_alignment 认 {start(ms),text}）。没有就空、绝不硬凑。 */
function subtitleCuesForContext(): Array<{ start: number; text: string }> {
  try {
    return exportSubtitleCues(project.value).map((c) => ({ start: Math.round(c.start * 1000), text: c.text }));
  } catch {
    return [];
  }
}

/**
 * 一键智能剪辑·第一步「先估后花」（2.6 高消耗预确认）：只取抽帧计划（引擎不解码视频、纯算时间点、不花任何额度），
 * 据此把「将逐帧识别 N 帧 ＋ 1 次剪辑推理」摆进预确认卡，交用户拍板。**这一步一分额度都不花**；点「开始」才进 confirmAiCut 真花。
 */
async function doAiSmartCut() {
  if (opBusy.value || aiCutBusy.value || aiCutPreflight.value) return;
  aiCutErr.value = '';
  if (!capDialogue.value?.ready) {
    aiCutErr.value = ui('智能剪辑需要先配置「对话大模型」（识图也由它兼任）。请到「模型」里配置一个，再点上方「刷新」。');
    return;
  }
  const srcUrl = activeSrcUrl.value;
  const durSec = activeSrcDur.value;
  if (!srcUrl || !(durSec > 0)) {
    aiCutErr.value = ui('这段素材还没准备好（缺少视频或时长），暂时无法智能剪辑。');
    return;
  }
  aiCutReview.value = null;
  aiCutBusy.value = true;
  aiCutStage.value = ui('正在估算消耗…');
  const ac = new AbortController();
  aiCutAbort = ac;
  try {
    const totalMs = Math.round(durSec * 1000);
    // 取抽帧计划（引擎侧不解码视频、只给一串毫秒时间点——免费、不动任何大模型）；据此报「预计识 N 帧」。
    const plan = await studioAnalyze({ durationMs: totalMs });
    if (ac.signal.aborted) return;
    const framePlan = plan.mode === 'plan' && Array.isArray(plan.frame_plan) ? plan.frame_plan : [];
    aiCutPreflight.value = { frameCount: framePlan.length, framePlan, srcUrl, durSec, totalMs };
  } catch (e) {
    if ((e as { name?: string })?.name !== 'AbortError') {
      aiCutErr.value = (e as Error)?.message || ui('智能剪辑未成功，请稍后重试。');
    }
  } finally {
    aiCutBusy.value = false;
    aiCutStage.value = '';
    aiCutAbort = null;
  }
}

/**
 * 一键智能剪辑·第二步「用户确认后真跑」：凭预确认卡里已取好的抽帧计划 → 客户端逐点定格抽帧 → 逐帧识图对齐 → 对话模型出 EDL
 * → 落进复核卡（仍不自动应用·要再确认一次才落时间线）。全程可「停止」；任一步失败如实报错、绝不假装剪过。
 */
async function confirmAiCut() {
  const pf = aiCutPreflight.value;
  if (!pf || opBusy.value || aiCutBusy.value) return;
  aiCutPreflight.value = null;
  aiCutErr.value = '';
  aiCutReview.value = null;
  aiCutBusy.value = true;
  aiCutStage.value = pf.framePlan.length ? ui('正在抽取画面帧…') : ui('正在生成智能剪辑清单…');
  const ac = new AbortController();
  aiCutAbort = ac;
  try {
    const { srcUrl, durSec, totalMs, framePlan } = pf;
    // 同步发起语音识别（自动字幕 + 口头禅/语气词检测·用户 2026-07-19）：与抽帧/出清单并行跑、不互相等；
    //   识别失败只少「自动字幕/去口头禅」这层增强（如实不带），绝不阻断智能剪辑本体。
    const asrPromise = (async () => {
      try {
        const blobs = await fetchAudioBlobs(resolveSubtitleAudioSources(project.value, null, materials.value));
        if (!blobs.length) return null;
        const r = await studioAutoSubtitle(blobs, { ext: extFromBlob(blobs[0]) });
        return r.ok && r.cues && r.cues.length ? { cues: r.cues, fillerCuts: r.fillerCuts || [] } : null;
      } catch {
        return null;
      }
    })();
    let alignment: StudioAlignRow[] = [];
    let analyzeNote = '';
    if (framePlan.length) {
      // ① 客户端逐点定格抽帧（只回传真定格成功的帧）。
      const frames = await extractFramesFromVideoUrl(srcUrl, framePlan, {
        durationSec: durSec,
        signal: ac.signal,
        onProgress: (done, total) => { aiCutStage.value = ui('正在抽取画面帧 {0}/{1}…', [done, total]); },
      });
      if (ac.signal.aborted) return;
      if (frames.length) {
        // ② 逐帧识图 + 多模态对齐（识图走当前对话模型那口；不支持看图时后端自动降级为仅字幕/语音对齐并如实注明）。
        aiCutStage.value = ui('正在理解画面内容…');
        const aligned = await studioAnalyze({ frames, subtitles: subtitleCuesForContext() });
        if (ac.signal.aborted) return;
        if (aligned.mode === 'analyze') {
          alignment = aligned.alignment;
          analyzeNote = aligned.note || '';
        }
      } else {
        analyzeNote = ui('未能从这段视频抽到可识别的画面帧，已仅凭时长与字幕给出建议。');
      }
    }
    // ③ 对话模型出 EDL（后端会安全校验；产不出合法清单则降级到光标空闲段自动剪，没遥测则如实回不合格）。
    aiCutStage.value = ui('正在生成智能剪辑清单…');
    const res = await studioEdit({ totalMs, alignment });
    if (ac.signal.aborted) return;
    // ④ 等语音识别收尾（与上面几步并行跑的）：口头禅/语气词段并入剪辑清单一起剪（与 AI 废段同一次应用·同源时间轴）
    const asr = await asrPromise;
    if (ac.signal.aborted) return;
    aiCutAsr.value = asr;
    const fillerSegs = (asr?.fillerCuts || []).map((f, i) => ({
      segId: `fil${i}`,
      start: f.start,
      end: f.end,
      action: 'cut' as const,
      reason: f.reason || ui('口头禅/语气词（整句无实义内容·自动检测）'),
    }));
    const segs = ([...(res.edl?.segments || []), ...fillerSegs] as StudioEdlSegment[]).sort((a2, b2) => a2.start - b2.start);
    const asrBits: string[] = [];
    if (asr?.cues.length) asrBits.push(ui('已识别出 {0} 句字幕（确认后自动落到字幕轨）', [asr.cues.length]));
    if (fillerSegs.length) asrBits.push(ui('检测到 {0} 处口头禅/语气词，已并入剪辑清单一并剪掉', [fillerSegs.length]));
    aiCutReview.value = {
      source: res.source,
      segments: segs,
      summary: summarizeEdl(segs),
      beforeSec: totalDuration(project.value),
      afterSec: totalDuration(applyEdlToTimeline(project.value, segs)),
      validation: res.validation,
      note: [analyzeNote, res.note, ...asrBits].filter(Boolean).join('　'),
    };
  } catch (e) {
    if ((e as { name?: string })?.name !== 'AbortError') {
      aiCutErr.value = (e as Error)?.message || ui('智能剪辑未成功，请稍后重试。');
    }
  } finally {
    aiCutBusy.value = false;
    aiCutStage.value = '';
    aiCutAbort = null;
  }
}

/** 预确认卡上「取消」：还没抽帧、没识图、没出清单——一分额度没花，直接撤下（诚实：没花就是没花）。 */
function cancelAiCutPreflight() {
  aiCutPreflight.value = null;
}

/** 「停止」：中断进行中的抽帧/识图/出清单（各步共用同一 AbortSignal，且网络返回后再查一次已取消就丢弃结果）。 */
function cancelAiCut() {
  if (aiCutAbort) aiCutAbort.abort();
}

/** 复核后确认：先落自动字幕（还没有字幕轨且识别到了逐句字幕时），再把「AI 废段 + 口头禅」剪辑决策整份落到时间线
 * （commit＝一次可撤销的整份替换，字幕随剪辑一起前移对齐·与手动编辑同一撤销栈）；随后异步接力「重点句自动配图/配视频」。 */
function applyAiCut() {
  const r = aiCutReview.value;
  if (!r) return;
  const asr = aiCutAsr.value;
  // ① 还没有字幕轨且识别到了逐句字幕 → 先建字幕轨（此刻时间线==源时间；剪辑会把字幕一起前移对齐·用户 2026-07-19 自动加字幕）
  let p = project.value;
  let addedSubs = 0;
  const hasSubs = p.tracks.some((t) => t.kind === 'text' && t.clips.length > 0);
  if (!hasSubs && asr && asr.cues.length) {
    const added = addSubtitleTrack(p, asr.cues.map((c) => ({ start: c.start / 1000, end: c.end / 1000, text: c.text })));
    p = added.project;
    addedSubs = asr.cues.length;
  }
  // ② 剪辑决策（含口头禅剪切段）整份落到时间线——字幕轨已先落，随剪辑一起前移、绝不「画面剪短了字幕还按老时间飘」
  if (r.segments.length) p = applyEdlToTimeline(p, r.segments);
  if (p !== project.value) commit(p);
  aiCutReview.value = null;
  aiCutAsr.value = null;
  // ③ 重点句自动配图/配视频（异步接力·不阻塞继续编辑；各步失败如实记进小结、绝不连累其它步）
  void runAutoHighlights(addedSubs);
}

/**
 * 应用剪辑后的接力（用户 2026-07-19）：对话模型从当前字幕里挑出「重要句自动配图、关键句自动生视频」，
 * 都以画中画落在那句字幕出现的时刻、内容取自那句字幕本身（关联性强）；**生成的视频自动去声**（不与原视频声音重叠）。
 * 没配对话/生图/视频模型或生成失败 → 如实在小结里说明跳过哪一步，绝不编造、绝不连累已完成的剪辑与字幕。
 */
async function runAutoHighlights(addedSubs: number) {
  const notes: string[] = [];
  if (addedSubs > 0) notes.push(ui('已自动加上 {0} 句字幕', [addedSubs]));
  // 读剪后时间线上的字幕（已是成片时间轴·配图/配视频就按这个时刻落）
  const subs = exportSubtitleCues(project.value).filter((c) => c.text.trim());
  if (!subs.length) {
    if (notes.length) aiAutoNote.value = notes.join('；') + '。';
    return;
  }
  aiAutoBusy.value = true;
  aiAutoNote.value = '';
  try {
    aiAutoStage.value = ui('正在挑选重点句…');
    let picks: { images: number[]; videos: number[] } | null = null;
    try {
      picks = await studioPickHighlights(
        subs.map((c) => ({ start: Math.round(c.start * 1000), end: Math.round(c.end * 1000), text: c.text })),
        { wantImages: 3, wantVideos: 1 },
      );
    } catch {
      picks = null; // 没配对话模型/挑选失败 → 跳过这步（如实记小结）
    }
    if (!picks || (!picks.images.length && !picks.videos.length)) {
      notes.push(ui('没配对话模型或没挑出重点句，自动配图/配视频这一步跳过（字幕与剪辑已完成）'));
      aiAutoNote.value = notes.join('；') + '。';
      return;
    }
    let imgOk = 0;
    let vidOk = 0;
    for (const idx of picks.images) {
      const cue = subs[idx];
      if (!cue) continue;
      aiAutoStage.value = ui('正在为第 {0} 句生成配图…', [idx + 1]);
      if (await autoIllustrateAt(cue.text, cue.start, Math.max(0.5, cue.end - cue.start))) imgOk++;
    }
    for (const idx of picks.videos) {
      const cue = subs[idx];
      if (!cue) continue;
      aiAutoStage.value = ui('正在为第 {0} 句生成视频（较慢，请稍候）…', [idx + 1]);
      if (await autoVideoAt(cue.text, cue.start, Math.max(0.5, cue.end - cue.start))) vidOk++;
    }
    const done: string[] = [];
    if (imgOk) done.push(ui('{0} 张配图', [imgOk]));
    if (vidOk) done.push(ui('{0} 段生成视频（已自动去声）', [vidOk]));
    notes.push(
      done.length
        ? ui('已为重点句自动配上 {0}——都落在对应字幕出现的时刻、画面内容就取自那句字幕；可在预览里拖动改位/拖角缩放、可撤销', [done.join('、')])
        : ui('配图/配视频没生成成功（没配生图/视频模型或生成失败），字幕与剪辑已完成'),
    );
    aiAutoNote.value = notes.join('；') + '。';
  } finally {
    aiAutoBusy.value = false;
    aiAutoStage.value = '';
  }
}

/** 给某句字幕自动生成一张配图、以画中画落在这句字幕出现的时刻与时长（内容取自这句字幕·关联性强）。成功 true；任何失败 false（上层如实计数）。 */
async function autoIllustrateAt(text: string, start: number, dur: number): Promise<boolean> {
  try {
    const aspect = explicitAspect();
    const res = await studioIllustrate(text, aspect ? { aspect } : undefined);
    const img = res.images && res.images[0];
    const dataUrl = img ? studioImageUrl(img) : '';
    if (!dataUrl) return false;
    const blob = await (await fetch(dataUrl)).blob();
    const url = URL.createObjectURL(blob);
    importedObjectUrls.push(url);
    const dim = await probeImageDims(url);
    matSeq += 1;
    const label = text.length > 12 ? text.slice(0, 12) + '…' : text;
    const m: Material = { id: `mat-img-${Date.now()}-${matSeq}`, name: `配图·${label}`, kind: 'image', url, width: dim.w || undefined, height: dim.h || undefined };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    let p = project.value;
    const r = addTrack(p, 'video');
    p = r.project;
    matSeq += 1;
    const clipId = `clip-img-${Date.now()}-${matSeq}`;
    const box = pipDefaultBox(m.width || 0, m.height || 0, p.canvas.width, p.canvas.height);
    p = addClip(p, r.trackId, { id: clipId, materialId: m.id, start, duration: dur, inPoint: 0, box, sourceText: text });
    commit(p);
    return true;
  } catch {
    return false;
  }
}

/** 给某句字幕自动生成一段视频（先按这句字幕出图、再以图+字幕生视频·关联性强）以画中画落在它的时刻——**自动去声**（不与原视频声音重叠·用户 2026-07-19）。成功 true；任何失败 false。 */
async function autoVideoAt(text: string, start: number, dur: number): Promise<boolean> {
  try {
    const aspect = explicitAspect();
    const res = await studioIllustrate(text, aspect ? { aspect } : undefined);
    const img = res.images && res.images[0];
    const dataUrl = img ? studioImageUrl(img) : '';
    if (!dataUrl) return false;
    const imgBlob = await (await fetch(dataUrl)).blob();
    const imgUrl = URL.createObjectURL(imgBlob);
    const { b64, mime } = await urlToBase64(imgUrl);
    URL.revokeObjectURL(imgUrl);
    if (!b64) return false;
    const res2 = await studioImageToVideo(b64, mime, text, aspect ? { aspect } : undefined);
    const v = res2.video;
    if (!v || !v.b64) return false;
    const vblob = await (await fetch(`data:${v.mime || 'video/mp4'};base64,${v.b64}`)).blob();
    const vurl = URL.createObjectURL(vblob);
    importedObjectUrls.push(vurl);
    const meta = await probeVideoMeta(vurl);
    const vdur = meta.dur > 0 ? meta.dur : Math.max(0.5, v.seconds || dur);
    matSeq += 1;
    const label = text.length > 12 ? text.slice(0, 12) + '…' : text;
    const m: Material = { id: `mat-i2v-${Date.now()}-${matSeq}`, name: `视频·${label}`, kind: 'video', url: vurl, width: meta.w || undefined, height: meta.h || undefined, durationSec: vdur };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    let p = project.value;
    const r = addTrack(p, 'video');
    p = r.project;
    matSeq += 1;
    const clipId = `clip-i2v-${Date.now()}-${matSeq}`;
    const box = pipDefaultBox(m.width || 0, m.height || 0, p.canvas.width, p.canvas.height);
    // effects:[mute]＝自动去声：预览里这段就哑、导出时它的原声也不混进成片（不与原视频声音重叠·用户 2026-07-19）
    p = addClip(p, r.trackId, { id: clipId, materialId: m.id, start, duration: vdur, inPoint: 0, box, sourceText: text, effects: [{ type: 'mute' }] });
    commit(p);
    return true;
  } catch {
    return false;
  }
}

/** 放弃这份 AI 清单（不改时间线）。 */
function discardAiCut() {
  aiCutReview.value = null;
}

function selectClip(id: string) {
  selectOnly(id);
}

const EPS = 1e-6;
/** 方向键微调播放头的最小步长（约一帧＝1/30 秒）。 */
const FRAME_STEP = 1 / 30;

/** 时间轴上「起点严格晚于 afterStart」的最近片段（供播放跨剪辑点顺放·跳到下一段片头）。找不到返回 null。 */
function nextClipStartAfter(afterStart: number): Clip | null {
  let best: Clip | null = null;
  for (const tr of project.value.tracks) {
    for (const c of tr.clips) {
      if (c.start > afterStart + EPS && (!best || c.start < best.start)) best = c;
    }
  }
  return best;
}

/**
 * 预览跟随时间线：把 <video> 定到「播放头此刻该取的素材帧」。
 * 单轨单素材（录像本身即素材）→ 取帧时间即录像的 currentTime。落在空档/片外则不硬跳（预览定格在原帧）。
 * 拖播放头、任何编辑落定后都调它，让预览「所见即所改」。
 */
function syncPreview() {
  const v = curVideo();
  if (!v) { syncPreviewMedia(); return; }
  // 只按底轨此刻的画面定格底轨 <video>；落在底轨空档/结尾之后（只剩配乐/画中画）时不硬跳，底轨 <video> 定格在原帧，画面交给画中画层、声音交给音频层。
  const hit = baseVideoFrameAt(project.value, playhead.value);
  if (hit && !isImageBaseClip(hit.clip)) { // 静图片段（智能封面）：<video> 定不了帧·画面由 <img> 层显示，不动播放器（防把图当视频 seek 卡死）
    const target = Math.min(hit.sourceTime, isFinite(v.duration) ? v.duration : hit.sourceTime);
    if (Math.abs(v.currentTime - target) > 0.02) v.currentTime = target;
  }
  syncPreviewMedia(); // 底轨定完帧，画中画小窗一并跟到位（所见即所得·多轨叠加）
}

/**
 * 让每块画中画小窗 + 每条音频轨（配音/配乐）跟住播放头（所见即所得·多轨叠加版）：把每个叠加 <video> / 音频 <audio> 定到它此刻该取的源秒（sourceTime），
 *   并与底轨预览同起同停、同倍速。>0.05s 才纠偏（免频繁 seek 卡顿）。
 *   叠加层预览里放它自己的原声、音频轨预览里放配音/配乐的声（都与导出「各轨混进成片音轨」一致·所见即所得）——这样「桌面录系统声、摄像头录你的话音」这类双轨录制，
 *   讲话声（摄像头叠加轨）与字幕配音（音频轨）预览里都听得到，不再只有导出才有；全局静音或本段挂「去掉声音/来回循环」时才随之哑（与 :muted 绑定一致·双保险）。
 *   底轨定帧（syncPreview）、播放推进（onTimeUpdate）、播放/暂停翻转、叠加/音频集合变化后各调一次，够稳。都为空时此函数空转、零开销。
 */
function syncPreviewMedia() {
  for (const ov of activeOverlays.value) {
    const el = overlayEls.get(ov.key);
    if (!el) continue; // 元素尚未挂载（本轮刚出现的小窗）——@loadeddata / 下一次播放头推进会补上
    el.muted = previewMuted.value || ov.muted; // 双保险：部分浏览器不认 :muted 动态绑定，命令式再钉一次（与底轨预览 line 2116 同法）
    const target = Math.min(ov.sourceTime, isFinite(el.duration) ? el.duration : ov.sourceTime);
    if (Math.abs(el.currentTime - target) > 0.05) {
      try { el.currentTime = target; } catch { /* 叠加素材 metadata 未就绪时忽略这次纠偏 */ }
    }
    el.playbackRate = previewPlaybackRate.value * (ov.rate || 1); // 与底轨同倍速 × 本段变速（画中画变速也所见即所得），两次纠偏间也别相对底轨漂移
    el.volume = Math.max(0, Math.min(1, ov.fadeOp ?? 1)); // 淡入淡出：音量随画面一起淡（与导出 fade+afade 同口径·所见即所得）
    if (playing.value) { if (el.paused) el.play().catch(() => {}); }
    else if (!el.paused) el.pause();
  }
  // 音频轨（字幕配音/配乐）：无画面，只把声音同步放出来——预览听得到＝导出听得到，绝不预览哑、只导出才有声（与 activeAudios/audioEls 配套）。
  for (const au of activeAudios.value) {
    const el = audioEls.get(au.key);
    if (!el) continue; // 元素尚未挂载（本轮刚出现的音频片段）——@loadeddata / 下一次播放头推进会补上
    el.muted = previewMuted.value || au.muted; // 全局静音或本段挂「去掉声音」时哑
    const target = Math.min(au.sourceTime, isFinite(el.duration) ? el.duration : au.sourceTime);
    if (Math.abs(el.currentTime - target) > 0.05) {
      try { el.currentTime = target; } catch { /* 音频 metadata 未就绪时忽略这次纠偏 */ }
    }
    el.playbackRate = previewPlaybackRate.value * (au.rate || 1); // 与底轨同倍速 × 本段变速（配音/配乐变速也所见即所得）
    // 淡入淡出（与引擎 _fade_duration_for 同式）：音量随窗口淡入/淡出·没挂＝1
    let aFade = 1;
    if (au.fade && au.clipDur > 0) {
      const fd = Math.max(0.1, Math.min(0.6, au.clipDur / 3));
      const rel = playhead.value - au.clipStart;
      if (rel < fd) aFade = Math.max(0, rel / fd);
      else if (rel > au.clipDur - fd) aFade = Math.max(0, (au.clipDur - rel) / fd);
    }
    el.volume = Math.max(0, Math.min(1, aFade));
    if (playing.value) { if (el.paused) el.play().catch(() => {}); }
    else if (!el.paused) el.pause();
  }
}

/** 让「模糊铺满」的模糊背景层跟住前景 <video> 的时钟与播放/暂停——背景已重度高斯模糊，无需帧级精确，
 *  >0.05s 才纠偏（避免频繁 seek）。前景 seeked / timeupdate / 播放态翻转 / 背景层刚就绪 时各调一次，够稳。 */
function mirrorPreviewBg() {
  const bg = previewBgEl.value;
  const fg = curVideo();
  if (!bg || !fg) return;
  if (Number.isFinite(fg.currentTime) && Math.abs(bg.currentTime - fg.currentTime) > 0.05) {
    try { bg.currentTime = fg.currentTime; } catch { /* 背景 metadata 未就绪时忽略这次纠偏 */ }
  }
  if (fg.paused) { if (!bg.paused) bg.pause(); }
  else if (bg.paused) { bg.play().catch(() => {}); }
}

/** 停掉尾段时钟（撤旗+取消定时+清计时基准）。任何收尾/暂停/交回底轨前先调它，杜绝残留的 rAF 继续推播放头。 */
function stopTailClock() {
  tailActive.value = false;
  if (tailRaf) { cancelAnimationFrame(tailRaf); tailRaf = 0; }
  tailLastTs = 0;
}

/**
 * 进入「尾段时钟」：底轨（主视频）此刻没画面、但整条时间线（配乐/画中画）还没放完时调它，
 *   由一个自走的 rAF 定时时钟接着推播放头，让配乐/画中画继续放到整条真正的末尾（预览像导出成片一样完整，不再卡在主视频结尾早停）。
 * 若其实已到整条末尾→ 不进尾段，照常收尾：开了循环就回整条开头续放，否则停在末尾。
 */
function enterTailClock() {
  const v = curVideo();
  if (playhead.value >= timelineTotal.value - EPS) {
    stopTailClock();
    if (loopPlay.value) {
      const first = nextClipStartAfter(-Infinity);
      if (first) { playhead.value = first.start; beginPlaybackAtPlayhead(); return; } // 回整条开头续放（开头是配乐/画中画就再走尾段）
    }
    playing.value = false;
    if (v && !v.paused) v.pause();
    syncPreviewMedia(); // 停到末尾，暂停所有配乐/画中画
    return;
  }
  tailActive.value = true;   // 先立旗：下面 v.pause() 触发的 @pause 要靠它让位，别把 playing 置否连累配乐停
  playing.value = true;      // 尾段仍算「播放中」：配乐/画中画 <audio>/<video> 继续放（syncPreviewMedia 据此不暂停它们）
  if (v && !v.paused) v.pause(); // 底轨没画面了，底轨 <video> 停住（它的声音本就该由音频轨接管）
  syncPreviewMedia();        // 让配乐/画中画立刻继续放
  tailLastTs = 0;
  if (tailRaf) cancelAnimationFrame(tailRaf);
  tailRaf = requestAnimationFrame(tailClockTick);
}

/** 尾段时钟每帧：按真实两帧间隔（乘倍速）前进播放头，交纯函数 tailClockStep 定夺——继续走 / 交回底轨 / 到头收尾 / 循环回头。 */
function tailClockTick(now: number) {
  if (!tailActive.value) return; // 已被暂停/卸载
  if (!tailLastTs) tailLastTs = now; // 本段第一帧只对时、不前进（dt=0）
  const dt = Math.max(0, (now - tailLastTs) / 1000) * previewPlaybackRate.value;
  tailLastTs = now;
  const step = tailClockStep(project.value, playhead.value, dt, loopPlay.value);
  playhead.value = step.playhead;
  if (step.action === 'run') {
    syncPreviewMedia();          // 配乐/画中画跟住新播放头继续放
    tailRaf = requestAnimationFrame(tailClockTick);
  } else if (step.action === 'resume') {
    resumeBaseVideoPlayback();   // 前进中又撞上底轨片段起点 → 交回底轨 <video> 逐帧放
  } else if (step.action === 'loop') {
    stopTailClock();
    beginPlaybackAtPlayhead();    // 播放头已在整条开头：有底轨画面交回 <video>，否则重起尾段
  } else {
    stopTailClock();             // 'stop'：停在整条末尾
    playing.value = false;
    syncPreviewMedia();          // 暂停所有配乐/画中画
  }
}

/** 从尾段交回底轨 <video>：底轨在当前播放头处又有画面了，seek 到它该取的源秒并续播（素材若换了，previewMaterialUrl 的 watch 载入后会补 seek/play）。
 *  撞上的是静图片段（智能封面）→ 不交回 <video>（解不了静图），继续尾段时钟带着走（画面由 <img> 层显示·与导出同画面）。 */
function resumeBaseVideoPlayback() {
  stopTailClock();
  const v = curVideo();
  if (!v) { playing.value = false; return; }
  playing.value = true;
  const hit = baseVideoFrameAt(project.value, playhead.value);
  if (hit && isImageBaseClip(hit.clip)) { enterTailClock(); return; }
  if (hit) {
    const target = Math.min(hit.sourceTime, isFinite(v.duration) ? v.duration : hit.sourceTime);
    try { v.currentTime = target; } catch { /* metadata 未就绪，watch 载入后会补 seek */ }
  }
  v.playbackRate = previewPlaybackRate.value;
  v.play().catch(() => {});
}

/** 从当前播放头起播：底轨此刻有画面→交底轨 <video> 逐帧放；只剩配乐/画中画→交尾段时钟带着放。起播/循环回头共用这一处判定。
 *  底轨是静图片段（智能封面）也算「底轨没画面」——静图没有播放时钟，交尾段同款定时时钟带着走（画面由 baseImageFrame 的 <img> 层显示）。 */
function beginPlaybackAtPlayhead() {
  const v = curVideo();
  if (!v) return;
  const f = baseVideoFrameAt(project.value, playhead.value);
  if (f && !isImageBaseClip(f.clip)) {
    syncPreview();
    v.playbackRate = previewPlaybackRate.value; // 新拉起的 <video> 默认 1 倍，起播前把「手动倍速 × 本段变速」补回去
    v.play().catch(() => {});
  } else {
    enterTailClock(); // 底轨没画面/是静图片段、只剩配乐/画中画（或整条已到末尾）→ 尾段时钟接手（含收尾/循环判定）
  }
}

function togglePlay() {
  const v = curVideo();
  if (!v) return;
  if (tailActive.value) { stopTailClock(); playing.value = false; syncPreviewMedia(); return; } // 尾段播放中按一下＝暂停
  if (v.paused) {
    // 播放头落在「什么都没有」处（整条空档 / 片尾之后）→ 先跳到下一段起点；一段都没有→无从播起；
    // 已停在整条末尾→ 从整条开头重播（到底再按＝从头看，符合常见播放器直觉）。跳好后交 beginPlaybackAtPlayhead 定夺底轨/尾段。
    if (!sourceTimeAt(project.value, playhead.value)) {
      const nxt = nextClipStartAfter(playhead.value) ?? nextClipStartAfter(-Infinity);
      if (!nxt) return; // 整条时间线一段都没有，无从播起
      playhead.value = nxt.start;
    }
    beginPlaybackAtPlayhead();
  } else v.pause();
}

/** 预览倍速循环切换：0.5→1→1.5→2→回 0.5，只作用于试听、导出成片的节奏分毫不变。 */
function cycleRate() {
  const steps = [0.5, 1, 1.5, 2];
  const i = steps.indexOf(previewRate.value);
  previewRate.value = steps[(i + 1) % steps.length];
  { const v = curVideo(); if (v) v.playbackRate = previewPlaybackRate.value; } // 连带本段变速一起生效
}

/** 预览静音开关：只让这里的试听变哑（含各画中画叠加层），导出成片时声音照旧从源重编、分毫不受影响。 */
/** 底轨淡入淡出时音量随画面一起淡（previewFadeOpacity＝黑遮罩浓度：0＝全亮·1＝全黑）——与导出 fade+afade 同口径（所见即所得·绝不画面淡了声音还满格）。 */
watch(previewFadeOpacity, (v) => {
  const el = curVideo();
  if (el) el.volume = Math.max(0, Math.min(1, 1 - v));
});

function toggleMute() {
  previewMuted.value = !previewMuted.value;
  { const v = curVideo(); if (v) v.muted = previewMuted.value; } // 兜底：即便某些浏览器不认 :muted 绑定，也确保真静音
  syncPreviewMedia(); // 画中画小窗的原声也随全局静音一起哑/复响（syncPreviewMedia 里按 previewMuted||ov.muted 重钉每个叠加 <video>）
}

/**
 * 播放时把「录像时钟」映射回「时间线播放头」，并跨剪辑点单轨顺放：
 *   活跃片段内→ playhead = clip.start + (currentTime − clip.inPoint)；
 *   走到片尾/落在空档→ 跳到下一段片头（seek 录像到它的入点、播放头落到它的起点），没有下一段就停。
 * 只在播放中驱动——暂停时的编程 seek（syncPreview）绝不反向拽动播放头（否则自相打架）。
 */
// —— A/B 预换班（用户 2026-07-20 真机坑「剪辑后预览在分割线那里卡住」）：跨段不再临时 seek——
//   距段尾不到 PRESEEK_AHEAD_S 秒就把备机预 seek 到下一段入点（后台缓冲+解码），段尾直接换班（备机已备好帧、即点即播）。
const PRESEEK_AHEAD_S = 0.9;
const nextPrimed = ref<{ t: number } | null>(null); // 备机已为哪条时间线边界（起点秒）备好帧（null＝没备）

/** 距段尾不远时把备机预 seek 到下一段入点（同一逻辑只这一处·幂等：同一边界只备一次）。 */
function primeNextBoundary(cur: { clip: Clip }) {
  const nb = nextBaseVideoStartAfter(project.value, cur.clip.start);
  if (nb === Infinity) { nextPrimed.value = null; return; }
  if (nextPrimed.value?.t === nb) return; // 这条边界已经备好
  const f2 = baseVideoFrameAt(project.value, nb);
  const sb = standbyVideo();
  if (!f2 || !sb) { nextPrimed.value = null; return; }
  if (isImageBaseClip(f2.clip)) { nextPrimed.value = null; return; } // 下一段是静图片段（智能封面）：不预装进 <video>（解不了）——到点交尾段时钟（onTimeUpdate 里判定）
  const url = resolveMaterialUrl(materials.value, f2.clip.materialId, '');
  if (!url) { nextPrimed.value = null; return; }
  try {
    if (sb.dataset.curMat !== url) { sb.dataset.curMat = url; sb.src = studioPreviewSrc(url); sb.load(); } // 备机同走轻量代理（跨分割点换班即播·见 applyPreviewSrc）
    // 代理取不到→一次性退回原片（与正班 onErr 同一条双保险·备机黑不得）
    sb.onerror = () => { if (sb.dataset.curMat === url) { sb.onerror = null; sb.src = url; sb.load(); } };
    sb.currentTime = f2.sourceTime; // 提前 seek 到位：浏览器在后台缓冲/解码，段尾换班即播、不再临时等解码
    nextPrimed.value = { t: nb };
  } catch { nextPrimed.value = null; }
}

/** 段尾换班：备机已备好帧（readyState≥2）→ 正班暂停藏起、备机即播成正班。没备好＝false（调用方退回临时 seek 老路）。 */
function swapToPrimed(): boolean {
  const primed = nextPrimed.value;
  const sb = standbyVideo();
  if (!primed || !sb || sb.readyState < 2) return false;
  const v = curVideo();
  if (v) v.pause();
  activeVideoIdx.value = 1 - activeVideoIdx.value;
  const nv = curVideo();
  if (!nv) return false;
  nv.muted = previewMuted.value || activeClipMuted.value;
  nv.playbackRate = previewPlaybackRate.value;
  nv.play().catch(() => {});
  nextPrimed.value = null;
  return true;
}

/** 底轨 <video> 播放推进：本段放完就跨段续放（A/B 预换班优先·没有就临时 seek）；底轨没画面则跳下一段或交尾段时钟。 */
function onTimeUpdate(e: Event) {
  const v = curVideo();
  if (!v || e.target !== v) return; // 只认正班那台（备机预 seek 时的时钟事件不驱动播放头）
  if (!playing.value || tailActive.value) return; // 尾段时钟接管期间，底轨 <video> 的 timeupdate 不参与驱动（免两边打架）
  mirrorPreviewBg(); // 播放中把模糊背景层的时钟跟住前景（仅「模糊铺满」档有背景层，其余为空操作）
  const cur = baseVideoFrameAt(project.value, playhead.value);
  if (!cur) {
    // 底轨此刻没画面：后面底轨还有片段→跳过去续放；否则（只剩配乐/画中画尾段或彻底到底）→ 交尾段时钟
    const nb = nextBaseVideoStartAfter(project.value, playhead.value);
    if (nb !== Infinity) {
      const f2 = baseVideoFrameAt(project.value, nb);
      playhead.value = nb;
      if (f2 && isImageBaseClip(f2.clip)) { enterTailClock(); return; } // 下一段是静图片段：交定时时钟走（<img> 层显示）
      if (f2) v.currentTime = f2.sourceTime; // 对到该底轨片头的入点
      return;
    }
    enterTailClock();
    return;
  }
  const clipEnd = cur.clip.start + cur.clip.duration;
  const mapped = cur.clip.start + (v.currentTime - cur.clip.inPoint);
  if (clipEnd - mapped <= PRESEEK_AHEAD_S) primeNextBoundary(cur); // 快到分割点了：先把备机预 seek 到下一段（后台解码）
  if (mapped >= clipEnd - EPS) {
    // 底轨这段放完：底轨后面还有片段→跳过去续放（备机已备好帧就直接换班·无缝）；否则→交尾段时钟
    const nb = nextBaseVideoStartAfter(project.value, cur.clip.start);
    if (nb !== Infinity) {
      if (nextPrimed.value && Math.abs(nextPrimed.value.t - nb) < 0.05 && swapToPrimed()) {
        playhead.value = nb;
        return;
      }
      const f2 = baseVideoFrameAt(project.value, nb);
      playhead.value = nb;
      if (f2 && isImageBaseClip(f2.clip)) { enterTailClock(); return; } // 下一段是静图片段：交定时时钟走（<img> 层显示）
      if (f2) v.currentTime = f2.sourceTime;
      return;
    }
    playhead.value = clipEnd;
    enterTailClock();
    return;
  }
  playhead.value = Math.max(cur.clip.start, mapped);
}

/** 底轨 <video> 暂停事件：尾段时钟主动暂停它时（非用户操作）不改 playing——否则配乐/画中画会被 syncPreviewMedia 跟着停。 */
function onPreviewPause(e: Event) {
  if (tailActive.value) return;
  if (e.target !== curVideo()) return; // 备机被换班暂停不置否（正班那台才算数）
  playing.value = false;
}

/** 底轨 <video> 播到自身结尾：整条时间线（配乐/画中画）还没完就交尾段时钟接着走，别停在主视频结尾；已到整条末尾才真停。 */
function onPreviewEnded(e: Event) {
  if (tailActive.value) return;
  if (e.target !== curVideo()) return;
  if (playing.value && playhead.value < timelineTotal.value - EPS) { enterTailClock(); return; }
  playing.value = false;
}

/**
 * 把播放头跳到绝对时刻 t（夹紧 >=0），并让预览定格过去——键盘导航/时间码输入/点标尺共用这一条。
 * 播放中不硬 seek 预览（交给 onTimeUpdate 的顺放循环，免得两边打架）；暂停时才据 sourceTimeAt 定格。
 */
function seekTo(t: number) {
  const wasTail = tailActive.value; // 跳转前是否正由「尾段时钟」放（配乐/画中画比主视频长的那截尾巴）
  if (wasTail) stopTailClock();     // 先停尾段 rAF：它以旧播放头为准，跳转后若不停会带着底轨那张定格图空爬（按 Home / 点回视频段都会中招）
  playhead.value = Math.min(Math.max(0, t), timelineTotal.value); // 夹在 [0, 片尾]：方向键/输入/点标尺都别把播放头顶进片尾之外的空档
  if (playing.value) {
    if (wasTail) beginPlaybackAtPlayhead(); // 跳转前在放：从新位置重定「底轨有画面就接着播 <video>·只剩配乐就重起尾段」（底轨正常播放中跳转仍走老路子·由 <video> 时钟自校·不动·零回归）
  } else syncPreview();             // 暂停态：定格预览到新位置
}

/**
 * 让播放头始终留在时间线可视范围内：只在它逼近/越出左右边缘时才滚动跟随（留 40px 余量），
 * 舒适地待在中间时不动——这样暂停时手动横向滚动查看别处不会被硬拽回来（播放头没动＝不触发）。
 */
function keepPlayheadInView() {
  const host = scrollEl.value;
  if (!host) return;
  const x = px(playhead.value);
  const left = host.scrollLeft;
  const margin = 40;
  if (x < left + margin) host.scrollLeft = Math.max(0, x - margin);
  else if (x > left + host.clientWidth - margin) host.scrollLeft = x - host.clientWidth + margin;
}
// 播放头一动就跟随（播放推进 / Home·End / 走带钮 / 点标尺都经它，集中一处不重复）。
watch(playhead, () => keepPlayheadInView());
// 播放头一动，画中画小窗一并跟到该刻取帧（flush:'post'＝在 DOM 更新后跑，这样本轮刚出现的小窗元素已挂载、能拿到）。恒无叠加轨时空转。
watch(playhead, () => syncPreviewMedia(), { flush: 'post' });
// 前景播放/暂停一翻转，就把模糊背景层与所有画中画小窗一并带上/停下（含片尾自动暂停）。
watch(playing, () => { mirrorPreviewBg(); syncPreviewMedia(); });
// 刚切到「模糊铺满」档、背景层挂出来后，把它对齐到前景当前帧（暂停时也要对上，别露出别的帧）。
watch(showBlurBg, (on) => { if (on) nextTick(() => mirrorPreviewBg()); });
// 选中的片段一变，就清掉上一次「字幕→配音」的回执——那句话是针对上一句字幕的，别让它挂在别的片段下误导。
watch(selectedClipId, () => { ttsNote.value = ''; illustrateNote.value = ''; i2vNote.value = ''; });

/** 时间码输入框键入秒数→精确跳转（非数字忽略）。 */
function applySeek(raw: string) {
  const v = parseFloat(raw);
  if (!Number.isFinite(v)) return;
  seekTo(v);
}

/** 点标尺/轨道空白处→把播放头跳到那个时间，并让预览定格过去。 */
function seekFromEvent(e: PointerEvent) {
  const host = scrollEl.value;
  if (!host) return;
  const rect = host.getBoundingClientRect();
  const x = e.clientX - rect.left + host.scrollLeft;
  seekTo(pxToTime(x, pxPerSec.value)); // 定格预览到该刻的时间线取帧（据 sourceTimeAt·不再原样跟录像时钟）
}

// —— 左键框选（框选多选·用户 2026-07-17）：在轨道空白处按住左键拖出一个框，把框到的片段一起选中；只是点一下没拖动＝跳播放头（保留原行为）。 ——
//   片段本身带 @pointerdown.stop（按在片段上不会触发框选），故框选只从「轨道空白背景」发起，与拖片段/点标尺各行其道、互不打架。
const marquee = ref<{ x: number; y: number; w: number; h: number } | null>(null); // 框选矩形（相对 .se-tracks 容器·像素）·null＝没在框选
let marqueeStartClient: { x: number; y: number } | null = null; // 起点（视口坐标·命中检测用各 .se-clip 的视口 rect）
let marqueeMoved = false; // 是否真拖出了框（区分「只是点一下空白」＝跳播放头）
let marqueeAdditive = false; // Ctrl/⌘ 拖框＝在现有多选基础上追加，否则＝新一批
let marqueeBaseIds: string[] = []; // 追加模式的底本（框选叠加到它上头）
/** 在轨道空白处按下：准备框选（真拖动才成框）；松手时若没拖动就当普通点击跳播放头。 */
function onTracksPointerDown(e: PointerEvent) {
  if (e.button !== 0) return; // 只认左键——右键留给别处，中键不管
  marqueeStartClient = { x: e.clientX, y: e.clientY };
  marqueeMoved = false;
  marqueeAdditive = e.ctrlKey || e.metaKey;
  marqueeBaseIds = marqueeAdditive ? [...selectedIds.value] : [];
  window.addEventListener('pointermove', onMarqueeMove);
  window.addEventListener('pointerup', onMarqueeUp);
}
/** 框选过程：算出框、把与框相交的片段选中（据各 .se-clip DOM 的真实位置·多轨也能跨轨框到）。 */
function onMarqueeMove(e: PointerEvent) {
  const host = seTracksEl.value;
  if (!marqueeStartClient || !host) return;
  const x0 = marqueeStartClient.x, y0 = marqueeStartClient.y, x1 = e.clientX, y1 = e.clientY;
  if (!marqueeMoved && Math.abs(x1 - x0) < 4 && Math.abs(y1 - y0) < 4) return; // 抖动阈值：真拖了才算框选（免手一抖就清掉选中）
  marqueeMoved = true;
  const left = Math.min(x0, x1), top = Math.min(y0, y1), right = Math.max(x0, x1), bottom = Math.max(y0, y1);
  const rect = host.getBoundingClientRect();
  marquee.value = { x: left - rect.left, y: top - rect.top, w: right - left, h: bottom - top }; // 换成 .se-tracks 局部坐标画框
  const hit: string[] = [];
  host.querySelectorAll('.se-clip[data-clip-id]').forEach((n) => {
    const r = (n as HTMLElement).getBoundingClientRect();
    if (r.right >= left && r.left <= right && r.bottom >= top && r.top <= bottom) { // 矩形相交＝框到
      const id = (n as HTMLElement).dataset.clipId;
      if (id) hit.push(id);
    }
  });
  selectedIds.value = marqueeAdditive ? Array.from(new Set([...marqueeBaseIds, ...hit])) : hit;
}
/** 框选松手：收尾摘监听；若全程没拖动就当普通点击（取消多选 + 跳播放头，保留原来的空白点击行为）。 */
function onMarqueeUp(e: PointerEvent) {
  window.removeEventListener('pointermove', onMarqueeMove);
  window.removeEventListener('pointerup', onMarqueeUp);
  const moved = marqueeMoved;
  marquee.value = null;
  marqueeStartClient = null;
  marqueeMoved = false;
  marqueeBaseIds = [];
  if (!moved) { clearSelection(); seekFromEvent(e); } // 只是点了下空白＝取消多选并把播放头跳过去
}

// —— 多选·批量操作（用户 2026-07-17：轨道里各类素材可 Ctrl 点选 / 左键框选多选，选好一批一次性删除 / 去声 / 清杂音 / 统一音量）——
//   单一可信来源＝selectedIds；每个批量动作把「对选中各片段的纯操作」串成一份新工程、只 commit 一次＝一步可撤销找回（删除类做完清空选中）。
/** 当前选中集合里「真实还在」的片段 id（滤掉已被删 / 撤销后不在的·绝不对幽灵片段动手）。单选时就 1 个、多选时一整批。 */
const selectedExisting = computed<string[]>(() => selectedIds.value.filter((id) => !!findClip(project.value, id)));
/** 选中集合里「带声音的片段」（素材是视频 / 音频·图片与字幕无声音）——去声 / 清杂音 / 统一音量只对它们有意义。 */
const selectedAudioIds = computed<string[]>(() => selectedExisting.value.filter((id) => {
  const loc = findClip(project.value, id);
  if (!loc) return false;
  const m = findMaterialById(materials.value, loc.clip.materialId);
  return m?.kind === 'video' || m?.kind === 'audio';
}));
const batchAudioCount = computed<number>(() => selectedAudioIds.value.length);
const canDelete = computed(() => selectedExisting.value.length > 0);
/** 这批「带声音的片段」是否都已挂了某类声音效果（用来决定批量按钮是「全部挂上」还是「再点全部摘掉」·主流剪辑式批量开关的点亮态）。 */
function batchAllHaveEffect(type: ClipEffectType): boolean {
  const ids = selectedAudioIds.value;
  if (!ids.length) return false;
  return ids.every((id) => { const loc = findClip(project.value, id); return !!loc && hasClipEffect(loc.clip, type); });
}
/** 一键给这批「带声音的片段」批量挂上 / 摘掉某类声音效果（去声 mute / 清杂音 denoise / 统一音量 loudnorm）：
 *  这批全挂了＝整批摘掉，否则＝整批补挂（已挂的保持不动）——一次落定、一步可撤销。字幕 / 图片等无声片段自动跳过（对它们没意义）。 */
function batchToggleEffect(type: ClipEffectType) {
  const ids = selectedAudioIds.value;
  if (!ids.length) return;
  const allHave = batchAllHaveEffect(type);
  let p = project.value;
  for (const id of ids) {
    const loc = findClip(p, id);
    if (!loc) continue;
    const has = hasClipEffect(loc.clip, type);
    if (allHave && has) p = removeClipEffect(p, id, type);
    else if (!allHave && !has) p = setClipEffect(p, id, type, {});
  }
  commit(p);
}

/** 撤销/重做/删除后，把选中集合里已不在的片段剔掉（属性面板显示空态·绝不指向幽灵片段·多选里被删的那些自动移除）。 */
function ensureSelectionValid() {
  const kept = selectedIds.value.filter((id) => !!findClip(project.value, id));
  if (kept.length !== selectedIds.value.length) selectedIds.value = kept;
}

/** 落定改动的底座：把「改前快照」压进 past、清空 future（铁律③·另走一路重做链就作废），再整份换成新项目。 */
function commitFrom(prevSnapshot: string, next: Project) {
  past.value = pushCommit(past.value, prevSnapshot, HISTORY_CAP);
  future.value = [];
  project.value = next;
  ensureSelectionValid();
  if (!playing.value) syncPreview(); // 编辑落定后把预览刷到新时间线的取帧（所见即所改）
}

/** 落定一次即时改动（分割/删除等·所有编辑动作的唯一出口）：以「当前项目」为改前快照。 */
function commit(next: Project) {
  commitFrom(JSON.stringify(project.value), normalizeClipOverlaps(next)); // 同轨重叠自动裁（用户 2026-07-23「同一轨道素材不能重叠」）
}

/** 撤销：past 顶那份整份换回当前，当前这份压进 future（好让重做原路返回）。past 空＝无事发生。 */
function undo() {
  if (exporting.value) return; // 导出中禁止撤销（快照在导出前已冻结·用户 2026-07-23）
  const step = popUndo(past.value, future.value, JSON.stringify(project.value));
  if (!step) return;
  past.value = step.past;
  future.value = step.future;
  project.value = JSON.parse(step.applied) as Project;
  syncStashedMaterials(); // 撤销可能把「右击删过的素材」的片段找回来了→把素材条一并请回面板（否则片段悬空、面板缺条）
  ensureSelectionValid();
  if (!playing.value) syncPreview();
}

/** 重做：future 顶那份整份换回当前，当前这份压回 past。future 空＝无事发生。 */
function redo() {
  if (exporting.value) return; // 导出中禁止重做
  const step = popRedo(past.value, future.value, JSON.stringify(project.value));
  if (!step) return;
  past.value = step.past;
  future.value = step.future;
  project.value = JSON.parse(step.applied) as Project;
  syncStashedMaterials(); // 重做可能又把某素材的片段删光了→把素材条再移出面板（与删除时的面板状态一致）
  ensureSelectionValid();
  if (!playing.value) syncPreview();
}

/** 删除选中片段（留空位·同轨其余片段位置不动）。单选删 1 段、多选一次删一整批；一步 commit 可撤销找回，删完清空选中。 */
function removeSelected() {
  const ids = selectedExisting.value;
  if (!ids.length) return;
  let p = project.value;
  for (const id of ids) p = removeClip(p, id);
  commit(p);
  clearSelection();
}

/** 波纹删除选中片段（删掉并让其后片段左移补位·不留空档）。单选删 1 段、多选一次删一整批；一步 commit 可撤销找回，删完清空选中。 */
function rippleDeleteSelected() {
  const ids = selectedExisting.value;
  if (!ids.length) return;
  let p = project.value;
  for (const id of ids) p = rippleDelete(p, id);
  commit(p);
  clearSelection();
}

/** 在播放头处把片段一刀两断（真走领域模型纯核 splitClipAt·证界面↔模型闭环·可撤销）。 */
function splitAtPlayhead() {
  const t = playhead.value;
  let target: string | null = null;
  // 优先切「选中且被播放头穿过」的片段；否则找播放头下任一片段
  if (selectedClipId.value) {
    const loc = findClip(project.value, selectedClipId.value);
    if (loc && t > loc.clip.start && t < loc.clip.start + loc.clip.duration) target = selectedClipId.value;
  }
  if (!target) {
    for (const tr of project.value.tracks) {
      const c = tr.clips.find((c) => t > c.start && t < c.start + c.duration);
      if (c) { target = c.id; break; }
    }
  }
  if (target) commit(splitClipAt(project.value, target, t));
}

// —— 时间线片段·右键菜单（用户 2026-07-16：选中片段右侧显编辑页 + 右键也能编辑这段素材·主流剪辑式）——
//   右键任一片段＝先选中它（右侧属性面板随即显示这段属性），再在光标处弹出「针对这段」的操作菜单。
//   菜单每一项都复用现成的真操作（分割 / 复制一份 / 去声·复原 / 删除 / 波纹删除 / 字幕改字），绝不摆做不到的假项。
/** 右键菜单当前状态：光标处坐标 + 锁定的目标片段 id 与其所在轨类型；null＝没开菜单。 */
const clipMenu = ref<{ x: number; y: number; clipId: string; kind: TrackKind } | null>(null);
/** 「在播放头处分割」这项能不能点：播放头得真穿过这段片段内部（和顶栏「分割」同一把尺子），否则置灰。 */
const clipMenuCanSplit = computed<boolean>(() => {
  const m = clipMenu.value;
  if (!m) return false;
  const loc = findClip(project.value, m.clipId);
  if (!loc) return false;
  const t = playhead.value;
  return t > loc.clip.start && t < loc.clip.start + loc.clip.duration;
});
/** 菜单目标这段此刻是否已「去掉声音」（决定菜单里显「去掉声音」还是「恢复声音」）。 */
const clipMenuMuted = computed<boolean>(() => {
  const m = clipMenu.value;
  if (!m) return false;
  const loc = findClip(project.value, m.clipId);
  return !!loc && hasClipEffect(loc.clip, 'mute');
});
/** 菜单目标这段是不是一张图片（据它引用的素材 kind）——决定右键菜单里是否显「一键图生视频」这一项（图片片段独有）。 */
const clipMenuIsImage = computed<boolean>(() => {
  const m = clipMenu.value;
  if (!m) return false;
  const loc = findClip(project.value, m.clipId);
  return !!loc && findMaterialById(materials.value, loc.clip.materialId)?.kind === 'image';
});
/** 菜单目标这段是不是一句字幕（text 轨）——决定右键菜单里是否显「一键配音 / 一键配图」这两项（字幕片段独有）。 */
const clipMenuIsText = computed<boolean>(() => clipMenu.value?.kind === 'text');
/** 按 Esc 关掉右键菜单（开菜单时挂到 window·关时摘掉）。
 *  BUG-11 复证（2026-08-20）：挂捕获段 + stopPropagation——菜单开着时这枚 Esc 只关菜单，
 *  全局关闭链/遮罩指令收不到，绝不顺手把整个创作台也关了（一键关两层的坑）。 */
function onClipMenuKey(e: KeyboardEvent) { if (e.key === 'Escape') { e.stopPropagation(); closeClipMenu(); } }
/** 右键片段：先选中它（右侧属性面板随即显示这段属性），再在光标处弹出操作菜单；靠边时反向收进视口不越界。 */
function openClipMenu(e: MouseEvent, clipId: string, kind: TrackKind) {
  e.preventDefault();
  selectClip(clipId);
  const MW = 224, MH = 320; // 菜单大致宽高：贴光标弹，靠右/靠下时回收，绝不弹出视口外点不到
  const x = Math.max(8, Math.min(e.clientX, window.innerWidth - MW - 8));
  const y = Math.max(8, Math.min(e.clientY, window.innerHeight - MH - 8));
  clipMenu.value = { x, y, clipId, kind };
  window.addEventListener('keydown', onClipMenuKey, true);
}
/** 关掉右键菜单并摘掉 Esc 监听。 */
function closeClipMenu() {
  if (!clipMenu.value) return;
  clipMenu.value = null;
  window.removeEventListener('keydown', onClipMenuKey, true);
}
/** 菜单某一项被点：都以菜单锁定的这段为目标（openClipMenu 已把它选中），复用现成真操作，做完即关菜单。
 *  配音/配图/图生视频三项走各自的智能动作（异步·内部有防重复点与人话回执）——这里点一下即触发，菜单随即关掉、进度在右侧属性面板里显。 */
function clipMenuAct(action: 'editText' | 'split' | 'duplicate' | 'toggleMute' | 'detachAudio' | 'delete' | 'rippleDelete' | 'voiceover' | 'illustrate' | 'imageToVideo' | 'autocut') {
  const m = clipMenu.value;
  if (!m) { return; }
  switch (action) {
    case 'editText': editClip(m.clipId, m.kind); break;
    case 'split': splitAtPlayhead(); break;
    case 'duplicate': {
      const r = duplicateClip(project.value, m.clipId);
      if (r.clipId) { commit(r.project); selectOnly(r.clipId); } // 选中新副本，接着可直接拖/改
      break;
    }
    case 'toggleMute': toggleSelEffect('mute'); break; // 复用片段效果·可撤销·导出真烧
    case 'detachAudio': detachSelectedAudio(); break; // 主流剪辑式音频分离：声音拆到独立音频轨+源片段去声（openClipMenu 已选中这段·复用同一动作）
    case 'voiceover': void voiceoverSelected(); break; // 字幕→配音（复用属性面板同一动作·openClipMenu 已选中这句字幕）
    case 'illustrate': void illustrateSelected(); break; // 字幕→配图（同上）
    case 'imageToVideo': void imageToVideoSelected(); break; // 图片→图生视频（openClipMenu 已选中这张配图）
    case 'autocut': void doAutocut(); break; // 视频→自动剪掉停顿（与右侧属性面板同一个 doAutocut·进度与成片就近显在属性面板里）
    case 'delete': removeSelected(); break;
    case 'rippleDelete': rippleDeleteSelected(); break;
  }
  closeClipMenu();
}

// —— 素材·右键删除（用户 2026-07-17：导入的素材可右击删除）——
//   右击一条「导入 / 生成的」素材卡→弹「删除素材」：连它散落在时间线各处的每一处引用片段一并挖掉（主流剪辑式删素材连带删片段），素材条移出面板。
//   「本次录像 / 摄像头」是本工程原始录像、不属于导入生成物，一律不可删（openMaterialMenu 直接不弹菜单）。
/** 「右击删除」过的素材暂存台：id → 素材（含 blob 地址）。addedMaterials 不在历史快照里，撤销/重做后据它把「片段被找回却素材条已不在面板」的素材原样请回（保住地址/名字）。 */
const deletedMaterialsStash = new Map<string, Material>();
/** 素材右键菜单状态：光标处坐标 + 目标素材 id 与名字；null＝没开。 */
const materialMenu = ref<{ x: number; y: number; materialId: string; name: string } | null>(null);
/** 按 Esc 关掉素材右键菜单（捕获段 + stopPropagation：只关菜单，不连累整个创作台·BUG-11 复证）。 */
function onMaterialMenuKey(e: KeyboardEvent) { if (e.key === 'Escape') { e.stopPropagation(); closeMaterialMenu(); } }
/** 右击素材卡：仅对「导入 / 生成的」素材弹「删除」菜单；本次录像 / 摄像头不拦原生右键、不弹菜单（不可删）。靠边时反向收进视口不越界。 */
function openMaterialMenu(e: MouseEvent, materialId: string) {
  if (!materialDeletable(materialId)) return; // 只有导入 / 生成的素材可删（本次录像 / 摄像头不弹菜单·不拦原生右键）——单一口径
  e.preventDefault();
  selectMaterial(materialId); // 顺带选中它引用的片段（右侧属性面板对上·与右击片段同口径）
  const MW = 208, MH = 92; // 菜单大致宽高：贴光标弹，靠右 / 靠下时回收，绝不弹出视口外点不到
  const x = Math.max(8, Math.min(e.clientX, window.innerWidth - MW - 8));
  const y = Math.max(8, Math.min(e.clientY, window.innerHeight - MH - 8));
  const mat = findMaterialById(materials.value, materialId);
  materialMenu.value = { x, y, materialId, name: mat?.name || ui('这条素材') };
  window.addEventListener('keydown', onMaterialMenuKey, true);
}
/** 关掉素材右键菜单并摘掉 Esc 监听。 */
function closeMaterialMenu() {
  if (!materialMenu.value) return;
  materialMenu.value = null;
  window.removeEventListener('keydown', onMaterialMenuKey, true);
}
/** 菜单里「下载素材」被点：把这条素材原样存到本机（导入的 blob: 原件、生成的 /api/media 媒体都能下·用户 2026-07-20「导入的素材可以右键下载和删除」）。 */
function downloadMaterialFromMenu() {
  const m = materialMenu.value;
  if (m) {
    const mat = findMaterialById(materials.value, m.materialId);
    const url = mat ? resolveMaterialUrl(materials.value, mat.id, activeSrcUrl.value) : '';
    if (url) {
      // 扩展名先从地址里认（/api/media/.../x.png）；blob: 一次性地址认不出→按素材类型兜底
      const ext = (url.match(/\.([a-z0-9]{2,5})(\?|#|$)/i)?.[1] || (mat?.kind === 'image' ? 'png' : mat?.kind === 'audio' ? 'mp3' : 'mp4')).toLowerCase();
      const base = (mat?.name || '素材').replace(/\.[a-z0-9]{2,5}$/i, ''); // 名字自带扩展名就摘掉·绝不叠出 a.png.png
      const a = document.createElement('a');
      a.href = url; a.download = `${base}.${ext}`;
      document.body.appendChild(a); a.click(); a.remove();
    }
  }
  closeMaterialMenu();
}
/** 菜单里「删除素材」被点：删掉锁定的这条素材（连带删时间线上引用它的所有片段），做完关菜单。 */
function deleteMaterialFromMenu() {
  const m = materialMenu.value;
  if (m) deleteMaterial(m.materialId);
  closeMaterialMenu();
}
/** 删一条导入 / 生成的素材：连它在时间线各处引用到的所有片段一并挖掉（可撤销找回·commit 内部会修正选中），素材条移出面板。
 *  先存进 stash——撤销把片段找回来时，syncStashedMaterials 会连同素材条一并请回面板，绝不留「片段在、素材条没了」的悬空引用。 */
function deleteMaterial(id: string) {
  if (id === 'rec-0' || id === 'rec-cam') return; // 录像本体不可删（护栏·与 openMaterialMenu 同口径）
  const mat = addedMaterials.value.find((m) => m.id === id);
  if (!mat) return; // 只删 addedMaterials 里的（导入 / 生成的）；派生的主素材不在此列
  // 时间线上真有片段引用它→连带删片段并入历史（可撤销·并存进 stash 以便撤销时把素材条一并请回）；
  //   只是导入没拖进轨道的一张卡（无引用）→纯移出面板即可，不往历史里塞一笔「什么都没删」的空操作。
  let referenced = false;
  for (const t of project.value.tracks) { if (t.clips.some((c) => c.materialId === id)) { referenced = true; break; } }
  if (referenced) {
    deletedMaterialsStash.set(id, mat); // 存底：撤销要靠它把素材条连同地址原样请回来
    commit(removeMaterialClips(project.value, id)); // 连带删掉时间线上引用它的所有片段（可撤销·内部 ensureSelectionValid 修正选中）
  }
  addedMaterials.value = addedMaterials.value.filter((m) => m.id !== id); // 素材条移出面板
}
/** 撤销 / 重做后同步「删过的素材」在面板的显隐（addedMaterials 不在历史快照里，故单独兜）：时间线又引用到它（撤销找回了片段）却不在面板→请回；
 *  面板还在它、时间线却已不再引用它（重做又把片段删光了）→再移出。只管 stash 里右击删过的，从没删过的素材一律不碰（零回归）。 */
function syncStashedMaterials() {
  if (deletedMaterialsStash.size === 0) return;
  const referenced = new Set<string>();
  for (const t of project.value.tracks) for (const c of t.clips) referenced.add(c.materialId);
  const list = addedMaterials.value.slice();
  let changed = false;
  for (const [id, mat] of deletedMaterialsStash) {
    const inList = list.some((m) => m.id === id);
    if (referenced.has(id) && !inList) { list.push(mat); changed = true; }            // 撤销找回了它的片段→素材条请回面板
    else if (!referenced.has(id) && inList) {                                          // 重做又删光了它的片段→素材条再移出
      const i = list.findIndex((m) => m.id === id); if (i >= 0) { list.splice(i, 1); changed = true; }
    }
  }
  if (changed) addedMaterials.value = list;
}

// —— 属性面板·精确数值编辑（拖拽是粗调、键入是精调）——
//   三者都翻译成对领域模型的纯操作，经统一 commit 落定→可撤销；@change 落定＝键入完成/失焦才提交一次，不逐字刷历史。
//   非法输入（空/NaN）一律不落定（原值保留·绝不写坏数据）。

/** 「起点」精调：把片段整体平移到键入的时间轴秒数（复用 moveClip·夹紧 >=0）。 */
function applyStart(raw: string) {
  const id = selectedClipId.value;
  if (!id) return;
  const v = parseFloat(raw);
  if (!Number.isFinite(v)) return;
  commit(moveClip(project.value, id, Math.max(0, v)));
}

/** 「时长」精调：改右端＝改时长（复用 trimClipEnd(起点+新时长)·起点/入点不动·时长恒 >0）。 */
function applyDuration(raw: string) {
  const id = selectedClipId.value;
  if (!id) return;
  const loc = findClip(project.value, id);
  if (!loc) return;
  const v = parseFloat(raw);
  if (!Number.isFinite(v) || v <= 0) return;
  commit(trimClipEnd(project.value, id, loc.clip.start + v));
}

/** 「素材入点」精调：滑移取素材里的哪一段（复用 setClipInPoint·slip·起点/时长纹丝不动·入点夹紧 >=0）。 */
function applyInPoint(raw: string) {
  const id = selectedClipId.value;
  if (!id) return;
  const v = parseFloat(raw);
  if (!Number.isFinite(v)) return;
  commit(setClipInPoint(project.value, id, Math.max(0, v)));
}

/** 「字幕」工具：在播放头处新建一段 2 秒空字幕（addTextClip 就近落同一条字幕轨·没有就建一条），建完选中它，光标落进「字幕文字」框即刻改字。 */
function addTextAtPlayhead() {
  const res = addTextClip(project.value, playhead.value, 2, '');
  commit(res.project);
  selectOnly(res.clipId);
  compactPane.value = '属性';
  nextTick(() => subtitleTextEl.value?.focus()); // 新字幕默认空文本，直接把光标落进「字幕文字」框，省得用户找不到在哪打字
}

/**
 * 「批量添加所有字幕，会根据时长自动剪切分段」（用户 2026-07-16）：把整段讲解词一次贴进来，按视频总时长自动断句、分段，
 * 一句接一句铺满整条时间线，生成一条可逐句编辑的字幕轨（复用 addSubtitleTrack·和自动字幕同一套字幕段编辑逻辑）。
 * 断不出句（空白 / 纯标点）或时间线还没时长（总时长 0）→ 如实告知、绝不建空轨 / 倒挂段。
 */
function addAllSubtitles() {
  const script = batchSubText.value.trim();
  if (!script) return;
  const total = timelineTotal.value; // 视频总时长＝时间线实际总长（按编辑后的成片长度铺满字幕·单一可信来源）
  if (total <= 0) { batchSubNote.value = ui('时间线上还没有视频，无法按时长分段。请先接入录像 / 素材，再批量添加字幕。'); return; }
  const cues = splitScriptIntoCues(script, total);
  if (!cues.length) { batchSubNote.value = ui('没能从这段文字里断出句子，请检查内容后重试。'); return; }
  const added = addSubtitleTrack(project.value, cues);
  commit(added.project);
  selectOnly(`${added.trackId}-sub-1`); // 选中第一句，右侧随即变成字幕编辑器（改字 / 改样式）
  playhead.value = 0; // 播放头回到开头，预览立刻显示第一句（所见即所得）
  const n = added.project.tracks.find((t) => t.id === added.trackId)?.clips.length || cues.length;
  batchSubNote.value = ui('已按视频总时长（约 {0} 秒）自动分成 {1} 句、在视频轨下方生成一条可逐句编辑的字幕轨。点任意一句即可改字 / 改样式，也能在时间线上拖动微调出现时刻与时长；导出时字幕随片一起烧进画面。', [Math.round(total), n]);
  batchSubText.value = ''; // 成功后清空输入框，避免同一段文字被重复添加
}

/** 双击时间线上的片段＝直接进入编辑：选中它（右侧属性面板随即显示该片段属性）；若是字幕段，光标顺势落进文字框，双击即改字。 */
function editClip(clipId: string, kind: TrackKind) {
  selectOnly(clipId);
  if (kind === 'text') nextTick(() => subtitleTextEl.value?.focus());
}

/** 「字幕文字」精调：改选中字幕段的文本（复用 setClipText·可撤销）。
 *  用户 2026-07-22 明令：标点清洗**只针对自动生成的字幕**（一键自动字幕/批量添加——在 addSubtitleTrack 建轨时洗一次），
 *  **人工手改的字幕一字不动**——自己加的标点不再被洗成空格、改完的错别字不再被「洗回去」。 */
function applyText(raw: string) {
  const id = selectedClipId.value;
  if (!id) return;
  commit(setClipText(project.value, id, raw));
}

/**
 * 「字幕→配音」（用户 2026-07-16 需求：由字幕文字自动生成配音）：把选中这句字幕的文字，用配置的语音合成大模型合成成配音音频，
 *   落到音频轨上、对齐这句字幕出现的时刻——预览里同步听得到（所见即所得），导出成片时混进声音里。
 *   诚实边界：没配语音合成大模型就如实告知去「模型」里配、绝不假装出声；合成失败给人话，绝不产空音频糊弄。
 *   音频时长以合成结果的真实长度为准（读不到时兜底用这句字幕的时长·绝不落 0 长片段）；落轨走 placeClipOnFreeTrack
 *   （同一时刻不与已有配音打架·冲突自动另起一条音频轨），与导出 timelineExportPlanComposite 收音频轨、引擎各音频轨混音口径一致。
 *   生成后保持这句字幕仍选中（回执与「为下一句配音」都在手边），新配音片段已落到时间线的音频轨、可见可拖可撤销。
 */
async function voiceoverSelected() {
  const clip = selectedClip.value;
  if (!clip || selectedTrackKind.value !== 'text') return;
  const text = (clip.text ?? '').trim();
  if (!text) { ttsNote.value = ui('这句字幕还没有文字，先在上面「字幕文字」里填上再配音。'); return; }
  if (ttsBusy.value) return; // 正在合成：防重复点
  ttsBusy.value = clip.id;
  ttsNote.value = '';
  try {
    const res = await studioTts(text);
    if (res.noModel) {
      ttsNote.value = ui('还没配置语音合成大模型——先退出剪辑器，在左下角的「模型配置」里配一个语音合成模型，就能把字幕一键配成配音了（没配不假装出声）。');
      return;
    }
    if (!res.ok || !res.blob) { ttsNote.value = res.error || ui('配音没成功，请稍后重试。'); return; }
    const url = URL.createObjectURL(res.blob);
    importedObjectUrls.push(url);
    const meta = await probeVideoMeta(url); // <video> 也能读纯音频时长（无画面·dur 即音频长度）
    const dur = meta.dur > 0 ? meta.dur : Math.max(0.5, clip.duration); // 读不到时长→兜底用这句字幕的时长（绝不 0 长）
    matSeq += 1;
    const label = text.length > 12 ? text.slice(0, 12) + '…' : text;
    const m: Material = {
      id: `mat-tts-${Date.now()}-${matSeq}`,
      name: `配音·${label}`,
      kind: 'audio',
      url,
      durationSec: dur,
      hasAudio: true,
    };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    matSeq += 1;
    const clipId = `clip-tts-${Date.now()}-${matSeq}`;
    const placed = placeClipOnFreeTrack(project.value, 'audio', { id: clipId, materialId: m.id, start: clip.start, duration: dur, inPoint: 0 });
    commit(placed.project);
    seekTo(clip.start); // 播放头对到这句字幕出现的时刻，一按播放就能听到配音是否对齐
    ttsNote.value = ui('已生成配音、落到音频轨（约 {0} 秒·对齐这句字幕出现的时刻）。预览里能听到、导出成片时会混进声音里；配音片段在时间线上可拖可撤销。', [dur.toFixed(1)]);
  } catch {
    ttsNote.value = ui('配音出错了，请稍后重试。');
  } finally {
    ttsBusy.value = '';
  }
}

/**
 * 「一键配音·批量」（用户 2026-07-22「在一键自动字幕下面增加一个一键配音按钮，为所有字幕批量配音」）：
 * 把字幕轨上每一句有文字的字幕逐句合成配音、各对齐那句字幕出现的时刻落到音频轨——预览逐句听得到、导出混进成片声音。
 *   · 跳过已有配音的句（音频轨同一时刻已有「配音·」片段）——点第二次只补没配的、绝不叠双份出声（断点续配）；
 *   · 逐句合成、单句失败不连累整批（如实报成功/失败句数）；没配语音合成大模型立即如实拦（不逐句白跑）；
 *   · 合成期间用户仍可编辑：配音片段收集齐后一次性落到**当前**工程（单步 commit＝一步撤销·绝不覆盖用户中途的改动）。
 */
const ttsBatchBusy = ref(false);
const ttsBatchProgress = ref('');
async function voiceoverAllCues() {
  if (ttsBatchBusy.value || ttsBusy.value) return;
  const textTrack = project.value.tracks.find((t) => t.kind === 'text');
  const cues = (textTrack?.clips ?? []).slice().sort((a, b) => a.start - b.start).filter((c) => (c.text ?? '').trim());
  if (!cues.length) {
    ttsNote.value = ui('还没有可配音的字幕——先点上面「识别讲解，自动生成字幕」，或手动添加字幕。');
    return;
  }
  // 已配过音的句（音频轨上同一时刻已有「配音·」片段）跳过——断点续配、不重复出声
  const dubbedAt = new Set<number>();
  for (const t of project.value.tracks) {
    if (t.kind !== 'audio') continue;
    for (const c of t.clips) {
      const m = findMaterialById(materials.value, c.materialId);
      if (m && m.name.startsWith('配音·')) dubbedAt.add(Math.round(c.start * 10));
    }
  }
  const todo = cues.filter((c) => !dubbedAt.has(Math.round(c.start * 10)));
  if (!todo.length) {
    ttsNote.value = ui('每句字幕都已经有配音了——想重配请先删掉音频轨上对应的配音片段，再点我。');
    return;
  }
  ttsBatchBusy.value = true;
  ttsNote.value = '';
  const placements: { materialId: string; start: number; duration: number }[] = [];
  const pendingMats: Material[] = []; // ★S-05：合成出的素材先攒着，落轨成功才一并进素材面板（绝不逐句先进面板→撤销落轨留孤儿条）
  let failed = 0;
  let aborted = false;
  try {
    for (let i = 0; i < todo.length; i++) {
      const c = todo[i];
      ttsBatchProgress.value = ui('正在合成第 {0} / 共 {1} 句…', [i + 1, todo.length]);
      try {
        const res = await studioTts((c.text ?? '').trim());
        if (res.noModel) {
          ttsNote.value = ui('还没配置语音合成大模型——先退出剪辑器，在左下角的「模型配置」里配一个语音合成模型，就能一键批量配音了（没配不假装出声）。');
          aborted = true;
          break;
        }
        if (!res.ok || !res.blob) { failed++; continue; }
        const url = URL.createObjectURL(res.blob);
        importedObjectUrls.push(url);
        const meta = await probeVideoMeta(url);
        const dur = meta.dur > 0 ? meta.dur : Math.max(0.5, c.duration); // 读不到时长→兜底这句字幕的时长（绝不 0 长）
        matSeq += 1;
        const label = (c.text ?? '').trim();
        const short = label.length > 12 ? label.slice(0, 12) + '…' : label;
        const m: Material = {
          id: `mat-tts-${Date.now()}-${matSeq}`,
          name: `配音·${short}`,
          kind: 'audio',
          url,
          durationSec: dur,
          hasAudio: true,
        };
        pendingMats.push(m);
        placements.push({ materialId: m.id, start: c.start, duration: dur });
      } catch {
        failed++;
      }
    }
  } finally {
    ttsBatchProgress.value = '';
    ttsBatchBusy.value = false;
  }
  // 一次性落到当前工程（单步 commit＝一步撤销；以落定这一刻的工程为准，合成期间用户的改动分毫不丢）
  // ★S-05：素材与落轨同刻出现（先全量进素材面板、紧跟着一步 commit 上轨）——
  //   撤销那一步时片段回滚、素材留在面板可复用（主流剪辑式口径），不想要可右击「删除素材」连引用一并清掉。
  if (placements.length) {
    for (const m of pendingMats) addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    let p = project.value;
    for (const pl of placements) {
      matSeq += 1;
      p = placeClipOnFreeTrack(p, 'audio', { id: `clip-tts-${Date.now()}-${matSeq}`, materialId: pl.materialId, start: pl.start, duration: pl.duration, inPoint: 0 }).project;
    }
    commit(p);
    seekTo(placements[0].start); // 播放头对到第一句配音，一按播放就能听到对不对齐
  }
  if (aborted) return; // noModel 提示已在上面写好
  ttsNote.value = failed
    ? ui('批量配音完成：成功 {0} 句、失败 {1} 句（失败的句可选中后单独「为这句配音」重试）。', [placements.length, failed])
    : ui('已为 {0} 句字幕配好音、落到音频轨（各对齐自己那句出现的时刻）。预览里逐句能听到、导出成片时会混进声音里；一步可撤销（撤销后素材面板里的配音文件仍在，可复用或右击删除）。', [placements.length]);
}

/** 「字幕→配图」：把选中那句字幕的意思生成一张配图，作画中画自动叠到主画面上（对齐这句字幕的出现时刻·时长与这句字幕一致·落新叠加视频轨绝不占底轨）。
 *   复用当前生效生图大模型；没配后端如实 400（这里 catch 到并把人话原因显给用户·绝不假装出图）。图无「时长」——导出时后端 -loop 1 -t 把它循环成定长视频流当画中画叠上（与预览的这张图一致·所见即所得）。 */
async function illustrateSelected() {
  const clip = selectedClip.value;
  if (!clip || selectedTrackKind.value !== 'text') return;
  const text = (clip.text ?? '').trim();
  if (!text) { illustrateNote.value = ui('这句字幕还没有文字，先在上面「字幕文字」里填上再配图。'); return; }
  if (illustrateBusy.value) return; // 正在生图：防重复点
  // 画中画得有主画面垫底才有意义（与 appendMaterialAsOverlay 同一条诚实线）：没有底轨画面时如实拦、绝不产一块叠在虚空上的图。
  const baseVt = project.value.tracks.find((t) => t.kind === 'video');
  if (!baseVt || baseVt.clips.length === 0) {
    illustrateNote.value = ui('还没有主画面垫底——配图要作画中画叠在主画面上，请先在时间线放一段画面（录屏/视频），再为这句字幕配图。');
    return;
  }
  illustrateBusy.value = clip.id;
  illustrateNote.value = '';
  try {
    // 画面比例：用户在「画面比例」里显式选了就按它（16:9 / 9:16 / 1:1 / 自定义）；选「跟随画布」(默认)则与当前画布同朝向（横屏→16:9、竖屏→9:16，与旧行为逐字节一致），叠上去比例才顺眼。
    const aspect = explicitAspect() || (project.value.canvas.width >= project.value.canvas.height ? '16:9' : '9:16');
    const res = await studioIllustrate(text, { aspect });
    const img = res.images && res.images[0];
    const dataUrl = img ? studioImageUrl(img) : '';
    if (!dataUrl) { illustrateNote.value = ui('这次没有生成出配图，请稍后重试。'); return; }
    // b64 → 一次性 blob: 地址（与配音/导入素材同一条诚实线：本次会话内可预览/导出·退出即回收·存工程时 canPersistSource 会如实拦）。
    const blob = await (await fetch(dataUrl)).blob();
    const url = URL.createObjectURL(blob);
    importedObjectUrls.push(url);
    const dim = await probeImageDims(url); // 探配图真实像素比例，好让缺省叠加框按原始比例定形、绝不压扁变形
    matSeq += 1;
    const label = text.length > 12 ? text.slice(0, 12) + '…' : text;
    const m: Material = {
      id: `mat-img-${Date.now()}-${matSeq}`,
      name: `配图·${label}`,
      kind: 'image',
      url,
      width: dim.w || undefined,
      height: dim.h || undefined,
    };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    // 落到一条**新叠加视频轨**（addTrack 追加到末尾＝叠加层·绝不占第一条视频轨那条底轨）：起点＝这句字幕出现的时刻·时长＝这句字幕的时长·缺省小窗按配图原始比例定形（可在预览里拖动改位、拖四角拖大到铺满）。
    let p = project.value;
    const r = addTrack(p, 'video'); p = r.project;
    matSeq += 1;
    const clipId = `clip-img-${Date.now()}-${matSeq}`;
    const dur = Math.max(0.5, clip.duration); // 与这句字幕同长（绝不 0 长）
    // 缺省叠加框＝按配图原始像素比例定形（右上角小窗·绝不把图压扁·用户 2026-07-17）；sourceText＝当初为这张图配图所依据的那句字幕——记在片段上，之后「图生视频」会把这张图 + 这句字幕一并交给视频大模型（用户明令）。
    const box = pipDefaultBox(m.width || 0, m.height || 0, p.canvas.width, p.canvas.height);
    p = addClip(p, r.trackId, { id: clipId, materialId: m.id, start: clip.start, duration: dur, inPoint: 0, box, sourceText: text });
    commit(p);
    selectOnly(clipId);
    seekTo(clip.start); // 播放头对到这句字幕出现的时刻，一眼就能看到配图叠得对不对
    illustrateNote.value = ui('已生成配图、作画中画落到叠加轨（对齐这句字幕出现的时刻·约 {0} 秒）。预览里能看到，导出成片时这张图会真叠进画面；小窗可在预览里拖动改位、拖四角拖大到铺满，也可在时间线上拖动/撤销。选中这张配图还能一键「图生视频」，让画面动起来。', [dur.toFixed(1)]);
  } catch (e) {
    // studioIllustrate 在没配生图模型 / 网络断 / 生成失败时会抛带人话的错误——原样显给用户（诚实，不假装出图）。
    illustrateNote.value = (e as Error)?.message || ui('配图出错了，请稍后重试。');
  } finally {
    illustrateBusy.value = '';
  }
}

/** 当前画布是否存在「四周空白（黑边/留白）」——海报只在这种空白处才透得出来：
 *   填满 / 模糊铺满＝画面铺满整块画布·无空白；适应（contain）＝画布比例与素材比例不同才留黑边。尺寸未知时不武断（当作可能有空白·不误导）。 */
const posterHasBlankArea = computed(() => {
  const fit = canvasFit.value;
  if (fit === 'cover' || fit === 'blur') return false;
  const cw = project.value.canvas.width, ch = project.value.canvas.height;
  const sw = srcDims.value.w, sh = srcDims.value.h;
  if (!cw || !ch || !sw || !sh) return true;
  return Math.abs(cw / ch - sw / sh) > 0.02;
});

/** 收集轨道上所有字幕文字（按出现时间先后拼成一段）——字幕就是 text 轨上的片段（单一可信来源）。没有字幕轨 / 全空→空串。 */
function gatherSubtitleText(): string {
  const parts: { start: number; text: string }[] = [];
  for (const t of project.value.tracks) {
    if (t.kind !== 'text') continue;
    for (const c of t.clips) {
      const s = (c.text ?? '').trim();
      if (s) parts.push({ start: c.start, text: s });
    }
  }
  parts.sort((a, b) => a.start - b.start);
  return parts.map((p) => p.text).join(' ').trim();
}

/** 没有字幕时：转录视频里「讲解那一路」（复用自动字幕同一套取声规则——没选中片段就取时间线上所有视频、混音识别），拿整段文字给海报当依据。
 *  没配语音识别 / 识别不到 / 读不到音频→抛人话错误（绝不编造·由上层 catch 显给用户）。 */
async function transcribeMainAudioForPoster(onStatus: (t: string) => void): Promise<string> {
  const blobs = await fetchAudioBlobs(resolveSubtitleAudioSources(project.value, null, materials.value));
  if (!blobs.length) throw new Error(ui('没有可转录的视频语音'));
  const r = await studioAutoSubtitle(blobs, { ext: extFromBlob(blobs[0]), onStatus });
  if (r.ok && r.cues && r.cues.length) return r.cues.map((c) => c.text).join(' ').trim();
  if (r.transcript && r.transcript.trim()) return r.transcript.trim();
  throw new Error(r.message || ui('没识别到可用的讲解文字'));
}





/** 把本角色标准 LOGO 当**可移动可缩放的画中画**叠到画面上（智能海报专用·LOGO 不烧进背景图·用户 2026-07-17 明令）：
 *  b64+mime →（去黑底成透明 PNG·见 keyOutLogoBlackBackground）→ 本次会话 blob 地址 → 新建图片素材 → 落一条新叠加视频轨（缺省摆右上角、按 LOGO 真实像素比例定初始大小·之后可在预览里拖动改位/拖四角缩放）。
 *  入项目、出**新项目**（与海报同一次提交·一步撤销）；时长＝铺满整片（LOGO 通常整片常驻）。探不到 LOGO 比例→退方形小窗（仍可手动拖）。 */
async function addBrandLogoOverlay(b64: string, mime: string, project: Project): Promise<Project> {
  const blob = await (await fetch(`data:${mime};base64,${b64}`)).blob();
  // 去黑底（用户 2026-07-17：智能海报 LOGO 透明背景）：LOGO 常是「黑底 + 图形」的位图，直接叠在视频上会显出一块黑方框。
  //   这里把它四周与边界相连的近黑实底抠成透明（LOGO 笔画内部的黑完整保留），叠上去只见图形、不见黑框；本就没黑底/抠像异常→用原图，绝不阻断。
  //   只作用于这次叠上去的这份，绝不改动账号存着的标准 LOGO（文档/PPT 等别处用的还是原图）。
  const keyed = await keyOutLogoBlackBackground(blob);
  const url = URL.createObjectURL(keyed || blob);
  importedObjectUrls.push(url);
  const dim = await probeImageDims(url); // 探 LOGO 真实像素比例，好让初始框不把 LOGO 压扁（探不到→{0,0}·logoPipBox 退方形）
  const box = logoPipBox(dim.w, dim.h, project.canvas.width, project.canvas.height);
  matSeq += 1;
  const m: Material = { id: `mat-logo-${Date.now()}-${matSeq}`, name: '品牌 LOGO', kind: 'image', url, width: dim.w || undefined, height: dim.h || undefined };
  addedMaterials.value = addMaterialToList(addedMaterials.value, m);
  // 落一条**新叠加视频轨**（addTrack 追加到末尾＝叠加层·绝不占底轨）：起点 0、时长铺满整片、缺省右上角小窗（按 LOGO 比例·可拖动改位/拖四角缩放）。
  const r = addTrack(project, 'video');
  let p = r.project;
  matSeq += 1;
  const clipId = `clip-logo-${Date.now()}-${matSeq}`;
  const dur = Math.max(0.5, timelineTotal.value || 5);
  p = addClip(p, r.trackId, { id: clipId, materialId: m.id, start: 0, duration: dur, inPoint: 0, box });
  return p;
}

/**
 * 「智能海报」：按轨道字幕（优先）/ 没字幕就转录视频讲解 / 也可只按下方自填提示词，取到文字 → 交给生图大模型生成一张与画布同朝向的背景海报，
 *   铺在整块画布最底层。底轨视频与画中画照旧盖在上面，海报只从四周没被盖住的空白透出来，让三者自然融为一体（主流剪辑式「美化留白」）。
 * 布局约束（extra）＝画中画所在角落也留简洁（posterCoverZonesHint）＋海报提示词本身的「中央耐脏低对比供画面覆盖」，把视觉重点逼到真正的空白处。
 * LOGO 不烧进背景图——配了品牌 LOGO 时后端回 res.logo，这里把它当可移动可缩放的画中画单独叠上（用户明令）。海报落成后即显示在预览里（可撤销），导出成片时自动垫进四周留白处。
 *   没配生图大模型 / 没字幕也没语音又没自填提示词 / 生成失败一律如实告知，绝不假装。
 */
/** 抓当前预览画面的一帧，缩到长边≤768px 的 JPEG data URL，作智能海报的「参考截图」——
 *  就像在对话窗口里发一张截图那样，让识图的对话模型看到这条视频的实际画面，据此定海报的风格/色调（用户 2026-07-17）。
 *  没视频/画面没解出（readyState<2）/画布被跨域污染/任何异常 → 返回空串，绝不阻断（海报照常只按文字生成）。 */
function capturePreviewFrame(): string {
  try {
    const v = curVideo();
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return '';
    const longSide = Math.max(v.videoWidth, v.videoHeight);
    const scale = longSide > 768 ? 768 / longSide : 1;
    const w = Math.max(1, Math.round(v.videoWidth * scale));
    const h = Math.max(1, Math.round(v.videoHeight * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (!g) return '';
    g.drawImage(v, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  } catch {
    return ''; // 画布被跨域污染 / 任何异常 → 不带截图，海报照常按文字生成（诚实降级）
  }
}

async function makeSmartPoster() {
  if (posterBusy.value) return;
  if (!posterReady.value) { posterNote.value = ui('还没配置生图大模型，先在设置里配好一个，才能生成智能海报。'); return; }
  posterBusy.value = true;
  posterNote.value = '';
  try {
    const custom = posterPrompt.value.trim(); // 用户自填的提示词：填了就完全按它定制（最高优先·可以没有字幕）；留空＝按字幕/讲解自动生成
    // 1) 文字来源：优先轨道上的字幕；没有字幕就转录视频里的讲解（用户明令的先后顺序）。填了自定义提示词时，字幕/讲解只作补充、缺了也能生成。
    let text = gatherSubtitleText();
    let from = ui('字幕');
    if (!text) {
      if (resolveSubtitleAudioSources(project.value, null, materials.value).length) {
        posterNote.value = ui('轨道上没有字幕，正在转录视频里的讲解……');
        try {
          text = await transcribeMainAudioForPoster((t) => { posterNote.value = t || ui('识别讲解中…'); });
          from = ui('视频语音');
        } catch (e) {
          if (!custom) throw e; // 没自定义提示词又转录不到→如实抛错；有自定义提示词就容忍、只按它生成
        }
      }
      if (!text && !custom) {
        posterNote.value = ui('轨道上没有字幕，也没有可转录讲解的视频——先给视频加字幕、换一段有讲解声音的视频，或在下面填一句想要的海报描述，再生成。');
        return;
      }
    }
    // 2) 让海报与当前画布同朝向（横→16:9、竖→9:16），铺上去比例才顺眼。
    const aspect: StudioAspect = project.value.canvas.width >= project.value.canvas.height ? '16:9' : '9:16';
    // 3) 布局约束：画中画所在角落也留简洁（posterCoverZonesHint），让背景只在真正空白处出彩。
    const extra = posterCoverZonesHint(project.value);
    // 标题：优先字幕/讲解头一段；没有字幕但填了自定义提示词，就取提示词头一段当主题（海报据它定主题色与氛围）。
    const title = text ? (text.length > 24 ? text.slice(0, 24) : text) : (custom.length > 24 ? custom.slice(0, 24) : custom);
    // 把「所有字幕」都交给 AI 去总结（用户 2026-07-17）：summary 带**完整字幕全文**（不再只截前 200 字），
    //   连同下方抓取的当前预览帧一起交给对话模型——让它读完整段字幕 + 看着这一帧，提炼贴合整条视频的海报创意方向。
    //   （生图提示词本身只用其开头一小段·防臃肿，见引擎 build_poster_prompt；完整字幕只喂给 AI 总结那一步。）
    const summary = text || '';
    if (custom) from = text ? ui('你的描述（并参考了{0}）', [from]) : ui('你的描述'); // 有自定义提示词就以它为准、字幕/讲解作补充
    // 4) 参考截图（用户："像在对话窗口发张截图 + 一句话那样生成背景图"）：抓当前预览画面一帧随请求带上，让识图的对话模型看着这条视频的实际画面定海报风格/色调。抓不到就不带、海报照常按文字生成。
    const frameImage = capturePreviewFrame();
    const usedFrame = !!frameImage;
    posterNote.value = ui('正在生成海报……');
    const res = await studioPoster({ title, summary, aspect, ...(extra ? { extra } : {}), ...(custom ? { custom } : {}), ...(frameImage ? { frameImage } : {}) });
    const img = res.images && res.images[0];
    const dataUrl = img ? studioImageUrl(img) : '';
    if (!dataUrl) { posterNote.value = ui('这次没有生成出海报，请稍后重试。'); return; }
    // b64 → 先落媒体库换同源地址（用户 2026-07-20「生成的海报也可以下载」——同源地址跨会话可下、存工程也不丢）；
    //   上传失败退回一次性 blob: 地址（本次会话内可预览/可下·退出即回收；存工程时按同源与否如实取舍，临时地址不会存进工程）。
    const blob = await (await fetch(dataUrl)).blob();
    let url = '';
    try { url = (await studioUploadMaterial(blob, img?.mime || 'image/png')).url; } catch { url = ''; }
    if (!url) { url = URL.createObjectURL(blob); importedObjectUrls.push(url); }
    posterDl.value = { url, name: `智能海报.${(img?.mime || '').includes('jpeg') ? 'jpg' : 'png'}` };
    // 海报背景 + LOGO 画中画 合成**一次提交**（一步撤销·不想要撤一下全回去）：先设海报衬底，再把 LOGO（后端仅在配了品牌 LOGO 时回 res.logo）当可移动可缩放的画中画叠上——LOGO 绝不烧进背景图（用户明令）。
    let p = setCanvasPoster(project.value, url);
    let logoAdded = false;
    if (res.logo?.b64) {
      try { p = await addBrandLogoOverlay(res.logo.b64, res.logo.mime || 'image/png', p); logoAdded = true; }
      catch { /* LOGO 叠加失败（读不到/尺寸探测异常）→ 只出海报背景，绝不阻断 */ }
    }
    commit(p);
    // 主标题由生图大模型直接画进海报背景（用户 2026-07-18：撤掉「海报只做干净背景·标题另叠清晰大字」那套·实测另叠效果差——排版乱、字过大、还带灰底纹）——绝不再自动/一键往时间线上叠标题字幕段。
    //   生图模型画中文字偶尔会糊，这里把 AI 通读全片凝练出的干净标题文字明确显给用户看，让他一眼看清海报上那行标题写的是什么（只显示、不落任何片段）。
    const aiTitle = (res.title || '').trim();
    const titleNote = aiTitle && aiTitle !== title ? (ui('AI 通读整条视频，把它的主旨凝练成了标题《{0}》——这就是画在这张海报上的标题。', [aiTitle]) + ' ') : '';
    let note = ui('{0}已按{1}{2}生成背景海报、铺到画布四周的空白处（视频与画中画照旧盖在上面，海报只从没被盖住的地方透出来）。{3}导出成片时，这张背景海报会自动垫进画面四周的留白处。', [titleNote, from, usedFrame ? ui('（并参考了当前画面）') : '', logoAdded ? ui('你的 LOGO 已作为一个独立的画中画叠在画面上——在预览里可以拖动改位置、拖四角改大小（它不会烧进背景图里）。') : '']);
    if (!posterHasBlankArea.value) {
      note += (' ' + ui('提示：当前画面正好铺满整块画布、四周没有空白，海报暂时看不到——把上面「装框」切成「适应」，或换个画布方向，就能露出四周的海报。'));
    }
    posterNote.value = note;
  } catch (e) {
    // studioPoster 在没配生图模型 / 网络断 / 生成失败（含额度用尽已翻成人话）时会抛带人话的错误——原样显给用户（诚实，不假装出图）。
    posterNote.value = (e as Error)?.message || ui('生成海报出错了，请稍后重试。');
  } finally {
    posterBusy.value = false;
  }
}

/** 去掉背景海报（回到黑底留白·可撤销）。正在生成时不动；本就没海报直接返回。 */
function removeSmartPoster() {
  if (posterBusy.value || !project.value.canvas.poster) return;
  commit(clearCanvasPoster(project.value));
  posterNote.value = ui('已去掉背景海报，回到黑底留白。');
}

// —— 智能封面（用户 2026-07-20「把智能封面功能改到剪辑器里面」）——
//   按轨道全部字幕（没有字幕就把轨道上的视频转文字）＋参考知识库/记忆生成封面图；封面图放到轨道最开头占 1 秒
//   （导出的视频前一秒就是封面· prependImageCover 一步可撤销），封面同时进素材库（素材卡右击可下载/删除）。
const coverBusy = ref(false); // 「智能封面」正在生成（防重复点·按钮显「生成中…」）
const coverNote = ref(''); // 「智能封面」的人话回执（已上轨 / 没字幕也没语音 / 没配生图大模型 / 失败原因·诚实不假装）
const coverDl = ref<{ url: string; name: string } | null>(null); // 刚生成的封面的下载入口（同源地址·跨会话可下）

/** LOGO 轨＝第一条含「图片素材片段」的叠加视频轨（品牌 LOGO/配图落的那条·封面要与 LOGO 图同轨错开 1 秒）。没有＝null（纯核新建一条叠加轨放封面）。 */
function findLogoTrack(): Track | null {
  const vts = project.value.tracks.filter((t) => t.kind === 'video');
  for (const t of vts.slice(1)) { // 首条视频轨＝底轨（电脑桌面录制视频那条）·绝不放封面
    if (t.clips.some((c) => findMaterialById(materials.value, c.materialId)?.kind === 'image')) return t;
  }
  return null;
}

async function makeSmartCover() {
  if (coverBusy.value) return;
  if (!posterReady.value) { coverNote.value = ui('还没配置生图大模型，先在设置里配好一个，才能生成智能封面。'); return; }
  coverBusy.value = true;
  coverNote.value = '';
  coverDl.value = null;
  try {
    // 1) 文字来源：优先轨道上的全部字幕；没有字幕就转录视频里的讲解（与智能海报同一条先后顺序·同一逻辑只留一处）
    let text = gatherSubtitleText();
    let from = ui('轨道字幕');
    if (!text) {
      if (resolveSubtitleAudioSources(project.value, null, materials.value).length) {
        coverNote.value = ui('轨道上没有字幕，正在转录视频里的讲解……');
        text = await transcribeMainAudioForPoster((t) => { coverNote.value = t || ui('识别讲解中…'); });
        from = ui('视频语音');
      }
      if (!text) {
        coverNote.value = ui('轨道上没有字幕，也没有可转录讲解的视频——先给视频加字幕，或换一段有讲解声音的视频，再生成封面。');
        return;
      }
    }
    // 2) 与当前画布同朝向（横→16:9、竖→9:16·铺满导出的第一秒才不变形）；标题先取文字头一段，引擎会让对话模型通读全文再凝练
    const aspect: StudioAspect = project.value.canvas.width >= project.value.canvas.height ? '16:9' : '9:16';
    const title = text.length > 24 ? text.slice(0, 24) : text;
    coverNote.value = ui('正在生成封面……');
    const res = await studioCover({ title, summary: text, aspect });
    const img = res.images && res.images[0];
    const dataUrl = img ? studioImageUrl(img) : '';
    if (!dataUrl) { coverNote.value = ui('这次没有生成出封面，请稍后重试。'); return; }
    const blob = await (await fetch(dataUrl)).blob();
    // 3) 落媒体库换同源地址（上轨进导出 + 跨会话可下载）；上传失败退回会话内 blob 照常上轨（与导入素材同一条诚实边界）
    let url = '';
    try { url = (await studioUploadMaterial(blob, img?.mime || 'image/png')).url; } catch { url = ''; }
    if (!url) { url = URL.createObjectURL(blob); importedObjectUrls.push(url); }
    const dim = await probeImageDims(url);
    matSeq += 1;
    const m: Material = { id: `mat-cover-${Date.now()}-${matSeq}`, name: '智能封面', kind: 'image', url, width: dim.w || undefined, height: dim.h || undefined };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    coverDl.value = { url, name: `智能封面.${(img?.mime || '').includes('jpeg') ? 'jpg' : 'png'}` };
    // 4) 上轨：所有轨素材整体后移 1 秒（开头空出 1 秒＝成片前面再接 1 秒封面的真效果），封面以满画布落到 LOGO 轨 [0,1)——
    //   开头 1 秒只有封面（用户 2026-07-22 两条明令合成口径）：①封面不在底轨，「美化衬底＋套用到全部段」不会裱到它；
    //   ②封面已自带 LOGO、LOGO 图随全轨后移 1 秒与之错开，不再俩 LOGO 同画面。
    const logoTrack = findLogoTrack();
    commit(prependCoverOnLogoTrack(project.value, logoTrack?.id ?? null, m.id, 1));
    coverNote.value = ui('已按{0}（并参考知识库/记忆）生成封面、放到最开头独占 1 秒——所有素材自动后移 1 秒，导出的视频前一秒就是这张封面（封面在 LOGO 轨，已自带 LOGO、与 LOGO 图错开不重影）。封面也进了素材库，素材卡右击可下载/删除。', [from]);
  } catch (e) {
    // studioCover 在没配生图模型 / 网络断 / 生成失败时会抛带人话的错误——原样显给用户（诚实，不假装出图）
    coverNote.value = (e as Error)?.message || ui('生成封面失败，请稍后重试。');
  } finally {
    coverBusy.value = false;
  }
}




/** 「图生视频」：把选中的这张配图当首帧、连同它记着的来源字幕（当初为它配图那句），一起交给当前生效的视频大模型生成一小段视频。
 *   产物落一条**新叠加视频轨**、摆在这张配图原来的位置（同一叠加框）·起点对齐·时长按视频真实长度——非破坏（原配图仍在时间线上）。
 *   没配视频大模型 / 生成失败：后端如实报错，这里 catch 到并把人话原因显给用户（绝不假装出片）。视频生成较慢（可能要几十秒到几分钟），期间按钮显「生成中…」。 */
async function imageToVideoSelected() {
  const clip = selectedClip.value;
  if (!clip || !selectedIsImage.value) return;
  if (i2vBusy.value) return; // 正在生成：防重复点
  const srcUrl = resolveMaterialUrl(materials.value, clip.materialId, activeSrcUrl.value);
  if (!srcUrl) { i2vNote.value = ui('这张配图的画面读不到了，没法图生视频。'); return; }
  i2vBusy.value = clip.id;
  i2vNote.value = '';
  try {
    const { b64, mime } = await urlToBase64(srcUrl);
    if (!b64) { i2vNote.value = ui('这张配图的画面读不到了，没法图生视频。'); return; }
    const caption = (clip.sourceText ?? '').trim(); // 当初为这张图配图那句字幕（没有就只发图，如实不编）
    // 画面比例：用户显式选了就把 W:H 交给视频大模型（火山转 --ratio、灵刻按平台 schema 匹配）；选「跟随画布」(默认)则不传＝自适应跟随原图，与旧行为逐字节一致。
    const aspect = explicitAspect();
    const res = await studioImageToVideo(b64, mime, caption, aspect ? { aspect } : undefined);
    const v = res.video;
    if (!v || !v.b64) { i2vNote.value = ui('这次没有生成出视频，请稍后重试。'); return; }
    // b64 → 一次性 blob: 地址（与配图/配音同一条诚实线：本次会话内可预览/导出·退出即回收·存工程时 canPersistSource 会如实拦）。
    const blob = await (await fetch(`data:${v.mime || 'video/mp4'};base64,${v.b64}`)).blob();
    const url = URL.createObjectURL(blob);
    importedObjectUrls.push(url);
    const meta = await probeVideoMeta(url);
    const dur = meta.dur > 0 ? meta.dur : Math.max(0.5, v.seconds || clip.duration); // 读不到时长→兜底用返回秒数/这张图的时长（绝不 0 长）
    const srcMat = findMaterialById(materials.value, clip.materialId);
    const label = caption ? (caption.length > 12 ? caption.slice(0, 12) + '…' : caption) : (srcMat?.name || '配图');
    matSeq += 1;
    const m: Material = {
      id: `mat-i2v-${Date.now()}-${matSeq}`,
      name: `视频·${label}`,
      kind: 'video',
      url,
      width: meta.w || undefined,
      height: meta.h || undefined,
      durationSec: dur,
    };
    addedMaterials.value = addMaterialToList(addedMaterials.value, m);
    // 落到一条**新叠加视频轨**（addTrack 追加到末尾＝叠加层·绝不占底轨）：摆在这张配图原来的位置（同一叠加框 resolveOverlayBox）·起点对齐·时长按视频真实长度——原配图仍在（非破坏）。
    let p = project.value;
    const r = addTrack(p, 'video'); p = r.project;
    matSeq += 1;
    const clipId = `clip-i2v-${Date.now()}-${matSeq}`;
    p = addClip(p, r.trackId, { id: clipId, materialId: m.id, start: clip.start, duration: dur, inPoint: 0, box: { ...resolveOverlayBox(clip) } });
    commit(p);
    selectOnly(clipId);
    seekTo(clip.start); // 播放头对到这段出现的时刻，一按播放就能看到画面动起来
    i2vNote.value = ui('已把这张配图生成了一段视频（约 {0} 秒）、摆在配图原来的位置。{1}预览里能看到，导出成片时这段视频会真叠进画面；可在时间线上拖动/撤销，也可在预览里拖窗改位改大小。', [dur.toFixed(1), caption ? ui('生成时把这张图和它对应的那句字幕一起交给了视频大模型。') : '']);
  } catch (e) {
    // studioImageToVideo 在没配视频模型 / 网络断 / 生成失败时会抛带人话的错误——原样显给用户（诚实，不假装出片）。
    i2vNote.value = (e as Error)?.message || ui('图生视频出错了，请稍后重试。');
  } finally {
    i2vBusy.value = '';
  }
}

// ── 时间线直接操作：拖片段体＝平移，拖左右把手＝裁头/裁尾，落点吸附到播放头/相邻片段边缘/0 点 ──
// 铁律：拖拽过程只做「实时预览」（直接换 project.value·不进历史）；松手 pointerup 才走 commitFrom 落定一步（改前压栈）。
//   每一拖都从 base（按下那刻的项目快照）重算，非累积——移动/裁剪都是纯函数返回新项目，撤销时整份换回。
interface DragState {
  kind: DragKind;
  clipId: string;
  startX: number; // 按下时的 clientX
  baseSnapshot: string; // 按下时的项目 JSON（松手落定时当「改前快照」压栈）
  base: Project; // 按下时的项目对象（每次 pointermove 从它重算·非累积）
  origStart: number;
  origDuration: number;
  origTrackId: string; // 按下时片段所在轨 id（换轨落定时判是否真换了轨·上下拖 REQ D）
  origTrackKind: TrackKind; // 按下时所在轨类型（只许挪到同类型轨·视频/音频/字幕各归各）
}
let drag: DragState | null = null;

/** 指针纵向此刻压在哪条轨的 DOM 泳道上 → 返回 { id, kind }；没命中任何泳道（标尺区/轨间隙/轨外）→ null。纯读 DOM、不改数据。换轨拖拽与素材落轨共用这一处命中。 */
function laneAtClientY(clientY: number): { id: string; kind: string } | null {
  const cont = seTracksEl.value;
  if (!cont) return null;
  for (const lane of Array.from(cont.querySelectorAll<HTMLElement>('.se-track'))) {
    const r = lane.getBoundingClientRect();
    if (clientY >= r.top && clientY <= r.bottom) {
      return { id: lane.getAttribute('data-track-id') || '', kind: lane.getAttribute('data-kind') || '' };
    }
  }
  return null;
}

/** 指针是否已拖到「所有轨道之下」（主流剪辑式往空白处拖出一条新轨的落区）：在最后一条轨的下边缘之下即算。用于换轨拖拽/素材落到空白处＝新建一条同类轨。 */
function isPointerBelowTracks(clientY: number): boolean {
  const cont = seTracksEl.value;
  if (!cont) return false;
  const lanes = cont.querySelectorAll<HTMLElement>('.se-track');
  if (lanes.length === 0) return false;
  return clientY > lanes[lanes.length - 1].getBoundingClientRect().bottom;
}

/**
 * 上下拖片段时命中「指针此刻压在哪条**别的同类型**轨上」（REQ D·主流剪辑式换轨）：复用 laneAtClientY 逐条判 clientY 落在谁身上。
 *   只认与被拖片段「同类型」的轨（视频↔视频含画中画/图片、音频↔音频、字幕↔字幕）——跨类型不作换轨目标（返回 null·退回同轨平移）。
 *   命中原轨或没命中任何同类轨→返回 null（换轨拖拽据此走同轨平移，不换轨；再由 isPointerBelowTracks 判要不要新建一条轨）。纯读 DOM，不改任何数据。
 */
function dropTrackIdAt(d: DragState, clientY: number): string | null {
  const hit = laneAtClientY(clientY);
  if (!hit || !hit.id || hit.id === d.origTrackId) return null; // 轨外/原轨＝不换轨
  if (hit.kind !== d.origTrackKind) return null; // 跨类型轨不作换轨目标（视频不丢进音频轨等）
  return hit.id;
}

/** 素材从素材面板拖下来时命中「指针此刻压在哪条**同类型**轨上」（视频/图片→视频轨、音频→音频轨）→ 返回该轨 id；没压在同类轨上→ null（退回接第一条同类轨末尾）。 */
function materialDropTrackId(clientY: number, matKind: TrackKind): string | null {
  const hit = laneAtClientY(clientY);
  if (!hit || !hit.id || hit.kind !== matKind) return null;
  return hit.id;
}

/** 吸附候选点：0 点、播放头、以及「除被拖片段外」所有片段的头与尾（专业剪辑器的对齐咬合）。 */
function snapCandidates(proj: Project, excludeId: string): number[] {
  const cands = [0, playhead.value];
  for (const tr of proj.tracks) {
    for (const c of tr.clips) {
      if (c.id === excludeId) continue;
      cands.push(c.start, c.start + c.duration);
    }
  }
  return cands;
}

/** 把一次拖拽换算成「吸附后的目标标量」：move/trim-l 取新起点、trim-r 取新终点。 */
function dragTarget(d: DragState, clientX: number): number {
  const dt = pxToTime(clientX - d.startX, pxPerSec.value);
  const raw = d.kind === 'trim-r' ? d.origStart + d.origDuration + dt : d.origStart + dt;
  if (!snapEnabled.value) return raw; // 关掉吸附＝原始落点直出，自由微调不被边缘咬走
  const thr = pxToTime(SNAP_PX, pxPerSec.value);
  const cands = snapCandidates(d.base, d.clipId);
  return snapTime(raw, cands, thr);
}

/** 按拖拽种类算出「新项目」（纯·从 base 起算），供拖拽过程实时预览。move 还按指针纵向落点决定换不换轨（REQ D）。 */
function dragResult(d: DragState, clientX: number, clientY: number): Project {
  const target = dragTarget(d, clientX);
  if (d.kind === 'move') {
    const tgt = dropTrackIdAt(d, clientY); // 同类型别的轨→换轨落它上头；null（原轨/跨类型/轨外）→同轨平移
    return tgt ? moveClipToTrack(d.base, d.clipId, tgt, target) : moveClip(d.base, d.clipId, target);
  }
  if (d.kind === 'trim-l') return trimClipStart(d.base, d.clipId, target);
  return trimClipEnd(d.base, d.clipId, target);
}

/** 在片段上按下：选中它并开始一次拖拽（种类＝平移/裁头/裁尾）。全程在 window 上跟踪，移出片段也不丢。
 *  按住 Ctrl/⌘ 点片段体＝把它加进 / 移出多选（不启动拖拽·便于逐个挑一批做批量操作）；普通点＝只选它再拖。 */
function beginDrag(e: PointerEvent, clipId: string, kind: DragKind) {
  if (e.button !== 0) return; // 只认左键拖拽——右键（button 2·唤右键菜单）/中键绝不启动拖拽，免右键顺手把片段拖歪
  if (clientOs === 'darwin' && e.ctrlKey) return; // Mac 上按住 Control 点按就是右键，交给右键菜单
  if (kind === 'move' && (e.ctrlKey || e.metaKey)) { toggleInSelection(clipId); return; } // Ctrl/⌘ 点选：只加减多选、不拖动
  const loc = findClip(project.value, clipId);
  if (!loc) return;
  selectOnly(clipId);
  drag = {
    kind,
    clipId,
    startX: e.clientX,
    baseSnapshot: JSON.stringify(project.value),
    base: project.value,
    origStart: loc.clip.start,
    origDuration: loc.clip.duration,
    origTrackId: loc.track.id,
    origTrackKind: loc.track.kind,
  };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
}

/** 拖拽过程：只实时预览（拖到哪画到哪·不进历史），松手才落定。 */
/**
 * 裁剪时让预览定格到「正被拖的那条边」内侧的那一帧——边裁边看，剪到哪清清楚楚。
 * 只对 trim-l / trim-r 生效（平移不改内容无需刷帧）；播放中不抢 currentTime，免和顺放循环打架。
 * 只读模型 + 设一次 video.currentTime，绝不动时间线数据/历史，出错也伤不到剪辑本身。
 */
function scrubPreviewOnTrim(d: DragState, clientX: number) {
  const v = curVideo();
  if (!v || playing.value || d.kind === 'move') return;
  const target = dragTarget(d, clientX);
  const nudge = 0.02;
  const at = d.kind === 'trim-l' ? target + nudge : target - nudge;
  const hit = sourceTimeAt(project.value, at);
  if (!hit) return;
  const src = Math.min(hit.sourceTime, isFinite(v.duration) ? v.duration : hit.sourceTime);
  if (Math.abs(v.currentTime - src) > 0.02) v.currentTime = src;
}

function onDragMove(e: PointerEvent) {
  if (!drag) return;
  if (drag.kind === 'move') {
    const tgt = dropTrackIdAt(drag, e.clientY);
    dragOverTrackId.value = tgt; // 高亮正拖上去的目标轨（换到别的同类轨时才亮）
    dragToNewTrack.value = !tgt && isPointerBelowTracks(e.clientY); // 拖到所有轨之下＝亮「松手新建一条轨」落区
  } else {
    dragOverTrackId.value = null; // 裁剪不高亮任何轨
    dragToNewTrack.value = false;
  }
  project.value = dragResult(drag, e.clientX, e.clientY); // 预览：换到已有轨即时可见；拖到空白处新建轨只在松手时落定（预览期不改 DOM 轨数·免边界抖动）
  scrubPreviewOnTrim(drag, e.clientX);
}

/** 松手落定：有净位移（含换轨）才走 commit 家族压栈（可撤销）；纯点击/拖回原位且没换轨→还原 base、不进历史。 */
function onDragEnd(e: PointerEvent) {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  const d = drag;
  drag = null;
  dragOverTrackId.value = null; // 松手清掉目标轨高亮
  dragToNewTrack.value = false; // 松手清掉「新建轨」落区高亮
  if (!d) return;
  const target = dragTarget(d, e.clientX);
  const dropTrack = d.kind === 'move' ? dropTrackIdAt(d, e.clientY) : null; // 落在同类型别的轨上＝换轨
  const toNewTrack = d.kind === 'move' && !dropTrack && isPointerBelowTracks(e.clientY); // 落到所有轨之下＝新建一条同类轨放上去
  const origEnd = d.origStart + d.origDuration;
  const movedChanged = target !== d.origStart || !!dropTrack || toNewTrack; // 平移动了 / 换了轨 / 新建轨 都算真改动
  const changed = d.kind === 'trim-r' ? target !== origEnd : d.kind === 'trim-l' ? target !== d.origStart : movedChanged;
  if (!changed) {
    project.value = d.base; // 没净位移也没换轨：还原（撤掉拖拽过程的预览）、绝不塞空历史
    return;
  }
  if (d.kind === 'move') {
    if (dropTrack) commitFrom(d.baseSnapshot, moveClipToTrack(d.base, d.clipId, dropTrack, target)); // 换到已有的同类轨
    else if (toNewTrack) commitFrom(d.baseSnapshot, moveClipToNewTrack(d.base, d.clipId, target)); // 拖到空白处→新建一条同类轨
    else commitFrom(d.baseSnapshot, moveClip(d.base, d.clipId, target)); // 同轨平移
  }
  else if (d.kind === 'trim-l') commitFrom(d.baseSnapshot, trimClipStart(d.base, d.clipId, target));
  else commitFrom(d.baseSnapshot, trimClipEnd(d.base, d.clipId, target));
}

// ── 预览里直接操作画中画小窗（REQ 4e·主流剪辑式所见即所得）：拖窗体＝移动、拖四角＝缩放 ──
// 铁律同时间线拖拽：过程只实时预览（直接换 project.value·不进历史·从 base 快照重算非累积），松手 pointerup 才 commitFrom 落定一步（可撤销）。
//   位移换算：像素位移 ÷ 画布像素尺寸＝归一位移（与叠加框 x/y/w/h 同口径）；写回统一走纯核 setClipBox（自动收口到画布内·至少有面积）。
interface BoxDragState {
  kind: BoxDragKind;
  clipId: string;
  startX: number; startY: number; // 按下时的 client 坐标
  stageW: number; stageH: number; // 按下那刻画布的像素宽高（把位移换算成归一比例）
  baseSnapshot: string; // 按下时的项目 JSON（松手落定当「改前快照」压栈）
  base: Project; // 按下时的项目对象（每次 pointermove 从它重算·非累积）
  origBox: OverlayBox; // 按下时该小窗的归一框
}
const previewDrag = previewPointer(window);

function startPreviewDrag<T extends { base: Project }>(
  e: PointerEvent, state: T, move: (d: T, e: PointerEvent) => void, end: (d: T, e: PointerEvent) => void,
) {
  if (playing.value) togglePlay();
  previewDrag.begin(e, ev => move(state, ev), ev => end(state, ev), () => { project.value = state.base; });
}

/** 把一次画中画拖拽换算成「新归一框」（纯·从 origBox 起算）：move 平移整框、四角各自固定对角改大小。写回时 setClipBox 再统一收口到画布内。
 *  拖拽归一换算数学已抽到 ../utils/dragmath（与裁剪框共用同一套·见文件顶部 import、独立单测）。 */
function boxDragResult(d: BoxDragState, clientX: number, clientY: number): OverlayBox {
  return dragBoxResult({ kind: d.kind, startX: d.startX, startY: d.startY, areaW: d.stageW, areaH: d.stageH, origBox: d.origBox }, clientX, clientY);
}

/** 在画中画小窗（或它某个角把手）上按下：选中它并开始一次拖拽（移动 / 四角缩放）。全程在 window 上跟踪，移出小窗也不丢。 */
function beginBoxDrag(e: PointerEvent, clipId: string, kind: BoxDragKind) {
  if (e.button !== 0 || !e.isPrimary || previewDrag.active) return;
  const loc = findClip(project.value, clipId);
  const rect = stageEl.value?.getBoundingClientRect();
  if (!loc || !rect || rect.width <= 0 || rect.height <= 0) return;
  selectOnly(clipId); // 点一下即选中（把手随之显出来）
  const d: BoxDragState = {
    kind, clipId,
    startX: e.clientX, startY: e.clientY,
    stageW: rect.width, stageH: rect.height,
    baseSnapshot: JSON.stringify(project.value),
    base: project.value,
    origBox: effectiveClipBox(loc.clip), // 底轨没拖过＝从「按原始比例的居中信箱框」起算（拖动/缩放默认不变形·用户 2026-07-17）·画中画/已拖过＝从其框起算（W6·同一处口径）
  };
  startPreviewDrag(e, d, onBoxDragMove, onBoxDragEnd);
}

function onBoxDragMove(d: BoxDragState, e: PointerEvent) {
  project.value = setClipBox(d.base, d.clipId, boxDragResult(d, e.clientX, e.clientY));
}

function onBoxDragEnd(d: BoxDragState, e: PointerEvent) {
  const next = setClipBox(d.base, d.clipId, boxDragResult(d, e.clientX, e.clientY));
  const nb = resolveClipBox(next, findClip(next, d.clipId)!.clip);
  const changed = nb.x !== d.origBox.x || nb.y !== d.origBox.y || nb.w !== d.origBox.w || nb.h !== d.origBox.h;
  if (!changed) { project.value = d.base; return; } // 没净变化：还原（撤掉过程预览）、不进历史
  commitFrom(d.baseSnapshot, next);
}

// ── 预览里直接操作字幕（用户 2026-07-18·主流剪辑式所见即所得）：拖字幕本体＝移到任意位置、拖四角＝以中心为轴缩放 ──
// 与画中画拖框同一铁律：过程只实时预览（直接换 project.value·不进历史·从 base 快照重算非累积），松手 pointerup 才 commitFrom 落定一步（可撤销）；
//   起拖前先实测这句字幕 DOM 的真实中心（无论它此刻是档位定位还是已自由摆放·所见即所得从当前视觉位置起步·绝不跳位）。
//   写位置走纯核 setClipSubtitlePos（写 style.x/y·把档位字幕转成自由定位）、写缩放走 setClipSubtitleScale（写 style.scale·覆盖字号档）——都在 timeline.ts 收口夹取，此处只算几何。
//   SubDragKind/SubDragState/subDragResult（字幕拖拽几何）已随迁 ../utils/dragmath（与框拖拽同一族·独立单测），此处只留拖拽状态。
const SUB_DRAG_SLOP = 3; // 像素：拖过这个阈值才当「真拖动」（免手抖把纯点击当成拖动、误把档位字幕转成自由定位）
/** 在字幕本体（或它某个角把手）上按下：选中它并开始一次拖拽（移动 / 四角缩放）。全程在 window 上跟踪，移出字幕也不丢。 */
function beginSubDrag(e: PointerEvent, clipId: string, kind: SubDragKind) {
  if (e.button !== 0 || !e.isPrimary || previewDrag.active) return;
  const stage = stageEl.value?.getBoundingClientRect();
  const subEl = (e.currentTarget as HTMLElement | null)?.closest('.se-subtitle') as HTMLElement | null; // move＝字幕本体、角＝往上找到本体
  const loc = findClip(project.value, clipId);
  if (!stage || !subEl || !loc || stage.width <= 0 || stage.height <= 0) return;
  selectOnly(clipId); // 点一下即选中（四角把手随之显出来）
  const r = subEl.getBoundingClientRect();
  const centerClientX = r.left + r.width / 2;
  const centerClientY = r.top + r.height / 2;
  const style = clipSubtitleStyle(loc.clip);
  const d: SubDragState = {
    kind, clipId,
    captionW: r.width, captionH: r.height,
    startX: e.clientX, startY: e.clientY,
    stageW: stage.width, stageH: stage.height,
    baseCX: (centerClientX - stage.left) / stage.width,
    baseCY: (centerClientY - stage.top) / stage.height,
    centerClientX, centerClientY,
    startDist: Math.hypot(e.clientX - centerClientX, e.clientY - centerClientY),
    baseScale: subtitleEffectivePct(style) / 100,
    baseSnapshot: JSON.stringify(project.value),
    base: project.value,
    origStyleJSON: JSON.stringify(style),
    moved: false,
  };
  startPreviewDrag(e, d, onSubDragMove, onSubDragEnd);
}

function onSubDragMove(d: SubDragState, e: PointerEvent) {
  if (!d.moved) {
    if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < SUB_DRAG_SLOP) return; // 还没拖过阈值：先不动
    d.moved = true;
  }
  project.value = subDragResult(d, e.clientX, e.clientY);
}

function onSubDragEnd(d: SubDragState, e: PointerEvent) {
  if (!d.moved) { project.value = d.base; return; } // 纯点击（没拖过阈值）：只选中·不改任何外观
  const next = subDragResult(d, e.clientX, e.clientY);
  const nloc = findClip(next, d.clipId);
  const nextStyleJSON = nloc ? JSON.stringify(clipSubtitleStyle(nloc.clip)) : d.origStyleJSON;
  if (nextStyleJSON === d.origStyleJSON) { project.value = d.base; return; } // 外观没净变化：还原、不进历史
  commitFrom(d.baseSnapshot, next);
}

// ── 图片在线实时裁剪（用户 2026-07-18·仅图片画中画·非破坏·主流剪辑式所见即所得）──
// crop＝要从**原图**上裁出保留的那块矩形（归一 0..1·相对素材本身·左上原点），与画布上的叠加框 box 正交（box 管「摆哪多大」·crop 管「原图留哪块」）。
//   满幅 {0,0,1,1}＝不裁（与没裁逐字节一致·零回归）。写回统一走纯核 setClipCrop（自动收口·满幅即清字段）。
// cropMode＝正在裁剪的那段片段 id（''＝没在裁剪）；进入后预览里那张图改由下方「裁剪层」显整幅原图 + 可拖裁剪框。
const cropMode = ref('');
const cropAreaEl = ref<HTMLElement | null>(null); // 裁剪层里「整幅原图」那块区域的 DOM（起拖时实测它的像素尺寸·把指针位移换算成相对原图的归一位移）

/** 选中的这张图是否**已真裁过**（crop 非满幅）——右侧据它显「恢复整幅」按钮 / 备注文案。没选/非图/没裁＝false。 */
const selHasCrop = computed<boolean>(() => (selectedClip.value ? hasExplicitCrop(selectedClip.value) : false));

/**
 * 裁剪层的几何（纯读·仅 cropMode 有值且那段此刻是活跃的图片画中画时给出·否则 null＝不显裁剪层）：
 *   复用与预览完全相同的那只叠加框（overlayFramesAt 的 f.box·所见即所得同一只框），框内按 cropPreviewStyle(满幅) 算出「整幅原图 letterbox 居中」的区域（areaStyle），
 *   区域内再按当前 crop.x/y/w/h 摆出裁剪框（rectStyle·占区域百分比·区域就是整幅原图故裁剪框位置＝crop 本身）。
 *   播放头没压在这段上（预览里这张图也不显）→ 返回 null（裁剪层随之不显·与预览一致）。
 */
const cropOverlay = computed<{ id: string; url: string; boxStyle: CSSProperties; areaStyle: CSSProperties; rectStyle: CSSProperties } | null>(() => {
  const id = cropMode.value;
  if (!id) return null;
  const frame = overlayFramesAt(project.value, playhead.value).find((f) => f.clip.id === id);
  if (!frame) return null; // 播放头没压在这段上→裁剪层不显（与预览里这张图不显一致）
  const mat = findMaterialById(materials.value, frame.clip.materialId);
  if (!mat || mat.kind !== 'image') return null; // 只裁图片（视频/音频不进这条路）
  const url = resolveMaterialUrl(materials.value, frame.clip.materialId, '');
  if (!url) return null; // 素材地址解析不出（丢了）→不摆空壳
  const box = frame.box; // 与预览同一只叠加框（所见即所得）
  const matW = mat.width || 0, matH = mat.height || 0;
  const cw = project.value.canvas.width, ch = project.value.canvas.height;
  const boxAspect = (ch > 0 && box.h > 0) ? (cw / ch) * (box.w / box.h) : 1; // 叠加框像素宽高比（舞台按画布 1:1 呈现·无需实测）
  const area = cropPreviewStyle(FULL_FRAME_CROP, matW, matH, boxAspect); // 满幅→整幅原图在框内的 letterbox 居中区
  const crop = resolveCrop(frame.clip) ?? { ...FULL_FRAME_CROP }; // 没裁过＝整幅（裁剪框先框住整幅·可拖角缩进）
  const boxStyle = {
    left: (box.x * 100).toFixed(3) + '%', top: (box.y * 100).toFixed(3) + '%',
    width: (box.w * 100).toFixed(3) + '%', height: (box.h * 100).toFixed(3) + '%',
  } as CSSProperties;
  const areaStyle = {
    position: 'absolute',
    left: area.boxLeftPct.toFixed(4) + '%', top: area.boxTopPct.toFixed(4) + '%',
    width: area.boxWidthPct.toFixed(4) + '%', height: area.boxHeightPct.toFixed(4) + '%',
  } as CSSProperties;
  const rectStyle = {
    left: (crop.x * 100).toFixed(4) + '%', top: (crop.y * 100).toFixed(4) + '%',
    width: (crop.w * 100).toFixed(4) + '%', height: (crop.h * 100).toFixed(4) + '%',
  } as CSSProperties;
  return { id, url, boxStyle, areaStyle, rectStyle };
});

// 裁剪框拖拽：与画中画拖窗同一铁律（过程只实时预览·直接换 project.value 不进历史·从 origCrop 起算非累积·松手才 commitFrom 落定一步可撤销）。
//   位移换算：指针像素位移 ÷ 「整幅原图区域」实测像素尺寸 ＝ 相对原图的归一位移（与 crop x/y/w/h 同口径）；写回统一走纯核 setClipCrop（自动夹 [MIN_CROP_SIZE,1] 且整块落在原图内）。
interface CropDragState {
  kind: BoxDragKind; // 复用 'move' | 四角（几何与画中画拖框同构）
  clipId: string;
  startX: number; startY: number; // 按下时的 client 坐标
  areaW: number; areaH: number; // 按下那刻「整幅原图区域」的像素宽高（把位移换算成相对原图的归一比例）
  baseSnapshot: string; // 按下时的项目 JSON（松手落定当「改前快照」压栈）
  base: Project; // 按下时的项目对象（每次 pointermove 从它重算·非累积）
  origCrop: OverlayBox; // 按下时的裁剪框（resolveCrop·没裁过＝满幅）
}

/** 把一次裁剪拖拽换算成「新裁剪框」（纯·从 origCrop 起算）：move 平移整框、四角各自固定对角改大小。写回时 setClipCrop 再统一收口到原图内、至少留 2%。
 *  拖拽归一换算数学已抽到 ../utils/dragmath（与画中画框共用同一套·见文件顶部 import、独立单测）。 */
function cropDragResult(d: CropDragState, clientX: number, clientY: number): OverlayBox {
  return dragBoxResult({ kind: d.kind, startX: d.startX, startY: d.startY, areaW: d.areaW, areaH: d.areaH, origBox: d.origCrop }, clientX, clientY);
}

/** 在裁剪框（或它某个角把手）上按下：开始一次裁剪拖拽（移动 / 四角改大小）。全程在 window 上跟踪，移出区域也不丢。实测「整幅原图区域」像素尺寸换算位移。 */
function beginCropDrag(e: PointerEvent, kind: BoxDragKind) {
  if (e.button !== 0 || !e.isPrimary || previewDrag.active) return;
  const id = cropMode.value;
  const loc = id ? findClip(project.value, id) : null;
  const rect = cropAreaEl.value?.getBoundingClientRect();
  if (!loc || !rect || rect.width <= 0 || rect.height <= 0) return;
  const d: CropDragState = {
    kind, clipId: id,
    startX: e.clientX, startY: e.clientY,
    areaW: rect.width, areaH: rect.height,
    baseSnapshot: JSON.stringify(project.value),
    base: project.value,
    origCrop: resolveCrop(loc.clip) ?? { ...FULL_FRAME_CROP }, // 没裁过＝从满幅起算（首次拖角就从整幅缩进）
  };
  startPreviewDrag(e, d, onCropDragMove, onCropDragEnd);
}

function onCropDragMove(d: CropDragState, e: PointerEvent) {
  project.value = setClipCrop(d.base, d.clipId, cropDragResult(d, e.clientX, e.clientY));
}

function onCropDragEnd(d: CropDragState, e: PointerEvent) {
  const next = setClipCrop(d.base, d.clipId, cropDragResult(d, e.clientX, e.clientY));
  const loc2 = findClip(next, d.clipId);
  const nc = loc2 ? (resolveCrop(loc2.clip) ?? { ...FULL_FRAME_CROP }) : { ...FULL_FRAME_CROP }; // 读回收口后的裁剪框（满幅→满幅常量）
  const oc = d.origCrop; // 起拖裁剪框（已归一·满幅→{0,0,1,1}）
  const changed = nc.x !== oc.x || nc.y !== oc.y || nc.w !== oc.w || nc.h !== oc.h;
  if (!changed) { project.value = d.base; return; } // 没净变化（纯点击/拖回原位）：还原（撤掉过程预览）·不进历史
  commitFrom(d.baseSnapshot, next);
}

/** 点「裁剪这张图 / 完成裁剪」：进入 / 退出裁剪模式。进入时若播放头没压在这段上，先把它挪进这段范围（裁剪层随之显出来·所见即所得）。 */
function toggleCropMode() {
  const id = selectedClipId.value;
  if (!id || !selectedIsImage.value) { cropMode.value = ''; return; }
  if (cropMode.value === id) { cropMode.value = ''; return; } // 再点＝退出
  cropMode.value = id;
  const loc = findClip(project.value, id);
  if (loc) {
    const c = loc.clip;
    if (playhead.value < c.start || playhead.value >= c.start + c.duration) seekTo(c.start + c.duration / 2); // 挪进这段范围（取中点·稳落在内）
  }
}

/** 点「恢复整幅」：把选中这张图的裁剪清成整幅（＝不裁·原图本就没被改过）·落一步可撤销。 */
function resetSelCrop() {
  const id = selectedClipId.value;
  if (!id) return;
  commit(setClipCrop(project.value, id, { ...FULL_FRAME_CROP }));
}

// 选中片段一变（或选到非图片）→ 退出裁剪模式（绝不把上一张图的裁剪框错留在这张图上·所见即所得跟着选中走）。
watch(selectedClipId, (id) => {
  if (cropMode.value && cropMode.value !== id) cropMode.value = '';
});
// 选中的这段若不再是图片（罕见·如换素材）→ 退出裁剪模式。
watch(selectedIsImage, (isImg) => {
  if (cropMode.value && !isImg) cropMode.value = '';
});

/**
 * 键盘快捷键：Ctrl/⌘+Z 撤销、Ctrl/⌘+Shift+Z 或 Ctrl+Y 重做（撤销/重做全局生效）；
 * 其余（空格播放/暂停·方向键微调播放头[按 Shift 跨秒]·Home/End 到头尾·[ ] 跳相邻剪辑点·+/- 缩放时间线·Ctrl/⌘+B 分割·Delete 删片段）
 * 一旦焦点落在输入框/文本域就整体让位——绝不劫持用户正在键入的数值（Ctrl+B 分割也在让位之后，打字时不会误切）。
 */
function onKey(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && !e.shiftKey && k === 'z') { e.preventDefault(); undo(); return; }
  if (mod && (k === 'y' || (e.shiftKey && k === 'z'))) { e.preventDefault(); redo(); return; }
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  const typing = tag === 'INPUT' || tag === 'TEXTAREA';
  if (typing) return;
  // 选中画中画/主视频后按 Shift＝恢复该画面的原始宽高比例（撤销之前的自由拉伸变形·用户 2026-07-17）。
  //   只在确有变形时才动（selCanRestoreAspect）——没变形＝无操作，故绝不打扰「Shift＋方向键跳秒」这类常规组合（那时画面本就是原始比例）。!e.repeat：按住不连发。
  if (e.key === 'Shift' && !e.repeat && !mod && selCanRestoreAspect.value) { e.preventDefault(); restoreSelAspect(); return; }
  if (mod && k === 'b') { e.preventDefault(); if (canSplit.value) splitAtPlayhead(); return; } // 主流剪辑式：Ctrl/⌘+B 在播放头处分割
  if (mod) return; // 其余快捷键不叠加修饰键，避免和浏览器/系统组合键抢
  if (e.code === 'Space' || e.key === ' ') { e.preventDefault(); togglePlay(); return; }
  if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(playhead.value - (e.shiftKey ? 1 : FRAME_STEP)); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(playhead.value + (e.shiftKey ? 1 : FRAME_STEP)); return; }
  if (e.key === 'Home') { e.preventDefault(); seekTo(0); return; }
  if (e.key === 'End') { e.preventDefault(); seekTo(timelineTotal.value); return; }
  if (e.key === '[') { e.preventDefault(); seekTo(prevEdge(project.value, playhead.value)); return; }
  if (e.key === ']') { e.preventDefault(); seekTo(nextEdge(project.value, playhead.value)); return; }
  if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomIn(); return; }
  if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomOut(); return; }
  if (e.key === 'Escape' && multiCount.value >= 2) { e.preventDefault(); clearSelection(); return; } // 多选时 Esc＝取消这一批选中（捕获段的 onEscCap 会先拦下；这里是兜底）
  if ((e.key === 'Delete' || e.key === 'Backspace') && canDelete.value) { e.preventDefault(); removeSelected(); } // 单选删 1 段、多选一次删一批
}
/** —— 全屏预览播放（播放控制栏）：把整块预览（画面＋画中画＋字幕＋所见即所得效果）用浏览器原生全屏铺满屏幕播放。 */
const previewSectionEl = ref<HTMLElement | null>(null); // 进全屏的容器＝整块预览区（含底部播放控制条·全屏里也能操控）
const isFullscreen = ref(false); // 是否正处于全屏（按钮据此换「进入/退出」图标·退出全屏时同步复位）
/** 进/退全屏切换：已在全屏→退出；否则请求整块预览进全屏。浏览器不支持/被拒时静默不崩（退化为不全屏·绝不报错吓人）。 */
function toggleFullscreen() {
  const el = previewSectionEl.value;
  if (!el) return;
  try {
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
    } else {
      void el.requestFullscreen?.().catch(() => { /* 用户手势外调用/被策略拒绝：静默 */ });
    }
  } catch { /* 老浏览器无全屏 API：静默不崩 */ }
}
/** 全屏态变化（含用户按 Esc / 系统退出）→ 同步按钮图标。 */
function onFullscreenChange() { isFullscreen.value = !!document.fullscreenElement; }

/** —— 字幕横竖版自适应（W7）：实时量预览舞台的渲染高，喂给字幕基准字号（sh/22·所见即所得），舞台一变（横竖版切换/窗口缩放/进退全屏）字幕大小随之自适应。 */
let stageResizeObs: ResizeObserver | null = null;
function observeStageSize() {
  const el = stageEl.value;
  if (!el || typeof ResizeObserver === 'undefined') return;
  stagePxH.value = el.getBoundingClientRect().height; // 先量一次初值（免得首帧字幕用缺省字号闪一下）
  stageResizeObs = new ResizeObserver((entries) => {
    for (const e of entries) {
      const h = e.contentRect?.height || 0;
      if (h > 0) stagePxH.value = h;
    }
  });
  stageResizeObs.observe(el);
}

/** BUG-11 复证（2026-08-20）：多选片段时按 Esc 只取消这一批选中——挂捕获段 + stopPropagation，
 *  全局关闭链/遮罩指令收不到这枚 Esc，绝不顺手把整个创作台关了（一键关两层的坑）。 */
function onEscCap(e: KeyboardEvent) {
  if (e.key !== 'Escape' || isImeEvent(e)) return;
  if (multiCount.value >= 2) {
    e.stopPropagation();
    e.preventDefault();
    clearSelection();
    return;
  }
  // T172：剪辑器内部的右键菜单（片段 / 素材）开着时，这枚 Esc 归菜单——它自己那只捕获段监听会把菜单关掉。
  //   守卫绝不抢这一枚：抢了就变成「关个右键菜单还顺带弹一条关闭确认」，那是矫枉过正（也是一种弱化）。
  if (clipMenu.value || materialMenu.value) return;
  // T172：确认条开着时这枚 Esc 先收条（等价于点「取消」），别越过条把整个创作台端走。
  if (closeAsk.value) { e.stopPropagation(); e.preventDefault(); closeAsk.value = false; return; }
  // T172：有没落盘的改动时，Esc 走与 ✕ 同一个出口——否则它冒到首页全局链，'studio' 那层直接把整个录屏面板关掉，
  //   面板一卸载剪辑器跟着卸载，攒着的这一版就无声没了。非脏态、无多选时一字不动地放行给全局链（与改前逐字等价）。
  if (dirty.value) { e.stopPropagation(); e.preventDefault(); void requestClose(); }
}

onMounted(() => {
  window.addEventListener('keydown', onEscCap, true); // 捕获段：多选时这枚 Esc 只归剪辑器（先全局链一步拦下）
  window.addEventListener('keydown', onKey);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  observeStageSize();
  // 恢复在跑的一键成片后台任务（4.3 后台化的意义所在）：发起后关掉剪辑器/刷新页面，回来接着看进度、出片照常落「我的交付物」。
  void oneTracker.restore();
});
onBeforeUnmount(() => {
  oneTracker.dispose();
  oneUpload.abort();
  previewDrag.cancel();
  window.removeEventListener('keydown', onEscCap, true);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('keydown', onClipMenuKey, true); // 万一退出剪辑器时右键菜单还开着，摘掉它的 Esc 监听免泄漏
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (stageResizeObs) { try { stageResizeObs.disconnect(); } catch { /* 忽略 */ } stageResizeObs = null; } // 停掉舞台尺寸监听，杜绝泄漏
  if (document.fullscreenElement) { try { void document.exitFullscreen?.(); } catch { /* 忽略 */ } } // 退出剪辑器时别把整页留在全屏
  // T172：退出剪辑器时那记悬着的自动保存**别一 clearTimeout 就扔了**——取消防抖后立刻把这一版发出去
  //   （fetch 不随组件卸载中断，请求照样落盘）；不 await（卸载钩子里等不得），发出即可。
  if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = undefined; void runAutosave(); }
  releaseUnloadGuard('studio-editor-dirty'); // 注销自己那条守卫理由（录制那只还登记着就不会被摘）
  stopTailClock(); // 退出剪辑器时停掉尾段时钟的 rAF，杜绝泄漏
  for (const u of importedObjectUrls) { try { URL.revokeObjectURL(u); } catch { /* 已回收/非法地址忽略 */ } } // 回收导入素材的 blob: 地址，杜绝泄漏
});

/** 缩放值按档位取整（≥16 取整·低倍率留两位小数）——绝不 round 成 0 把时间线压塌（0.05×1.4 round 成 0 就是事故）。 */
function snapPps(v: number): number { return v >= 16 ? Math.round(v) : Math.round(v * 100) / 100; }
function zoomIn() { pxPerSec.value = Math.min(MAX_PX_PER_SEC, snapPps(pxPerSec.value * 1.4)); }
function zoomOut() { pxPerSec.value = Math.max(MIN_PX_PER_SEC, snapPps(pxPerSec.value / 1.4)); }
function zoomFit() {
  const host = scrollEl.value;
  const total = timelineTotal.value;
  if (!host || total <= 0) return;
  timelineViewport.value = host.clientWidth;
  const avail = host.clientWidth - timelinePadding(host.clientWidth);
  if (avail <= 0) return;
  // ★用户 2026-07-20「点击适应，下面的轨道的所有素材要能在没有横向滑块的情况下，全部看到。哪怕再长的视频都要一眼能看到全部轨道的素材」：
  //   旧版 Math.max(16,…) 把缩放夹在 16 px/s——97.7 秒的片要 1563px+240 留白，窗口稍窄就冒出横向滚动条、最右一截永远看不见。
  //   现撤掉 16 下限（MIN_PX_PER_SEC=0.05·10 小时的片也只要 1800px）、且不 round（15.3 截成 15 又铺不满）——整段时长永远正好铺满可视宽。
  pxPerSec.value = fitPxPerSec(avail, total);
}

/** 载入一份录像/工程后，把整条时间线自动缩放到正好铺满窗口（一眼看全整条）。
 *  等 DOM 布好、容器有真实宽度再量，故 nextTick + rAF；新录像 / 打开本机文件 / 打开已存工程三条载入路共用这一个入口。 */
function fitTimelineSoon() {
  nextTick(() => requestAnimationFrame(() => zoomFit()));
}

/**
 * 时间线滚轮：Ctrl/⌘+滚轮或触控板双指捏合＝以光标所指时刻为锚缩放（该点缩放前后始终停在光标下、画面不跳）；
 * 触控板横滑交给浏览器；普通滚轮＝把纵向滚轮转成横向滚动（时间线是横向长卷，鼠标用户不必去够底部滚动条）。
 * 仅在没有纵向可滚时才接管普通滚轮——轨道多到需要上下翻看时，把纵向让还给浏览器，绝不困住用户。
 */
function onTimelineWheel(e: WheelEvent) {
  const host = scrollEl.value;
  if (!host) return;
  const action = timelineWheel(e);
  if (!action) return;
  if ('zoom' in action) {
    e.preventDefault();
    zoomTimelineAt(e.clientX, action.zoom);
    return;
  }
  if (host.scrollHeight > host.clientHeight) return; // 有纵向内容要看时不抢纵向滚轮
  if (host.scrollWidth <= host.clientWidth) return; // 没有横向可滚就放行、不做无谓拦截
  e.preventDefault();
  host.scrollLeft += action.scroll;
}
let wheelPps = 0;
/** 缩放 factor 倍，光标所指的时刻留在原地。滚轮和捏合都走这里。 */
function zoomTimelineAt(clientX: number, factor: number) {
  const host = scrollEl.value;
  if (!host) return;
  const viewportX = clientX - host.getBoundingClientRect().left;
  const anchorTime = pxToTime(viewportX + host.scrollLeft, pxPerSec.value);
  // 比例会取整。捏合的每一小步先记在 wheelPps 里，攒够了才跳一档，不然全被取整吃掉。
  if (snapPps(wheelPps) !== pxPerSec.value) wheelPps = pxPerSec.value;
  wheelPps = Math.max(MIN_PX_PER_SEC, Math.min(MAX_PX_PER_SEC, wheelPps * factor));
  const next = snapPps(wheelPps);
  if (next === pxPerSec.value) return;
  pxPerSec.value = next;
  nextTick(() => {
    const h = scrollEl.value;
    if (h) h.scrollLeft = Math.max(0, timeToPx(anchorTime, pxPerSec.value) - viewportX);
  });
}
// Safari 和 Mac 窗口的触控板捏合不发滚轮，发 gesture 事件。只接 Mac：iPad 上两指按下时，片段已经在跟着手指走了。
watch(scrollEl, (host, _, onCleanup) => {
  if (!host || clientOs !== 'darwin') return;
  const step = pinchSteps();
  const onPinch = (e: Event) => {
    e.preventDefault(); // 整页不跟着放大
    const { type, scale, clientX } = e as Event & { scale: number; clientX: number };
    const factor = step(type, scale);
    if (factor !== 1) zoomTimelineAt(clientX, factor);
  };
  const types = ['gesturestart', 'gesturechange', 'gestureend'];
  for (const type of types) host.addEventListener(type, onPinch);
  onCleanup(() => { for (const type of types) host.removeEventListener(type, onPinch); });
});

// —— 工程存档：手动保存 / 自动保存 / 打开 / 删除（§7.4 自动保存与恢复）——

/** 把当前编辑器里「影响成片」的状态收拢成编解码纯核的输入（源不可持久时 srcUrl 置空·绝不写进存不回的地址）。
 *  mats＝已换成同源地址的素材库快照（由 persistProjectAssetsForSave 上传得到·缺省空）；posterOverride＝已上传成同源地址的背景海报（缺省不覆盖·仍由编解码核按能否持久取舍）。 */
function currentEditorState(mats: Material[] = [], posterOverride?: string): StudioEditorState {
  const proj: Project = posterOverride
    ? { ...project.value, canvas: { ...project.value.canvas, poster: posterOverride } }
    : project.value;
  return {
    project: proj,
    subColor: subColor.value,
    subPos: subPos.value,
    srcW: srcDims.value.w,
    srcH: srcDims.value.h,
    // 存能长期打开的那条源地址：录完存进「我的录像」拿到的同源地址优先，其次同源播放地址；都不可持久（本机 blob:）则置空、由界面拦下不写存不回的地址。
    srcUrl: persistableSourceUrl(activeSrcUrl.value || '', activePersistUrl.value),
    srcDurSec: activeSrcDur.value,
    hasAudio: activeHasAudio.value === true,
    materials: mats,
  };
}

// —— 存工程前把「本次会话内的素材/海报」（blob:/data: 临时字节）字节存进媒体库、换成能长期打开的同源地址（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）——
//   已是同源/网络地址的原样留；同一条 blob 一次会话只上传一次（uploadedAssetCache 缓存·防每次自动保存重复上传）；
//   读不到字节/上传失败的那条：素材登记仍存下（结构不丢）但 url 置空——重开时素材面板诚实标「画面无法恢复·请重新导入」，海报则这次不存（下次打开没海报·诚实不假装），绝不阻断保存。
//   rec-0（本次录像/主素材）不在此列——它的字节由源视频那条路（srcUrl/我的录像）单独持久；这里只管摄像头画中画 + 后加素材（导入/配音/配图/图生视频/LOGO）。
const uploadedAssetCache = new Map<string, string>(); // blob:/data: 地址 → 已上传拿到的同源地址（会话级·防自动保存反复上传同一条）

/** 把一条本次会话内的临时地址（blob:/data:）字节上传换成同源地址；已是同源/网络地址原样返回；空/上传失败返回空串（调用方据此诚实降级·绝不阻断保存）。 */
async function persistOneAssetUrl(url: string, kind: Material['kind']): Promise<string> {
  if (!url) return '';
  if (!url.startsWith('blob:') && !url.startsWith('data:')) return url; // 已能长期打开·原样
  const cached = uploadedAssetCache.get(url);
  if (cached) return cached; // 本会话已上传过·复用同源地址
  try {
    const blob = await (await fetch(url)).blob(); // 本会话 blob:/data: 可直接 fetch 到字节
    const mime = blob.type || (kind === 'image' ? 'image/png' : kind === 'audio' ? 'audio/mpeg' : 'video/mp4');
    const saved = await studioUploadMaterial(blob, mime);
    uploadedAssetCache.set(url, saved.url);
    return saved.url;
  } catch {
    return ''; // 读不到字节/上传失败 → 空串·调用方诚实降级
  }
}

/** 存工程前：把素材库快照（摄像头 + 后加素材·除 rec-0）与背景海报里本次会话的临时字节全部换成同源地址，返回给编解码核落盘。 */
async function persistProjectAssetsForSave(): Promise<{ materials: Material[]; poster: string }> {
  const out: Material[] = [];
  for (const m of materials.value) {
    if (m.id === 'rec-0') continue; // 主素材由 srcUrl 单独持久·不在素材清单里重复存
    const persisted: Material = { id: m.id, name: m.name, kind: m.kind };
    if (m.width) persisted.width = m.width;
    if (m.height) persisted.height = m.height;
    if (m.durationSec) persisted.durationSec = m.durationSec;
    if (m.hasAudio !== undefined) persisted.hasAudio = m.hasAudio;
    const url = await persistOneAssetUrl(m.url || '', m.kind);
    if (url) persisted.url = url; // 换到同源地址才挂 url；换不到→url 缺失（重开诚实标缺失）
    out.push(persisted);
  }
  // 背景海报（智能海报·同为生成素材）：blob: 临时字节也上传换同源，重开才能恢复；换不到则这次不存海报（下次打开没海报·诚实不假装）。
  const poster = await persistOneAssetUrl(project.value.canvas.poster || '', 'image');
  return { materials: out, poster };
}

/** 手动保存：首次→新建拿 id，其后→按 id 覆盖。源是本机文件（存不回）时诚实拦下、指路先存进「我的录像」。 */
async function saveProject() {
  if (saveState.value === 'saving') return;
  if (!canPersistSource.value) {
    saveState.value = 'error';
    saveErr.value = saveHint.value;
    return;
  }
  saveState.value = 'saving';
  saveErr.value = '';
  try {
    // 先把本次会话内的素材/海报字节存进媒体库、换成同源地址（下次打开画面/声音才能恢复），再连同轨道/字幕一起落盘。
    const { materials: mats, poster } = await persistProjectAssetsForSave();
    const content = toProjectContent(currentEditorState(mats, poster || undefined), projectName.value);
    if (projectId.value) {
      const { project: doc } = await studioSaveProject(projectId.value, content);
      projectName.value = doc.name;
    } else {
      const { project: doc } = await studioCreateProject(content);
      projectId.value = doc.id;
      projectName.value = doc.name;
    }
    saveState.value = 'saved';
    dirty.value = false; // T172：手动保存成功＝台面干净
  } catch (e) {
    saveState.value = 'error';
    saveErr.value = (e as Error).message || ui('保存失败，请稍后重试');
  }
}

// 自动保存：存过一次之后，编辑落定 1.5 秒静默回写（防抖·只动「保存中/已保存」）。
let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
let autosaveInFlight = false; // 上一次自动保存（含素材字节上传）是否还在进行——防并发上传同一批字节
let autosavePending = false;  // 上传期间又有新改动——记下待办，等这轮结束再排一次把最新状态落盘
function scheduleAutosave() {
  if (applyingOpened) return; // 正在把存档套进来·不是用户编辑
  // T172：先置脏，再走两条「存不了」的早退——「一次都没存过」「本机文件源存不回」恰恰是最容易丢东西的两种，
  //   放到早退之后置脏就等于给这两种情形免了守卫，那守卫就是摆设。
  //   sysSync＝这一轮是系统侧变动（探到真实时长/分辨率、后台把录像存进「我的录像」拿到同源地址）：照排自动保存，
  //   但绝不据此当成「用户有未保存改动」——不然人刚进剪辑器一个字没动，点 ✕ 也要被拦一道（矫枉过正也是弱化）。
  if (!sysSync) dirty.value = true;
  if (!canAutosave.value) return;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(runAutosave, 1500);
}
async function runAutosave() {
  if (!canAutosave.value) return;
  if (autosaveInFlight) { autosavePending = true; return; } // 上一轮还在上传素材字节·别并发·标记待办
  autosaveInFlight = true;
  saveState.value = 'saving';
  try {
    // 先把本次会话内的素材/海报字节换成同源地址（同一条 blob 会话内只上传一次·见 uploadedAssetCache），再落盘。
    const { materials: mats, poster } = await persistProjectAssetsForSave();
    if (!projectId.value) return; // 上传期间工程被删/重置→别再落盘
    const content = toProjectContent(currentEditorState(mats, poster || undefined), projectName.value);
    await studioAutosaveProject(projectId.value, content);
    saveState.value = 'saved';
    dirty.value = false; // T172：这一版真落盘了才敢清脏
  } catch (e) {
    saveState.value = 'error';
    saveErr.value = (e as Error).message || ui('自动保存失败，改动仍在。请手动保存工程。');
  } finally {
    autosaveInFlight = false;
    if (autosavePending) { autosavePending = false; scheduleAutosave(); } // 上传期间又有新改动·再排一次把最新状态落盘
  }
}

/** T172：立刻把待办的自动保存冲刷掉，返回「这一版是不是已经落盘了」。
 *  有悬着的防抖定时器就取消并立刻跑一轮；上一轮还在上传素材字节就等它 finally 之后再补一轮
 *  （runAutosave 遇 in-flight 会立刻 return，只 await 一次并不等于落了盘，故必须补跑）——绝不并发上传同一批字节。 */
async function flushAutosave(): Promise<boolean> {
  if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = undefined; }
  if (!canAutosave.value) return false; // 存不回/没存过：交给确认条那条路，绝不假装存上了
  for (let round = 0; round < 3; round += 1) { // 至多补三轮：一轮在飞、一轮 pending、一轮兜底
    autosavePending = false;
    await runAutosave();
    if (!autosaveInFlight && !autosavePending) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  return saveState.value === 'saved' && !dirty.value;
}

/** T172：顶栏 ✕ / Esc 的统一出口——能悄悄存掉就存掉再走，存不掉就把选择权原样交给用户，绝不一枚 ✕ 吞掉这一版。
 *  注意「先亮条再冲刷」：上传大素材可能要好一会儿，条上那颗「直接关闭」全程可点，
 *  「随时能退出剪辑器」这个本来就有的能力一点没少（也因此不需要给保存加任何硬超时）。
 *  ★S-01（2026-09-12 审查发现）：导出/处理在跑时也得先问一句——原先只查 dirty：导出中点 ✕ 后端照样跑完落库，
 *  但结果不再回这个窗口、任何入口都找不到那份成片（用户以为没导成，磁盘却吃了）。 */
const closeBusyAsk = ref(false); // 关闭确认条当前是「忙线挡关」形态（导出/处理在跑）
async function requestClose(): Promise<void> {
  if ((exporting.value || opBusy.value) && !closeAsk.value) { closeBusyAsk.value = true; closeAsk.value = true; return; }
  if (!dirty.value) { emit('close'); return; } // 没改动：与加守卫之前逐字一致，一点就关
  if (!canAutosave.value) { closeAsk.value = true; return; } // 存不回/没存过：直接问
  closeAsk.value = true;
  closeFlushing.value = true;
  try {
    if (await flushAutosave()) { closeAsk.value = false; emit('close'); return; }
  } finally {
    closeFlushing.value = false;
  }
  // 冲刷没成（网络/上传失败）：条留着，saveErr 已在提示条上如实说明，用户自己选
}
/** 确认条「直接关闭」：用户已知情，照他的意思走。 */
function closeAnyway(): void { closeAsk.value = false; closeBusyAsk.value = false; emit('close'); }
/** 确认条「保存并关闭」：走手动保存那条路，成功才关；失败则条留着、saveErr 如实显示。 */
async function saveAndClose(): Promise<void> {
  await saveProject();
  if (saveState.value === 'saved') { closeAsk.value = false; emit('close'); }
}
// 脏态期间登记一道浏览器级关闭守卫（误按 Ctrl+W / F5 先弹原生确认）。走 utils/unloadGuard 唯一登记处——
//   录屏面板「录制中」那只也登记在同一处，两边谁都顶不掉谁（直接抢 window.onbeforeunload 就会互相摘没）。
watch(dirty, (on) => { if (on) acquireUnloadGuard('studio-editor-dirty'); else releaseUnloadGuard('studio-editor-dirty'); });
// project 每次编辑都整份换新引用（commit/undo/redo 都替换），故浅监听即可；字幕样式也各排一次自动保存。
// T172 把这条 watch 一分为二：只有**用户编辑**那组才置脏（关闭守卫据脏态拦人），源与元数据那组照排自动保存但不置脏——
//   分两条而不是共用一个开关，是为了「用户编辑与系统变动同一轮一起来」时也绝不把用户那笔改动漏标成干净。
watch([project, subColor, subPos], scheduleAutosave);
// 源与元数据的系统侧变动（探到真实时长/分辨率/有无声音、打开存档换源；activePersistUrl＝录完后台存进「我的录像」
//   拿到同源地址那一刻，源从「存不回」变「存得回」）：照排一次自动保存把这一版补上，但这不是用户改的，不算未保存改动。
watch([activeSrcUrl, activeSrcDur, activeHasAudio, srcDims, activePersistUrl], () => {
  sysSync = true;
  try { scheduleAutosave(); } finally { sysSync = false; }
});

/** 改完工程名（失焦/回车）：净化空名，已存过就顺手排一次自动保存把新名落盘。 */
function onProjectRenamed() {
  projectName.value = projectName.value.trim() || '未命名工程';
  // T172：不再按「存没存过」分叉——改名就是用户的改动，一律走 scheduleAutosave：
  //   存过的照旧排一次自动保存把新名落盘；没存过的至少置脏，关闭前会问一句，绝不把刚改的名字悄悄吞掉。
  scheduleAutosave();
}

/** 开/关「我的工程」面板：打开时拉取工程列表（更新时间倒序）。 */
async function toggleOpenPanel() {
  openPanelShown.value = !openPanelShown.value;
  pendingDeleteId.value = null; // 每次开/关面板都清掉未决的「删除？」，别让上次的二次确认残留
  if (!openPanelShown.value) return;
  openLoading.value = true;
  openErr.value = '';
  try {
    const { projects } = await studioListProjects();
    projectsList.value = projects;
  } catch (e) {
    openErr.value = (e as Error).message || ui('工程列表加载失败');
  } finally {
    openLoading.value = false;
  }
}

/** 把一份存档套进编辑器（源改指到存档记的那段·历史清空·期间不触发自动保存）。 */
function applyOpenedState(st: StudioEditorState, id: string, name: string) {
  applyingOpened = true;
  project.value = st.project;
  subColor.value = st.subColor;
  subPos.value = st.subPos;
  srcDims.value = { w: st.srcW, h: st.srcH };
  activeSrcUrl.value = st.srcUrl;
  activeSrcDur.value = st.srcDurSec;
  activeHasAudio.value = st.hasAudio;
  activePersistUrl.value = ''; // 存档里的 srcUrl 已是同源可持久地址·别把上一段录像的「我的录像」地址串过来
  activeAudioMiss.value = '';  // 打开的老工程若无声，走中性「这段没有声音」·不套用录制时那句「你没勾分享音频」
  // 素材库快照恢复（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）：把存档里的素材（摄像头 + 导入/配音/配图/图生视频/LOGO）装回 addedMaterials，
  //   materials 计算属性据此重建素材库、片段的 materialId 就能重新解析到画面/声音；缺 url 的那条（当初没随工程存下）由素材面板诚实标缺失。rec-0 主素材由上面的 srcUrl 重建、这里滤掉防重复。
  addedMaterials.value = st.materials.filter((m) => m.id !== 'rec-0');
  projectId.value = id;
  projectName.value = name || '未命名工程';
  past.value = [];
  future.value = [];
  clearSelection();
  playhead.value = 0;
  built = true; // 时间线已从存档取回·别让预览元数据回调再重建覆盖
  saveState.value = 'saved';
  saveErr.value = '';
  dirty.value = false;  // T172：刚打开一份存档＝干净台面（这一版就是盘上那一版）
  closeAsk.value = false; // 上一份留下的确认条别跨工程残留
  fitTimelineSoon(); // 打开已存工程也自动缩放到铺满窗口（与新录像一致）
  nextTick(() => { applyingOpened = false; });
}

/** 打开一份工程：读回内容信封→编解码纯核解码（宽容·绝不崩）→套进编辑器。 */
async function openProject(id: string) {
  try {
    const { project: doc } = await studioGetProject(id);
    const st = fromProjectContent(doc as unknown as StudioProjectContent);
    applyOpenedState(st, doc.id, doc.name);
    openPanelShown.value = false;
  } catch (e) {
    openErr.value = (e as Error).message || ui('打开工程失败');
  }
}

/** 删除一份工程（幂等·已过「删除？」两步确认）：删的正是当前打开的这份→回到「未存」态，下次保存会新建。 */
async function confirmDeleteProject(id: string) {
  pendingDeleteId.value = null;
  try {
    await studioDeleteProject(id);
    projectsList.value = projectsList.value.filter((p) => p.id !== id);
    if (projectId.value === id) {
      projectId.value = null;
      saveState.value = 'idle';
    }
  } catch (e) {
    openErr.value = (e as Error).message || ui('删除工程失败');
  }
}

/** 顶栏保存状态徽标（文案 + 样式档）。 */
const saveChip = computed(() => {
  if (saveState.value === 'saving') return { text: ui('保存中…'), cls: 'busy' };
  if (saveState.value === 'error') return { text: ui('未保存'), cls: 'err' };
  if (dirty.value) {
    if (canAutosave.value) return { text: ui('等待自动保存'), cls: 'busy' };
    return { text: canPersistSource.value ? ui('请先保存工程') : ui('未保存'), cls: 'busy' };
  }
  if (saveState.value === 'saved' || projectId.value) return { text: ui('已保存'), cls: 'ok' };
  return { text: ui('未保存'), cls: 'idle' };
});

/** 工程列表里的「多久前」友好时刻。 */
// fmtWhen/fmtTime/fmtTimeMs/fmtBytes/fmtDur（时间/尺寸格式化族）拆到 utils/studioformat（纯函数·可独立单测）。

// T53：属性面板已拆出 StudioPropsPanel.vue——状态/逻辑留这里，模板经 inject 取用（绑定名零改动）。
provide(STUDIO_PROPS_PANEL_CTX, {
  multiCount, selectedClipId, selectedClip, selectedExisting, selectedIsImage, selectedTrackKind,
  selVideoClip, selEffects, selHasCrop, selIsFullCanvasClip, selSubIsFree, selSubStyle,
  selTrackSiblingCount, selSpeedRate, selOpacity, selRotate, selShape, selBorder, selBox, selBoxLabel,
  selCanRestoreAspect, canVisualFx, canvasFit, canvasPoster, activeCanvasKind, activeCanvasRes, project,
  batchAudioCount, batchAllHaveEffect, batchToggleEffect, removeSelEffect, removeSelected, rippleDeleteSelected,
  cropMode, toggleCropMode, resetSelCrop, resetSubTransform, restoreSelAspect,
  applyLookToAllTrackClips, applySubStyleAll, setSubStyle, applyAllNote,
  applyText, applyStart, applyInPoint, applyDuration, subtitleTextEl,
  ASPECT_PRESETS, genAspectSel, genAspectW, genAspectH, pickGenAspect,
  pickSpeed, SPEED_PRESETS, liveRotate, liveOpacityPct, applyRotate, applyOpacityPct, applyBoxPct,
  pickShape, pickBorder, CANVAS_KINDS, CANVAS_RES, pickCanvasKind, pickCanvasRes, pickCanvasFit,
  applyAspectToSelBox, visualFxTitle,
  opBusy, opStage, autocutErr, autocutNote, autocutResults, doAutocut,
  ttsBusy, ttsNote, generateSubtitleForClip, clipSubBusy, clipSubNote,
  i2vBusy, i2vNote, imageToVideoSelected, illustrateBusy, illustrateNote, illustrateSelected, voiceoverSelected,
  coverBusy, coverDl, coverNote, makeSmartCover,
  posterBusy, posterDlUrl, posterNote, posterPrompt, posterReady, makeSmartPoster, removeSmartPoster,
});

// T53：工程面板/智能剪辑抽屉已拆出（StudioOpenPanel/StudioAicutDrawer）——状态机留这里，模板经 inject 取用（绑定名零改动）。
provide(STUDIO_OPEN_PANEL_CTX, { openPanelShown, openLoading, openErr, projectsList, projectId, pendingDeleteId, openProject, confirmDeleteProject });
provide(STUDIO_AICUT_DRAWER_CTX, {
  aiCutBusy, aiCutStage, aiCutErr, aiCutReview, aiCutPreflight,
  aiCutEmptyLead, aiCutMarkNote, aiCutSrcLabel,
  applyAiCut, cancelAiCut, cancelAiCutPreflight, discardAiCut, confirmAiCut, doAiSmartCut,
  aiAutoBusy, aiAutoNote, aiAutoStage,
  caps, capsErr, capsLoading, capDialogue, capsSecondaryOff, loadCaps,
  doOneclick, oneBusy, oneNote, oneReport, oneStage, oneRestoring, oneTracker, exporting, opBusy,
});

// T53：快捷处理/素材字幕两抽屉已拆出（StudioOpsDrawer/StudioMaterialsDrawer）——状态机留这里，模板经 inject 取用（绑定名零改动）。
provide(STUDIO_OPS_DRAWER_CTX, {
  activeTool, SPEED_PRESETS, opBusy, opErr, opResults, opStage,
  canGif, canVisualFx, canSoundFx, canTimeFx, canBoomerangFx, canDetachAudio, autoDeblack, beautifyNote,
  selVideoClip, selSpeedRate, selHasEffect, hasOutEffect,
  toggleSelEffect, toggleOutEffect, toggleDeblack, toggleBeautifySmart, detachSelectedAudio,
  doTranscode, doGif, doCompress, doStoryboard, doCoverFrame, pickSpeed,
  beautifyTitle, boomerangFxTitle, detachAudioTitle, soundFxTitle, visualFxTitle,
});
provide(STUDIO_MATERIALS_DRAWER_CTX, {
  activeTool, materials, selectedMaterialId, materialFileInput, materialNote,
  autosubNote, autosubTranscript, batchSubText, batchSubNote,
  ttsBatchBusy, ttsBatchProgress, ttsBusy, ttsNote,
  noAudioHintTail, showNoAudioWarning,
  thumbUndrawable, markThumbUndrawable, materialDeletable, materialRes,
  pickMaterialFile, selectMaterial, addTextAtPlayhead, addAllSubtitles, onMaterialDragEnd,
  onMaterialDragStart, onMaterialFilePicked, openMaterialMenu,
  appendMaterialToTimeline, appendMaterialAsOverlay, doAutoSubtitle, voiceoverAllCues,
  opBusy, opErr, opStage,
});

// T53：时间线/双右键菜单已拆出（StudioTimeline/StudioClipMenus）——状态机留这里，模板经 inject 取用（绑定名零改动）。
provide(STUDIO_TIMELINE_CTX, {
  project, playhead, pxPerSec, snapEnabled, contentWidthPx, ruler, marquee,
  dragMaterialId, dragOverTrackId, dragToNewTrack, noVideoOnTimeline,
  canUndo, canRedo, canSplit, canDelete, scrollEl, seTracksEl,
  px, isSelected, clipMaterialKind, beginDrag, editClip, openClipMenu,
  onTracksPointerDown, seekFromEvent, onTimelineWheel, onTrackDragOver, onTrackDrop, onOverlayLaneDrop,
  undo, redo, splitAtPlayhead, removeSelected, rippleDeleteSelected, zoomIn, zoomOut, zoomFit,
});
provide(STUDIO_CLIP_MENUS_CTX, {
  clipMenu, materialMenu, clipMenuIsText, clipMenuIsImage, clipMenuMuted, clipMenuCanSplit, canDetachAudio,
  clipMenuAct, closeClipMenu, closeMaterialMenu, deleteMaterialFromMenu, downloadMaterialFromMenu, detachAudioTitle,
  ttsBusy, i2vBusy, illustrateBusy, opBusy,
});

// T53：预览区已拆出 StudioPreview.vue——播放引擎留这里，模板经 inject 取用（绑定名零改动）。
provide(STUDIO_PREVIEW_CTX, {
  project, playhead, playing, previewMuted, previewRate, loopPlay, isFullscreen,
  activeVideoIdx, activeSrcUrl, activeHasAudio, cropMode, selectedClipId,
  canvasFit, canvasPoster, sourceMissing, verticalOn, showBlurBg,
  previewBeautify, previewBoomerang, previewContentTransform, previewFadeOpacity, previewFreezeHold, previewProgress,
  timelineTotal, activeOverlays, activeAudios, activeSubCues, activeBaseHandle, activeClipMuted,
  baseImageFrame, cropOverlay, stageStyle, previewVideoStyle, STANDBY_HIDE,
  previewSectionEl, stageEl, previewEl, previewBgEl, cropAreaEl,
  registerAudioEl, registerOverlayEl, syncPreviewMedia,
  togglePlay, toggleMute, toggleFullscreen, toggleVertical, mirrorPreviewBg, cycleRate, seekTo, applySeek,
  onTimeUpdate, onPreviewPause, onPreviewEnded, onPreviewMediaError, onPreviewMeta,
  beginBoxDrag, beginCropDrag, beginSubDrag,
});
</script>

<style scoped>
.studio-editor {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  flex-direction: column;
  background: var(--page-bg);
  color: var(--fg);
  font-size: 13px;
}

/* 顶部工具栏：关闭在最左，工程和导出在右 */
.se-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 52px;
  padding: 0 14px;
  background: var(--rail-bg);
  border-bottom: 1px solid var(--line-soft);
  flex: 0 0 auto;
}
/* Mac 窗口的三个圆按钮在左上角，让出位置，别压住关闭按钮。 */
:root[data-shell='mac']:not([data-fullscreen]) .se-toolbar { padding-left: var(--traffic); }
/* 外层不占格子，关闭按钮才能排到最左，读屏和 Tab 顺序仍在最后。 */
.se-top-right { display: contents; }
.se-brand { display: flex; align-items: center; gap: 6px; margin-left: 4px; font-size: 15px; font-weight: 600; }
.se-logo { font-size: 16px; }
.se-title { color: var(--fg); }
/* 中段弹性占位，把工程名、保存、导出推到最右。 */
.se-tools-spacer { flex: 1 1 auto; }
.se-export {
  min-height: 32px; padding: 4px 18px; border: none; border-radius: var(--button-radius);
  background: var(--primary-fill); color: #fff; font-size: 13px; font-weight: 600; cursor: pointer;
}
.se-export:not(:disabled):hover { background: var(--primary-hover); }
.se-export:disabled { cursor: not-allowed; opacity: .6; }
.se-export.busy:disabled { cursor: progress; }
.se-close {
  order: -1; flex: none; display: inline-grid; place-items: center; width: 30px; height: 30px; padding: 0;
  border: none; border-radius: 50%; background: var(--chip-bg); color: var(--fg-dim); font-size: 14px; cursor: pointer;
}
.se-close :deep(svg) { width: 14px; height: 14px; }
.se-close:hover { background: var(--chip-hover); color: var(--fg); }

/* 工程名、保存、打开和保存状态 */
.se-proj { display: flex; align-items: center; gap: 6px; }
.se-proj-name {
  width: 150px; height: 32px; padding: 4px 10px; border: 1px solid var(--glass-border); border-radius: var(--control-radius);
  background: var(--input-bg); color: var(--fg); font-size: 13px; outline: none;
}
.se-proj-name:focus { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.se-proj-btn {
  min-height: 32px; padding: 4px 13px; border: none; border-radius: var(--button-radius);
  background: var(--chip-bg); color: var(--fg); font-size: 13px; font-weight: 500; white-space: nowrap; cursor: pointer;
}
.se-proj-btn:hover:not(:disabled) { background: var(--chip-hover); }
.se-proj-btn:disabled { cursor: progress; opacity: .6; }
.se-proj-btn.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.se-proj-btn.on:hover:not(:disabled) { color: var(--fg); } /* 蓝字压在悬停的灰底上不够清楚 */
/* 保存状态只是说明。不给底色，免得和旁边的按钮混在一起。 */
.se-save-chip { order: -1; margin-right: 4px; font-size: 12px; white-space: nowrap; color: var(--fg-dim); }
.se-save-chip.ok { color: var(--ok); }
.se-save-chip.busy { color: var(--warn); }
.se-save-chip.err { color: var(--danger); }

/* 保存出错提示条，只在出错或本机文件不能存工程时出现 */
.se-save-bar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 10px;
  padding: 9px 14px; color: var(--fg); border-bottom: 1px solid var(--line-soft);
  background: color-mix(in srgb, var(--danger) 9%, var(--page-bg));
}
.se-save-badge { color: var(--danger); font-weight: 600; white-space: nowrap; }

/* 关闭前的确认条，条身样式在 CloseGuardBar 里 */
.se-closeask { margin: 8px 14px; }
.se-closeask-tip { font-size: 13px; color: var(--fg-dim); }

/* 导出进度和结果条 */
.se-export-bar {
  flex: 0 0 auto; display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
  padding: 9px 14px; color: var(--fg); background: var(--tile-bg); border-bottom: 1px solid var(--line-soft);
}
.se-export-bar.ok { background: color-mix(in srgb, var(--ok) 8%, var(--page-bg)); }
.se-export-bar.err { background: color-mix(in srgb, var(--danger) 9%, var(--page-bg)); }
.se-export-badge { color: var(--ok); font-weight: 600; }
.se-export-badge.is-err { color: var(--danger); }
.se-export-size { color: var(--fg-dim); font-variant-numeric: tabular-nums; }
/* 说明文字占满中段，下载按钮贴右，右缘与顶栏「导出」对齐（用户 2026-07-18）。 */
.se-export-dl {
  flex: 0 0 auto; display: inline-flex; align-items: center; min-height: 32px; padding: 4px 16px;
  border-radius: var(--button-radius); background: color-mix(in srgb, var(--primary-fill) 14%, var(--page-bg));
  color: var(--action-ink); font-weight: 600; text-decoration: none;
}
.se-export-dl:hover { background: color-mix(in srgb, var(--primary-fill) 20%, var(--page-bg)); color: var(--fg); }
.se-export-note { color: var(--fg-dim); line-height: 1.55; flex: 1; min-width: 0; }

/* 中部四栏：图标栏、左侧工作区、预览、属性面板 */
.se-body { flex: 1 1 auto; display: flex; min-height: 0; }

.se-rail {
  flex: 0 0 68px; width: 68px; background: var(--rail-bg); border-right: 1px solid var(--line-soft);
  display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: 8px 5px; overflow-y: auto;
}
.se-rail-btn {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  background: transparent; border: none; color: var(--fg-dim); cursor: pointer;
  padding: 8px 1px; border-radius: var(--control-radius); transition: background .15s, color .15s;
}
.se-rail-btn:hover { background: var(--chip-bg); color: var(--fg); }
.se-rail-btn.on { background: var(--nav-active); color: var(--action-ink); }
.se-rail-ico { font-size: 18px; }
/* 类目名最长 6 个字，窄栏放不下就均分成两行。 */
.se-rail-label { font-size: 12px; line-height: 1.2; text-align: center; text-wrap: balance; }
.se-rail-btn.on .se-rail-label { font-weight: 500; }

.se-left {
  width: 240px; flex: 0 0 240px; background: var(--page-bg); border-right: 1px solid var(--line-soft);
  display: flex; flex-direction: column; min-height: 0;
}
/* 智能剪辑和快捷处理的内容比素材、字幕多，左侧工作区加宽。 */
.se-left.is-drawer { width: 328px; flex-basis: 328px; }

.se-panes { display: none; }
@media(max-width: 1080px) {
  .se-panes {
    display: flex; flex: none; gap: 2px; margin: 7px 12px; padding: 2px;
    border-radius: 10px; background: var(--chip-bg);
  }
  .se-panes button {
    flex: 1; color: var(--fg); border: none; background: transparent; font-size: 14px;
    border-radius: 8px; min-height: 32px; cursor: pointer;
  }
  .se-panes button[aria-pressed="true"] { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
  .se-body { border-top: 1px solid var(--line-soft); }
  .studio-editor:not([data-pane="工具"]) :is(.se-left,.se-rail),
  .studio-editor:not([data-pane="预览"]) :deep(.se-preview),
  .studio-editor:not([data-pane="属性"]) :deep(.se-props) { display: none; }
  .se-left, .se-left.is-drawer, .se-body :deep(.se-props) { flex: 1; min-width: 0; width: auto; border: none; }
  .se-body { min-height: 228px; }
  .studio-editor { overflow-y: auto; overscroll-behavior: contain; }
}
@media (hover: none) {
  .se-close { width: 40px; height: 40px; }
  .se-proj-name { height: 40px; font-size: 16px; }
  .se-proj-btn, .se-export, .se-export-dl, .se-panes button { min-height: 40px; }
}
@media(max-width: 740px) {
  .se-toolbar { display: grid; height: auto; padding: 6px 10px; grid-template-columns: auto minmax(0,1fr) repeat(4, auto); gap: 6px; }
  .se-brand, .se-tools-spacer { display: none; }
  .se-proj { display: contents; }
  .se-proj-name { min-width: 0; width: 100%; height: 40px; font-size: 16px; }
  .se-proj-btn { min-height: 40px; padding-inline: 10px; }
  .se-export { width: 100%; min-height: 40px; padding-inline: 12px; font-size: 14px; }
  .se-close { width: 40px; height: 40px; }
  .se-panes button { min-height: 40px; }
  .se-rail-btn { min-height: 52px; flex-shrink: 0; }
  .se-body { min-height: 260px; }
}
@media(max-width: 519px) {
  .se-toolbar { grid-template-columns: 40px minmax(0,1fr) auto auto; }
  .se-close { grid-area: 1 / 1; }
  .se-proj-name { grid-area: 1 / 2 / auto / 4; }
  .se-export { grid-area: 1 / 4; }
  .se-save-chip { grid-area: 2 / 1 / auto / 3; justify-self: start; white-space: normal; overflow-wrap: anywhere; }
  .se-proj-btn { grid-area: 2 / 4; }
  .se-proj-btn:first-of-type { grid-area: 2 / 3; }
}
@media(max-height: 480px) {
  /* 横屏先放下预览和播放控制，时间线随编辑器整体滚动。 */
  .studio-editor { overflow-y: auto; }
  .se-body { min-height: clamp(212px, 100dvh - 96px, 320px); }
}
</style>
