import type { JobsStore, Job, JobRun } from './store.js';
import { cronMatches, nextRun, fireKey } from './cron.js';
import { createLogger } from '../core/logger.js';
import type { ExecutionAttemptStore, AttemptLease } from '../runtime/execution-attempt.js';

const log = createLogger('jobs-scheduler');

type ExecutionResult = { summary?: string; error?: string; products?: number };
type FinalizationPhase = 'recordRun' | 'nextRun';
interface PendingFinalization {
  key: string;
  username: string;
  jobId: string;
  dueAt?: number;
  attemptId?: string;
  run: JobRun;
  result: ExecutionResult;
  phase: FinalizationPhase;
}
interface AttemptResult extends ExecutionResult {
  schedulerFinalization?: PendingFinalization;
  schedulerFinalized?: boolean;
}
interface FinalizationRecovery {
  result: ExecutionResult;
  attemptId?: string;
}

/**
 * 定时任务调度器（05 篇模块 8）：每分钟一跳，找出"到点且启用"的任务、按账号有界并行、归档结果、回写下次运行。
 *
 * 执行器（真正调引擎跑一轮）由外部**注入**——把"调度逻辑"与"引擎执行"解耦：
 * 调度逻辑(到点判定/去重/并行/超时/归档/算下次)可用 mock 执行器完整单测；引擎集成单独写、部署时真机验。
 *
 * 安全护栏：同账号串行，后台并发受引擎余量约束 · 同分钟去重(防 tick 抖动重触) · 最小间隔(防过密计划烧额度) ·
 * 单次超时 · 失败 try/catch 只归档不崩 tick。时区正确由 cron.ts 保证（北京时间，08 篇#44）。
 *
 * RWR-D06（用户 2026-08-15 文档）：每次触发**先持久化 Attempt+租约再动作**（attemptStore）——
 * 进程在任何一步崩溃，重启后 recoverExpiredLeases 据所在状态给恢复决定：
 * claimed 崩溃→可重跑（无用户可见副作用）；running 崩溃→outcome-unknown（执行器可能已投产物，绝不盲目重跑）。
 * attemptsStore 缺省＝不启用该层（既有行为零回归）。
 */
export type JobExecutor = (
  username: string,
  job: Job,
  /** ★T142 本轮语境（可选·缺省＝准点跑）：lateNote 非空＝这是补跑，执行器会在给模型的指令里如实交代一句。
   *  runAt＝这一跳记进运行历史用的时刻（2026-09-15 过程回看：执行器按它落这一跳的过程日志，面板按同一个 at 读回）；缺省＝不落过程。 */
  ctx?: { lateNote?: string; runAt?: number; scheduled?: boolean },
) => Promise<{
  summary?: string;
  error?: string;
  /**
   * ★T142 本轮真产出件数（图 + 视频 + 文档 + 通道产物之和）：0 件且只回了一句反问＝没干成（记 incomplete）。
   * **省略＝未知**，一律不判 incomplete——mock 执行器与老调用方不给这个字段，逐字节零回归。
   */
  products?: number;
}>;

const TICK_MS = 60_000;
const MIN_INTERVAL_SEC = 300; // 自动触发最小间隔（防 "*/1" 每分钟烧额度；手动"立即运行"不受限）

// ── 定时错峰（用户 2026-08-18）：同一分钟要跑多个 RPA/流程任务时自动拉开启动时刻 ──
// 同分钟第 N 个（从 0 起）RPA 任务延迟 N×20 秒启动——**确定性偏移、绝不随机**（0/20/40…），浏览器自动化
// 不再同一秒挤进同一页面互相抢焦点。只认 prompt 带 rpa_run_flow 的流程任务；普通对话型定时任务分毫不动；
// 单个流程任务（N=0）不偏移。实现在**派发处**（tick 里逐个执行前等待）而非 cron 匹配处——匹配口径零改动。
export const RPA_STAGGER_STEP_SEC = 20;

// ── ★T142 补跑账本三件纯函数（可离线单测钉死·同一逻辑只留一处）────────────────────────────────
/**
 * cron 任务迟到超过这个小时数就不补跑这一跳，只记 expired + 回投一句说明（默认 24 小时）。
 * 环境变量 OWLAGENT_JOBS_LATE_MAX_HOURS 可调——**只放宽不收紧**（想让陈货也照补就调大）。
 * 一次性任务（runAt）**不受此限**：迟到多久都照跑那一次，用户等的就是它。
 */
