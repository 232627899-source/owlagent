import { Router, type Request, type Response } from 'express';
import { internalTokenOk } from '../core/internal-token.js';
import { createLogger } from '../core/logger.js';
import { gatewayAssemble, type KnowledgeDeps } from './gateway.js';
import { resolveKnowledgeGrant } from './search-grants.js';
import { sharedKeyFor, type KnowledgeRetrievalNote } from './assemble.js';
import { redactHighRisk } from './risk-filter.js';
import type { KnowledgeEntry } from './store.js';
import { kbFindSection, kbSections, kbToc } from './sections.js';
import { expandFollowUpQuery } from './fusion.js';
import { keyHealthStatus } from '../models/health-state.js';

const log = createLogger('knowledge-internal');

/** 一次读多少字（缺省 / 封顶）：模型按 offset 翻页读整份长资料，不限总量、只限单次（绝不一口气把几十万字塞进一轮）。 */
export const READ_DEFAULT_CHARS = 12_000;
export const READ_MAX_CHARS = 20_000;

/**
 * 引擎回调用的知识库内部接口（2026-09-21·优化清单第 1 条）：同机内部令牌 + 检索票，双重都对才放行——
 *   POST /search { grant, query }                 → 与轮前预取同一条管线（gatewayAssemble）：{ block, items, truncated }
 *   POST /read   { grant, entryId, offset?, length?, heading? } → 读某条资料的一段全文：{ title, source, total, offset, text, next?, toc?, heading? }
 *     heading＝按小节名直接跳过去读；第一次读长资料（offset=0 且一段读不完）或小节没找到时附小节目录 toc（2026-09-25 自检 v2·N6）
 *   POST /key-check { grant }                    → 本票这个人最近一轮密钥巡检的结论：{ checks: [{ providerId, baseURL, ok, keyInvalid, at }] }
 *     （2026-09-27 本机自检 F-03：长任务起跑时带进来的是那一刻的快照，可能早于开机后的首轮巡检——会诊 / 生图等试运行据此现取一份）
 * 作用域全由票决定（账号 / 工作区 / 通道 / 窗口），请求体里没有任何能指定别人工作区的字段。
 * 读全文口径：本角色自己库里的条目原样给；共享库条目要本人订阅、条目启用、且未被标高危未审阅——已审阅放行的按块脱敏后给。
 */
