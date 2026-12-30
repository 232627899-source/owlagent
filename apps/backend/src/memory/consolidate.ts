/**
 * 记忆·整并（优化清单第 5 条·2026-09-21）：把「意思相同、只是换了说法」的几条记忆合成一条，原句归档（archive.ts）。
 *   哪几条算一组：复用 #432 的近义重复体检（向量余弦 / 双向 token 覆盖·findNearDuplicates），本文件不另起一套判等。
 *   合成句由**用户自己的模型**写（与后台纯文字加工同一条 lane：runEngineChatText plainText·batch），
 *   写完再过一道确定性守卫 preservesTokens：来源里的数字串 / 英文词一个都不许丢（信息只增不减·绝不丢字）；
 *   守不住、模型说「这组不是一件事」、解析不出、没模型 —— 那一组原样不动、如实记进 skipped，绝不编、绝不静默。
 *
 * 纯函数（buildConsolidatePrompt / parseConsolidateReply / preservesTokens）可离线钉门禁；runConsolidation 只做编排，
 * 三个依赖（找组 / 问模型 / 落库）由调用方注入，单测用桩、生产在 bootstrap 接真件。
 */

export interface ConsolidateGroupInput {
  kind: 'fact' | 'preference';
  items: Array<{ at: number; text: string }>;
}

export interface ConsolidateSkip {
  group: number;
  reason: string;
}

export interface ConsolidateReport {
  /** 体检出的组数（≥2 条一组）。 */
  groups: number;
  /** 真合成了几条（每组一条）。 */
  merged: number;
  /** 归档了几条来源。 */
  archived: number;
  skipped: ConsolidateSkip[];
  /** 没模型 / 模型没答上来时为 false（此时 merged 必为 0，skipped 逐组写明原因）。 */
  model: boolean;
  /** 一句人话（面板直接显示）。 */
  note: string;
}

export const MAX_GROUPS_PER_RUN = 12;
export const MAX_MERGED_CHARS = 300;

export function buildConsolidatePrompt(groups: ConsolidateGroupInput[]): { system: string; user: string } {
  const system = [
    '你是记忆整理助手。下面每一组是同一个用户的几条备忘，它们**可能**是同一件事换了几种说法。',
    '任务：每组合成**一句**，把这几条里的全部信息（人名、数字、日期、格式、地点、要求）一个不落地并进去，不许新增任何原文没有的信息，不许概括掉细节，用原来的语言，不超过 200 字。',
    '如果一组里其实是**不同的事**（比如两个客户、两个不同要求），这组不要合，text 留空字符串。',
    '只输出 JSON 数组，不要任何解释：[{"group": 1, "text": "合成后的一句"}, {"group": 2, "text": ""}]',
  ].join('\n');
  const user = groups
    .map((g, i) => `第 ${i + 1} 组（${g.kind === 'preference' ? '偏好' : '事实'}）：\n${g.items.map((it, k) => `  ${k + 1}. ${it.text}`).join('\n')}`)
    .join('\n\n');
  return { system, user };
}

