/**
 * RWR-S02 · 工具授权票据存储（后端侧）：生成短期随机票据、**只保存摘要**、一次性消费、Run 取消即吊销。
 *
 * 合同（与引擎 runtime/tool_authorization.py 对齐）：
 *  · issue({subject, runId, convId, tool, scope, ttlMs}) → { value(明文只出现这一次，交给下发通道), record }；
 *    存储里只有 sha256 摘要 + 绑定字段 + 过期时间；**票据值绝不写日志**。
 *  · 引擎侧按摘要验签消费（payload.toolAuth 下发摘要，明文不进引擎）；
 *    verify(value, {tool, runId, scope}) 供后端侧场景（如后续 HTTP 工具网关）复用同一存储。
 *  · invalidateRun(runId)：Run 取消/结束时未消费票据全部吊销（防「取消后又拿旧票冒用」）。
 *  · 决策留痕：issue/consume/deny 各记一条去敏审计（主体用摘要、绝不含票据值与资源内容）。
 */
import { randomBytes, createHash } from 'node:crypto';
import { createLogger } from '../core/logger.js';

const log = createLogger('tool-auth');

export interface TicketRecord {
  id: string;
  subjectDigest: string;
  runId: string;
  convId?: string;
  tool: string;
  scope?: string | string[] | null;
  expiresAt: number;
  consumed: boolean;
  revoked?: boolean;
  callId?: string;
  issuedAt: number;
}

export interface IssueInput {
  subject: string;
  runId: string;
  convId?: string;
  tool: string;
  scope?: string | string[] | null;
  ttlMs?: number;
  callId?: string;
}

const digest = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 32);
const subjectDigest = (s: string): string => createHash('sha1').update(String(s || '')).digest('hex').slice(0, 8);

const PATH_SCOPED_TOOLS = new Set(['write_file', 'edit_file', 'copy_file', 'delete_file', 'edit_document']);

function matchesScope(tool: string, granted: string, actual: string): boolean {
  if (actual === granted) return true;
  if (!PATH_SCOPED_TOOLS.has(tool)) return false;
  const pfx = granted.replace(/[\\/]+$/, '');
  return pfx.length > 0 && (actual.startsWith(pfx + '/') || actual.startsWith(pfx + '\\'));
}

export class ToolAuthorizationStore {
  /** id → 记录（存摘要的映射经 digestIndex 反查）。内存态：票据都是分钟级短寿命，重启即作废（Run 也随重启终结）。 */
  private byId = new Map<string, TicketRecord>();
  private digestIndex = new Map<string, string>();

  issue(input: IssueInput): { value: string; record: TicketRecord } {
    const value = randomBytes(32).toString('base64url');
    const id = 'tk_' + randomBytes(8).toString('hex');
    const record: TicketRecord = {
      id,
      subjectDigest: subjectDigest(input.subject),
      runId: String(input.runId || ''),
      convId: input.convId,
      tool: String(input.tool || ''),
      scope: input.scope ?? null,
      expiresAt: Date.now() + Math.max(30_000, Math.min(input.ttlMs ?? 10 * 60_000, 60 * 60_000)),
      consumed: false,
      callId: input.callId,
      issuedAt: Date.now(),
    };
    this.byId.set(id, record);
    this.digestIndex.set(digest(value), id);
    log.info(`issue tool=${record.tool} run=${record.runId.slice(0, 24)} subject=${record.subjectDigest} ttl=${record.expiresAt - record.issuedAt}ms`);
    return { value, record };
  }

