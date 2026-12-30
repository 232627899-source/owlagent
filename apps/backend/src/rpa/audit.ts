import path from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, renameSync } from 'node:fs';
import { createLogger } from '../core/logger.js';

const log = createLogger('rpa-audit');

/**
 * RPA 操作审计（2026-08-18·团队多人用）：谁在什么时候改了/跑了/删了哪个流程，留一份可回看的痕。
 *
 * 设计要点：
 *  - **独立 JSONL 文件** `<数据根>/rpa/audit.log`（一行一条），与流程/运行账分家——读写互不拖累。
 *  - **轮转同款规则**：超 5MB 把当前文件转成 audit.log.1（旧 .1 让位丢弃），只留「当前+上一份」。
 *  - **绝不记凭据明文**：调用方把已知的凭据值（secret 值清单）一并交来，落盘前逐个打码成 ***；
 *    摘要本身只讲「改了几步/跑了几个」，不堆参数——双保险。
 *  - **尽力而为**：record 任何异常只记日志绝不抛回路由主流程（审计写失败不能拖垮一次正常操作）。
 *  - **纯只读查询**：list 只读文件，最新在前。
 */
export interface RpaAuditEntry {
  /** 时间（毫秒）。 */
  at: number;
  /** 操作人（requireAuth 里的用户名）。 */
  user: string;
  /** 动作（create/update/delete/run/dry-run/import/save-template/archive/unarchive…）。 */
  action: string;
  /** 对象流程名（空串＝不带对象，如导入前失败的兜底）。 */
  flow: string;
  /** 一句话摘要（改了几步/跑了几个·绝不含凭据明文）。 */
  summary: string;
}

/** 单文件体量上限（超了轮转）。 */
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
/** 打码替身：凭据值绝不进审计。 */
export const MASK = '***';
const MAX_FIELD = 160;

export function auditFilePath(dataRoot: string): string {
  return path.join(dataRoot, 'rpa', 'audit.log');
}

function clamp(v: unknown, max = MAX_FIELD): string {
  return (typeof v === 'string' ? v : '').trim().slice(0, max);
}

/** 把摘要里出现的已知凭据值逐个替换成 ***（防参数明文把密码带进审计）。 */
export function maskSecrets(text: string, secrets: Array<string | undefined | null>): string {
  let out = text;
  for (const s of secrets || []) {
    const v = typeof s === 'string' ? s.trim() : '';
    if (v.length >= 4 && out.includes(v)) out = out.split(v).join(MASK); // 太短的值不替换（会把摘要打花）
  }
  return out;
}

/** 记一条审计（尽力而为·绝不抛）。secrets＝已知凭据值清单，落盘前打码。 */
export function recordRpaAudit(
  dataRoot: string,
  e: { user?: string; action?: string; flow?: string; summary?: string; secrets?: Array<string | undefined | null> },
  maxBytes = AUDIT_MAX_BYTES,
): void {
  try {
    const file = auditFilePath(dataRoot);
    const entry: RpaAuditEntry = {
      at: Date.now(),
      user: clamp(e.user, 64),
      action: clamp(e.action, 32),
      flow: clamp(e.flow),
      summary: maskSecrets(clamp(e.summary, 300), e.secrets || []),
    };
    const line = JSON.stringify(entry) + '\n';
    try {
      if (existsSync(file) && statSync(file).size + line.length > maxBytes) {
        renameSync(file, file + '.1'); // 轮转：旧的 .1 让位丢弃（同款规则：只留当前+上一份）
      }
    } catch { /* 轮转失败照常追加（绝不因轮转丢新记录 */ }
    mkdirSync(path.dirname(file), { recursive: true }); // 数据根下 rpa/ 可能还没建（首次写审计）
    appendFileSync(file, line, 'utf8');
  } catch (err) {
    log.warn('RPA 审计写入失败（不影响本次操作）：' + (err as Error).message);
  }
}

/** 模板热度（2026-08-18·从审计账真算）：数每个模板被实例化过多少次（内置+团队一起排）。
 *  只认 action==='instantiate' 的真实记录；一条都没有返回空（概览「模板热度」整块不显示·绝不编造）。
 *  排序：次数多的在前，同次数按名字稳定排（结果可复现）。 */
export function templateHeatFromAudit(
  entries: Array<{ action?: string; flow?: string }>,
  topN = 5,
): Array<{ name: string; count: number }> {
  const m = new Map<string, number>();
  for (const e of entries || []) {
    if (e?.action !== 'instantiate') continue;
    const n = String(e.flow || '').trim();
    if (!n) continue;
    m.set(n, (m.get(n) || 0) + 1);
  }
  return [...m.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
    .slice(0, Math.max(1, topN));
}

/** 只读查询：最近 limit 条（新→旧·当前文件与 .1 拼起来取尾部；损坏行跳过不连累）。 */
export function listRpaAudit(dataRoot: string, limit = 30): RpaAuditEntry[] {
  const file = auditFilePath(dataRoot);
  const lines: string[] = [];
  for (const f of [file + '.1', file]) {
    try {
      if (existsSync(f)) lines.push(...readFileSync(f, 'utf8').split('\n'));
    } catch { /* 读不到就当没有 */ }
  }
  const out: RpaAuditEntry[] = [];
  for (const ln of lines) {
    const t = ln.trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t) as RpaAuditEntry;
      if (j && typeof j.at === 'number' && j.user) out.push(j);
    } catch { /* 损坏行跳过 */ }
  }
  return out.reverse().slice(0, Math.max(1, limit));
}
