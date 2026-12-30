/**
 * RWR-R07 · 版本化规范事件记录（JournalRecord 合同·后端 TypeScript 侧）。
 * 与 engine/owlagent_engine/runtime/journal_record.py **同一模式校验**——共享样例 v1.json 双端产生相同结果。
 *
 * 合同：
 *  · 版本：record.version=1（未知版本拒绝）；未知**可选**字段保留不丢（前向兼容）；
 *  · 必填：recordId（全局唯一）、ordinal（同流单调递增）、ts（毫秒）、runId、workId、kind；
 *  · kind 枚举：至少覆盖 work.accepted / run.queued / run.started / output.appended /
 *    tool.requested / tool.authorized / tool.started / tool.finished / run.stopRequested /
 *    run.finished / recovery.planned / module.ready / config.switched；
 *  · 条件必填：tool.requested/authorized/started/finished 需 callId；run.started 需 model；
 *  · 旧协议适配只位于边界（jobs.ts / cli.py 的 emit 层）——本模块只管规范记录的校验与追加。
 */

export const JOURNAL_VERSION = 1;

export type JournalKind =
  | 'work.accepted'
  | 'run.queued'
  | 'run.started'
  | 'output.appended'
  | 'tool.requested'
  | 'tool.authorized'
  | 'tool.started'
  | 'tool.finished'
  | 'run.stopRequested'
  | 'run.finished'
  | 'recovery.planned'
  | 'module.ready'
  | 'config.switched';

const KINDS: ReadonlySet<string> = new Set<JournalKind>([
  'work.accepted', 'run.queued', 'run.started', 'output.appended',
  'tool.requested', 'tool.authorized', 'tool.started', 'tool.finished',
  'run.stopRequested', 'run.finished', 'recovery.planned', 'module.ready', 'config.switched',
]);

/** 条件必填字段表：kind → 需要的额外字段名列表。 */
const REQUIRED_FIELDS: Record<string, string[]> = {
  'tool.requested': ['callId', 'tool'],
  'tool.authorized': ['callId'],
  'tool.started': ['callId'],
  'tool.finished': ['callId'],
  'run.started': ['model'],
};

export interface JournalRecord {
  version: number;
  recordId: string;
  ordinal: number;
  ts: number;
  runId: string;
  workId: string;
  kind: JournalKind;
  attemptId?: string;
  callId?: string;
  tool?: string;
  ticketId?: string;
  model?: string;
  outcome?: unknown;
  text?: string;
  status?: string;
  reason?: string;
  decision?: string;
  moduleId?: string;
  revisionId?: string;
  subject?: string;
  [key: string]: unknown; // 前向兼容：未知字段保留不丢
}

export type ValidateResult = { ok: true } | { ok: false; error: string };

/** 校验一条记录（不含序号/去重——那些由流级方法管）。 */
export function validateRecord(rec: unknown): ValidateResult {
  if (typeof rec !== 'object' || rec === null) return { ok: false, error: 'record 必须是对象' };
  const r = rec as Record<string, unknown>;
  if (r.version !== JOURNAL_VERSION) return { ok: false, error: `版本不符（期望 ${JOURNAL_VERSION}，实际 ${r.version}）——拒绝` };
  if (typeof r.recordId !== 'string' || !r.recordId) return { ok: false, error: 'recordId 必填（全局唯一字符串）' };
  if (typeof r.ordinal !== 'number' || r.ordinal < 1) return { ok: false, error: 'ordinal 必填（同流单调递增正整数）' };
  if (typeof r.ts !== 'number' || r.ts < 1) return { ok: false, error: 'ts 必填（Unix 毫秒）' };
  if (typeof r.runId !== 'string' || !r.runId) return { ok: false, error: 'runId 必填' };
  if (typeof r.workId !== 'string' || !r.workId) return { ok: false, error: 'workId 必填' };
  if (typeof r.kind !== 'string' || !KINDS.has(r.kind)) return { ok: false, error: `未知 kind「${r.kind}」（不在 ${KINDS.size} 种合同事件里）` };
  const req = REQUIRED_FIELDS[r.kind] || [];
  for (const f of req) {
    if (!r[f]) return { ok: false, error: `kind「${r.kind}」的条件必填字段「${f}」缺失` };
  }
  return { ok: true };
}

/**
 * 流级追加（单调 + 去重）：把一条记录追加进已有流。
 *  · ordinal 必须 **恰好 = 上条的 +1**（不跳号、不倒退、不重复）；
 *  · recordId 重复 → 幂等跳过（返回 ok，不追加——重放安全）；
 *  · 未知可选字段原样保留（前向兼容）。
 */
export function appendToStream(
  stream: JournalRecord[],
  rec: JournalRecord,
): { ok: true; appended: boolean } | { ok: false; error: string } {
  const v = validateRecord(rec);
  if (!v.ok) return v;
  // recordId 去重（幂等：同一 recordId 再来 = 重放，跳过不追加）
  if (stream.some((x) => x.recordId === rec.recordId)) return { ok: true, appended: false };
  const lastOrdinal = stream.length ? stream[stream.length - 1].ordinal : 0;
  if (rec.ordinal !== lastOrdinal + 1) {
    return { ok: false, error: `序号不连续：期望 ${lastOrdinal + 1}，实际 ${rec.ordinal}（不跳号·不倒退·不重复）` };
  }
  stream.push(rec);
  return { ok: true, appended: true };
}

/** 批量校验一个记录流（共享样例用它）。 */
export function validateStream(records: unknown[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const seen = new Set<string>();
  let expectOrdinal = 1;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const v = validateRecord(r);
    if (!v.ok) {
      errors.push(`[${i}] ${v.error}`);
      continue;
    }
    const rec = r as JournalRecord;
    if (seen.has(rec.recordId)) {
      errors.push(`[${i}] recordId 重复：${rec.recordId}`);
      continue;
    }
    seen.add(rec.recordId);
    if (rec.ordinal !== expectOrdinal) {
      errors.push(`[${i}] 序号不连续：期望 ${expectOrdinal}，实际 ${rec.ordinal}`);
    }
    expectOrdinal = rec.ordinal + 1;
  }
  return { ok: errors.length === 0, errors };
}
