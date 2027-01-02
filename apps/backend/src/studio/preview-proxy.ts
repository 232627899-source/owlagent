/**
 * 剪辑器预览代理（用户 2026-07-21「预览播放视频老是会卡，能否彻底解决」）：
 *   摄像头录像这类 webm/VP8 在浏览器里是纯软件解码、GOP 又长——播放掉帧、拖播放头/跨分割点都要等解码，正是预览卡顿的根。
 *   这里把每条同源视频在**后台**转一份「轻量预览片」（720p 上限 H.264·faststart·短 GOP·AAC），硬件解码 + 秒定位；
 *   前端预览元素改指 /preview-proxy：缓存好了直接发轻量片（Range 支持拖放），没好转 302 放原片并顺手起后台转码——
 *   第一次播放绝不等待（与原来一样），之后的重播/拖动/循环全部走轻量片，越剪越顺。
 * 红线：
 *   · 只认能反解回媒体根内的同源 /api/media 地址（resolveUrlToPath 防穿越），绝不转外部/任意路径；
 *   · 转码只动预览缓存，原始素材分毫不动——导出永远用原片，预览轻量片只服务「看」；
 *   · 缓存落在媒体根的 .preview-cache 隐藏夹（绝不挨着原片放，免污染「我的录像」列表）；
 *   · 转码失败冷静期内不重试（防抖锤），绝不因一条坏片把 ffmpeg 打成循环。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { creativeGate, withFairSlot } from '../core/fair-gate.js';
import { startEngineNoProgressWatchdog } from '../core/no-progress.js';
import { enterBackground } from '../runtime/inflight.js';
import { ffmpegPath } from '../media/local-multimodal.js';

/** 代理只服务视频（图片/音频本就轻·音频轨解码负担小）；mp4 也转——大分辨率/无 faststart 的 mp4 同样受益。 */
const VIDEO_EXTS = new Set(['.webm', '.mkv', '.avi', '.mov', '.flv', '.wmv', '.ts', '.m2ts', '.rmvb', '.rm', '.mp4', '.m4v', '.3gp']);

/** 转码失败的冷静期：同一条源这期间不再起 ffmpeg（防坏片反复打锤）。 */
const FAIL_COOLDOWN_MS = 10 * 60_000;
const TRANSCODE_IDLE_MS = 30 * 60_000;
const inflight = new Map<string, Promise<boolean>>();
const failedAt = new Map<string, { at: number; version: string }>();

export function isProxyableVideo(diskPath: string): boolean {
  return VIDEO_EXTS.has(path.extname(diskPath).toLowerCase());
}

/** 预览缓存目录：媒体根下 .preview-cache 隐藏夹（不进任何用户的录像/素材列表）。 */
export function previewCacheDir(mediaRoot: string): string {
  const dir = path.join(mediaRoot, '.preview-cache');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 一条源片的缓存地址：按相对路径哈希定名（源换新→mtime 比对失效→重转覆盖同名，不留孤儿）。 */
export function previewCachePath(mediaRoot: string, srcPath: string): string {
  const rel = path.relative(mediaRoot, srcPath);
  const key = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 24);
  return path.join(previewCacheDir(mediaRoot), key + '.mp4');
}

/** 缓存是否新鲜可用：存在、非空、不旧于源片。 */
export function previewCacheFresh(srcPath: string, cachePath: string): boolean {
  try {
    const s = fs.lstatSync(srcPath);
    const c = fs.lstatSync(cachePath);
    return s.isFile() && c.isFile() && s.size > 0 && c.size > 0 && c.mtimeMs >= s.mtimeMs;
  } catch {
    return false;
  }
}

const _MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024; // 预览缓存总上限 2GB

