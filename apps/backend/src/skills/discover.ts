import { cosineSim } from '../core/vector-math.js';
/**
 * 自动发现「该存成技能的事」（优化清单第 6 条·2026-09-21）：
 *   已有的「工作流自沉淀」只会提议把**已存在的**几个技能合并；这里补的是另一半——用户**反复在做、却还没有技能**的那类事。
 *   从本工作区的会话里取用户说的话（每轮的用户消息），把意思相同的聚成簇：一簇 ≥3 次、跨 ≥2 个会话、且这些轮多半**没有**技能被自动应用、
 *   现有技能的触发词也没覆盖 → 就是一个候选；再让用户自己的模型按这几条样例起草技能（名字 / 触发词 / 做法说明），
 *   浮到技能面板由用户「采纳（建一个技能）/ 忽略」。没模型时草稿只给触发词（样例里共有的词），做法说明留给用户写——如实说。
 *
 * 纯函数（聚簇 / 候选判定 / 提示词 / 解析 / 键）可离线钉门禁；runDiscovery 只做编排，依赖注入。
 * 隐私：样例只留前 120 字、最多 5 条；忽略键＝簇代表句的哈希，不存原话之外的东西。
 */
import { createHash } from 'node:crypto';
import { groupNearDuplicates } from '../memory/store.js';
import { tokenize, coverage } from '../memory/text-match.js';
import path from 'node:path';
import { writeJsonAtomic } from '../core/safe-store.js';
import { readJsonSafe } from '../storage/revision-store.js';

export interface RequestSample {
  convId: string;
  at: number;
  text: string;
  /** 这轮有没有技能被自动应用（有＝这类事已经有技能在管，不该再提议）。 */
  skilled: boolean;
}

export interface DiscoverDraft {
  name: string;
  triggers: string[];
  prompt: string;
}

export interface DiscoverSuggestion {
  key: string;
  /** 样例（最多 5 条、每条 ≤120 字）。 */
  samples: string[];
  count: number;
  convs: number;
  lastAt: number;
  draft: DiscoverDraft;
  /** 草稿是模型写的还是只有触发词（没模型 / 模型没答上来）。 */
  drafted: 'model' | 'triggers-only';
  note?: string;
}

export const MIN_OCCUR = 3;
export const MIN_CONVS = 2;
export const MAX_SUGGEST = 5;
export const MIN_TEXT = 6;
export const MAX_TEXT = 300;
const SAMPLE_CHARS = 120;
const TOKEN_DUP = 0.6;

const norm = (s: string) => (s || '').toLowerCase().replace(/\s+/g, '');

/** 从会话里取用户消息样例：长度 6..300 字、不是中途补充；skilled＝紧随其后的助手回复在审计里（有技能被自动应用）。 */
export function collectSamples(
  convs: Array<{ id: string; messages: Array<{ role: string; content?: string; at?: number; steer?: boolean }> }>,
  auditKeys: Set<string>,
): RequestSample[] {
  const out: RequestSample[] = [];
  for (const c of convs) {
    const msgs = c.messages || [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role !== 'user' || m.steer) continue;
      const text = (m.content || '').trim();
      if (text.length < MIN_TEXT || text.length > MAX_TEXT) continue;
      const next = msgs.slice(i + 1).find((x) => x.role === 'assistant');
      const skilled = !!next && typeof next.at === 'number' && auditKeys.has(`${c.id}:${next.at}`);
      out.push({ convId: c.id, at: typeof m.at === 'number' ? m.at : 0, text, skilled });
    }
  }
  return out;
}

/** 文字档「像不像」：双向 token 覆盖都 ≥ TOKEN_DUP（与记忆近义体检同一把尺的保守档）。 */
export function tokenDup(a: string, b: string): boolean {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  return ta.size > 0 && tb.size > 0 && coverage(ta, tb) >= TOKEN_DUP && coverage(tb, ta) >= TOKEN_DUP;
}

/** 聚簇：并查集（A~B、B~C 即并一簇）；只回 ≥2 条的簇，簇内按时间升序。 */
export function clusterSamples(samples: RequestSample[], isDup: (i: number, j: number) => boolean): RequestSample[][] {
  return groupNearDuplicates(samples.length, isDup).map((idxs) => idxs.map((i) => samples[i]).sort((a, b) => a.at - b.at));
}

