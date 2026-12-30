import { ui as uiText } from '../i18n/ui.js';
/**
 * 智能剪辑 · 客户端抽帧（开发计划二期 2.5(b)）。
 *
 * 引擎侧不解码视频（净室不把 ffmpeg 搬进浏览器）：/api/studio/analyze 只给「抽帧计划」——一串毫秒时间点；
 * 由本模块在浏览器里把 <video> 逐点定格、画到 <canvas>、导成 dataUrl，再连同各自的时间点回传给
 * analyze 做逐帧识图与多模态对齐（口径与引擎 cli.cmd_studio_analyze 收帧一致：{ t: 毫秒, dataUrl }）。
 *
 * 两类导出：
 *  - 纯函数 normalizeSeekTimesMs / frameTargetSize：零 DOM，可被后端回归门禁跨包直接单测；
 *  - 浏览器函数 extractFramesFromVideoUrl：真建 <video>/<canvas>，只在前端运行。DOM 引用全在函数体内、
 *    模块顶层零 DOM，故 tsx 侧 import 本模块不炸（只是别在 Node 里调用它）。
 *
 * 诚实边界（与全系一脉相承）：只回传「真的定格成功（seeked 事件真的来了）」的帧；定格超时的点跳过、
 *   绝不拿错时刻的画面凑数；一帧都没抽到就返回空数组，交调用方如实提示，绝不假装分析过。
 */
import type { StudioFrame } from '../api/studio.js';

/** 帧长边像素上限缺省：识图模型不需要原生大图，压到 ~768 长边即够看清界面/文字，dataUrl 更小、上传更快、token 更省。 */
export const DEFAULT_FRAME_MAX_EDGE = 768;
/** 抽帧点数硬顶（与引擎 studio.DEFAULT_MAX_FRAMES 同口径，防异常计划把浏览器拖垮）。 */
export const DEFAULT_MAX_FRAMES = 40;

const DEFAULT_MIME = 'image/jpeg'; // 画面帧不需无损，JPEG 比 PNG 小得多
const DEFAULT_QUALITY = 0.72;
const DEFAULT_MIN_GAP_MS = 200; // 相邻抽帧点合并阈值：clamp 后挤到一起的近重复点合掉，免对同一帧反复 seek
const DEFAULT_SEEK_TIMEOUT_MS = 4000; // 单点定格超时：本地 blob 通常极快；超时即跳过、不拿错帧凑数
const DEFAULT_META_TIMEOUT_MS = 8000; // 元数据加载兜底超时

/**
 * 把引擎「抽帧计划」（毫秒）规整成真正要 seek 的时间点：升序、去近重复、夹在片长内、限帧数。纯。
 * 片长不可信（MediaRecorder 的 WebM 常把 duration 报成 Infinity/NaN）→ 不夹，直接信引擎给的计划。
 */
export function normalizeSeekTimesMs(
  framePlanMs: Array<number> | null | undefined,
  durationSec?: number,
  opts?: { minGapMs?: number; maxFrames?: number; endGuardMs?: number },
): number[] {
  const minGap = opts?.minGapMs ?? DEFAULT_MIN_GAP_MS;
  const maxFrames = Math.max(1, opts?.maxFrames ?? DEFAULT_MAX_FRAMES);
  const endGuard = opts?.endGuardMs ?? 40; // 别 seek 到恰好片尾（末帧常不触发 seeked），留一点余量
  const hasDur = typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0;
  const maxMs = hasDur ? Math.max(0, Math.floor((durationSec as number) * 1000) - endGuard) : Infinity;

  const cleaned = (framePlanMs || [])
    .filter((x) => Number.isFinite(x))
    .map((x) => Math.max(0, Math.min(Math.round(x), maxMs)))
    .sort((a, b) => a - b);

  const dedup: number[] = [];
  for (const ms of cleaned) {
    const last = dedup[dedup.length - 1];
    if (last === undefined || ms - last >= minGap) dedup.push(ms);
  }

  if (dedup.length <= maxFrames) return dedup;
  // 超上限：等距抽稀，保头保尾均匀铺满整段，绝不只砍尾巴把后半段画面整段丢掉。
  const picked: number[] = [];
  const step = (dedup.length - 1) / (maxFrames - 1);
  for (let i = 0; i < maxFrames; i += 1) picked.push(dedup[Math.round(i * step)]);
  return picked.filter((v, i) => i === 0 || v !== picked[i - 1]);
}

/** 抽帧目标画布尺寸：长边压到 maxEdge、保持比例、取整；源尺寸不可信（≤0/NaN）→ {0,0} 表示用原生尺寸。纯。 */
export function frameTargetSize(
  srcW: number,
  srcH: number,
  maxEdge: number = DEFAULT_FRAME_MAX_EDGE,
): { w: number; h: number } {
  if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) return { w: 0, h: 0 };
  const long = Math.max(srcW, srcH);
  if (long <= maxEdge) return { w: Math.round(srcW), h: Math.round(srcH) };
  const scale = maxEdge / long;
  return { w: Math.max(1, Math.round(srcW * scale)), h: Math.max(1, Math.round(srcH * scale)) };
}

