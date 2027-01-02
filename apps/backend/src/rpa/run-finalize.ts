/**
 * RPA 运行「非正常收尾」族（2026-09-05 T130 从 rpa/routes.ts 等价拆出·同一逻辑只留一处真源）。
 *
 * 病根（铁律 0）：runRpaEngine 原先挂一把 **600 秒硬铡刀**——到点无条件 kill，回一句「RPA 操作超时」，
 * 已经跑完的步骤全丢（不落账、不通知、不审计），下次只能从头再来。12 步 × 每步 70 秒的**正常**流程今天必被腰斩。
 * 换法却不能简单把 600 秒调大（那只是把腰斩推后），也不能一删了之（真挂死的流程就永远吊着＝止损没了）。
 *
 * 两全解＝**活性看门狗**（与 chat/jobs.ts 的 NO_PROGRESS_MS 同一把尺，绝不新造第二套阈值）：
 * 引擎每吐一个字节就刷新活性——「正在真干活」这件事本身成为判据；只有**连续 RPA_IDLE_MS 一声不吭**才判死。
 * 判死时也不再一句「超时」把账吞掉：走 finalizeAbortedRun('timeout') 把**已跑完的步骤**照常落账 → 落产物 →
 * 发通知 → 记审计，与「手动停止」完全同一条收尾路。
 *
 * 配套（缺一不可，否则看门狗会误杀正在正常出图的长步）：引擎 cli_parser 的 rpa run 分支已注入 set_task_event，
 * 工具执行期间每 30 秒一条 heartbeat 到 stdout（T122 toolheartbeat）——长步不再"安静半小时"。
 */

import { createLogger } from '../core/logger.js';

const log = createLogger('rpa');

/** 连续多久没有任何输出才判「无进展」：默认 15 分钟，与 chat/jobs.ts 的 NO_PROGRESS_MS 同一把尺（可用环境变量调，测试跑快档）。 */
export const RPA_IDLE_MS = Number(process.env.OWLAGENT_RPA_IDLE_MS) || 15 * 60_000;
/** 看门狗查一拍的间隔：与对话链 WATCHDOG_TICK_MS 同口径（60 秒；idle 很小时自动跟着变密，测试才跑得动）。 */
export const RPA_WATCHDOG_TICK_MS = 60_000;

/** 非正常收尾的三种终态：手动停止 / 长时间无进展被中断 / 引擎级失败（没跑起来，或者跑到一半引擎没了）。 */
export type RpaAbortKind = 'stopped' | 'timeout' | 'failed';

/** 各终态的默认错因（引擎侧 record-stopped 白名单认得 stopped/timeout，failed 走同一条账）。 */
const ABORT_ERROR: Record<RpaAbortKind, string> = {
  stopped: '已被手动停止',
  timeout: `连续 ${Math.max(1, Math.round(RPA_IDLE_MS / 60_000))} 分钟没有任何进展，已中断`,
  failed: '执行失败',
};

/**
 * 启动时可给解释器独立的等待时间。执行中只计连续静默，心跳、日志、半行都算进展。
 * 结果返回后只等进程退出，尾部日志不能让已完成的任务一直占着名额。
 */
export function createIdleWatchdog(idleMs: number, onIdle: () => void, startupMs = idleMs) {
  let deadline = performance.now() + startupMs;
  let ended = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  function arm() {
    clearTimeout(timer);
    const remaining = deadline - performance.now();
    timer = setTimeout(tick, Math.max(1, Math.min(RPA_WATCHDOG_TICK_MS, Math.ceil(remaining))));
    timer.unref?.();
  }
  function tick() {
    if (stopped) return;
    if (performance.now() < deadline) return arm();
    // 系统唤醒或事件循环繁忙时，先消费已到达管道的输出再决定是否超时。
    setImmediate(() => {
      if (stopped) return;
      if (performance.now() < deadline) return arm();
      stopped = true;
      try { onIdle(); } catch { /* 收尾异常不影响其他作业 */ }
    });
  }
  function reset(ms: number) {
    const next = performance.now() + ms;
    const earlier = next < deadline;
    deadline = next;
    if (earlier) arm();
  }
  arm();
  return {
    touch() { if (!stopped && !ended) reset(idleMs); },
    finish() {
      if (!stopped && !ended) {
        ended = true;
        reset(Math.min(5000, idleMs));
      }
    },
    stop() { stopped = true; clearTimeout(timer); },
  };
}

/**
 * 从引擎的输出里收拢**已经跑完**的步骤（手动停止 / 无进展中断 / 引擎中途没了共用）。
 * 硬杀之后引擎自己写不了账，这些步骤就是唯一的凭据——绝不能因为"没跑完"就整条丢掉。
 */
export function collectPartialSteps(out: string): unknown[] {
  const partial: unknown[] = [];
  for (const ln of String(out || '').split('\n')) {
    const t = ln.trim();
    if (!t) continue;
    try {
      const ev = JSON.parse(t) as { type?: string; step?: unknown };
      if (ev.type === 'step' && ev.step) partial.push(ev.step);
    } catch { /* 非 JSON 行（心跳残行 / 引擎日志）跳过 */ }
  }
  return partial;
}