  /** 按票据明文验签（后端侧场景）；六类不符全拒，且拒绝原因可审计。 */
  verify(
    value: string,
    expect: { tool: string; runId?: string; scope?: string | null },
  ): { ok: true; record: TicketRecord } | { ok: false; reason: string } {
    const id = this.digestIndex.get(digest(String(value || '')));
    if (!id) return { ok: false, reason: 'unknown-ticket' };
    const r = this.byId.get(id);
    if (!r) return { ok: false, reason: 'unknown-ticket' };
    if (r.revoked) return { ok: false, reason: 'revoked' };
    if (r.consumed) return { ok: false, reason: 'replayed' };
    if (Date.now() > r.expiresAt) return { ok: false, reason: 'expired' };
    if (r.tool && expect.tool && r.tool !== expect.tool) return { ok: false, reason: 'tool-mismatch' };
    if (expect.runId && r.runId && r.runId !== expect.runId) return { ok: false, reason: 'run-mismatch' };
    if (expect.scope !== undefined && r.scope != null) {
      const actualScope = expect.scope === null ? null : String(expect.scope);
      const okScope =
        actualScope === null
          ? false
          : Array.isArray(r.scope)
            ? r.scope.some((g) => matchesScope(r.tool, String(g), actualScope))
            : matchesScope(r.tool, String(r.scope), actualScope);
      if (!okScope) return { ok: false, reason: 'scope-widened' };
    }
    return { ok: true, record: r };
  }

  /** 消费（一次性）：verify 通过即标记 consumed；再验即 replay。 */
  consume(value: string, expect: { tool: string; runId?: string; scope?: string | null }): { ok: true; record: TicketRecord } | { ok: false; reason: string } {
    const v = this.verify(value, expect);
    if (!v.ok) {
      log.info(`deny reason=${v.reason} tool=${expect.tool} run=${String(expect.runId || '').slice(0, 24)}`);
      return v;
    }
    v.record.consumed = true;
    log.info(`consume id=${v.record.id} tool=${v.record.tool} run=${v.record.runId.slice(0, 24)}`);
    return v;
  }

  /** Run 取消/收尾：吊销该 Run 全部未消费票据，返回吊销数。 */
  invalidateRun(runId: string): number {
    let n = 0;
    for (const r of this.byId.values()) {
      if (r.runId === runId && !r.consumed && !r.revoked) {
        r.revoked = true;
        n++;
      }
    }
    if (n) log.info(`invalidateRun run=${runId.slice(0, 24)} revoked=${n}`);
    return n;
  }

  /** 摘要化下发（给引擎的 payload.toolAuth：绝不含票据明文，并剔除已过期票据）。 */
  toEnginePayload(runId: string): { run_id: string; tickets: Array<{ id: string; digest: string; tool: string; scope: string | string[] | null; expires_at: number; run_id: string }> } {
    const now = Date.now();
    this.pruneStale(now);
    const tickets = [...this.byId.values()]
      .filter((r) => r.runId === runId && !r.revoked && !r.consumed && r.expiresAt > now)
      .map((r) => ({ id: r.id, digest: r.id.slice(3, 35), tool: r.tool, scope: r.scope ?? null, expires_at: r.expiresAt, run_id: r.runId }));
    return { run_id: runId, tickets };
  }

  /** 吊销同名 convId 下非当前主体的挂起确认票（防止跨用户 convId 碰撞冒领）。 */
  revokeForeignPending(convId: string, subject: string): number {
    const expected = subjectDigest(subject);
    let n = 0;
    for (const r of this.byId.values()) {
      if (r.convId === convId && r.runId === `pending:${convId}` && r.subjectDigest !== expected && !r.revoked && !r.consumed) {
        r.revoked = true;
        n++;
      }
    }
    return n;
  }

  private pruneStale(now: number): void {
    if (this.byId.size <= 256) return;
    const deadIds = new Set<string>();
    for (const [id, r] of this.byId) {
      if (r.consumed || r.revoked || now > r.expiresAt) {
        this.byId.delete(id);
        deadIds.add(id);
      }
    }
    if (deadIds.size > 0) {
      for (const [dg, id] of this.digestIndex) {
        if (deadIds.has(id)) this.digestIndex.delete(dg);
      }
    }
  }

  /** 把「按对话挂起」的确认票转移到具体 Run（确认发生在两轮之间，jobId 到 spawn 时才已知）。 */
  transferPending(convId: string, runId: string): number {
    let n = 0;
    for (const r of this.byId.values()) {
      if (r.convId === convId && r.runId === `pending:${convId}` && !r.revoked && !r.consumed) {
        r.runId = runId;
        n++;
      }
    }
    return n;
  }
}
