/**
 * 记忆的「时效 / 情境」（2026-09-21·用户：「很多信息是及时性的，过了那个时间或者过了那件事就没用了，
 * 要具体问题具体分析，不能张冠李戴，乱套用错误的信息」）。
 *
 * 此前每条记忆只有正文、重要度、记录时间——「张总这单要蓝色」和「我姓王」在系统眼里是同一种东西，
 * 都是永久事实，语义召回一开就把别的事上的备忘往当前对话里塞。这里给记忆分三类，并把「该不该进本轮」做成
 * **确定性**判断（不靠模型），召回前先过这道门，再算相关度：
 *
 *   · durable（长期）：偏好、身份、公司信息、交付口径——跨所有对话，不过期。**旧条目没有字段＝长期**（逐字节零回归）。
 *   · situational（一事一议）：绑定某件事——只在**记下它的那次对话**里生效，或用户在别的对话里**再次提到那件事**
 *     （topic 命中）时生效；其余情况不管语义多像都不进。
 *   · temporal（有时限）：带到期日 validUntil——过期就不进（面板里仍看得见、可恢复）。
 *
 * 保守口径：分不清就按「一事一议」记（宁可它在别的事上想不起来——你一提就有，也绝不跨事件乱套）；
 * 有时限却解析不出日期的，降为一事一议（有情境）或长期（没情境），绝不凭空编一个日期。
 * 纯函数或只就地改条目字段、零 IO、now 可注入：门禁离线可验。store.ts 只留「读盘 → 调这里 → 写盘」的薄壳。
 */
import { tokenize, coverage } from './text-match.js';

export type MemoryValidity = 'durable' | 'situational' | 'temporal';

/** 落在记忆条目上的四个可选字段（写端归一后才落盘；旧条目一个都没有）。 */
export interface ValidityFields {
  validity?: MemoryValidity;
  /** 一事一议：记下它的那次对话/通道会话的键（如 conv:<id>）。长期条目也可带（只作「在哪儿学到的」备注，不参与门禁）。 */
  scopeId?: string;
  /** 一事一议：那件事的短名（客户 / 项目 / 事件），用户在别的对话里再提到它就重新生效。 */
  topic?: string;
  /** 有时限：到期时刻（ms）；过了就不再注入。 */
  validUntil?: number;
}

/** 本轮召回的情境：当前对话/会话键 + 当轮用户话（判「有没有再提到那件事」用）。 */
export interface RecallScope {
  scopeId?: string;
  text?: string;
  now?: number;
}

export type Admission = 'ok' | 'expired' | 'out-of-scope';

const VALIDITIES = new Set<MemoryValidity>(['durable', 'situational', 'temporal']);
const MAX_TOPIC = 60;
const MAX_SCOPE_ID = 120;
/** 一事一议靠「再提到那件事」重新生效时，topic 的分词被当轮话覆盖到多少才算提到（多词话题）。 */
const TOPIC_COVER = 0.6;

export function normalizeValidity(v: unknown): MemoryValidity | undefined {
  return typeof v === 'string' && VALIDITIES.has(v as MemoryValidity) ? (v as MemoryValidity) : undefined;
}

export function normalizeTopic(v: unknown): string | undefined {
  const s = (typeof v === 'string' ? v : '').trim().replace(/\s+/g, ' ').slice(0, MAX_TOPIC);
  return s || undefined;
}

export function normalizeScopeId(v: unknown): string | undefined {
  const s = (typeof v === 'string' ? v : '').trim().slice(0, MAX_SCOPE_ID);
  return s || undefined;
}

/** 一天的最后一刻（本机时区）——「本周内」「月底前」这类到期都按当天结束算。 */
function endOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}
function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}
function endOfMonth(y: number, m: number): Date {
  return new Date(y, m + 1, 0);
}
/** 造一个绝对日期：月 / 日超出范围（2026-13-99）一律认不出——JS 的 Date 会把它悄悄进位成别的日子，那就是「编日期」。 */
function mkDate(y: number, m: number, d: number): Date | undefined {
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  const dt = new Date(y, m - 1, d);
  return dt.getMonth() === m - 1 && dt.getDate() === d ? dt : undefined;
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function cnNumber(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 2 && s[1] === '十') return CN_NUM[s[0]] * 10;
  if (s.length === 2 && s[0] === '十') return 10 + CN_NUM[s[1]];
  if (s.length === 3 && s[1] === '十') return CN_NUM[s[0]] * 10 + CN_NUM[s[2]];
  return CN_NUM[s] ?? NaN;
}
const WEEKDAY: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };

/**
 * 把「到期」写法解析成时刻（本机时区、当天结束）。认三种：
 *  · 时间戳（ms，> 2001 年）；
 *  · 绝对日期：2026-09-26 / 2026/9/26 / 2026年9月26日 / 9月26日（没写年＝今年，已过去超过一天就算明年）；
 *  · 相对说法：今天 / 明天 / 后天 / 本周·这周·这星期·周末 / 下周 / 本月·这个月·月底·月内 / 下个月 / 本季度 / 今年·年底 /
 *    N 天(内|后) / N 周 / N 个月 / 周X·星期X(前)（本周还没到的那天，已过就是下周那天）。
 * 认不出 → undefined（绝不凭空编一个日期）。
 */
export function parseValidUntil(v: unknown, now: number = Date.now()): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) && v > 1e12 ? Math.floor(v) : undefined;
  const raw = (typeof v === 'string' ? v : '').trim();
  if (!raw) return undefined;
  const t = new Date(now);
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate());
  let m: RegExpExecArray | null;
  // 绝对日期
  if ((m = /^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/.exec(raw))) {
    const d = mkDate(Number(m[1]), Number(m[2]), Number(m[3]));
    return d ? endOfDay(d) : undefined;
  }
  if ((m = /^(\d{1,2})月(\d{1,2})日?(?:前|之前|以前)?$/.exec(raw))) {
    let d = mkDate(today.getFullYear(), Number(m[1]), Number(m[2]));
    if (d && d.getTime() < today.getTime() - 86_400_000) d = mkDate(today.getFullYear() + 1, Number(m[1]), Number(m[2]));
    return d ? endOfDay(d) : undefined;
  }
  const s = raw.replace(/[（(].*?[)）]/g, '').replace(/\s+/g, '');
  const rel = s.replace(/(之前|以前|以内|之内|内|前|为止|截止|截至|到|结束)$/g, '');
  if (/^(今天|今日|今晚|当天|本日)$/.test(rel)) return endOfDay(today);
  if (/^(明天|明日)$/.test(rel)) return endOfDay(addDays(today, 1));
  if (/^(后天)$/.test(rel)) return endOfDay(addDays(today, 2));
  if (/^(本周|这周|这个周|这星期|本星期|周末|这周末|本周末|周内)$/.test(rel)) {
    const dow = today.getDay(); // 0=周日
    return endOfDay(addDays(today, dow === 0 ? 0 : 7 - dow));
  }
  if (/^(下周|下星期|下个星期|下周末)$/.test(rel)) {
    const dow = today.getDay();
    return endOfDay(addDays(today, (dow === 0 ? 0 : 7 - dow) + 7));
  }
  if (/^(本月|这个月|这月|月底|月内|本月底)$/.test(rel)) return endOfDay(endOfMonth(today.getFullYear(), today.getMonth()));
  if (/^(下个月|下月|下月底)$/.test(rel)) return endOfDay(endOfMonth(today.getFullYear(), today.getMonth() + 1));
  if (/^(本季度|这个季度|季度末)$/.test(rel)) return endOfDay(endOfMonth(today.getFullYear(), today.getMonth() - (today.getMonth() % 3) + 2));
  if (/^(今年|年底|本年|年内)$/.test(rel)) return endOfDay(new Date(today.getFullYear(), 11, 31));
  if ((m = /^([0-9一二两三四五六七八九十]+)(天|日)(后|之后)?$/.exec(rel))) {
    const n = cnNumber(m[1]);
    return Number.isNaN(n) ? undefined : endOfDay(addDays(today, n));
  }
  if ((m = /^([0-9一二两三四五六七八九十]+)(个)?(周|星期|礼拜)(后|之后)?$/.exec(rel))) {
    const n = cnNumber(m[1]);
    return Number.isNaN(n) ? undefined : endOfDay(addDays(today, 7 * n));
  }
  if ((m = /^([0-9一二两三四五六七八九十]+)个月(后|之后)?$/.exec(rel))) {
    const n = cnNumber(m[1]);
    return Number.isNaN(n) ? undefined : endOfDay(endOfMonth(today.getFullYear(), today.getMonth() + n));
  }
  if ((m = /^(本|这|下)?(周|星期|礼拜)([一二三四五六日天])$/.exec(rel))) {
    const want = WEEKDAY[m[3]];
    const dow = today.getDay();
    let delta = (want - dow + 7) % 7; // 本周还没到的那天；今天就是那天＝今天（「本周五」「这周五」同此）
    if (m[1] === '下') delta += 7;
    return endOfDay(addDays(today, delta));
  }
  return undefined;
}