/** 簇的稳定键：最短那条归一正文的哈希（忽略后同一类事不再提议）。 */
export function discoverKey(cluster: RequestSample[]): string {
  const rep = [...cluster].map((s) => norm(s.text)).sort((a, b) => a.length - b.length || a.localeCompare(b))[0] || '';
  return createHash('sha1').update(rep).digest('hex').slice(0, 16);
}

/** 候选判定：≥minOccur 次、跨 ≥minConvs 个会话、没技能的轮次过半、现有触发词没覆盖、没被忽略过。 */
export function candidateClusters(
  clusters: RequestSample[][],
  opts: { handled: Set<string>; existingTriggers: string[]; minOccur?: number; minConvs?: number },
): Array<{ key: string; cluster: RequestSample[] }> {
  const minOccur = opts.minOccur ?? MIN_OCCUR;
  const minConvs = opts.minConvs ?? MIN_CONVS;
  const trig = opts.existingTriggers.map((t) => norm(t)).filter((t) => t.length >= 2);
  const out: Array<{ key: string; cluster: RequestSample[] }> = [];
  for (const cluster of clusters) {
    if (cluster.length < minOccur) continue;
    if (new Set(cluster.map((s) => s.convId)).size < minConvs) continue;
    if (cluster.filter((s) => s.skilled).length * 2 > cluster.length) continue;
    const key = discoverKey(cluster);
    if (opts.handled.has(key)) continue;
    const covered = cluster.filter((s) => trig.some((t) => norm(s.text).includes(t))).length;
    if (covered * 2 > cluster.length) continue;
    out.push({ key, cluster });
  }
  return out.sort((a, b) => b.cluster.length - a.cluster.length || (b.cluster[b.cluster.length - 1]?.at || 0) - (a.cluster[a.cluster.length - 1]?.at || 0) || a.key.localeCompare(b.key));
}

/** 没模型时的兜底触发词：簇里过半样例共有的词（长度 ≥2），最多 6 个。 */
export function sharedTriggers(cluster: RequestSample[]): string[] {
  const counts = new Map<string, number>();
  for (const s of cluster) for (const t of new Set(tokenize(s.text))) if (t.length >= 2) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].filter(([, n]) => n * 2 > cluster.length).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([t]) => t);
}

export function buildDraftPrompt(samples: string[]): { system: string; user: string } {
  const system = [
    '你是技能设计助手。下面是同一个用户反复提出的同一类请求（几条样例）。请把它沉淀成一个可复用的「技能」：',
    'name：技能名（≤12 字，说清是干什么的）；triggers：3~6 个触发词（用户这么说就该想到它，短词或短语）；',
    'prompt：做这类事的固定做法（≤400 字：要什么输入、按什么步骤、产出成什么样、有哪些注意），只根据样例里看得出的要求写，不要编造样例里没有的业务细节。',
    '只输出 JSON 对象：{"name":"…","triggers":["…"],"prompt":"…"}',
  ].join('\n');
  const user = samples.map((s, i) => `${i + 1}. ${s}`).join('\n');
  return { system, user };
}

