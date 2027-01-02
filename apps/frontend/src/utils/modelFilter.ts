import { ui as uiText } from '../i18n/ui.js';
import type { ModelSort } from './modelOrder';
import { relayMedia } from '../data/relayCatalog';
import { modelPurposes, modelRouteIssue, mediaInputs, RERANK_RE, type UsageRole } from './modelkinds';
export { modelPurposes };
import {
  buildCatalog, compact, modelKey, modelProviders, orderModels, searchModels,
  type ModelChoice,
} from '../components/chat/modelCatalog';

export type Purpose = UsageRole;
export type Mode = 'all' | 'used' | 'stars' | Purpose;
export interface ModelSource {
  id: string; type: string; name: string; baseURL: string; models: string[];
  shared?: boolean; from?: string; maxOutputTokens?: number; hasKey?: boolean;
}
export interface Binding { providerId: string; model: string }
export interface Inventory {
  workspace: string; revision: string;
  reserved: Binding[]; expert: Binding[]; params: Binding[]; inUseElsewhere: Binding[]; shared: string[];
}
export interface ModelRow extends ModelChoice {
  account: ModelSource; purposes: Purpose[]; uses: string[]; note?: string;
  special?: string; issue?: string; input?: string;
  protected: boolean; other: boolean; parameters: boolean; assignedKeywords: string;
}
export type CatalogAction =
  | { action: 'remove'; groups: { providerId: string; models: string[] }[] }
  | { action: 'append'; providerId: string; models: string[] }
  | { action: 'rename'; providerId: string; model: string; next: string }
  | { action: 'settings'; providerId: string; name?: string; maxOutputTokens: number }
  | { action: 'delete-provider'; providerId: string };
export type CommitChange = (action: CatalogAction) => Promise<number>;
// 用途筛选、计数和已分配状态沿用稳定的键，不能因切换界面语言失效。
export const purposeKeys: Record<Purpose, string> = {
  chat: '对话', coding: '编程', image: '生图', video: '视频', threed: '三维',
  voice: '语音合成', music: '音乐', asr: '语音识别', embedding: '向量', translate: '翻译',
};
export const purposeLabels = {
  get chat() { return uiText(purposeKeys.chat); }, get coding() { return uiText(purposeKeys.coding); },
  get image() { return uiText(purposeKeys.image); }, get video() { return uiText(purposeKeys.video); },
  get threed() { return uiText(purposeKeys.threed); }, get voice() { return uiText(purposeKeys.voice); },
  get music() { return uiText(purposeKeys.music); }, get asr() { return uiText(purposeKeys.asr); },
  get embedding() { return uiText(purposeKeys.embedding); }, get translate() { return uiText(purposeKeys.translate); },
};

export function specialPurpose(id: string) {
  if (/(?:^|[-_.])realtime(?:[-_.]|$)/i.test(id)) return '实时音频';
  if (RERANK_RE.test(id)) return '重排';
  return undefined;
}

export function describePurpose(purposes: Purpose[], id = '') {
  return purposes.map(k => purposeLabels[k]).join(' / ') || uiText(specialPurpose(id) || '未分类');
}

/** 只转换本地能力表给出的原因，分配与移除仍以原记录为准。 */
export function modelIssueText(issue: string, input?: string) {
  if (input && issue === '此型号需要' + input + '，不能直接朗读文字。请选择文字转语音模型。') {
    return uiText('此型号需要{0}，不能直接朗读文字。请选择文字转语音模型。', [uiText(input)]);
  }
  return uiText(issue);
}

const bindingKey = ({ providerId, model }: Binding) => modelKey(providerId, model);
export function modelHost(p: ModelSource) {
  try { return new URL(p.baseURL).host; } catch { return ''; }
}
// 模型名与额外关键词使用相同的大小写和空格处理，保留中英文两套索引。
const aliases: Record<string, string[]> = {
  对话: ['對話', '聊天', 'chat', 'chats'], 编程: ['程式設計', '程式碼', '編程', '寫程式', 'coding'], 翻译: ['翻譯', 'translation', 'translate'],
  三维: ['三維', '立體模型', '3d'], 生图: ['生圖', '圖片', '影像', '影像生成', '生成圖片', '圖片生成', '图片', 'image', 'image generation'], 视频: ['影片', '視頻', '影片生成', 'video'], 音乐: ['音樂', '音樂生成', 'music'],
  语音合成: ['語音合成', '文字轉語音', 'voice', 'tts', 'speech synthesis', 'synthesis'],
  语音识别: ['語音辨識', '語音識別', '語音轉文字', 'asr', 'speech recognition', 'recognition'],
  向量: ['搜尋', '嵌入', '搜索', 'embeddings', 'embedding', 'vector'], 专家: ['專家', 'expert'],
  实时音频: ['即時音訊', 'real-time audio'], 重排: ['reranking'], 未分类: ['未分類', 'uncategorized'],
};
const roleTerms = new Map<string, string>();
const keywordsByUse = new Map<string, string>();
for (const [name, terms] of Object.entries(aliases)) {
  const words = [name, ...terms].map(compact);
  for (const word of words) roleTerms.set(word, name);
  keywordsByUse.set(name, words.join(' '));
}
function purposeTerms(keys: string[]) {
  return keys.map(key => keywordsByUse.get(key) || key).join(' ');
}