export function createKnowledgeInternalRouter(deps: KnowledgeDeps): Router {
  const r = Router();
  r.use((req: Request, res: Response, next) => {
    if (!internalTokenOk(req)) {
      res.status(403).json({ error: 'internal token required' });
      return;
    }
    next();
  });

  r.post('/search', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { grant?: unknown; query?: unknown; prev?: unknown };
    // 2026-10-19（真机撞见「知识库接口返回 403（授权过期）」后改）：**没发票**与**票不认**是两件事，
    //   原先都回同一句「grant invalid or expired」，模型就照着说「授权过期」——把「本轮压根没下发检索票」
    //   误诊成「过期」。分开回，下一次一眼能看出是哪条。
    const noGrant = body.grant === undefined || body.grant === null || body.grant === '';
    const scope = noGrant ? undefined : resolveKnowledgeGrant(body.grant);
    if (!scope) {
      if (noGrant) {
        log.warn('知识库内部检索 403：本轮没带检索票（KB 未启用或负载没下发 kb_grant）');
        res.status(403).json({ error: '本轮没有下发知识库检索票（本部署可能没开知识库）', code: 'no_grant' });
        return;
      }
      log.warn('知识库内部检索 403：检索票无效或已过期');
      res.status(403).json({ error: 'grant invalid or expired', code: 'bad_grant' });
      return;
    }
    const query = typeof body.query === 'string' ? body.query.trim().slice(0, 500) : '';
    if (!query) {
      res.status(400).json({ error: 'query required' });
      return;
    }
    if (!deps.knowledge) {
      res.json({ block: '', items: [], truncated: false, note: '本部署没开知识库' });
      return;
    }
    try {
      const retrieval: KnowledgeRetrievalNote = { tried: false, used: false };
      // 「电话呢」这类短追问：带上本轮上一次查的话一起查（2026-09-27 本机自检 F-15·与轮前预取同一把尺）；完整的问题原样查
      const prev = typeof body.prev === 'string' ? body.prev.trim().slice(0, 500) : '';
      const q = prev ? expandFollowUpQuery(query, prev) : query;
      const out = await gatewayAssemble(deps, scope, q, retrieval);
      // retrieval：这次实际走了哪条路——语义检索试了却失败（向量模型不可用）时，引擎在回执里如实告诉模型只用了关键词（2026-09-24 自检 M01）
      res.json({ block: out.block, items: out.items, truncated: out.truncated, retrieval: { tried: retrieval.tried, used: retrieval.used, failed: !!retrieval.error }, ...(q !== query ? { expanded: q } : {}) });
    } catch (e) {
      log.warn(`中途查知识库失败：${(e as Error).message}`);
      res.status(500).json({ error: '检索失败：' + (e as Error).message });
    }
  });

  // 只读、不触发巡检；只回本票这个人的几家（角色工作区自己配了模型就用它的，没配就是账号本人的——与拉起引擎时取模型同一口径）。
  //   不带服务商回的原始报错、不带名字、不带密钥；向量模型那条不在这里（知识库检索另有说法）。
  r.post('/key-check', (req: Request, res: Response) => {
    const scope = resolveKnowledgeGrant(((req.body ?? {}) as { grant?: unknown }).grant);
    if (!scope) {
      res.status(403).json({ error: 'grant invalid or expired' });
      return;
    }
    const rows = keyHealthStatus().filter((h) => h.providerId !== 'embedding');
    const own = rows.filter((h) => h.username === scope.workspaceKey);
    const use = own.length ? own : rows.filter((h) => h.username === scope.account);
    res.json({ checks: use.map((h) => ({ providerId: h.providerId, baseURL: h.baseURL, ok: h.ok, keyInvalid: h.keyInvalid, at: h.at })) });
  });

  r.post('/read', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { grant?: unknown; entryId?: unknown; offset?: unknown; length?: unknown; heading?: unknown };
    const noGrantRead = body.grant === undefined || body.grant === null || body.grant === '';
    const scope = noGrantRead ? undefined : resolveKnowledgeGrant(body.grant);
    if (!scope) {
      if (noGrantRead) {
        log.warn('知识库内部读全文 403：本轮没带检索票');
        res.status(403).json({ error: '本轮没有下发知识库检索票（本部署可能没开知识库）', code: 'no_grant' });
        return;
      }
      res.status(403).json({ error: 'grant invalid or expired', code: 'bad_grant' });
      return;
    }
    const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : '';
    if (!entryId || !deps.knowledge) {
      res.status(400).json({ error: 'entryId required' });
      return;
    }
    let offset = Math.max(0, Math.floor(Number(body.offset) || 0));
    const length = Math.min(READ_MAX_CHARS, Math.max(200, Math.floor(Number(body.length) || READ_DEFAULT_CHARS)));
    // 先本角色自己的库，再本人订阅的共享库（订阅与否由账号决定，与轮前预取同一把尺 sharedKeyFor）
    let entry: KnowledgeEntry | undefined = deps.knowledge.get(scope.workspaceKey, entryId);
    let shared = false;
    if (!entry) {
      const sharedKey = sharedKeyFor(deps.knowledge, scope.account);
      if (sharedKey) {
        entry = deps.knowledge.get(sharedKey, entryId);
        shared = !!entry;
      }
    }
    if (!entry || !entry.enabled) {
      res.status(404).json({ error: '没有这条资料（不在你的库里、或已停用）' });
      return;
    }
    if (shared && entry.risk?.level === 'high-risk' && !entry.risk.reviewed) {
      res.status(404).json({ error: '这条共享资料含高风险内容、尚未经管理员审阅，不提供' });
      return;
    }
    const total = entry.content.length;
    // 小节：按名字跳过去读 / 第一次读长资料附目录（只认位置、不改内容）。共享库里含高风险内容的条目不给目录——标题里也可能带着要脱敏的字
    const headingQ = typeof body.heading === 'string' ? body.heading.trim().slice(0, 100) : '';
    const tocOk = !(shared && entry.risk?.level === 'high-risk');
    const sections = headingQ || (offset === 0 && total > length && tocOk) ? kbSections(entry.content) : [];
    const hit = headingQ ? kbFindSection(entry.content, sections, headingQ) : undefined;
    if (hit) offset = hit.section.offset;
    // 按小节读只读到本节结束（2026-09-27 云端自检 F-13：从「第一通电话的基本原则」读进去，一口气跨了七八个小节才停在字数上限）：
    //   下一个同级或更高一级的小节标题处截住；本节比一段长照旧按段翻。回执写明本节多少字、下一节叫什么，接着读照旧给 next。
    const nextSec = hit?.byHeading ? sections.find((s) => s.offset > hit.section.offset && s.level <= hit.section.level) : undefined;
    const secEnd = hit?.byHeading ? (nextSec ? nextSec.offset : total) : 0;
    const readLen = hit?.byHeading ? Math.max(1, Math.min(length, secEnd - offset)) : length;
    const wantToc = tocOk && ((headingQ && !hit) || (!headingQ && offset === 0 && total > length));
    const toc = wantToc ? kbToc(sections) : undefined;
    let text = headingQ && !hit ? '' : entry.content.slice(offset, offset + readLen);
    if (shared && entry.risk?.level === 'high-risk') {
      const masked = redactHighRisk(entry, text);
      text = masked === null ? '（这一段含高风险内容，已整段略去）' : masked;
    }
    res.json({
      title: entry.title,
      source: entry.source || '',
      shared,
      total,
      offset,
      text,
      ...(text && offset + readLen < total ? { next: offset + readLen } : {}),
      ...(hit?.byHeading ? { section: { chars: secEnd - offset, ended: offset + readLen >= secEnd, ...(nextSec ? { nextTitle: nextSec.title } : {}) } } : {}),
      ...(toc && toc.items.length ? { toc: { items: toc.items.map((x) => ({ title: x.title, offset: x.offset })), total: toc.total } } : {}),
      ...(headingQ ? { heading: { query: headingQ, found: !!hit, ...(hit ? { title: hit.section.title, byHeading: hit.byHeading } : {}) } } : {}),
    });
  });
  return r;
}