export function parseDraft(raw: string): DiscoverDraft | null {
  const s = (raw || '').replace(/```[a-zA-Z]*/g, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as { name?: unknown; triggers?: unknown; prompt?: unknown };
  const name = typeof o.name === 'string' ? o.name.trim().slice(0, 40) : '';
  const prompt = typeof o.prompt === 'string' ? o.prompt.trim().slice(0, 2000) : '';
  const triggers = Array.isArray(o.triggers) ? [...new Set(o.triggers.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter((t) => t.length >= 1 && t.length <= 24))].slice(0, 8) : [];
  if (!name || !prompt) return null;
  return { name, triggers, prompt };
}

// ── 存储（skill-discover.json·按工作区：忽略键 + 上次结果）：独立小文件，不碰热点 skills.json ──
interface DiscoverFile {
  users: Record<string, { handled?: string[]; suggestions?: DiscoverSuggestion[]; lastRunAt?: number }>;
}
export class DiscoverStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'skill-discover.json');
  }
  private load(): DiscoverFile {
    return readJsonSafe<DiscoverFile>(this.file, { users: {} });
  }
  private save(d: DiscoverFile): void {
    writeJsonAtomic(this.file, d);
  }
  get(workspaceKey: string): { handled: string[]; suggestions: DiscoverSuggestion[]; lastRunAt?: number } {
    const u = this.load().users[workspaceKey] || {};
    return { handled: [...(u.handled || [])], suggestions: [...(u.suggestions || [])], lastRunAt: u.lastRunAt };
  }
  setSuggestions(workspaceKey: string, suggestions: DiscoverSuggestion[], now = Date.now()): void {
    const d = this.load();
    const u = (d.users[workspaceKey] ||= {});
    u.suggestions = suggestions;
    u.lastRunAt = now;
    this.save(d);
  }
  /** 采纳 / 忽略都记进 handled，并从当前结果里摘掉。返回是否真有这条。 */
  markHandled(workspaceKey: string, key: string): boolean {
    const d = this.load();
    const u = (d.users[workspaceKey] ||= {});
    const set = new Set(u.handled || []);
    const had = (u.suggestions || []).some((s) => s.key === key);
    set.add(key);
    u.handled = [...set];
    u.suggestions = (u.suggestions || []).filter((s) => s.key !== key);
    this.save(d);
    return had;
  }
  /** 删除了 skill-discover.json 之外的东西一律不管；测试用。 */
  static fileName(): string {
    return 'skill-discover.json';
  }
}

export interface DiscoverDeps {
  samples: () => RequestSample[];
  existingTriggers: () => string[];
  handled: Set<string>;
  /** 向量判等（可选）：给了就用余弦 ≥0.83；没给或算不出 → 文字档 tokenDup。 */
  embed?: (texts: string[]) => Promise<Float32Array[]>;
  /** 问用户自己的模型（可选）：没给 / 抛错 → 草稿只带触发词。 */
  ask?: (system: string, user: string) => Promise<string>;
  maxSuggest?: number;
}

const COS = 0.83;
export async function runDiscovery(deps: DiscoverDeps): Promise<{ suggestions: DiscoverSuggestion[]; method: 'vector' | 'token'; note: string }> {
  const samples = deps.samples();
  let isDup: (i: number, j: number) => boolean;
  let method: 'vector' | 'token' = 'token';
  let vecs: Float32Array[] | null = null;
  if (deps.embed && samples.length >= 2) {
    try {
      vecs = await deps.embed(samples.map((s) => s.text));
      if (vecs.length !== samples.length) vecs = null;
    } catch {
      vecs = null;
    }
  }
  if (vecs) {
    const vv = vecs;
    isDup = (i, j) => cosineSim(vv[i], vv[j]) >= COS;
    method = 'vector';
  } else {
    isDup = (i, j) => tokenDup(samples[i].text, samples[j].text);
  }
  const cands = candidateClusters(clusterSamples(samples, isDup), { handled: deps.handled, existingTriggers: deps.existingTriggers() }).slice(0, deps.maxSuggest ?? MAX_SUGGEST);
  const suggestions: DiscoverSuggestion[] = [];
  let modelFail = '';
  for (const { key, cluster } of cands) {
    const texts = [...cluster].sort((a, b) => b.at - a.at).slice(0, 5).map((s) => s.text.slice(0, SAMPLE_CHARS));
    let draft: DiscoverDraft | null = null;
    if (deps.ask && !modelFail) {
      try {
        const p = buildDraftPrompt(texts);
        draft = parseDraft(await deps.ask(p.system, p.user));
        if (!draft) modelFail = '模型的回复读不出草稿';
      } catch (e) {
        modelFail = (e as Error).message || String(e);
      }
    }
    suggestions.push({
      key,
      samples: texts,
      count: cluster.length,
      convs: new Set(cluster.map((s) => s.convId)).size,
      lastAt: cluster[cluster.length - 1]?.at || 0,
      draft: draft || { name: '', triggers: sharedTriggers(cluster), prompt: '' },
      drafted: draft ? 'model' : 'triggers-only',
      ...(draft ? {} : { note: deps.ask ? `草稿没让模型写成（${modelFail || '模型没答上来'}），只给了触发词，做法说明请你自己填` : '没配模型：只给了触发词，做法说明请你自己填' }),
    });
  }
  const note = !samples.length
    ? '会话里还没有可以分析的请求。'
    : !cands.length
      ? `看了 ${samples.length} 条请求，没发现「反复做、却还没有技能」的事。`
      : `看了 ${samples.length} 条请求，发现 ${cands.length} 类反复出现却还没有技能的事${modelFail ? `（草稿没让模型写成：${modelFail}）` : ''}。`;
  return { suggestions, method, note };
}
