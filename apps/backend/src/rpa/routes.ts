/**
 * RPA 插件·后端路由（第十一大类插件·复用现有鉴权/安全/事件记录）。
 * 挂载在 /api/rpa/ 下，走 requireAuth + requirePermission。
 *
 * ★ 能力对等铁律（用户 2026-08-16「RPA 可调用全部能力/插件·不允许调用失败」）：
 *   run 路由把与对话**完全相同**的能力上下文（模型回退链/五类媒体模型/专业数据集/大数据凭据/
 *   品牌风格/工具出厂覆盖/授权位/工具开关）随负载下发引擎——凡对话里能用的能力，RPA 流程里同样能用。
 */
import { Router } from 'express';
import { createRpaTemplatesRouter, splitRedacted } from './routes-templates.js';
import { createRpaRecordingRouter } from './routes-recording.js';
import { createRpaNotifyRouter } from './routes-notify.js';
import {
  RPA_IDLE_MS, createIdleWatchdog, collectPartialSteps, anyStepBegan, finalOf, listReply, noAnswer, abortedKind, finalizeAbortedRun, appendCapped, RPA_ERR_CAP,
  type EngineFinal, type RpaFinalizeDeps,
} from './run-finalize.js'; // T130：活性看门狗 + 非正常收尾唯一真源（停止/无进展中断/引擎级失败三路共用）
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { Request, Response } from 'express';
import { spawn } from 'node:child_process';
import { createLogger } from '../core/logger.js';
import { raiseOperateStopFlag, clearOperateStopFlag } from '../core/operate-stop.js'; // T114：停止先落按轮急停旗再 kill
import { isUnattendedRun } from './attendance.js'; // T109：「这一趟有没有人在场」的唯一判定
import * as alerts from '../core/alerts.js'; // T143：通知没送出去也要让人知道（此前只落日志）
import { isPublicMode, resolveAppDataRoot, ensureDir } from '../config/paths.js';
import { engineSpawnConfig, buildProviders, buildHarnessContext, onChildLines, stopEngineTree } from '../core/engine-run.js';
import { setSSE } from '../core/http.js';
import { buildUserScopedPermit } from '../runtime/capability-permit.js';
import { bindFileLease } from '../runtime/file-lease.js';
import { mintJobWorkspace, resolveJobWorkspace, unregisterJobWorkspace } from '../runtime/job-workspace.js'; // T105：这趟 RPA 活归谁——引擎带作业号回调 /api/browser/* 时据此判归属
import { safeSeg } from '../core/strbits.js';
import path from 'node:path';
import { listBrowse } from './browse.js';
import { stopChildGently } from './stop-child.js';
import { claimRun, withTrip, whileSaving, busyFlows, stopTrips, launchInTrip, type RunTrip, type ChainStep } from './run-claim.js';
import { collectOutputs } from './outbox.js';
import { enterInflight } from '../runtime/inflight.js'; // T94：RPA 在跑时关停要等它到检查点
import { trackEngineChild } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账
import { mediaForTurn } from '../chat/mediaresolve.js';
import { resolveBrandStyle } from '../chat/brand-style.js';
import { TOOL_CATALOG } from '../tools/catalog.js';
import type { ToolSettingsStore } from '../tools/store.js';
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { BigDataStore } from '../bigdata/store.js';
import {
  loadNotifySettings, maybeNotifyRpaRun,
  type RpaDeliver, type RpaNotifyOutcome, type NotifyRunLike,
} from './notify.js';
import { recordRpaAudit } from './audit.js';
import { rpaDataRoot } from './data-root.js';
import { registerScope } from '../core/runtime-scope.js';
import { RpaListWorker } from './list-worker.js';

const log = createLogger('rpa');
const listWorker = new RpaListWorker();
registerScope('rpa-list').track(() => listWorker.close());

export interface RpaRouterDeps {
  toolSettings?: ToolSettingsStore;
  modelStore?: ModelStore;
  memory?: MemoryStore;
  media?: MediaStore;
  bigData?: BigDataStore;
  /** 运行结果通知投递器（server/bootstrap 的 channelDeliver·与定时任务外部通道同一条链路·绝不另造一套）。 */
  deliver?: RpaDeliver;
}

/**
 * 会话层能力（对话中的助手行为/事件型长任务）——不进可视化编排模块库（不是动作模块）。
 * 每项附一句面向用户的诚实说明（模块库底部「为什么没有它」区展示）。
 */
const EXCLUDED_UNITS: Array<{ id: string; reason: string }> = [
  { id: 'memory', reason: '记忆/待办属于对话里的助手行为，由对话自动承载，不是流程动作' },
  { id: 'scheduling', reason: '定时任务在「定时任务」面板建——到点自动触发 RPA 流程（反向协作）' },
  { id: 'task_plan', reason: '计划卡是对话里的多步任务规划，不是流程动作' },
  { id: 'plans', reason: '方案选择卡是对话里的决策交互' },
  { id: 'clarify', reason: '追问澄清是对话交互' },
  { id: 'delegate_task', reason: '子代理并行适合对话里临场编排；流程里用「循环（逐项）」做批量' },
  { id: 'consult_models', reason: '多模型会诊在对话里用；流程里用「AI 生成内容」模块即可' },
  { id: 'skill_creation', reason: '技能由对话沉淀' },
  { id: 'knowledge_add', reason: '知识库写入在知识库面板/对话里做（流程产出文档后可一键导入）' },
  { id: 'wechat_chat_organize', reason: '微信聊天记录整理在知识库面板一键发起（长任务）' },
  { id: 'wechat_materials_organize', reason: '微信资料整理在知识库面板一键发起（长任务）' },
  { id: 'file_send', reason: '流程产出自动出下载卡，无需手动发送' },
  { id: 'image_cutout', reason: '抠图（对话里最近一张图）需要对话上下文；批量抠图（文件夹）在模块库里' },
  { id: 'operate_computer', reason: '真动手操作电脑每个动作都要人工当场确认（安全铁律），批量回放给不了确认闭环——需要时到对话里让 AI 逐步操作' },
  { id: 'screen_read', reason: '看屏幕/认窗口需会话里显式打开开关（安全设计·防止被流程静默窥屏），流程里暂不提供' },
  { id: 'rpa_run', reason: '流程不能套流程（防递归）；子流程编排用「循环（逐项）」' },
  { id: 'rpa_manage', reason: '流程管理在 RPA 面板/对话里做' },
];

/** 已被原语模块（专属表单）覆盖的引擎工具——能力模块里不再重复出现（同一能力只留一个模块卡）。 */
const PRIMITIVE_COVERED_TOOLS = new Set(['read_file', 'write_file', 'copy_file', 'delete_file', 'run_command', 'browser']);

/**
 * RPA 执行口授权面（用户 2026-08-19 真机「RPA 流程自动化要默认全权授权的，否则运行就会失败」）：
 * 按流程步骤所需的 kind 算授权位——**管理员无条件补齐**（录制出的 desktop./browser./file./shell. 步骤
 * 不再步步被引擎权限闸拒）；普通用户仍按角色授权（缺什么就点名，绝不静默拒）。
 * 纯函数（可单测）：steps 是流程 steps（或单个 step）；plugin.call 走通用权限位、不在此推。
 */
