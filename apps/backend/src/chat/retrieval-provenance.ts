import type { KnowledgeProvenanceItem } from '../knowledge/assemble.js';

/** 模块H·依据来源一条（开发文档 §10.5/§10.6）：source 标签 + ref（条目/技能名）+ 可选相关度分。web 由引擎实时补，不在此函数内。 */
export interface RetrievalSourceItem {
  source: 'mem' | 'kb-own' | 'kb-shared' | 'skill';
  ref: string;
  score?: number;
  /** 记忆条目的时效小标签（2026-09-21）：「一事一议·张总报价」「有效到 2026-09-26」；长期条目没有。 */
  note?: string;
}
/** 模块H·检索统计（开发文档 §10.2）：三类各召回几条 + 是否截断 + 是否整体空召（联网兜底是否该触发的依据）。 */
export interface RetrievalStats {
  mem: number;
  kb: number;
  skill: number;
  memTruncated: boolean;
  kbTruncated: boolean;
  empty: boolean;
}

/**
 * 模块H·依据来源汇总（开发文档 §10.2/§10.5/§10.6）——把本轮**真注入**给模型的三类本地来源
 * 汇成一份「依据来源」清单 + 检索统计。**纯函数**：入参全是「真正喂给模型那一份」的同一次召回结果
 * （memProv＝collectProvenance 与 renderBlock 同口径、knowledgePick＝pickKnowledgeForChat 与注入块同一次、
 * appliedSkills＝与 skillsBlock 同一 override），故"显示的 == 真注入的"由调用处传同一份保证、本函数只做无损映射。
 *   - 记忆 mem：用户画像分值是排序哨兵（9999），对前端无意义→剥掉只留真·相关度分（其余 fact/preference 原样带分）。
 *   - 知识库：kb-own/kb-shared 来源标签 + 分，整段 spread。
 *   - 技能 skill：取名字，无分。
 *   - empty：三类一条没召回（§10.2 区分「空召」——联网兜底是否该触发的依据）；*Truncated＝有相关条目超预算被截。
 *   联网兜底（source: 'web'）不在这里——由引擎在 web_search/web_fetch 命中时实时 emit、jobs 原样转发，与本地三类互不重叠。
 */
export function buildRetrievalProvenance(
  memProv: { items: Array<{ kind: 'profile' | 'fact' | 'preference'; ref: string; score: number; note?: string }>; truncated: boolean },
  knowledgePick: { items: KnowledgeProvenanceItem[]; truncated: boolean },
  appliedSkills: Array<{ name: string }>,
): { sources: RetrievalSourceItem[]; stats: RetrievalStats } {
  const sources: RetrievalSourceItem[] = [];
  for (const m of memProv.items) sources.push({ source: 'mem', ref: m.ref, score: m.score >= 9999 ? undefined : m.score, ...(m.note ? { note: m.note } : {}) });
  for (const k of knowledgePick.items) sources.push({ source: k.source, ref: k.ref, score: k.score });
  for (const s of appliedSkills) sources.push({ source: 'skill', ref: s.name });
  const stats: RetrievalStats = {
    mem: memProv.items.length,
    kb: knowledgePick.items.length,
    skill: appliedSkills.length,
    memTruncated: memProv.truncated,
    kbTruncated: knowledgePick.truncated,
    empty: memProv.items.length === 0 && knowledgePick.items.length === 0 && appliedSkills.length === 0,
  };
  return { sources, stats };
}

interface JobSource {
  source: string;
  ref: string;
  score?: number;
  title?: string;
  note?: string;
}

export interface JobSourceFields {
  sources?: JobSource[];
  sourceStats?: RetrievalStats;
}

const SOURCE_TYPES = new Set(['mem', 'kb-own', 'kb-shared', 'skill', 'exp', 'web', 'dataset']);

/** 与聊天界面一样，跨事件按类型和引用保留第一条。只提取供用户核对的字段。 */
function addSources(target: JobSource[], seen: Set<string>, items?: JobSource[]): void {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || !SOURCE_TYPES.has(item.source) || typeof item.ref !== 'string' || !item.ref.trim()) continue;
    const key = item.source + '|' + item.ref;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push({
      source: item.source, ref: item.ref,
      ...(Number.isFinite(item.score) ? { score: item.score } : {}),
      ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
      ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
    });
  }
}

/** 作业先完成、浏览器尚未成功提交时，从本轮事件恢复来源。 */
export function collectJobSources(lines: string[]): JobSourceFields {
  const sources: JobSource[] = [];
  const seen = new Set<string>();
  const collected: JobSourceFields = {};
  for (const line of lines) {
    if (!line.includes('"sources"')) continue;
    let event: { type?: string; items?: JobSource[]; stats?: RetrievalStats };
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type !== 'sources') continue;
    addSources(sources, seen, event.items);
    const stats = event.stats;
    if (!collected.sourceStats && stats && typeof stats === 'object' && !Array.isArray(stats)) {
      const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      collected.sourceStats = {
        mem: count(stats.mem), kb: count(stats.kb), skill: count(stats.skill),
        memTruncated: stats.memTruncated === true, kbTruncated: stats.kbTruncated === true, empty: stats.empty === true,
      };
    }
  }
  if (sources.length) collected.sources = sources;
  return collected;
}

/** 同一作业重复落库只补缺项，保留已保存的顺序和统计，避免无意义地增加版本号。 */
export function jobSourcePatch(saved: JobSourceFields, incoming: JobSourceFields): JobSourceFields | undefined {
  const patch: JobSourceFields = {};
  if (incoming.sourceStats && !saved.sourceStats) patch.sourceStats = { ...incoming.sourceStats };
  if (Array.isArray(incoming.sources) && incoming.sources.length) {
    const current = Array.isArray(saved.sources) ? saved.sources : [];
    const seen = new Set<string>();
    for (const s of current) {
      if (typeof s?.source === 'string' && typeof s.ref === 'string') seen.add(s.source + '|' + s.ref);
    }
    const added: JobSource[] = [];
    addSources(added, seen, incoming.sources);
    if (added.length) patch.sources = [...current, ...added];
  }
  return patch.sources || patch.sourceStats ? patch : undefined;
}
