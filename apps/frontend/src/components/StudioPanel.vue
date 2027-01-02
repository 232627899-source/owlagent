<script setup lang="ts">
import { ui } from '../i18n/ui';
import { createStudioTracker } from '../utils/studioTracker';
import StudioJobProgress from './studio/StudioJobProgress.vue';
import { captureProblem } from '../utils/deviceAccess';
import { clientOs, macWindow } from '../utils/platform';
import { tellShell } from '../utils/macShell';
import { ref, shallowRef, computed, watch, onBeforeUnmount, onMounted } from 'vue';
import { formatBeijingMDMin as fmtSavedAt } from '../utils/datetime';
import {
  studioSubtitleFromAudio,
  studioBurnSubtitles,
  studioStartTextVideoJob, UnconfirmedStudioJob,
  studioGetJob,
  studioCancelJob,
  studioListJobs,
  studioSaveRecording,
  studioDeleteRecording,
  studioListRecordings,
  fileToBase64,
  type StudioAspect,
  type StudioSubtitleResult,
  type StudioBurnResult,
  type StudioJob,
  type StudioRecording,
} from '../api/studio';
import { resetTimer, startSpan, pauseSpan, elapsedMs, type RecTimerState } from '../utils/rectimer';
import { parseRecPrefs, serializeRecPrefs, REC_PREFS_KEY } from '../utils/recprefs';
import { recTabTitle } from '../utils/rectitle';
import { recFaviconHref } from '../utils/recfavicon';
import { recSurfaceLabel } from '../utils/recsurface';
import { classifyAudioMiss, type AudioMissReason } from '../utils/recaudio';
import { countdownState } from '../utils/countdown';
import { recVideoBitsPerSecond, REC_AUDIO_BITS_PER_SECOND, screenCaptureIdeal, cameraCaptureConstraints } from '../utils/recbitrate';
import { planRecording } from '../utils/recplan';
import { studioRecordingActive } from '../utils/recsession';
import { acquireUnloadGuard, releaseUnloadGuard } from '../utils/unloadGuard';
import {
  beginRecoverySession,
  appendRecoveryChunk,
  loadRecoverySession,
  clearRecoverySessions,
  describeRecoverable,
  type LoadedRecovery,
} from '../utils/recrecovery';
import StudioEditor from './StudioEditor.vue';
import LineIcon from './studio/LineIcon.vue';

import { fmtBytes as fmtBytes } from '../utils/formbits';
import { copyText } from '../utils/clipboard';
import { ICONS } from '../utils/icons';
/**
 * 录屏创作（OwlAgent Studio·C1–C8 的 AI 编排层 · 权限 studio）。
 *
 * 范围（用户 2026-07-14 明令）：录屏采集、自动剪辑等全部在 OwlAgent 系统里做，不外包给任何客户端。
 *   屏幕录制走浏览器原生 getDisplayMedia + MediaRecorder（本面板第一页签，一键录屏→预览→下载）；
 *   录音转字幕走当前生效的大模型；封面/海报已收进剪辑器（智能封面在剪辑器里按字幕+知识库/记忆出图·用户 2026-07-20）。一键成片与图文成片已交付（后台任务化·真机验收通过）。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

type Tab = 'record' | 'subtitle' | 'textvideo';
const tab = ref<Tab>('record');

const busy = ref(false);
const error = ref('');

/** 封面 / 海报共用比例。 */
const aspect = ref<StudioAspect>('16:9');

// —— 图文成片（4.2 + 4.3 后台化）：贴文章/讲稿 → 后台逐镜配图+配音 → 出片（发起即回 id·关页/刷新不丢、回来接着看）——
const tvTitle = ref('');
const tvText = ref('');
const tvNote = ref('');
const tvSending = ref(false);
let tvClosed = false;
const tvTracker = createStudioTracker({
  kind: 'text-video', list: studioListJobs, read: studioGetJob, cancel: studioCancelJob,
  onLost(message) { error.value = message; tvNote.value = ''; },
  onUpdate(job) {
    if (job.status === 'running') return;
    if (job.status === 'cancelled') {
      tvNote.value = ui('任务已停止。');
    } else if (job.status === 'done' && job.url) {
      const parts = Array.isArray(job.report) ? job.report : [];
      const fails = parts.filter((x) => x?.ok === false).length;
      tvNote.value = fails ? ui('视频已生成，{0} 项配图或配音未完成，请预览核对。', [fails])
        : ui('视频已生成，可预览或下载。');
    } else {
      tvNote.value = '';
      error.value = job.error || ui('图文成片失败，请重新发起');
    }
  },
});
const { job: tvJob, restoring: tvRestoring, restoreError: tvRestoreError } = tvTracker;
const tvCanGen = computed(() => !!tvText.value.trim() && !tvSending.value && !tvRestoring.value && !tvRestoreError.value && tvJob.value?.status !== 'running');

function startTvPoll(job: StudioJob) {
  if (!tvClosed) tvTracker.watch(job);
}

async function genTextVideo() {
  if (!tvCanGen.value) return;
  tvSending.value = true;
  error.value = '';
  tvNote.value = '';
  try {
    const job = await studioStartTextVideoJob(tvText.value.trim(), {
      title: tvTitle.value.trim() || undefined,
      canvas: aspect.value === '9:16' ? { width: 720, height: 1280, fit: 'contain' } : { width: 1280, height: 720, fit: 'contain' },
    });
    startTvPoll(job);
  } catch (e) {
    if (e instanceof UnconfirmedStudioJob) await tvTracker.restore(e.requestId);
    else if (!tvClosed) error.value = (e as Error).message || ui('图文成片发起失败，请稍后重试');
  } finally {
    tvSending.value = false;
  }
}

onMounted(() => { void tvTracker.restore(); });
onBeforeUnmount(() => { tvClosed = true; tvTracker.dispose(); });

// —— 字幕（录音→整段文字）——
const audioFile = ref<File | null>(null);
const audioName = ref('');
const subtitle = ref<StudioSubtitleResult | null>(null);

// —— 屏幕录制（一键录屏 → 预览 → 下载 → 自动剪辑）——
//   全部在浏览器里用原生 getDisplayMedia + MediaRecorder 完成，不依赖任何外部客户端。
const recSupported =
  typeof navigator !== 'undefined' &&
  !!navigator.mediaDevices &&
  typeof navigator.mediaDevices.getDisplayMedia === 'function';