const RPA_KIND_CAPS: Array<{ match: (k: string) => boolean; caps: string[]; label: string }> = [
  { match: (k) => k.startsWith('browser.'), caps: ['allow_browser'], label: '浏览器' },
  { match: (k) => k.startsWith('desktop.'), caps: ['allow_operate', 'allow_operate_act'], label: '操作电脑' },
  { match: (k) => k === 'file.read', caps: ['allow_fs_read'], label: '读文件' },
  { match: (k) => k === 'file.write' || k === 'file.copy' || k === 'file.delete', caps: ['allow_fs_write'], label: '写改文件' },
  { match: (k) => k === 'shell.exec', caps: ['allow_shell'], label: '跑命令' },
];
export function computeRpaGrant(
  a: { username: string; workspaceKey: string; role: string; permissions?: Record<string, boolean | undefined> },
  steps: Array<{ kind?: string } | undefined> | { kind?: string } | undefined,
): { caps: Record<string, boolean>; granted: string[]; missing: string[] } {
  const list = Array.isArray(steps) ? steps : (steps ? [steps] : []);
  const kinds = list.map((s) => String(s?.kind || '')).filter(Boolean);
  const caps: Record<string, boolean> = {};
  const granted: string[] = [];
  const missing: string[] = [];
  const hasPerm = (cap: string): boolean => {
    switch (cap) {
      case 'allow_browser': return a.role === 'admin' || !!a.permissions?.browser;
      case 'allow_operate': case 'allow_operate_act': return a.role === 'admin' || !!a.permissions?.operate_computer;
      case 'allow_fs_read': return a.role === 'admin' || !!a.permissions?.files;
      case 'allow_fs_write': return a.role === 'admin' || !!a.permissions?.terminal;
      case 'allow_shell': return a.role === 'admin' || !!a.permissions?.terminal;
      default: return false;
    }
  };
  for (const rule of RPA_KIND_CAPS) {
    if (!kinds.some(rule.match)) continue;
    const ok = a.role === 'admin' ? true : hasPerm(rule.caps[0]);
    if (ok) { for (const c of rule.caps) caps[c] = true; if (!granted.includes(rule.label)) granted.push(rule.label); }
    else if (!missing.includes(rule.label)) missing.push(rule.label);
  }
  return { caps, granted, missing };
}

/** 引擎侧执行 RPA 子命令（spawn python -m owlagent_engine.cli rpa <sub>） */
/** 在飞执行的运行上下文（flowId → ctx）：面板「停止」按钮据此真杀（用户：长流程跑飞了必须能急停）。
 *  黑盒报告 P1-01：停止意图/起始时间/已收步骤（partial）都记账上——停止后由后端补写「已停止」终态账，不再报「退出码 null」、历史不再丢。
 *  模块级一份（路由单例·并发闸不该因路由实例翻新而开天窗）。 */
interface RunCtx { child: ReturnType<typeof spawn>; stopRequested: boolean; startedAt: number; partial: unknown[] }
const runningChildren = new Map<string, RunCtx>();
const isRunning = (flowId: string): boolean => runningChildren.has(flowId);

/** 停掉这条流程正在跑的引擎，等它真的退出。返回停成了没有；本来就没有引擎在跑也算停成。 */
async function stopEngineOf(flowId: string): Promise<boolean> {
  const ctx = runningChildren.get(flowId);
  if (!ctx) return true;
  ctx.stopRequested = true; // 先记停止意图（P1-01：close 据此出「已停止」终态账，不再误报失败）
  // T114：先落**按轮**急停旗再 kill——回放里的操作电脑动作下一关 is_stopped() 即收手。
  //   按轮（流程 id）而非全局：全局旗全用户共享，一个人停一条流程会停掉同机所有人的操作电脑（跨租户误杀）。
  raiseOperateStopFlag(flowId, '用户停止了这条流程，已立刻收手。');
  // 给几百毫秒让引擎把按着的键松开、自己收尾，再逐级强制（见该文件说明）。旗在进程退出时清（runRpaEngine 的 close）。
  return stopChildGently(ctx.child);
}

/**
 * RPA 引擎子进程执行封装（模块级导出·门禁可直接真打）。
 * 黑盒报告 BUG-26 局部护栏（2026-08-20）：子进程秒退/spawn 失败绝不顶垮后端主进程——
 * ① child 'error'（如 python 找不到·ENOENT 不在全局良性清单里，没这道局部护栏就是 uncaught 致命）就地变成普通失败回执；
 * ② stdin 'error'（子进程早夭后写入的异步 EPIPE/流生命周期码）局部吞掉、交 close 兜底出回执——
 *    全局安全网（index.ts + core/benign-errors.ts）只是最后一道，绝不靠它兜底日常路径。
 */
export function runRpaEngine(sub: string, payload: unknown, idleMs = 30_000, onLine?: (line: string) => void, trackKey?: string, ws?: string, fsRoot?: string | null, owner?: { username: string; profileDir: string }): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  // 工作区隔离（黑盒报告 BUG-17）：ws 随负载下发给引擎 FlowStore——各工作区只见自己的流程；
  // 缺省（本机/管理员）不带 ws → 原目录，存量零迁移、单机体验不变。
  const body = ws && payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...(payload as Record<string, unknown>), ws }
    : payload;
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    // T102：公开模式普通同事跑 RPA 时把引擎受管根切到**本人专属**目录（相对路径的落点随之进本人目录，
    //   能力卡的授予根才盖得住）；不传＝今天行为逐字节不变（本地 / 管理员仍用共享受管根）。
    if (fsRoot) childEnv.OWLAGENT_FS_ROOT = fsRoot;
    if (trackKey) clearOperateStopFlag(trackKey); // 上一次停止留下的旗只管上一次，别把这一次也停了
    const child = spawn(py, ['-m', 'owlagent_engine.cli', 'rpa', sub], {
      cwd: engineDir, env: childEnv, windowsHide: true,
    });
    trackEngineChild(child);                    // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    const leaveInflight = enterInflight('rpa'); // T94：关停时算作「在跑的活」——三条收尾路径都注销（幂等）
    const ctx: RunCtx = { child, stopRequested: false, startedAt: Date.now(), partial: [] };
    if (trackKey) runningChildren.set(trackKey, ctx);
    let settled = false;
    const data = body as Record<string, unknown> | undefined;
    const job = typeof data?.job_id === 'string' ? data.job_id : '';
    const jobOwner = job && owner ? resolveJobWorkspace(job) : null;
    const managed = !!(jobOwner && owner && jobOwner.username === owner.username && jobOwner.workspaceKey === ws);
    const lease = managed && owner && (sub === 'run' || sub === 'run-step')
      ? bindFileLease(job, owner, child, data?.capabilityPermit, () =>
        !settled && !ctx.stopRequested && (!trackKey || runningChildren.get(trackKey) === ctx))
      : undefined;
    function release() {
      settled = true;
      lease?.release();
      if (managed) unregisterJobWorkspace(job);
      watchdog.stop();
      leaveInflight();
      // 同一个 key 可能已被下一轮接管，不能误删新一轮的停止标记。
      if (trackKey && runningChildren.get(trackKey) === ctx) {
        runningChildren.delete(trackKey);
        if (ctx.stopRequested) clearOperateStopFlag(trackKey);
      }
    }
    let err = '';
    let began = false; // 有没有哪一步开始跑过
    let final: EngineFinal | null = null;
    const soFar = (): Record<string, unknown> => ({ startedAt: ctx.startedAt, steps: ctx.partial, not_started: !began });
    const aborted = (how: '__stopped' | '__timeout'): { ok: true; data: unknown } => ({ ok: true, data: { [how]: true, ...soFar() } });
    function finish(code: number | null, signal: string | null, idle = false) {
      if (settled) return;
      const rest = lines.takeRest().trim();
      if (rest) takeLine(rest);
      release();
      if (idle) stopEngineTree(child);
      if (sub === 'list' && final) return resolve(listReply(final));
      if (final?.type === 'result') return resolve({ ok: true, data: final.data });
      if (ctx.stopRequested) return resolve(aborted('__stopped'));
      if (idle && !final) {
        const waited = idleMs < 60_000 ? `${Math.round(idleMs / 1000)} 秒` : `${Math.round(idleMs / 60_000)} 分钟`;
        return resolve(sub === 'run' ? aborted('__timeout') : { ok: false, error: noAnswer(sub, `引擎 ${waited}没有回应，已经中断`) });
      }
      const exited = `引擎中途退出了（${signal || `退出码 ${code}`}）`;
      const why = final ? final.error || 'RPA 操作失败'
        : code === 0 ? noAnswer(sub, '引擎回的结果读不出来')
        : err.slice(0, 300) || (sub === 'run' ? exited : noAnswer(sub, exited));
      resolve({ ok: false, error: why, ...(sub === 'run' ? { data: soFar() } : {}) });
    }
    const startupMs = sub === 'run' ? Math.max(3000, idleMs) : idleMs;
    const watchdog = createIdleWatchdog(idleMs, () => finish(null, null, true), startupMs);
    // 一行一条，到齐一行处理一行。最后那行结果可能有好几 MB，所以不攒着、也不截尾巴
    const takeLine = (line: string): void => {
      const got = finalOf(line);
      if (settled) return;
      if (got) { final = got; watchdog.finish(); return; }
      began ||= anyStepBegan(line);
      ctx.partial.push(...collectPartialSteps(line));
      try { onLine?.(line); } catch { /* 转发异常不连累执行 */ }
    };
    const lines = onChildLines(child.stdout, takeLine, () => watchdog.touch()); // ★活性判据：任何一个字节都算「还活着」（心跳/日志/半行都算）
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (c: string) => { err = appendCapped(err, c, RPA_ERR_CAP); watchdog.touch(); }); // 引擎进度也可能走 stderr
    // BUG-26 局部护栏①：spawn 失败（ENOENT 等）——普通失败回执（close 也会跟着来，Promise 二次 resolve 被忽略，不重复记账）
    child.on('error', (e) => {
      if (settled) return;
      release();
      resolve({ ok: false, error: '引擎子进程启动失败：' + e.message });
    });
    child.stdin.on('error', () => { /* 子进程早退时以 close 的结果为准 */ });
    child.on('close', (code, signal) => finish(code, signal));
    try {
      child.stdin.end(JSON.stringify(lease ? { ...data, fileLease: lease.key } : body));
    } catch (e) {
      release();
      stopEngineTree(child);
      resolve({ ok: false, error: (e as Error).message });
    }
  });
}