/** 引擎有没有开始跑过哪一步（它在动手之前先报 step_start）。一步都没开始就被停下的，等于没跑起来。 */
export function anyStepBegan(out: string): boolean {
  return /^\s*\{\s*"type"\s*:\s*"step(_start)?"/m.test(out);
}

/** 引擎收尾时回的那一行。 */
export interface EngineFinal { type: 'result' | 'error' | 'recoverable_restart'; data?: unknown; error?: string }

/** 这一行是不是引擎的最终结果或报错；不是、或者读不出来，都返回 null。type 是 result 的，引擎已经正常收完尾、账也落好了。 */
export function finalOf(line: string): EngineFinal | null {
  if (!/^\s*\{\s*"type"\s*:\s*"(result|error|recoverable_restart)"/.test(line)) return null;
  try { return JSON.parse(line) as EngineFinal; } catch { return null; }
}

export type ListReply = { ok: true; data: unknown[] } | { ok: false; error: string };

/** 列表进程与一次性查询共用同一份结果校验，损坏的回执不能当作空列表。 */
export function listReply(final: EngineFinal | null): ListReply {
  if (final?.type === 'result' && Array.isArray(final.data)) return { ok: true, data: final.data };
  if (final?.type === 'error' || final?.type === 'recoverable_restart') {
    return { ok: false, error: final.error || 'RPA 操作失败' };
  }
  return { ok: false, error: noAnswer('list', '引擎回的结果读不出来') };
}

/** 只查不改的子命令。没列在这里的都当成会改东西。 */
const READS = /^(list|get|get-version|versions|runs|export|templates|tools|modules|validate|dry-run|precheck|weekly-stats|desktop-status|record-status|record-convert|recording|recommend-locator|repair-step)$/;
/** 引擎没给出结果时怎么告诉用户。会改东西的命令，可能是改完了才出的事，不能一口咬定没成。 */
export function noAnswer(sub: string, what: string): string {
  return `${what}。${READS.test(sub) ? '请重试' : '刚才的操作可能已经生效，也可能没有：请先刷新核对，没有生效再重做'}`;
}

/** 引擎回来的结果是不是「非正常收尾」：手动停止 / 无进展中断（正常跑完与引擎级失败都返回空串）。 */
export function abortedKind(data: unknown): '' | 'stopped' | 'timeout' {
  const d = (data || {}) as { __stopped?: boolean; __timeout?: boolean };
  if (d.__stopped) return 'stopped';
  if (d.__timeout) return 'timeout';
  return '';
}

/** 收尾四件事的注入面（run/persistOutputs/notifyRunResult/annotateGrant/audit 都是路由闭包里的函数，这里只调不重造）。 */
export interface RpaFinalizeDeps {
  /** 补写终态账（引擎 record-stopped：后端硬杀后引擎写不了账，由后端把收拢到的步骤送去落账）。 */
  record(runRec: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>;
  /** 步骤产物落盘 + 回填下载链接（返回补全后的运行账）。 */
  persist(runRec: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 运行结果通知（失败/停止必发·成功按勾；本身异常绝不连累收尾）。 */
  notify(runRec: Record<string, unknown>): Promise<unknown>;
  /** 授权面标注（管理员补齐了什么 / 普通用户差什么）。 */
  annotate(runRec: Record<string, unknown>): Record<string, unknown>;
  /** 操作审计留痕。 */
  audit(runRec: Record<string, unknown>): void;
}

/**
 * 非正常收尾的**唯一**一条路（手动停止 / 无进展中断 / 引擎级失败三路共用·顺序不能变：
 * 先落账，产物才有账可挂；再落产物，通知里才读得到下载链接；最后审计）。
 * errorText 给了就用它（引擎级失败要把「差哪些权限」的指路话一并带进账里），没给走各终态的默认错因。
 */
export async function finalizeAbortedRun(
  kind: RpaAbortKind,
  flowId: string,
  data: unknown,
  deps: RpaFinalizeDeps,
  errorText?: string,
): Promise<Record<string, unknown>> {
  const d = (data || {}) as { startedAt?: number; steps?: unknown[]; not_started?: boolean };
  const run0: Record<string, unknown> = {
    flow_id: flowId,
    status: kind,
    steps: Array.isArray(d.steps) ? d.steps : [],
    started_at: d.startedAt || Date.now(),
    finished_at: Date.now(),
    error: errorText || ABORT_ERROR[kind],
  };
  // 流程**压根没跑起来**（不存在/已归档/权限不够/续跑被拒…）的失败，进历史备查，
  // 但绝不能顶掉「还等着续跑的暂停断点」——否则「点了继续被拒一次」就把可续跑的活埋了（铁律 0）。
  // 引擎侧 latest_run 据此跳过它。停止、中断时一步都还没开始的也一样；真跑过几步的照旧顶掉旧断点，跑到一半引擎没了的也算。
  if (d.not_started ?? kind === 'failed') run0.not_started = true;
  const saved = await deps.record(run0);
  if (!saved.ok) { // 等不到引擎回话的，也可能已经写进去了，所以说「可能」
    log.warn(`流程 ${flowId} 的运行记录没有写成：${saved.error}`);
    run0.error = `${run0.error}（这一次的运行记录可能没有保存下来，请到运行历史里核对）`;
  }
  const run2 = await deps.persist(run0);
  run2.notify = await deps.notify(run2);
  deps.annotate(run2);
  deps.audit(run2);
  return run2;
}

// 报错输出只留尾部（实现与上限在 output-cap.ts，这里再导出一次——routes 的 import 面不再多一行）
export { appendCapped, RPA_ERR_CAP } from './output-cap.js';
