import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { duplicateJobNotice, type JobsStore } from './store.js'; // T142：查重回执文案与查重同处
import type { JobScheduler } from './scheduler.js';
import type { PendingDeliveryStore, PendingItem, PendingArchivedItem } from './pending-delivery.js';
import { pendingItemId } from './pending-delivery.js';
import { cronMatches } from './cron.js';

/**
 * 定时任务管理（05 篇模块 8 / 权限 jobs；公开模式默认关）：
 * 创建/编辑/删除/暂停恢复定时任务，查看下次运行、上次状态、运行历史（可批注/删除归档），**立即运行一次**。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色一套独立定时任务；默认角色＝既有数据。
 * 任务存储/调度/执行子系统对"键"无感（透传该工作区键，执行器据此取该角色的模型/记忆）。
 * 到点触发由调度器负责；本路由管管理面 + 手动"立即运行"。
 */
export function createJobsRouter(jobs: JobsStore, scheduler: JobScheduler, pending?: PendingDeliveryStore): Router {
  const r = Router();
  const perm = requirePermission('jobs');

  // 列出当前用户的全部任务。
  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ jobs: jobs.list(a.workspaceKey) });
  });

  // 新建任务（name + prompt 必填）。
  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // 面板手建的任务没有"发起对话"（originConvId 空）：产出去向＝新建对话窗口时，到点在**这个工作区**开新对话、
    //   用**这个用户的媒体目录**落图（前端表单里那几个 origin* 一律不采信，只认服务端身份，防越权投递到别人对话）。
    const body = { ...((req.body ?? {}) as Record<string, unknown>) };
    delete body.originConvId;
    body.originWorkspaceKey = a.workspaceKey;
    body.originProfileDir = a.profileDir || a.username;
    // ★T142 登记查重：同工作区已有「同一件事」→ 不重复登记、原样返回既有那条并如实说一句。
    //   force=true＝用户在面板点了「仍要再建一条」→ 照建不误（强制路径永远留着，能力一分不减）。
    const force = (req.body as { force?: unknown })?.force === true;
    const { job, existing, similar } = jobs.createDeduped(a.workspaceKey, body, { force });
    if (!job) {
      res.status(400).json({ error: '缺少任务名称或要做的事（或任务数已达上限）' });
      return;
    }
    if (existing) {
      res.json({
        ok: true,
        job,
        existing: true,
        message: duplicateJobNotice(existing) + '。要改去向或时间就编辑它；确实要再加一条，点「仍要再建一条」。',
      });
      return;
    }
    // 「相近但不同」（一方指令包含另一方）只提示一句，**照常创建**——绝不因为像就把新任务吞掉。
    // ★frontend-u-01：新建后当场重算 nextRun——面板紧跟着的刷新就要看到「下次运行」（原先要等下个调度 tick，最长一分钟恒空）。
    scheduler.refreshNextRunFor(a.workspaceKey, job.id);
    res.json({ ok: true, job: jobs.get(a.workspaceKey, job.id) || job, ...(similar ? { similar: similar.name } : {}) });
  });

  // RPA 运行日历（2026-08-18·只读预览）：某月每天有哪些「定时跑 RPA 流程」的任务、各几点跑。
  // 数据完全来自既有定时任务子系统（面板「定时执行」挂进来的 job·prompt 带 rpa_run_flow）；
  // cron 匹配复用同一份 jobs/cron（北京时间口径）——绝不在日历里另造一套调度，改期请去定时任务面板。
  r.get('/rpa-calendar', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const y = Number((req.query as { year?: string }).year) || new Date(Date.now() + 8 * 3600_000).getUTCFullYear();
    const m0 = Number((req.query as { month?: string }).month); // 1-12；缺省＝北京时间当月
    const mo = (m0 >= 1 && m0 <= 12 ? m0 : new Date(Date.now() + 8 * 3600_000).getUTCMonth() + 1) - 1;
    const daysInMonth = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    const rpaJobs = (jobs.list(a.workspaceKey) || []).filter((j) => {
      if (j.enabled === false || j.completedAt) return false;
      return String(j.prompt || '').includes('rpa_run_flow');
    });
    const days: Array<{ date: string; items: Array<{ jobId: string; name: string; flowName: string; flowId: string; time: string }> }> = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const items: Array<{ jobId: string; name: string; flowName: string; flowId: string; time: string }> = [];
      for (const j of rpaJobs) {
        const prompt = String(j.prompt || '');
        const fname = /流程「(.+?)」/.exec(prompt)?.[1] || j.name || '';
        const fid = /流程 id：([^\s）]+)/.exec(prompt)?.[1] || '';
        // 一次性任务（runAt）：落在这一天就记
        if (typeof j.runAt === 'number') {
          const cst = new Date(j.runAt + 8 * 3600_000);
          if (cst.getUTCFullYear() === y && cst.getUTCMonth() === mo && cst.getUTCDate() === d) {
            items.push({ jobId: j.id, name: j.name, flowName: fname, flowId: fid, time: `${String(cst.getUTCHours()).padStart(2, '0')}:${String(cst.getUTCMinutes()).padStart(2, '0')}` });
          }
        }
        // 周期任务（cron）：逐分钟匹配这一天的到点时刻（北京时间口径·与调度器同一份 cronMatches）
        if (j.schedule && j.schedule !== '* * * * *') {
          const times: string[] = [];
          for (let h = 0; h < 24; h++) {
            for (let mi = 0; mi < 60; mi++) {
              const t = new Date(Date.UTC(y, mo, d, h, mi) - 8 * 3600_000);
              if (cronMatches(j.schedule, t)) times.push(`${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`);
            }
          }
          for (const tm of times.slice(0, 24)) items.push({ jobId: j.id, name: j.name, flowName: fname, flowId: fid, time: tm });
        }
      }
      if (items.length) days.push({ date: `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`, items });
    }
    res.json({ month: `${y}-${String(mo + 1).padStart(2, '0')}`, days });
  });

  // ★T141 待补发队列（按当前工作区键）：排队中 + 归档（**归档带正文全文**——面板要能读回原文、能一键重新补发）。
  //   队列项只给 preview（省流），归档项给全文：归档是「过期/超次数/被折叠/被清除」的去处，用户要能在这儿把原文找回来。
  //   路由顺序要紧：'/pending' 必须注册在 '/:id' 之前，否则被 :id 吞掉。
  r.get('/pending', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!pending) {
      res.json({ queues: [], archived: [], total: 0, archivedCount: 0 });
      return;
    }
    const brief = (it: PendingItem): Record<string, unknown> => ({
      id: pendingItemId(it), name: it.name, kind: it.kind, at: it.at, expiresAt: it.expiresAt,
      attempts: it.attempts || 0, lastError: it.lastError,
      preview: (it.text || '').slice(0, 120), fileCount: it.files?.length || 0,
    });
    const queues = pending.listAll()
      .filter((q) => q.username === a.workspaceKey)
      .map((q) => ({
        platform: q.platform,
        count: q.items.length,
        oldestAt: q.items.reduce((m, it) => (m ? Math.min(m, it.at) : it.at), 0),
        items: q.items.map(brief),
      }));
    const archived = pending.listArchived(a.workspaceKey).map((it: PendingArchivedItem) => ({
      ...brief(it), platform: it.platform, reason: it.reason, archivedAt: it.archivedAt,
      text: it.text, recalledAt: it.recalledAt ?? null, // ★全文：归档也要读得回原文（过期≠丢字）
    }));
    res.json({ queues, archived, total: queues.reduce((n, q) => n + q.count, 0), archivedCount: archived.length });
  });

  // 清除一条 ＝ **移入归档**（绝不真删：仍可在归档里看全文、可重新补发）。
  r.delete('/pending/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!pending) {
      res.status(404).json({ error: '补发队列不可用' });
      return;
    }
    const hit = pending.listAll().find((q) => q.username === a.workspaceKey && q.items.some((it) => pendingItemId(it) === req.params.id));
    if (!hit || !pending.remove(a.workspaceKey, hit.platform, req.params.id)) {
      res.status(404).json({ error: '这条待补发内容不在了（可能已经发出去或已归档）' });
      return;
    }
    res.json({ ok: true });
  });

  // 归档件重新补发：attempts 归零 + 过期时刻顺延，塞回队列头（下次在该通道说话即发）。
  r.post('/pending/:id/requeue', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!pending) {
      res.status(404).json({ error: '补发队列不可用' });
      return;
    }
    const hit = pending.listArchived(a.workspaceKey).find((it) => pendingItemId(it) === req.params.id);
    if (!hit?.platform || !pending.requeue(a.workspaceKey, hit.platform, req.params.id)) {
      res.status(404).json({ error: '这条归档内容不在了' });
      return;
    }
    res.json({ ok: true });
  });

  // ★T142 已删除任务的归档（删除＝移入归档、**绝不连历史一起抹掉**）：可查全部运行记录、可彻底清。
  //   路由顺序要紧：'/archive' 必须注册在 '/:id' 之前，否则被 :id 吞掉、报一句「任务不存在」。
  r.get('/archive', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ jobs: jobs.listArchived(a.workspaceKey) });
  });
  r.delete('/archive/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = jobs.purgeArchived(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 查看单个任务（含运行历史）。
  r.get('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const job = jobs.get(a.workspaceKey, req.params.id);
    if (!job) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ job });
  });

  // 编辑任务（部分字段）。
  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const job = jobs.update(a.workspaceKey, req.params.id, body);
    if (!job) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    // ★frontend-u-01：动了排期（schedule/runAt）→ 当场按新排期重算 nextRun（旧排期的欠账随之作废）；
    //   只改名/改指令也走一遍同口径刷新（真欠账原样保留，绝不抹账）。
    scheduler.refreshNextRunFor(a.workspaceKey, job.id, {
      scheduleChanged: body.schedule !== undefined || body.runAt !== undefined,
    });
    res.json({ ok: true, job: jobs.get(a.workspaceKey, job.id) || job });
  });

  // 暂停 / 恢复。
  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const job = jobs.setEnabled(a.workspaceKey, req.params.id, enabled);
    if (!job) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    // ★frontend-u-01：暂停→nextRun 当场清空；恢复→当场补算（原先都要等下个 tick，面板看到的是旧值）。
    scheduler.refreshNextRunFor(a.workspaceKey, job.id);
    res.json({ ok: true, job: jobs.get(a.workspaceKey, job.id) || job });
  });

  // 标记「完成」（把一条「待办」/手动任务归档到「已完成」栏）：置 completedAt。幂等；任务不存在回 404。
  r.post('/:id/complete', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = jobs.setCompleted(a.workspaceKey, req.params.id);
    if (!ok) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, job: jobs.get(a.workspaceKey, req.params.id) });
  });

  // 立即运行一次（手动触发，绕过计划）。
  // ★T142 **默认异步**：先领 attemptId 立刻返回，执行放后台（长任务不再把 HTTP 请求挂死几十分钟）；
  //   结果按 attemptId 去 GET /api/jobs/:id 的运行历史里认领。
  //   `?wait=1` 保留**同步等结果**的老行为——老脚本加一个查询参数即可无损沿用，能力一分不减。
  r.post('/:id/run', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const wait = String((req.query as { wait?: string }).wait || '') === '1';
    try {
      const r2 = await scheduler.runNow(a.workspaceKey, req.params.id, { background: !wait });
      res.status(r2.ok || r2.error !== '任务不存在' ? 200 : 404).json({ ...r2, job: jobs.get(a.workspaceKey, req.params.id) });
    } catch (e) {
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
  });

  // 删除任务。
  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = jobs.remove(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 给某次运行加批注（按运行时刻 at 定位）。
  r.put('/:id/runs/:at', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const at = Number(req.params.at);
    const note = typeof (req.body as { note?: unknown })?.note === 'string' ? (req.body as { note: string }).note : '';
    const ok = Number.isFinite(at) && jobs.annotateRun(a.workspaceKey, req.params.id, at, note);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 删除某次运行归档。
  r.delete('/:id/runs/:at', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const at = Number(req.params.at);
    const ok = Number.isFinite(at) && jobs.removeRun(a.workspaceKey, req.params.id, at);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // 过程回看（2026-09-15·只读）：某次运行里 AI 干活的过程（状态 / 工具调用 / 工具结果 / 出错与自动重跑）。
  //   本工作区里真有这一跳才给看（别的工作区 / 没这一跳一律 404）；有这一跳却没留下过程日志 → 如实回 missing，不报错也不编。
  r.get('/:id/runs/:at/steps', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const at = Number(req.params.at);
    const steps = Number.isFinite(at) ? jobs.runSteps(a.workspaceKey, req.params.id, at) : undefined;
    if (steps === undefined) {
      res.status(404).json({ error: '没有这一次运行' });
      return;
    }
    if (steps === null) {
      res.json({ events: [], total: 0, missing: true });
      return;
    }
    res.json({ events: steps, total: steps.length });
  });

  return r;
}
