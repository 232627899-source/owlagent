/**
 * 系统体检的引擎回调口（2026-09-27）：POST /api/selfcheck-internal/checkup { grant, part?, days?, jobId? } → { text }。
 * 同机内部令牌 + 本轮的票，双重都对才放行；票还原出的账号必须是管理员（系统级日志、全体账号的数据只有管理员能看）——
 * 后端下发票时已只给管理员，这里再核一遍（纵深防御）。只读，不改任何东西。
 */
import { Router, type Request, type Response } from 'express';
import { internalTokenOk } from '../core/internal-token.js';
import { createLogger } from '../core/logger.js';
import { resolveKnowledgeGrant } from '../knowledge/search-grants.js';
import { CHECKUP_PARTS, runCheckup, type CheckupDeps, type CheckupPart } from './checkup.js';

const log = createLogger('selfcheck-internal');

export function createSelfcheckInternalRouter(deps: { checkup: CheckupDeps; isAdmin: (account: string) => boolean }): Router {
  const r = Router();
  r.use((req: Request, res: Response, next) => {
    if (!internalTokenOk(req)) {
      res.status(403).json({ error: 'internal token required' });
      return;
    }
    next();
  });
  r.post('/checkup', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { grant?: unknown; part?: unknown; days?: unknown; jobId?: unknown };
    const scope = resolveKnowledgeGrant(body.grant);
    if (!scope || !deps.isAdmin(scope.account)) {
      res.status(403).json({ error: '系统体检只给管理员用' });
      return;
    }
    const part = (CHECKUP_PARTS as readonly string[]).includes(String(body.part)) ? (String(body.part) as CheckupPart) : 'all';
    const jobId = typeof body.jobId === 'string' ? body.jobId.slice(0, 80) : '';
    try {
      res.json({ text: runCheckup(deps.checkup, part, Number(body.days) || 3, jobId) });
    } catch (e) {
      log.warn('系统体检出岔子：' + (e as Error).message);
      res.status(500).json({ error: '体检这次没做成：' + (e as Error).message.slice(0, 200) });
    }
  });
  return r;
}