// 记住上次的录制选项（麦克风/摄像头/倒数）：反复录教程的人不必每次重勾（「能推断别手填」）。首次＝出厂默认。
const recPrefs = parseRecPrefs(typeof localStorage !== 'undefined' ? localStorage.getItem(REC_PREFS_KEY) : null);
const recMic = ref(recPrefs.mic); // 是否同时录入麦克风（讲解配音）
const recCam = ref(recPrefs.cam); // 是否同时录制摄像头（录成**独立的第二条视频轨**·进剪辑器即右上角画中画小窗·可拖动改位/缩放·非烧死在画面里）
const recording = ref(false);
const captureRequest = shallowRef<AbortController | null>(null);
const recPaused = ref(false); // 录制中是否处于暂停（真调 MediaRecorder.pause()，暂停期间不收帧、计时也冻结）
const recElapsedMs = ref(0);
const recLiveMB = ref(0); // 录制中已录大小（MB）——边录边把每块字节累加，长录也心里有数
let recLiveBytes = 0; // 已录原始字节累加值（ondataavailable 每块累加，驱动 recLiveMB）
const recBlob = ref<Blob | null>(null);
const recUrl = ref('');
const recMime = ref('');
const recHadAudio = ref(false); // 本次录制流里到底有没有音频轨（麦克风或共享音频）——没有就录完提醒「这段是哑的」
const recSurfaceRaw = ref(''); // 本次共享面的原值（monitor/window/browser）——判「没录到声音」的原因用（共享单窗口抓不到声）；人话标签另存 recSurface
const recAudioMiss = ref<AudioMissReason>(''); // 没录到声音的原因分档（空＝真录到了）——据它给对症提示，绝不一律冤枉「你没开系统声音」
const recW = ref(0); // 产出视频真实宽（像素）——录制开始时从屏幕轨真实设置读取，进剪辑器时按它建画布/建轨（绝不靠估）
const recH = ref(0); // 产出视频真实高（像素）
const editorOpen = ref(false); // 是否已进入「专业时间线剪辑器」全屏覆盖层（替掉旧竖排一键按钮列表的新版编辑页）
// 喂进剪辑器的视频源与它的口径——录制结果 or 打开的本机文件，二选一，经这一组解耦入口进剪辑器，互不污染：
const editorUrl = ref('');      // 剪辑器要编辑的视频 URL（录制走 recUrl；打开文件走对象 URL）
const editorDurSec = ref(0);    // 剪辑器时长（秒）：录制走 recElapsedMs；打开文件传 0→让剪辑器读元数据自探
const editorW = ref(0);         // 剪辑器画布宽（录制走 recW；打开文件传 0→剪辑器读真实像素）
const editorH = ref(0);         // 剪辑器画布高（同上）
const editorHadAudio = ref<boolean | undefined>(undefined); // 这段有没有录到声音：录制走 recHadAudio（真按流里有没有音频轨）；打开的本机文件没探过音轨→undefined（未知·剪辑器绝不瞎报无声）
const editorAudioMiss = ref<AudioMissReason>(''); // 没录到声音的原因（录制走 recAudioMiss；打开文件/存档→''，剪辑器据此走中性说法）——传给剪辑器给对症提示
// —— 源的可持久同源地址接力（修「刚录完误报本机文件·未保存」）——
//   刚录完先进剪辑器的是一次性 blob:，但这段正后台自动存进「我的录像」；存好拿到同源地址填进 editorPersistUrl 传给剪辑器，它据此解除「未保存」拦截。
const editorPersistUrl = ref('');   // 当前剪辑源存进「我的录像」后的同源地址（空＝还没拿到/打开的本机文件本就存不回）
const editorPersisting = ref(false); // 当前剪辑源是不是「刚录完、正在后台存进我的录像」（true＝剪辑器显示「正在存」而非误报「请先手动存」）
let editorSourceToken = 0;           // 剪辑源换一段就自增：后台存盘回来时比对它，防上一段的存盘地址串进下一段（换源竞态守卫）
// —— 双轨录制（REQ 4f）：同时录了摄像头时，摄像头这段作为**独立第二轨**一并喂进剪辑器（进去即右上角画中画小窗·可拖动/缩放·导出合成画中画）——
//   摄像头与桌面同起同停，时长复用 editorDurSec，不另设。没走双轨时 editorCamUrl 恒为空＝剪辑器只有桌面单轨（零回归）。
const editorCamUrl = ref('');      // 摄像头这段的视频 URL（双轨录制才有值；空＝没有摄像头轨）
const editorCamW = ref(0);         // 摄像头真实宽（像素·从摄像头轨设置回读；读不到 0→剪辑器自探）
const editorCamH = ref(0);         // 摄像头真实高（像素）
const editorCamHadAudio = ref<boolean | undefined>(undefined); // 摄像头这路有没有录到麦克风声音（同 hadAudio 口径）
const videoFileInput = ref<HTMLInputElement | null>(null); // 隐藏的文件选择框（点「打开视频文件」时程序触发）
let openedFileUrl = ''; // 「打开的本机文件」对象 URL：换一份/卸载时撤销，防泄漏
const recSurface = ref(''); // 录制来源人话（整个屏幕/某个窗口/某个标签页），从屏幕轨 displaySurface 读；读不到就空着不显示
// —— 我的录像库（OwlAgent 托管·每人独立目录）：录完自动存盘，这里回看/进剪辑器/下载/删除，并告诉用户录像存在磁盘哪儿 ——
const myRecordings = ref<StudioRecording[]>([]);
const recFolder = ref('');       // 录像在本机磁盘的真实目录（让用户知道「所有录制都存到哪」）
const recLibBusy = ref(false);   // 正在拉取/删除录像列表
const recLibErr = ref('');       // 录像库自己的错误（与录制主流程 error 分开，互不打断）
const recSaving = ref(false);    // 正在后台把刚录这段存进录像库
let mediaRec: MediaRecorder | null = null;
let recChunks: BlobPart[] = [];
let recStream: MediaStream | null = null; // 屏幕采集流
let micStream: MediaStream | null = null; // 仅麦克风（无摄像头时）
let camStream: MediaStream | null = null; // 摄像头（可含麦克风）
let audioCtx: AudioContext | null = null;
// —— 双轨录制（REQ 4f）：摄像头作独立第二台录制器，与桌面这台并行录、各自成片 ——
let camRec: MediaRecorder | null = null;  // 摄像头这台 MediaRecorder（单轨时恒 null）
let camChunks: BlobPart[] = [];           // 摄像头这段边录边攒的字节块
let camRecMime = '';                      // 摄像头这段的实际封装格式
let camHadAudio = false;                  // 摄像头这段有没有录到声音（麦克风）
const camRecBlob = ref<Blob | null>(null);// 摄像头这段收尾合成的 Blob
const camRecUrl = ref('');                // 摄像头这段的对象 URL（进剪辑器用·清理时撤销防泄漏）
const camRecW = ref(0);                   // 摄像头真实宽（像素·从轨设置回读）
const camRecH = ref(0);                   // 摄像头真实高（像素）
let recDual = false;                      // 本次是否双轨录制（收尾时决定要不要把摄像头也带进剪辑器）
let recPending = 0;                       // 还没收尾的录制器数（双轨=2·单轨=1·归零才进剪辑器，防少一台就把另一台的轨给停了）
let recTimer: ReturnType<typeof setInterval> | null = null;
// —— 刷新 / 崩溃后「捞回已录部分」（用户 2026-07-16）：录制中每块片段边录边落进浏览器本地库（recrecovery），
//   整页刷新 / 崩溃 / 意外关标签后回到录屏页面即可把刷新前已录的那段拼回来进剪辑器。诚实边界＝只能捞回刷新前已写入的部分，
//   刷新那一刻之后没采集到、变不出来（纯浏览器录屏无法穿越整页刷新继续采集）。这层是尽力而为的安全网，绝不因它失败而影响录制。
let recRecoveryId: string | null = null;                 // 本场录制在本地捞回库里的会话 id（空＝这层安全网没起，录制照常）
const recoverable = ref<LoadedRecovery | null>(null);    // 上次异常中断遗留、可捞回的底稿（有值就在录制页顶部显「恢复上次录到一半的录像」条）
const recoverHint = computed(() =>
  recoverable.value ? describeRecoverable(recoverable.value.bytes, recoverable.value.meta.startedAt) : '',
);
let recTimerState: RecTimerState = resetTimer(); // 按「真正在录」累加，暂停的空档不计入（显示时长＝成片时长）
const recSysAudio = ref(recPrefs.sysAudio); // 是否录制电脑屏幕的声音（系统音频）——默认开；关掉则连浏览器选择器里那个「共享系统声音」勾选一起去掉
const countdownN = ref(0); // 当前倒数数字（满屏大数字 3→2→1）；0＝没在倒数
let countdownTimer: ReturnType<typeof setInterval> | null = null;
let countdownDeadlineTimer: ReturnType<typeof setTimeout> | null = null; // 到点必结算的独立单发兜底（防后台把可视 interval 节流/合并卡住）
let countdownVisHandler: (() => void) | null = null; // 切回前台立刻结算的兜底（防后台把定时器整个冻住）
let countdownResolve: ((ok: boolean) => void) | null = null;
// 三项录制选项一有变化就记下来（lazy watch·不在挂载时空写）；存不了也不影响录制
watch([recMic, recCam, recSysAudio], ([mic, cam, sysAudio]) => {
  try { localStorage.setItem(REC_PREFS_KEY, serializeRecPrefs({ mic, cam, sysAudio })); } catch { /* 存不了就算了 */ }
});
// 录制状态实时写进浏览器标签标题（录屏时本标签沉在后台，标签栏/任务栏也能看到「在录/已暂停 + 已录多久」）；
// 进面板记下原标题，未在录/停止/卸载都还原成它，不留残迹。lazy watch·不在挂载时空写。
const originalTitle = typeof document !== 'undefined' ? document.title : '';
watch([recording, recPaused, recElapsedMs], ([rec, paused, ms]) => {
  if (typeof document !== 'undefined') document.title = recTabTitle(rec, paused, fmtDuration(ms), originalTitle);
});
// 录制期间拦一道浏览器级关闭/刷新：录像还边录边攒在内存 recChunks 里，没「停止」就误触 Ctrl+W / F5 会整段丢失。
// 守卫本体收在 utils/unloadGuard 这一处登记（T172）：剪辑器脏态也要拦一道，两家再各自赋 window.onbeforeunload
//   就会互相顶掉、一摘就永久摘没；改走按 key 登记/注销的唯一登记处，谁都摘不掉别人那只。
// 标签图标：录制中换红点（标签一多标题被挤没，只剩 16px 图标也能认出正在录的那个），停止/离开还原原图标。
const faviconEl = typeof document !== 'undefined' ? document.querySelector('link[rel~="icon"]') : null;
const originalFavicon = faviconEl ? faviconEl.getAttribute('href') || '' : '';
// 只随「在录/未录」翻转（不随时钟每帧跑），一并挂/摘关闭守卫、切/还原图标、同步全局录制信号。
watch(recording, (rec) => {
  if (rec) acquireUnloadGuard('studio-recording');
  else releaseUnloadGuard('studio-recording');
  if (faviconEl) faviconEl.setAttribute('href', recFaviconHref(rec, originalFavicon));
  // 把「是否在录（含已暂停）」镜射进全局单例信号：首页据它「录着就把面板保活着别卸载」、显不显返回浮标——
  //   关掉/离开录屏页面也不会拆掉面板、录制不中断（用户 2026-07-16）。这是记录状态的唯一翻转点，放这最稳。
  studioRecordingActive.value = rec;
});


function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
function recExt(): string {
  return recMime.value.includes('mp4') ? 'mp4' : 'webm';
}
/** 选一个当前浏览器真支持的录制格式。
 *  首选 VP8+Opus 装标准 WebM——两条硬理由：
 *   ① 预览有声：VP8/Opus-in-WebM 是浏览器原生标准组合，剪辑器里的 <video> 能直接解码出声音；
 *   ② 录制不卡：VP8 是软件实时编码专用的轻量编码器（WebRTC 同款），录高分屏 @30 也跟得上、绝不边录边丢帧。
 *  绝不优先 VP9——VP9 软件实时编码极吃 CPU，录高分屏时编码器跟不上目标帧率就**边录边丢帧**，源一卡预览/导出跟着都卡
 *   （用户真机「录制出来的视频很卡」的病根）。
 *  绝不优先 H.264——浏览器 MediaRecorder 的 H.264 会落到 **H.264-in-WebM / Opus-in-MP4** 这类**非标准封装**：
 *   ffmpeg（导出）宽容能解，但浏览器 <video>（预览）解不出其音轨→**预览没声音、导出却有声音**
 *   （用户真机「预览听不到声音、导出有声音」的病根）。故 H.264/MP4 只作最末路兜底（Safari 等只吃 MP4 时→标准 h264/aac，可播）。 */
