import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { KNOWLEDGE_PKG_KIND, SHARED_KB_KEY, type KnowledgeStore } from './store.js';
import type { KnowledgeVectorIndex } from './vector-store.js';
import { VEC_FILE_UNREADABLE } from './vector-core.js'; // 「这个工作区的向量文件暂时读不出来」的固定标记（整库建索引据此整轮先停）
import { indexTextOf } from './chunk-core.js'; // 建向量正文＝标题前缀 + 正文（2026-09-21·所有入口同一处）
import { parseResolution } from '../core/import-resolution.js';
import { claimIndexCheck, gatewayDiagnose, stillToIndex } from './gateway.js';
import { createLogger } from '../core/logger.js';
import { enterBackground } from '../runtime/inflight.js';
import { healthOf as embedHealthOf } from './embed-health.js'; // T117：云端嵌入源健康（面板露出真因）
import { riskExcludedCount } from './risk-filter.js'; // T174：共享库高危剔除计数（面板诊断）

/**
 * 知识库管理（资料条目，权限 memory）：增删改查 + 启停 + 关键词检索 + **向量（语义）检索开关/状态**。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色独立知识库与向量索引；默认角色＝既有数据。
 * 关键词检索是默认兜底；开启向量后，增删条目同步建/更新向量、对话用语义检索（用户 2026-06-13）。
 */
const log = createLogger('knowledge-routes');

