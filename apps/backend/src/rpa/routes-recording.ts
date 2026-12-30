/**
 * RPA 录制族路由（2026-08-25 从 rpa/routes.ts 等价拆出·模板族同款「原位挂载」先例）：
 * 桌面录制七端点——start（引擎 record-loop 独立子进程常驻捕获·BUG-26 局部护栏 spawn 失败不顶垮后端）/status/
 * stop（落 STOP 旗标等自退·超时逐级强制）/preview/recommend-locator（AI 认元素·认不出如实 ok:false）/
 * convert-latest（预览剔除后的权威事件集→草稿→过 DSL 校验落库）/recordings/convert（事件→DSL 草稿）。
 * 端点函数体逐字节未动（recordChild 驻厂内闭包·与原件同一生死）；执行入口与能力负载件由主路由工厂注入。
 * ★资源清单：本文件持 1 个 spawn（record-loop 常驻子进程）——门禁 REGISTRY 已登记（拆分必登记·防计时器/子进程暗增）。
 */
import { Router, type RequestHandler, type Response } from 'express';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuth, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import { engineSpawnConfig } from '../core/engine-run.js';
import { enterBackground } from '../runtime/inflight.js';
import { rpaDataRoot } from './data-root.js';
import { stopChildGently } from './stop-child.js';

/** 主路由工厂注入的闭包面（与 rpa/routes.ts 内同名闭包一一对应）。 */
export interface RpaRecordingDeps {
  perm: RequestHandler;
  run(res: Response, sub: string, payload: unknown, timeoutMs?: number): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  buildCapabilityPayload(
    a: { username: string; workspaceKey: string; role: string; profileDir: string; permissions?: Record<string, boolean | undefined> },
    bigdataCtx: unknown,
    rpaGrant?: { caps: Record<string, boolean> },
  ): Record<string, unknown>;
  resolveBigdata(username: string): { base: string; appId: string; secret: string; cacheFile?: string; username?: string } | undefined;
}

/** 前端报上来的停止按钮信息，只收认得的字段；没给就是空对象（引擎那边就一条都不去掉）。 */
export function stopButtonInfo(body: unknown): { title?: string; x?: number; y?: number; dpr?: number } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return { title: typeof b.title === 'string' ? b.title.slice(0, 200) : undefined, x: num(b.x), y: num(b.y), dpr: num(b.dpr) };
}

