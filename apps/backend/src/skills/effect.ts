/**
 * 技能成效账（优化清单第 6 条·2026-09-21）：把「哪一轮自动应用了哪些技能」（skill-audit.json）和「用户对那条回复点了 👍 / 👎」
 * （会话里助手消息的 feedback）对上，算出每个技能：用了几次、被赞几次、被踩几次、最近一次什么时候、被踩时用户写的原因。
 *
 * 对账钥匙＝ convId + assistantAt：网页对话每轮请求都带前端给助手消息定的时间戳（T115·作业收尾权威落库用的就是它），
 * 审计记录顺手记下这两样，就能与会话里那条助手消息**精确**对上——不靠「时间差不多」猜。
 * 老审计条目（没记 convId/assistantAt）照样计入「用了几次」，只是对不上赞踩（如实标 unmatched）。
 * 纯函数：不读盘不写盘，两份数据由路由传入。
 */
import type { SkillAuditEntry } from './audit.js';

export interface EffectConv {
  id: string;
  messages: Array<{ role: string; at?: number; feedback?: { rating?: string; reason?: string; at?: number } }>;
}

export interface SkillEffectRow {
  name: string;
  /** 审计里出现过几轮（＝自动应用了几次）。 */
  applied: number;
  up: number;
  down: number;
  lastAt: number;
  /** 被踩时用户写的原因（最新在前，最多 5 条）。 */
  downReasons: string[];
}

export interface SkillEffectReport {
  skills: SkillEffectRow[];
  /** 每条审计的对账结果（与 listAudit 同序）：outcome 缺省＝那条回复没被评价过或对不上。 */
  entries: Array<{ at: number; outcome?: 'up' | 'down'; matched: boolean }>;
  /** 审计条目总数 / 能对上会话消息的条数 / 其中被评价过的条数。 */
  total: number;
  matched: number;
  rated: number;
  note: string;
}

const MAX_REASONS = 5;

export function computeSkillEffects(audit: SkillAuditEntry[], convs: EffectConv[]): SkillEffectReport {
  // convId → (assistantAt → feedback)
  const byConv = new Map<string, Map<number, { rating?: string; reason?: string }>>();
  for (const c of convs) {
    const m = new Map<number, { rating?: string; reason?: string }>();
    for (const msg of c.messages || []) if (msg.role === 'assistant' && typeof msg.at === 'number') m.set(msg.at, msg.feedback || {});
    byConv.set(c.id, m);
  }
  const rows = new Map<string, SkillEffectRow>();
  const entries: SkillEffectReport['entries'] = [];
  let matched = 0;
  let rated = 0;
  for (const e of audit) {
    const msgs = e.convId ? byConv.get(e.convId) : undefined;
    const fb = msgs && typeof e.assistantAt === 'number' ? msgs.get(e.assistantAt) : undefined;
    const has = fb !== undefined;
    const outcome = fb?.rating === 'up' ? 'up' : fb?.rating === 'down' ? 'down' : undefined;
    if (has) matched += 1;
    if (outcome) rated += 1;
    entries.push({ at: e.at, matched: has, ...(outcome ? { outcome } : {}) });
    for (const s of e.skills || []) {
      const name = (s.name || '').trim();
      if (!name) continue;
      const row = rows.get(name) || { name, applied: 0, up: 0, down: 0, lastAt: 0, downReasons: [] };
      row.applied += 1;
      if (e.at > row.lastAt) row.lastAt = e.at;
      if (outcome === 'up') row.up += 1;
      if (outcome === 'down') {
        row.down += 1;
        const reason = (fb?.reason || '').trim();
        if (reason && row.downReasons.length < MAX_REASONS && !row.downReasons.includes(reason)) row.downReasons.push(reason);
      }
      rows.set(name, row);
    }
  }
  const skills = [...rows.values()].sort((a, b) => b.applied - a.applied || b.lastAt - a.lastAt || a.name.localeCompare(b.name));
  const note = !audit.length
    ? '还没有自动调用记录。'
    : rated
      ? `${audit.length} 轮自动调用里，${rated} 轮的回复被你评价过（${matched} 轮能与会话对上）。`
      : `${audit.length} 轮自动调用，回复都还没被评价过——在回复下面点 👍 / 👎，这里就能看出哪个技能好用。`;
  return { skills, entries, total: audit.length, matched, rated, note };
}