export function indexModels(
  providers: ModelSource[], assignments: Partial<Record<keyof typeof purposeLabels, Binding>> = {}, info?: Inventory,
): ModelRow[] {
  const byId = new Map(providers.map(p => [p.id, { account:p, host:modelHost(p) }]));
  const uses = new Map<string, string[]>();
  const record = (r: Binding, label: string) => {
    const key = bindingKey(r), used = uses.get(key) || [];
    if (!used.includes(label)) uses.set(key, [...used, label]);
  };
  for (const role of Object.keys(purposeKeys) as Purpose[]) {
    const value = assignments[role];
    if (value) record(value, purposeKeys[role]);
  }
  info?.expert.forEach(binding => record(binding, '专家'));
  const reserved = new Set(info?.reserved.map(bindingKey));
  const parameters = new Set(info?.params.map(bindingKey));
  const others = new Set(info?.inUseElsewhere.map(bindingKey));
  return buildCatalog(modelProviders(providers, true)).map(row => {
    const { account, host } = byId.get(row.group.id)!;
    const purposes = modelPurposes(row.model, account.type, account.baseURL);
    const special = purposes.length ? undefined : specialPurpose(row.model);
    const issue = special ? '此型号需要专用接口，不能分配给普通对话或生成任务。'
      : purposes.length ? modelRouteIssue(row.model, purposes[0], account.baseURL) : undefined;
    const input = mediaInputs(row.model);
    const catalog = relayMedia(row.model);
    const unavailable = !!issue || !purposes.length;
    const assigned = unavailable ? [] : (uses.get(row.key) || []).filter(label => label === '专家'
      ? purposes.includes('chat') : purposes.some(k => purposeKeys[k] === label));
    const other = others.has(row.key);
    const common = [host, account.from, account.shared ? '共享 shared' : '自有 own', catalog?.name, catalog && uiText(catalog.name), catalog?.desc,
      special, input, issue].filter(Boolean).map(v => compact(v!)).join(' ');
    const assignedKeywords = common + ' ' + purposeTerms(assigned);
    const keywords = assignedKeywords + ' ' + purposeTerms(purposes.length ? purposes.map(k => purposeKeys[k]) : [special || '未分类']);
    return { ...row, account, issue, unavailable, input, special, keywords, assignedKeywords, purposes, note: catalog?.name, uses: assigned, other,
      protected: !!(account.shared || uses.has(row.key) || reserved.has(row.key) || other),
      parameters: parameters.has(row.key) };
  });
}

// 把完整状态词从查询中单独取出，不让「可分配」误中「暂不可分配」。完整型号优先。
const statusTerms = new Map<string, ModelStatus>([
  ['在用', 'active'], ['在用模型', 'active'], ['已分配', 'active'],
  ['未分配', 'idle'], ['可分配', 'available'], ['暂不可分配', 'unavailable'],
  ['使用中', 'active'], ['使用中的模型', 'active'], ['已指派', 'active'],
  ['未指派', 'idle'], ['可指派', 'available'], ['暫時無法指派', 'unavailable'], ['暫不可指派', 'unavailable'],
  ['active', 'active'], ['assigned', 'active'], ['unassigned', 'idle'],
  ['available', 'available'], ['unavailable', 'unavailable'],
]);
// 指派后只移除会把该行隐藏的状态词。完整型号优先，保留同名自定义 ID 和其他搜索条件。
export function queryAfterAssignment(query: string, model: string): string {
  if (query.trim() === model) return query;
  const terms = query.trim().split(/\s+/);
  const rest = terms.filter(term => statusTerms.get(term.toLowerCase()) !== 'idle');
  return rest.length === terms.length ? query : rest.join(' ');
}

function libraryMatches(rows: ModelRow[], query: string, mode: Mode) {
  const text = query.trim();
  const states = new Set<ModelStatus>();
  const roles = new Set<string>();
  const words = text.split(/\s+/).filter(word => {
    const role = roleTerms.get(compact(word));
    if (role) roles.add(role);
    const state = statusTerms.get(word.toLowerCase());
    if (!state) return true;
    states.add(state);
    return false;
  });
  if (states.size || roles.size) {
    const exact = rows.filter(row => row.model === text);
    if (exact.length) {
      rows = exact;
      states.clear();
      roles.clear();
    }
  }
  const byUse = mode === 'used' || states.has('active');
  const matches = searchModels(rows, states.size ? words.join(' ') : text, byUse ? row => row.assignedKeywords : undefined);
  const accepts = (row: ModelRow, active: boolean) => {
    for (const state of states) if (!acceptsStatus(state, row, active)) return false;
    return true;
  };
  // 搜索单一用途时，表头的在用数和高亮同样以这个用途为准。
  const role = roles.size === 1 && isOverview(mode) ? [...roles][0] : '';
  return { matches, byUse, accepts, role };
}

