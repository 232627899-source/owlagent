/** PDF.js 的独立 worker 只在导入 PDF 时下载。发布包保留 gzip 一份，URL 和脚本内容不变。
 *  这里只依赖 Node 内置模块，开发预览和桌面后台用同一份处理逻辑。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';

const unpack = promisify(gunzip);
export const pdfWorkerAsset = /^assets\/pdf\.worker\.min-[\w-]+\.mjs$/;

export function servePdfWorker(dist: string) {
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void => {
    const url = req.url || '';
    if (!url.startsWith('/assets/pdf.worker.min-') || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    const name = url.slice(1).split('?', 1)[0];
    if (!pdfWorkerAsset.test(name)) return next();
    // 旧安装包仍可能只有原文件，交还给静态文件服务。不存在的旧哈希也由它按原规则返回 404。
    readFile(path.join(dist, name + '.gz')).then(async (gzip) => {
      const useGzip = req.headers['accept-encoding']?.split(',').some(value => {
        const m = /^gzip(?:\s*;\s*q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?))?$/i.exec(value.trim());
        return m && (m[1] === undefined || Number(m[1]) > 0);
      });
      const body = useGzip ? gzip : await unpack(gzip);
      res.appendHeader('Vary', 'Accept-Encoding');
      if (useGzip) res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Content-Length', body.length);
      res.setHeader('Cache-Control', 'public, max-age=0');
      res.end(req.method === 'HEAD' ? undefined : body);
    }).catch((err: NodeJS.ErrnoException) => next(err.code === 'ENOENT' ? undefined : err));
  };
}