export function lateMaxHours(): number {
  const n = Number(process.env.OWLAGENT_JOBS_LATE_MAX_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

/**
 * 迟到标注：把「本应 HH:MM 触发·延迟 N」拼成一句放进运行摘要——**补跑绝不假装准点**。
 * 不到 60 秒返回空串（准点就别啰嗦）；HH:MM 走 cron.ts 的 fireKey（北京时间口径·全后端同一把尺）。
 */
export function lateNote(dueAt: number | undefined, actualAt: number): string {
  if (!dueAt || !Number.isFinite(dueAt)) return '';
  const ms = actualAt - dueAt;
  if (ms < 60_000) return '';
  const hhmm = fireKey(new Date(dueAt)).slice(11, 16); // fireKey → 'YYYY-MM-DDTHH:mm'（北京时间）
  const mins = Math.round(ms / 60_000);
  // 不足一小时报分钟、三天以内报小时（「迟到 48 小时」比「迟到 2 天」更有画面感）、再久才折成天。
  const span =
    mins < 60 ? `${mins} 分钟` : ms < 72 * 3600_000 ? `${Math.round(ms / 3600_000)} 小时` : `${Math.round(ms / 86400_000)} 天`;
  return `【本应 ${hhmm} 触发·延迟 ${span}】`;
}

/**
 * 「反问不算成功」判定（用户：到点该出成品，模型反过来问一句『你要哪个季度的？』不能记成成功）。
 * 三条**同时**满足才判 incomplete：①这轮没出错；②产物计数**明确为 0**（执行器给了 products 才算数——
 * 没给＝未知，一律不判，mock 执行器与老调用方零回归）；③正文短（≤200 字）且以问句收尾。
 * ③ 里「短」这条是刻意的：一篇三千字报告末尾来一句反问，那是成品，绝不能被误判成没干活。
 * incomplete **绝不影响投递**——产出（哪怕只是一句反问）照常送达用户，只是账面上不记成功。
 */
export function isIncomplete(r: { summary?: string; error?: string; products?: number }): boolean {
  if (r.error) return false;
  if (r.products === undefined || r.products > 0) return false;
  const t = (r.summary || '').trim();
  if (!t || t.length > 200) return false;
  return /[？?]$/.test(t) || /(吗|呢)[。.!！]?$/.test(t);
}

/**
 * ★T142 一次性任务（runAt）「那一次是不是已经跑过了」的**唯一判定**（到期判定 / 收口 / 刷新下次运行三处同用）：
 * 只有**在约定时刻或其之后**跑过的那次才算数。从前是「有 lastRun 就算跑过」——那样用户手点一次「立即运行」
 * 先试跑一下，约好的那个时刻就再也不响了（＝立即运行把排期打乱了）。现在试跑归试跑，约定照旧算数。
 */
export function oneShotDone(job: { runAt?: number; lastRun?: { at: number } }): boolean {
  return !!(job.runAt && job.lastRun && job.lastRun.at >= job.runAt);
}

/** 是否「定时跑 RPA 流程」的任务（口径与 /api/jobs/rpa-calendar 一致：prompt 带 rpa_run_flow）。 */
export function isRpaJob(job: Job): boolean {
  return String(job.prompt || '').includes('rpa_run_flow');
}

/** 同一批到期任务各自的错峰秒数：RPA 按出现顺序 0/20/40…，非 RPA 一律 0。纯函数、单测钉死。 */
export function rpaStaggerOffsets(due: Array<{ username: string; job: Job }>): number[] {
  let n = 0;
  return due.map(({ job }) => (isRpaJob(job) ? n++ * RPA_STAGGER_STEP_SEC : 0));
}

export class JobScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false; // 单个调度循环负责分发和收尾
  private firedKeys = new Map<string, string>(); // jobId -> 上次触发的分钟键（防同分钟重触）
  private readonly attemptHeartbeats = new Set<ReturnType<typeof setInterval>>(); // 每个真实 attempt 各一条，runOne finally 清理
  private readonly pendingFinalizations = new Map<string, PendingFinalization>();
  /** ★T142 到期待跑队列（串行排空·**绝不丢跳**）：上一批还没跑完时到期的任务进这里等，绝不整跳丢弃。 */
  private queue: Array<{ username: string; owner: string; job: Job; dueAt: number; key: string }> = [];
  /** 队列去重键 `jobId@fireKey(应触发时刻)`：同一跳绝不重复入队（既不丢、也不双跑）。 */
  private queued = new Set<string>();
  /** T94 关停：排空循环见到它立即收手（不再起下一条；已在跑的那条跑完为止）。 */
  private stopped = false;
  private wakeDelay?: () => void;

  constructor(
    private store: JobsStore,
    private executor: JobExecutor,
    private attemptsStore?: ExecutionAttemptStore, // RWR-D06：缺省不启用（零回归）
    /**
     * ★T142 过期回投回调（缺省 undefined＝不回投·既有构造零回归）：cron 迟到超阈值这一跳不补跑时，
     * 由它把「本应几点跑、已过去多久、下一跳会照跑、也可手点立即运行现在补」如实告诉用户——**绝不静默过去**。
     * bootstrap 注入的实现包的是 deliverJobFailure（与失败告知**同一条路径**，同一逻辑只留一处）。
     */
    private onExpired?: (username: string, job: Job, text: string) => Promise<void>,
    private options: { heartbeatIntervalMs?: number; maxConcurrent?: number; ownerOf?: (workspace: string) => string } = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = true;
    // 先只读预检任务库：损坏/读取失败时，恢复 attempt、ledger/nextRun 写回和 timer 安装都不得发生。
    this.store.assertReadable();
    this.stopped = false;
    try {
      // RWR-D06：启动即恢复——claimed 可重跑；running 只登记待收尾，恢复时绝不自动重做。
      if (this.attemptsStore) {
        const recovered = this.attemptsStore.recoverExpiredLeases();
        for (const r of recovered) {
          log.warn(`启动恢复：job=${r.lease.jobId} → ${r.decision}（${r.reason}）`);
          if (r.decision === 'recovered_outcome_unknown') {
            const job = this.store.get(r.lease.username, r.lease.jobId);
            if (job) {
              const key = `${job.id}@${r.lease.fireKey}`;
              const pending = this.pendingFromAttempt(r.lease, r.lease.username, job, this.attemptDueAt(r.lease, job), key);
              this.pendingFinalizations.set(key, pending);
              log.warn(`启动恢复：job=${job.id} 结果不明，只补归档/推进，未自动重做`);
            }
          }
        }
        this.attemptsStore.releaseMine(); // 上一进程优雅退出残留（本进程刚起，先清自己名的）
      }
      // 刷新异常必须上抛，不能记一行 WARN 后带着状态不明的任务库继续跳。
      this.refreshNextRuns();
      this.timer = setInterval(() => {
        void this.tick().catch((e) => log.warn('本次到期检查失败，下次继续：' + String(e)));
      }, TICK_MS);
      if (typeof this.timer === 'object' && 'unref' in this.timer) {
        (this.timer as { unref?: () => void }).unref?.(); // 不阻塞进程退出
      }
    } catch (e) {
      this.stopped = true;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      throw e;
    }
    log.info('定时任务调度器已启动（每分钟一跳）');
  }
  stop(): void {
    this.stopped = true;
    this.wakeDelay?.(); // 等错峰的任务退回队列，无需等到计时结束。
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // RWR-D06：优雅停止释放本进程全部活跃租约（标可重跑）
    if (this.attemptsStore) {
      const n = this.attemptsStore.releaseMine();
      if (n) log.info(`调度器停止：记录 ${n} 条未完成租约（已执行的仅核对结果）`);
    }
  }

  /** 账号改名前要问：TA 名下有没有定时任务正在执行（与 tick、runNow 同一处判定）。执行完要按开跑时的用户名归档，改了名就对不上了。 */
  hasRunningOf(username: string): boolean {
    return !!this.attemptsStore && this.store.list(username).some((j) => !!this.attemptsStore?.activeLeaseFor(j.id));
  }

  /** 单源：按任务当前状态算 nextRun（一次性任务＝runAt·跑过则无；其余按 cron；停用＝无）。 */
  private computeNextRun(job: Job): number | undefined {
    return !job.enabled ? undefined : job.runAt ? (oneShotDone(job) ? undefined : job.runAt) : nextRun(job.schedule);
  }

  /** 给所有任务刷新 nextRun；读取/ledger/写回失败如实上抛，由启动方停止后续初始化。 */
  refreshNextRuns(): void {
    const since = this.store.ledgerSince(); // ★T142 起账点：早于它的陈账不追溯（升级当天不炸用户）
    const now = Date.now();
    for (const { username, job } of this.store.allJobs()) {
      // ★T142 欠账不前推（补跑账本的命门）：nextRun 落在过去、且这一跳还没跑过 → 它是一笔**待补的欠账**，
      //   原样留着等 tick 把它补上、跑完再由 runOne 前移。绝不像从前那样一启动就把它抹平成"下一次"——
      //   那等于把停机期间错过的活全丢了（停机 2 小时回来，08:05 那一跳就再也没人认领）。
      if (job.enabled && job.nextRun && job.nextRun <= now) {
        if (this.canRetryFinalization(job, fireKey(new Date(job.nextRun)))) continue;
        if (!job.lastRun || (job.lastRun.dueAt ?? job.lastRun.at) < job.nextRun) {
          if (job.nextRun >= since) continue; // 起账点之后的真欠账 → 保留原值
          // 起账点之前的历史陈账（升级前遗留，可能是几个月前写的）：只前移 + 记一行日志，
          //   不记 expired、不回投——绝不因为一次升级把陈年老账炸成一堆推送打扰用户。
          log.info(`历史陈账不追溯：job=${job.id}（nextRun=${new Date(job.nextRun).toISOString()} 早于起账点）`);
        }
      }
      const nr = this.computeNextRun(job);
      if (nr !== job.nextRun) this.store.setNextRun(username, job.id, nr);
    }
  }

  /** ★frontend-u-01（2026-09-12 审查发现）：面板新建/改完/停启一条任务后**当场**重算它的 nextRun——
   *  原先要等下一个调度 tick（最长一分钟）自愈才补上，面板立刻刷新看到的还是旧时间（新建则恒空到下个 tick）。
   *  scheduleChanged=true（排期被编辑）→ 旧排期名下的欠账随之作废、按新排期从下一跳记起（欠的是旧时间那跳，
   *  改了时间就不再追究）；否则与 refreshNextRuns 同一口径（真欠账保留、陈账前移、缺则补）——改名/改指令绝不碰账。 */
  refreshNextRunFor(username: string, jobId: string, opts?: { scheduleChanged?: boolean }): void {
    const job = this.store.get(username, jobId);
    if (!job) return;
    if (!opts?.scheduleChanged) {
      const now = Date.now();
      if (job.enabled && job.nextRun && job.nextRun <= now) {
        if (this.canRetryFinalization(job, fireKey(new Date(job.nextRun)))) return;
        if ((!job.lastRun || (job.lastRun.dueAt ?? job.lastRun.at) < job.nextRun) && job.nextRun >= this.store.ledgerSince()) return;
      }
    }
    const nr = this.computeNextRun(job);
    if (nr !== job.nextRun) this.store.setNextRun(username, jobId, nr);
  }

  /**
   * ★T142 这一跳该不该跑、以及「本应几点跑」。返回 0＝不到期；非 0＝**应触发时刻**（准点＝now、补跑＝欠账的 nextRun）。
   * 两条路取**或**（账本只新增能力、绝不取代既有触发路径）：
   *   ① 原路：cronMatches(now)——新建后还没重启、或暂停恢复后还没人补 nextRun 的任务照样准点跑（零回归）；
   *   ② 账本：job.nextRun<=now 且 (!lastRun || (lastRun.dueAt ?? lastRun.at)<nextRun)——按上一槽的应触发时刻判断欠账，补上漏跳。
   * 两条路都照过 MIN_INTERVAL_SEC 密度闸：补跑只是把错过的那一跳补回来，**绝不解除**防「每分钟一跑」烧额度的安全护栏。
   */
  private canRetryFinalization(job: Job, slotKey: string): boolean {
    return this.pendingFinalizations.has(`${job.id}@${slotKey}`)
      || !!this.completedAttempt(job.id, slotKey)
      || this.hasExpiredFinalization(job, slotKey);
  }

  private hasExpiredFinalization(job: Job, slotKey: string): boolean {
    const run = job.lastRun;
    return run?.status === 'expired'
      && run.dueAt !== undefined
      && job.nextRun === run.dueAt
      && fireKey(new Date(run.dueAt)) === slotKey;
  }

  private dueAt(job: Job, now: Date): number {
    if (!job.enabled) return 0;
    const t = now.getTime();
    // 篇18 §2.2 一次性任务（runAt）：到点且还没跑过就触发一次（跑完 runOne 会停用，不再触发）。
    //   与 cron 路径**互斥**——有 runAt 走这支、没有就走下面原有 cron 逻辑，既有重复任务行为分毫不变。
    //   ★T142：一次性任务**永不过期**，迟到 48 小时也照跑那一次（并如实标注延迟多久）。
    if (job.runAt) {
      const retryFinalization = this.canRetryFinalization(job, fireKey(new Date(job.runAt)));
      return (!oneShotDone(job) || retryFinalization) && t >= job.runAt ? job.runAt : 0;
    }
    if (!job.schedule.trim()) return 0;
    // ② 账本欠账优先：补跑要按**原定时刻**记账，迟到标注才算得准。
    // 已执行但归档/推进未收口的槽也进入 runOne；那里只补持久化，不会再调执行器。
    const nr = job.nextRun;
    if (nr && nr <= t) {
      const slotKey = fireKey(new Date(nr));
      const retryFinalization = this.canRetryFinalization(job, slotKey);
      if (!job.lastRun || (job.lastRun.dueAt ?? job.lastRun.at) < nr || retryFinalization) {
        if (job.lastRun && t - job.lastRun.at < MIN_INTERVAL_SEC * 1000 && !retryFinalization) return 0;
        if (this.firedKeys.get(job.id) === slotKey && !retryFinalization) return 0;
        return nr;
      }
    }
    if (job.lastRun && t - job.lastRun.at < MIN_INTERVAL_SEC * 1000) return 0;
    // ① 原路（既有行为逐字保留）
    if (!cronMatches(job.schedule, now)) return 0;
    if (this.firedKeys.get(job.id) === fireKey(now)) return 0; // 这一分钟已触发过
    return t;
  }

  /**
   * 每分钟一跳：把到点且启用的任务**入队**（绝不丢），再串行排空。失败只归档、绝不让 tick 崩。
   * ★T142：从前这里是 `if (this.running) return`——上一批还在跑，这一跳到期的任务**整跳丢弃**、
   *   过去就过去了。现在改成「扫描永远做、到期的先进队列，排空循环跑完立刻续跑」，一跳都不丢。
   */
  async tick(now: Date = new Date()): Promise<void> {
    let all: { username: string; job: Job }[];
    try {
      all = this.store.allJobs();
    } catch (e) {
      log.warn('tick 读取任务失败：' + (e as Error).message);
      return;
    }
    // 清理已删除任务残留的 firedKeys（按 jobId 存，删了不会自动消——防 24/7 长跑缓慢累积）
    if (this.firedKeys.size) {
      const ids = new Set(all.map(({ job }) => job.id));
      for (const k of this.firedKeys.keys()) if (!ids.has(k)) this.firedKeys.delete(k);
    }
    // ★T142 自愈：enabled 的 cron 任务缺 nextRun（新建后没重启过 / 暂停恢复后没人补）→ 就地补写一次。
    //   顺手修掉两个既有漏跑：面板「暂停→恢复」不重算 nextRun、新建任务在重启前 nextRun 恒空。
    for (const { username, job } of all) {
      if (job.enabled && !job.runAt && job.schedule.trim() && !job.nextRun) {
        const nr = nextRun(job.schedule, now);
        if (nr) {
          this.store.setNextRun(username, job.id, nr);
          job.nextRun = nr; // 本跳判定用同一份值（补的是未来时刻，不会把这一跳误判成欠账）
        }
      }
    }
    const previousSize = this.queue.length;
    const owners = new Map<string, string>();
    for (const { username, job } of all) {
      const at = this.dueAt(job, now);
      if (!at) continue;
      // 「已在运行」与 runNow **共用同一处判定**（activeLeaseFor 单一真源）：手点立即运行与到点撞一起时只跑一次。
      if (this.attemptsStore?.activeLeaseFor(job.id)) continue;
      const slot = fireKey(new Date(at));
      const key = job.id + '@' + slot;
      if (this.queued.has(key)) continue; // 已在队列 → 不重复入队
      const owner = owners.get(username) || this.options.ownerOf?.(username) || username;
      owners.set(username, owner);
      this.queued.add(key);
      this.queue.push({ username, owner, job, dueAt: at, key });
      this.firedKeys.set(job.id, slot);
    }
    if (this.queue.length > previousSize) {
      this.queue.sort((a, b) => a.dueAt - b.dueAt);
      this.wakeDelay?.(); // 新到的普通任务不需要等自动化操作错峰结束。
    }
    if (this.running) return;
    await this.drainQueue();
  }

  /** 队列只记录本次排期。派发前重新读取，避免执行已删除、暂停或改期的旧指令。 */
  private dispatchable(username: string, queued: Job): Job | undefined {
    const job = this.store.get(username, queued.id);
    if (!job?.enabled || job.schedule !== queued.schedule || job.runAt !== queued.runAt) return;
    if (job.runAt && oneShotDone(job) && !this.canRetryFinalization(job, fireKey(new Date(job.runAt)))) return;
    if (!this.attemptsStore?.activeLeaseFor(job.id)) return job;
  }

  /** 自动化操作之间留出间隔。等待时优先派发最早到期的普通任务，执行仍保持串行。 */
  // 一次只有一个调度循环。不同账号复用引擎余量，同一账号的角色共享顺序，
  // 自动化流程全局互斥。新到期、执行完成和停机都能唤醒等待中的调度器。
  private async drainQueue(): Promise<void> {
    this.running = true;
    const limit = Math.max(1, Math.min(4, Math.trunc(this.options.maxConcurrent || 1)));
    const busyOwners = new Set<string>();
    let runningRpa = false;
    let nextRpaAt = 0;
    let staggerSec = 0;
    try {
      while (busyOwners.size || (this.queue.length && !this.stopped)) {
        if (this.stopped || busyOwners.size >= limit || !this.queue.length) {
          await this.delay();
          continue;
        }
        const remaining = nextRpaAt - Date.now();
        const rpaBlocked = runningRpa || remaining > 0;
        const index = this.queue.findIndex(item =>
          !busyOwners.has(item.owner) && !(rpaBlocked && isRpaJob(item.job)));
        if (index < 0) {
          await this.delay(!runningRpa && remaining > 0 ? remaining : undefined);
          continue;
        }
        const item = this.queue[index];
        const { username, owner, job, dueAt, key } = item;
        const current = this.dispatchable(username, job);
        if (rpaBlocked && current && isRpaJob(current)) {
          item.job = current; // 排队期间转为自动化，仍执行互斥和错峰。
          continue;
        }
        this.queue.splice(index, 1);
        if (!current) {
          this.queued.delete(key);
          continue;
        }
        const rpa = isRpaJob(current);
        const offset = rpa ? staggerSec : 0;
        busyOwners.add(owner);
        if (rpa) {
          runningRpa = true;
          nextRpaAt = Date.now() + RPA_STAGGER_STEP_SEC * 1000;
          staggerSec += RPA_STAGGER_STEP_SEC;
        }
        void this.runOne(username, current, offset, dueAt).catch((error) => {
          log.warn('到期任务派发失败，其他任务继续：' + String(error));
          // 此处是归档/领取故障。下一跳仍要通过执行尝试记录核对，不重跑已有结果的任务。
          this.firedKeys.delete(job.id);
        }).finally(() => {
          this.queued.delete(key);
          busyOwners.delete(owner);
          if (rpa) runningRpa = false;
          this.wakeDelay?.();
        });
      }
    } catch (e) {
      log.warn('调度异常，保留未派发的任务：' + (e as Error).message);
      while (busyOwners.size) await this.delay();
    } finally {
      this.running = false;
    }
  }

  // 没有错峰倒计时就只等通知，避免在长任务上反复挂 Promise.race 回调。
  private delay(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.wakeDelay = undefined;
        resolve();
      };
      const timer = ms === undefined ? undefined : setTimeout(wake, ms);
      this.wakeDelay = wake;
    });
  }

  private installAttemptHeartbeat(attemptId: string): ReturnType<typeof setInterval> {
    const timer = setInterval(() => {
      try {
        this.attemptsStore?.heartbeat(attemptId);
      } catch (e) {
        log.warn(`attempt 心跳续约失败：${(e as Error).message}`);
      }
    }, this.options.heartbeatIntervalMs ?? 30_000);
    this.attemptHeartbeats.add(timer);
    if (typeof timer === 'object' && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    return timer;
  }

  private clearAttemptHeartbeat(timer: ReturnType<typeof setInterval>): void {
    clearInterval(timer);
    this.attemptHeartbeats.delete(timer);
  }

  private completedAttempt(jobId: string, slotKey: string): AttemptLease | undefined {
    return this.attemptsStore?.listForJob(jobId).find((a) => {
      if (a.fireKey !== slotKey || a.state !== 'done') return false;
      return !a.recovery
        || a.recovery.decision === 'recovered_outcome_unknown'
        || a.recovery.decision === 'recovered_finalize';
    });
  }

  private attemptDueAt(attempt: AttemptLease, job: Job): number | undefined {
    if (attempt.fireKey.startsWith('manual-')) return undefined;
    const archived = (job.history || []).find((run) => run.attemptId === attempt.attemptId && run.dueAt !== undefined);
    if (archived?.dueAt !== undefined) return archived.dueAt;
    if (job.nextRun !== undefined && fireKey(new Date(job.nextRun)) === attempt.fireKey) return job.nextRun;
    if (job.runAt !== undefined && fireKey(new Date(job.runAt)) === attempt.fireKey) return job.runAt;
    const parsed = Date.parse(`${attempt.fireKey}:00+08:00`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private pendingFromAttempt(
    attempt: AttemptLease,
    username: string,
    job: Job,
    dueAt: number | undefined,
    key: string,
  ): PendingFinalization {
    const saved = (attempt.result as AttemptResult | undefined)?.schedulerFinalization;
    if (saved?.key === key) {
      return { ...saved, username, jobId: job.id, attemptId: saved.attemptId ?? attempt.attemptId };
    }
    const raw = (attempt.result || {}) as AttemptResult;
    const result: ExecutionResult = { summary: raw.summary, error: raw.error, products: raw.products };
    if (attempt.recovery?.decision === 'recovered_outcome_unknown' && !result.error) {
      result.error = '执行中断·结果不明（只补归档/推进，未自动重做）';
    }
    return {
      key,
      username,
      jobId: job.id,
      dueAt,
      attemptId: attempt.attemptId,
      run: {
        at: attempt.leasedAt,
        status: result.error ? 'error' : isIncomplete(result) ? 'incomplete' : 'ok',
        summary: result.summary,
        error: result.error,
        attemptId: attempt.attemptId,
        dueAt,
      },
      result,
      phase: 'recordRun',
    };
  }

  private pendingFinalizationsForJob(username: string, job: Job): PendingFinalization[] {
    const byKey = new Map<string, PendingFinalization>();
    for (const pending of this.pendingFinalizations.values()) {
      if (pending.jobId === job.id) byKey.set(pending.key, pending);
    }
    for (const attempt of this.attemptsStore?.listForJob(job.id) || []) {
      if (attempt.state !== 'done') continue;
      const result = attempt.result as AttemptResult | undefined;
      const saved = result?.schedulerFinalization;
      const outcomeUnknown = attempt.recovery?.decision === 'recovered_outcome_unknown';
      if ((!saved && !outcomeUnknown) || result?.schedulerFinalized) continue;
      const key = saved?.key ?? `${job.id}@${attempt.fireKey}`;
      if (byKey.has(key)) continue;
      const pending = this.pendingFromAttempt(attempt, username, job, this.attemptDueAt(attempt, job), key);
      byKey.set(key, pending);
      this.pendingFinalizations.set(key, pending);
    }
    if (job.nextRun !== undefined) {
      const slotKey = fireKey(new Date(job.nextRun));
      if (this.hasExpiredFinalization(job, slotKey)) {
        const run = job.lastRun!;
        const key = `${job.id}@${slotKey}`;
        if (!byKey.has(key)) {
          const pending: PendingFinalization = {
            key,
            username,
            jobId: job.id,
            dueAt: run.dueAt,
            run: { ...run },
            result: { summary: run.summary, error: run.error },
            phase: 'nextRun',
          };
          byKey.set(key, pending);
          this.pendingFinalizations.set(key, pending);
        }
      }
    }
    return [...byKey.values()].sort((a, b) => a.run.at - b.run.at);
  }

  private settlePendingFinalizations(
    username: string,
    job: Job,
    dueAt: number | undefined,
    currentKey: string,
  ): FinalizationRecovery | undefined {
    const pending = this.pendingFinalizationsForJob(username, job);
    if (dueAt !== undefined) {
      const completed = this.completedAttempt(job.id, fireKey(new Date(dueAt)));
      if (completed && !pending.some((p) => p.key === currentKey)) {
        const recovered = this.pendingFromAttempt(completed, username, job, dueAt, currentKey);
        pending.push(recovered);
        this.pendingFinalizations.set(recovered.key, recovered);
      }
    }
    if (!pending.length) return undefined;
    pending.sort((a, b) => a.run.at - b.run.at);
    let recovered: FinalizationRecovery | undefined;
    for (const item of pending) {
      const result = this.finalize(item);
      const returnResult = item.key === currentKey || (dueAt === undefined && item.run.status !== 'expired');
      if (returnResult || (!recovered && this.pendingFinalizations.has(item.key))) {
        recovered = { result, attemptId: item.attemptId };
      }
    }
    return recovered;
  }

  private archivedRun(job: Job, pending: PendingFinalization): JobRun | undefined {
    const matches = (run: JobRun): boolean =>
      run.status !== 'running' &&
      run.dueAt === pending.run.dueAt &&
      (pending.attemptId ? run.attemptId === pending.attemptId : run.at === pending.run.at);
    return (job.history || []).find(matches) || (job.lastRun && matches(job.lastRun) ? job.lastRun : undefined);
  }

  private advanceFinalization(job: Job, pending: PendingFinalization): void {
    const at = pending.run.at;
    if (job.runAt) {
      if (pending.dueAt !== undefined || at >= job.runAt) {
        if (job.enabled) this.store.update(pending.username, pending.jobId, { enabled: false });
        if (job.nextRun !== undefined) this.store.setNextRun(pending.username, pending.jobId, undefined);
        if (job.completedAt === undefined) this.store.setCompleted(pending.username, pending.jobId, at);
      }
      return;
    }
    const from = new Date(pending.dueAt ?? at);
    if (job.nextRun !== undefined && job.nextRun > from.getTime()) return;
    const nr = job.enabled ? nextRun(job.schedule, from) : undefined;
    if (nr !== job.nextRun) this.store.setNextRun(pending.username, pending.jobId, nr);
  }

  private deferFinalization(pending: PendingFinalization, phase: FinalizationPhase, cause: unknown): ExecutionResult {
    pending.phase = phase;
    this.pendingFinalizations.set(pending.key, pending);
    const reason = (cause as Error).message || String(cause);
    const message = phase === 'recordRun'
      ? pending.run.status === 'expired'
        ? `过期跳已判定，运行归档失败（只重试归档/推进，不重复执行）：${reason}`
        : `执行器已结束，运行归档失败（只重试归档/推进，不重复执行）：${reason}`
      : `运行记录已归档，nextRun 推进失败（只重试推进，不重复执行）：${reason}`;
    log.warn(message);
    if (pending.attemptId && this.attemptsStore) {
      const attemptResult: AttemptResult = {
        ...pending.result,
        error: message,
        schedulerFinalization: { ...pending },
        schedulerFinalized: false,
      };
      try {
        this.attemptsStore.finish(pending.attemptId, attemptResult);
      } catch (e) {
        log.warn('保存待收尾 attempt 失败：' + (e as Error).message);
      }
    }
    return { ...pending.result, error: message };
  }

  private finalize(pending: PendingFinalization): ExecutionResult {
    let job: Job | undefined;
    try {
      job = this.store.get(pending.username, pending.jobId);
      if (job && !this.archivedRun(job, pending)) {
        this.store.recordRun(pending.username, pending.jobId, pending.run);
      }
    } catch (e) {
      return this.deferFinalization(pending, 'recordRun', e);
    }
    try {
      if (job) this.advanceFinalization(job, pending);
    } catch (e) {
      return this.deferFinalization(pending, 'nextRun', e);
    }
    this.pendingFinalizations.delete(pending.key);
    if (pending.attemptId && this.attemptsStore) {
      try {
        const attemptResult: AttemptResult = { ...pending.result, schedulerFinalized: true };
        this.attemptsStore.finish(pending.attemptId, attemptResult);
      } catch (e) {
        log.warn('attempt 最终收尾失败：' + (e as Error).message);
      }
    }
    return pending.result;
  }

  /** 执行一次（自动或手动）：跑执行器 → 归档 run → 回写 nextRun。不抛错。
   *  staggerSec（定时错峰）：>0 表示这次启动前按错峰延迟了该秒数——运行记录里如实标注，不藏着。
   *  ★T142 dueAt：这一跳**本应**几点触发（自动触发才有；手动「立即运行」不传＝没有迟到一说，运行摘要一字不加）。
   *  ★T142 preLease：后台「立即运行」已经先领了租约好立刻回 attemptId → 这里直接复用，绝不重复领。 */
  async runOne(
    username: string,
    job: Job,
    staggerSec = 0,
    dueAt?: number,
    preLease?: AttemptLease,
  ): Promise<{ summary?: string; error?: string }> {
    const at = Date.now();
    const slotKey = dueAt ? fireKey(new Date(dueAt)) : (preLease?.fireKey ?? 'manual-' + at);
    const finalizationKey = `${job.id}@${slotKey}`;
    const recovered = this.settlePendingFinalizations(username, job, dueAt, finalizationKey);
    if (recovered) return recovered.result;
    const note = staggerSec > 0 ? `【按错峰延迟 ${staggerSec} 秒启动——同分钟有多个流程任务，自动拉开避免互相干扰】` : '';
    const late = lateNote(dueAt, at); // 补跑就如实标「本应 HH:MM 触发·延迟 N」——绝不假装准点
    // ★T142 过期闸（只对 **cron** 任务、且是自动触发）：迟到超阈值这一跳不补了（避免一堆陈货一起炸），
    //   但**绝不静默**——记一条 expired 运行记录 + 走与失败告知同一条路径回投一句说明；
    //   下一跳照常执行，用户也可以在面板点这条的「立即运行」当场补上（能力一分不减）。
    if (dueAt && !job.runAt && at - dueAt > lateMaxHours() * 3600_000 && dueAt >= this.store.ledgerSince()) {
      const when = fireKey(new Date(dueAt)).replace('T', ' ');
      const text =
        `本应 ${when}（北京时间）触发，已过去 ${Math.round((at - dueAt) / 3600_000)} 小时未跑——这一跳不补了，` +
        `下一跳会照常执行；想现在就补，到「定时任务」面板点这条的「立即运行」。`;
      const pending: PendingFinalization = {
        key: finalizationKey,
        username,
        jobId: job.id,
        dueAt,
        run: { at, status: 'expired', summary: text, dueAt },
        result: { summary: text },
        phase: 'recordRun',
      };
      const result = this.finalize(pending);
      try {
        await this.onExpired?.(username, job, text);
      } catch (e) {
        log.warn('过期说明回投失败（不影响调度）：' + (e as Error).message);
      }
      return result;
    }
    // RWR-D06：先持久化 Attempt+租约再动作（claimed）——崩溃恢复矩阵的起点。
    // ★T142 去重键用**应触发时刻**（补跑与准点同一把尺，持久去重才对得上）；手动跑用独立键，
    //   绝不被同一分钟的自动跑挡住（手点「立即运行」永远跑得起来）。
    const lease = preLease ?? this.attemptsStore?.claim(job.id, username, slotKey);
    const heartbeat = lease && this.attemptsStore ? this.installAttemptHeartbeat(lease.attemptId) : null;
    try {
      let result: ExecutionResult;
      try {
        if (lease) this.attemptsStore?.markRunning(lease.attemptId); // 心跳先于执行器启动分界安装
        // 不再套「墙钟超时」（用户 2026-08-11）：墙钟超时**杀不掉**底层工作——超时只把这次运行记成「执行超时」，
        //   但 executor 的内部 Promise 仍在跑、子进程继续，最终完成时照样把产物投进对话，造成「面板显示失败、用户却收到了延迟送达的成品」
        //   的自相矛盾，且期间名额一直被占。现改为交给 executor 自身的**无进展看门狗**兜底：引擎挂死会被杀、名额归还、Promise 必 resolve，
        //   面板与对话是同一个结果（单一事实源）。legit 的慢任务（>10 分钟持续在产出）也不再被墙钟误杀+重复投递。
        // 手点立即运行保留交互优先级。到点和补跑共用后台队列。
        result = await this.executor(username, job, { ...(late ? { lateNote: late } : {}), runAt: at, scheduled: dueAt !== undefined });
      } catch (e) {
        result = { error: (e as Error).message || '执行失败' };
      }
      // ★T142 前缀＝迟到标注 + 错峰标注（两件都如实、都不吞）；状态多一档 incomplete＝「反问不算成功」。
      const prefix = late + note;
      const sum = result.summary || '';
      const pending: PendingFinalization = {
        key: finalizationKey,
        username,
        jobId: job.id,
        dueAt,
        attemptId: lease?.attemptId,
        run: {
          at,
          status: result.error ? 'error' : isIncomplete(result) ? 'incomplete' : 'ok',
          summary: (prefix ? prefix + sum : sum) || (prefix || undefined),
          error: result.error,
          attemptId: lease?.attemptId,
          dueAt,
        },
        result,
        phase: 'recordRun',
      };
      return this.finalize(pending);
    } finally {
      if (heartbeat) this.clearAttemptHeartbeat(heartbeat);
    }
  }

  /**
   * 立即运行一次（手动，绕过计划）。
   * 默认**同步等结果**（既有 in-process 能力零回归）；opts.background=true 时先领 attemptId 立刻返回、执行放后台。
   * ★T142「立即运行归队」：手点这一下**绝不打乱原本的排期**——它不写 firedKeys、不动 nextRun 账本、
   *   用独立的 manual 去重键，跑完之后该几点跑还是几点跑。
   * ★T142 与到点撞一起时：该 job 有**活跃且 owner 存活**的租约（与 tick 共用 activeLeaseFor 单一真源）→
   *   后到者不重复执行、也不假装失败，如实记一条「已在运行·已排队」，产物由在跑的那一次投递（只投一次）。
   */
  async runNow(
    username: string,
    id: string,
    opts?: { background?: boolean },
  ): Promise<{ ok: boolean; summary?: string; error?: string; attemptId?: string; queued?: boolean }> {
    if (this.stopped) return { ok: false, error: '定时任务服务已停止，请稍后再试' };
    const job = this.store.get(username, id);
    if (!job) return { ok: false, error: '任务不存在' };
    const busy = this.attemptsStore?.activeLeaseFor(job.id);
    if (busy) {
      // 只补一条历史笔记（noteRun：不动 runCount / lastRun）——这次压根没执行，绝不冒充一次运行。
      this.store.noteRun(username, job.id, {
        at: Date.now(),
        status: 'running',
        summary: '已在运行·已排队（这次不重复执行，等在跑的那次出结果）',
        attemptId: busy.attemptId,
      });
      return { ok: true, queued: true, attemptId: busy.attemptId, summary: '已在运行·已排队' };
    }
    const recovered = this.settlePendingFinalizations(username, job, undefined, `${job.id}@manual-${Date.now()}`);
    if (recovered) {
      return {
        ok: !recovered.result.error,
        summary: recovered.result.summary,
        error: recovered.result.error,
        attemptId: recovered.attemptId,
      };
    }
    if (opts?.background) {
      const lease = this.attemptsStore?.claim(job.id, username, 'manual-' + Date.now());
      void this.runOne(username, job, 0, undefined, lease).catch((e) => {
        log.warn('后台立即运行出错（已归档进运行记录）：' + (e as Error).message);
      });
      return { ok: true, attemptId: lease?.attemptId };
    }
    const r = await this.runOne(username, job);
    return { ok: !r.error, summary: r.summary, error: r.error };
  }

}