/**
 * 写端归一：给一条要落盘的记忆定「时效」。
 *  · 有时限但解析不出日期 → 有情境（scopeId / topic）就降为一事一议，否则不落时效（＝长期）——绝不编日期；
 *  · 一事一议但既没情境也没话题 → 不落时效（＝长期；否则永远进不了任何一轮＝数据无声消失）；
 *  · 明确写了 durable 的原样返回 'durable'——再记同一句时据此把一事一议改回长期；降档得来的「长期」不带字段（不算一次明确的决定）。
 *    落盘时长期一律不带 validity 字段（与旧条目同形），见 store 的 spanToFields。
 *  · 长期条目照样保留 scopeId（只作「在哪儿学到的」备注）。
 */
export function normalizeValidityFields(input: {
  validity?: unknown; scopeId?: unknown; topic?: unknown; validUntil?: unknown;
}, now: number = Date.now()): ValidityFields {
  const scopeId = normalizeScopeId(input.scopeId);
  const topic = normalizeTopic(input.topic);
  let validity = normalizeValidity(input.validity);
  if (!validity && topic) validity = 'situational'; // 给了「关于哪件事」却没说时效＝绑定那件事（保守口径：宁可少想起，绝不乱套）
  let validUntil = validity === 'temporal' ? parseValidUntil(input.validUntil, now) : undefined;
  if (validity === 'temporal' && validUntil === undefined) validity = scopeId || topic ? 'situational' : undefined;
  if (validity === 'situational' && !scopeId && !topic) validity = undefined;
  if (validity !== 'temporal') validUntil = undefined;
  const keptTopic = validity === 'situational' ? topic : undefined; // 话题只属于一事一议；改回长期时旧话题不许残留成死数据
  return {
    ...(validity ? { validity } : {}),
    ...(scopeId ? { scopeId } : {}),
    ...(keptTopic ? { topic: keptTopic } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
  };
}

/** 当轮话里有没有再提到那件事：整条包含（≥2 字）或多词话题的分词被覆盖到 TOPIC_COVER。 */
export function topicMentioned(topic: string | undefined, text: string | undefined): boolean {
  const tp = (topic || '').trim().toLowerCase();
  const tx = (text || '').trim().toLowerCase();
  if (tp.length < 2 || !tx) return false;
  const norm = (s: string) => s.replace(/[\s，。、；：:,.;!！?？「」『』“”"'()（）\-—·]/g, '');
  if (norm(tx).includes(norm(tp))) return true;
  const tt = new Set(tokenize(tp));
  if (tt.size < 2) return false;
  return coverage(tt, new Set(tokenize(tx))) >= TOPIC_COVER;
}

/** 这条记忆能不能进本轮（先于相关度打分的确定性门禁）。旧条目（无 validity）恒 'ok'。 */
export function admissible(item: ValidityFields, scope: RecallScope): Admission {
  const now = scope.now ?? Date.now();
  if (item.validity === 'temporal') {
    if (typeof item.validUntil === 'number' && now > item.validUntil) return 'expired';
    return 'ok';
  }
  if (item.validity === 'situational') {
    if (item.scopeId && scope.scopeId && item.scopeId === scope.scopeId) return 'ok';
    if (topicMentioned(item.topic, scope.text)) return 'ok';
    return 'out-of-scope';
  }
  return 'ok';
}

/** 面板 / 注入行上的时效标签（长期不标——绝大多数条目是长期的，标了只会变成噪音）。 */
export function validityLabel(item: ValidityFields, now: number = Date.now()): string {
  if (item.validity === 'temporal' && typeof item.validUntil === 'number') {
    const day = dayOf(item.validUntil);
    return now > item.validUntil ? `已过期（到 ${day}）` : `有效到 ${day}`;
  }
  if (item.validity === 'situational') return item.topic ? `一事一议·${item.topic}` : '一事一议·仅那次对话';
  return '';
}

/**
 * 旧记忆的**确定性**分类（不靠模型、只标不删）：正文里带明确到期说法且能解析出日期的 → 有时限；
 * 带「这次 / 这单 / 本次 / 这回 / 这一单 / 这个项目」这类一事一议口吻的 → 一事一议（话题＝正文本身的前 30 字，用户可改）。
 * 其余一律不动（保持长期）。返回建议的字段；没建议 → undefined。
 * 「记录时间」是解析相对日期的基准：「本周五前」按**记下那天**的周五算，而不是今天的。
 */
export function suggestValidity(text: string, recordedAt: number): ValidityFields | undefined {
  const s = (text || '').trim();
  if (!s) return undefined;
  // 「周X」这类先于「本周」匹配（「本周五前」要认成周五、不是这周日）；「每周一」「周一到周五」是长期安排不是到期，一律不动。
  const habitual = /(每|逢|通常|一般|习惯|固定|例会|定期|长期|一直|总是|(?:周|星期)[一二三四五六日天][到至~～\-—](?:周|星期)?[一二三四五六日天])/.test(s);
  const dated = habitual ? null : /((?:本|这|下)?(?:周|星期)[一二三四五六日天]|本周|这周|这星期|本星期|周末|下周|下星期|本月|这个月|月底|下个月|下月|本季度|年底|今天|今日|明天|后天|\d{1,2}月\d{1,2}日|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}|[一二两三四五六七八九十0-9]+(?:天|周|个月)[内后])(?:之前|以前|以内|之内|内|前|为止|截止|截至)?/.exec(s);
  if (dated) {
    const until = parseValidUntil(dated[0], recordedAt);
    if (until !== undefined) return { validity: 'temporal', validUntil: until };
  }
  if (/(这次|本次|这回|这单|这一单|这个单|这个项目|这一次|这趟|这批|这一批)/.test(s)) {
    return { validity: 'situational', topic: s.replace(/\s+/g, ' ').slice(0, 30) };
  }
  return undefined;
}

/** YYYY-MM-DD（本机时区）。 */
export function dayOf(ms: number): string {
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
/** 注入行首的时效印记：`[哪天记的·一事一议·话题] ` / `[哪天记的·有效到 日期] `；长期＝空串（旧路零回归）。 */
export function validityStamp(item: ValidityFields & { at: number }): string {
  const span = validityLabel(item);
  return span ? `[${dayOf(item.at)}·${span}] ` : '';
}
/** 来源标注上的时效小标签（长期不标）。 */
export function validityNote(item: ValidityFields): { note?: string } {
  const n = validityLabel(item);
  return n ? { note: n } : {};
}
/** 注入块末尾的一句交代（只在本轮真注入了一事一议 / 有时限条目时才加——旧数据零回归）。 */
export const SPAN_NOTE = '（带 [日期·情境] 标注的是过去某件事上记的备忘：只有与当前事情相符才用；带有效期的按日期判断；拿不准就先问，绝不套用到别的事上。）';
/** 时效字段的落盘形状（新建、导入、改时效共用一处）：长期＝**没有** validity 字段（与旧条目同形）；只带真有的字段。 */
export function spanToFields(span: ValidityFields): ValidityFields {
  return {
    ...(span.validity && span.validity !== 'durable' ? { validity: span.validity } : {}),
    ...(span.scopeId ? { scopeId: span.scopeId } : {}),
    ...(span.topic ? { topic: span.topic } : {}),
    ...(span.validUntil !== undefined ? { validUntil: span.validUntil } : {}),
  };
}
/** 把归一后的时效字段落到条目上（再记同一句、面板改时效、旧记忆整理共用一处）：长期＝清掉三字段、scopeId 备注保留。 */
export function applyValidityTo(it: ValidityFields, span: ValidityFields): void {
  delete it.validity;
  delete it.topic;
  delete it.validUntil;
  Object.assign(it, spanToFields(span));
}
/**
 * 面板改时效的裁决：长期＝清掉时效字段（scopeId 备注保留）；一事一议要带话题（没话题也没情境 → 拒）；
 * 有时限要带能解析的到期（认不出 → 拒，绝不编日期）。返回归一后的字段；拒 → undefined。
 */
export function resolveValidityChange(
  it: ValidityFields,
  fields: { validity?: unknown; topic?: unknown; validUntil?: unknown },
  now: number = Date.now(),
): ValidityFields | undefined {
  const v = normalizeValidity(fields.validity) ?? 'durable';
  if (v === 'temporal' && parseValidUntil(fields.validUntil, now) === undefined) return undefined;
  const span = normalizeValidityFields({ validity: v, scopeId: it.scopeId, topic: normalizeTopic(fields.topic) ?? it.topic, validUntil: fields.validUntil }, now);
  if (v === 'situational' && span.validity !== 'situational') return undefined;
  return span;
}
/**
 * 旧记忆的确定性整理（只标不删、只动还没定过时效的条目；交付口径永远长期）：带能解析的到期说法 → 有时限（按**记下那天**算），
 * 带「这次 / 这单」口吻 → 一事一议。就地打上标签，返回改了的那几条。绝不靠模型、跑多少遍结果一样。
 */
export function reclassifyList<T extends ValidityFields & { text: string; at: number; category?: string }>(list: T[]): T[] {
  const changed: T[] = [];
  for (const it of list) {
    if (it.validity || it.category === 'delivery') continue;
    const sug = suggestValidity(it.text, it.at);
    if (!sug) continue;
    applyValidityTo(it, { ...sug, scopeId: it.scopeId });
    changed.push(it);
  }
  return changed;
}