export interface ExtractFramesOptions {
  durationSec?: number; // 已知片长（秒）：用于夹抽帧点；不给则取 video.duration
  maxEdge?: number; // 帧长边像素上限
  quality?: number; // JPEG 质量 0..1
  mime?: string; // 'image/jpeg' | 'image/png'
  minGapMs?: number;
  maxFrames?: number;
  seekTimeoutMs?: number;
  onProgress?: (done: number, total: number) => void; // 抽到第几帧（供 UI 显示「识别画面 3/40」）
  signal?: AbortSignal; // 供「停止」中断
}

/**
 * 按引擎给的抽帧计划（毫秒），在浏览器里把视频逐点定格抽成 [{ t: 毫秒, dataUrl }]。
 * 只回传真定格成功的帧；超时/被中断的点跳过。视频读不出元数据 → 抛错交调用方如实报（绝不返回空当成「没帧」蒙混）。
 */
export async function extractFramesFromVideoUrl(
  videoUrl: string,
  framePlanMs: number[],
  opts: ExtractFramesOptions = {},
): Promise<StudioFrame[]> {
  if (!videoUrl) throw new Error(uiText('缺少视频地址'));
  const signal = opts.signal;
  throwIfAborted(signal);

  const v = document.createElement('video');
  v.preload = 'auto';
  v.muted = true;
  (v as HTMLVideoElement & { playsInline?: boolean }).playsInline = true;
  v.crossOrigin = 'anonymous';
  v.src = videoUrl;

  try {
    await waitForMetadata(v, signal);
    const durSec = opts.durationSec ?? (Number.isFinite(v.duration) ? v.duration : undefined);
    const times = normalizeSeekTimesMs(framePlanMs, durSec, {
      minGapMs: opts.minGapMs,
      maxFrames: opts.maxFrames,
    });
    if (times.length === 0) return [];

    const { w, h } = frameTargetSize(v.videoWidth, v.videoHeight, opts.maxEdge ?? DEFAULT_FRAME_MAX_EDGE);
    const canvas = document.createElement('canvas');
    canvas.width = w || v.videoWidth || 1280;
    canvas.height = h || v.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(uiText('无法创建画布上下文'));

    const mime = opts.mime || DEFAULT_MIME;
    const quality = clamp01(opts.quality ?? DEFAULT_QUALITY);
    const timeout = opts.seekTimeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS;

    const out: StudioFrame[] = [];
    for (let i = 0; i < times.length; i += 1) {
      throwIfAborted(signal);
      const ms = times[i];
      const ok = await seekTo(v, ms / 1000, timeout, signal);
      if (ok && v.videoWidth) {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        try {
          out.push({ t: ms, dataUrl: canvas.toDataURL(mime, quality) });
        } catch {
          throw new Error(uiText('无法从画面导出图像（可能是跨源视频，浏览器出于安全禁止读取像素）'));
        }
      }
      opts.onProgress?.(out.length, times.length);
    }
    return out;
  } finally {
    try { v.pause?.(); } catch { /* ignore */ }
    v.removeAttribute('src');
    try { v.load(); } catch { /* ignore */ }
  }
}

// ────────────────────────────── 内部：DOM 事件小工具（全在函数体内引用 DOM，模块顶层零 DOM）──────────────────────────────

function waitForMetadata(v: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (v.readyState >= 1 && v.videoWidth) { resolve(); return; }
    let done = false;
    const onAbort = signal ? () => settle(false, abortError()) : undefined;
    const cleanup = () => {
      v.removeEventListener('loadedmetadata', onMeta);
      v.removeEventListener('error', onErr);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
    };
    const settle = (ok: boolean, err?: Error) => {
      if (done) return;
      done = true;
      cleanup();
      if (ok) resolve(); else reject(err || new Error(uiText('视频无法加载或格式不支持')));
    };
    const onMeta = () => settle(true);
    const onErr = () => settle(false);
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('error', onErr);
    if (onAbort && signal) signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => settle(!!v.videoWidth), DEFAULT_META_TIMEOUT_MS);
  });
}

function seekTo(v: HTMLVideoElement, tSec: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const onAbort = signal ? () => finish(false) : undefined;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      v.removeEventListener('seeked', onSeeked);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      resolve(ok);
    };
    const onSeeked = () => finish(true);
    v.addEventListener('seeked', onSeeked);
    if (onAbort && signal) signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => finish(false), timeoutMs);
    // 目标与当前几乎相同：主动改 currentTime 可能不触发 seeked，直接算成功（当前帧即所需）。
    if (Math.abs(v.currentTime - tSec) < 0.001) { finish(true); return; }
    try { v.currentTime = tSec; } catch { finish(false); }
  });
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(x) ? x : DEFAULT_QUALITY));
}

function abortError(): Error {
  const e = new Error(uiText('已取消抽帧'));
  e.name = 'AbortError';
  return e;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal && signal.aborted) throw abortError();
}