function pickRecMime(): string {
  const cands = [
    'video/webm;codecs=vp8,opus',   // 首选：标准 WebM·预览能解出声·VP8 实时编码轻不掉帧
    'video/webm;codecs=vp8',        // 没系统声/麦时（纯画面）：仍走标准 VP8
    'video/webm',                   // 兜底：现代 Chrome 默认即 VP8·仍是可播标准封装
    'video/mp4',                    // 末路兜底：Safari 等只支持 MP4→标准 h264/aac，浏览器可播
  ];
  const MR = window.MediaRecorder;
  if (MR && typeof MR.isTypeSupported === 'function') {
    for (const m of cands) if (MR.isTypeSupported(m)) return m;
  }
  return '';
}
function releaseStream(stream: MediaStream | null) {
  for (const track of stream?.getTracks() ?? []) {
    track.onended = null;
    try { track.stop(); } catch { /* 一条轨道失败也要继续释放其余设备 */ }
  }
}
function stopTracks() {
  releaseStream(recStream);
  releaseStream(micStream);
  releaseStream(camStream);
  try { void audioCtx?.close(); } catch { /* ignore */ }
  recStream = null;
  micStream = null;
  camStream = null;
  audioCtx = null;
}
function clearRecording() {
  if (recUrl.value) URL.revokeObjectURL(recUrl.value);
  recUrl.value = '';
  recBlob.value = null;
  recElapsedMs.value = 0;
  recHadAudio.value = false;
  recSurface.value = '';
  recSurfaceRaw.value = '';
  recAudioMiss.value = '';
  recLiveBytes = 0;
  recLiveMB.value = 0;
  recTimerState = resetTimer();
  recPaused.value = false;
  // 双轨录制的摄像头这段一并清（撤销对象 URL 防泄漏、复位标记，防上一次录制的残留串进这一次）
  if (camRecUrl.value) URL.revokeObjectURL(camRecUrl.value);
  camRecUrl.value = '';
  camRecBlob.value = null;
  camRecW.value = 0;
  camRecH.value = 0;
  camHadAudio = false;
  recDual = false;
  recPending = 0;
}
/** 把若干路带声音的流（系统声 / 麦克风）用 AudioContext 混成一路音频轨；都没声音则返回 null。 */
function buildMixedAudioTrack(sources: (MediaStream | null)[]): MediaStreamTrack | null {
  const withAudio = sources.filter((s): s is MediaStream => !!s && s.getAudioTracks().length > 0);
  if (!withAudio.length) return null;
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new Ctx();
    const dest = audioCtx.createMediaStreamDestination();
    for (const s of withAudio) audioCtx.createMediaStreamSource(new MediaStream(s.getAudioTracks())).connect(dest);
    return dest.stream.getAudioTracks()[0] || null;
  } catch {
    return withAudio[0].getAudioTracks()[0] || null;
  }
}
/** 收口本轮倒数：清掉可视 interval + 到点兜底 setTimeout + 切前台兜底监听，清屏，把 await 的 Promise 结算（走完 true / 被取消 false）。 */
function finishCountdown(ok: boolean) {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  if (countdownDeadlineTimer) { clearTimeout(countdownDeadlineTimer); countdownDeadlineTimer = null; }
  if (countdownVisHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', countdownVisHandler);
  }
  countdownVisHandler = null;
  countdownN.value = 0;
  const r = countdownResolve;
  countdownResolve = null;
  r?.(ok);
}
/** 取消倒数（点「取消」/ 倒数期间用户停了共享 / 组件卸载）：不开录、干净退出。 */
function cancelCountdown() {
  finishCountdown(false);
}
/** 开录前满屏 3-2-1 倒数：到点 resolve(true) 才真开录；期间被取消则 resolve(false)。
 * 真机血泪：倒数的全部意义就是留几秒让用户切到「要录的窗口」，可这一切走本标签就沉入后台——
 * 浏览器会把定时器节流/合并甚至整个冻住，旧写法「每 tick 减一」就会卡在半路（真机卡死在「1」永不开录）。
 * 改成①按截止时间戳每次现算剩余秒（漏跳几拍也不影响，到点必结算）②独立单发 setTimeout 到点兜底结算
 * ③切回前台立刻现算结算——三保险叠加，后台节流/合并/冻结都绝不会永久卡死。 */
function runCountdown(sec: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    countdownResolve = resolve;
    const deadline = Date.now() + sec * 1000;
    countdownN.value = sec;
    const tick = () => {
      const st = countdownState(deadline, Date.now()); // 纯核现算：过点即 done（哪怕这一拍被后台冻结延迟到很晚，触发即收尾开录）
      if (st.done) { finishCountdown(true); return; }
      countdownN.value = st.n;
    };
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(tick, 200); // 细粒度只为数字顺滑；结算靠 deadline，不靠 tick 次数
    if (countdownDeadlineTimer) clearTimeout(countdownDeadlineTimer);
    countdownDeadlineTimer = setTimeout(() => finishCountdown(true), sec * 1000 + 80); // 到点兜底：可视 interval 被节流也照样开录
    countdownVisHandler = () => { if (typeof document !== 'undefined' && !document.hidden) tick(); };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', countdownVisHandler);
  });
}
/** 录制器已 start 后统一开走时钟/状态——单轨、双轨共用这一处（同一逻辑只留一处）。 */
function beginRecordingClock() {
  recording.value = true;
  recPaused.value = false;
  recTimerState = startSpan(resetTimer(), Date.now());
  recElapsedMs.value = 0;
  // 走表：暂停时 spanStart=0，elapsedMs 自动冻结在已录时长，无需在此判分支
  recTimer = setInterval(() => {
    recElapsedMs.value = elapsedMs(recTimerState, Date.now());
    if (recElapsedMs.value > 2 * 60 * 60 * 1000) { error.value = ui('录制已超过 2 小时，为防浏览器内存溢出已自动停止。'); stopRecord(); }
  }, 200);
}
// 用户可能已离开面板，浏览器的授权弹窗却还在等。每次准备录制只接收本次的授权结果。
function cancelCaptureRequest() {
  if (!captureRequest.value) return;
  captureRequest.value.abort();
  captureRequest.value = null;
  cancelCountdown();
  // 双轨启动时第二台也可能失败。已经启动的第一台不能在后台继续录制或提交半份录像。
  for (const recorder of [mediaRec, camRec]) {
    if (!recorder) continue;
    recorder.ondataavailable = recorder.onstop = null;
    try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* 继续释放采集轨道 */ }
  }
  mediaRec = camRec = null;
  recPending = 0;
  recRecoveryId = null;
  stopTracks();
}

async function startRecord() {
  if (captureRequest.value || recording.value || countdownN.value > 0 || recPending > 0 || !recSupported) return;
  const request = new AbortController();
  captureRequest.value = request;
  try {
    await prepareRecording(request.signal);
  } catch (e) {
    if (!request.signal.aborted) error.value = captureProblem(e, clientOs);
  } finally {
    if (captureRequest.value === request) {
      if (recording.value) captureRequest.value = null;
      else cancelCaptureRequest();
    }
  }
}