export function createRpaRouter(deps: RpaRouterDeps = {}): Router {
  const { toolSettings, modelStore, memory, media, bigData, deliver } = deps;
  const r = Router();
  const perm = requirePermission('plugins'); // RPA 管理走插件权限（与工具管理同口径）

  const runEngine = runRpaEngine;

  /** T102：公开模式普通同事跑 RPA 时的**本人专属**引擎 FS 根（本地 / 管理员回 null＝维持今天的共享受管根、逐字节零回归）。
   *  RPA 这条链没有「会话工作区」概念：不单开这个根，流程里相对路径的落点就都堆在共享 <数据根>/workspace 里
   *  （云端多人同用一台服务器＝互相看得见），而且能力卡的授予根也盖不住它——一旦 RPA 引擎口开始吃
   *  capabilityPermit（今天只有对话口 cli_chat 吃），写文件步骤会当场被拒＝把本来能干的活干不成了（铁律 0 不允许）。
   *  故这个根与下面能力卡里的第一个授予根**必须是同一个值**，两者一起改。 */
  function rpaUserFsRoot(a: { role: string; profileDir: string }): string | null {
    if (!isPublicMode() || a.role === 'admin') return null;
    return ensureDir(path.join(resolveAppDataRoot(), 'workspace', 'rpa-' + safeSeg(a.profileDir, 'default')));
  }

  /** 带工作区隔离的执行入口（BUG-17）：从 res 取当前用户 workspaceKey 随负载下发。 */
  function run(res: import('express').Response, sub: string, payload: unknown, timeoutMs?: number, onLine?: (line: string) => void, trackKey?: string) {
    const a = getAuth(res);
    return runEngine(sub, payload, timeoutMs, onLine, trackKey, a?.workspaceKey || '', a ? rpaUserFsRoot(a) : null, a || undefined);
  }

  // ── 团队模板库 + 可见性（2026-08-19）：自定义模板固定放管理员工作区（team 库·全员共用），
  //    流程仍按各自工作区隔离。可见性：all=全员可见（默认·老模板无字段同义）｜admin=仅管理员可见。
  //    普通用户看不到 admin 模板（列表整条不出现·拿 ID 猜也 403/404 如实拒）；改可见性只有管理员能调。──
  const TEAM_TPL_WS = 'admin';
  /** 模板子命令的执行入口：模板库固定 team 工作区 + 随负载下发请求者是否管理员（引擎侧过滤/越权闸）。 */
  function runTpl(res: import('express').Response, sub: string, payload: Record<string, unknown>, timeoutMs?: number) {
    const a = getAuth(res);
    return runEngine(sub, { ...payload, admin: a?.role === 'admin' }, timeoutMs, undefined, undefined, TEAM_TPL_WS);
  }
  /** 引擎错误 → HTTP 状态：仅管理员可见=403（如实告知）·不存在=404（防猜 ID 不泄漏存在性之外的口子）·其余 400。 */
  function tplErrorStatus(code: number, error?: string): number {
    const e = String(error || '');
    if (e.includes('仅管理员可见') || e.includes('仅管理员可')) return 403;
    if (code === 400 && e.includes('不存在')) return 404;
    return code;
  }

  // ── 运行结果通知设置（2026-08-18）：默认关；开了以后失败必通知、成功可选勾。按工作区隔离持久化。 ──
  const dataRoot = rpaDataRoot();

  // ── 操作审计（2026-08-18·团队多人用）：每个写口落一条「谁·何时·动了什么」。
  //    摘要只讲动作不讲参数；流程里声明的凭据默认值作为打码清单一并交审计（双保险·绝不记明文）。──
  function flowSecrets(flow: unknown): string[] {
    const vars = (flow as { variables?: Record<string, { type?: string; default?: string }> } | null)?.variables;
    if (!vars) return [];
    return Object.values(vars).filter((v) => v?.type === 'credential').map((v) => v.default || '');
  }
  function audit(res: import('express').Response, action: string, flow: string, summary: string, flowObj?: unknown): void {
    const a = getAuth(res);
    recordRpaAudit(dataRoot, { user: a?.username || '未知', action, flow, summary, secrets: flowSecrets(flowObj) });
  }
  // 只读查询：最近 30 条（管理员可见；面板「概览·操作记录」用）
  r.use('/', createRpaNotifyRouter({ perm, run, runEngine, TEAM_TPL_WS, deliver })); // 通知与周报族拆出（2026-08-25·原位挂载·顺序不变）
  /** run 收尾通知（**绝不影响运行结果**）：设置开且该发（失败必发/成功按勾）→ 调注入的投递器发一句中文汇总。
   *  任何异常只记日志；回执里如实带 notify 结果（sent/text/error）供前端与自检验收。 */
  async function notifyRunResult(
    res: import('express').Response,
    a: { username: string; profileDir: string; workspaceKey?: string },
    flowId: string,
    runRec: Record<string, unknown>,
  ): Promise<RpaNotifyOutcome | undefined> {
    try {
      const s = loadNotifySettings(dataRoot, a.workspaceKey || '');
      const flowName = String(((await run(res, 'get', { id: flowId })) as { data?: { name?: string } }).data?.name || '');
      const out = await maybeNotifyRpaRun(s, deliver, flowName, runRec as NotifyRunLike, a.username, a.profileDir);
      const ak = `rpa:notify:${a.workspaceKey || a.username}`;
      if (out.sent) { log.info(`RPA 运行通知已发（${s.channel}）：${out.text}`); alerts.clear(ak); }
      else if (out.error) { log.warn(`RPA 运行通知未送达：${out.error}`); alerts.raise(ak, 'warn', `⚠️ RPA 运行通知没送出去（${s.channel}）：${out.error}——流程本身照常跑完了，结果在「RPA」面板。`, { to: a.username, fp: out.error }); }
      return out;
    } catch (e) {
      log.warn('RPA 运行通知环节出错（不影响运行结果）：' + (e as Error).message);
      return undefined;
    }
  }

  /**
   * 链式触发（2026-08-18）：A 成功后自动跑 A.on_success_flow 指的流程（用 B 的变量默认值·input 传空），B 成功了再接着跑 B 指的。
   * 三道防线：①设置时引擎已拒循环链/超 3 层；②这里沿 seen 防绕圈（数据被手改也拦得住）；
   * ③chain_depth 引擎侧超 3 层当场拒。A 失败/被停在调用方根本不会走到这里（只在成功收尾调）。
   * 返回这一路每个下游的结果，先跑的在前；没设链返回 undefined。出错也只写进这份结果，绝不连累 A 的回执。
   */
  async function maybeChainRun(
    res: import('express').Response,
    a: Parameters<typeof buildCapabilityPayload>[0] & { profileDir: string },
    flowId: string,
    depth: number,
    trip: RunTrip,
  ): Promise<ChainStep[] | undefined> {
    const chain: ChainStep[] = [];
    const seen = [flowId];
    let release: (() => void) | null = null;
    try {
      for (;;) {
        const cur = await run(res, 'get', { id: seen[seen.length - 1] });
        if (!cur.ok) { // 设没设都不知道，更不知道是哪个，不能当成没设
          chain.push({ flow_id: '', flow_name: '', status: 'failed', reason: `没查到设的是哪个，这次没有接着跑。设过的话请手动执行它。原因：${cur.error}` });
          return chain;
        }
        const flow = (cur.data || {}) as { name?: string; on_success_flow?: string };
        const targetId = String(flow.on_success_flow || '').trim();
        if (!targetId) return chain.length ? chain : undefined; // 没设链＝正常结束
        const item: ChainStep = { flow_id: targetId, flow_name: targetId, status: 'skipped' };
        chain.push(item); // 先放进去再填结果：中途出错时也看得出是哪一个
        if (depth >= 3) item.reason = '自动触发最多连着跑 3 个流程，后面的不再继续';
        else if (seen.includes(targetId)) item.reason = '这一次里它已经跑过了，再触发就绕圈了';
        else if (!(release = claimRun(targetId, isRunning))) item.reason = '它正在执行中，这次没有再触发'; // 与手动执行同一个名额：下面还要等一次查流程，不先占住就可能和用户点的那次撞上
        else trip.now = targetId;
        const got = await run(res, 'get', { id: targetId });
        const target = (got.data || {}) as { name?: string; steps?: Array<{ kind?: string }> };
        item.flow_name = target.name || targetId;
        if (item.reason) return chain;
        if (!got.ok) { item.status = 'failed'; item.reason = got.error; return chain; }
        // 与手动执行完全同一份能力上下文+授权位+RPA 默认授权面（能力对等铁律）；input 传空＝用 B 声明的变量默认值
        const payload: Record<string, unknown> = {
          id: targetId, input: {}, chain_depth: depth + 1, triggered_by: flow.name || '', unattended: true, // T109：链式自动触发＝没人在等确认卡
          ...buildCapabilityPayload(a, resolveBigdata(a.username), computeRpaGrant(a, target.steps)),
        };
        const r = await launchInTrip(trip, () => run(res, 'run', payload, RPA_IDLE_MS, undefined, targetId), release!);
        if (!r) { item.reason = '点了停止，没有再往下跑'; return chain; }
        const kind = r.ok && r.data ? abortedKind(r.data) : 'failed';
        let done: Record<string, unknown>;
        if (kind) { // 被停 / 无进展中断 / 引擎级失败：与手动执行同一条收尾（链上的 B 也要落账、落产物、发通知）
          done = await finalizeAbortedRun(kind, targetId, r.data, abortDeps(res, a, targetId), kind === 'failed' ? r.error || '执行失败' : undefined);
        } else {
          done = await persistOutputs(r.data, a, targetId);
          await notifyRunResult(res, a, targetId, done);
        }
        item.status = String(done.status || '');
        if (done.error) item.reason = String(done.error);
        if (item.status !== 'succeeded') return chain; // 只有成功才接着触发下一个
        seen.push(targetId);
        depth += 1;
      }
    } catch (e) {
      log.warn('链式触发环节出错（不影响原流程结果）：' + (e as Error).message);
      const last = chain[chain.length - 1];
      if (last?.status === 'skipped') { last.status = 'failed'; last.reason = '自动触发时出错：' + (e as Error).message; } // 正在处理的那个；前面跑成的不动
      return last && chain;
    } finally {
      release?.();
    }
  }
  // （周报两端点随通知周报族拆 routes-notify·原位挂载见下）
  // ── 流程 CRUD ──
  r.get('/flows', requireAuth, perm, async (req, res) => {
    // 缺省主列表（未归档）；?archived=1 只列「已归档」（2026-08-18 筛选口径）
    const before = busyFlows(isRunning);
    const a = getAuth(res)!; // requireAuth 和 perm 已检查本次请求
    const archived = !!req.query?.archived;
    const result = await listWorker.list(a, rpaUserFsRoot(a), archived)
      ?? await run(res, 'list', archived ? { archived: 1 } : {});
    const now = busyFlows(isRunning);
    // 正在跑的标上 running，流程卡据此给「停止」：换个窗口、刷新过页面，也停得住。
    // 查列表这一会儿里停下来的、还在记结果的标上 finishing：这份列表里它的「上次执行」可能是旧的，界面过几秒要再查一次
    for (const f of (result.ok && Array.isArray(result.data) ? result.data : []) as Array<{ id: string; running?: boolean; finishing?: boolean }>) {
      if (now.running.has(f.id)) f.running = true;
      else if (now.finishing.has(f.id) || before.finishing.has(f.id) || before.running.has(f.id)) f.finishing = true;
    }
    res.json(result.ok ? { flows: result.data } : { flows: [], error: result.error });
  });

  r.post('/flows', requireAuth, perm, async (req, res) => {
    const flow = req.body;
    if (!flow?.name) {
      res.status(400).json({ error: '流程必须提供名称' });
      return;
    }
    const result = await run(res, 'create', flow);
    if (result.ok) {
      const f = result.data as { name?: string; steps?: unknown[]; variables?: unknown } | undefined;
      audit(res, 'create', String(f?.name || ''),
        `新建流程（${(f?.steps || []).length} 步${Object.keys((f?.variables as object) || {}).length ? '·带变量' : ''}）`, f);
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  r.get('/flows/:id', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'get', { id: req.params.id });
    if (result.ok) res.json({ flow: result.data });
    else res.status(tplErrorStatus(400, result.error)).json({ error: result.error });
  });

  r.put('/flows/:id', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'update', { id: req.params.id, patch: req.body });
    if (result.ok) {
      const f = result.data as { name?: string; steps?: unknown[]; version?: number; variables?: unknown } | undefined;
      const varN = Object.keys((f?.variables as object) || {}).length; // T161：只改了变量的那次保存，台账里也要看得见（否则读起来像空改动）
      audit(res, 'update', String(f?.name || req.params.id), `更新到 v${f?.version ?? '?'}（改后 ${(f?.steps || []).length} 步${varN ? `·${varN} 个输入变量` : ''}）`, result.data);
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  r.delete('/flows/:id', requireAuth, perm, async (req, res) => {
    const g = await run(res, 'get', { id: req.params.id }); // 先取名（删了就取不到了）
    const result = await run(res, 'delete', { id: req.params.id });
    if (result.ok) audit(res, 'delete', String((g.data as { name?: string } | undefined)?.name || req.params.id), '删除流程（含运行历史外的定义）');
    res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true } : { ok: false, error: result.error });
  });

  // ── 归档/恢复（2026-08-18·整理用）：主列表收进「已归档」·一键恢复；归档流程不被链式/运行/统计波及 ──
  r.post('/flows/:id/archive', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'archive', { id: req.params.id });
    if (result.ok) {
      audit(res, 'archive', String((result.data as { name?: string }).name || req.params.id), '归档（收进「已归档」·不再参与运行与统计）');
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });
  r.post('/flows/:id/unarchive', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'unarchive', { id: req.params.id });
    if (result.ok) {
      audit(res, 'unarchive', String((result.data as { name?: string }).name || req.params.id), '恢复归档（回到主列表）');
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // ── 流程分享（2026-08-18）：导出 .owlflow.json / 导入成新草稿 ──
  // 引擎侧把凭据型变量 default 置空（防密码随文件外泄）、导入必过 DSL 严格校验、名字冲突自动加「（导入）」。
  r.get('/flows/:id/export', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'export', { id: req.params.id });
    if (result.ok) res.json(splitRedacted(result.data)); // T163：明文口令已在引擎侧换成凭据变量·脱敏清单摘成兄弟字段回前端
    else res.status(404).json({ error: result.error || '流程不存在' });
  });

  r.post('/flows/import', requireAuth, perm, async (req, res) => {
    const flow = (req.body as { flow?: unknown })?.flow;
    if (!flow || typeof flow !== 'object' || Array.isArray(flow)) {
      res.status(400).json({ error: '必须提供 flow（导入的流程内容）' });
      return;
    }
    const result = await run(res, 'import', { flow });
    if (result.ok) {
      audit(res, 'import', String((result.data as { name?: string }).name || ''), '导入 .owlflow.json 成新草稿（凭据默认值不随文件进来）', result.data);
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // ── 状态转移 ──
  r.post('/flows/:id/transition', requireAuth, perm, async (req, res) => {
    const status = String((req.body as { status?: string })?.status || '');
    if (!status) {
      res.status(400).json({ error: '必须提供目标状态' });
      return;
    }
    const result = await run(res, 'transition', { id: req.params.id, status });
    if (result.ok) {
      res.json({ ok: true, flow: result.data });
    } else {
      res.status(400).json({ error: result.error });
    }
  });

  // ── 运行历史（最近 N 次·失败可复盘）──
  r.get('/flows/:id/runs', requireAuth, perm, async (req, res) => {
    const n = Math.min(Number((req.query as { n?: string }).n) || 5, 20);
    const result = await run(res, 'runs', { id: req.params.id, n });
    res.json(result.ok ? { runs: result.data || [] } : { runs: [], error: result.error });
  });

  // ── 清空运行历史 ──
  r.delete('/flows/:id/runs', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'runs-clear', { id: req.params.id });
    res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true } : { ok: false, error: result.error });
  });

  // ── 运行账「待核对」人工收口（2026-08-18）：confirm=批量标记已核对 / reset=退回重核。
  //    与清空历史同一权限闸（requireAuth + plugins）；单条/批量走引擎同一方法（verify_pending），绝不另造口径。
  r.post('/flows/:id/runs/verify', requireAuth, perm, async (req, res) => {
    const action = String((req.body as { action?: string })?.action || '');
    if (action !== 'confirm' && action !== 'reset') {
      res.status(400).json({ error: 'action 必须是 confirm（标记已核对）或 reset（退回重核）' });
      return;
    }
    const startedAt = (req.body as { started_at?: unknown })?.started_at;
    const result = await run(res, 'runs-verify', {
      id: req.params.id, action,
      started_at: typeof startedAt === 'number' ? startedAt : undefined,
    });
    if (result.ok) res.json({ ok: true, ...(result.data as Record<string, unknown>) });
    else res.status(400).json({ error: result.error });
  });

  // ── 可视化编排·模块目录（用户 2026-08-16「把 OwlAgent 所有能力变成可拖拽子模块」）──
  // 单一真源三件套：分组/中文文案＝插件能力目录 TOOL_CATALOG（与插件页同一份）；参数 schema＝引擎 rpa tools
  // 子命令（引擎 TOOLS 注册表）；原语模块（等待/校验/循环/审批/AI + 浏览器导航滚动/文件/命令专属表单）＝引擎
  // rpa modules 子命令。目录不常变，进程内缓存 60s。
  interface RpaModule {
    id: string; kind: string; label: string; desc: string; category: string; risk: string;
    builtin?: boolean; tool?: string; argsSchema?: unknown; paramsTemplate?: unknown;
    fields?: unknown[]; [k: string]: unknown;
  }
  let modulesCache: { at: number; data: unknown } | null = null;
  r.get('/modules', requireAuth, perm, async (_req, res) => {
    if (modulesCache && Date.now() - modulesCache.at < 60_000) {
      res.json(modulesCache.data);
      return;
    }
    const [toolsRes, primsRes] = await Promise.all([run(res, 'tools', {}), run(res, 'modules', {})]);
    if (!toolsRes.ok || !primsRes.ok) {
      res.json({ groups: [], excluded: [], error: toolsRes.error || primsRes.error });
      return;
    }
    const toolsByName = new Map<string, Record<string, unknown>>(
      ((toolsRes.data as Array<Record<string, unknown>>) || []).map((t) => [String(t.name), t]),
    );
    const groups = new Map<string, RpaModule[]>();
    const push = (cat: string, m: RpaModule) => {
      const arr = groups.get(cat) || [];
      arr.push(m);
      groups.set(cat, arr);
    };
    // ① 原语模块（专属表单体验）
    for (const pm of (primsRes.data as RpaModule[]) || []) {
      push(pm.category || '控制流', pm);
    }
    // ② 能力模块（plugin.call：插件能力目录 × 引擎工具 schema）
    const excludedIds = new Set(EXCLUDED_UNITS.map((e) => e.id));
    for (const unit of TOOL_CATALOG) {
      if (excludedIds.has(unit.id)) continue;
      for (const toolName of unit.tools) {
        if (PRIMITIVE_COVERED_TOOLS.has(toolName)) continue; // 原语模块已覆盖（同一能力只留一个模块卡）
        const spec = toolsByName.get(toolName);
        if (!spec) continue;
        push(unit.category, {
          id: `cap:${unit.id}:${toolName}`,
          kind: 'plugin.call',
          tool: toolName,
          label: unit.tools.length > 1 ? `${unit.label}（${toolName}）` : unit.label,
          desc: unit.desc,
          category: unit.category,
          risk: unit.risk,
          gated: spec.gated || '',
          danger: spec.danger || 'low',
          argsSchema: spec.parameters,
          paramsTemplate: { tool: toolName, args: {} },
        });
      }
    }
    const data = {
      groups: [...groups.entries()].map(([category, modules]) => ({ category, modules })),
      // 诚实可见：哪些能力没进模块库、为什么（绝不悄悄没了）
      excluded: EXCLUDED_UNITS.map((e) => ({
        label: TOOL_CATALOG.find((u) => u.id === e.id)?.label || e.id,
        reason: e.reason,
      })),
    };
    modulesCache = { at: Date.now(), data };
    res.json(data);
  });

  // ── 可视化编排·草稿即时校验（未保存也校验·真过引擎 DSL 严格校验）──
  r.post('/validate-dsl', requireAuth, perm, async (req, res) => {
    const flow = (req.body as { flow?: unknown })?.flow;
    if (!flow || typeof flow !== 'object' || Array.isArray(flow)) {
      res.status(400).json({ error: '必须提供 flow（流程草稿对象）' });
      return;
    }
    const result = await run(res, 'validate', { flow });
    res.json(result.ok ? result.data : { valid: false, errors: result.error || '校验失败' });
  });

  // ── 干跑（2026-08-18）：按执行顺序推演但绝不真执行——引擎侧 dry_run（复用 validate/substitute 口径）。
  //    与「校验」互补：校验=静态查结构；干跑=按依赖顺序逐步骤推演（含 ${变量} 替换、循环展开、子流程内联）。
  //    不装任何能力上下文、不联网、零外部副作用。
  r.post('/dry-run', requireAuth, perm, async (req, res) => {
    const body = (req.body || {}) as { id?: string; flow?: unknown; variables?: Record<string, unknown> };
    if (!body.id && (!body.flow || typeof body.flow !== 'object' || Array.isArray(body.flow))) {
      res.status(400).json({ error: '必须提供 id（已存流程）或 flow（未保存的草稿对象）' });
      return;
    }
    const result = await run(res, 'dry-run', {
      id: body.id || undefined,
      flow: body.id ? undefined : body.flow,
      variables: body.variables || {},
    }, 60_000);
    if (result.ok) {
      const rep = result.data as { flow_name?: string; total?: number; issues?: number };
      audit(res, 'dry-run', String(rep.flow_name || body.id || '未保存草稿'), `干跑推演 ${rep.total ?? '?'} 步（${rep.issues ?? 0} 个问题·不真执行）`);
      res.json({ ok: true, report: result.data });
    } else {
      res.status(400).json({ error: result.error || '干跑失败' });
    }
  });

  /** 能力上下文 + 授权位负载（run / try-step 共用·同一逻辑只留一处）。
   *  rpaGrant：RPA 执行口算出的授权面（管理员按步骤所需自动补齐）——只在 RPA 执行路径传入，普通对话绝不带。 */
  function buildCapabilityPayload(a: { username: string; workspaceKey: string; role: string; profileDir: string; permissions?: Record<string, boolean | undefined> },
                                  bigdataCtx: unknown,
                                  rpaGrant?: { caps: Record<string, boolean> }): Record<string, unknown> {
    return {
      providers: modelStore ? buildProviders(modelStore, a.username) : [],
      ...(modelStore ? mediaForTurn(modelStore, a.workspaceKey).generation() : {}),
      harness: modelStore ? buildHarnessContext(modelStore, a.workspaceKey) : undefined,
      brandStyle: memory ? resolveBrandStyle(memory, media, a.workspaceKey) : undefined,
      bigdata: bigdataCtx,
      tool_overrides: toolSettings?.effectiveOverrides(),
      // ★T105：这趟活的作业号（现起现登记）。RPA 的 browser.* 步骤经引擎 tool_browser 打的就是 /api/browser/*，
      //   公开模式下那里按账号判采集仓归属与浏览器实例占用者——不给身份，RPA 的浏览器步骤会被整片挡在门外（弱化能力）。
      //   本地模式后端压根不看这个号，行为逐字节不变。
      job_id: mintJobWorkspace({ username: a.username, workspaceKey: a.workspaceKey }),
      allow_browser: a.role === 'admin' || !!a.permissions?.browser || !!rpaGrant?.caps?.allow_browser,
      allow_fs_read: a.role === 'admin' || !!a.permissions?.files || !!rpaGrant?.caps?.allow_fs_read,
      allow_fs_write: a.role === 'admin' || !!a.permissions?.terminal || !!rpaGrant?.caps?.allow_fs_write,
      allow_shell: a.role === 'admin' || !!a.permissions?.terminal || !!rpaGrant?.caps?.allow_shell,
      allow_operate: a.role === 'admin' || !!a.permissions?.operate_computer || !!rpaGrant?.caps?.allow_operate,
      allow_operate_act: a.role === 'admin' || !!a.permissions?.operate_computer || !!rpaGrant?.caps?.allow_operate_act,
      disabled_tools: toolSettings?.disabledEngineTools(a.workspaceKey),
      // T102：与对话同款分流——本地 / 管理员＝各段未启用（零回归）；公开模式普通同事把 fs 授予根收进本人目录。
      //   对话与 RPA 的每个实际执行入口都安装本许可，常驻轮末清理；公开 RPA 缺有效许可即失败。
      capabilityPermit: buildUserScopedPermit({
        role: a.role, profileDir: a.profileDir, username: a.username,
        convRoot: rpaUserFsRoot(a), filesRoot: media ? media.directory : path.join(resolveAppDataRoot(), 'files'),
      }),
    };
  }

  /** 大数据凭据解析（与 chat/routes.ts 同口径：配了且启用才注入）。 */
  function resolveBigdata(username: string): { base: string; appId: string; secret: string; cacheFile?: string; username?: string } | undefined {
    if (!bigData) return undefined;
    try {
      const rt = bigData.getRuntime(username);
      if (rt && bigData.get(username).enabled) {
        return { base: rt.endpoint, appId: rt.appId, secret: rt.secret, cacheFile: bigData.cacheFilePath(), username };
      }
    } catch { /* 取配置失败就不注入 */ }
    return undefined;
  }

  /** 产物落盘共用（SSE/JSON 两路同一份）：引擎交来的文件 → 媒体库（按用户目录隔离）→ 回填 run.files + 补记运行账。没留下来的也在 files 里，带着原因。 */
  async function persistOutputs(data: unknown, a: { profileDir: string; workspaceKey?: string }, flowId: string): Promise<Record<string, unknown>> {
    const run = (data || {}) as Record<string, unknown>;
    const files = media ? collectOutputs(media, a.profileDir, run.steps) : [];
    if (files.length) {
      run.files = files;
      // 补记运行账（等它落完——fire-and-forget 有竞态，历史区可能读不到产物链接）。带上开始时间，引擎只补给这一次的那条
      await runEngine('runs-annotate', { id: flowId, started_at: run.started_at, files, ws: a.workspaceKey || '' });
    }
    return run;
  }

  /** 非正常收尾（手动停止 / 无进展中断 / 引擎级失败）的注入面：三处调用点共用这一份，
   *  收尾四件事（落账→落产物→通知→审计）的顺序只在 run-finalize 里写一遍，绝不各处再抄。 */
  function abortDeps(
    res: import('express').Response,
    a: { username: string; profileDir: string; workspaceKey?: string },
    flowId: string,
    annotate?: (r: Record<string, unknown>) => Record<string, unknown>,
    auditDone?: (r: Record<string, unknown>) => void,
  ): RpaFinalizeDeps {
    return {
      record: (r) => whileSaving(flowId, () => run(res, 'record-stopped', { id: flowId, run: r })), // 硬杀后引擎写不了账，由后端补写终态账（P1-01）
      persist: (r) => persistOutputs(r, a, flowId),
      notify: (r) => notifyRunResult(res, a, flowId, r),
      annotate: (r) => (annotate ? annotate(r) : r),
      audit: (r) => { if (auditDone) auditDone(r); },
    };
  }

  // ── 版本历史与回滚（改坏了能回去·引擎 _versions 快照·保最近 10 版）──
  r.get('/flows/:id/versions', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'versions', { id: req.params.id });
    res.json(result.ok ? { versions: result.data } : { versions: [], error: result.error });
  });
  r.get('/flows/:id/versions/:v', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'get-version', { id: req.params.id, version: Number(req.params.v) });
    if (result.ok && result.data) res.json({ flow: result.data });
    else res.status(result.ok ? 404 : 400).json({ error: result.error || '该版本不存在' });
  });
  r.post('/flows/:id/rollback', requireAuth, perm, async (req, res) => {
    const version = Number((req.body as { version?: unknown })?.version);
    if (!Number.isInteger(version)) { res.status(400).json({ error: '必须提供目标版本号' }); return; }
    const result = await run(res, 'rollback', { id: req.params.id, version });
    if (result.ok) res.json({ ok: true, flow: result.data });
    else res.status(400).json({ error: result.error });
  });

  // ── 路径浏览（编排器路径字段的「📂 浏览」：列目录与文件·只列名字不读内容·本机低敏）──
  r.get('/browse', requireAuth, perm, async (req, res) => {
    // 公开模式（云服务器部署）首句婉拒（升级方案发布阻断项「公开普通用户可读服务器绝对路径」核验属实·2026-08-22 收口）：
    //   列目录本是「本机/桌面」工作流（编排器给步骤选本机路径）；云端用户不在服务器前，
    //   给它等于让任何登录用户逐层枚举服务器目录树（与 kbtask /browse 同族·#322 同口径）。本地模式分毫不变。
    if (isPublicMode()) {
      res.json({ cwd: '', dirs: [], files: [], cloud: true, note: '云服务器版不支持浏览服务器文件夹——请在流程里直接填路径，或在服务器本机上操作。' });
      return;
    }
    try {
      res.json(listBrowse(String((req.query as { path?: string }).path || '').trim()));
    } catch (e) {
      res.status(400).json({ error: '打不开这个路径：' + (e as Error).message.slice(0, 120) });
    }
  });

  // ── 停止执行（急停：真杀引擎子进程·用户 2026-08-17「跑飞了能停」）──
  r.post('/flows/:id/stop', requireAuth, perm, async (req, res) => {
    const engines = stopTrips(req.params.id); // 引擎没起来、或已经跑到自动触发的下一个流程，也要停得住
    if (!engines) { res.json({ ok: false, error: '这个流程没有在执行' }); return; }
    const gone = await Promise.all(engines.map(stopEngineOf)); // 等引擎真的退出再回话：界面上写「已停止」时，鼠标键盘确实不会再动
    res.json(gone.every(Boolean) ? { ok: true } : { ok: false, error: '后台没能结束这个流程，它可能还在跑，请再点一次「停止」' });
  });

  // ── 单步试跑（编排器「试跑此步」：只跑这一步看回执，调参数不用整跑）──
  r.post('/try-step', requireAuth, perm, async (req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const body = (req.body || {}) as { step?: unknown; variables?: Record<string, unknown> };
    if (!body.step || typeof body.step !== 'object') { res.status(400).json({ error: '必须提供 step' }); return; }
    // 单步试跑同一道 RPA 默认授权面：管理员按这一步的 kind 自动补齐（不再被权限闸拦在门外）
    const grant = computeRpaGrant(a, body.step as { kind?: string });
    const payload = { step: body.step, variables: body.variables || {}, ...buildCapabilityPayload(a, resolveBigdata(a.username), grant) };
    const result = await run(res, 'run-step', payload, RPA_IDLE_MS); // 与整条执行同一个等待时长：生成图片、视频的步骤两分钟跑不完
    if (result.ok) res.json({ ok: true, result: result.data });
    else res.status(400).json({ error: result.error });
  });

  // ── 失败步骤 AI 修复闭环（2026-08-18）：失败步骤定义+错误回执 → 模型出修复版 → 引擎安全闸+DSL 校验。
  //    与 AI 分析/try-step 同一权限闸（requireAuth + plugins）与同一模型通道（buildCapabilityPayload）。
  //    只出「修复版草稿」绝不直接覆盖——采纳由前端走 PUT update（既有版本链路·版本+1 可回滚）。
  r.post('/flows/:id/repair-step', requireAuth, perm, async (req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const body = (req.body || {}) as { step?: unknown; error?: string };
    if (!body.step || typeof body.step !== 'object') { res.status(400).json({ error: '必须提供 step（失败的步骤定义）' }); return; }
    const payload = {
      step: body.step,
      error: String(body.error || ''),
      ...buildCapabilityPayload(a, resolveBigdata(a.username)),
    };
    const result = await run(res, 'repair-step', payload, 120_000);
    if (!result.ok) { res.status(400).json({ error: result.error }); return; }
    res.json(result.data as Record<string, unknown>);
  });

  // ── 就绪预检（2026-08-19·回放稳定三件套之一）：点「执行/试跑」真跑前的只读检查——
  //    窗口齐不齐（desktop 步声明的当时窗口对照当前真实窗口列表）/分辨率变没变（对照录制时落库的
  //    recording_metadata.screen_w/h）/权限带没带齐（复用 computeRpaGrant·与 run 同一份授权面，
  //    「已自动启用：…」如实亮出）。预检只读：不执行任何动作；预检自身挂了前端照跑不误（只读检查绝不拦路）。
  r.post('/flows/:id/precheck', requireAuth, perm, async (req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const g = await run(res, 'get', { id: req.params.id });
    if (!g.ok) { res.status(tplErrorStatus(400, g.error)).json({ error: g.error }); return; }
    const grant = computeRpaGrant(a, (g.data as { steps?: Array<{ kind?: string }> }).steps);
    const result = await run(res, 'precheck', { id: req.params.id }, 30_000);
    if (!result.ok) { res.status(400).json({ error: result.error || '预检失败' }); return; }
    const d = (result.data || {}) as { issues?: unknown[]; screen?: unknown };
    res.json({ ok: true, issues: d.issues || [], granted: grant.granted, missing: grant.missing, screen: d.screen || null });
  });

  // 编排器「试跑此步」的预检（未保存草稿没有流程 id）——只查窗口+授权（没录过分辨率，那项跳过）。
  r.post('/precheck', requireAuth, perm, async (req, res) => {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    const steps = (req.body as { steps?: unknown })?.steps;
    if (!Array.isArray(steps) || !steps.length) { res.status(400).json({ error: '必须提供 steps（要预检的步骤）' }); return; }
    const grant = computeRpaGrant(a, steps as Array<{ kind?: string }>);
    const result = await run(res, 'precheck', { steps }, 30_000);
    if (!result.ok) { res.status(400).json({ error: result.error || '预检失败' }); return; }
    const d = (result.data || {}) as { issues?: unknown[]; screen?: unknown };
    res.json({ ok: true, issues: d.issues || [], granted: grant.granted, missing: grant.missing, screen: d.screen || null });
  });

  // ── 手动执行 ──
  // ★ 能力对等（用户 2026-08-16 铁律「RPA 可调用全部能力/插件·不允许调用失败」）：
  //   随 run 负载下发与对话**完全相同**的能力上下文（providers/五类媒体/harness/大数据/品牌风格/工具覆盖）
  //   + 授权位（chat/routes.ts 同公式）。缺哪块补哪块，绝不出现「对话能用、RPA 调不动」。
  r.post('/flows/:id/run', requireAuth, perm, async (req, res) => {
    // 先占住再去查流程：查流程要等，等的时候同一条流程的第二个请求（双击、另一个窗口）不能也放进来，否则同一步会执行两遍
    const release = claimRun(req.params.id, isRunning);
    if (!release) {
      res.status(409).json({ error: '这个流程正在执行中——等它跑完或先点「停止」' });
      return;
    }
    try {
      await withTrip(req.params.id, (trip) => runFlowNow(req, res, release, trip));
    } finally {
      release(); // 没跑起来、中途出错，都在这里放开
    }
  });

  /** 执行一条流程并回结果。名额已经占好；引擎一起来就调 release 放开（之后由 runningChildren 管）。 */
  async function runFlowNow(req: Request<{ id: string }>, res: Response, release: () => void, trip: RunTrip): Promise<void> {
    const a = getAuth(res as Response);
    if (!a) { res.status(401).json({ error: '未登录' }); return; }
    // body 里 resume/chain_depth/triggered_by/unattended 是控制字段（续跑/链式触发/★T109 无人在场——不剥出来就会被当成运行变量塞进引擎 input），其余键才是运行变量
    const bodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const { resume: resumeFlag, chain_depth: _cd, triggered_by: _tb, unattended: _un, ...runVars } = bodyObj;
    const chainDepth = Number(_cd) || 0;
    // 运行留痕（2026-08-18·团队审计）：每次执行收尾记一条（谁跑了什么·结果如何·几步）
    const runStatusText = (s: unknown): string => ({ succeeded: '成功', failed: '失败', stopped: '已停止', timeout: '超时中断' } as Record<string, string>)[String(s)] || String(s || '未知');
    const auditRunDone = (runRec: Record<string, unknown>): void => {
      const steps = Array.isArray(runRec.steps) ? runRec.steps.length : 0;
      audit(res, 'run', String(runRec.flow_name || req.params.id),
        `执行${runStatusText(runRec.status)}（${steps} 步${runRec.triggered_by ? `·由「${String(runRec.triggered_by).slice(0, 60)}」自动触发` : ''}）`);
    };
    const flowRes = await run(res, 'get', { id: req.params.id });
    if (!flowRes.ok) { res.status(tplErrorStatus(400, flowRes.error)).json({ error: flowRes.error }); return; } // 多半是在别处删掉了：不起引擎，也不给它留运行记录
    const grant = computeRpaGrant(a, (flowRes.data as { steps?: Array<{ kind?: string }> }).steps);
    const payload: Record<string, unknown> = {
      id: req.params.id,
      input: runVars,
      resume: !!resumeFlag, unattended: isUnattendedRun({ chainDepth, unattended: _un }), // T109：面板手动点跑＝false（体验零变化）；链式/显式声明＝true
      ...buildCapabilityPayload(a, resolveBigdata(a.username), grant),
    };
    // 回执如实标注（用户 2026-08-19）：管理员自动补齐了什么、普通用户差什么去哪开——绝不静默
    const annotateGrant = (runRec: Record<string, unknown>): Record<string, unknown> => {
      if (grant.granted.length) runRec.rpa_granted = grant.granted;
      if (grant.missing.length) runRec.rpa_missing = grant.missing;
      return runRec;
    };
    const missingHint = grant.missing.length
      ? `本次运行差这些权限：${grant.missing.join('、')}——请到「用户管理」给这个账号授予对应权限后重跑。` : '';
    const deps = abortDeps(res, a, req.params.id, annotateGrant, auditRunDone); // 停止/中断/引擎级失败三路共用的收尾注入面
    // ★ 实时进度（用户 2026-08-16）：Accept 带 text/event-stream 时走 SSE——引擎每步落定吐 step 事件，
    //   面板右栏逐步点亮（长流程不再干等）；不带则走原 JSON 一次性返回（API/测试零回归）。
    const wantsSSE = String(req.headers.accept || '').includes('text/event-stream');
    const send = (obj: unknown): void => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* 客户端断开 */ } };
    if (wantsSSE) setSSE(res);
    const onLine = (line: string): void => {
      try {
        const ev = JSON.parse(line) as { type?: string; step?: unknown };
        if ((ev.type === 'step' || ev.type === 'step_start') && ev.step) send({ type: ev.type, step: ev.step });
        else if (ev.type === 'notice') send(ev); // 要让用户当场看到的提醒（如「急停热键没装上，请点网页上的停止」）
      } catch { /* 非 JSON 行不转 */ }
    };
    // 媒体生成可能几分钟——与对话同耐心。引擎还没起来就被叫停的，当成一步没跑的「已停止」收尾
    const result: Awaited<ReturnType<typeof runRpaEngine>> =
      (await launchInTrip(trip, () => run(res, 'run', payload, RPA_IDLE_MS, wantsSSE ? onLine : undefined, req.params.id), release))
      ?? { ok: true, data: { __stopped: true, not_started: true } };
    const kind = abortedKind(result.data);
    if (!result.ok) {
      // 引擎级失败（没跑起来，或者跑到一半引擎没了）：与停止/中断走同一条收尾——**连账也一起落**，不然运行历史里查不到这次失败
      const error = (result.error || '执行失败') + (missingHint ? `　${missingHint}` : '');
      const failRun = await finalizeAbortedRun('failed', req.params.id, result.data, deps, error);
      const body = { error: failRun.error, files: failRun.files, rpa_granted: grant.granted, rpa_missing: grant.missing };
      if (wantsSSE) { send({ type: 'error', ...body, notify: failRun.notify }); res.end(); } else res.status(400).json(body);
      return;
    }
    let done: Record<string, unknown>;
    if (kind) { // 手动停止 / 连续无进展被中断：已跑完的步骤照常落账、落产物、发通知、留审计
      done = await finalizeAbortedRun(kind, req.params.id, result.data, deps);
    } else {
      done = await persistOutputs(result.data, a, req.params.id);
      done.notify = await notifyRunResult(res, a, req.params.id, done);
      // 链式触发：只有成功才自动起下一个（失败/被停绝不连带）
      if (done.status === 'succeeded') done.chain = await maybeChainRun(res, a, req.params.id, chainDepth, trip);
      annotateGrant(done);
      auditRunDone(done);
    }
    if (wantsSSE) { send({ type: 'done', run: done }); res.end(); } else res.json({ ok: true, run: done });
  }

  // ── 流程验证 ──
  r.post('/flows/:id/validate', requireAuth, perm, async (req, res) => {
    const result = await run(res, 'validate', { id: req.params.id });
    res.json(result.ok ? { ok: true, validation: result.data } : { ok: false, error: result.error });
  });
  r.use('/', createRpaTemplatesRouter({ perm, run, runTpl, audit, tplErrorStatus })); // 模板族拆出（2026-08-25·原位挂载·顺序不变）
  r.use('/', createRpaRecordingRouter({ perm, run, buildCapabilityPayload, resolveBigdata })); // 录制族拆出（2026-08-25·原位挂载·顺序不变）
  log.info('RPA 插件路由已挂载（/api/rpa/）');
  return r;
}
