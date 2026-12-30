import { apiGet, postImport, apiPut, apiDelete, apiPost} from './client';

/** 知识库（资料条目，权限 memory）：用户喂给 AI 的资料，供引擎检索增强（RAG）。 */
export interface KnowledgeEntry {
  id: string;
  title: string;
  content: string;
  tags: string[];
  source?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** 已被新版取代（对话里改口径·2026-09-27）：新版条目的 id。旧的不删、照常参与检索，只是排在新版后面。 */
  supersededBy?: string;
  /** §11.2 入库风险标记（T174 起带逐块命中明细与管理员审阅结论）。无此字段＝检测无命中（正常）。 */
  risk?: {
    level: 'suspicious' | 'high-risk';
    flags: string[];
    /** 逐块命中明细（面板展示用·最多前若干处）。 */
    hits?: Array<{ flag: string; chunkIndex: number; snippet: string }>;
    /** 命中真实总处数：大于 hits.length 时说明只列了前几处，面板须如实告知。 */
    hitCount?: number;
    /** 管理员已审阅放行（仅共享库）：by=审阅人，allowExcept=放行后仍被剔除的块序号。 */
    reviewed?: { by: string; at: number; allowExcept: number[] };
  };
}
export interface KnowledgeList {
  entries: KnowledgeEntry[];
}
export interface KnowledgeInput {
  title?: string;
  content?: string;
  tags?: string[];
  source?: string;
  enabled?: boolean;
}
export interface KnowledgeSearchHit {
  id: string;
  title: string;
  snippet: string;
  tags: string[];
  source?: string;
  score: number;
}

export function listKnowledge() {
  return apiGet<KnowledgeList>('/api/knowledge');
}
export function searchKnowledge(q: string, limit = 8) {
  return apiGet<{ results: KnowledgeSearchHit[] }>(`/api/knowledge/search?q=${encodeURIComponent(q)}&limit=${limit}`);
}
export function createKnowledge(input: KnowledgeInput) {
  return apiPost<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>('/api/knowledge', input);
}
export function updateKnowledge(id: string, patch: KnowledgeInput) {
  return apiPut<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>(`/api/knowledge/${encodeURIComponent(id)}`, patch);
}
export function setKnowledgeEnabled(id: string, enabled: boolean) {
  return apiPost<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>(`/api/knowledge/${encodeURIComponent(id)}/enabled`, { enabled });
}
export function removeKnowledge(id: string) {
  return apiDelete<{ ok: boolean } & KnowledgeList>(`/api/knowledge/${encodeURIComponent(id)}`);
}
/** 批量删除（一次请求删多条，用于一键清理同来源/选中的一批条目）。 */
export function deleteManyKnowledge(ids: string[]) {
  return apiPost<{ ok: boolean; removed: number } & KnowledgeList>('/api/knowledge/delete-many', { ids });
}

// —— 一键批量导出 / 导入（知识库包）——
/** 固定格式的知识库包：可下载分享、在别处一键导入批量安装。items 是剥离了 id/时间的本体。 */
export interface KnowledgePackage {
  kind: string;
  version: number;
  exportedAt: number;
  count: number;
  items: KnowledgeInput[];
}
// —— 导入同标题冲突策略（模块D §6.2，与技能 §11.4 同口径；前端通用导入导出面板复用同一套语义）——
/** 单个同标题冲突的处置：覆盖既有 / 跳过不导 / 两者都留（新建副本）。 */
export type KnowledgeConflictResolution = 'overwrite' | 'skip' | 'keep';
/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 同标题但正文不同(需裁决) / 非法。 */
export type KnowledgeImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';
/** 预扫描里的一条：只读分类，供前端列冲突清单（知识库以「标题」为冲突键）。 */
export interface KnowledgeImportPreviewItem {
  title: string;
  source?: string;
  status: KnowledgeImportItemStatus;
  existingLen?: number;
  incomingLen?: number;
}
/** 预扫描结果：逐条分类 + 四类计数 + 去重后的冲突标题清单（供「全部覆盖/全部跳过」一键整批）。 */
export interface KnowledgeImportPreview {
  items: KnowledgeImportPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}
