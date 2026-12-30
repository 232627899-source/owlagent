/**
 * 接收上传的视频字节上限流（2026-08-25 八处归一）：
 * studio/media-routes.ts 七处 + studio/routes.ts 一处曾各写一份逐字节相同的
 * 「const MAX_BYTES=4GB + let bytes=0 + Transform 计数超限报错」——同一逻辑只留一处。
 * 用法：`await pipeline(req, byteLimitTransform(), fs.createWriteStream(dst))`；
 * 超限时报「视频超过上限（NMB）」，调用方按 /超过上限/ 判 413（与原来八处口径逐字节一致）。
 */
import { Transform } from 'node:stream';

/** 录屏上传体积上限：4GB（录屏可能很大，与媒体上限同量级）。 */
export const VIDEO_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** 带字节计数的 Transform（bytes 可读·调用方用它判「空上传」）。 */
export interface ByteLimitStream extends Transform {
  bytes: number;
}

/** 计数 Transform：流过的字节累计超 maxBytes 即报错中断（否则原样透传）；计数挂在 .bytes 上可读。 */
export function byteLimitTransform(maxBytes: number = VIDEO_MAX_BYTES): ByteLimitStream {
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      t.bytes += chunk.length;
      if (t.bytes > maxBytes) return cb(new Error(`视频超过上限（${Math.round(maxBytes / 1024 / 1024)}MB）`));
      cb(null, chunk);
    },
  }) as ByteLimitStream;
  t.bytes = 0;
  return t;
}
