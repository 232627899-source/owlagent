import { ttlMemo } from '../utils/ttlMemo';
import { apiGet, postImport, apiPut, apiDelete, apiPost} from './client';

/** 技能（05 篇模块 6 / 权限 skills）：用户定制的可复用指令；在对话里"使用"＝一键填进输入框。 */
export interface Skill {
  id: string;
  name: string;
  category?: string;
  description?: string;
  /** 触发词（FR2 自动触发）：用户定的「这么说就该想到我」的短关键词，逗号或换行分隔；按整条短语/分词精确命中，只参与自动匹配，不进指令正文。 */
  triggers?: string;
  /** 示例问法（FR2「描述即触发」）：用户配的「大概会这么问」的整句示例，换行或逗号分隔；靠与当轮问题的分词重合做模糊匹配，只参与自动匹配，不进指令正文。 */
  examples?: string;
  /** 技能专属知识库（FR1 §六层能力包② / 用户 2026-06-29「百分百触发」）：这个技能专属的参考知识/规则/范例正文，可达十万字级；平时不进上下文，**只有用到这个技能时才触发它的专属知识库、且调用即 100% 全量注入**；不参与召回打分。 */
  knowledge?: string;
  /** 模板资源层（FR1 §六层能力包⑤ / 渐进式披露）：这个技能随身带的「产出套版/范例」正文（如详情页套版、报价单格式、范例话术）；平时不进上下文，只在该技能被召回时整段套用按需注入；不参与召回打分。 */
  templates?: string;
  /** 能力层（FR3 §六层能力包③「能力层·真能干活」）：这个技能声明「该直接调用哪些系统现成能力」的 tag 列表（取值见 listCapabilities）；被召回/点选时注入一行指引、引导 AI 真去产出成品；不授予新权限、不参与召回打分。 */
  capabilities?: string[];
  /** 编排层（FR3 §六层能力包④「编排层」/ composite 单循环内顺序编排）：这个技能声明「该按哪几步、什么顺序依次完成」的有序步骤；被召回/点选时注入一行「多步编排」指引、引导 AI 按步骤逐步完成。并行子代理为后续里程碑。 */
  steps?: string[];
  /** 知识订阅（FR7 §十「知识库驱动升级」）：这个技能订阅了本工作区知识库的哪些条目 id；知识更新→自动/手动把最新正文（带「来自知识库：X」标注）刷进知识层、可追溯、可回滚、可取消订阅。本工作区实例绑定，不随导出/复制迁移。 */
  knowledgeSources?: string[];
  /** 带东西（2026-09-21）：关联的 RPA 流程（id + 名字快照）；附带文件（本人媒体目录里的文件·url 供打开、path 给模型读）。 */
  flows?: Array<{ id: string; name: string }>;
  assets?: Array<{ name: string; url: string; path: string; mime?: string; size?: number }>;
  prompt: string;
  enabled: boolean;
  /** 置顶：浮到列表与快捷菜单最前。 */
  pinned?: boolean;
  /** 使用次数（技能用量统计）。 */
  useCount?: number;
  lastUsedAt?: number;
  /** 一键回退「旧版纯指令行为」（FR11）：true＝这个第二代技能当前只按入口层指令注入，能力/知识/模板三层暂不注入（旧层零损失保留、可一键恢复）。出问题时的安全回退。 */
  legacy?: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface SkillList {
  skills: Skill[];
  /** 本角色「一键否决」自动推荐的技能 id（FR2）：列在内者只挡自动、不影响手动点选；面板据此标「已静音·恢复」。 */
  mutedIds?: string[];
}
export interface SkillInput {
  name?: string;
  category?: string;
  description?: string;
  triggers?: string;
  examples?: string;
  knowledge?: string;
  templates?: string;
  /** 能力层（FR3）：声明「可调用系统能力」的 tag 列表；后端再过白名单、去重、规范序，非法 tag 丢弃。 */
  capabilities?: string[];
  /** 编排层（FR3 §六层能力包④）：多步顺序编排的步骤数组；后端 sanitizeSteps 截尾/限长/去空。传空＝清掉编排。 */
  steps?: string[];
  /** 知识订阅（FR7）：订阅的本工作区知识条目 id 列表；后端去重、限量、限长。传空＝取消全部订阅。 */
  knowledgeSources?: string[];
  prompt?: string;
  enabled?: boolean;
}

/** 能力层白名单目录里的一项（FR3 §六层能力包③）：tag＝机器标识、label＝给用户看的人话名。 */
export interface SkillCapability {
  tag: string;
  label: string;
}

/** 可订阅知识源（FR7 §十）：本工作区知识库的一条条目元信息（只元信息不含正文）；供编辑器渲染「订阅知识源」勾选。 */
export interface SkillKnowledgeSource {
  id: string;
  title: string;
  enabled: boolean;
  /** 正文字数（供展示，帮用户判断该条体量）。 */
  length: number;
}

/** 技能清单里「六层能力包」某一层的承载情况（FR1 §六层能力包 / 后端 buildSkillManifest）。 */
export interface SkillManifestLayer {
  key: 'entry' | 'knowledge' | 'capability' | 'orchestration' | 'template' | 'growth';
  label: string;
  /** 这一层当前是否真有内容（编排层：声明了多步即 present＝composite 顺序编排已落地；并行子代理 / 步骤级超时隔离为后续里程碑，detail 里如实附注）。 */
  present: boolean;
  detail: string;
}
/**
 * 技能清单 / manifest（FR1 §三「每个技能带一份清单」+ FR11 形态识别）：后端从扁平技能记录**派生**的「一眼看懂」自描述，
 * 全部取自真实数据、绝不编造（编排层未建即如实标「未启用」）。前端只渲染、不另算一份（同一逻辑只留一处）。
 */
export interface SkillManifest {
  id: string;
  name: string;
  /** 形态（FR11）：v1＝纯指令最小包（只有入口层）；v2＝六层能力包（配了知识/能力/模板/订阅任一更深层）。 */
  generation: 'v1' | 'v2';
  generationLabel: string;
  /** 是否已「一键回退到旧版纯指令行为」（FR11）：true＝虽是第二代包，但当前只按入口层指令注入、后三层暂休眠（可一键恢复）。 */
  legacy: boolean;
  identity: { name: string; category?: string; description?: string };
  triggers: { keywords: string[]; examples: string[] };
  capabilities: string[];
  resources: { promptChars: number; knowledgeChars: number; templateChars: number; capabilityCount: number; stepCount: number; knowledgeSourceCount: number };
  version: { current: number; total: number; lastReason?: string };
  layers: SkillManifestLayer[];
  enabled: boolean;
  pinned: boolean;
  useCount: number;
  createdAt: number;
  updatedAt: number;
}

// 2026-10-20：面板反复开合时，10 秒内重复打开直接吃这份记忆（写在同一个模块里，任何写操作都会立刻作废它）。
const skillsListMemo = ttlMemo(() => apiGet<SkillList>('/api/skills'), { ttlMs: 10_000 });
/** 任何会改变技能清单的写操作之后都要调它（本模块的写函数已自动调用）。 */
export function invalidateSkillsList(): void { skillsListMemo.invalidate(); }

export function listSkills() {
  return skillsListMemo.get('all');
}
/** 取「可调用系统能力」白名单目录（FR3）：供编辑器渲染能力复选框、tag→人话名对齐后端唯一真相（前端不另写一份）。 */
export function listCapabilities() {
  return apiGet<{ capabilities: SkillCapability[] }>('/api/skills/capabilities');
}
/** 一键补齐回执：filled＝大模型据已填内容生成的、**原本为空**字段的草稿（前端只把这些填进对应空框，用户过目后再保存）。 */
export interface SkillAutofillResult {
  ok: boolean;
  filled: {
    triggers?: string;
    examples?: string;
    knowledge?: string;
    templates?: string;
    capabilities?: string[];
    steps?: string[];
  };
}
/**
 * 一键补齐（技能编辑页·用户 2026-06-30）：把当前已填内容发后端，用本账号对话大模型补齐**还没填**的可选字段
 * （触发词 / 示例问法 / 可调用系统能力 / 多步编排 / 技能专属知识库 / 产出模板）。只回原本为空、且这次真生成的字段；
 * 没配对话模型 / 调用失败 / 没解析出 → 后端回 400（前端 catch 到原样提示，不假装补齐成功）。不落库，保存仍走 createSkill / updateSkill。
 */
export function autofillSkill(input: SkillInput) {
  return apiPost<SkillAutofillResult>('/api/skills/autofill', input);
}
/** 取可订阅知识源清单（FR7 §十）：本工作区知识库的条目元信息，供编辑器渲染「订阅知识源」勾选。 */
export function listKnowledgeSources() {
  return apiGet<{ sources: SkillKnowledgeSource[] }>('/api/skills/knowledge-sources');
}
/**
 * 立即同步知识订阅（FR7 §十「刷新」）：把本技能订阅到的知识条目最新正文刷进知识层（带可追溯标注、有变化则旧版自动备份可回滚、幂等）。
 * 回执：synced＝真合进的条目数、unavailable＝已失效（删/禁用/正文空）数、changed＝知识层是否真变化 + 最新技能列表。
 */
export function refreshSkillKnowledge(id: string) {
  const p = apiPost<{ ok: boolean; skill: Skill; synced: number; unavailable: number; changed: boolean } & SkillList>(
    `/api/skills/${encodeURIComponent(id)}/refresh-knowledge`,
    {},
  );
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
/**
 * 取技能清单 / manifest（FR1 §三「每个技能带一份清单」+ FR11 形态识别）：后端只读派生该技能的「一眼看懂」自描述
 * （身份/触发/六层能力类型/资源体量/版本时间线/第一代 vs 第二代形态）。不改数据、纯读。
 */
export function getSkillManifest(id: string) {
  return apiGet<{ manifest: SkillManifest }>(`/api/skills/${encodeURIComponent(id)}/manifest`);
}

/** 复盘里的一条诊断（FR5 §八「复盘」/ 后端 buildSkillReview）：level＝good 表现好 / warn 该改 / tip 可优化。 */
export interface SkillReviewFinding {
  level: 'good' | 'warn' | 'tip';
  code: string;
  message: string;
}
/**
 * 技能复盘报告（FR5 §八「失败/纠正/低分→复盘→改进」）：后端从真实用量 + 自动命中记录 + 六层承载**派生**的「健康体检」，
 * 全取真实数据、绝不编造（没审计数据即如实说"还没数据可复盘"）。前端只渲染、不另算一份。改进 suggestions 是"该往哪改"的方向，
 * "据复盘自动改写技能并经你确认"为后续里程碑（诚实边界，不假装已能自动改）。
 */
export interface SkillReview {
  id: string;
  name: string;
  enabled: boolean;
  muted: boolean;
  generation: 'v1' | 'v2';
  stats: {
    useCount: number;
    appliedCount: number;
    auditTotal: number;
    confidentHits: number;
    strongHits: number;
    lastAppliedAt?: number;
  };
  summary: string;
  findings: SkillReviewFinding[];
  suggestions: string[];
}
/** 取技能复盘报告（FR5 §八「复盘」）：后端只读派生该技能的健康结论/诊断/改进方向。不改数据、纯读。 */
export function getSkillReview(id: string) {
  return apiGet<{ review: SkillReview }>(`/api/skills/${encodeURIComponent(id)}/review`);
}

/** 自我进化提案里"删掉某条触发词"的一项（FR5 确认闸 / 后端 proposeSkillEvolution）：删哪个、为什么删、归类。 */
export interface SkillEvolutionRemoval {
  value: string;
  reason: string;
  code: 'false-trigger' | 'duplicate' | 'stopword-only';
}
/**
 * 自我进化提案（FR5「改进 → **改进须你点确认才生效**」/ Q1「不分高危低危都要确认」）：后端**确定性**算出的、一份**待你确认**的改进——
 * 删哪些过宽/脏触发词、改完触发词长啥样、复验前后这条技能还误命中几条考题。前端只渲染、确认时只回传 id（服务端重算·单一事实来源）。
 * 诚实边界：本期只优化触发词；自动改写技能指令/知识为后续里程碑（不假装已能自动改）。
 */
export interface SkillEvolutionProposal {
  id: string;
  name: string;
  actionable: boolean;
  kind: 'prune' | 'clean' | 'disabled';
  summary: string;
  removals: SkillEvolutionRemoval[];
  nextTriggers: string;
  exam: { total: number; beforeHits: number; afterHits: number; residual: string[] };
}
/** 取自我进化提案（FR5 确认闸·预览·只读不改）：后端确定性算出该删哪些触发词 + 复验前后误命中数。纯读、绝不落库。 */
export function getSkillEvolution(id: string) {
  return apiGet<{ proposal: SkillEvolutionProposal }>(`/api/skills/${encodeURIComponent(id)}/evolution`);
}
/**
 * 确认应用自我进化提案（FR5 确认闸·**确认即生效**·Q1 落点）：服务端**重算**提案后才落库为新版本（origin='evolve'·可回滚）。
 * applied=false＝重算后已无可应用改进（如实回执、不空写版本）；回执带最新 list（含 skills/mutedIds），前端据此刷新。
 */
export function applySkillEvolution(id: string) {
  const p = apiPost<{ ok: boolean; applied: boolean; proposal: SkillEvolutionProposal; skill?: Skill } & SkillList>(
    `/api/skills/${encodeURIComponent(id)}/evolution/apply`,
    {},
  );
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
export function createSkill(input: SkillInput) {
  const p = apiPost<{ ok: boolean; skill: Skill } & SkillList>('/api/skills', input);
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
export function updateSkill(id: string, patch: SkillInput) {
  const p = apiPut<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/${encodeURIComponent(id)}`, patch);
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
export function setSkillEnabled(id: string, enabled: boolean) {
  const p = apiPost<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/${encodeURIComponent(id)}/enabled`, { enabled });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
export function setSkillPinned(id: string, pinned: boolean) {
  const p = apiPost<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/${encodeURIComponent(id)}/pinned`, { pinned });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
/** 记一次使用（点"使用"该技能时调用，用量统计 +1）；fire-and-forget。 */
export function recordSkillUse(id: string) {
  return apiPost<{ ok: boolean; skill: Skill }>(`/api/skills/${encodeURIComponent(id)}/use`, {});
}
/**
 * 一键否决 / 撤销自动推荐（FR2 line187「用户一键否决」+ line188「撤销」）：muted=true 否决、false 撤销恢复。
 * 否决后该技能只挡"自动"（不再自动推荐+不再自动注入上下文），仍可手动点选；回执带最新 list（含 mutedIds）。
 */
export function setSkillAutoMuted(id: string, muted: boolean) {
  const p = apiPost<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/${encodeURIComponent(id)}/auto-mute`, { muted });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
/**
 * 一键回退到「旧版纯指令行为」/ 恢复新版能力（FR11 line185「可一键回退到旧版技能行为」）：legacy=true 回退、false 恢复。
 * 回退后这个第二代技能被召回/点选时只注入入口层指令、能力·知识·模板三层暂不注入（旧层零损失保留、可一键恢复）；回执带最新 list。
 */
export function setSkillLegacy(id: string, legacy: boolean) {
  const p = apiPost<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/${encodeURIComponent(id)}/legacy`, { legacy });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
export function removeSkill(id: string) {
  const p = apiDelete<{ ok: boolean } & SkillList>(`/api/skills/${encodeURIComponent(id)}`);
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}

// —— 召回 / 自动触发（需求文档 FR2）——
/** 召回命中项：身份 + 可解释理由（为什么触发了它），**不含指令正文**（按需注入模型上下文、不下发前端）。 */
export interface SkillRecallMatch {
  id: string;
  name: string;
  category?: string;
  description?: string;
  /** 关键词法相关度分（越高越相关）。 */
  score: number;
  /** 可解释理由：如「匹配技能名「招商话术」」「命中关键词：…」「常驻技能（已置顶）」。 */
  reason: string;
  pinned: boolean;
  /** 自动触发「置信度」分档（FR2/开发文档 §五）：high 强命中 / medium 命中 / pinned 仅常驻 / low 弱相关；与注入口径一致，纯由相关度 score 相对当轮阈值折算。 */
  confidence?: 'high' | 'medium' | 'pinned' | 'low';
}
/**
 * 召回：给「当前输入草稿」→ 回「与之相关的已启用技能」（命中或置顶，最多 12 条）。
 * 供输入时提示"要不要用这些技能"；空草稿/无命中→空列表。
 * nearMisses＝「差一点就触发」(只读诊断)：确有相关度却没过当轮阈值、这轮没被自动注入的技能；
 * mutedHits＝「本会命中、但被你设为『不自动推荐』、所以这轮没用上」的技能（修『试触发里命中技能凭空消失』的盲区）；
 * disabledHits＝「与这句话相关、但被你『停用』、所以这轮没触发」的技能（补『凭空消失』的另一半盲区：停用技能连命中/差一点/被否决都进不去）；
 * threshold＝当轮灵敏度阈值（minScore），让前端把"差多少"讲清楚（FR2 描述即触发的可调试性）。
 */
export function recallSkills(text: string) {
  return apiPost<{
    matches: SkillRecallMatch[];
    nearMisses: SkillRecallMatch[];
    mutedHits: SkillRecallMatch[];
    disabledHits: SkillRecallMatch[];
    threshold: number;
  }>('/api/skills/recall', { text });
}

// —— 自动调用记录（需求文档 FR2 line192 / NFR「可解释·可观测·可审计」）——
/** 一条自动调用记录里的单个技能：名 + 置信度档位 + 为什么触发了它（绝不含指令正文）。 */
export interface SkillAuditSkill {
  name: string;
  /** 置信度档位（与召回/注入同一口径）；可能为空串。 */
  confidence?: 'high' | 'medium' | 'pinned' | 'low' | '';
  reason: string;
}
/** 一条自动调用记录：何时、当轮问题（隐私：仅前 80 字）、本轮自动应用了哪些技能。 */
export interface SkillAuditEntry {
  at: number;
  query: string;
  skills: SkillAuditSkill[];
}
/**
 * 列出本工作区的「自动调用记录」（最新在前）：回看每一轮自动应用了哪些技能（含置信度与理由）。
 * limit 限条数（缺省后端回最近 50 条、环形上限 100）。
 */
export function listSkillAudit(limit?: number) {
  const qs = limit && limit > 0 ? `?limit=${Math.floor(limit)}` : '';
  return apiGet<{ entries: SkillAuditEntry[] }>(`/api/skills/audit${qs}`);
}

// —— 工作流自沉淀（FR6：常一起用的技能 → 主动提议合并成一个）——
/** 一条「工作流合并提议」：哪几个技能常被自动一起用、用过多少轮、最近一次何时。key 为采纳/忽略时回传的稳定键。 */
export interface WorkflowSuggestion {
  key: string;
  names: string[];
  count: number;
  lastAt: number;
}
/** 列出当前应主动提议的工作流合并组合（已采纳/忽略过的不再出现；只列「现在还合得起来」的）。 */
export function getWorkflowSuggestions() {
  return apiGet<{ suggestions: WorkflowSuggestion[] }>('/api/skills/workflow/suggestions');
}
/** 一键忽略某条提议：之后绝不再就同一组合重复提议。回执带刷新后的提议列表。 */
export function dismissWorkflow(key: string) {
  const p = apiPost<{ ok: boolean; suggestions: WorkflowSuggestion[] }>('/api/skills/workflow/dismiss', { key });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}
/** 一键采纳某条提议：把这组技能六层合并成一个新技能并落库。回执带新技能 + 刷新后的提议列表。 */
export function adoptWorkflow(key: string) {
  const p = apiPost<{ ok: boolean; skill: Skill; suggestions: WorkflowSuggestion[] }>('/api/skills/workflow/adopt', { key });
  p.then(() => invalidateSkillsList()).catch(() => undefined); // 写成功就作废列表记忆（失败不作废，下次照旧真请求）
  return p;
}

// ═════════════════════════════════════════════════════════════════
// 技能成效账 + 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）
//   成效账：自动调用记录 × 你对那条回复点的 👍/👎 → 每个技能用了几次 / 赞 / 踩 / 踩的原因。
//   自动发现：你反复在做、却还没有技能的一类事 → 模型起草（名 / 触发词 / 做法），采纳即建成技能，忽略即不再提。
// ═════════════════════════════════════════════════════════════════
export interface SkillEffectRow {
  name: string;
  applied: number;
  up: number;
  down: number;
  lastAt: number;
  downReasons: string[];
}
export interface SkillEffectReport {
  skills: SkillEffectRow[];
  /** 与自动调用记录同序：那一轮回复被赞 / 被踩 / 没评价；matched＝能与会话对上。 */
  entries: Array<{ at: number; outcome?: 'up' | 'down'; matched: boolean }>;
  total: number;
  matched: number;
  rated: number;
  note: string;
}
export function getSkillEffect() {
  return apiGet<SkillEffectReport>('/api/skills/effect');
}
export interface DiscoverDraft {
  name: string;
  triggers: string[];
  prompt: string;
}
export interface DiscoverSuggestion {
  key: string;
  samples: string[];
  count: number;
  convs: number;
  lastAt: number;
  draft: DiscoverDraft;
  drafted: 'model' | 'triggers-only';
  note?: string;
}
export function getDiscoverSuggestions() {
  return apiGet<{ suggestions: DiscoverSuggestion[]; lastRunAt: number | null; handled: number }>('/api/skills/discover');
}
/** 现在跑一次发现（读会话 → 聚簇 → 候选 → 模型起草）；模型起草最长一分钟一条，整体可能要一两分钟。 */
export function runDiscover() {
  return apiPost<{ ok: boolean; suggestions: DiscoverSuggestion[]; method: 'vector' | 'token'; note: string; lastRunAt: number }>('/api/skills/discover/run', {}, { timeoutMs: 0 });
}
export function dismissDiscover(key: string) {
  return apiPost<{ ok: boolean; suggestions: DiscoverSuggestion[] }>('/api/skills/discover/dismiss', { key });
}
/** 采纳：按草稿（可先改名字 / 触发词 / 做法）建成技能。 */
export function adoptDiscover(key: string, edits?: Partial<DiscoverDraft>) {
  return apiPost<{ ok: boolean; skill: Skill; suggestions: DiscoverSuggestion[] }>('/api/skills/discover/adopt', { key, ...(edits || {}) });
}

// ═════════════════════════════════════════════════════════════════
// 技能带东西（优化清单第 7 条·2026-09-21）：关联流程走普通保存（flows 字段）；附带文件单独上传 / 解除挂接。
// ═════════════════════════════════════════════════════════════════
/** 给技能挂一份文件：文件本体经你的媒体目录落盘，技能记下名字与路径；注入时告诉模型「需要时用 read_file 读它」。最多 20MB。 */
export function uploadSkillAsset(id: string, file: { name: string; dataUrl: string; mime?: string }) {
  return apiPost<{ ok: boolean; skill: Skill; asset: { name: string; url: string; path: string } }>(`/api/skills/${encodeURIComponent(id)}/assets`, file, { timeoutMs: 0 });
}
/** 解除挂接（文件本身仍在媒体库里）。 */
export function removeSkillAsset(id: string, name: string) {
  return apiDelete<{ ok: boolean; skill: Skill; note?: string }>(`/api/skills/${encodeURIComponent(id)}/assets/${encodeURIComponent(name)}`);
}
/** 本工作区的 RPA 流程清单（给「关联流程」勾选用；没有 RPA 权限就拿不到，编辑器隐藏这一节）。 */
export function listRpaFlowsForSkills() {
  return apiGet<{ flows: Array<{ id: string; name: string; status?: string }> }>('/api/rpa/flows');
}

// —— 错例考题（FR5/US3 line149「错例存成考题防再犯」/ 开发文档 §五 line365「不该用乱用」/ line221「受控考题回归验证」）——
/** 一道错例考题：记下「这句话不该自动触发任何技能」，供一键回归自检防乱命中回潮。 */
export interface SkillExamCase {
  id: string;
  text: string;
  createdAt: number;
}
/** 回归自检结果：pass＝当前确实不触发任何技能（没回潮）；没过则 hitSkillNames 列出现在会误触发哪些技能。 */
export interface SkillExamCaseResult extends SkillExamCase {
  pass: boolean;
  hitSkillNames: string[];
}
/** 列出本角色的全部错例考题（最近在前）。 */
export function listExamCases() {
  return apiGet<{ cases: SkillExamCase[] }>('/api/skills/exam-cases');
}
/** 新增一道错例考题（存一句"不该乱触发的话"）。空话后端回 400；幂等（同一句话只记一条）。回执带最新清单。 */
export function addExamCase(text: string) {
  return apiPost<{ ok: boolean; case: SkillExamCase; cases: SkillExamCase[] }>('/api/skills/exam-cases', { text });
}
/** 删除一道错例考题，回剩余清单。 */
export function delExamCase(id: string) {
  return apiDelete<{ ok: boolean; cases: SkillExamCase[] }>(`/api/skills/exam-cases/${encodeURIComponent(id)}`);
}
/** 回归自检：在当前召回口径下逐句重跑全部错例考题，回每句过没过 + 现在会误触发哪些技能，以及通过/回潮各几条。 */
export function runExamCases() {
  return apiPost<{ ok: boolean; results: SkillExamCaseResult[]; passN: number; failN: number }>('/api/skills/exam-cases/run', {});
}

// —— 一键批量导出 / 导入（技能包）——
/** 固定格式的技能包：可下载分享、在别处一键导入批量安装。items 是剥离了 id/时间/用量的可复用本体。 */
export interface SkillsPackage {
  kind: string;
  version: number;
  exportedAt: number;
  count: number;
  items: SkillInput[];
}
/** 批量导入回执：导入/重复跳过/超限跳过/非法跳过 各几条 + 导入后的最新列表；result＝§11.4 冲突处置明细（带裁决导入时给）。 */
export interface SkillImportResult {
  ok: boolean;
  imported: number;
  skippedDup: number;
  skippedInvalid: number;
  /** §11.4 冲突处置明细：新增/覆盖(旧版已备份)/跳过/都留/相同略过/非法 各几条。 */
  result?: SkillImportDetail;
  skills: Skill[];
}

// —— 导入同名冲突策略（FR9 §11.4）——
/** 单个同名冲突的处置：覆盖既有 / 跳过不导 / 两者都留（新建副本）。 */
export type SkillConflictResolution = 'overwrite' | 'skip' | 'keep';
/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 同名但内容不同(需裁决) / 非法。 */
export type SkillImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';
/** 预扫描里的一条：只读分类，供前端列冲突清单。 */
export interface SkillImportPreviewItem {
  name: string;
  category?: string;
  description?: string;
  status: SkillImportItemStatus;
  existingLen?: number;
  incomingLen?: number;
}
/** 预扫描结果：逐条分类 + 四类计数 + 去重后的冲突技能名清单。 */
export interface SkillImportPreview {
  items: SkillImportPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}
/** 用户对冲突的裁决：default＝整批默认；perName＝按技能名逐条覆盖默认。 */
export interface SkillImportResolution {
  default?: SkillConflictResolution;
  perName?: Record<string, SkillConflictResolution>;
}
/** 覆盖式导入明细回执：新增/覆盖(旧版已备份)/跳过/都留/相同略过/非法 各几条。 */
export interface SkillImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}
/** 一条备份（旧版快照）的来源（FR5 §8.7 可读身份）：手动编辑前 / 导入覆盖前 / 复制覆盖前 / 管理员下发覆盖前（FR10 §12.3）/ 回滚前（FR5 §8.8）/ 知识库同步刷新前（FR7 §十）/ 自我进化优化前（FR5 §8 确认闸）。
 *  ★必须与后端 skills/store.ts 的 SkillBackupOrigin 取值集逐一对齐（改一处先摸全链）：新增来源时这里、originLabel() 两处一并补；源码门禁会逐值核对，漏一个即红灯。 */
export type SkillBackupOrigin = 'manual-edit' | 'import-overwrite' | 'role-copy' | 'admin-dispatch' | 'rollback' | 'knowledge-sync' | 'evolve' | 'chat-update';
/** 被覆盖/被编辑技能的旧版快照（可一键恢复）：旧版本体 + 何时因何被备份 + 可读来源。 */
export interface SkillBackup {
  id: string;
  skillId: string;
  name: string;
  category?: string;
  description?: string;
  /** 触发词快照（FR2）：旧版触发词随版本留存，回滚/恢复一并带回。 */
  triggers?: string;
  /** 示例问法快照（FR2「描述即触发」）：旧版示例问法随版本留存，回滚/恢复一并带回。 */
  examples?: string;
  /** 知识层快照（FR1 §六层能力包②）：旧版的厚知识正文随版本留存（十万字级也整本留），回滚/恢复一并带回。 */
  knowledge?: string;
  /** 模板资源层快照（FR1 §六层能力包⑤）：旧版的「产出套版/范例」正文随版本留存，回滚/恢复一并带回。 */
  templates?: string;
  /** 能力层快照（FR3 §六层能力包③）：旧版声明的「可调用系统能力」tag 列表随版本留存，回滚/恢复一并带回。 */
  capabilities?: string[];
  /** 编排层快照（FR3 §六层能力包④）：旧版声明的「多步顺序编排」步骤随版本留存，回滚/恢复一并带回。 */
  steps?: string[];
  prompt: string;
  enabled: boolean;
  pinned?: boolean;
  backedUpAt: number;
  /** 该版怎么来的（§8.7）；旧数据可能缺省，前端按 reason 兜底显示。 */
  origin?: SkillBackupOrigin;
  reason: string;
  /** 一句话改动（FR5 §8.7 changeSummary）：自动生成的「这版被替换/编辑时改了什么」人话摘要；旧数据可能缺省，缺省则不显示该行。 */
  changeSummary?: string;
  /** 版本「好认的名字」（FR5 §8.7 label「用户可改名」）：用户给这版起的别名；为空时前端按技能名 / 来源兜底显示。 */
  label?: string;
  /** 收藏（标为基准/稳定版，FR5 §8.9）：收藏的备份默认不参与「一键清理」、也不被软上限自动淘汰；仍可手动单删。 */
  starred?: boolean;
  /**
   * 版本「之后效果」用量快照（FR5 §8.7 metrics）：这一版被替换前累计被用过多少次（useCount）、最近一次使用时间（lastUsedAt）。
   * 只反映真实记录到的用量；成功率 / 投诉等暂无可信数据源、不做估算。旧数据可能缺省，缺省则不显示该行。
   */
  metrics?: { useCount: number; lastUsedAt?: number };
}
/** 一键批量导出：取当前工作区全部技能的技能包（前端据此触发下载）。 */
export function exportSkills() {
  return apiGet<SkillsPackage>('/api/skills/export');
}
/** 选择性导出（FR9 §11.3）：只导出所选 id 的技能为一个技能包（后端保持列表原顺序）。 */
export function exportSelectedSkills(ids: string[]) {
  return apiPost<SkillsPackage>('/api/skills/export-selected', { ids });
}
/** 导入预扫描（FR9 §11.4 dry-run）：把技能包发给后端只读分类，回冲突清单供用户裁决。绝不改库。 */
export function previewImportSkills(pkg: unknown) {
  return apiPost<SkillImportPreview>('/api/skills/import/preview', pkg);
}
/**
 * 一键批量导入：把技能包发给后端批量安装。
 *  - 不传 resolution＝旧行为（同名内容不同都装、一字不差才跳过、不覆盖）；
 *  - 传 resolution（FR9 §11.4）＝对同名冲突按裁决：覆盖(旧版备份可回滚)/跳过/都留。
 */
export function importSkills(pkg: unknown, resolution?: SkillImportResolution) {
  return postImport<SkillImportResult>('/api/skills/import', pkg, resolution);
}

// —— 覆盖备份区（FR9 §11.4「覆盖可回滚」）——
/** 列出被覆盖式导入替换掉的旧版技能备份（按备份时间倒序）。 */
export function listSkillBackups() {
  return apiGet<{ backups: SkillBackup[] }>('/api/skills/backups');
}
/** 从备份恢复：把某条旧版备份新建为一个技能（不覆盖现有）。 */
export function restoreSkillBackup(id: string) {
  return apiPost<{ ok: boolean; skill: Skill } & SkillList>(`/api/skills/backups/${encodeURIComponent(id)}/restore`, {});
}
/**
 * 回到这个版本（FR5 §8.8「一键回滚·可逆·不丢」）：把该备份内容就地设回当前生效。回滚前后端会先把"当前版"存进时间线，
 * 故当前版不丢、可再回滚；回传刷新后的技能列表与备份时间线（多出一条"回滚前的版本"）。
 * recoveredAsNew=true 表示目标技能已被删除、退化为"恢复成新技能"。
 */
export function rollbackSkillBackup(id: string) {
  return apiPost<{ ok: boolean; skill: Skill; recoveredAsNew: boolean; backups: SkillBackup[] } & SkillList>(
    `/api/skills/backups/${encodeURIComponent(id)}/rollback`,
    {},
  );
}

// —— 版本对比（FR5 §8.8「与当前版并排看」/ Q5「用户怎么区分哪个版本是哪个」）——
/** 对比里一个字段的呈现方式：text＝短文本整段对照；long＝长正文只给字数+开头预览（不全量回传）；list＝有序清单逐项对照。 */
export type SkillVersionFieldKind = 'text' | 'long' | 'list';
/** 版本对比里「一个内容字段」在两版的取值与是否变化。 */
export interface SkillVersionField {
  key: string;
  label: string;
  kind: SkillVersionFieldKind;
  changed: boolean;
  /** text：整段值；long：开头有界预览。 */
  a?: string;
  b?: string;
  /** long＝字数；list＝条数。 */
  aLen?: number;
  bLen?: number;
  /** long：是否只截了开头（完整内容请用回滚/恢复取回）。 */
  aTruncated?: boolean;
  bTruncated?: boolean;
  /** list：A→B 新增 / 移除的条目。 */
  added?: string[];
  removed?: string[];
  /** list：两版完整清单。 */
  aList?: string[];
  bList?: string[];
}
/** 版本对比里「一侧版本」的可读身份（§8.7）。 */
export interface SkillVersionSide {
  ref: string;
  /** 'current'＝当前在用版、'backup'＝历史版本（前端据此标「当前使用中」，不另存 isCurrent·单一事实来源）。 */
  kind: 'current' | 'backup';
  skillId: string;
  name: string;
  when?: number;
  label?: string;
  origin?: SkillBackupOrigin;
  reason?: string;
  changeSummary?: string;
  starred?: boolean;
}
/** 版本对比结果（§8.8）：两侧身份 + 逐字段差异 + 变化项数。 */
export interface SkillVersionCompare {
  a: SkillVersionSide;
  b: SkillVersionSide;
  fields: SkillVersionField[];
  changedCount: number;
}
/**
 * 对比两个版本（FR5 §8.8）：每侧 ref＝'current:<skillId>'（当前在用版）或 备份 id（历史版本）。
 * 既能「某历史版 ↔ 当前版」、也能「任意两历史版」并排对照；任一侧已删 → 后端 404。
 */
export function compareSkillVersions(a: string, b: string) {
  return apiPost<SkillVersionCompare>('/api/skills/backups/compare', { a, b });
}

/** 删除一条覆盖备份。 */
export function removeSkillBackup(id: string) {
  return apiDelete<{ ok: boolean; backups: SkillBackup[] }>(`/api/skills/backups/${encodeURIComponent(id)}`);
}

// —— 备份区·版本清理与收藏（FR5 §8.9）——
/** 收藏 / 取消收藏一条备份（标为基准/稳定版）：收藏的默认不参与「一键清理」、也不被软上限自动淘汰。 */
export function setSkillBackupStarred(id: string, starred: boolean) {
  return apiPost<{ ok: boolean; backup: SkillBackup; backups: SkillBackup[] }>(
    `/api/skills/backups/${encodeURIComponent(id)}/star`,
    { starred },
  );
}
/** 批量删除备份（多选/全选）：按 id 一次性真删（不进回收站）。回执含真删条数 + 删后列表。 */
export function removeSkillBackups(ids: string[]) {
  return apiPost<{ ok: boolean; removed: number; backups: SkillBackup[] }>('/api/skills/backups/remove', { ids });
}
/** 给某条备份改名（FR5 §8.7 label「用户可改名」）：把某版起成好认的名字；传空串＝清除自定义名、回落按技能名/来源显示。 */
export function renameSkillBackup(id: string, label: string) {
  return apiPost<{ ok: boolean; backup: SkillBackup; backups: SkillBackup[] }>(
    `/api/skills/backups/${encodeURIComponent(id)}/label`,
    { label },
  );
}
/** 一键清理·预览（dry-run）：算出"只保留最近 N 版 ＋ 我收藏的"将删清单，绝不改库，供用户过目确认。 */
export interface SkillBackupCleanupPreview {
  toDelete: SkillBackup[];
  deleteCount: number;
  /** 将释放的近似字节数（"约 X"展示用）。 */
  freedApprox: number;
  keepCount: number;
  total: number;
}
export function previewSkillBackupCleanup(keepN: number) {
  return apiPost<SkillBackupCleanupPreview>('/api/skills/backups/cleanup/preview', { keepN });
}
/** 一键清理·执行：保留"最近 N 版非收藏 ＋ 全部收藏"，其余物理删除、释放空间。 */
export function cleanupSkillBackups(keepN: number) {
  return apiPost<{ ok: boolean; removed: number; freedApprox: number; backups: SkillBackup[] }>(
    '/api/skills/backups/cleanup',
    { keepN },
  );
}

// —— 备份区·可选自动清理策略（FR5 §8.9，默认关）——
/** 自动清理策略：开启后超过 keepN 版自动删最老的**非收藏**旧版（绝不碰收藏/当前）。enabled 默认 false。 */
export interface SkillRetentionPolicy {
  enabled: boolean;
  keepN: number;
}
/** 读当前工作区的备份自动清理策略。 */
export function getSkillRetentionPolicy() {
  return apiGet<{ policy: SkillRetentionPolicy }>('/api/skills/backups/retention');
}
/**
 * 设置自动清理策略（开启/关闭、改 keepN）。开启或收紧后后端会**立即对现存备份执行一次**，
 * 回执含归一后的策略 + 本次因策略真删的条数/释放字节 + 最新备份列表。
 */
export function setSkillRetentionPolicy(patch: { enabled?: boolean; keepN?: number }) {
  return apiPost<{ ok: boolean; policy: SkillRetentionPolicy; removed: number; freed: number; backups: SkillBackup[] }>(
    '/api/skills/backups/retention',
    patch,
  );
}

// —— 自动触发策略（FR2「可控：默认按角色开、灵敏度可调、可按角色关闭」）——
/** 技能匹配方式（用户 2026-06-29）：关键词 / 向量大模型 / 对话大模型，准确度由低到高、速度由快到慢；默认 keyword。 */
export type SkillMatchMethod = 'keyword' | 'vector' | 'llm';
/**
 * 自动推荐相关技能的策略：enabled＝本角色是否开启自动推荐（默认开）；minScore＝灵敏度阈值（越高越严、越防误触发）；
 * method＝技能匹配方式（关键词 / 向量大模型 / 对话大模型，默认 keyword）。
 */
export interface SkillAutoTriggerPolicy {
  enabled: boolean;
  minScore: number;
  method: SkillMatchMethod;
}
/** 读当前角色的自动触发策略。 */
export function getAutoTriggerPolicy() {
  return apiGet<{ policy: SkillAutoTriggerPolicy }>('/api/skills/recall/policy');
}
/** 设当前角色的自动触发策略（开/关、改灵敏度阈值、改技能匹配方式）；回执含归一后的最新策略。 */
export function setAutoTriggerPolicy(patch: { enabled?: boolean; minScore?: number; method?: SkillMatchMethod }) {
  return apiPost<{ ok: boolean; policy: SkillAutoTriggerPolicy }>('/api/skills/recall/policy', patch);
}

// —— 角色间复制（FR10 §12.2「一键复制技能给其他角色」）——
/** 可作为复制目标的角色：当前用户自己的某个角色工作区（默认助手或某个角色），排除当前所在角色。 */
export interface RoleCopyTarget {
  /** 目标角色的工作区键：默认助手＝用户名，其余＝r:<角色id>。 */
  workspaceKey: string;
  /** 可读角色名（默认助手用其自定义名）。 */
  name: string;
}
/** 列出"当前用户自己的其他角色"作为复制目标（后端已排除当前所在角色）。 */
export function listCopyTargets() {
  return apiGet<{ targets: RoleCopyTarget[] }>('/api/skills/copy-targets');
}
/**
 * 一键把某技能复制给自己的另一个角色（生成独立副本）。
 * 同名冲突按 §11.4 策略：resolution.default＝overwrite(旧版备份)/skip/keep；相同自动略过。回执 result＝导入明细。
 */
export function copySkillToRole(id: string, toWorkspaceKey: string, resolution?: SkillImportResolution) {
  return apiPost<{ ok: boolean; result: SkillImportDetail }>(
    `/api/skills/${encodeURIComponent(id)}/copy-to-role`,
    { toWorkspaceKey, resolution },
  );
}

// —— 管理员·跨用户批量下发 / 技能档案克隆（FR10 §12.3，仅管理员）——
/** 一个用户的某个角色工作区（默认助手＝用户名，命名角色＝r:<id>）。 */
export interface AdminRole {
  workspaceKey: string;
  name: string;
  /** 是否为该用户的默认角色（默认助手）。 */
  isDefault: boolean;
}
/** 可作为下发/克隆目标的用户：含其各角色工作区 + 是否拥有「技能」功能权限（诚实口径：下发不会改它）。 */
export interface AdminUser {
  username: string;
  role: 'admin' | 'user';
  disabled: boolean;
  /** 是否拥有「技能」这项功能权限（管理员恒真）；下发本身不改动它（§12.3 不静默改对方权限）。 */
  hasSkillsPermission: boolean;
  roles: AdminRole[];
}
/** 一个下发/克隆目标：{用户名, 角色工作区键?}；workspaceKey 省略＝该用户的默认角色。 */
export interface AdminTarget {
  user: string;
  workspaceKey?: string;
}
/** 逐目标的下发/克隆结果（软处理：单目标失败不连累其余）。 */
export interface AdminTargetResult {
  ok: boolean;
  user: string;
  workspaceKey?: string;
  roleName?: string;
  /** 目标与源相同被跳过（避免自我复制）。 */
  self?: boolean;
  /** 失败/跳过原因（ok=false 时）。 */
  error?: string;
  /** §11.4 导入明细（ok=true 时）：新增/覆盖/跳过/都留/相同略过/非法 各几条。 */
  result?: SkillImportDetail;
}
/** 下发/克隆整体回执：源工作区键 + 逐目标结果。 */
export interface AdminDispatchResult {
  ok: boolean;
  source: string;
  results: AdminTargetResult[];
}
/** 列出所有用户及其角色，供「下发给谁」选择（仅回元信息，绝不回技能正文）。 */
export function adminListUsers() {
  return apiGet<{ users: AdminUser[] }>('/api/skills/admin/users');
}
/** 预览某目标工作区现有技能（下发前后核对）：只读，回该工作区技能清单。 */
export function adminPeekSkills(user: string, workspaceKey?: string) {
  const qs = new URLSearchParams({ user });
  if (workspaceKey) qs.set('workspaceKey', workspaceKey);
  return apiGet<SkillList>(`/api/skills/admin/peek?${qs.toString()}`);
}
/**
 * 跨用户批量下发：把当前管理员工作区里所选的多条技能，一次性下发到多个 {用户,角色} 目标。
 * 同名冲突按 §11.4 策略；被下发用户侧旧版自动备份可回滚（origin=admin-dispatch）。
 */
export function adminDispatchSkills(skillIds: string[], targets: AdminTarget[], resolution?: SkillImportResolution) {
  return apiPost<AdminDispatchResult>('/api/skills/admin/dispatch', { skillIds, targets, resolution });
}
/**
 * 技能档案整套克隆：把来源工作区（缺省＝管理员当前工作区，可指定为管理员自己的另一角色）的**全部技能**克隆到多个目标。
 * 诚实边界：克隆技能本体 ＋ 启用/置顶状态，**不含**账号级 skills 功能权限（权限仍由「用户管理」显式开关）。
 */
export function adminCloneProfile(targets: AdminTarget[], resolution?: SkillImportResolution, from?: { workspaceKey: string }) {
  return apiPost<AdminDispatchResult>('/api/skills/admin/clone-profile', { targets, resolution, ...(from ? { from } : {}) });
}

// —— 岗位推荐技能目录（用户 2026-06-30「仅管理员可改」）——
// 目录 = 代码内置静态目录（前端 SUGGESTIONS）减去「管理员隐藏名单 hidden」，再并上「管理员自定义条目 skills」。
// 全员只读 listRecommendCatalog；增/改/删自定义条目 + 设隐藏名单都是**仅管理员**（后端 adminOnly 守卫，普通用户调用必 403）。
/** 岗位推荐目录回执：skills＝管理员自定义条目；hidden＝被管理员隐藏的内置项名单（按 name）。 */
export interface RecommendCatalog {
  skills: Skill[];
  hidden: string[];
}
/** 全员只读：取管理员自定义条目 + 内置隐藏名单（前端据此合并出最终目录展示）。 */
export function listRecommendCatalog() {
  return apiGet<RecommendCatalog>('/api/skills/recommend-catalog');
}
/** 仅管理员：新增一条自定义岗位推荐条目。 */
export function createRecommendEntry(input: SkillInput) {
  return apiPost<{ ok: boolean; skill: Skill } & RecommendCatalog>('/api/skills/recommend-catalog', input);
}
/** 仅管理员：改写一条自定义岗位推荐条目。 */
export function updateRecommendEntry(id: string, patch: SkillInput) {
  return apiPut<{ ok: boolean; skill: Skill } & RecommendCatalog>(`/api/skills/recommend-catalog/${encodeURIComponent(id)}`, patch);
}
/** 仅管理员：删除一条自定义岗位推荐条目（不影响内置隐藏名单）。 */
export function deleteRecommendEntry(id: string) {
  return apiDelete<{ ok: boolean } & RecommendCatalog>(`/api/skills/recommend-catalog/${encodeURIComponent(id)}`);
}
/** 仅管理员：覆盖式设「内置项隐藏名单」（全量替换，传最终名单）。改/删某条内置推荐都靠它落地。 */
export function setRecommendHidden(hidden: string[]) {
  return apiPost<{ ok: boolean } & RecommendCatalog>('/api/skills/recommend-catalog/hidden', { hidden });
}