export function queryModels(rows: ModelRow[], query: string, priority: string[] = []) {
  const { matches, accepts, role } = libraryMatches(rows, query, 'all');
  return orderModels(matches.filter(({ item }) => accepts(item, modelInUse(item, 'all', role))), priority);
}

export function isOverview(mode: Mode): mode is 'all' | 'used' | 'stars' {
  return mode === 'all' || mode === 'used' || mode === 'stars';
}

export function inSection(row: ModelRow, mode: Mode, stars: Set<string>) {
  if (mode === 'all') return true;
  if (mode === 'stars') return stars.has(row.key);
  if (mode === 'used') return row.uses.length > 0;
  return row.purposes.includes(mode);
}

// 功能页与用途筛选只突出该用途。uses 已排除失效型号和其他角色的引用。
export function modelInUse(row: ModelRow, mode: Mode, purpose = '') {
  if (!isOverview(mode)) return row.uses.includes(purposeKeys[mode]);
  if (purpose && purpose !== '可分配') return row.uses.includes(purpose);
  return row.uses.length > 0;
}

export type ModelStatus = '' | 'active' | 'idle' | 'available' | 'unavailable';

function acceptsStatus(status: ModelStatus, row: ModelRow, active: boolean) {
  if (!status) return true;
  if (row.unavailable) return status === 'unavailable';
  return status === 'available' || status === (active ? 'active' : 'idle');
}

export interface ModelFilters { query: string; purpose: string; provider: string; series: string; sort: ModelSort; status?: ModelStatus }

// 每个下拉框的数量都应用其他条件和搜索词。已经选中的值在零结果时仍可撤销。
export function filterModels(rows: ModelRow[], mode: Mode, filters: ModelFilters) {
  const { query, purpose, provider, series, sort, status = '' } = filters;
  const statuses = new Map<string, number>();
  const providers = new Map<string, number>();
  const families = new Map<string, number>();
  const purposes = new Map<string, number>();
  const increment = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) || 0) + 1);
  const priority: string[] = [];
  const found = libraryMatches(rows, query, mode);
  const activePurpose = purpose || found.role;
  const matches = found.matches.filter(({ item: r }) => {
    const labels = found.byUse ? [...r.uses] : r.purposes.length ? r.purposes.map(k => purposeKeys[k]) : [r.special || '未分类'];
    const hasPurpose = !purpose || labels.includes(purpose);
    const hasProvider = !provider || r.group.id === provider;
    const hasFamily = !series || r.family === series;
    const active = modelInUse(r, mode, activePurpose);
    if (hasProvider && hasFamily) {
      for (const label of labels) {
        const forLabel = modelInUse(r, mode, label);
        if (found.accepts(r, forLabel) && acceptsStatus(status, r, forLabel)) increment(purposes, label);
      }
    }
    if (!found.accepts(r, active)) return false;
    if (hasPurpose && hasProvider && hasFamily) increment(statuses, r.unavailable ? 'unavailable' : active ? 'active' : 'idle');
    if (!acceptsStatus(status, r, active)) return false;
    if (hasPurpose && hasFamily) increment(providers, r.group.id);
    if (hasPurpose && hasProvider) increment(families, r.family);
    if (!hasProvider || !hasPurpose || !hasFamily) return false;
    if (sort === 'assigned' && active) priority.push(r.key);
    return true;
  });
  return { rows: orderModels(matches, priority, sort), providers, families, purposes, statuses, activePurpose };
}

export function parseIds(text: string, existing: string[] = []) {
  const entries = text.split(/[\n,，;；、]+/).map(s => s.trim()).filter(Boolean);
  const known = new Set(existing);
  const added = [...new Set(entries)].filter(id => !known.has(id));
  return { added, skipped: entries.length - added.length };
}

export function groupRows(rows: ModelRow[]) {
  const groups = new Map<string, { providerId: string; label: string; models: string[] }>();
  for (const { group, source, model } of rows) {
    const current = groups.get(group.id) || { providerId: group.id, label: source, models: [] };
    current.models.push(model);
    groups.set(group.id, current);
  }
  return [...groups.values()];
}

export function checkRows(current: Set<string>, rows: { key: string }[], checked: boolean) {
  const keys = new Set(current);
  for (const row of rows) {
    if (checked) keys.add(row.key);
    else keys.delete(row.key);
  }
  return keys;
}
