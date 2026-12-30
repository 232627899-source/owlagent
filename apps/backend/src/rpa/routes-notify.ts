/**
 * RPA 通知与周报族路由（2026-08-25 从 rpa/routes.ts 等价拆出·模板/录制族同款「原位挂载」先例）：
 * 五端点——操作审计只读查询（最近 30 条·仅管理员）/模板热度统计（审计账真算·按可见性过滤）/
 * 运行结果通知设置读写（默认关·按工作区隔离）/周报预览/周报发送（先开好渠道·没投递器如实说）。
 * 端点函数体逐字节未动；执行入口 run/runEngine/TEAM_TPL_WS 与投递器由主路由工厂注入（dataRoot 本厂自算）。
 * 刻意留下不迁：notifyRunResult/maybeChainRun 两个运行收尾助手（运行族在用·与通知端点非同族）。
 */
import { Router, type RequestHandler, type Response } from 'express';
import { requireAuth, getAuth } from '../auth/middleware.js';
import { loadNotifySettings, saveNotifySettings, NOTIFY_CHANNELS, type RpaDeliver, type RpaNotifySettings } from './notify.js';
import { buildWeeklyText, type WeeklyStats } from './weekly.js';
import { listRpaAudit, templateHeatFromAudit } from './audit.js';
import { rpaDataRoot } from './data-root.js';

/** 主路由工厂注入的闭包面（与 rpa/routes.ts 内同名件一一对应）。 */
export interface RpaNotifyDeps {
  perm: RequestHandler;
  run(res: Response, sub: string, payload: unknown, timeoutMs?: number): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  runEngine(sub: string, payload: unknown, timeoutMs?: number, onLine?: (line: string) => void, trackKey?: string, ws?: string): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  TEAM_TPL_WS: string;
  deliver?: RpaDeliver;
}

/** 通知与周报族子路由（主路由原位挂载·两段端点一次挂）。 */
export function createRpaNotifyRouter(deps: RpaNotifyDeps): Router {
  const { perm, run, runEngine, TEAM_TPL_WS, deliver } = deps;
  const r = Router();
  const dataRoot = rpaDataRoot();

  r.get('/audit', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    if (a.role !== 'admin') { res.status(403).json({ error: '操作记录仅管理员可见' }); return; }
    res.json({ entries: listRpaAudit(dataRoot, 30) });
  });

  // ── 模板热度（2026-08-18）：从审计账真算每个模板被实例化多少次（概览「模板热度」小卡·TOP5）──
  //    纯只读小口；一条实例化记录都没有就返回空列表（前端整块不显示·绝不编造）。
  //    kind：builtin＝内置模板 / custom＝团队模板 / gone＝模板已删（次数照实列·不带徽标）。
  r.get('/template-stats', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res);
    const heat = templateHeatFromAudit(listRpaAudit(dataRoot, 1_000_000));
    if (!heat.length) { res.json({ top: [] }); return; }
    // 全量模板（含仅管理员可见的）——普通用户的热度行在下面按可见性过滤（admin 模板整行不出现）。
    const t = await runEngine('templates', { admin: true }, undefined, undefined, undefined, TEAM_TPL_WS);
    const list = (t.ok && Array.isArray(t.data) ? (t.data as Array<{ name?: string; custom?: boolean; visibility?: string }>) : []);
    res.json({
      top: heat
        .filter((h) => a?.role === 'admin' || list.find((x) => x?.name === h.name && x.custom)?.visibility !== 'admin')
        .map((h) => {
          const m = list.find((x) => x?.name === h.name);
          return { ...h, kind: m ? (m.custom ? 'custom' : 'builtin') : 'gone' };
        }),
    });
  });

  r.get('/notify-settings', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res);
    res.json(loadNotifySettings(dataRoot, a?.workspaceKey || ''));
  });
  r.put('/notify-settings', requireAuth, perm, async (req, res) => {
    const a = getAuth(res);
    const b = (req.body || {}) as Partial<RpaNotifySettings>;
    const s: RpaNotifySettings = {
      enabled: !!b.enabled,
      channel: (NOTIFY_CHANNELS as readonly string[]).includes(String(b.channel)) ? String(b.channel) : '',
      onSuccess: !!b.onSuccess,
    };
    if (s.enabled && !s.channel) {
      res.status(400).json({ error: '开启运行通知前先选一个通知渠道' });
      return;
    }
    try {
      saveNotifySettings(dataRoot, a?.workspaceKey || '', s);
      res.json({ ok: true, settings: s });
    } catch (e) {
      res.status(500).json({ error: '通知设置保存失败：' + (e as Error).message });
    }
  });


  // ── 使用周报（2026-08-18）：上周运行账真计量汇总。定时子系统没有系统级任务注册先例（jobs 全是用户面板
  //    里建的任务），按预案降级为面板「一键生成上周简报」按钮——绝不硬造伪系统任务。发送走通知同一条投递器。──
  r.get('/weekly-report', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const result = await run(res, 'weekly-stats', {});
    if (!result.ok) { res.status(400).json({ error: result.error || '统计失败' }); return; }
    res.json({ report: buildWeeklyText(result.data as WeeklyStats), stats: result.data });
  });
  r.post('/weekly-report/send', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const s = loadNotifySettings(dataRoot, a.workspaceKey || '');
    if (!s.enabled || !s.channel) {
      res.status(400).json({ error: '先在顶栏「通知」里开启并选好渠道，再来发周报' });
      return;
    }
    const statsRes = await run(res, 'weekly-stats', {});
    if (!statsRes.ok) { res.status(400).json({ error: statsRes.error || '统计失败' }); return; }
    const text = buildWeeklyText(statsRes.data as WeeklyStats);
    if (!deliver) { res.json({ ok: true, sent: false, channel: s.channel, error: '当前环境没有投递器' }); return; }
    try {
      const r = await deliver(s.channel, a.username, text, undefined, a.profileDir);
      res.json({ ok: true, sent: !!r.ok, channel: s.channel, error: r.ok ? undefined : r.error || '发送失败' });
    } catch (e) {
      res.json({ ok: true, sent: false, channel: s.channel, error: (e as Error).message });
    }
  });


  return r;
}
