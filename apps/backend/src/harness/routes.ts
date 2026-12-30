/**
 * 经验账本的查看与删除（2026-10-19·Harness² 借鉴）：兑现「绝不偷偷学」——注入的每一条都要能看、能删。
 *
 * 权限跟记忆域（memory）走：经验是**系统自己的任务记录**，和记忆一样属于个人数据，不额外开权限键。
 * 只暴露两件事：列（当前工作区）与删（按 id）；不提供「手工新增」——账本只从作业事件派生，手写会破坏证据性。
 */
import { Router, type Response } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { HarnessLessonStore } from './lessons.js';

export function createHarnessRouter(store: HarnessLessonStore): Router {
  const r = Router();

  // 列出当前工作区的经验（新→旧；附带 uses 便于看出「哪条常被用上」）
  r.get('/lessons', requireAuth, requirePermission('memory'), (_req, res: Response) => {
    const a = getAuth(res)!;
    const list = store.list(a.workspaceKey).slice().sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
    res.json({ lessons: list, total: list.length, enabled: store.isEnabled(a.workspaceKey) });
  });

  // 删一条：删掉后下一轮不会再注入（账本是注入的唯一来源）
  r.delete('/lessons/:id', requireAuth, requirePermission('memory'), (req, res: Response) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.workspaceKey, String(req.params.id || ''));
    if (!ok) return res.status(404).json({ error: '没有这条经验（可能已被删）' });
    res.json({ ok: true });
  });

  // 开/关「参考经验」：关掉后既不记也不注入（已记的条目保留）
  r.post('/lessons/enabled', requireAuth, requirePermission('memory'), (req, res: Response) => {
    const a = getAuth(res)!;
    const enabled = req.body?.enabled !== false;
    store.setEnabled(a.workspaceKey, enabled);
    res.json({ ok: true, enabled: store.isEnabled(a.workspaceKey) });
  });

  // 全部删除只清空记录，保留用户对「参考经验」的开关选择。
  r.delete('/lessons', requireAuth, requirePermission('memory'), (_req, res: Response) => {
    const a = getAuth(res)!;
    const removed = store.removeAll(a.workspaceKey);
    res.json({ ok: true, removed });
  });

  return r;
}