/** 从模型回复里抠出 JSON 数组（容忍代码围栏与前后废话）；解析不出回空数组。 */
export function parseConsolidateReply(raw: string): Array<{ group: number; text: string }> {
  const s = (raw || '').replace(/```[a-zA-Z]*/g, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(s.slice(a, b + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Array<{ group: number; text: string }> = [];
  for (const x of parsed) {
    if (!x || typeof x !== 'object') continue;
    const g = Number((x as { group?: unknown }).group);
    const t = (x as { text?: unknown }).text;
    if (!Number.isInteger(g) || g < 1) continue;
    out.push({ group: g, text: typeof t === 'string' ? t.trim() : '' });
  }
  return out;
}

/** 来源里的「硬信息」：≥2 位的数字串（电话 / 金额 / 日期 / 型号）+ ≥2 字符的英文词（型号 / 缩写 / 格式名）。 */
export function hardTokens(text: string): string[] {
  const t = (text || '').toLowerCase();
  const nums = t.match(/\d[\d.\-:/]*\d/g) || [];
  const words = t.match(/[a-z][a-z0-9_+#-]{1,}/g) || [];
  return [...new Set([...nums, ...words])];
}

/** 合成句必须包含每条来源的全部硬信息（大小写不敏感）；缺一个就判「丢字」。 */
export function preservesTokens(sources: string[], merged: string): { ok: boolean; missing: string[] } {
  const m = (merged || '').toLowerCase();
  const missing: string[] = [];
  for (const s of sources) for (const tok of hardTokens(s)) if (!m.includes(tok)) missing.push(tok);
  return { ok: missing.length === 0, missing: [...new Set(missing)] };
}

export interface ConsolidateDeps {
  /** 找出近义重复的组（#432 体检）。 */
  groups: () => Promise<ConsolidateGroupInput[]>;
  /** 问用户自己的模型；没模型 / 出错时抛错或回空串。 */
  ask: (system: string, user: string) => Promise<string>;
  /** 落一组：来源 at 们 + 合成句 → 归档了几条；null＝这组落不了（时效不一、来源没了…）。 */
  apply: (kind: 'fact' | 'preference', ats: number[], text: string) => { archived: number } | null;
  maxGroups?: number;
}

export async function runConsolidation(deps: ConsolidateDeps): Promise<ConsolidateReport> {
  const all = (await deps.groups()).filter((g) => g.items.length >= 2);
  const groups = all.slice(0, deps.maxGroups ?? MAX_GROUPS_PER_RUN);
  const rep: ConsolidateReport = { groups: all.length, merged: 0, archived: 0, skipped: [], model: true, note: '' };
  if (!groups.length) {
    rep.note = '没有发现意思相同的记忆，不需要整并。';
    return rep;
  }
  const { system, user } = buildConsolidatePrompt(groups);
  let raw = '';
  try {
    raw = await deps.ask(system, user);
  } catch (e) {
    rep.model = false;
    rep.skipped = groups.map((_, i) => ({ group: i + 1, reason: `模型没答上来：${(e as Error).message || String(e)}` }));
    rep.note = `找到 ${all.length} 组意思相同的记忆，但模型没答上来（${(e as Error).message || String(e)}），这次一条都没动。`;
    return rep;
  }
  const replies = new Map(parseConsolidateReply(raw).map((r) => [r.group, r.text]));
  if (!replies.size) {
    rep.model = false;
    rep.skipped = groups.map((_, i) => ({ group: i + 1, reason: '模型回复解析不出 JSON' }));
    rep.note = `找到 ${all.length} 组意思相同的记忆，但模型的回复读不出结果，这次一条都没动。`;
    return rep;
  }
  groups.forEach((g, i) => {
    const n = i + 1;
    const text = (replies.get(n) || '').trim();
    if (!text) {
      rep.skipped.push({ group: n, reason: replies.has(n) ? '模型判断这组不是同一件事' : '模型没给这组结果' });
      return;
    }
    if (text.length > MAX_MERGED_CHARS) {
      rep.skipped.push({ group: n, reason: `合成句太长（${text.length} 字）` });
      return;
    }
    const guard = preservesTokens(g.items.map((it) => it.text), text);
    if (!guard.ok) {
      rep.skipped.push({ group: n, reason: `合成句丢了硬信息：${guard.missing.slice(0, 4).join('、')}` });
      return;
    }
    const r = deps.apply(g.kind, g.items.map((it) => it.at), text);
    if (!r) {
      rep.skipped.push({ group: n, reason: '这组时效 / 情境不一致或来源已变动，没合' });
      return;
    }
    rep.merged += 1;
    rep.archived += r.archived;
  });
  const more = all.length > groups.length ? `（还有 ${all.length - groups.length} 组下次再整）` : '';
  rep.note = rep.merged
    ? `整并了 ${rep.merged} 组：合成 ${rep.merged} 条，原来的 ${rep.archived} 条已归档（可恢复）${rep.skipped.length ? `；${rep.skipped.length} 组没动（${rep.skipped.map((s) => s.reason).slice(0, 2).join('；')}）` : ''}${more}`
    : `找到 ${all.length} 组，但一组都没合（${rep.skipped.map((s) => s.reason).slice(0, 3).join('；')}）${more}`;
  return rep;
}