/** 用户对冲突的裁决：default＝整批默认；perName＝按标题逐条覆盖默认。 */
export interface KnowledgeImportResolution {
  default?: KnowledgeConflictResolution;
  perName?: Record<string, KnowledgeConflictResolution>;
}
/** 覆盖式导入明细回执：新增/覆盖/跳过/都留/相同略过/非法 各几条（与技能 SkillImportDetail 同形）。 */
export interface KnowledgeImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}
/** 批量导入回执：导入/重复跳过/超限跳过/非法跳过 各几条 + 导入后的最新列表；result＝§6.2 冲突处置明细（带裁决导入时给）。 */
export interface KnowledgeImportResult {
  ok: boolean;
  imported: number;
  skippedDup: number;
  skippedInvalid: number;
  /** §6.2 冲突处置明细：新增/覆盖/跳过/都留/相同略过/非法 各几条。 */
  result?: KnowledgeImportDetail;
  entries: KnowledgeEntry[];
}
/** 一键批量导出：取当前工作区全部知识条目的知识库包（前端据此触发下载）。 */
export function exportKnowledge() {
  return apiGet<KnowledgePackage>('/api/knowledge/export');
}
/** 选择性导出（模块D §6.2，与技能 §11.3 对齐）：只导出所选 id 的条目为一个知识库包（后端保持列表原顺序）。 */
export function exportSelectedKnowledge(ids: string[]) {
  return apiPost<KnowledgePackage>('/api/knowledge/export-selected', { ids });
}
/** 导入预扫描（模块D §6.2 dry-run）：把知识库包发给后端只读分类，回冲突清单供用户裁决。绝不改库。 */
export function previewImportKnowledge(pkg: unknown) {
  return apiPost<KnowledgeImportPreview>('/api/knowledge/import/preview', pkg);
}
/**
 * 一键批量导入：把知识库包发给后端批量安装（已开启向量则逐条建索引）。
 *  - 不传 resolution＝旧行为（同标题内容不同都装、一字不差才跳过、不覆盖）；
 *  - 传 resolution（§6.2/§11.4）＝对同标题冲突按裁决：覆盖(就地替换)/跳过/都留。
 */
export function importKnowledge(pkg: unknown, resolution?: KnowledgeImportResolution) {
  return postImport<KnowledgeImportResult>('/api/knowledge/import', pkg, resolution);
}

// —— 向量（语义）检索（用户 2026-06-13）：开关 + 状态 ——
export interface VectorStatus {
  available: boolean; // 后端是否支持
  enabled: boolean; // 该用户是否已开启
  chunks: number; // 已建向量块数
  building: boolean; // 是否正在后台建索引
  // 整库建索引进度（用户 2026-07-08·#578）：正在整库建索引时带「已处理 done / 共 total 条」，
  //   让面板显示分母、慢速云端建索引也看得见推进（不在建时不带，退回「已建 N 块」静态显示）。
  buildProgress?: { done: number; total: number };
  model: { status: 'idle' | 'loading' | 'ready' | 'error'; error: string };
  // 当前生效的向量源（用户 2026-07-08·#576）：本地内置 or 用户在「模型·搜索·向量大模型」选的云端模型 +
  //   换源重建/失败态。有它知识库面板才能如实回显「智能检索」到底在用哪套向量，而非一律显示本地。
  embedding?: {
    mode: 'local' | 'remote';
    model: string;
    stale?: boolean;
    rebuilding?: boolean;
    failed?: boolean;
    /** 云端建索引失败的真实原因（云端原话，如限流/额度/模型不对；绝不含密钥）——面板据此如实点破，不再笼统「算不出向量」。 */
    failedReason?: string;
  };
  /** T117：当前云端嵌入源的健康（永久错时带云端原话 + 冷却到点毫秒）；本地嵌入不带这段。
   *  面板据此显示「云端返回：xxx——已自动走关键词、功能不受影响」，修好自动消失。 */
  embedHealth?: { ok: boolean; reason: string; cooldownUntil: number };
  /** T174·诊断：本进程启动以来「共享库高危剔除」的累计次数（**进程级、非本工作区专属**，重启归零）。 */
  riskExcluded?: number;
}
export function getVectorStatus() {
  return apiGet<VectorStatus>('/api/knowledge/vector/status');
}
export function enableVector() {
  return apiPost<{ ok: boolean; building: boolean }>('/api/knowledge/vector/enable', {});
}
export function disableVector() {
  return apiPost<{ ok: boolean }>('/api/knowledge/vector/disable', {});
}

