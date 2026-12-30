import { modelRanks, type ModelSort } from '../../utils/modelOrder';
import type { ModelGroup } from './useModelPicker';

export interface ModelChoice {
  group: ModelGroup;
  model: string;
  key: string;
  provider: string;
  source: string;
  name: string;
  family: string;
  label: string;
  keywords?: string;
  unavailable?: boolean;
}
export interface ModelPrefs { stars: string[]; recent: string[] }

export const modelKey = (id: string, model: string) => JSON.stringify([id, model]);
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
export const compact = (text: string) => normalize(text).replace(/[\s\/.:_–—-]+/g, '');
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const TYPE_NAME: Record<string, string> = { 'openai-compatible': '兼容接口', anthropic: 'Claude', ollama: '本地' };

/** 用实际型号共同前缀分组，不猜测用途。服务商路径不参与系列名。 */
function familyLabel(model: string): string {
  const leaf = model.slice(model.lastIndexOf('/') + 1).trim();
  if (/^k\d/i.test(leaf)) return 'Kimi';
  if (/^viduq\d/i.test(leaf)) return 'Vidu';
  return leaf.match(/^[\p{L}]+/u)?.[0] ?? '';
}

export function modelProviders(groups: ModelGroup[], includeEmpty = false) {
  const totals = new Map<string, number>();
  const used = new Map<string, number>();
  for (const g of groups) totals.set(g.name, (totals.get(g.name) || 0) + 1);
  return groups.filter(g => includeEmpty || g.models.length).map(group => {
    const index = (used.get(group.name) || 0) + 1;
    used.set(group.name, index);
    const label = (totals.get(group.name) || 0) > 1 ? index + ' · ' + group.name : group.name;
    return { group, label, key: 'p:' + group.id };
  });
}

export function buildCatalog(providers: ReturnType<typeof modelProviders>): ModelChoice[] {
  const seen = new Set<string>();
  const rows: ModelChoice[] = [];
  for (const { group, label: source } of providers) {
    const provider = compact(source) + ' ' + compact(TYPE_NAME[group.type] || group.type || '');
    for (const model of group.models) {
      const key = modelKey(group.id, model);
      if (!model.trim() || seen.has(key)) continue;
      seen.add(key);
      const label = familyLabel(model);
      rows.push({ group, model, key, provider, source, name: compact(model), family: normalize(label), label });
    }
  }
  return rows;
}

/** 输入服务商、系列、版本等多个片段时，要求每个片段都能命中。 */
export function searchModels<T extends ModelChoice>(rows: T[], query: string, keywords = (item: T) => item.keywords) {
  const exact = query.trim();
  const q = normalize(exact);
  const words = new Set(exact.split(/\s+/));
  const terms = q.split(/\s+/).filter(Boolean).map(t => compact(t) || t);
  const combined = terms.join('');
  const literal = terms.some(t => !compact(t));
  const matches: { item: T; score: number }[] = [];
  for (const item of rows) {
    let score = 0;
    if (terms.length) {
      if (!terms.every(t => item.name.includes(t) || item.provider.includes(t) || keywords(item)?.includes(t) ||
        (literal && normalize(item.model).includes(t)))) continue;
      const name = item.name;
      score = item.model === exact ? -3 : normalize(item.model) === q ? -2
        : words.has(item.model) ? -1 : name === combined ? 0 : name.startsWith(combined) ? 1 : name.includes(combined) ? 2
        : terms.every(t => name.includes(t)) ? 3 : terms.some(t => name.includes(t)) ? 4 : 5;
    }
    matches.push({ item, score });
  }
  return matches;
}

export function modelFamilies(rows: ModelChoice[], includeSingle = false) {
  const groups = new Map<string, { key: string; label: string; count: number }>();
  const first = new Map<string, string>();
  const variants = new Set<string>();
  for (const { family, label, model } of rows) {
    if (!family) continue;
    if (!first.has(family)) first.set(family, normalize(model));
    else if (first.get(family) !== normalize(model)) variants.add(family);
    const known = groups.get(family);
    if (known) known.count++;
    else groups.set(family, { key: family, label, count: 1 });
  }
  return [...groups.values()].filter(g => includeSingle || variants.has(g.key))
    .sort((a, b) => b.count - a.count || collator.compare(a.label, b.label));
}

export function orderModels<T extends ModelChoice>(matches: { item: T; score: number }[], priority: string[], sort: ModelSort = 'smart') {
  const rank = new Map([...new Set(priority)].map((k, i) => [k, sort === 'assigned' ? 0 : i]));
  // 按本次可见候选比较代际。其他服务商有更高版本，不应压低当前服务商的最新版。
  const ranks = sort === 'smart' || sort === 'assigned' ? modelRanks(matches.map(x => x.item.model)) : undefined;
  return [...matches].sort((a, b) => a.score - b.score ||
    (rank.get(a.item.key) ?? rank.size) - (rank.get(b.item.key) ?? rank.size) ||
    (ranks ? Number(!!a.item.unavailable) - Number(!!b.item.unavailable) : 0) ||
    (sort === 'name' ? collator.compare(a.item.model, b.item.model) : sort === 'source' ? 0 : ranks!.get(a.item.model)! - ranks!.get(b.item.model)!))
    .map(row => row.item);
}

export function parseModelPrefs(raw: string | null): ModelPrefs {
  try {
    const parsed = JSON.parse(raw || '{}');
    const keys = (value: unknown) => Array.isArray(value)
      ? [...new Set(value.filter((k): k is string => typeof k === 'string' && k.length > 0))] : [];
    return { stars: keys(parsed.stars), recent: keys(parsed.recent).slice(0, 12) };
  } catch {
    return { stars: [], recent: [] };
  }
}
