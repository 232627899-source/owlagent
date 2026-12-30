import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import type { LogsStore } from './store.js';

/**
 * 运行日志（05 篇模块 13 / 权限 logs）：列出日志文件、读取某文件尾部内容（按级别 / 关键字过滤）。
 * 只读、不写不删；store 已做白名单 + 防穿越，端点只做参数透传与鉴权。
 *
 * 租户隔离（2026-08-22·第二份升级方案发布前检查表「普通用户只能读取所属租户且已脱敏的运行记录」核验属实收口）：
 * 本日志是**全局**运维日志（所有账户的工具调用/报错/模型/路径都在里面）——本机桌面版用户就是机主，照原样开放；
 * 公开模式（云服务器多租户）下普通用户读全局日志＝跨租户窥见他人行为，故云端仅管理员可读，
 * 普通用户拿到 403 + 一句诚实说明（本地模式分毫不变·零回归）。
 *
 *   GET  /                 列出可用日志文件
 *   GET  /:name            读取某文件（query: level=warn&keyword=xx&limit=500）
 */
export function createLogsRouter(store: LogsStore): Router {
  const r = Router();
  const perm = requirePermission('logs');

  /** 云端多租户闸：公开模式下全局日志仅管理员可读（本地模式直接放行·零回归）。 */
  const tenantGuard = (_req: import('express').Request, res: import('express').Response, next: import('express').NextFunction): void => {
    if (isPublicMode()) {
      const a = getAuth(res);
      if (a?.role !== 'admin') {
        res.status(403).json({ error: '云服务器版的运行日志涉及全体用户，仅管理员可查看——如需排查请联系管理员。' });
        return;
      }
    }
    next();
  };

  r.get('/', requireAuth, perm, tenantGuard, (_req, res) => {
    res.json(store.list());
  });

  r.get('/:name', requireAuth, perm, tenantGuard, (req, res) => {
    const q = req.query as Record<string, unknown>;
    const out = store.read(req.params.name, {
      minLevel: typeof q.level === 'string' ? q.level : undefined,
      keyword: typeof q.keyword === 'string' ? q.keyword : undefined,
      limit: typeof q.limit === 'string' ? Number(q.limit) : undefined,
    });
    if (!out) {
      res.status(404).json({ error: '日志文件不存在或不可读' });
      return;
    }
    res.json(out);
  });

  return r;
}