/** 录制族子路由（主路由原位挂载）。 */
export function createRpaRecordingRouter(deps: RpaRecordingDeps): Router {
  const { perm, run, buildCapabilityPayload, resolveBigdata } = deps;
  const r = Router();

  // ── 桌面录制（用户 2026-08-17 第二十轮·WP5 接面：录人员操作→生成流程草稿）──
  // 架构：引擎 record-loop 独立子进程常驻捕获（Windows / X11 轮询，macOS 用系统的只读事件监听），事件落 <数据根>/rpa/recording/events.jsonl；
  //       stop 落 STOP 旗标即退；convert 读事件走 recorder 去噪+定位器+质量评分出草稿。
  let recordChild: ReturnType<typeof spawn> | null = null;
  // 录制要先异步检查权限。点停止时撤销这次检查，过期结果不能启动设备。
  let pendingStart: symbol | null = null;

  // 桌面能力现状（缺哪项权限、当前会话支不支持、去哪开）。只查询，不会弹系统授权窗。
  r.get('/desktop-status', requireAuth, perm, async (_req, res) => {
    if (isPublicMode()) { res.status(400).json({ ok: false, error: '云端模式没有本机桌面，录制和桌面步骤请在本机版上用。' }); return; }
    const result = await run(res, 'desktop-status', {});
    if (result.ok) res.json({ ok: true, status: result.data });
    else res.status(500).json({ ok: false, error: result.error });
  });
  // 用户点了「去授权」：让系统弹出授权提示并打开对应的设置页（只有 macOS 有这一步；只在用户自己的电脑上有意义）
  r.post('/desktop-status/request', requireAuth, perm, async (req, res) => {
    if (isPublicMode()) { res.status(400).json({ ok: false, error: '云端模式没有本机桌面，不需要授权。' }); return; }
    const result = await run(res, 'desktop-status', { request: String((req.body as { permission?: string })?.permission || '') });
    if (result.ok) res.json(result.data as Record<string, unknown>);
    else res.status(500).json({ ok: false, error: result.error });
  });

  r.post('/recording/start', requireAuth, perm, async (_req, res) => {
    if (recordChild || pendingStart) { res.status(409).json({ error: '已经在录制或正在启动录制' }); return; }
    const ticket = Symbol();
    pendingStart = ticket;
    try {
      const st = await run(res, 'desktop-status', {});
      if (res.destroyed) return;
      if (pendingStart !== ticket) { res.status(409).json({ error: '这次录制已经取消' }); return; }
      const rec = (st.data as { ready?: { record?: { ok?: boolean; reason?: string } } } | undefined)?.ready?.record;
      if (!st.ok || !rec?.ok) {
        res.status(400).json({ error: rec?.reason || st.error || '无法确认桌面录制权限，请检查后重试', status: st.data });
        return;
      }
      const { engineDir, py, childEnv } = engineSpawnConfig();
      // 只在创建进程之前清理旧标记。启动中点停止写下的新标记由引擎保留。
      fs.rmSync(path.join(rpaDataRoot(), 'rpa', 'recording', 'STOP'), { force: true });
      const child = spawn(py, ['-m', 'owlagent_engine.cli', 'rpa', 'record-loop'], {
        cwd: engineDir, env: { ...childEnv, OWLAGENT_RECORD_LINK: '1' }, windowsHide: true, detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      recordChild = child;
      const leave = enterBackground();
      const done = () => {
        if (recordChild === child) recordChild = null;
        leave();
      };
      child.once('close', done);
      child.on('error', () => { if (!child.pid) done(); });
      // 写端随本后端退出而关闭，即使来不及落停止标记，录制进程也能发现断开。
      child.stdin.on('error', () => child.stdin.destroy());
      child.unref();
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: '录制进程启动失败：' + (e as Error).message });
    } finally {
      if (pendingStart === ticket) pendingStart = null;
    }
  });

  r.get('/recording/status', requireAuth, perm, async (_req, res) => {
    const result = await run(res, 'record-status', {});
    const d = result.data as { events?: number; error?: string } | undefined;
    res.json({ recording: !!recordChild, events: d?.events || 0, ...(d?.error ? { error: d.error } : {}) });
  });

  r.post('/recording/stop', requireAuth, perm, async (req, res) => {
    pendingStart = null;
    const child = recordChild;
    let flagError = '';
    try {
      const dir = path.join(rpaDataRoot(), 'rpa', 'recording'); // 必须是引擎看的那个目录，见 data-root.ts
      fs.mkdirSync(dir, { recursive: true }); // 第一次录、引擎还没建好目录就点了停止：先建出来，旗才落得下去
      // 旗里带上「停止按钮」的位置和网页标题：引擎据此去掉最后点停止的那一下（不是用户要录的操作）
      fs.writeFileSync(path.join(dir, 'STOP'), JSON.stringify(stopButtonInfo(req.body)), 'utf8');
    } catch (e) {
      flagError = (e as Error).message;
    }
    // 旗落没落成都必须把录制进程停掉：它在记录用户的点击和按键，绝不能界面显示停了、后台还在录。
    // 落了旗就多等一会儿让它把最后一段打字写完；没落成就直接结束。
    if (child) {
      const stopped = await stopChildGently(child, flagError ? 0 : 5000);
      if (recordChild === child) {
        if (!stopped) { res.status(500).json({ error: '未确认录制已停止，请重试停止录制' }); return; }
        recordChild = null;
      }
    }
    if (flagError) res.status(500).json({ error: '录制已停止，但最后一小段可能没有保存：' + flagError });
    else res.json({ ok: true });
  });

  r.post('/recording/preview', requireAuth, perm, async (_req, res) => {
    const result = await run(res, 'record-status', { preview: true });
    const d = result.data as { preview?: unknown[]; error?: string; stop_click_removed?: boolean } | undefined;
    const error = result.error || d?.error; // 读不出来（result.error）和录的时候就没录成（d.error），都要说原因
    res.json({ ok: result.ok, preview: d?.preview || [], ...(error ? { error } : {}), ...(d?.stop_click_removed ? { stopClickRemoved: true } : {}) });
  });

  // 视觉定位推荐（2026-08-17 立项最后一块）：录制预览里对某条事件「AI 认元素」——
  //   留证截图 → 用户当前对话模型（识图）→ 推荐最稳定位文字。认不出如实 ok:false，绝不编造定位器。
  r.post('/recording/recommend-locator', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const body = req.body as { event?: Record<string, unknown>; shot?: string };
    if (!body?.event || typeof body.event !== 'object') {
      res.status(400).json({ error: '必须带录制事件（event）' });
      return;
    }
    const payload = {
      event: body.event,
      shot: String(body.shot || ''),
      ...buildCapabilityPayload(a, resolveBigdata(a.username)),
    };
    const result = await run(res, 'recommend-locator', payload, 120_000);
    if (!result.ok) { res.status(400).json({ error: result.error }); return; }
    res.json(result.data as Record<string, unknown>);
  });

  r.post('/recording/convert-latest', requireAuth, perm, async (req, res) => {
    const body = req.body as { name?: string; events?: unknown[] };
    const name = String(body?.name || '录制的流程');
    const payload: Record<string, unknown> = { name };
    if (Array.isArray(body?.events) && body.events.length) payload.events = body.events; // 预览剔除后的权威事件集
    const result = await run(res, 'record-convert', payload);
    if (!result.ok) { res.status(400).json({ error: result.error }); return; }
    // 草稿直接落库成流程（过 DSL 校验）
    const created = await run(res, 'create', result.data);
    if (created.ok) res.json({ ok: true, flow: created.data });
    else res.status(400).json({ error: created.error || '草稿校验未过' });
  });

  // ── 录制（事件→DSL 草稿） ──
  r.post('/recordings/convert', requireAuth, perm, async (req, res) => {
    const events = (req.body as { events?: unknown[] })?.events;
    if (!Array.isArray(events) || !events.length) {
      res.status(400).json({ error: '必须提供录制事件列表' });
      return;
    }
    const name = String((req.body as { name?: string })?.name || '录制的流程');
    const result = await run(res, 'recording', { events, name });
    if (result.ok) {
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  return r;
}