export function createKnowledgeRouter(store: KnowledgeStore, vec?: KnowledgeVectorIndex): Router {
  const r = Router();
  const perm = requirePermission('memory');
  // 「正在建索引」按工作区引用计数（用户 2026-06-24·进度可见性）：
  //   原先只有「开启向量」整库重建才置 building；而往**已开启**的知识库里新传一份大文档，
  //   reindex() 是 fire-and-forget 后台跑、从不置 building → 前端 /vector/status 一直报 building:false →
  //   不轮询 → 用户看不到任何进度、以为没反应又重复上传。改为：任何一次建索引（新增/编辑/整库重建）
  //   都 +1，完成 -1；>0 即「正在建」。引用计数能正确处理多份文档同时在建、或上传与整库重建叠加的情况。
  const buildingCount = new Map<string, number>();
  const fullRebuilding = new Set<string>(); // 整库重建（开启向量那条）是否在跑，保留「同一库不并发整库重建」的护栏
  // 「整库建索引上一次是否失败」（用户 2026-07-08·世昌真机·#577）：所选云端向量模型算不出向量时，开启后一块都建不起来。
  //   此前只有「换源重建」失败(reconcileInfo.failed)才如实回显；**全新开启即失败**（盘上本就没有旧向量、reconcileInfo 因 stale=false
  //   一律报 failed:false）会让面板永远停在哑状态「已建 0 块」、用户看不出是坏了。故在此单独记「整库建索引失败」，
  //   /vector/status 据此把 failed 如实报给前端（显示「算不出向量·已回退关键词·稍后自动重试」），并在失败冷却期满后顺手自动重试。
  const fullBuildFailed = new Set<string>();
  const lastFullBuildFailAt = new Map<string, number>();
  // 上次整库建索引失败的**真实原因**（云端原话，如「Rate limit exceeded」「QuotaExceeded」「model not found」；绝不含密钥）。
  //   /vector/status 据此把「云端到底怎么了」如实带给面板（承 #572/#573「让失败自解释」），而非笼统一句「算不出向量」，
  //   免用户又要猜。建成任一块即翻篇清掉。
  const lastFullBuildError = new Map<string, string>();
  const FULL_BUILD_RETRY_COOLDOWN_MS = 60_000; // 失败后冷却 60s 再自动重试：云端偶发不通/限流会自愈，绝不逐次轮询猛捶坏端点
  // 整库建索引进度「已处理几条 / 共几条」（用户 2026-07-08·世昌真机·承 #578）：条目一多、又走云端退避重试骑限流，
  //   建索引会明显变慢；此前面板只有「已建 N 块」没有分母，用户看不出还剩多少、会疑心卡死。这里按**条目**记进度，
  //   /vector/status 带出来（面板显示「已处理 40 / 共 106 条」）——把「正在分批逐条建」显性化（也正面回答用户"要不要分批算"）。
  const fullBuildProgress = new Map<string, { done: number; total: number }>();
  const isBuilding = (k: string): boolean => (buildingCount.get(k) || 0) > 0;
  const markBuild = (k: string, delta: number): void => {
    const n = (buildingCount.get(k) || 0) + delta;
    if (n > 0) buildingCount.set(k, n);
    else buildingCount.delete(k);
  };

  /**
   * 整库建索引（开启智能检索 / 失败冷却后自动重试共用一处·同一逻辑只留一处）：预热(仅本地) → 逐条建向量。
   *   **失败段不连累整条**（用户 2026-07-08·世昌真机·承海量数据工程铁律）：某条建不成不再整库中止，记下真因、
   *   接着建下一条——一条「毒条目」（如超大/触发云端 400）绝不让其余上百条一块都建不起来。
   *   建完盘点：确有向量(chunks>0)＝至少部分可用 → 清失败标记、翻篇（缺的那几条检索仍有关键词兜底）；
   *   一条都没建起来（0 块）＝如实记失败标记 + 失败时刻 + **云端真实原因**，让 /vector/status 如实回显 failed+failedReason，
   *   并在冷却后自动重试。远程嵌入本身已对**瞬时**限流/网关抖动退避重试（embedRemote），此处只兜「重试用尽的永久错」。
   *   绝不并发跑两份（fullRebuilding 护栏）。
   */
  function kickFullBuild(key: string): void {
    if (!vec || fullRebuilding.has(key)) return;
    const v = vec;
    fullRebuilding.add(key);
    markBuild(key, +1);
    const leave = enterBackground(); // 中途重启，没建到的要等下次查这个库才补
    claimIndexCheck(v, key);
    void (async () => {
      let built = 0;
      let failedEntries = 0;
      let lastErr = '';
      try {
        const entries = store.list(key).entries;
        // 开跑即登记「共几条·已处理 0 条」，供 /vector/status 带出分母、面板显示进度；每处理完一条 +1（建成/失败都算已处理）。
        fullBuildProgress.set(key, { done: 0, total: entries.length });
        // 只有用内置本地向量模型才需要预热加载；选了云端嵌入模型就别白占内存加载本地模型。
        if (v.embeddingInfo(key).mode === 'local') await v.warmup();
        for (const e of stillToIndex(store, key, entries.map((x) => x.id))) {
          try {
            await v.indexEntry(key, e.id, indexTextOf(e.title, e.content)); // 标题前缀进向量正文（2026-09-21·上下文化切块）
            built++;
          } catch (err) {
            // 单条建不成（重试用尽的永久错、或该条内容触发云端 400 等）：记真因、接着建下一条，绝不整库夭折。
            failedEntries++;
            lastErr = (err as Error).message;
            if (lastErr.includes(VEC_FILE_UNREADABLE)) {
              // 不是这一条的毛病：整个工作区的向量文件正被占用（暂停写入是在保护已建好的向量）——整轮先停，
              //   别给几千条挨个刷同一句失败；按整库失败记账，稍后自动重试时文件多半已经放开。
              log.warn(`整库建索引暂停：${lastErr}`);
              break;
            }
            log.warn(`建索引·某条失败（继续建下一条）：${lastErr}`);
          }
          const p = fullBuildProgress.get(key);
          if (p) p.done++; // 分母是"处理进度"：无论这条建成还是失败，都算往前走了一条，让用户看得见在推进。
        }
        if (!store.isVectorEnabled(key)) return; // 建到一半关掉了智能检索，不算没建成
        const chunks = await v.chunkCount(key);
        if (chunks > 0) {
          // 至少建起一部分即翻篇（缺的那几条检索走关键词兜底）；如仍有失败条，日志留痕便于排查。
          fullBuildFailed.delete(key);
          lastFullBuildFailAt.delete(key);
          lastFullBuildError.delete(key);
          log.info(`用户向量索引建好：${chunks} 块（成功 ${built} 条${failedEntries ? `，${failedEntries} 条未建成：${lastErr}` : ''}）`);
        } else {
          // 一条都没建起来：如实记失败 + 真因，绝不假装在建。
          fullBuildFailed.add(key);
          lastFullBuildFailAt.set(key, Date.now());
          if (lastErr) lastFullBuildError.set(key, lastErr);
          log.warn(`整库建索引失败（${failedEntries} 条全未建成）：${lastErr || '无可建条目或未知原因'}`);
        }
      } catch (err) {
        // 预热等整体性异常（非单条）：如实记失败 + 真因。
        fullBuildFailed.add(key);
        lastFullBuildFailAt.set(key, Date.now());
        lastFullBuildError.set(key, (err as Error).message);
        log.warn(`建索引失败：${(err as Error).message}`);
      } finally {
        markBuild(key, -1);
        leave();
        fullRebuilding.delete(key);
        fullBuildProgress.delete(key); // 建完/出错都清进度：不在建时 status 就不带 buildProgress（面板退回「已建 N 块」静态显示）。
      }
    })();
  }

  // 条目内容变化时，若该用户开了向量检索 → 异步重建该条目向量（fire-and-forget，不阻塞响应、失败不影响增删）。
  // 建索引期间置「正在建」（引用计数 +1/-1），让前端能轮询出进度（块数随增量落盘实时上涨）。
  // 建成一条即证明当前嵌入源是通的 → 清「整库建索引失败」标记；这一条也失败 → 记失败（与整库建索引口径一致，status 如实回显）。
  function reindex(username: string, entryId: string, content: string, title?: string): void {
    if (!vec || !store.isVectorEnabled(username)) return;
    markBuild(username, +1);
    const leave = enterBackground();
    void vec
      .indexEntry(username, entryId, indexTextOf(title, content)) // 标题前缀进向量正文（2026-09-21·上下文化切块；没给标题＝原样）
      .then(() => {
        fullBuildFailed.delete(username);
        lastFullBuildFailAt.delete(username);
        lastFullBuildError.delete(username);
      })
      .catch((e) => {
        fullBuildFailed.add(username);
        lastFullBuildFailAt.set(username, Date.now());
        lastFullBuildError.set(username, (e as Error).message);
        log.warn(`重建向量失败：${(e as Error).message}`);
      })
      .finally(() => { markBuild(username, -1); leave(); });
  }

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.workspaceKey));
  });

  // 关键词检索：GET /search?q=关键词&limit=8
  r.get('/search', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const q = String(req.query.q ?? '');
    const limit = Number(req.query.limit) || 8;
    res.json(store.search(a.workspaceKey, q, limit));
  });

  // 检索诊断（阶段2·§15.1「输入问题→展示各召回路线、过滤原因、候选融合、最终注入」+§9.2 覆盖状态可见）：
  //   GET /diagnose?q=问题 → 两路各命中什么/最终真注入什么/索引覆盖多少——「为什么搜到/没搜到」透明可查。
  //   诊断所见＝真注入所经（网关同一条装配，绝不另算一份）。本路由器无 GET /:id，/diagnose 路径不冲突。
  r.get('/diagnose', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const q = String(req.query.q ?? '');
    res.json(await gatewayDiagnose({ knowledge: store, vectorIndex: vec }, { account: a.username, workspaceKey: a.workspaceKey, channel: 'web' }, q));
  });

  // 一键批量导出：把当前工作区的全部知识条目导成「固定格式知识库包」（前端据此触发下载、可在别处一键导入批量安装）。
  // 本路由器无 GET /:id，/export 路径不冲突。
  r.get('/export', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.exportAll(a.workspaceKey));
  });

  // 选择性导出（模块D §6.2，与技能 §11.3 对齐）：传条目 id 列表 → 只把所选条目导成知识库包（保持列表原顺序）。
  // id 列表走 body 故用 POST；不存在的 id 静默跳过、空列表 → 空包。本路由器无 GET /:id，路径不冲突。
  r.post('/export-selected', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? (raw.filter((x) => typeof x === 'string') as string[]) : [];
    res.json(store.exportMany(a.workspaceKey, ids));
  });

  // 导入预扫描（dry-run，模块D §6.2 / 与技能 §11.4 同口径）：吃知识库包 → 只读分类（全新/相同自动略过/同标题冲突/非法），回冲突清单供前端裁决。绝不改库。
  r.post('/import/preview', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown };
    if (body.kind !== KNOWLEDGE_PKG_KIND) {
      res.status(400).json({ error: '这不是知识库包文件（格式不符），请选择由「批量导出」导出的知识库包' });
      return;
    }
    res.json(store.previewImport(a.workspaceKey, body.items));
  });

  // 一键批量导入：吃一个知识库包 → 校验是知识库包 → 批量建条目 → 对已开启向量的库逐条建索引，如实回执。
  //  · 无 resolution（旧调用）＝按「标题＋正文」去重：同标题但正文不同＝都装、连正文一字不差才跳过、不覆盖既有、无数量上限；
  //  · 带 resolution（§6.2/§11.4）＝对同标题冲突按用户裁决：覆盖(就地替换)/跳过/都留；相同自动略过。
  // 回执含旧字段(imported/skippedDup/skippedInvalid 向后兼容) + 新明细 result(新增/覆盖/跳过/都留/相同略过/非法)。
  r.post('/import', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown; resolution?: unknown };
    if (body.kind !== KNOWLEDGE_PKG_KIND) {
      res.status(400).json({ error: '这不是知识库包文件（格式不符），请选择由「批量导出」导出的知识库包' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    const detail = store.importWithResolution(a.workspaceKey, body.items, resolution);
    // 已开启语义检索的库：对新建/覆盖（正文变了）的每一条建向量（与单条新增 reindex 同口径；建索引期间置「正在建」让前端轮询出进度）。
    for (const c of detail.created) reindex(a.workspaceKey, c.id, c.content, c.title);
    const { created: _c, ...result } = detail;
    res.json({
      ok: true,
      imported: detail.added + detail.kept,
      skippedDup: detail.identicalSkipped,
      skippedInvalid: detail.invalid,
      result,
      ...store.list(a.workspaceKey),
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 模块C·共享知识库（开发文档 §5）：保留键 SHARED_KB_KEY 复用 KnowledgeStore 存储（零新表）。
  //   权限：**管理员写**（增删改/导入）、**全员只读**（查看/检索/导出）、**每用户一个订阅开关**（默认开、关掉只影响本人注入）。
  //   ★路由全部注册在 /:id、/:id/enabled 之前——「/shared…」字面前缀与单段 /:id 段数不同（或本路由器本就无 GET /:id），永不相撞。
  // ════════════════════════════════════════════════════════════════════════════

  /** 仅管理员可维护共享库（与 skills/routes.ts:95-102 同口径 a.role==='admin'）；普通用户写操作一律 403。 */
  const adminOnly = <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    const a = getAuth(res);
    if (a?.role === 'admin') {
      next();
      return;
    }
    res.status(403).json({ error: '共享知识库仅管理员可维护' });
  };

  // —— 全员只读：查看 / 检索 / 导出（读操作，普通用户也可，要 memory 权限）——
  // 列出共享库条目，并附本人订阅状态（供前端渲染「查看 + 使用开关」，普通用户隐藏所有编辑入口）。
  r.get('/shared', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ ...store.list(SHARED_KB_KEY), subscribed: store.isSharedSubscribed(a.username) });
  });
  // 共享库关键词检索（与私有库 /search 同口径，只是工作区固定为保留键）。
  r.get('/shared/search', requireAuth, perm, (req, res) => {
    const q = String(req.query.q ?? '');
    const limit = Number(req.query.limit) || 8;
    res.json(store.search(SHARED_KB_KEY, q, limit));
  });
  // 导出共享库为「固定格式知识库包」（读操作；备份/迁移；与模块D 导入流程对称）。
  r.get('/shared/export', requireAuth, perm, (_req, res) => {
    res.json(store.exportAll(SHARED_KB_KEY));
  });
  // 选择性导出共享库（模块D §6.2 对称；读操作）。
  r.post('/shared/export-selected', requireAuth, perm, (req, res) => {
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? (raw.filter((x) => typeof x === 'string') as string[]) : [];
    res.json(store.exportMany(SHARED_KB_KEY, ids));
  });

  // —— 每用户「只读订阅开关」（默认开；关掉只影响本人对话注入，绝不动共享库数据）——
  r.get('/shared/subscription', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ subscribed: store.isSharedSubscribed(a.username) });
  });
  r.post('/shared/subscription', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const on = !!(req.body as { subscribed?: unknown })?.subscribed;
    store.setSharedSubscribed(a.username, on);
    res.json({ ok: true, subscribed: store.isSharedSubscribed(a.username) });
  });

  // —— 管理员写：增 / 改 / 启停 / 删 / 批量删 / 批量导入（普通用户一律 403）——
  r.post('/shared', requireAuth, adminOnly, (req, res) => {
    const e = store.create(SHARED_KB_KEY, (req.body ?? {}) as Record<string, unknown>);
    if (!e) {
      res.status(400).json({ error: '缺少标题或正文' });
      return;
    }
    reindex(SHARED_KB_KEY, e.id, e.content, e.title); // 共享库未开向量时 reindex 安全 no-op
    res.json({ ok: true, entry: e, ...store.list(SHARED_KB_KEY) });
  });
  r.put('/shared/:id', requireAuth, adminOnly, (req, res) => {
    const e = store.update(SHARED_KB_KEY, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!e) {
      res.status(404).json({ error: '共享库条目不存在' });
      return;
    }
    reindex(SHARED_KB_KEY, e.id, e.content, e.title);
    res.json({ ok: true, entry: e, ...store.list(SHARED_KB_KEY) });
  });
  r.post('/shared/:id/enabled', requireAuth, adminOnly, (req, res) => {
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const e = store.setEnabled(SHARED_KB_KEY, req.params.id, enabled);
    if (!e) {
      res.status(404).json({ error: '共享库条目不存在' });
      return;
    }
    res.json({ ok: true, entry: e, ...store.list(SHARED_KB_KEY) });
  });
  /**
   * T174·共享库高危条目「审阅放行」（仅管理员）：allow=true → 条目重新进检索候选，但命中块/命中片段仍不注入；
   *   allow=false → 撤销放行、回到「整条不进候选」。正文一改、风险一变，放行自动失效（store 侧保证）。
   */
  r.post('/shared/:id/risk-review', requireAuth, adminOnly, (req, res) => {
    const a = getAuth(res)!;
    const allow = !!(req.body as { allow?: unknown })?.allow;
    const e = store.setRiskReview(SHARED_KB_KEY, req.params.id, allow, a.username);
    if (!e) {
      res.status(404).json({ error: '共享库条目不存在，或它并未被标为高危（无需审阅）' });
      return;
    }
    log.info(`共享库高危条目${allow ? '审阅放行' : '撤销放行'}：${e.title}（by ${a.username}）`);
    res.json({ ok: true, entry: e, ...store.list(SHARED_KB_KEY) });
  });
  r.delete('/shared/:id', requireAuth, adminOnly, async (req, res) => {
    const ok = store.remove(SHARED_KB_KEY, req.params.id);
    if (ok && vec) await vec.removeEntry(SHARED_KB_KEY, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(SHARED_KB_KEY) });
  });
  r.post('/shared/delete-many', requireAuth, adminOnly, async (req, res) => {
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
    const removed = store.removeMany(SHARED_KB_KEY, ids);
    if (vec && ids.length) await vec.removeEntries(SHARED_KB_KEY, ids);
    res.json({ ok: true, removed, ...store.list(SHARED_KB_KEY) });
  });
  // 共享库导入预扫描（开发文档 §5.4「复用模块D 统一导入流程：预览＋冲突处理」）：只读分类，绝不改库。管理员专属。
  r.post('/shared/import/preview', requireAuth, adminOnly, (req, res) => {
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown };
    if (body.kind !== KNOWLEDGE_PKG_KIND) {
      res.status(400).json({ error: '这不是知识库包文件（格式不符），请选择由「批量导出」导出的知识库包' });
      return;
    }
    res.json(store.previewImport(SHARED_KB_KEY, body.items));
  });
  // 批量导入共享库（开发文档 §5.4：复用模块D 统一导入流程，便于一次性灌入产品手册/价格政策等标准资料）。
  //  · 无 resolution＝都留（旧行为，向后兼容）；带 resolution＝同标题冲突按裁决 覆盖/跳过/都留；相同自动略过。
  r.post('/shared/import', requireAuth, adminOnly, (req, res) => {
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown; resolution?: unknown };
    if (body.kind !== KNOWLEDGE_PKG_KIND) {
      res.status(400).json({ error: '这不是知识库包文件（格式不符），请选择由「批量导出」导出的知识库包' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    const detail = store.importWithResolution(SHARED_KB_KEY, body.items, resolution);
    for (const c of detail.created) reindex(SHARED_KB_KEY, c.id, c.content, c.title);
    const { created: _c, ...result } = detail;
    res.json({
      ok: true,
      imported: detail.added + detail.kept,
      skippedDup: detail.identicalSkipped,
      skippedInvalid: detail.invalid,
      result,
      ...store.list(SHARED_KB_KEY),
    });
  });

  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const e = store.create(a.workspaceKey, (req.body ?? {}) as Record<string, unknown>);
    if (!e) {
      res.status(400).json({ error: '缺少标题或正文（或条目数已达上限）' });
      return;
    }
    reindex(a.workspaceKey, e.id, e.content, e.title);
    res.json({ ok: true, entry: e, ...store.list(a.workspaceKey) });
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const e = store.update(a.workspaceKey, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!e) {
      res.status(404).json({ error: '知识条目不存在' });
      return;
    }
    reindex(a.workspaceKey, e.id, e.content, e.title);
    res.json({ ok: true, entry: e, ...store.list(a.workspaceKey) });
  });

  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const e = store.setEnabled(a.workspaceKey, req.params.id, enabled);
    if (!e) {
      res.status(404).json({ error: '知识条目不存在' });
      return;
    }
    res.json({ ok: true, entry: e, ...store.list(a.workspaceKey) });
  });

  r.delete('/:id', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.workspaceKey, req.params.id);
    if (ok && vec) await vec.removeEntry(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.workspaceKey) });
  });

  // 批量删除（一次落盘）：用于一键清理同来源/选中的一批条目（如文件夹整理早期产生的碎条目）。
  r.post('/delete-many', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
    const removed = store.removeMany(a.workspaceKey, ids);
    if (vec && ids.length) await vec.removeEntries(a.workspaceKey, ids);
    res.json({ ok: true, removed, ...store.list(a.workspaceKey) });
  });

  // —— 向量（语义）检索（用户 2026-06-13）——

  /**
   * 状态：是否开启、模型状态(未启用/下载中/就绪/出错)、已建块数、是否正在建索引。供前端轮询显示。
   * embedding（用户 2026-07-03·向量模型可切换）＝当前嵌入源（mode: local/remote + 模型名）与换源重建进度：
   * stale＝旧向量与当前所选模型不一致、rebuilding＝正在用块原文重建。**轮询本身就顺手踢重建**（kick=true，
   * 内部有并发去重+失败冷却）——用户在面板切了模型，看着状态页就能等到"重建完成"，不用任何额外操作。
   */
  r.get('/vector/status', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res)!;
    const emb = vec ? vec.embeddingInfo(a.workspaceKey) : { mode: 'local' as const, model: 'bge-small-zh' };
    const enabled = store.isVectorEnabled(a.workspaceKey);
    // 2026-10-18（真机量到）：语义检索**关着**的时候，光轮询状态也会经 run() 起工作线程、把嵌入模型整个加载进来
    //   （实测常驻从 ~340MB 冲到 1070MB），等于「关了还占着」——空闲收线也就白做。关着就只回静态状态，
    //   既不起线程也不读向量（关了本来就会清向量，chunks 恒为 0，如实回 0）。
    const rec = vec && enabled ? await vec.reconcile(a.workspaceKey, true) : { stale: false, rebuilding: false, failed: false };
    const chunks = vec && enabled ? await vec.chunkCount(a.workspaceKey) : 0;
    const building = isBuilding(a.workspaceKey);
    const prog = fullBuildProgress.get(a.workspaceKey); // 整库建索引进度（有才带·面板显示「已处理 X / 共 Y 条」）
    // 整库建索引失败（如所选云端向量模型算不出向量）、此刻确无向量、也不在建 → 如实标记 failed（面板显示
    //   「算不出向量·已回退关键词」而非永停哑状态「已建 0 块」）；并在失败冷却期满后顺手自动重试（偶发不通会自愈，
    //   模型根本不产文本向量则持续回退关键词、功能不受影响）。已建起向量(chunks>0)＝失败态早翻篇，清掉旧标记。
    let failed = rec.failed;
    let failedReason = '';
    if (chunks > 0) {
      fullBuildFailed.delete(a.workspaceKey);
      lastFullBuildError.delete(a.workspaceKey);
    } else if (enabled && !building && fullBuildFailed.has(a.workspaceKey)) {
      failed = true;
      failedReason = lastFullBuildError.get(a.workspaceKey) || '';
      if (Date.now() - (lastFullBuildFailAt.get(a.workspaceKey) || 0) >= FULL_BUILD_RETRY_COOLDOWN_MS)
        kickFullBuild(a.workspaceKey);
    }
    // T117：云端嵌入源的健康快照（内部字段 until → 出口改名 cooldownUntil，别让内部字段名漏到 API）。
    const h = emb.mode === 'remote' && emb.sig ? embedHealthOf(emb.sig) : null;
    const embedHealth = h ? { ok: h.ok, reason: h.reason, cooldownUntil: h.until } : null;
    res.json({
      available: !!vec,
      enabled,
      chunks,
      building,
      ...(prog && prog.total > 0 ? { buildProgress: { done: prog.done, total: prog.total } } : {}),
      // 云端嵌入模式下本地模型本来就不用加载：状态回 ready（"无需下载、即用即调"），真实连通性看重建/建索引结果。
      model: emb.mode === 'remote' ? { status: 'ready', error: '' } : vec ? await vec.status() : { status: 'idle', error: '' },
      // failedReason＝云端真实原因（有才带，绝不含密钥）：面板据此如实点破「云端返回：xxx」，不再笼统一句「算不出向量」。
      //   ★sig 是内部键、不出口（面板只需要 mode/model 与下面这份健康）。
      embedding: { mode: emb.mode, model: emb.model, ...rec, failed, ...(failedReason ? { failedReason } : {}) },
      // T174·诊断：本进程启动以来「共享库高危剔除」的累计次数（**进程级、非本工作区专属**；重启归零）。
      riskExcluded: riskExcludedCount(),
      // T117：云端嵌入源健康（永久错的**云端原话** + 冷却到点）——模型名写错这类事 60 秒内就出现在面板上，
      //   修好自动消失，不用重启、不用点任何按钮。本地嵌入无从「失效」，不带这个字段＝面板天然不显示。
      ...(embedHealth ? { embedHealth } : {}),
    });
  });

  /** 开启：置标志 → 预热模型(首次下载约100MB) → 后台把该用户所有条目建向量。立即返回，前端轮询 status。 */
  r.post('/vector/enable', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!vec) {
      res.status(400).json({ error: '向量检索当前不可用' });
      return;
    }
    store.setVectorEnabled(a.workspaceKey, true);
    kickFullBuild(a.workspaceKey); // 整库建索引（预热+逐条建）：与「失败冷却后自动重试」共用一处
    res.json({ ok: true, building: true });
  });

  /** 关闭：清标志 + 清向量（回退关键词检索）。 */
  r.post('/vector/disable', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    store.setVectorEnabled(a.workspaceKey, false);
    if (vec) void vec.clear(a.workspaceKey).catch((e) => log.warn(`清向量失败：${(e as Error).message}`));
    res.json({ ok: true });
  });

  return r;
}