async function prepareRecording(signal: AbortSignal) {
  error.value = '';
  clearRecording();
  // 给浏览器原生共享选择器一组「约束提示」（能提示的都提示，剩下的都是浏览器自绘、网页管不了，如实说明在下方说明段）：
  //   displaySurface:'monitor' → 默认选中「整个屏幕」；selfBrowserSurface:'exclude' → 别把 OwlAgent 自己这个标签页列进可选；
  //   audio + systemAudio → 只有勾了「启用系统音频」才请求系统声音，没勾就连选择器里那个「共享系统声音」勾选一并去掉。
  //   这几个字段较新，TS 自带的 DOM 类型未必收全，故整体经 unknown 转型传入（都是 W3C 标准字段·值都合法）。
  // 清晰度（用户 2026-07-17）：显式按屏幕物理原生分辨率请求（ideal），避免高分屏被默认压成偏低分辨率发糊；帧率 30 够用。
  const capWH = screenCaptureIdeal(window.screen?.width || 0, window.screen?.height || 0, window.devicePixelRatio || 1);
  const gdmOpts = {
    video: { frameRate: 30, displaySurface: 'monitor', ...capWH },
    audio: recSysAudio.value,
    systemAudio: recSysAudio.value ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
  };
  const screenStream = await navigator.mediaDevices.getDisplayMedia(gdmOpts as unknown as DisplayMediaStreamOptions);
  if (signal.aborted) { releaseStream(screenStream); return; }
  recStream = screenStream;
  const onVidEnded = () => {
    if (signal.aborted || recStream !== screenStream) return;
    if (captureRequest.value) cancelCaptureRequest();
    else stopRecord();
  };
  // 等待摄像头或麦克风授权时也必须响应浏览器的“停止共享”。
  const displayTracks = screenStream.getVideoTracks();
  if (!displayTracks.length || displayTracks.some(t => t.readyState === 'ended')) return;
  displayTracks.forEach(t => { t.onended = onVidEnded; });
  // 回显用户在共享弹窗里到底选了哪块（整个屏幕/窗口/标签页）——选错当场发现，别录满十分钟才知道抓错了。
  // 浏览器不给 displaySurface（部分环境不支持）就留空、不显示，绝不瞎标一个错的来源。
  try {
    const st = recStream.getVideoTracks()[0]?.getSettings() as { displaySurface?: string } | undefined;
    recSurfaceRaw.value = st?.displaySurface || '';
    recSurface.value = recSurfaceLabel(recSurfaceRaw.value);
  } catch { recSurface.value = ''; recSurfaceRaw.value = ''; }
  // 摄像头 / 麦克风：与屏幕流**并行**取（减少串行 await 偏移·用户 2026-07-23）
  const camPromise = recCam.value
    ? navigator.mediaDevices.getUserMedia({ video: cameraCaptureConstraints(), audio: recMic.value }).catch(() => null)
    : Promise.resolve(null);
  const micPromise = (!recCam.value && recMic.value)
    ? navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null)
    : Promise.resolve(null);
  const [camera, mic] = await Promise.all([camPromise, micPromise]);
  if (signal.aborted) { releaseStream(camera); releaseStream(mic); return; }
  camStream = camera;
  micStream = mic;
  if (displayTracks.some(t => t.readyState === 'ended') || camera?.getVideoTracks().some(t => t.readyState === 'ended')) return;
  // 决策本次编排：勾了摄像头且摄像头视频真拿到 → 双轨（桌面一台、摄像头一台各自成片）；否则单轨录屏（原路径·零回归）。
  const hasCamVideo = !!camStream && camStream.getVideoTracks().length > 0;
  const plan = planRecording({ cam: recCam.value, mic: recMic.value, sysAudio: recSysAudio.value, hasCamVideo });
  const mime = pickRecMime();
  recChunks = [];
  camChunks = [];
  recLiveBytes = 0;
  recLiveMB.value = 0;
  recDual = plan.dual;

  if (plan.dual) {
    // —— 双轨录制（REQ 4f）：桌面、摄像头各开一台 MediaRecorder，各自成片、各带原声，进剪辑器成「底轨（桌面铺满）+ 画中画叠加轨（摄像头小窗）」——
    //   不再把摄像头烧进画面的圆形小窗（那是不可逆的），而是两条真正独立的轨：进剪辑器后可拖动改位/拖四角缩放、导出时各带原声合成画中画。
    const cam = camStream as MediaStream;
    // 桌面这台：屏幕视频 +（勾了系统声才有）系统声
    const dStream = new MediaStream();
    const dVid = recStream.getVideoTracks()[0];
    if (dVid) dStream.addTrack(dVid);
    const dAud = plan.desktopAudio === 'system' ? recStream.getAudioTracks()[0] : undefined;
    if (dAud) dStream.addTrack(dAud);
    // 摄像头这台：摄像头视频 +（勾了麦克风才有）麦克风声（麦克风本就是随摄像头一次授权拿在 camStream 里）
    const cStream = new MediaStream();
    const cVid = cam.getVideoTracks()[0];
    if (cVid) cStream.addTrack(cVid);
    const cAud = plan.cameraAudio === 'mic' ? cam.getAudioTracks()[0] : undefined;
    if (cAud) cStream.addTrack(cAud);
    recHadAudio.value = !!dAud; // 桌面这段有没有声（导出底轨原声）
    camHadAudio = !!cAud;       // 摄像头这段有没有声（导出叠加轨原声）
    // 整段有没有缺声 + 缺声原因：双轨里讲解常在摄像头轨，只要任一路有声就不算缺声（绝不因底轨没系统声就误报「没录到声音」）。
    recAudioMiss.value = classifyAudioMiss({ hasAudioTrack: !!dAud || !!cAud, wantedSystemAudio: recSysAudio.value, wantedMic: recMic.value, surface: recSurfaceRaw.value });
    // 摄像头真实分辨率（进剪辑器作素材宽高·读不到留 0 让剪辑器自探）
    const cset = (cVid?.getSettings?.() || {}) as MediaTrackSettings;
    camRecW.value = cset.width || 0;
    camRecH.value = cset.height || 0;
    // 两台各按自己那路轨的分辨率×帧率估码率（桌面按屏幕、摄像头按摄像头，各清各的·别互相拖累）
    const dset = (dVid?.getSettings?.() || {}) as MediaTrackSettings;
    recW.value = dset.width || 0; recH.value = dset.height || 0; // 桌面这段真实分辨率（进剪辑器作画布宽高·和上面码率同取屏幕轨真设置·读不到留 0 让剪辑器自探）
    const dOpts: MediaRecorderOptions = {
      videoBitsPerSecond: recVideoBitsPerSecond(dset.width || 0, dset.height || 0, dset.frameRate || 30),
      audioBitsPerSecond: REC_AUDIO_BITS_PER_SECOND,
    };
    const cOpts: MediaRecorderOptions = {
      videoBitsPerSecond: recVideoBitsPerSecond(cset.width || 0, cset.height || 0, cset.frameRate || 30),
      audioBitsPerSecond: REC_AUDIO_BITS_PER_SECOND,
    };
    if (mime) { dOpts.mimeType = mime; cOpts.mimeType = mime; }
    try {
      mediaRec = new MediaRecorder(dStream, dOpts);
      camRec = new MediaRecorder(cStream, cOpts);
    } catch {
      error.value = ui('当前浏览器不支持录制视频');
      stopTracks();
      mediaRec = null; camRec = null;
      return;
    }
    recMime.value = mediaRec.mimeType || mime || 'video/webm';
    camRecMime = camRec.mimeType || mime || 'video/webm';
    mediaRec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size) {
        recChunks.push(ev.data);
        recLiveBytes += ev.data.size; // 两台的字节都累进同一个「已录 MB」，长录也心里有数
        recLiveMB.value = Math.round((recLiveBytes / 1048576) * 10) / 10;
        if (recRecoveryId) void appendRecoveryChunk(recRecoveryId, 'desktop', ev.data); // 边录边落本地·刷新/崩溃可捞回
      }
    };
    camRec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size) {
        camChunks.push(ev.data);
        recLiveBytes += ev.data.size;
        recLiveMB.value = Math.round((recLiveBytes / 1048576) * 10) / 10;
        if (recRecoveryId) void appendRecoveryChunk(recRecoveryId, 'camera', ev.data); // 摄像头这段也落本地（捞回时作画中画叠加轨）
      }
    };
    mediaRec.onstop = onRecStop;
    camRec.onstop = onCamRecStop;
    // 停共享 / 拔摄像头 → 任一路视频轨 ended：倒数中取消、已开录就收尾（收尾会把两台一起停）
    cam.getVideoTracks().forEach((t) => { t.onended = onVidEnded; });
    {
      const ok = await runCountdown(3);
      if (!ok || signal.aborted) return;
    }
    recPending = 2; // 两台都收尾（归零）才进剪辑器，防少停一台就把另一台还在录的轨给停了
    await beginRecovery(); // 开一场本地捞回会话（元信息＋后续每秒片段）：刷新/崩溃后能把已录部分拼回来
    if (signal.aborted) return;
    mediaRec.start(1000);
    camRec.start(1000);
    beginRecordingClock();
    return;
  }

  // —— 单轨录屏（没开摄像头 / 摄像头没拿到）：屏幕视频轨 + 混音轨（系统声 + 麦克风）——
  const stream = new MediaStream();
  const videoTrack = recStream.getVideoTracks()[0];
  if (videoTrack) stream.addTrack(videoTrack);
  const audioTrack = buildMixedAudioTrack([recStream, recCam.value ? camStream : micStream]);
  if (audioTrack) stream.addTrack(audioTrack);
  recHadAudio.value = !!audioTrack; // 真按流里有没有音频轨来判（麦克风失败/共享没带音频→这段就是哑的）
  // 缺声原因：共享单窗口抓不到声 / 开了声却没抓到（多半弹窗里那个独立「分享音频」勾没勾）/ 压根没开——据它给对症提示，绝不一律冤枉「你没开系统声音」。
  recAudioMiss.value = classifyAudioMiss({ hasAudioTrack: !!audioTrack, wantedSystemAudio: recSysAudio.value, wantedMic: recMic.value, surface: recSurfaceRaw.value });
  // 显式码率：按录制分辨率×帧率估一个够清晰的目标码率喂进 MediaRecorder，别吃浏览器 ~2.5Mbps 的默认低码率
  //   （满屏 30fps 一有动作就被硬压成一团、码控扛不住高速画面还丢帧发卡——用户真机「很卡」的病根）。
  //   分辨率取屏幕轨真实设置，取不到由纯核兜底 1080p30。
  const ss = (videoTrack?.getSettings?.() || {}) as MediaTrackSettings;
  recW.value = ss.width || 0; recH.value = ss.height || 0; // 屏幕轨真实分辨率（进剪辑器作画布宽高·和上面码率同取屏幕轨真设置·读不到留 0 让剪辑器自探）
  const recOpts: MediaRecorderOptions = {
    videoBitsPerSecond: recVideoBitsPerSecond(ss.width || 0, ss.height || 0, ss.frameRate || 30),
    audioBitsPerSecond: REC_AUDIO_BITS_PER_SECOND,
  };
  if (mime) recOpts.mimeType = mime;
  try {
    mediaRec = new MediaRecorder(stream, recOpts);
  } catch {
    error.value = ui('当前浏览器不支持录制视频');
    stopTracks();
    return;
  }
  recMime.value = mediaRec.mimeType || mime || 'video/webm';
  mediaRec.ondataavailable = (ev) => {
    if (ev.data && ev.data.size) {
      recChunks.push(ev.data);
      recLiveBytes += ev.data.size; // 边录边累加，实时上屏已录 MB（不是等停止才算一次）
      recLiveMB.value = Math.round((recLiveBytes / 1048576) * 10) / 10;
      if (recRecoveryId) void appendRecoveryChunk(recRecoveryId, 'desktop', ev.data); // 边录边落本地·刷新/崩溃可捞回
    }
  };
  mediaRec.onstop = onRecStop;
  // 开录前 3-2-1 倒数（现为恒定行为·永远倒数）：倒数走完才真 start，给用户切到要录的画面，别把「切窗口」录进片头；
  // 期间取消 / 停共享则干净退出、绝不开录。
  {
    const ok = await runCountdown(3);
    if (!ok || signal.aborted) return;
  }
  recPending = 1;
  await beginRecovery(); // 开一场本地捞回会话：刷新/崩溃后能把已录部分拼回来（详见 recrecovery）
  if (signal.aborted) return;
  mediaRec.start(1000); // 每秒切一块，边录边攒
  beginRecordingClock();
}
/** 暂停录制：真调原生 MediaRecorder.pause()（停止收帧），并把计时结算冻结——暂停的空档绝不计入成片、也绝不虚涨显示时长。 */
function pauseRecord() {
  if (!mediaRec || mediaRec.state !== 'recording') return;
  try { mediaRec.pause(); } catch { return; } // 万一不支持：不动录制状态，静默放弃暂停
  if (camRec && camRec.state === 'recording') { try { camRec.pause(); } catch { /* ignore */ } } // 双轨：摄像头这台一起暂停，两段保持同步
  recTimerState = pauseSpan(recTimerState, Date.now());
  recElapsedMs.value = elapsedMs(recTimerState, Date.now());
  recPaused.value = true;
}
/** 继续录制：真调原生 MediaRecorder.resume()，重新起一段在录段接着累加。 */
function resumeRecord() {
  if (!mediaRec || mediaRec.state !== 'paused') return;
  try { mediaRec.resume(); } catch { return; }
  if (camRec && camRec.state === 'paused') { try { camRec.resume(); } catch { /* ignore */ } } // 双轨：摄像头这台一起继续
  recTimerState = startSpan(recTimerState, Date.now());
  recPaused.value = false;
}
function onRecStop() {
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  recTimerState = pauseSpan(recTimerState, Date.now()); // 结算收尾段，定格到真正录到的时长（与成片一致）
  recElapsedMs.value = elapsedMs(recTimerState, Date.now());
  const type = recMime.value.split(';')[0] || 'video/webm';
  const blob = new Blob(recChunks, { type });
  recChunks = [];
  recBlob.value = blob;
  if (recUrl.value) URL.revokeObjectURL(recUrl.value);
  recUrl.value = URL.createObjectURL(blob);
  recPending = Math.max(0, recPending - 1); // 这台收尾了，等另一台（双轨）也收尾才真正进剪辑器
  maybeFinalizeRecording();
}
/** 双轨录制里摄像头这台的收尾：只把摄像头这段合成成 Blob/对象 URL，然后同样等两台都收尾才进剪辑器。 */
function onCamRecStop() {
  const type = camRecMime.split(';')[0] || 'video/webm';
  const blob = new Blob(camChunks, { type });
  camChunks = [];
  camRecBlob.value = blob;
  if (camRecUrl.value) URL.revokeObjectURL(camRecUrl.value);
  camRecUrl.value = blob.size > 0 ? URL.createObjectURL(blob) : '';
  recPending = Math.max(0, recPending - 1);
  maybeFinalizeRecording();
}
/**
 * 两台录制器都收尾（recPending 归零）才真正收官：这时才停底层媒体轨（早停会把还在录的另一台的轨给掐了）、
 * 进剪辑器、后台存库。单轨时 recPending 从 1 到 0 一步到位，行为与旧版一致。
 */