/** 清理预览缓存：总量超 2GB 时按 mtime 升序删最旧文件回到上限下（用户 2026-07-23「缓存只增不删·长期占磁盘」）。 */
export function prunePreviewCache(mediaRoot: string): void {
  try {
    const dir = path.join(mediaRoot, '.preview-cache');
    // 只回收已发布的预览。不能删除别的进程仍在写的 .tmp- 文件或未知文件。
    const files = fs.readdirSync(dir).filter(name => /^[a-f0-9]{24}\.mp4$/.test(name)).map(name => {
      const fp = path.join(dir, name);
      try { const st = fs.statSync(fp); return { path: fp, size: st.size, mtime: st.mtimeMs }; }
      catch { return null; }
    }).filter(Boolean) as Array<{ path: string; size: number; mtime: number }>;
    let total = files.reduce((s, f) => s + f.size, 0);
    if (total <= _MAX_CACHE_BYTES) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const f of files) {
      if (total <= _MAX_CACHE_BYTES) break;
      try { fs.unlinkSync(f.path); total -= f.size; } catch { /* 删不掉忽略 */ }
    }
  } catch { /* 绝不因清理失败影响导出 */ }
}

function version(file: string): string | undefined {
  try {
    const s = fs.lstatSync(file);
    if (s.isFile() && s.size > 0) return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
  } catch { /* 可能已移除素材 */ }
  return undefined;
}

/** 只认解码帧数、时间轴或输出字节数创下新高。重复的状态行不延长等待。 */
function transcode(src: string, tmp: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPath(), [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y',
      '-threads', '1', '-filter_threads', '1', '-i', src, '-map', '0:V:0', '-map', '0:a:0?',
      '-vf', "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast', '-crf', '26', '-g', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', tmp,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let failed = false;
    let tail = '';
    const high = new Map<string, number>();
    const abort = () => {
      failed = true;
      try { proc.kill('SIGKILL'); } catch { /* 进程已退出 */ }
    };
    const watch = startEngineNoProgressWatchdog(abort, { idleMs: TRANSCODE_IDLE_MS });
    proc.once('error', () => { failed = true; });
    proc.stdout.once('error', abort);
    proc.stdout.setEncoding('utf8').on('data', (part: string) => {
      const lines = (tail + part).split('\n');
      tail = (lines.pop() || '').slice(0, 128);
      for (const line of lines) {
        const m = /^(frame|out_time_us|total_size)=\s*(\d+)\s*$/.exec(line);
        if (!m) continue;
        const value = Number(m[2]);
        if (!Number.isSafeInteger(value) || value <= (high.get(m[1]) || 0)) continue;
        high.set(m[1], value);
        watch.touch();
      }
    });
    proc.once('close', (code) => {
      watch.stop();
      resolve(!failed && code === 0 && high.has('frame'));
    });
  });
}

/** 同一份素材只排队一次。预热与播放共享预览配额，用户继续播放原片时不必等待。 */
export function ensurePreviewProxy(mediaRoot: string, srcPath: string): Promise<boolean> {
  const cache = previewCachePath(mediaRoot, srcPath);
  if (previewCacheFresh(srcPath, cache)) return Promise.resolve(true);
  const running = inflight.get(cache);
  if (running) return running;
  const source = version(srcPath);
  if (!source) return Promise.resolve(false);
  const prev = failedAt.get(cache);
  if (prev?.version === source && performance.now() - prev.at < FAIL_COOLDOWN_MS) return Promise.resolve(false);
  const owner = path.relative(mediaRoot, srcPath).split(path.sep)[0];
  const leave = enterBackground();
  const task = withFairSlot(creativeGate('preview'), owner, async () => {
    if (version(srcPath) !== source) return false;
    if (previewCacheFresh(srcPath, cache)) return true;
    const tmp = cache + '.tmp-' + crypto.randomUUID() + '.mp4';
    try {
      if (!(await transcode(srcPath, tmp)) || !version(tmp) || version(srcPath) !== source) return false;
      fs.renameSync(tmp, cache);
      prunePreviewCache(mediaRoot);
      return previewCacheFresh(srcPath, cache);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 已成功发布或未创建 */ }
    }
  }, undefined, undefined, 'scheduled').catch(() => false).then(ok => {
    failedAt.delete(cache);
    if (!ok && version(srcPath) === source) {
      if (failedAt.size >= 1024) failedAt.delete(failedAt.keys().next().value!);
      failedAt.set(cache, { at: performance.now(), version: source });
    }
    return ok;
  }).finally(() => {
    inflight.delete(cache);
    leave();
  });
  inflight.set(cache, task);
  return task;
}
