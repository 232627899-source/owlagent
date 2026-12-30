import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import type { UploadStagingStore } from './staging.js';

/**
 * 「上传文件夹」路由（云端 / 公开模式专用，权限 memory，与知识库 / 资料整理同口径）：
 *   POST   /begin                 开一个上传暂存区，返回不透明 stagingId
 *   POST   /:stagingId/file?rel=  流式上传一个文件（请求体即原始字节；rel＝相对路径，保留文件夹层级）
 *   GET    /:stagingId            查本区累计用量（文件数 / 字节）
 *   DELETE /:stagingId            删掉整个暂存区（用完即清）
 *
 * 只在公开模式开放：本地 / 桌面模式直接用系统选择框选本机文件夹、用不到上传通道，一律 404 婉拒
 * （不给本地版多开一条写盘入口，零回归）。安全见 UploadStagingStore：用户只给文件 + 相对路径、
 * 绝不给服务器路径；属主天然隔离；三重配额；超时清理。上传的字节流以 application/octet-stream 送达，
 * 全局 express.json（只认 application/json）不会碰它，请求体原样流到这里落盘。
 */
export function createFolderUploadRouter(staging: UploadStagingStore): Router {
  const r = Router();
  const perm = requirePermission('memory');

  // 仅公开模式开放（本地桌面选本机文件夹，无需上传）。
  const publicOnly = <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    if (!isPublicMode()) {
      res.status(404).json({ error: '本地模式请直接选择文件夹（无需上传）' });
      return;
    }
    next();
  };

  r.post('/begin', requireAuth, perm, publicOnly, (_req, res) => {
    const a = getAuth(res)!;
    res.json(staging.begin(a.profileDir || a.username));
  });

  r.post('/:stagingId/file', requireAuth, perm, publicOnly, async (req, res) => {
    const a = getAuth(res)!;
    const rel = typeof req.query.rel === 'string' ? req.query.rel : '';
    if (!rel) {
      res.status(400).json({ ok: false, error: '缺少文件相对路径（rel）' });
      return;
    }
    try {
      const out = await staging.writeFile(a.profileDir || a.username, req.params.stagingId, rel, req);
      res.json({ ok: true, bytes: out.bytes });
    } catch (e) {
      const msg = (e as Error).message || '上传失败';
      // 超限 → 413（体积）；其余（暂存区不存在 / 路径不合法）→ 400。
      res.status(/超过上限/.test(msg) ? 413 : 400).json({ ok: false, error: msg });
    }
  });

  r.get('/:stagingId', requireAuth, perm, publicOnly, (req, res) => {
    const a = getAuth(res)!;
    const st = staging.stats(a.profileDir || a.username, req.params.stagingId);
    if (!st) {
      res.status(404).json({ ok: false, error: '暂存区不存在或已过期' });
      return;
    }
    res.json({ ok: true, ...st });
  });

  r.delete('/:stagingId', requireAuth, perm, publicOnly, (req, res) => {
    const a = getAuth(res)!;
    staging.remove(a.profileDir || a.username, req.params.stagingId);
    res.json({ ok: true });
  });

  return r;
}