function maybeFinalizeRecording() {
  if (recPending > 0) return; // 双轨还有一台没收尾，先等它
  recording.value = false;
  recPaused.value = false;
  void clearRecoverySessions(); // 这场已正常收尾（下面进剪辑器 + 存库），本地捞回底稿可以清了——只留「异常没走到这里」的那种给下次捞回
  recRecoveryId = null;
  stopTracks();
  const dBlob = recBlob.value;
  if (dBlob && dBlob.size > 0) {
    enterEditor();                                       // 录完自动进剪辑器编辑刚录这段（空录像＝退化情形，留在结果页别塞空片进剪辑器）
    autoSaveRecording(dBlob, recDual ? camRecBlob.value : null); // 后台把这段（双轨再连摄像头那段）存进「我的录像」库
  }
}
/**
 * 录完后台自动把录像存进「我的录像」库：存成功才刷新列表；失败只记在库自己的提示里，绝不打断本地预览/下载/剪辑，也绝不谎报已存。
 * 双轨录制时再把摄像头那段也存一份（命名「摄像头录制」）——两段都是真录到的东西，都留底，别丢。
 */
async function autoSaveRecording(blob: Blob, camBlob?: Blob | null) {
  const token = editorSourceToken; // 记下这一刻是哪段在剪辑器里：存盘回来时比对，若已换到别的源就不回填（防串源）
  recSaving.value = true;
  recLibErr.value = '';
  try {
    const saved = await studioSaveRecording(blob, '屏幕录制', recExt());
    // 存好拿到同源地址：仍是这段在编辑就回填给剪辑器（据此把「本机文件·未保存」的拦截解除、可正常保存工程）。
    if (token === editorSourceToken) { editorPersistUrl.value = saved.url; editorPersisting.value = false; }
    if (camBlob && camBlob.size > 0) await studioSaveRecording(camBlob, '摄像头录制', recExt());
    await refreshRecordings();
  } catch (e) {
    if (token === editorSourceToken) editorPersisting.value = false; // 自动存失败：不再显示「正在存」，回落诚实的「未保存·请先手动存进我的录像」
    recLibErr.value = ui('这段没能自动存进录像库：') + ((e as Error).message || ui('保存失败')) + ui('（本地预览与下载不受影响，可稍后重录或手动下载留存）');
  } finally {
    recSaving.value = false;
  }
}
/** 进入剪辑器（编辑刚录的这段）：把录像源/真实尺寸/时长灌进剪辑器再开。 */
function enterEditor() {
  editorUrl.value = recUrl.value;
  editorW.value = recW.value;
  editorH.value = recH.value;
  editorDurSec.value = recElapsedMs.value / 1000;
  editorHadAudio.value = recHadAudio.value; // 录制路径：如实把「这段有没有录到声音」带进剪辑器
  editorAudioMiss.value = recAudioMiss.value; // 缺声原因随之带进（剪辑器据它给对症提示）
  // 这段刚录完先走 blob: 临时地址，但正后台自动存进「我的录像」：先标「正在存」、清空持久地址、换新会话令牌（防上一段的存盘地址串进来），存好由 autoSaveRecording 回填。
  editorSourceToken += 1;
  editorPersistUrl.value = '';
  editorPersisting.value = true;
  // 双轨录制（REQ 4f）：把摄像头这段作为独立第二轨一并带进剪辑器（进去即右上角画中画小窗·可拖动/缩放·导出合成）；
  //   没走双轨时全部置空＝剪辑器只有桌面单轨（零回归）。摄像头与桌面同时长，时长复用 editorDurSec。
  editorCamUrl.value = recDual ? camRecUrl.value : '';
  editorCamW.value = recDual ? camRecW.value : 0;
  editorCamH.value = recDual ? camRecH.value : 0;
  editorCamHadAudio.value = recDual ? camHadAudio : undefined;
  editorOpen.value = true;
}
/** 开一场本地捞回会话：把本次录制的元信息落库，拿到会话 id（后续每秒片段据它续写）。拿不到库→id 空，录制照常。 */
async function beginRecovery() {
  const signal = captureRequest.value?.signal;
  const id = await beginRecoverySession({
    mime: recMime.value,
    w: recW.value,
    h: recH.value,
    hadAudio: recHadAudio.value,
    dual: recDual,
    camMime: recDual ? camRecMime : undefined,
    camW: recDual ? camRecW.value : undefined,
    camH: recDual ? camRecH.value : undefined,
    camHadAudio: recDual ? camHadAudio : undefined,
    startedAt: Date.now(),
  }, signal);
  if (!signal?.aborted) recRecoveryId = id;
}
/**
 * 用户点「恢复进剪辑器」：拿捞回的底稿把录制状态复水，再走与「正常录完」完全相同的进剪辑器 + 存库路径（DRY·不另起一套）。
 * 崩溃时未定格真实时长→时长交给剪辑器读元数据自探（同「打开本机视频」那条·剪辑器已能对无时长头的录像催出真实时长）。
 */
async function acceptRecovery() {
  const r = recoverable.value;
  if (!r) return;
  recoverable.value = null;
  recMime.value = r.meta.mime || 'video/webm';
  recW.value = r.meta.w || 0;
  recH.value = r.meta.h || 0;
  recHadAudio.value = !!r.meta.hadAudio;
  recElapsedMs.value = 0; // 未定格真实时长→进剪辑器时传 0，让它读元数据自探（Loop 9 催时长已保证进来就能播）
  recDual = !!r.meta.dual && !!r.camera && r.camera.size > 0; // 声明了双轨但摄像头这段没捞到内容→退化成单轨，绝不塞空轨
  if (recUrl.value) URL.revokeObjectURL(recUrl.value);
  recBlob.value = r.desktop;
  recUrl.value = URL.createObjectURL(r.desktop);
  if (recDual && r.camera) {
    camRecMime = r.meta.camMime || r.meta.mime || 'video/webm';
    camRecW.value = r.meta.camW || 0;
    camRecH.value = r.meta.camH || 0;
    camHadAudio = !!r.meta.camHadAudio;
    if (camRecUrl.value) URL.revokeObjectURL(camRecUrl.value);
    camRecBlob.value = r.camera;
    camRecUrl.value = URL.createObjectURL(r.camera);
  }
  recAudioMiss.value = ''; // 捞回的是异常中断底稿：当时共享面/缺声原因都无从得知→原因置空，剪辑器据此走中性口径、绝不瞎判「你没开系统音频」
  enterEditor(); // 复用正常录完那条：把复水好的录像源/尺寸/双轨灌进剪辑器
  autoSaveRecording(r.desktop, recDual ? r.camera : null); // 也照常存进「我的录像」库，捞回的这段一样留底
  await clearRecoverySessions(); // 捞回已接手，底稿清掉，别下次又弹
}
/** 用户点「丢弃」：抹掉本地底稿、收起恢复条（明确表示这段不要了）。 */
async function discardRecovery() {
  recoverable.value = null;
  await clearRecoverySessions();
}
/** 进面板时探一下有没有「上次异常中断遗留、可捞回」的底稿；有就把恢复条亮出来（正在录 / 已在剪辑器时不打扰）。 */
async function checkRecoverable() {
  if (recording.value || editorOpen.value) return;
  try {
    recoverable.value = await loadRecoverySession();
  } catch {
    recoverable.value = null;
  }
}
/** 点「打开视频文件」：程序触发隐藏的文件选择框，让用户挑本机视频。 */
function pickVideoFile() {
  videoFileInput.value?.click();
}
/**
 * 选中本机视频文件后直接进剪辑器编辑：文件没有「录制器时长口径」→时长/尺寸都传 0，
 * 让剪辑器 onPreviewMeta 读元数据自探真实时长/像素（Loop 9 的催时长修复保证进来就能播）。
 */
function onPickVideoFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files && input.files[0];
  input.value = ''; // 复位：同一个文件再选一次也能触发 change
  if (!file) return;
  if (openedFileUrl) URL.revokeObjectURL(openedFileUrl); // 换一份先撤上一份，防泄漏
  openedFileUrl = URL.createObjectURL(file);
  editorUrl.value = openedFileUrl;
  editorW.value = 0;
  editorH.value = 0;
  editorDurSec.value = 0;
  editorHadAudio.value = undefined; // 打开的本机文件没探过音轨→未知；剪辑器据此绝不瞎报「没录到声音」
  editorAudioMiss.value = '';
  editorSourceToken += 1; // 换到「打开的本机文件」这一段：新会话令牌 + 清持久地址；本机文件不会自动存进「我的录像」，故 persisting=false（如实「未保存」）
  editorPersistUrl.value = '';
  editorPersisting.value = false;
  editorOpen.value = true;
}
/** 拉取「我的录像」列表 + 录像目录（失败只记在库自己的错误里，绝不打断录制/剪辑主流程）。 */
async function refreshRecordings() {
  recLibBusy.value = true;
  recLibErr.value = '';
  try {
    const r = await studioListRecordings();
    myRecordings.value = r.recordings;
    recFolder.value = r.folder;
  } catch (e) {
    recLibErr.value = (e as Error).message || ui('读取录像库失败');
  } finally {
    recLibBusy.value = false;
  }
}
/** 进剪辑器编辑「我的录像」里某一段：走同源 URL，尺寸/时长传 0 让剪辑器读元数据自探（同「打开本机文件」）。 */
function editRecording(rec: StudioRecording) {
  if (openedFileUrl) { URL.revokeObjectURL(openedFileUrl); openedFileUrl = ''; }
  editorUrl.value = rec.url;
  editorW.value = 0;
  editorH.value = 0;
  editorDurSec.value = 0;
  editorHadAudio.value = undefined; // 存盘录像没带音轨口径→未知；剪辑器据此绝不瞎报「没录到声音」
  editorAudioMiss.value = '';
  // 「我的录像」里的这段本就是同源可持久地址（rec.url），剪辑器的 persistableSourceUrl 会直接认它、能正常保存工程；故 persistUrl 传空即可、persisting=false。
  editorSourceToken += 1;
  editorPersistUrl.value = '';
  editorPersisting.value = false;
  editorOpen.value = true;
}
/** 删除「我的录像」里某一段（删磁盘文件 + 刷新列表）。删失败如实提示，绝不假装删掉。 */
async function removeRecording(rec: StudioRecording) {
  recLibBusy.value = true;
  recLibErr.value = '';
  try {
    await studioDeleteRecording(rec.url);
    await refreshRecordings();
  } catch (e) {
    recLibErr.value = (e as Error).message || ui('删除录像失败');
    recLibBusy.value = false;
  }
}
/** 录像大小人话（B/KB/MB/GB）。 */
// fmtBytes 已收口至 utils/formbits.ts（2026-08-28 体检·六份分叉统一）
function stopRecord() {
  if (camRec && camRec.state !== 'inactive') { try { camRec.stop(); } catch { /* ignore */ } } // 双轨：摄像头这台也停（触发 onCamRecStop 收尾）
  if (mediaRec && mediaRec.state !== 'inactive') {
    try { mediaRec.stop(); } catch { /* ignore */ } // 从「录制中」或「已暂停」停都会触发 onstop 收尾
  } else {
    recording.value = false;
    recPaused.value = false;
    stopTracks();
  }
}

onBeforeUnmount(() => {
  cancelCaptureRequest();
  cancelCountdown();
  studioRecordingActive.value = false; // 组件真被拆掉（如退出登录整页卸载）时清掉全局信号，绝不留一枚「录制中」的僵尸浮标；正常关面板时录制已停、这里本就为假
  if (camRec && camRec.state !== 'inactive') { try { camRec.stop(); } catch { /* ignore */ } } // 双轨：摄像头这台也停
  if (mediaRec && mediaRec.state !== 'inactive') { try { mediaRec.stop(); } catch { /* ignore */ } }
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  stopTracks();
  if (recUrl.value) URL.revokeObjectURL(recUrl.value);
  if (camRecUrl.value) URL.revokeObjectURL(camRecUrl.value); // 摄像头那段对象 URL 一并撤销，防泄漏
  if (openedFileUrl) URL.revokeObjectURL(openedFileUrl); // 打开的本机文件对象 URL 一并撤销，防泄漏
  if (typeof document !== 'undefined') document.title = originalTitle; // 离开面板还原标签标题
  releaseUnloadGuard('studio-recording'); // 注销自己那条理由（别人还登记着就不摘·登记处保证）
  if (faviconEl) faviconEl.setAttribute('href', originalFavicon); // 还原原标签图标
});

function switchTab(t: Tab) {
  if (tab.value === t) return;
  cancelCaptureRequest();
  tab.value = t;
  error.value = '';
  if (t === 'record') refreshRecordings(); // 回录制页刷新「我的录像」
}

onMounted(() => {
  refreshRecordings(); // 录制是默认页，进面板就把「我的录像」列出来
  void checkRecoverable(); // 探一下有没有上次刷新/崩溃遗留、可捞回的录像底稿，有就亮出恢复条
});

/** 下载文件名（含中文标题，去掉可能的非法字符）。 */
function safeName(base: string, ext: string): string {
  const clean = (base || '未命名').replace(/[\\/:*?"<>|]/g, '').slice(0, 40) || '未命名';
  return `${clean}.${ext}`;
}

function onPickAudio(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0] || null;
  audioFile.value = f;
  audioName.value = f?.name || '';
  subtitle.value = null;
  error.value = '';
}

async function genSubtitle() {
  if (!audioFile.value || busy.value) return;
  busy.value = true;
  error.value = '';
  subtitle.value = null;
  try {
    const b64 = await fileToBase64(audioFile.value);
    const ext = (audioFile.value.name.toLowerCase().split('.').pop() || 'wav').trim() || 'wav';
    subtitle.value = await studioSubtitleFromAudio(b64, ext);
  } catch (e) {
    error.value = (e as Error).message || ui('识别失败');
  }
  busy.value = false;
}

/** 把识别出的整段文字复制到剪贴板。 */
const copied = ref(false);
async function copyTranscript() {
  const t = subtitle.value?.transcript || '';
  if (!await copyText(t)) return; // 没复制成时按钮不变，用户仍可手动选择文本
  copied.value = true;
  setTimeout(() => (copied.value = false), 1600);
}

/** 毫秒 → mm:ss（逐句字幕预览的时间戳，够看即可，SRT/VTT 里带毫秒的完整时间码由引擎生成）。 */
function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
/** SRT / VTT 下载：把引擎产出的字幕文本包成 data URL（纯前端，不落盘）。 */
const srtHref = computed(() =>
  subtitle.value?.srt ? 'data:text/plain;charset=utf-8,' + encodeURIComponent(subtitle.value.srt) : '');
const vttHref = computed(() =>
  subtitle.value?.vtt ? 'data:text/vtt;charset=utf-8,' + encodeURIComponent(subtitle.value.vtt) : '');
const subDlBase = computed(() => (audioName.value || '字幕').replace(/\.[^.]+$/, '').trim() || '字幕');

// —— 把字幕烧进视频：拿这份逐句 SRT + 用户选的视频，出一份永久带硬字幕的成片 ——
const burnVideoFile = ref<File | null>(null);
const burnVideoName = ref('');
const burnBusy = ref(false);
const burnStatus = ref('');
const burnError = ref('');
const burnResult = ref<StudioBurnResult | null>(null);

function onPickBurnVideo(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0] || null;
  burnVideoFile.value = f;
  burnVideoName.value = f?.name || '';
  burnResult.value = null;
  burnError.value = '';
}

async function runBurnSubtitles() {
  const srt = subtitle.value?.srt || '';
  if (!srt.trim()) {
    burnError.value = ui('还没有可烧录的字幕（请先识别出带时间轴的字幕）');
    return;
  }
  if (!burnVideoFile.value || burnBusy.value) return;
  burnBusy.value = true;
  burnError.value = '';
  burnResult.value = null;
  burnStatus.value = ui('准备把字幕烧进视频…');
  try {
    const ext = (burnVideoFile.value.name.toLowerCase().split('.').pop() || 'mp4').trim() || 'mp4';
    burnResult.value = await studioBurnSubtitles(burnVideoFile.value, srt, {
      ext,
      onStatus: (t) => (burnStatus.value = t),
    });
    burnStatus.value = '';
  } catch (e) {
    burnError.value = (e as Error).message || ui('把字幕烧进视频失败');
    burnStatus.value = '';
  }
  burnBusy.value = false;
}

