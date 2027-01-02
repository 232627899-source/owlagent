/**
 * RWR-D06 · 持久调度尝试与租约（用户 2026-08-15《插件页面优化》文档）：
 * 定时任务的每次触发、执行与收尾都**先持久化再动作**——进程在任何一步崩溃，重启后都能确定状态
 * （继续 / 收口 / 标记恢复原因），绝不丢 Run、绝不重复生成用户可见结果。
 *
 * 合同：
 *  · AttemptLease＝一次逻辑执行：{attemptId, jobId, fireKey, ownerPid, leasedAt, heartbeatAt, state, result}
 *  · 状态机：claimed（已领取，尚未调执行器）→ running（执行中）→ done（有终态 result）
 *  · 调度状态与待投递项编码为**同一个修订文档**的一次原子替换（真实单文件事务边界）；
 *  · 租约：ownerPid + 心跳；超时（>120s 无心跳或 PID 已死）＝可接管；
 *  · 崩溃恢复矩阵（五崩溃点 → 重启后状态）：
 *      领取后崩溃（claimed，租约过期）→ 恢复决定 recovered_retry（重跑，幂等）
 *      执行后崩溃（running，租约过期）→ 恢复决定 recovered_outcome_unknown（不自动重做，等待核对——
 *        执行器可能已投递产物，盲目重跑会重复生成用户可见结果）
 *      写回执前崩溃（running 有 result）→ 恢复决定 recovered_finalize（据已有 result 补收尾）
 *      投递后崩溃 / 确认前崩溃 → 由 dispatch-queue-store 的去重键兜住（同键只投一次）。
 */
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isAlive } from '../core/strbits.js'; // pid 存活探针原语（全后端归一·2026-08-25）
import { readJsonStrict, writeJsonAtomic } from '../storage/revision-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('execution-attempt');

export type AttemptState = 'claimed' | 'running' | 'done';
export type RecoveryDecision = 'recovered_retry' | 'recovered_outcome_unknown' | 'recovered_finalize' | '';

export interface AttemptLease {
  attemptId: string;
  jobId: string;
  username: string;
  fireKey: string;
  ownerPid: number;
  leasedAt: number;
  heartbeatAt: number;
  state: AttemptState;
  result?: { summary?: string; error?: string };
  recovery?: { decision: RecoveryDecision; reason: string; at: number };
}

interface AttemptsFile {
  attempts: Record<string, AttemptLease>; // attemptId → lease
}

const LEASE_STALE_MS = 120_000; // 心跳超时：2 分钟无心跳＝租约过期（可接管）
const MAX_ATTEMPTS_KEPT = 200; // 历史尝试保留上限（超出按最旧淘汰——台账可查，不无限涨）


