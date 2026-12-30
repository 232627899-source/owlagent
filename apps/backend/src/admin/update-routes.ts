import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, getAuth } from '../auth/middleware.js';
import type { UpdateChecker } from './update-check.js';

/**
 * 更新管理只对管理员开放。检查和下载只使用公开发布页。
 * 每日检查默认关闭。保留旧版的显式清除入口，但不再接收任何令牌。
 */
export function createUpdateRouter(checker: UpdateChecker): Router {
  const r = Router();
  // 守卫挂在每条路由自己的链上（不用 r.use）：权限类断言按整链跑（runRouteChain）才验得到「真拦得住」
  const adminOnly = <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') {
      res.status(403).json({ error: '仅管理员可管理更新' });
      return;
    }
    next();
  };
  r.get('/status', requireAuth, adminOnly, (_req, res) => {
    res.json({ ok: true, ...checker.settings(), deployment: checker.deploymentKind(), last: checker.lastResult() ?? null, download: checker.downloadStatus() });
  });
  r.post('/automatic', requireAuth, adminOnly, (req, res) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: '请选择是否每日自动检查更新。' });
      return;
    }
    checker.setAutomatic(enabled);
    res.json({ ok: true, automatic: checker.settings().automatic });
  });
  r.post('/token', requireAuth, adminOnly, (req, res) => {
    if (req.body?.clear !== true || req.body?.token !== '') {
      res.status(400).json({ error: '公开更新无需令牌，请刷新页面。' });
      return;
    }
    if (!checker.clearLegacySettings()) {
      res.status(500).json({ error: '无法清理旧更新记录，请检查文件权限。' });
      return;
    }
    res.json({ ok: true, hasToken: false });
  });
  r.post('/check', requireAuth, adminOnly, async (_req, res) => {
    const result = await checker.check({ force: true });
    res.json({ ok: true, result });
  });
  r.post('/download', requireAuth, adminOnly, async (_req, res) => {
    const status = await checker.startDownload();
    res.json({ ok: status.state !== 'error', download: status });
  });
  return r;
}