// ════════════════════════════════════════════════════════════════════════════
// 模块C·共享知识库（开发文档 §5）：管理员统一维护一份「全员标准库」（如产品手册/价格政策/品牌话术），
//   全员可查看 / 检索 / 使用；每个用户有一个「是否使用」开关（默认开、可自行关掉，只影响本人对话注入、
//   绝不动共享库数据）。后端权限：读（list/search/export/订阅）全员可、写（增改删/导入）仅管理员；
//   前端据登录角色显隐编辑入口，后端仍是权威闸门（普通用户调写口一律 403）。
//   全部挂在 /api/knowledge/shared 下（与私有库同一路由器、字面前缀永不相撞）。
// ════════════════════════════════════════════════════════════════════════════

/** GET /shared 回包：共享库条目 + 本人「是否使用中」（订阅）。 */
export interface SharedKnowledgeList extends KnowledgeList {
  subscribed: boolean;
}
/** 列出共享库条目 + 本人使用开关状态（全员可读）。 */
export function listSharedKnowledge() {
  return apiGet<SharedKnowledgeList>('/api/knowledge/shared');
}
/** 共享库关键词检索（全员可读）。 */
export function searchSharedKnowledge(q: string, limit = 8) {
  return apiGet<{ results: KnowledgeSearchHit[] }>(
    `/api/knowledge/shared/search?q=${encodeURIComponent(q)}&limit=${limit}`,
  );
}
/** 读取本人「是否使用共享库」开关。 */
export function getSharedSubscription() {
  return apiGet<{ subscribed: boolean }>('/api/knowledge/shared/subscription');
}
/** 设置本人「是否使用共享库」开关（关掉只影响本人对话注入，绝不删改共享库数据）。 */
export function setSharedSubscription(subscribed: boolean) {
  return apiPost<{ ok: boolean; subscribed: boolean }>('/api/knowledge/shared/subscription', { subscribed });
}
/** 【管理员】新增共享库条目。 */
export function createSharedKnowledge(input: KnowledgeInput) {
  return apiPost<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>('/api/knowledge/shared', input);
}
/** 【管理员】编辑共享库条目。 */
export function updateSharedKnowledge(id: string, patch: KnowledgeInput) {
  return apiPut<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>(
    `/api/knowledge/shared/${encodeURIComponent(id)}`,
    patch,
  );
}
/** 【管理员】启用/停用共享库条目。 */
export function setSharedKnowledgeEnabled(id: string, enabled: boolean) {
  return apiPost<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>(
    `/api/knowledge/shared/${encodeURIComponent(id)}/enabled`,
    { enabled },
  );
}
/** 【管理员】删除共享库条目。 */
export function removeSharedKnowledge(id: string) {
  return apiDelete<{ ok: boolean } & KnowledgeList>(`/api/knowledge/shared/${encodeURIComponent(id)}`);
}
/** 【管理员】批量删除共享库条目（按 id 列表）。 */
export function deleteManySharedKnowledge(ids: string[]) {
  return apiPost<{ ok: boolean; removed: number } & KnowledgeList>('/api/knowledge/shared/delete-many', { ids });
}
/** 一键导出共享库为知识库包（全员可读，用于备份/迁移）。 */
export function exportSharedKnowledge() {
  return apiGet<KnowledgePackage>('/api/knowledge/shared/export');
}
/** 选择性导出共享库所选条目（全员可读）。 */
export function exportSelectedSharedKnowledge(ids: string[]) {
  return apiPost<KnowledgePackage>('/api/knowledge/shared/export-selected', { ids });
}
/** 【管理员】共享库导入预扫描（dry-run，绝不改库）。 */
export function previewImportSharedKnowledge(pkg: unknown) {
  return apiPost<KnowledgeImportPreview>('/api/knowledge/shared/import/preview', pkg);
}
/** 【管理员】共享库批量导入（带同标题冲突裁决：覆盖/跳过/都留）。 */
export function importSharedKnowledge(pkg: unknown, resolution?: KnowledgeImportResolution) {
  return postImport<KnowledgeImportResult>('/api/knowledge/shared/import', pkg, resolution);
}
/**
 * 【管理员】共享库高危条目审阅（T174）：allow=true＝看过命中片段、确认无害后放行——条目重新进检索候选，
 * 命中的那几块仍不会进对话；allow=false＝撤销放行，回到「整条不进候选」。
 */
export function reviewSharedRisk(id: string, allow: boolean) {
  return apiPost<{ ok: boolean; entry: KnowledgeEntry } & KnowledgeList>(
    `/api/knowledge/shared/${encodeURIComponent(id)}/risk-review`,
    { allow },
  );
}