const subtitleCanGen = computed(() => !!audioFile.value && !busy.value);
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="studio" role="dialog" aria-modal="true" aria-label="录屏创作" class="panel">
      <header class="ph">
        <strong>录屏创作</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        录制屏幕后可直接剪辑，也可以导入录音或用图文制作视频。
      </div>

      <!-- 能力页签 -->
      <div class="tabs">
        <button class="tab" :class="{ on: tab === 'record' }" @click="switchTab('record')">屏幕录制</button>
        <button class="tab" :class="{ on: tab === 'subtitle' }" @click="switchTab('subtitle')">录音转字幕</button>
        <button class="tab" :class="{ on: tab === 'textvideo' }" @click="switchTab('textvideo')">图文成片</button>
      </div>

      <p v-if="error" class="err">{{ error }}</p>

      <!-- 屏幕录制（一键录屏 → 预览 → 下载） -->
      <section v-if="tab === 'record'" class="body">
        <!-- 录不了屏时只收起录制，打开本机视频和「我的录像」照常用 -->
        <p v-if="!recSupported" class="anote">{{ macWindow
          ? '这个窗口不能录屏，请点「用浏览器打开来录」。'
          : '当前浏览器不支持屏幕录制，请用电脑版的较新 Chrome、Edge 或 Firefox 打开（手机浏览器一般不支持录屏）。' }}</p>
        <!-- 刷新 / 崩溃后可捞回（用户 2026-07-16）：上次录到一半、被整页刷新或意外关闭打断的录像，可把「刷新前已录的那部分」捞回剪辑器。
             诚实：刷新那一刻之后的画面没采集到、无法找回——这是把已录部分救回来，不是让录制穿越刷新继续。 -->
        <div v-if="recoverable && !recording && !editorOpen" class="rec-recover">
          <LineIcon class="rec-recover-ico" name="refresh" />
          <div class="rec-recover-txt">
            <b>上次有一段录到一半的录像</b>
            <small>{{ recoverHint }} · 可能是刷新 / 关闭打断的，可把已录部分捞回剪辑器（刷新之后的画面没采集到、无法找回）</small>
          </div>
          <button class="primary small" @click="acceptRecovery">恢复进剪辑器</button>
          <button class="ghostbtn small" @click="discardRecovery">丢弃</button>
        </div>
        <div v-if="recSupported" class="field">
          <label>录制选项</label>
          <label class="chk">
            <input type="checkbox" v-model="recMic" :disabled="recording || !!captureRequest" />
            <span>同时录入麦克风声音（一边操作一边讲解）</span>
          </label>
          <label class="chk">
            <input type="checkbox" v-model="recCam" :disabled="recording || !!captureRequest" />
            <span>同时录制摄像头（单独成一条画中画小窗轨，进剪辑器可随意挪位置、改大小）</span>
          </label>
          <label class="chk">
            <input type="checkbox" v-model="recSysAudio" :disabled="recording || !!captureRequest" />
            <span>启用系统音频（录制电脑屏幕的声音）</span>
          </label>
        </div>
        <div v-if="!recording" class="recrow">
          <button v-if="recSupported" class="primary" :disabled="!!captureRequest" @click="startRecord">{{ captureRequest ? '正在准备录制…' : '开始录制' }}</button>
          <button v-if="captureRequest" class="ghostbtn" @click="cancelCaptureRequest">取消准备</button>
          <button class="ghostbtn" :disabled="!!captureRequest" @click="pickVideoFile">打开视频文件</button>
          <button v-if="macWindow" class="ghostbtn" @click="tellShell({ type: 'browser', path: '/?open=studio#/' })">用浏览器打开来录</button>
          <input ref="videoFileInput" type="file" accept="video/*" style="display: none" @change="onPickVideoFile" />
        </div>
        <div v-else class="recrow recording" :class="{ paused: recPaused }">
          <span class="recdot"></span>
          <span class="rectime">{{ recPaused ? '已暂停' : '正在录制' }}<span v-if="recSurface" class="recsurface"> · {{ $ui(recSurface) }}</span> {{ fmtDuration(recElapsedMs) }}<span v-if="recLiveMB > 0" class="recsize"> · 已录 {{ recLiveMB }} MB</span></span>
          <button v-if="!recPaused" class="ghostbtn" @click="pauseRecord">暂停</button>
          <button v-else class="ghostbtn" @click="resumeRecord">继续录制</button>
          <button class="stopbtn" @click="stopRecord">停止录制</button>
        </div>
        <!-- 我的录像（OwlAgent 托管·所有录制都自动存这儿，可回看/进剪辑器/下载/删除） -->
        <div class="reclib">
          <div class="reclibhead">
            <span class="reclibtitle">我的录像</span>
            <button class="ghostbtn small" :disabled="recLibBusy" @click="refreshRecordings">{{ recLibBusy ? '刷新中…' : '刷新' }}</button>
          </div>
          <p v-if="recFolder" class="anote dim reclibpath">所有录制都由 OwlAgent 自动保存在：<b>{{ recFolder }}</b>（每人独立目录）。也可直接在下面回看、进剪辑器、下载或删除。</p>
          <p v-if="recSaving" class="anote">正在把刚录这段存进录像库…</p>
          <p v-if="recLibErr" class="rnote warn">{{ recLibErr }}</p>
          <p v-if="!myRecordings.length && !recLibBusy" class="anote dim">还没有已保存的录像——录一段后会自动存到这里。</p>
          <ul v-else class="reclist">
            <li v-for="rec in myRecordings" :key="rec.url" class="recitem">
              <div class="recitemmain">
                <span class="recitemname" :title="rec.name">{{ rec.name }}</span>
                <span class="recitemmeta">{{ fmtBytes(rec.bytes) }}<span v-if="rec.savedAt"> · {{ fmtSavedAt(rec.savedAt) }}</span></span>
              </div>
              <div class="recitemacts">
                <button class="ghostbtn small" @click="editRecording(rec)"><LineIcon name="scissors" /> 进入剪辑器</button>
                <a class="ghostbtn small dllink" :href="rec.url" :download="rec.name">下载</a>
                <button class="ghostbtn small danger" :disabled="recLibBusy" @click="removeRecording(rec)">删除</button>
              </div>
            </li>
          </ul>
        </div>
      </section>

      <!-- 图文成片（4.2）：贴文章/讲稿 → 自动分镜 → 逐镜配图+配音 → 直接出视频 -->
      <section v-else-if="tab === 'textvideo'" class="body">
        <h3 v-if="tvJob?.status === 'running'" class="task-title">{{ tvJob.title || '图文成片' }}</h3>
        <template v-else>
          <div class="field">
            <label>视频标题（可选）</label>
            <input v-model="tvTitle" class="in" placeholder="例如：三分钟看懂我们的产品" maxlength="60" />
          </div>
          <div class="field">
            <label>文章 / 讲稿<span class="req">*</span></label>
            <textarea v-model="tvText" class="ta" rows="8" placeholder="把文章或讲稿贴进来——会按标点自动分成若干镜头，每个镜头自动配图、配音、带字幕，合成一条完整视频" />
          </div>
          <div class="field">
            <label>画面比例</label>
            <div class="seg">
              <button class="segb" :class="{ on: aspect === '16:9' }" @click="aspect = '16:9'">横屏 16:9</button>
              <button class="segb" :class="{ on: aspect === '9:16' }" @click="aspect = '9:16'">竖屏 9:16</button>
            </div>
          </div>
          <button v-if="!tvRestoreError" type="button" class="primary" :disabled="!tvCanGen" @click="genTextVideo">
            {{ tvSending && tvRestoring ? '正在核对任务是否已提交…' : tvRestoring ? '正在读取任务…' : tvSending ? '正在提交…' : '后台生成视频' }}
          </button>
        </template>
        <StudioJobProgress :tracker="tvTracker" />
        <p v-if="tvJob?.status !== 'done'" class="anote">发起后可关闭页面，回来时自动恢复进度。未配置配音时，视频只包含画面和字幕。</p>
        <p v-if="tvNote && tvJob?.status !== 'done'" class="anote" role="status">{{ tvNote }}</p>
        <p v-if="tvJob?.message" class="anote">{{ tvJob.message }}</p>
        <div v-if="tvJob && tvJob.status === 'done' && tvJob.url" class="result">
          <video :src="tvJob.url" preload="metadata" controls class="rimg" style="max-height:320px"></video>
          <p v-if="tvNote" class="rnote">{{ tvNote }}</p>
          <a class="dl" :href="tvJob.url" :download="safeName(tvJob.title || '图文成片', 'mp4')">下载视频</a>
        </div>
      </section>

      <!-- 录音转字幕 -->
      <section v-else class="body">
        <div class="field">
          <label>上传录音</label>
          <label class="filebtn">
            <input type="file" accept="audio/*" class="fileinput" @change="onPickAudio" />
            <span>{{ audioName || '选择录音文件（推荐 WAV / MP3）' }}</span>
          </label>
        </div>
        <button class="primary" :disabled="!subtitleCanGen" @click="genSubtitle">
          {{ busy ? '识别中…' : '识别文字' }}
        </button>
        <p class="anote">
          用你当前配置的语音识别模型（火山方舟豆包）把整段录音转成文字。
          若识别<b>带逐句时间</b>，会自动排成带时间轴的字幕、可下载 <b>SRT / VTT</b>；否则只给整段文字。
        </p>

        <div v-if="subtitle" class="result">
          <template v-if="subtitle.cues && subtitle.cues.length">
            <div class="tsbar">
              <span class="tslabel">逐句字幕（{{ subtitle.cues.length }} 句）</span>
              <span class="dls">
                <a class="mini dl" :href="srtHref" :download="subDlBase + '.srt'">下载 SRT</a>
                <a class="mini dl" :href="vttHref" :download="subDlBase + '.vtt'">下载 VTT</a>
                <button v-if="subtitle.transcript" class="mini" @click="copyTranscript">{{ copied ? '已复制' : '复制文字' }}</button>
              </span>
            </div>
            <ol class="cues selectable">
              <li v-for="(c, i) in subtitle.cues" :key="i">
                <span class="ctime">{{ fmtClock(c.start) }}</span>
                <span class="ctext">{{ c.lines && c.lines.length ? c.lines.join(' ') : c.text }}</span>
              </li>
            </ol>
            <p v-if="subtitle.timing_note" class="rnote">{{ subtitle.timing_note }}</p>

            <!-- 把这份逐句字幕直接烧进视频，出永久带字幕的成片 -->
            <div class="burnbox">
              <div class="burnhd">把字幕烧进视频</div>
              <label class="filebtn burnpick">
                <input type="file" accept="video/*" class="fileinput" @change="onPickBurnVideo" />
                <span>{{ burnVideoName || '选择要烧字幕的视频（多为你刚录的那段）' }}</span>
              </label>
              <button class="primary burnbtn" :disabled="burnBusy || !burnVideoFile" @click="runBurnSubtitles">
                {{ burnBusy ? '烧进中…' : '把字幕烧进视频' }}
              </button>
              <p v-if="burnStatus" class="rnote">{{ burnStatus }}</p>
              <p v-if="burnError" class="rnote err">{{ burnError }}</p>
              <div v-if="burnResult" class="burndone">
                <span class="okmark">✓ 已烧进 {{ burnResult.report?.cues ?? subtitle.cues.length }} 句字幕</span>
                <a class="mini dl" :href="burnResult.url" :download="subDlBase + '·带字幕.mp4'">下载带字幕成片</a>
              </div>
              <p class="anote">字幕会永久烧进画面（转发到没字幕支持的平台、发给别人也一直带字）。建议选你刚录的那段视频，字幕按上面这份逐句时间轴对齐。</p>
            </div>
          </template>
          <template v-else-if="subtitle.transcript">
            <div class="tsbar">
              <span class="tslabel">识别结果</span>
              <button class="mini" @click="copyTranscript">{{ copied ? '已复制' : '复制文字' }}</button>
            </div>
            <div class="transcript selectable">{{ subtitle.transcript }}</div>
            <p v-if="subtitle.note" class="rnote">{{ subtitle.note }}</p>
          </template>
          <p v-else class="rnote">没有识别出文字，请确认录音清晰、格式受支持后重试。</p>
        </div>
      </section>
    </div>
  </div>

  <!-- 开录前满屏 3-2-1 倒数：盖住一切、给用户几秒切到要录的画面；点取消不开录 -->
  <div v-if="countdownN > 0" class="countdown" v-focus-layer role="dialog" aria-modal="true" aria-label="录制倒数">
    <div class="cdnum">{{ countdownN }}</div>
    <div class="cdlabel">马上开始录制…请切到你要录的画面</div>
    <button class="cdcancel" @click="cancelCountdown">取消</button>
  </div>

  <!-- 专业时间线剪辑器（全屏覆盖层）：录制结果或打开的本机文件，经解耦的 editorUrl/尺寸/时长喂进去当首个片段；
       双轨录制（REQ 4f）再把摄像头那段经 camera-* 一并喂进去，进剪辑器即「桌面底轨 + 摄像头画中画叠加轨」 -->
  <StudioEditor
    v-if="editorOpen"
    :video-url="editorUrl"
    :video-width="editorW"
    :video-height="editorH"
    :video-duration="editorDurSec"
    :has-audio="editorHadAudio"
    :camera-url="editorCamUrl"
    :camera-width="editorCamW"
    :camera-height="editorCamH"
    :camera-duration="editorDurSec"
    :camera-has-audio="editorCamHadAudio"
    :persist-url="editorPersistUrl"
    :persisting="editorPersisting"
    :audio-miss-reason="editorAudioMiss"
    @close="editorOpen = false"
  />
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel {
  width: min(734px, 100%);
  display: flex;
  flex-direction: column;
}
@media (max-height: 520px) {
  .hint { display: none; }
  .tabs { margin-bottom: 8px; }
}
.body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.task-title {
  margin: 0;
  font-size: var(--font-body);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.field > label:not(.chk, .filebtn) {
  font-size: var(--font-caption);
  font-weight: 500;
  color: var(--fg);
}
.req {
  color: var(--danger);
  margin-left: 2px;
}
.in,
.ta {
  width: 100%;
}
.ta {
  resize: vertical;
}
.seg {
  align-self: flex-start;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.segb {
  min-height: 30px;
  padding: 4px 16px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: var(--font-caption);
  cursor: pointer;
}
.segb:not(.on):hover {
  background: color-mix(in srgb, var(--fg) 5%, transparent);
}
.segb.on {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.filebtn {
  display: flex;
  align-items: center;
  min-height: 40px;
  padding: 9px 14px;
  border-radius: var(--control-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  overflow-wrap: anywhere;
  cursor: pointer;
}
.filebtn > span {
  min-width: 0;
}
.filebtn:hover {
  background: var(--chip-hover);
}
.fileinput {
  display: none;
}
.primary,
.ghostbtn,
.stopbtn {
  min-height: 36px;
  padding: 7px 18px;
  border: none;
  border-radius: var(--button-radius);
  font: inherit;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.primary {
  align-self: flex-start;
  background: var(--primary-fill);
  color: #fff;
}
.primary:not(:disabled):hover {
  background: var(--primary-hover);
}
/* 同一屏已经有一个蓝底主按钮，这两个用浅蓝底，免得抢主次。 */
.rec-recover .primary,
.burnbtn {
  background: color-mix(in srgb, var(--primary-fill) 14%, var(--dialog-surface));
  color: var(--action-ink);
}
.rec-recover .primary:not(:disabled):hover,
.burnbtn:not(:disabled):hover {
  background: color-mix(in srgb, var(--primary-fill) 20%, var(--dialog-surface));
  color: var(--fg);
}
.ghostbtn {
  background: var(--chip-bg);
  color: var(--fg);
}
.ghostbtn:not(:disabled):hover {
  background: var(--chip-hover);
}
.primary:disabled,
.ghostbtn:disabled {
  opacity: 0.5;
}
.stopbtn {
  background: var(--danger-fill);
  color: #fff;
}
.stopbtn:hover {
  filter: brightness(1.06);
}
.primary.small,
.ghostbtn.small {
  min-height: 30px;
  padding: 4px 13px;
  font-size: var(--font-caption);
}
.ghostbtn.small.danger {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.ghostbtn.small.danger:not(:disabled):hover {
  background: var(--danger-fill);
  color: #fff;
}
.dllink {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}
.anote,
.rnote {
  margin: 0;
  color: var(--fg-dim);
  font-size: var(--font-caption);
  line-height: 1.65;
}
.anote b {
  color: var(--fg);
  font-weight: 500;
}
.result {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 4px;
  padding-top: 18px;
  border-top: 1px solid var(--line-soft);
}
.rimg {
  width: 100%;
  border-radius: var(--ui-radius);
  display: block;
}
.rnote.warn {
  padding: 9px 12px;
  border-radius: var(--control-radius);
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.dl {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  min-height: 36px;
  padding: 7px 18px;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
}
.dl:hover {
  background: var(--chip-hover);
}
.mini.dl {
  align-self: auto;
  min-height: 32px;
  padding: 5px 14px;
  font-size: var(--font-caption);
}
.tsbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tslabel {
  font-size: var(--font-control);
  font-weight: 600;
  color: var(--fg);
}
.transcript,
.cues {
  margin: 0;
  padding: 13px 16px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  color: var(--fg);
  font-size: var(--font-control);
  overflow-y: auto;
}
.transcript {
  max-height: 240px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}
.dls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cues {
  list-style: none;
  max-height: 300px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cues li {
  display: flex;
  gap: 12px;
  align-items: baseline;
  line-height: 1.6;
}
.ctime {
  flex: none;
  min-width: 44px;
  color: var(--fg-dim);
  font-size: var(--font-caption);
  font-variant-numeric: tabular-nums;
}
.ctext {
  min-width: 0;
  word-break: break-word;
}
.burnbox {
  margin-top: 6px;
  padding: 16px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.burnhd {
  font-size: var(--font-control);
  font-weight: 600;
  color: var(--fg);
}
.burnpick {
  width: 100%;
}
.burndone {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.okmark {
  font-size: var(--font-control);
  color: var(--ok);
}
.rnote.err {
  color: var(--danger);
}
/* 三个录制选项连成一张分组卡片，右边是开关。 */
.field:has(> .chk) {
  gap: 0;
}
.field > label:not(.chk):has(+ .chk) {
  margin-bottom: 7px;
}
.chk {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  min-height: 46px;
  padding: 9px 15px;
  background: var(--tile-bg);
  color: var(--fg);
  font-size: var(--font-control);
  line-height: 1.5;
  cursor: pointer;
}
.chk + .chk {
  border-top: 1px solid var(--line-soft);
}
label:not(.chk) + .chk {
  border-radius: var(--ui-radius) var(--ui-radius) 0 0;
}
.chk:last-child {
  border-radius: 0 0 var(--ui-radius) var(--ui-radius);
}
.chk input {
  appearance: none;
  order: 1;
  flex: none;
  width: 40px;
  height: 24px;
  margin: 0;
  padding: 2px;
  border-radius: 999px;
  background: var(--switch-off);
  cursor: inherit;
  transition: background 0.18s;
}
.chk input::before {
  content: '';
  display: block;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px #0000003d;
  transition: transform 0.18s;
}
.chk input:checked {
  background: var(--switch-on);
}
.chk input:checked::before {
  transform: translateX(16px);
}
.chk input:disabled {
  opacity: 0.5;
}
/* Windows 高对比度模式会抹掉底色，换回系统自带的勾选框，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .chk input { appearance: auto; }
  .chk input::before { content: none; }
}
.recrow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.recrow.recording {
  padding: 11px 12px 11px 16px;
  border-radius: var(--ui-radius);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.recdot {
  flex: none;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--danger-fill);
  animation: recpulse 1.1s ease-in-out infinite;
}
@keyframes recpulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.25; }
}
.rectime {
  flex: 1 1 180px;
  min-width: 0;
  font-size: var(--font-control);
  color: var(--fg);
  font-variant-numeric: tabular-nums;
}
.recsize,
.recsurface {
  color: var(--fg-dim);
  font-size: var(--font-caption);
}
/* 暂停后红底退成灰底、圆点停住，一眼看得出没在录。 */
.recrow.recording.paused {
  background: var(--tile-bg);
}
.recrow.recording.paused .recdot {
  background: var(--fg-dim);
  animation: none;
}
.countdown {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 18px;
  padding: 20px;
  text-align: center;
  background: color-mix(in srgb, var(--page-bg) 94%, transparent);
}
.cdnum {
  font-size: 168px;
  line-height: 1;
  font-weight: 600;
  color: var(--fg);
  font-variant-numeric: tabular-nums;
  animation: cdpop 1s ease-out infinite;
}
@keyframes cdpop {
  0% { transform: scale(0.72); opacity: 0.35; }
  30% { transform: scale(1); opacity: 1; }
  100% { transform: scale(1); opacity: 0.9; }
}
@media (prefers-reduced-motion: reduce) {
  .cdnum { animation: none; }
}
.cdlabel {
  font-size: 16px;
  color: var(--fg);
}
.cdcancel {
  min-height: 40px;
  margin-top: 6px;
  padding: 8px 26px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font: inherit;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.cdcancel:hover {
  background: var(--chip-hover);
}
/* 上次录到一半的录像可以捞回来。用提醒色，不用红色，红色留给真出错。 */
.rec-recover {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 12px;
  padding: 13px 15px;
  border-radius: var(--ui-radius);
  background: color-mix(in srgb, var(--warn) 11%, transparent);
}
.rec-recover-ico {
  font-size: 18px;
  color: var(--warn);
}
.rec-recover-txt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 240px;
  min-width: 0;
}
.rec-recover-txt b { font-size: var(--font-control); font-weight: 600; color: var(--fg); }
.rec-recover-txt small { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.5; }
/* 恢复是这一条里的确定动作，放最右。 */
.rec-recover .primary.small { flex: none; order: 2; align-self: center; }
.rec-recover .ghostbtn.small { flex: none; order: 1; }
.reclib {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 4px;
  padding-top: 18px;
  border-top: 1px solid var(--line-soft);
}
.reclibhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.reclibtitle {
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}
.reclibpath {
  word-break: break-all;
}
.reclist {
  list-style: none;
  margin: 0;
  padding: 0;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.recitem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  padding: 11px 12px 11px 15px;
}
.recitem + .recitem {
  border-top: 1px solid var(--line-soft);
}
.recitemmain {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 220px;
}
.recitemname {
  font-size: var(--font-control);
  color: var(--fg);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.recitemmeta {
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.recitemacts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
@media (max-width: 700px) {
  .overlay {
    padding: max(6px, env(safe-area-inset-top)) 6px max(6px, env(safe-area-inset-bottom));
  }
}
@media (max-width: 700px), (hover: none) {
  .segb,
  .primary,
  .primary.small,
  .ghostbtn,
  .ghostbtn.small,
  .stopbtn,
  .dl,
  .mini.dl {
    min-height: 40px;
  }
}
</style>
