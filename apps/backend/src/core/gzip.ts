/**
 * API 响应 gzip（2026-10-19 审查：真机 /api/chat/conversations 一次 6.96 MB 未压缩，gzip 后 2.1 MB、brotli 1.3 MB）。
 *
 * 为什么自己写而不装 compression：本仓依赖对账门禁盯着「幽灵依赖/未用依赖」，为 40 行逻辑加一个生产依赖不划算；
 *   这里只需要覆盖「express res.json/res.send 一次性 end」这一种形态，流式（SSE）必须原样直通。
 *
 * 口径：
 *   · 只压 ≥ 1 KB 的响应（小 JSON 压了反而多几字节 + 多一次 CPU）；
 *   · 只认文本类（json / text / javascript / x-ndjson）——图片视频二进制绝不碰；
 *   · text/event-stream 一律跳过（压缩会攒包，流式对话立刻变得一顿一顿）；
 *   · 已有 Content-Encoding（比如以后接了反向代理压过）不重复压；
 *   · 单次 > 16 MB 不压：gzip 要整块缓冲，超大导出宁可原样传，也不在这里吃一份等大内存。
 *   · 必须带 Vary: Accept-Encoding（缓存/代理按编码分桶）。
 */
import type { NextFunction, Request, Response } from 'express';
import zlib from 'node:zlib';

const MIN_BYTES = 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const TEXTY = /^(application\/json|application\/x-ndjson|text\/|application\/javascript)/i;

/** 只读判定（纯函数·便于单测）：这次响应该不该压。 */
export function shouldGzip(opts: {
  acceptEncoding: string | undefined;
  contentType: string | undefined;
  alreadyEncoded: boolean;
  bytes: number;
  /** 本机回环（127.0.0.1/::1）：本机传输没有带宽问题，压了反而多几百毫秒 CPU（实测 7MB 响应 75ms → 338ms）。 */
  loopback?: boolean;
}): boolean {
  if (!/\bgzip\b/i.test(String(opts.acceptEncoding || ''))) return false;
  if (opts.loopback) return false; // 本机回环不压：省带宽的前提在这里不成立，压了只会更慢
  if (opts.alreadyEncoded) return false;
  if (opts.bytes < MIN_BYTES || opts.bytes > MAX_BYTES) return false;
  const ct = String(opts.contentType || '');
  // SSE 必须原样直通：压了会攒包，流式对话立刻一顿一顿（text/ 前缀会把它一并放进来，先排除）。
  if (/^text\/event-stream/i.test(ct)) return false;
  return TEXTY.test(ct);
}

/** 回环判定（纯函数·可测）：本机访问不值得压。 */
export function isLoopback(addr: string | undefined): boolean {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export function gzipApiMiddleware(opts: { loopbackFn?: (addr: string | undefined) => boolean } = {}) {
  const loopbackFn = opts.loopbackFn ?? isLoopback;
  return (req: Request, res: Response, next: NextFunction): void => {
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (res as any).end = function endPatched(chunk?: unknown, enc?: unknown, cb?: unknown): Response {
      const body = typeof chunk === 'string' || Buffer.isBuffer(chunk) ? chunk : null;
      if (!body) return origEnd(chunk, enc, cb);
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), (enc as BufferEncoding) || 'utf8');
      const ok = shouldGzip({
        acceptEncoding: req.headers['accept-encoding'] as string | undefined,
        contentType: String(res.getHeader('content-type') || ''),
        alreadyEncoded: !!res.getHeader('content-encoding'),
        bytes: buf.length,
        loopback: loopbackFn(req.socket?.remoteAddress),
      });
      if (!ok) return origEnd(chunk, enc, cb);
      zlib.gzip(buf, { level: 6 }, (err, out) => {
        if (err) {
          origEnd(chunk, enc, cb);
          return;
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', String(out.length));
        origEnd(out);
      });
      return res;
    };
    next();
  };
}
