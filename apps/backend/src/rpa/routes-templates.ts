/**
 * RPA 模板族路由（2026-08-25 从 rpa/routes.ts 等价拆出·媒体加工族 media-routes 同款「原位挂载」先例）：
 * 团队模板库六端点——列表/取详情/实例化（审计落账·模板热度真账数据源）、一键存为模板（凭据默认值绝不进模板·
 * 可见性 all/admin·普通用户设 admin 如实 400 指路）、改可见性（仅管理员）、删除（仅管理员）。
 * 端点函数体逐字节未动；执行入口/审计/错误映射由主路由工厂以闭包注入（工作区隔离与 team 库口径不变）；
 * 主路由在族原位置 r.use('/') 挂载，注册顺序一字不差。
 */
import { Router, type RequestHandler, type Response } from 'express';
import { requireAuth, getAuth } from '../auth/middleware.js';

/** 主路由工厂注入的闭包面（与 rpa/routes.ts 内同名闭包一一对应）。 */
export interface RpaTemplatesDeps {
  perm: RequestHandler;
  run(res: Response, sub: string, payload: unknown, timeoutMs?: number, onLine?: (line: string) => void, trackKey?: string): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  runTpl(res: Response, sub: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  audit(res: Response, action: string, flow: string, summary: string, flowObj?: unknown): void;
  tplErrorStatus(code: number, error?: string): number;
}

/**
 * T163 凭据脱敏元信息的「摘出来当兄弟字段」唯一真源（导出端点与存模板端点共用）。
 * 引擎侧 store.redact_credentials 把明文口令改写成 ${凭据N} 并成对补上 credential 变量声明，
 * 把改了哪几步记在 `_redacted` 里。这条元信息**绝不能留在 .owlflow 文件里**（那是给对方导入的流程本身，
 * 多一个下划线字段既没用又会随文件外传），所以在这里摘成回执的兄弟字段 `redacted`，只供前端提示
 *「这几步的明文口令已换成凭据变量，对方导入后填一次即可跑」。
 * 放在模板族文件里是因为主路由 rpa/routes.ts 已贴着热点行数封顶（942 行），一行都加不得。
 */
export function splitRedacted(data: unknown): { owlflow: Record<string, unknown>; redacted: unknown[] } {
  const owl = { ...(data as Record<string, unknown>) };
  const red = owl._redacted;
  delete owl._redacted;
  return { owlflow: owl, redacted: Array.isArray(red) ? red : [] };
}

/** 模板族子路由（主路由原位挂载）。 */
export function createRpaTemplatesRouter(deps: RpaTemplatesDeps): Router {
  const { perm, run, runTpl, audit, tplErrorStatus } = deps;
  const r = Router();


  // ── 流程模板（WP6：内置高频场景·一键实例化成草稿）──
  // 2026-08-19 起自定义模板走 team 库（runTpl）：普通用户看不到「仅管理员可见」的模板（整条不出现）。
  r.get('/templates', requireAuth, perm, async (_req, res) => {
    const result = await runTpl(res, 'templates', {});
    res.json(result.ok ? { templates: result.data } : { templates: [], error: result.error });
  });

  r.get('/templates/:id', requireAuth, perm, async (req, res) => {
    const result = await runTpl(res, 'templates', { id: req.params.id });
    if (result.ok && result.data) {
      res.json({ template: result.data });
    } else if (!result.ok) {
      res.status(tplErrorStatus(400, result.error)).json({ error: result.error });
    } else {
      res.status(404).json({ error: '模板不存在' });
    }
  });

  r.post('/templates/:id/instantiate', requireAuth, perm, async (req, res) => {
    const a = getAuth(res);
    const body = req.body as { variables?: Record<string, unknown>; name_suffix?: string };
    // 注意：走 run()（请求者自己的工作区）——引擎读模板固定用团队库（tpl_ws），实例化出的流程落自己家。
    const result = await run(res, 'instantiate', {
      id: req.params.id,
      variables: body?.variables || {},
      name_suffix: String(body?.name_suffix || ''),
      admin: a?.role === 'admin',
    });
    if (result.ok) {
      // 审计落账（2026-08-18·模板热度数据源）：对象记**模板名**（去掉实例化时拼上的后缀），
      // 概览「模板热度」就按这条真账数每个模板被用了几次——不另造计数文件、不重复落账。
      const suffix = String(body?.name_suffix || '');
      const flowName = String((result.data as { name?: string }).name || '');
      const tplName = suffix && flowName.endsWith(suffix) ? flowName.slice(0, -suffix.length) : flowName;
      const steps = ((result.data as { steps?: unknown[] })?.steps || []).length;
      audit(res, 'instantiate', tplName, `从模板创建草稿（${steps} 步）`, result.data);
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(tplErrorStatus(400, result.error)).json({ error: result.error });
    }
  });

  // ── 一键存为模板（2026-08-18·团队模板）：流程卡⋯菜单「存为模板」→ 进「从模板创建」列表 ──
  //    引擎侧凭据型变量 default 绝不进模板（防密码在模板库里沉淀）；与 .owlflow.json 导出互补（导出发外人、模板留团队）。
  //    可见性（2026-08-19）：默认全员可见（普通用户不给选·传了 admin 如实 400 指路）；管理员可勾「仅管理员可见」。
  r.post('/flows/:id/save-template', requireAuth, perm, async (req, res) => {
    const a = getAuth(res);
    const body = req.body as { visibility?: string };
    const visibility = String(body?.visibility || 'all');
    if (visibility !== 'all' && visibility !== 'admin') {
      res.status(400).json({ error: '模板可见性只能是 all（全员可见）或 admin（仅管理员可见）' });
      return;
    }
    if (visibility === 'admin' && a?.role !== 'admin') {
      res.status(400).json({ error: '仅管理员可设「仅管理员可见」——去掉该选项即可存成全员可见模板' });
      return;
    }
    const result = await run(res, 'save-template', { id: req.params.id, visibility, admin: a?.role === 'admin' });
    if (result.ok) {
      audit(res, 'save-template', String((result.data as { name?: string }).name || req.params.id),
        `存为团队模板（凭据默认值绝不进模板${visibility === 'admin' ? '·仅管理员可见' : ''}）`);
      // T163：明文口令在引擎侧已换成凭据变量（模板文件里不含 redacted，只有回执带），透传给前端提示
      const tpl = result.data as { redacted?: unknown[] };
      res.json({ ok: true, template: tpl, redacted: Array.isArray(tpl?.redacted) ? tpl.redacted : [] });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // ── 改模板可见性（2026-08-19·管理员专用）：模板卡一键切全员↔仅管理员；普通用户 403。──
  r.put('/templates/:id/visibility', requireAuth, perm, async (req, res) => {
    const a = getAuth(res);
    if (a?.role !== 'admin') { res.status(403).json({ error: '改模板可见性仅管理员可操作' }); return; }
    const visibility = String((req.body as { visibility?: string })?.visibility || '');
    if (visibility !== 'all' && visibility !== 'admin') {
      res.status(400).json({ error: '模板可见性只能是 all（全员可见）或 admin（仅管理员可见）' });
      return;
    }
    const result = await runTpl(res, 'set-template-visibility', { id: req.params.id, visibility });
    if (result.ok) {
      audit(res, 'set-visibility', String((result.data as { name?: string }).name || req.params.id),
        `可见性改为${visibility === 'admin' ? '仅管理员' : '全员'}可见`);
      res.json({ ok: true, template: result.data });
    } else {
      res.status(tplErrorStatus(400, result.error)).json({ error: result.error });
    }
  });

  // 删模板只删模板、绝不动原流程；只许删自定义模板（内置不在工作区库里，引擎侧拒）。
  r.delete('/templates/:id', requireAuth, perm, async (req, res) => {
    const result = await runTpl(res, 'delete-template', { id: req.params.id });
    res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true, ...(result.data as Record<string, unknown>) } : { ok: false, error: result.error });
  });


  return r;
}
