import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { PersonaStore } from './store.js';

/**
 * 角色 / 人设管理（05 篇模块 4 / 权限 profiles）：增删改查 + 选中/取消选中。按用户隔离。
 * 选中的角色由对话路由读出、作为 caller_system 注入引擎（叠在 OwlAgent 身份之上）。
 */
export function createPersonasRouter(store: PersonaStore): Router {
  const r = Router();
  const perm = requirePermission('profiles');

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.username));
  });

  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const p = store.create(a.username, (req.body ?? {}) as Record<string, unknown>);
    if (!p) {
      res.status(400).json({ error: '缺少角色名称或人设描述（或角色数已达上限）' });
      return;
    }
    res.json({ ok: true, persona: p, ...store.list(a.username) });
  });

  // ⑧ 编辑「默认助手」名称/人设（未选任何角色时生效）。须在 '/:id' 之前注册，避免被当成某个角色 id。
  r.put('/default-role', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    store.setDefaultRole(a.username, (req.body ?? {}) as Record<string, unknown>);
    res.json({ ok: true, ...store.list(a.username) }); // list() 已含更新后的 defaultRole
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const p = store.update(a.username, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!p) {
      res.status(404).json({ error: '角色不存在' });
      return;
    }
    res.json({ ok: true, persona: p, ...store.list(a.username) });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.username, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.username) });
  });

  // 选中某角色。
  r.post('/:id/activate', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.setActive(a.username, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.username) });
  });

  // 取消选中（回到默认 OwlAgent 助手）。
  r.post('/deactivate', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    store.setActive(a.username, null);
    res.json({ ok: true, ...store.list(a.username) });
  });

  return r;
}
