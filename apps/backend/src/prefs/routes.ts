import { Router } from 'express';
import { requireAuth, getAuth } from '../auth/middleware.js';
import type { PanelPrefsStore } from './panel-prefs.js';

/** 面板开关的云端副本（2026-10-18）：读/写都按当前工作区，天然按角色隔离。 */
export function createPrefsRouter(store: PanelPrefsStore): Router {
  const r = Router();
  r.get('/panels', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.snapshot(a.workspaceKey));
  });
  r.put('/panels', requireAuth, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { disabled?: unknown; at?: unknown };
    res.json({ ok: true, ...store.set(a.workspaceKey, body.disabled, Number(body.at)) });
  });
  return r;
}