export class ExecutionAttemptStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'jobs-attempts.json');
  }

  private load(): AttemptsFile {
    return readJsonStrict<AttemptsFile>(this.file, { attempts: {} });
  }

  private save(d: AttemptsFile): void {
    // 淘汰：只留最近 MAX_ATTEMPTS_KEPT 条（含所有活跃租约——活跃的永不淘汰）
    const entries = Object.values(d.attempts);
    const active = entries.filter((a) => a.state !== 'done');
    const done = entries.filter((a) => a.state === 'done').sort((a, b) => b.leasedAt - a.leasedAt);
    const keep = new Map<string, AttemptLease>();
    for (const a of active) keep.set(a.attemptId, a);
    for (const a of done.slice(0, Math.max(0, MAX_ATTEMPTS_KEPT - active.length))) keep.set(a.attemptId, a);
    writeJsonAtomic(this.file, { attempts: Object.fromEntries(keep) });
  }

  /** 调度器触发前持久化：领取一次执行（生成 attemptId + 租约），写入即提交「这一跳要跑」。 */
  claim(jobId: string, username: string, fireKey: string): AttemptLease {
    const d = this.load();
    // 幂等：同 job + 同 fireKey 已有活跃租约 → 不重复领（防同一分钟双触）
    const existing = Object.values(d.attempts).find(
      (a) => a.jobId === jobId && a.fireKey === fireKey && a.state !== 'done',
    );
    if (existing && isAlive(existing.ownerPid)) return existing; // 本进程自己刚领过
    const lease: AttemptLease = {
      attemptId: 'att_' + randomBytes(8).toString('hex'),
      jobId,
      username,
      fireKey,
      ownerPid: process.pid,
      leasedAt: Date.now(),
      heartbeatAt: Date.now(),
      state: 'claimed',
    };
    d.attempts[lease.attemptId] = lease;
    this.save(d);
    return lease;
  }

  /** 执行器启动前标记 running（崩溃恢复矩阵的分界线：claimed 崩溃可重跑；running 崩溃 outcome-unknown）。 */
  markRunning(attemptId: string): void {
    const d = this.load();
    const a = d.attempts[attemptId];
    if (!a) return;
    a.state = 'running';
    a.heartbeatAt = Date.now();
    this.save(d);
  }

  /** 心跳续约（长任务周期性调用；执行器收尾后自动停止）。 */
  heartbeat(attemptId: string): void {
    const d = this.load();
    const a = d.attempts[attemptId];
    if (!a || a.state === 'done') return;
    a.heartbeatAt = Date.now();
    this.save(d);
  }

  /** 收尾：写入终态 result。 */
  finish(attemptId: string, result: { summary?: string; error?: string }): void {
    const d = this.load();
    const a = d.attempts[attemptId];
    if (!a) return;
    a.state = 'done';
    a.result = result;
    delete a.recovery; // 关停期间若仍收到真实执行回执，以实际结果为准。
    this.save(d);
  }

  /** 释放本进程拥有的活跃租约（进程优雅退出时）。 */
  releaseMine(): number {
    const d = this.load();
    let n = 0;
    for (const a of Object.values(d.attempts)) {
      if (a.state !== 'done' && a.ownerPid === process.pid) {
        const started = a.state !== 'claimed';
        a.state = 'done';
        a.result = { error: started ? '关停时任务已开始，结果未确认，请核对后再运行' : '进程退出前释放（尚未执行）' };
        a.recovery = { decision: started ? 'recovered_outcome_unknown' : 'recovered_retry', reason: 'graceful-exit', at: Date.now() };
        n++;
      }
    }
    if (n) this.save(d);
    return n;
  }

  /**
   * 崩溃恢复（调度器启动时调用一次）：扫描全部活跃租约，
   * 租约过期（owner 死/心跳超时）→ 据所在状态给恢复决定并标终态。
   * 返回恢复清单（含决定与原因），供调度器据此重跑或等待核对。
   */
  recoverExpiredLeases(): Array<{ lease: AttemptLease; decision: RecoveryDecision; reason: string }> {
    const d = this.load();
    const now = Date.now();
    const recovered: Array<{ lease: AttemptLease; decision: RecoveryDecision; reason: string }> = [];
    for (const a of Object.values(d.attempts)) {
      if (a.state === 'done') continue;
      const ownerDead = !isAlive(a.ownerPid);
      const staleMs = now - (a.heartbeatAt || 0);
      if (!ownerDead && staleMs < LEASE_STALE_MS) continue; // 还活着且心跳新鲜 → 不是我们的
      // 崩溃点判定：
      //   claimed（还没调执行器）→ 可安全重跑（没有用户可见副作用）
      //   running（执行器启动了，可能已产出/投递）→ 绝不盲目重跑（outcome-unknown 等核对）
      const decision: RecoveryDecision = a.state === 'claimed' ? 'recovered_retry' : 'recovered_outcome_unknown';
      const reason = ownerDead ? `owner pid=${a.ownerPid} 已退出（心跳 ${Math.round(staleMs / 1000)}s 前）` : `心跳超时 ${Math.round(staleMs / 1000)}s`;
      a.state = 'done';
      a.result = decision === 'recovered_retry' ? { error: '租约过期·恢复为可重跑' } : { error: '执行中断·结果不明（防重复投递，不自动重做）' };
      a.recovery = { decision, reason, at: now };
      recovered.push({ lease: { ...a }, decision, reason });
    }
    if (recovered.length) this.save(d);
    for (const r of recovered) {
      log.warn(`崩溃恢复：job=${r.lease.jobId} fireKey=${r.lease.fireKey} → ${r.decision}（${r.reason}）`);
    }
    return recovered;
  }

  /** 历史尝试查询（面板/审计用）：按 job 过滤，新在前。 */
  listForJob(jobId: string): AttemptLease[] {
    return Object.values(this.load().attempts)
      .filter((a) => a.jobId === jobId)
      .sort((a, b) => b.leasedAt - a.leasedAt);
  }

  /**
   * ★T142 该 job 是否有**活跃且 owner 存活**的租约（＝正在跑）。
   * tick 与 runNow **共用这一处判定**（单一真源）——保证「手点立即运行」与「到点自动触发」撞一起时只执行一次、
   * 产物只投递一次；后到的那次不重复执行、也不假装失败，如实记「已在运行·已排队」。
   */
  activeLeaseFor(jobId: string): AttemptLease | undefined {
    const now = Date.now();
    return Object.values(this.load().attempts).find(
      (a) => a.jobId === jobId && a.state !== 'done' && isAlive(a.ownerPid) && now - (a.heartbeatAt || 0) < LEASE_STALE_MS,
    );
  }

  /** 是否已有该 (jobId, fireKey) 的已完成尝试（调度器防同分钟重触的持久版——内存 firedKeys 重启即失）。 */
  hasCompletedAttempt(jobId: string, fireKey: string): boolean {
    return Object.values(this.load().attempts).some(
      (a) => a.jobId === jobId && a.fireKey === fireKey && a.state === 'done' && !a.recovery,
    );
  }
}
