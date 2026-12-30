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
import { execFile } from 'node:child_process';
import { ffmpegPath } from '../media/local-multimodal.js';

/** 代理只服务视频（图片/音频本就轻·音频轨解码负担小）；mp4 也转——大分辨率/无 faststart 的 mp4 同样受益。 */
const VIDEO_EXTS = new Set(['.webm', '.mkv', '.avi', '.mov', '.flv', '.wmv', '.ts', '.m2ts', '.rmvb', '.rm', '.mp4', '.m4v', '.3gp']);

/** 转码失败的冷静期：同一条源这期间不再起 ffmpeg（防坏片反复打锤）。 */
const FAIL_COOLDOWN_MS = 10 * 60_000;
/** 单条转码硬上限（大录像 veryfast 约 5~10 倍速，30 分钟足够兜底）。 */
const TRANSCODE_TIMEOUT_MS = 30 * 60_000;

const inflight = new Map<string, Promise<boolean>>();
const failedAt = new Map<string, number>();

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
    const s = fs.statSync(srcPath);
    const c = fs.statSync(cachePath);
    return c.size > 0 && c.mtimeMs >= s.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * 确保轻量预览片存在（幂等）：已在转→同一份 Promise；刚失败过→冷静期内直接 false；
 * 转码到临时文件、成功再原子改名（绝不留下半截 mp4 被当新鲜缓存发出去）。
 */
const _MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024; // 预览缓存总上限 2GB

/** 清理预览缓存：总量超 2GB 时按 mtime 升序删最旧文件回到上限下（用户 2026-07-23「缓存只增不删·长期占磁盘」）。 */
export function prunePreviewCache(mediaRoot: string): void {
  try {
    const dir = path.join(mediaRoot, '.preview-cache');
    const files = fs.readdirSync(dir).map(name => {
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

export function ensurePreviewProxy(mediaRoot: string, srcPath: string): Promise<boolean> {
  const cache = previewCachePath(mediaRoot, srcPath);
  if (previewCacheFresh(srcPath, cache)) return Promise.resolve(true);
  const lastFail = failedAt.get(srcPath) || 0;
  if (Date.now() - lastFail < FAIL_COOLDOWN_MS) return Promise.resolve(false);
  const running = inflight.get(srcPath);
  if (running) return running;
  const tmp = cache + `.tmp-${process.pid}-${Date.now()}.mp4`;
  const task = new Promise<boolean>((resolve) => {
    execFile(
      ffmpegPath(),
      [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', srcPath,
        '-vf', "scale='min(1280,iw)':-2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-g', '30', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
        tmp,
      ],
      { timeout: TRANSCODE_TIMEOUT_MS, maxBuffer: 1 << 20 },
      (err) => {
        inflight.delete(srcPath);
        if (err) {
          failedAt.set(srcPath, Date.now());
          try { fs.unlinkSync(tmp); } catch { /* 临时文件清不掉无妨 */ }
          resolve(false);
          return;
        }
        try {
          fs.renameSync(tmp, cache);
          resolve(true);
        } catch {
          resolve(false);
        }
      },
    );
  });
  inflight.set(srcPath, task);
  return task;
}
