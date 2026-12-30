import { coerceText, buildAutofillPrompt } from './autofill.js';
import path from 'node:path';
import fs from 'node:fs';
import { splitSkillPrompt, renderSplitSkillBody } from './split.js';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { VectorFileCache } from '../core/vector-file-cache.js'; // 技能签名向量落盘（首响提速②·2026-09-21）
import { createLogger } from '../core/logger.js';
import { SkillAuditStore, type SkillAuditEntry } from './audit.js';
import { sanitizeFlowLinks, sanitizeAssets, renderAssetLines, type SkillFlowLink, type SkillAsset } from './assets.js'; // 技能带东西（2026-09-21·纯函数族）

/** 技能备份区自动清理审计（FR5 §8.9「全程留痕」）：只记元信息（谁/何时/删几条/释放多少字节），绝不记技能正文。 */
const log = createLogger('skills-store');

/**
 * 技能（05 篇模块 6 / 权限 skills）：用户定制的、针对某类任务的"可复用能力"。
 *
 * v1 定位＝**可复用指令 / 快捷技能**：每个技能＝名称 + 可选分类/说明 + 一段指令文本（prompt）。
 * 在对话里"使用"某技能＝把它的指令一键填进输入框（用户可再编辑后发送），对应文档"设快捷方式、
 * 一键触发、对话召唤"。按用户隔离、落盘到应用数据根（与 personas/jobs/memory 同思路）。
 *
 * 完整形态（能力包：知识文件 + 脚本 + 工具配置、引擎可直接调用、技能源安装/导入导出）属后端+引擎
 * 大件，按需求文档后续接入；本 store 先承载"可复用指令"这一最有用、可立即落地的切片。
 */
import {
  STOPWORDS, MAX_AUTOTRIGGER_SCORE, VEC_SIM_BASE, VEC_SIM_GAIN, tokenize, splitTriggers, scoreSkill, confidenceOf, normalizeMatchMethod, skillMatchSignature, sha, dot, vectorScoreFromSim, llmRelevanceScore, parseLlmPicks, parseLlmObject, withOnDemand, oneOfSameName, markWeakFallback,
} from './match-core.js';
// 原样再导出（既有门禁/调用方从 skills/store.js 引这些名字·零回归）
export {
  STOPWORDS, MAX_AUTOTRIGGER_SCORE, VEC_SIM_BASE, VEC_SIM_GAIN, tokenize, splitTriggers, scoreSkill, confidenceOf, normalizeMatchMethod, skillMatchSignature, sha, dot, vectorScoreFromSim, llmRelevanceScore, parseLlmPicks, parseLlmObject,
};
export type { SkillConfidence } from './match-core.js';
import type { SkillConfidence } from './match-core.js';  // 本文件内注解自用（re-export 不带进局部作用域）

// 判定侧进程级小状态族已拆到 match-cache.ts（T117·2026-09-05：首响预算 + 判定结果缓存 + 熔断滑窗）。
import { breakerShouldSkip, breakerNote, logBreakerOpened, overrideCacheKey, judgeWithCacheAndBudget, type SkillMatchOpts } from './match-cache.js';
export type { SkillMatchOpts } from './match-cache.js';
// 原样再导出（既有门禁/调用方从 skills/store.js 引这些名字·零回归）
export {
  SKILL_TURN_BUDGET_MS, SKILL_OVERRIDE_TTL_MS, SKILL_LLM_BREAKER_SLOTS, SKILL_LLM_BREAKER_FAILS, SKILL_LLM_BREAKER_COOLDOWN_MS,
  SKILL_LLM_BREAKER_MAX_AGE_MS, SKILL_LLM_BREAKER_WINDOW_MS, _resetLlmBreakerForTest, _resetOverrideCacheForTest,
} from './match-cache.js';

// 技能洞察族已拆到 skillinsights.ts（2026-08-23·清单/复盘/进化/考题——纯函数族）；本地类方法用 + 再导出（消费方 import 路径不变）。
import { buildSkillManifest, buildSkillReview, proposeSkillEvolution, type SkillRecallMatch, type SkillExamCase, type SkillExamCaseResult, type SkillManifest, type SkillReview, type SkillEvolutionProposal } from './skillinsights.js';
export { buildSkillManifest, buildSkillReview, proposeSkillEvolution } from './skillinsights.js';
export type { SkillRecallMatch, SkillExamCase, SkillExamCaseResult, SkillManifestLayer, SkillManifest, SkillReviewFinding, SkillReview, SkillEvolutionRemoval, SkillEvolutionProposal } from './skillinsights.js';

export interface Skill {
  id: string;
  name: string;
  /** 分类（可选）：用于在面板里分组，如"文档""销售""通用"。 */
  category?: string;
  /** 一句话说明（可选）：这个技能是干嘛的。 */
  description?: string;
  /**
   * 触发词（可选，FR2 自动触发引擎 / 开发文档 §五「name＋description＋triggers.examples 入索引」）：
   * 用户给这个技能定的「用户这么说就该想到我」的关键词 / 触发示例，逗号或换行分隔（如"退货政策, 售后, 怎么退货"）。
   * 喂进自动触发的**召回打分**——用户当轮话里命中触发词＝最强信号（命中更准、"为什么调用了它"更具体）；
   * 它只参与**匹配**，**不**注入模型上下文（不进 prompt 正文、不占字数预算）。
   */
  triggers?: string;
  /**
   * 示例问法（可选，FR2「描述即触发」需求文档 line112 / 开发文档 §五 line183「name＋description＋triggers.examples 入索引」）：
   * 用户给这个技能配的「用户大概会这么问」的**整句示例**，换行或逗号分隔（如"帮我做一份产品报价单 / 这个月的销售提成怎么算"）。
   * 与「触发词」是**两种信号**：触发词＝短关键词（退货, 售后）按整条短语/分词精确命中；示例问法＝整句口语，靠**与当轮问题的分词重合**
   * 做模糊匹配——用户问得越像某条示例、越判定「就是冲这个技能来的」（强信号，仅次于显式触发词）。它只参与**召回匹配**，
   * **不**注入模型上下文（不进 prompt 正文、不占字数预算），与 triggers 同源同口径。
   */
  examples?: string;
  /**
   * 知识层（可选，FR1 §六层能力包②「知识层：知识/规则/范例」/「渐进式披露·最重要」 + 开发文档 §七「体量不限：知识按相关度分块加载」）：
   * 这个技能随身携带的**参考知识/规则/范例正文**——可以很长（十万字级，上限 MAX_KNOWLEDGE）。它与「指令(prompt)」分工不同：
   * 指令＝每次都原样喂给模型的"怎么做"；知识＝平时**不进**上下文、只有该技能被**召回**时才**按需、按与当轮问题的相关度分块**注入的
   * "依据是什么"。这正是"渐进式披露"：入口层(说明/触发词/示例)轻量入索引管召回，知识层厚重、用到才按相关度取最相关的一小段，
   * 绝不整本塞爆上下文。知识层**只在召回后被注入**、**不参与召回打分**（召回靠 name/description/triggers/examples，保持索引轻快）。
   */
  knowledge?: string;
  /**
   * 模板资源层（可选，FR1 §六层能力包⑤「模板/资源：产出填空成型·风格统一」+ 开发文档 §3.1 templates/* / §六「产出填空成型」）：
   * 这个技能随身携带的**产出套版/范例正文**（如详情页套版、周报/报价单格式、优秀范例话术）。它与「知识层」分工不同：
   * 知识＝"依据是什么"（被召回时按相关度**分块节选**注入）；模板＝"产出长什么样"（被召回时**整段套用**注入，让模型照着填、风格统一）。
   * 同属"渐进式披露"：平时**不进**上下文、**不参与召回打分**，只在该技能被**召回**时才**按需**注入；超注入预算从开头截断（套版结构在前），绝不整本塞爆上下文。
   */
  templates?: string;
  /**
   * 能力层（可选，FR3 §六层能力包③「能力层：脚本/工具/命令·真能干活」/ 需求文档 FR3「工具类✓直接映射复用」+ 开发文档 §1.1「引擎已有大量确定性工具，✓直接映射复用」）：
   * 这个技能声明「该直接调用哪些系统现成能力」（制作文档 / 生成图片 / 翻译 PDF 保留版式 / 查线索…），取值是 SKILL_CAPABILITIES 白名单里的 tag。
   * 它**不授予**任何新权限、也不改执行链——这些工具引擎本就具备（且 run_command/操作电脑/删改文件等危险动作仍各自走安全确认，绝不因技能声明而放行）；
   * 作用是**注入一行"可调用系统能力"指引**，引导 AI 真去调用对应能力、产出可直接用的成品（而非只回"你可以去…"的建议，对应 US1/US2「真干活」）。
   * 与知识/模板层同属"按需"：仅在该技能被召回/被点选时随其分层块注入一行；不参与召回打分；非白名单 tag 一律丢弃（绝不注入空壳/编造能力）。
   */
  capabilities?: string[];
  /**
   * 编排层·多步顺序编排（FR3 §六层能力包④「编排层：子代理 / 工作流」/ 需求文档 FR3 / 开发文档 §1.1 line89「近期用『单循环内顺序编排（composite）』先落地」+ §十 line206-208「composite 多步编排（串/并）·步骤级超时与失败隔离·单步失败不连累整条」+ manifest capabilities kind=composite line155）：
   * 这个技能声明「该按哪几步、什么顺序依次完成」——一个有序的子任务清单（如竞品分析＝① 联网搜资料 ② 整理成对比表 ③ 生成 Word 报告）。
   * 被召回 / 点选时注入一行「多步编排」指引，引导模型在**单主循环内按顺序逐步完成**（这正是开发文档定级的「近期 composite 先落地」）。
   * 诚实边界：当前只做**确定性的『顺序编排指引注入』**——把步骤拼成有序指令喂给模型让它照做；引擎层「真·并行子代理 spawn / 步骤级超时隔离」是后续里程碑（M2/M3），**绝不在此假装已具备**。
   * 与知识 / 模板 / 能力层同属「按需」：仅在该技能被召回 / 点选时随其分层块注入；不参与召回打分；规整后无有效步即与「没声明」同义（不落空数组）。
   */
  steps?: string[];
  /**
   * 知识订阅（FR7 §十「知识库驱动升级」/ 需求文档 FR7 line172「技能可订阅指定知识库，知识更新时自动刷新知识层、可追溯来源、可取消订阅」/ 开发文档 manifest.knowledgeSources line156-158）：
   * 这个技能「订阅」了本工作区知识库里的哪些条目（存知识条目 id）。订阅后——
   *  · 知识库里这些条目新增/更新/删除 → 自动把它们的最新正文（带「来自知识库：<标题>」可追溯标注）刷进本技能的知识层(knowledge)（US5「自动吸收、并标注本条来自 X 文件」）；
   *  · 也可在技能卡手动点「同步知识」立即刷新；每次刷新若内容真有变化，旧版自动留备份(origin='knowledge-sync')、可回滚（绝不悄悄覆盖丢失）。
   * 它是**本工作区内的实例绑定**（id 只在本工作区有意义），故**不随技能包导出/导入、不随复制到别的角色迁移**（那边知识条目不同，迁过去会变悬空）；
   * 也**不计入版本「内容变更」**（订阅本身是设置、不是正文；真正进版本时间线的是它刷新出来的 knowledge 正文变化）。取消订阅＝在编辑器里取消勾选保存即可。
   */
  knowledgeSources?: string[];
  /** 带东西（2026-09-21·assets.ts）：关联的 RPA 流程（id + 名字快照）/ 附带文件（本人媒体目录里的文件·path 供引擎 read_file）。 */
  flows?: SkillFlowLink[];
  assets?: SkillAsset[];
  /**指令文本：使用时填进输入框的内容（如"把以下内容整理成结构化的会议纪要：…"）。 */
  prompt: string;
  /** 是否启用：停用的技能保留但不在"快捷使用"列表里出现。 */
  enabled: boolean;
  /** 置顶：置顶的技能在列表与快捷菜单里浮到最前（05 篇模块6"置顶/排序"）。 */
  pinned?: boolean;
  /** 使用次数（05 篇模块6"技能用量统计"）：每次"使用"该技能 +1；用于显示热度 + 同组内常用优先。 */
  useCount?: number;
  /** 最近一次使用时间（毫秒）。 */
  lastUsedAt?: number;
  /**
   * 一键回退「旧版纯指令行为」（FR11 line184「升级带灰度开关、出问题能退回旧行为」/ line185「可一键回退到旧版技能行为」/ §九 NFR「可回滚·绝不越改越坏」）：
   * 为 true ＝把这个（第二代六层）技能**回退成第一代纯指令行为**——被召回/被点选时**只注入入口层指令本身**，
   * 能力 / 知识 / 模板三层**暂不注入**（旧层正文**零损失保留**在技能里、可一键恢复，绝不删除）。这是"新版能力出问题时的安全阀"。
   * 可逆：恢复（设回 false / 删此字段）即重新按六层能力包行为注入。它是**行为开关、不是改内容**——不动 updatedAt、不产版本（与停用/否决同类）。
   * 第一代纯指令技能本就只有入口层，置不置此旗都无差别（前端只对第二代技能展示「回退」开关）。
   */
  legacy?: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface UserSkills {
  list: Skill[];
  /** 覆盖式导入时被替换掉的旧版技能备份（FR9 §11.4「覆盖即留备份、可回滚、绝不覆盖即永久丢失」）。 */
  backups?: SkillBackup[];
  /** 备份区自动清理策略（FR5 §8.9，默认关）：开启后超过 keepN 版自动删最老的**非收藏**旧版；不存即默认关。 */
  retentionPolicy?: SkillRetentionPolicy;
  /** 自动触发策略（FR2，默认开·严格）：本角色「自动推荐相关技能」的开关与灵敏度阈值；不存即默认 { enabled:true, minScore:6 }（用户 2026-07-06 默认改严格）。 */
  autoTriggerPolicy?: SkillAutoTriggerPolicy;
  /**
   * 自动推荐「一键否决」名单（FR2 line187「用户一键否决」/ line188「任何自动动作都给撤销」，默认空）：
   * 本角色把某技能 id 加入此名单＝**否决它的自动触发**——既不再自动推荐(recall)、也不再自动注入对话上下文(renderBlock)，
   * 让该技能彻底不再"自动出现"；但技能本体仍在、仍可在快捷菜单**手动点选**、可一键撤销恢复。
   * 与「停用(enabled=false)」语义不同：停用＝技能整个不可用（哪都不出现）；否决＝只挡"自动"、留"手动"。
   */
  mutedSkillIds?: string[];
  /**
   * FR6 工作流自沉淀「已处理的组合」名单（US4 / Q2「主动提议·可一键采纳/忽略」，默认空）：
   * 用户对某条「合并提议」点了**采纳**或**忽略**后，把该组合键记进来——之后绝不再就同一组合重复提议（主动提议·不打扰）。
   * 键＝组合内技能名规整后拼成（见 workflowComboKey）；与顺序无关、同一组技能恒得同一键。
   */
  workflowHandled?: string[];
  /**
   * 「错例考题」库（FR5/US3 line149「错例存成考题防再犯」/ 开发文档 §五 line365「不该用乱用」，默认空）：
   * 本角色把若干"不该乱触发的句子"记成考题；一键「回归自检」时在当前召回口径下逐句重跑，看有没有回潮。详见 SkillExamCase。
   */
  examCases?: SkillExamCase[];
}
interface SkillsFile {
  users: Record<string, UserSkills>;
  /**
   * 模块G·共享技能库「只读订阅开关」（与模块C 共享知识库 sharedOptOut 同构·按账号 username 存、跟人走、跨其所有角色一致；
   * 与按工作区隔离的 users 区分开）。默认**开**（全员订阅），故只存「退订集合」：在册即本人主动关掉了共享技能注入
   * （仅影响本人对话注入、绝不动共享库数据）；不在册＝默认订阅。存退订(opt-out)而非订阅(opt-in)＝零迁移：所有老账号缺省即「订阅」＝正确默认。
   */
  sharedOptOut?: Record<string, boolean>;
  /**
   * 模块·岗位推荐技能「管理员隐藏的内置项」名单（与 sharedOptOut 同构·全局一份·跟目录走不跟人走）。
   * 岗位推荐技能目录＝代码内置静态目录（SUGGESTIONS）+ 管理员自定义条目（存 RECOMMEND_CATALOG_KEY 工作区）。
   * 内置项是源码常量、改不了，故管理员「改某条内置推荐」＝把原内置项记进本隐藏名单（按 name）+ 另存一条改后的自定义条目；
   * 管理员「删某条内置推荐」＝只记进本隐藏名单。普通用户只读最终目录（内置 - 隐藏 + 自定义），改不了。
   * 默认空＝全部内置项照常展示（零迁移：老库没有此字段即「一条都没隐藏」＝正确默认）。
   */
  recommendHidden?: string[];
}

/**
 * 模块G·共享技能库（开发文档 §九「共享技能库：与共享知识库同构（保留键 + adminOnly + 用户只读可选用），让标准工作流也能统一下发」）
 * 的保留工作区键：管理员维护一份全员共享的标准技能、全员只读可选用、各自可关。
 * 以 `@` 前缀 + `:` 分隔，**确保与任何用户名或角色键永不相撞**：默认角色键＝用户名，而用户名正则 `/^[A-Za-z0-9_.\-@一-龥]{1,32}$/` 不含冒号 `:`，
 * 故 `@shared:skills` 不可能是任何用户名；专家角色键形如 `r:<id>`、不以 `@` 起头。复用 SkillsStore 现有「按工作区键隔离」的存储结构，零新表。
 */
export const SHARED_SKILLS_KEY = '@shared:skills';

/**
 * 模块G·共享技能库并入闸（开发文档 §九 / 与模块C 共享知识库 assemble.ts::sharedKeyFor 同构）：本人**订阅**（默认开）
 * 且共享技能库**非空**时返回共享技能键 → autoInject 时把「自己工作区 ∪ 共享库」一并纳入候选（并集 → 按名去重 → 同一份预算择优注入）；
 * 否则 undefined → autoInject 走单库快速路径（逐字节零回归·管理员没灌入标准技能前绝不扰动任何人）。
 *   网页对话 / 定时任务 / 官方网关 / 个人微信 / 接口服务**共用这一处**判定（改一处先摸全链·同一逻辑只留一处），
 *   杜绝此前「共享标准工作流只在网页端下发、其余四路悄悄漏掉」的口径漂移——与共享知识库 sharedKeyFor 已全通道对齐同一道理。
 *   identityKey：订阅按账号跟人走——网页端传 username；其余通道传其工作区身份键（默认角色＝账号），与 sharedKeyFor 同一取值口径。
 */
export function sharedSkillsKeyFor(skills: SkillsStore | undefined, identityKey: string): string | undefined {
  return skills && skills.isSharedSubscribed(identityKey) && skills.sharedCount() > 0 ? SHARED_SKILLS_KEY : undefined;
}

/**
 * 模块·岗位推荐技能「管理员自定义条目」的保留工作区键（与 SHARED_SKILLS_KEY 同构）：
 * 管理员在原代码内置目录（SUGGESTIONS）之外新增/改写的岗位推荐技能，存进这个保留工作区，复用 SkillsStore 现有按工作区键隔离的 CRUD，零新表。
 * 同样以 `@` 前缀 + `:` 分隔，与任何用户名（正则不含 `:`）或角色键（`r:<id>`、不以 `@` 起头）永不相撞。
 * 注意：这是一份「目录草稿」库——条目只在岗位推荐技能目录里展示供安装，**不参与任何对话注入/召回**
 * （注入只认各用户自己工作区 + 共享库 SHARED_SKILLS_KEY；本保留键没接进 chat 注入路径，天然惰性）。
 */
export const RECOMMEND_CATALOG_KEY = '@recommend:catalog';

// 错例考题（FR5/US3）：单句考题最长 500 字（与召回输入 recall 同量级，够容下一整句乱命中的话）；每角色最多留 200 道考题（足够覆盖常踩的乱命中样本，又不至于无限堆积）。
const MAX_EXAM_TEXT = 500;
const MAX_EXAM_CASES = 200;
// 触发词只是一小串关键词/示例（如"退货政策, 售后, 怎么退货"），不是正文；200 字足够，导出：前端输入上限须 == 此值（5e 串接对齐），由源码门禁钉死。
export const MAX_TRIGGERS = 200;
// 示例问法是几条整句口语（如"帮我做一份产品报价单"），比触发词长；400 字容下 4~6 条；前端输入上限须 == 此值（5e 串接对齐），由源码门禁钉死。
export const MAX_EXAMPLES = 400;
// 技能专属知识库（FR1 §六层能力包② / FR4·FR7 解除上限「知识十万字级」/ 用户 2026-06-29 明令「百分百触发该技能专属知识库」）：
// 单条技能可挂的专属参考知识正文上限，20 万字足以容下《超级智能体架构师 3.0》级别的厚知识包；存全本不丢（FR4「数量/体量不限」），
// **只要这条技能被用到（召回/点选）就 100% 全量注入**（不再按相关度分块节选·专属·全量·必达，见 renderSkillLines）。
// 前端输入上限 MAX_KNOWLEDGE_LEN 须 == 此值（5e 串接对齐），由源码门禁钉死。
export const MAX_KNOWLEDGE = 200000;
// 模板资源层（FR1 §六层能力包⑤「模板/资源：产出填空成型·风格统一」/ 开发文档 §3.1 templates/* / §六「产出填空成型」）：单条技能可挂的「产出套版/范例正文」上限，
// 6 万字足以容下详情页套版、周报/报价单格式、长范例话术；存全本不丢（FR4），注入时整段套用（结构在前、超预算从开头截断），与技能专属知识库「全量注入」不同——
// 模板是要照着填的成型骨架，从中间切碎就没法用。前端输入上限 MAX_TEMPLATES_LEN 须 == 此值（5e 串接对齐），由源码门禁钉死。
export const MAX_TEMPLATES = 60000;
// 模板层注入预算（FR1「渐进式披露·按需加载」）：单条被召回技能最多注入这么多字的「产出模板」；模板整段套用、超预算从开头截断（不打散）。
const TEMPLATE_INJECT_BUDGET = 4000;
// 注模板前要求 renderBlock 总预算至少还剩这么多空间，否则这条就不注模板（把余量留给后面技能的指令本体）。
const TEMPLATE_MIN_ROOM = 300;
// 技能注入总预算（字）：renderBlock（自动召回注入）与 renderSelected（手动点选注入）共用同一上限——技能再多/再长也只在此预算内
// 按相关度（自动）或选用顺序（手动）优先装，根治"全量塞爆上下文"。两条注入路同引一个常量，绝不一处 16000 一处别的数（同一逻辑只留一处）。
const SKILL_INJECT_BUDGET = 16000;
// 容纳按《超级智能体架构师 3.0》标准建的深度专业技能（如危机公关 ~8000 字），原 4000 会截断。
// 导出：前端 SkillsPanel 的指令输入上限 MAX_PROMPT_LEN 必须 == 此值（5e 串接对齐 / FR4 解除上限），由「源码门禁」测试钉死。

// 编排层·多步顺序编排（FR3 §六层能力包④「编排层」/ 开发文档 §1.1 line89「单循环内顺序编排（composite）先落地」/ §十 line206-208「composite 多步编排·单步失败不连累整条」）。
// 单技能最多声明这么多步：正常顺序工作流三五步、至多一二十步；超出视为异常，sanitize 时截尾（顺序在前者优先保留）。
// 编排层注入预算（字）：单条被召回技能最多注入这么多字的「多步编排」块；超预算保留前面的步骤、尾部从略并如实标注（顺序在前者优先，绝不打散步骤）。
import {
  SKILL_CAPABILITIES,
  CAP_LABEL,
  MAX_STEPS,
  MAX_STEP_LEN,
  MAX_NAME,
  MAX_CATEGORY,
  MAX_DESC,
  MAX_PROMPT,
  sanitizeCapabilities,
  sanitizeSteps,
  empty,
  exportAllSkills,
  exportManySkills,
  previewImportItems,
  importWithResolutionInto,
  buildSkillCopyItem,
  dispatchSkills,
} from './package.js'; // 导出/导入/复制族（2026-08-25 拆出·公开方法薄包装与公开常量再导出不变）
export { SKILL_CAPABILITIES, MAX_STEPS, MAX_STEP_LEN, MAX_PROMPT, MAX_NAME, MAX_CATEGORY, MAX_DESC }; // 原样再导出（routes/plugins/门禁消费方面不变）

// 知识订阅 id 列表上限（FR7）：单技能最多订阅这么多条知识条目（防脏数据/异常大值；正常用户订几条到几十条足矣）。
const MAX_KNOWLEDGE_SOURCES = 200;
// 单条知识条目 id 的最大长度（randomUUID 36 字符；给足冗余、防异常超长串混入）。
const MAX_KS_ID_LEN = 64;

const STEPS_INJECT_BUDGET = 2000;

/**
 * 把「多步编排」步骤拼成一行注入指引（FR3 编排层 / composite 单循环内顺序编排）：编号 1. 2. 3. 依次列出；
 * 超 STEPS_INJECT_BUDGET 时保留前面的步骤、尾部从略并如实标注「共 N 步，余下从略」（顺序在前者优先，绝不打散某一步）。
 * 无有效步 / 连第一步都放不下 → 返回 ''（调用方据此不注入此行）。纯函数、确定性、可门禁。
 */
// 编排层注入块的固定开头（让模型按顺序逐步完成；"单步失败不连累整条"以指引措辞表达——确定性指引，引擎层真·失败隔离/超时为后续里程碑）。
const STEPS_HEAD =
  '  ↳ 多步编排（请按顺序依次完成，每步做完再进入下一步；某步暂时完不成也照常继续后续步骤、不要中断整条流程）：';

function renderStepsLine(steps: string[]): string {
  const valid = (Array.isArray(steps) ? steps : []).map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
  if (!valid.length) return '';
  const parts: string[] = [];
  let used = STEPS_HEAD.length;
  let i = 0;
  for (; i < valid.length; i++) {
    const seg = `${i + 1}. ${valid[i]}`;
    const add = (parts.length ? ' ' : '') + seg;
    if (used + add.length > STEPS_INJECT_BUDGET) break;
    parts.push(seg);
    used += add.length;
  }
  if (!parts.length) return '';
  let line = STEPS_HEAD + parts.join(' ');
  if (i < valid.length) line += ` …（共 ${valid.length} 步，余下从略）`;
  return line;
}


/**
 * 规整知识订阅声明（FR7）：入参可为数组或逗号/换行分隔串；只保留非空字符串 id、去重、限长限量、按字典序排序（使比较/展示口径稳定）。
 * 刻意**不**校验 id 是否真存在——存在性随刷新时机变化（条目可能被删/被禁用），存在性在「同步」时再据实判定、缺失如实计「已失效」（诚实边界）。
 * 规整后无有效项 → 返回 undefined（与"没订阅"同义，不落空数组）。
 */
function sanitizeKnowledgeSources(v: unknown): string[] | undefined {
  let raw: unknown[] = [];
  if (Array.isArray(v)) raw = v;
  else if (typeof v === 'string') raw = v.split(/[\n,，、;；|]+/);
  const picked = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && id.length <= MAX_KS_ID_LEN) picked.add(id);
    if (picked.size >= MAX_KNOWLEDGE_SOURCES) break;
  }
  if (!picked.size) return undefined;
  return [...picked].sort();
}

/**
 * 把「订阅到的知识条目」合成为技能知识层正文（FR7 §十「追溯：记录这条能力来自哪份知识」/ US5「并标注本条来自 X 文件」）。纯函数、确定性、可门禁。
 * 每条前加「【来自知识库：<标题>】」可追溯标注；多条之间空行分隔；总长受 MAX_KNOWLEDGE 约束（与手写知识层同一上限）——
 * 超长则按条目顺序装到放不下为止，并在末尾如实标注「（订阅内容超长，已截断到上限）」，绝不静默丢、也绝不超额（5e/5f 串接上限对齐＋不偷工减料）。
 * entries 由调用方筛成「存在且启用」的；空数组 / 全空正文 → 返回空串（调用方据此把知识层清空）。
 */
export function composeSubscribedKnowledge(entries: Array<{ title?: string; content?: string }>): string {
  const blocks: string[] = [];
  let used = 0;
  let truncated = false;
  for (const e of entries) {
    const title = (typeof e?.title === 'string' ? e.title : '').trim() || '未命名';
    const content = (typeof e?.content === 'string' ? e.content : '').trim();
    if (!content) continue;
    const block = `【来自知识库：${title}】\n${content}`;
    const add = (blocks.length ? 2 : 0) + block.length; // 2＝条目间空行
    if (used + add > MAX_KNOWLEDGE) {
      truncated = true;
      break;
    }
    blocks.push(block);
    used += add;
  }
  let out = blocks.join('\n\n');
  if (truncated && out) {
    const note = '\n\n（订阅内容超长，已截断到上限）';
    out = out.slice(0, Math.max(0, MAX_KNOWLEDGE - note.length)) + note;
  }
  return out;
}

import { newId } from '../core/strbits.js'; // 新 id 原语（全后端归一·2026-08-25）
export { newId }; // 原样再导出（消费方 import 路径不变）
/** 取本角色「一键否决」名单为 Set（容错：字段缺失/非数组都回空集），供 recall 与 renderBlock 共用、口径一致。 */
function mutedSetOf(u: UserSkills | undefined): Set<string> {
  return new Set(Array.isArray(u?.mutedSkillIds) ? u!.mutedSkillIds : []);
}
/**
 * 从一条技能的「知识层」正文里，按与当轮问题的相关度挑出最相关的片段，并控制在 budget 字以内
 * （FR1「渐进式披露·按需加载·最重要」/ 开发文档 §七「体量不限：知识/脚本/模板存文件，运行时按相关度分块加载」）。
 * 纯函数、确定性、可门禁——这是"十万字知识只进最相关一小段、绝不整本塞爆上下文"的落地核心。
 *  - 按空行/换行切成「段」，去空白去空段；切不出段 → 空。
 *  - 全文 ≤ budget：整本带上（truncated=false）——知识不长就全给，不做无谓节选。
 *  - 超 budget：给每段按"命中多少个当轮问题分词"打分；
 *      · 有命中：按命中分高→低（同分按原序）贪心装入预算——让最相关的段优先进，**与位置无关**（末尾的强相关段也能浮上来）；
 *      · 一个都没命中（问题与知识正文无词面重合，或没有当轮问题）：回落取正文**开头**若干段（多是概述/总则，最该先给）。
 *  - 选中的段**恢复原文顺序**输出，保证阅读连贯；只要有内容被丢弃/截断即 truncated=true（如实标注"已节选"）。
 */
/**
 * 模板资源层「按需注入」取片（FR1 §六层能力包⑤「产出填空成型」/「渐进式披露·按需加载」）：把技能随身的「产出套版/范例」
 * 在预算内交给模型照着填。与「技能专属知识库」的**全量注入**（调用即 100% 全本进，用户 2026-06-29 明令）**刻意不同**——模板是**成型骨架**，必须整段给：
 *  - 空 / budget≤0：不注（有内容但没预算则标 truncated=true，如实告知这轮没放进模板）。
 *  - 全文 ≤ budget：整段带上（truncated=false）——模板不长就全给。
 *  - 超 budget：从**开头**截到预算（套版的抬头/结构在前，从头给最有用；从中间切碎反而没法照填），truncated=true。
 * 纯函数、确定性、可门禁。
 */
function selectTemplateForInject(templates: string, budget: number): { text: string; truncated: boolean } {
  const full = (templates || '').trim();
  if (!full || budget <= 0) return { text: '', truncated: !!full };
  if (full.length <= budget) return { text: full, truncated: false };
  return { text: full.slice(0, budget), truncated: true };
}

// —— 技能一·预算降级三段式（开发文档第五章一）——
// 把旧的"到 SKILL_INJECT_BUDGET 即丢弃后续技能（renderBlock/renderSelected 里遇 overBudget 即 break）"升级为优雅降级，
// 绝不再让命中的技能凭空消失（旧 break ＝排在后面的相关技能被静默丢掉）：
//   · 阶段一·完整贪心：按相关度优先，能全量装下的技能就四层全量注入（与现状**字节一致**、100% 专属知识注入绝不回归）——
//                     只有"再装就爆预算"的**溢出技能**才进入下面的降级（旧行为是把这些溢出技能直接静默丢弃）。
//   · 阶段二·均分截断：溢出技能在**剩余预算**内均分配额、每条只保留"触发意图(技能名+简介)+指令要点(prompt 前段)"，
//                     深层(步骤/能力/知识/模板)让位——让模型仍知道每个溢出技能"是什么、大概怎么做"，绝不凭空消失。
//   · 阶段三·仅名称：剩余预算连均分要点都放不下 → 溢出技能仅列技能名清单，让模型至少知道"还有这些技能可用"。
//   · 不可截断项：置顶(pinned)技能＝本系统里"最高优先/内置常驻"的落地，**任何阶段都完整保留、绝不截断**（即便溢出也全量补回）。
//     （本代码库注入侧无单独 builtin 技能概念，置顶即"内置/最高优先"的如实落地；不臆造字段。）
//   ★为何是"靠前全量、仅溢出降级"而非"一超预算就全体均分截断"：用户 2026-06-29 明令"百分百触发该技能专属知识库"——
//     能装下的（尤其排最前、相关度最高的）技能必须保住其 100% 专属知识注入，绝不能因为后面多命中一条就把前面的知识也削了；
//     只有本就会被旧逻辑"整条丢弃"的溢出技能，才从"凭空消失"改善为"至少留个要点/名字"。这才是纯升级、零回归。
const SKILL_TRUNCATED_TAIL = '…（此技能较长，本轮仅注入指令要点）';
// 均分到每条技能的配额低于此值，连"技能名+简介+一小段指令要点"都放不下 → 退到阶段三仅列名称。
const SKILL_DEGRADE_MIN_QUOTA = 80;

/** 阶段三·仅名称行：技能名 +（可选）简介，让模型知道"有这个技能可用"，不带指令正文。纯函数、确定性。 */
export function renderSkillNameOnly(s: Skill): string {
  const desc = s.description ? `（${s.description}）` : '';
  return `- 技能「${s.name}」${desc}`;
}

/** 阶段二·均分截断行：保留触发意图(技能名+简介)+指令要点(prompt 前段截到配额内)；配额太小连抬头都放不下 → 退仅名称。纯函数、确定性。 */
export function renderSkillTruncated(s: Skill, quota: number): string {
  const desc = s.description ? `（${s.description}）` : '';
  const head = `- 技能「${s.name}」${desc}：`;
  const body = (s.prompt || '').trim();
  const room = quota - head.length - SKILL_TRUNCATED_TAIL.length;
  if (room <= 0 || !body) return renderSkillNameOnly(s);
  if (body.length <= room) return head + body; // 正文本就在配额内：不截、不缀尾
  return head + body.slice(0, room) + SKILL_TRUNCATED_TAIL;
}

export function renderSkillLines(
  s: Skill,
  total: number,
): { lines: string[]; total: number; overBudget: boolean } {
  const lines: string[] = [];
  const desc = s.description ? `（${s.description}）` : '';
  // 2026-10-19（Harness² 借鉴·不变式/领域）：技能正文里若同时写了「## 不变式」「## 领域」两段，
  //   就按两段分栏注入（硬约束在前、本题专属在后）；没写标记＝逐字节照旧（零影响）。
  const split = splitSkillPrompt(s.prompt || '');
  const line = split ? `- 技能「${s.name}」${desc}：` : `- 技能「${s.name}」${desc}：${s.prompt}`;
  // 预算内尽量多装；调用方已把更优先的技能排前、先进预算（防一条超长技能把后面相关的全挤掉时如实标注）。
  if (total + line.length + 1 > SKILL_INJECT_BUDGET) return { lines, total, overBudget: true };
  lines.push(line);
  total += line.length + 1;
  if (split) {
    for (const row of renderSplitSkillBody(split)) {
      if (total + row.length + 1 > SKILL_INJECT_BUDGET) break;
      lines.push(row);
      total += row.length + 1;
    }
  }
  // FR11 一键回退「旧版纯指令行为」（line185「可一键回退到旧版技能行为」）：被回退的技能**只注入入口层指令本身**，
  // 能力 / 知识 / 模板三层在此整段跳过（旧层正文零损失保留、可一键恢复）。★收口在唯一分层渲染处 → 自动召回(renderBlock)
  // 与手动点选(renderSelected)**同一口径一并生效**（同一逻辑只留一处，绝不"自动回退、手动又把后三层带回来"的不一致）。
  if (s.legacy) return { lines, total, overBudget: false };
  // 编排层·多步顺序编排（FR3 §六层能力包④ / 开发文档 §1.1 line89「单循环内顺序编排（composite）先落地」）：被召回/点选时注入一行
  // 「多步编排」指引，引导模型在**单主循环内按声明的步骤依次完成**（"单步失败不连累整条"以指引措辞表达）。诚实边界：这是确定性的顺序编排指引，
  // 引擎层「真·并行子代理 spawn / 步骤级超时隔离」为后续里程碑、不在此假装。与其余深层同属"按需"：超预算保留前面步骤·尾部从略（顺序在前者优先），
  // 整行放不下就静默跳过（不影响指令本体已注入，不算 overBudget）。
  if (s.steps?.length) {
    const sline = renderStepsLine(s.steps);
    if (sline && total + sline.length + 1 <= SKILL_INJECT_BUDGET) {
      lines.push(sline);
      total += sline.length + 1;
    }
  }
  // 能力层指引（FR3 §六层能力包③「能力层·真能干活」）：仅一行短文本，告诉模型「该技能该直接调用哪些系统现成能力」，
  // 引导它真去产出可直接用的成品（US1/US2），而非只回"你可以去…"。只展示白名单内 tag 的人话名；超预算就静默跳过（不影响指令本体已注入，不算 overBudget）。
  if (s.capabilities?.length) {
    const labels = s.capabilities.map((t) => CAP_LABEL.get(t)).filter((x): x is string => !!x);
    if (labels.length) {
      const cline = `  ↳ 可调用系统能力：${labels.join('、')}——需要时请直接调用对应能力、产出可直接用的成品（文件 / 图片等），不要只给"你可以去…"的建议。`;
      if (total + cline.length + 1 <= SKILL_INJECT_BUDGET) {
        lines.push(cline);
        total += cline.length + 1;
      }
    }
  }
  // 技能专属知识库·百分百触发（FR1 §六层能力包② / 用户 2026-06-29 明令「百分百触发该技能专属知识库」）：
  // 只要这条技能被**召回/点选**（＝"用到这个技能"），它的「技能专属知识库」就**必定、全量**注入——不再按相关度节选、
  // 不设单条小预算、不被技能块总预算挤占（专属·全量·必达）。不选中的技能其专属知识库一字不进上下文（只有用到它才触发它）。
  // 订阅知识源已先合成进 s.knowledge，一并全量注入。诚实边界：内容极大时仍受模型上下文硬上限约束（第三方硬限制·非本系统人为截断）。
  if (s.knowledge) {
    const kline = `  ↳ 技能专属知识库（仅「${s.name}」专属·调用即 100% 全量注入）：${s.knowledge}`;
    lines.push(kline);
    total += kline.length + 1;
  }
  // 模板资源层·渐进式披露（FR1 §六层能力包⑤「产出填空成型·风格统一」/ 开发文档 §六「产出填空成型」）：仅为**被选中/被召回**的技能注入其
  // 「产出套版/范例」，让模型照着填、风格统一；不选中的技能其模板一字不进上下文。与知识层不同——模板**整段套用**（超预算从开头截断，
  // 绝不从中间打散，否则套版就没法照填），受单条预算 TEMPLATE_INJECT_BUDGET 与总预算余量约束。
  if (s.templates) {
    const remain = SKILL_INJECT_BUDGET - total;
    if (remain > TEMPLATE_MIN_ROOM) {
      const picked = selectTemplateForInject(s.templates, Math.min(TEMPLATE_INJECT_BUDGET, remain));
      if (picked.text) {
        const tline = `  ↳ 产出模板（套用此版式/范例${picked.truncated ? '·较长已截前段' : ''}）：${picked.text}`;
        lines.push(tline);
        total += tline.length + 1;
      }
    }
  }
  total = renderAssetLines(s, lines, total, SKILL_INJECT_BUDGET); // 带东西（2026-09-21）：关联流程 / 附带文件各一行，放不下静默跳过
  return { lines, total, overBudget: false };
}

export type SkillPackStage = 'full' | 'even-truncated' | 'name-only';

/**
 * 技能一·三段式装配（renderBlock 自动召回 / renderSelected 手动点选**共用**一处，绝不两条路各写一遍——同一逻辑只留一处）。
 * skills 已按优先级排好序（置顶→相关度→常用 / 或手动选用顺序）；budget＝SKILL_INJECT_BUDGET。
 * renderFull＝单技能四层全量渲染（复用 renderSkillLines）；isProtected＝该技能是否"不可截断"(置顶)。
 * 返回 lines（拼好的注入行）、note（降级说明·空＝阶段一）、stage（供门禁/日志）、included（真正进块的技能·供 applied 标识；
 *   三段式下**每个命中技能都在**——这正是相对旧 break 的根治：命中的技能绝不再被静默丢弃）。
 * 纯函数、确定性、可门禁——不依赖 this、不碰存储，直接喂技能数组即可验三段式。
 */
export function packSkillsWithDegradation(
  skills: Skill[],
  budget: number,
  renderFull: (s: Skill, total: number) => { lines: string[]; total: number; overBudget: boolean },
  isProtected: (s: Skill) => boolean,
): { lines: string[]; note: string; stage: SkillPackStage; included: Skill[] } {
  // 阶段一·完整贪心：按相关度优先，把能全量装下的技能逐条全量注入（与旧行为字节一致、100% 专属知识不回归）。
  // 记下第一条"再装就爆预算"的溢出位置——只有它及其后的技能才进入下面的降级（旧逻辑是把这些直接静默丢弃）。
  const lines: string[] = [];
  const included: Skill[] = [];
  let total = 0;
  let overflowAt = -1;
  for (let i = 0; i < skills.length; i++) {
    const r = renderFull(skills[i], total);
    if (r.overBudget) { overflowAt = i; break; }
    lines.push(...r.lines);
    total = r.total;
    included.push(skills[i]);
  }
  if (overflowAt < 0) return { lines, note: '', stage: 'full', included }; // 全部装下＝现状（字节一致，零回归）

  // 溢出技能（旧逻辑到此 break、全被丢掉）：现改为优雅降级、绝不凭空消失。
  const overflow = skills.slice(overflowAt);
  // 不可截断项(置顶)即便溢出也全量补回（任何阶段完整保留、豁免总预算）。置顶恒排最前、通常已在阶段一装完，此处兜极端情形。
  const protectedOverflow = overflow.filter((s) => isProtected(s));
  const normalOverflow = overflow.filter((s) => !isProtected(s));
  for (const s of protectedOverflow) {
    const r = renderFull(s, 0); // 从 0 起渲染其自身全量（total 即此技能自身占用字数）
    lines.push(...r.lines);
    total += r.total;
    included.push(s);
  }
  if (!normalOverflow.length) return { lines, note: '', stage: 'full', included }; // 溢出的全是置顶、已全量补回

  const leftover = Math.max(0, budget - total);
  const per = Math.floor(leftover / normalOverflow.length);
  if (per >= SKILL_DEGRADE_MIN_QUOTA) {
    // 阶段二·均分截断：给每条溢出的普通技能均分剩余预算，保留触发意图+指令要点，一条不丢。
    for (const s of normalOverflow) {
      lines.push(renderSkillTruncated(s, per));
      included.push(s);
    }
    return {
      lines,
      note: '…（命中技能较多：靠前的已全量注入，其余按相关度均分预算、只注入指令要点与触发意图）',
      stage: 'even-truncated',
      included,
    };
  }
  // 阶段三·仅名称：剩余预算连均分要点都放不下 → 溢出技能仅列技能名（名称行很短，尽量都列上、仍守总预算）。
  let nUsed = total;
  for (const s of normalOverflow) {
    const nl = renderSkillNameOnly(s);
    if (nUsed + nl.length + 1 > budget) break; // 连名称都放不下才停（极端：靠前技能已占满预算）
    lines.push(nl);
    nUsed += nl.length + 1;
    included.push(s);
  }
  return {
    lines,
    note: '…（命中技能过多：靠前的已全量注入，其余仅列出技能名供你知道可用；点选某个我再展开其完整指引）',
    stage: 'name-only',
    included,
  };
}


export interface SkillInput {
  name?: unknown;
  category?: unknown;
  description?: unknown;
  triggers?: unknown;
  examples?: unknown;
  knowledge?: unknown;
  templates?: unknown;
  capabilities?: unknown;
  /** 编排层（FR3 §六层能力包④）：多步顺序编排的步骤（数组或换行分隔串均可），由 sanitizeSteps 规整。 */
  steps?: unknown;
  /** 知识订阅（FR7）：本工作区知识条目 id 列表（数组或分隔串均可），由 sanitizeKnowledgeSources 规整。 */
  knowledgeSources?: unknown;
  /** 带东西（2026-09-21）：关联流程 [{id,name}] / 附带文件 [{name,url,path,mime?,size?}]（文件本体由上传路由经 MediaStore 落盘后再写进来）。 */
  flows?: unknown;
  assets?: unknown;
  prompt?: unknown;
  enabled?: unknown;
  pinned?: unknown;
}

// —— 一键批量导出 / 导入（技能包）——
// 固定格式的技能包＝单个 JSON 对象：可下载分享、在别处「一键导入批量安装」这些技能。
// 导出剥离实例字段（id / 时间戳 / 用量），只留可复用的本体（名称/分类/说明/指令/启停/置顶）；
// 导入时在本机重新生成 id 与时间戳，把这批技能**一个不少**地装进当前工作区：
//   · 去重看「名称＋指令内容」——同名但指令不同＝两个不同技能、都装；只有连指令都一字不差才算真重复、跳过（重复导入不翻倍）；
//   · 不设数量上限：用户的技能有多少装多少（用户 2026-06-25 明令「一个不少」，并修复「同名就被挡掉、少导入一个」的 bug）。
export const SKILLS_PKG_KIND = 'owlagent-skills-package';
export const SKILLS_PKG_VERSION = 1;
export interface SkillPackItem {
  name: string;
  category?: string;
  description?: string;
  /** 触发词（FR2）：随技能包一起分享/迁移的可复用本体之一。 */
  triggers?: string;
  /** 示例问法（FR2「描述即触发」）：随技能包一起分享/迁移的可复用本体之一。 */
  examples?: string;
  /** 知识层（FR1 §六层能力包②）：随技能包一起分享/迁移的厚知识正文（十万字级也照搬，一字不丢）。 */
  knowledge?: string;
  /** 模板资源层（FR1 §六层能力包⑤）：随技能包一起分享/迁移的「产出套版/范例」正文（几万字也照搬，一字不丢）。 */
  templates?: string;
  /** 能力层（FR3 §六层能力包③）：随技能包一起分享/迁移的「可调用系统能力」tag 列表；导入侧再过白名单，非法 tag 丢弃。 */
  capabilities?: string[];
  /** 编排层（FR3 §六层能力包④）：随技能包一起分享/迁移的「多步顺序编排」步骤；导入侧再 sanitizeSteps（截尾/限长/去空）。 */
  steps?: string[];
  /** 带东西（2026-09-21·assets.ts）：关联的 RPA 流程（id + 名字快照）与附带文件（本人媒体目录里的文件·绝对路径供引擎 read_file）。 */
  flows?: SkillFlowLink[];
  assets?: SkillAsset[];
  prompt: string;
  enabled: boolean;
  pinned?: boolean;
}
export interface SkillsPackage {
  kind: string;
  version: number;
  exportedAt: number;
  count: number;
  items: SkillPackItem[];
}
/** 批量导入回执：真导入了几条、按名已存在跳过几条、内容为空的非法项跳过几条（如实汇报、不夸大）。无数量上限。 */
export interface SkillImportResult {
  imported: number;
  skippedDup: number;
  skippedInvalid: number;
}

// —— 导入同名冲突策略（FR9 §11.4）——
// 匹配口径：冲突以「技能名称（同一工作区内）」为准；内容 sha1 仅用于判定「是否完全相同」。
// 每个同名冲突由用户选：覆盖 overwrite / 跳过 skip / 两者都留 keep；内容完全相同的自动略过（无需处理）。
/** 单个同名冲突的处置：覆盖既有 / 跳过不导 / 两者都留（新建一份副本，不动既有）。 */
export type SkillConflictResolution = 'overwrite' | 'skip' | 'keep';
/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 同名但内容不同(需用户裁决) / 非法(名称或指令为空)。 */
export type SkillImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';
/** 预扫描（dry-run）里的一条：只读分类，绝不改库，供前端列冲突清单让用户逐条/整批裁决。 */
export interface SkillImportPreviewItem {
  name: string;
  category?: string;
  description?: string;
  status: SkillImportItemStatus;
  /** 既有同名技能的指令字数（conflict 时给，便于用户对比）。 */
  existingLen?: number;
  /** 待导入条目的指令字数。 */
  incomingLen?: number;
}
/** 预扫描结果：逐条分类 + 四类计数 + 去重后的冲突技能名清单（供"全部覆盖/全部跳过"一键整批）。 */
export interface SkillImportPreview {
  items: SkillImportPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}
/** 用户对冲突的裁决：default＝对未单独指定的冲突的整批默认；perName＝按技能名逐条覆盖默认。 */
export interface SkillImportResolution {
  default?: SkillConflictResolution;
  perName?: Record<string, SkillConflictResolution>;
}
/** 覆盖式导入的明细回执（FR9 §11.4「回执留痕」）：新增/覆盖(旧版已备份)/跳过/都留/相同略过/非法 各几条。 */
export interface SkillImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}
/** 被覆盖技能的备份（FR9 §11.4「覆盖即留备份」）：留住旧版全部本体 + 何时因何被备份，可一键恢复。 */
// 技能版本族（快照类型/版本对比/变更摘要/备份入区/自动清理）已拆到 ./versions.ts（2026-08-24·同一逻辑只留一处）：
//   此处 import 内部使用 + 原样再导出公共面（routes/前端类型等消费方路径不变·零回归）。
import { pushBackup, applyRetention, backupBytes, diffSkillVersions, MAX_BACKUPS, DEFAULT_RETENTION, type SkillBackup, type SkillBackupOrigin, type SkillRetentionPolicy, type SkillVersionSide, type SkillVersionCompare, type SkillContent } from './versions.js';
export { VERSION_DIFF_PREVIEW } from './versions.js';
export type { SkillBackup, SkillBackupOrigin, SkillRetentionPolicy, SkillVersionField, SkillVersionFieldKind, SkillVersionSide, SkillVersionCompare } from './versions.js';

/**
 * 自动触发策略（需求文档 FR2「可控：默认按角色开、灵敏度可调、可按角色关闭」/ 开发文档 §五 line187-188「防误触发·低置信不自动跑」）。
 *  - enabled：本角色是否开启「自动感知当轮输入、把相关技能浮出来推荐」（默认开）；关掉＝不再自动推荐（仍可在快捷菜单手动点选全部技能）。
 *  - minScore：灵敏度阈值——相关度分 ≥ 此值的技能才被自动推荐（越高越严、越防误触发）。前端给三档预设（灵敏 1 / 适中 3 / 严格 6），
 *    后端只存这一个数字＝单一真相；阈值越低越灵敏（连正文里偶然命中的弱相关也推），越高越只认强命中（技能名/触发词）。
 * 置顶（常驻）技能：开启时无论分数都视作相关、恒列最前；关闭时连常驻也不自动浮出（彻底安静，尊重「按角色关闭」）。
 * ★口径统一（开发文档 §五 line186「召回式注入·关键」）：本「开关/灵敏度」策略经 autoTriggered() 同时管住两条通道——
 *   「自动推荐(召回 recall)」这条**可见**提示、与「自动注入对话上下文(renderBlock)」这条**真实**注入。用户看到"与当前输入相关"的
 *   正是这一轮真正喂给模型的；关掉开关＝既不推荐、也不注入（OFF 真静音），不再"网页召回了、注入还全量"的不一致。
 *   而**按技能的「一键否决」(UserSkills.mutedSkillIds)** 同样既挡召回、也挡 renderBlock 自动注入，仅保留手动点选。
 */
/**
 * 技能匹配方式（用户 2026-06-29「技能面板灵敏度下面加一个『技能匹配方式』：关键词 / 向量大模型 / 对话大模型，准确度由低到高、速度由快到慢」）：
 *  - 'keyword'（关键词）＝默认，scoreSkill 的同步关键词二元组打分（最快、零额度、确定性；命中靠词面，理解不了意图——"存成 Word"误触文案/危机公关那类问题就是它）；
 *  - 'vector'（向量大模型）＝复用随包本地中文嵌入(bge-small-zh) 做语义召回（按意思找，跨词面，进程内、本地、零额度；比关键词准、比对话模型快）；
 *  - 'llm'（对话大模型）＝用本角色的对话大模型逐句判定「该用哪些技能」（最准、能懂意图，但要一次模型往返，最慢、耗额度）。
 * ★三档都**真生效**（绝不假开关）；出厂默认＝'llm'（对话大模型·用户 2026-07-08「出厂设置技能自动触发选对话大模型·含新建用户」）；配脏/非三档一律归一回 'keyword'。准确度由低到高、速度由快到慢，与面板备注一致。
 */
export type SkillMatchMethod = 'keyword' | 'vector' | 'llm';
export interface SkillAutoTriggerPolicy {
  enabled: boolean;
  /** 灵敏度阈值：相关度分 ≥ 此值才自动推荐；归一到 [1, MAX_AUTOTRIGGER_SCORE]。 */
  minScore: number;
  /** 技能匹配方式（FR2 自动触发引擎）：关键词 / 向量大模型 / 对话大模型；出厂默认 'llm'（对话大模型·用户 2026-07-08），脏值归一回 'keyword'。 */
  method: SkillMatchMethod;
}
// 默认灵敏度＝严格(6)（用户 2026-07-06：「关键词/向量大模型/对话大模型，灵敏度默认都选择严格」）：默认只认强命中（技能名 6／触发词短语 15），
// 挡掉「说明偶然命中(3)／正文偶然命中(1)」这类弱相关，从源头少触发、少「凑数只列名」的技能（见 renderBlock 三段式降级）。三档匹配方式共用这一个阈值，
// 故一处改默认即三档都默认严格。老用户已存过的策略照旧沿用（getAutoTriggerPolicy 存过就读存的、不覆盖）——只影响「从没设过灵敏度」的角色。
// 默认匹配方式＝对话大模型(llm)（用户 2026-07-08：「出厂设置，技能自动触发选择对话大模型，严格；新建用户的时候也是默认对话大模型，严格」）：
// 最准、能懂意图（根治关键词法「存成 Word」误触文案/危机公关那类漏判）；代价是每条消息多一次对话大模型判定（一次引擎往返·耗额度·最慢）——
// 依赖没注入/模型不可用/超时时 computeOverride 自动级联回落向量→关键词（绝不卡死对话主流程）。新建用户没设过策略 → getAutoTriggerPolicy 回 {...DEFAULT_AUTOTRIGGER} 即得此默认。
const DEFAULT_AUTOTRIGGER: SkillAutoTriggerPolicy = { enabled: true, minScore: 6, method: 'llm' };
// 对话模型法：一次最多把多少条技能塞进"目录"喂模型判定（防目录过长撑爆/拖慢）；技能多于此数按现有关键词排序取前 N（最相关的先进目录）。
const MAX_LLM_CATALOG = 100;
// 对话模型法：判定"该用哪些技能"的模型调用超时（毫秒）。这是**对话主流程上的快路径**——超时/出错→视作判定失败→
// 优雅回落关键词法（绝不卡死对话主流程），故取较短的 20s。导出供 bootstrap 注入 llmComplete 时作默认 timeoutMs。
export const SKILL_LLM_TIMEOUT_MS = 20000;
// ★对话模型法熔断器（2026-08-30 立项 / T117 改滑窗）：状态与常量全在 skills/match-cache.ts，本文件只负责接线。
// 「一键补齐」专用超时（毫秒）：与上面的"匹配判定"是两类活、延迟需求相反——补齐是**用户主动点、愿意等**的重活，
// 一次要让大模型现写多达 6 个字段（触发词/示例/能力/编排/知识库/产出模板），冷启动引擎＋连模型＋生成，20s 远不够，
// 真机就报"引擎调用超时（>20s）"。这里给足 180s（仍设上限：到点杀僵尸子进程、不无限挂）。两个超时各自一处定义、
// 互不相干——绝不再用同一个 20s 同时套住"快路径匹配"与"慢路径补齐"（5g：别把两类延迟需求相反的活硬塞进一根超时）。
export const SKILL_AUTOFILL_TIMEOUT_MS = 180000;

/**
 * 「相关度覆盖表」：技能 id → { score, reason }。向量法/对话模型法各自先把当轮所有技能算出相关度、存进这张表；
 * 之后 rankList/autoTriggered/recall 等下游**一律照这张表取分**（取代关键词 scoreSkill），从而三档共用同一排序/阈值/置信度/口径。
 * 不在表里的技能＝该方式判定"无关"，按 score 0、reason '' 处理（与关键词法 score 0 同义）。
 */
type OverrideMap = Map<string, { score: number; reason: string }>;

/**
 * 「技能匹配方式」运行时依赖（由 bootstrap 注入；测试注入假实现做确定性门禁）：
 *  - resolveEmbed：按工作区(modelKey)解析「当前嵌入源」，返回 { sig, embed }——sig 标识这批向量是谁算的
 *    （内置本地 bge-small-zh / 用户在模型面板配置的云端向量模型），embed 用该源把文本嵌入成归一化向量。
 *    与知识库检索**同一口径**（用户 2026-07-06：配了云端向量模型，技能匹配·向量档也跟着走云端——上百人
 *    并发不再挤本地一台排队；桌面单机没配云端＝照旧本地即时）。sig 供向量缓存**按源隔离**：换源后旧向量与
 *    新查询不同空间、绝不混算（换源即让旧缓存失效、以新源重算）。
 *  - llmComplete：用某工作区(modelKey)的对话大模型跑一次补全（复用 engine-run 的 buildProviders + runEngineChatText）。
 * 两者都**可选**：未注入（或对应方式依赖缺失）→ computeOverride 回 null → 自动回落关键词法（绝不报错、绝不卡死对话）。
 */
export interface SkillMatchDeps {
  resolveEmbed?: (workspaceKey: string) => { sig: string; embed: (texts: string[]) => Promise<Float32Array[]> };
  // opts.timeoutMs（可选）：调用方按"这活多重"指定引擎超时——匹配判定不传＝走默认快路径(SKILL_LLM_TIMEOUT_MS)，
  //   一键补齐传 SKILL_AUTOFILL_TIMEOUT_MS（重活、用户等得起）。bootstrap 注入实现据此透传给 runEngineChatText。
  // opts.minOutputTokens（可选·T117）：这活至少要模型吐多少 token 才装得下（判定 JSON 条数多时会被用户配小的
  //   maxOutputTokens 截断 → 解析不出 → 白白回落关键词）。注入方**只升不降**：用户没配就保持不下发、配得够大就不动。
  llmComplete?: (modelKey: string, prompt: string, opts?: { timeoutMs?: number; minOutputTokens?: number }) => Promise<{ text: string; error?: string }>;
}

/** 一次自动注入的产出：block＝真喂给模型的技能块；applied＝「本轮自动应用了这些技能」可见标识（显示==真注入）。 */
export interface SkillAutoInjectResult {
  block: string;
  applied: Array<{ name: string; reason: string; confidence: SkillConfidence }>; onDemand?: Array<{ name: string; text: string }>; // MEM-01：只列了名字的技能全文（调用方随负载 skills_on_demand 带给引擎）
}
/** autoInject 的可选参数：在匹配参数（SkillMatchOpts·match-cache）之上多一个共享技能库键；onLate 直接把「全质量那份」交回调用方补注。 */
export interface SkillAutoInjectOpts {
  modelKey?: string;
  extraKeys?: string[];
  budgetMs?: number; onDemand?: boolean; // MEM-01：true＝排后面的弱命中只列名字（缺省 false＝全量：群聊 / 创作台 / 晚到补注照旧）
  /** T117：超预算后模型结论晚到 → 用「无预算重算」得到的**全质量**块与可见标识回调一次（当轮补注·至多一次）。 */
  onLate?: (r: SkillAutoInjectResult) => void;
}

// —— FR6 工作流自沉淀（US4「连续三次做同一串就提议存成技能」/ Q2「主动提议·可一键采纳/忽略」/ 开发文档 §八 workflow mining）——
// 同一组(≥2)技能在不同轮被「自动一起应用」达到这么多次，就主动提议把它们合并成一个技能。3＝US4「连续三次」。
const WORKFLOW_MIN_OCCUR = 3;
// 工作流提议一次最多浮出几条（按出现次数降序），防面板被一堆组合刷屏（主动提议·不打扰）。
const WORKFLOW_MAX_SUGGEST = 5;
// 一个组合最多由多少个技能构成（防异常长组合；正常工作流就两三个技能串一起）。超过视为异常、不挖。
const WORKFLOW_MAX_COMBO = 6;
// 组合键分隔符：用 U+0001（技能名里不可能出现的控制字符）当分隔，反解(split)时安全、绝不与真实技能名冲突。
const COMBO_SEP = String.fromCharCode(1);

/**
 * 备份区软上限裁剪（FR5 §8.9 收藏保护）：超过 MAX_BACKUPS 时，从最旧开始淘汰**非收藏**的；
 * 收藏的永不被自动淘汰（哪怕因此略超上限——收藏是用户主动标的基准版，宁可略超也绝不替他删）。原地修改 backups（newest-first）。
 */

/**
 * 召回命中项（自动触发，FR2）：给前端"与当前输入相关的技能"提示用——只回身份与可解释理由，**不含指令正文**
 * （指令正文按需注入到模型上下文，不回传前端，省流量也防泄露）。score 为关键词法相关度分。
 */
export interface WorkflowSuggestion {
  /** 组合稳定键（采纳/忽略时原样回传，后端据此解析出技能名）。 */
  key: string;
  /** 这组技能当前仍存在的名字（按键序）。 */
  names: string[];
  /** 这组被「自动一起应用」过多少轮（≥WORKFLOW_MIN_OCCUR 才浮出）。 */
  count: number;
  /** 最近一次一起出现的时间（毫秒），用于排序与「最近常用」措辞。 */
  lastAt: number;
}

/**
 * 组合稳定键（FR6 纯函数·确定性·可门禁）：把一组技能名规整成唯一键——去空白、去重、排序后用 U+0001 连接。
 * 同一组技能无论顺序恒得同一键；空名/重复自动收敛。键里用 U+0001（技能名里不可能出现的控制字符）当分隔，反解时安全。
 */
export function workflowComboKey(names: string[]): string {
  const norm = [...new Set((Array.isArray(names) ? names : []).map((n) => (typeof n === 'string' ? n.trim() : '')).filter(Boolean))].sort();
  return norm.join(COMBO_SEP);
}

/**
 * 工作流挖掘（FR6 纯函数·确定性·可门禁）：从审计记录里找「同一组(≥2)技能被自动一起应用」达 minOccur 次、且未被用户处理(handled)的组合。
 *  - entries＝审计条目（每条 = 某轮自动应用的技能名集合，来自 SkillAuditStore）；同一轮内重复名按一次算。
 *  - 只挖 2..WORKFLOW_MAX_COMBO 个技能的组合（单技能不是「工作流」；超长组合视为异常跳过）。
 *  - existingNames＝当前仍存在的技能名集合：只提议「现在还合得起来」的组合——组合里至少 2 个技能当前仍在；不足 2 个则这条作废
 *    （绝不提议合并已删技能；count 仍按历史全组合累计，names 只回现存的）。
 *  - 排序：出现次数降序 → 最近时间降序 → 键字典序（稳定可门禁）；最多回 maxSuggest 条。
 * 隐私：只读技能**名**（审计本就脱敏、不含用户问题正文/指令正文），不碰任何用户数据。
 */
export function mineWorkflows(
  entries: Array<{ at?: number; skills?: Array<{ name?: string }> }>,
  handled: Set<string>,
  existingNames: Set<string>,
  minOccur = WORKFLOW_MIN_OCCUR,
  maxSuggest = WORKFLOW_MAX_SUGGEST,
): WorkflowSuggestion[] {
  const agg = new Map<string, { count: number; lastAt: number }>();
  for (const e of Array.isArray(entries) ? entries : []) {
    const names = [...new Set((Array.isArray(e?.skills) ? e!.skills! : []).map((s) => (typeof s?.name === 'string' ? s.name.trim() : '')).filter(Boolean))];
    if (names.length < 2 || names.length > WORKFLOW_MAX_COMBO) continue; // 只挖「多个技能配合」；单技能/异常超长跳过
    const key = workflowComboKey(names);
    if (!key || handled.has(key)) continue;
    const cur = agg.get(key);
    const at = typeof e?.at === 'number' ? e.at : 0;
    if (cur) { cur.count++; if (at > cur.lastAt) cur.lastAt = at; }
    else agg.set(key, { count: 1, lastAt: at });
  }
  const out: WorkflowSuggestion[] = [];
  for (const [key, v] of agg) {
    if (v.count < minOccur) continue;
    const stillThere = key.split(COMBO_SEP).filter((n) => existingNames.has(n));
    if (stillThere.length < 2) continue; // 组合里现存技能不足 2 个 → 合不起来，不提议
    out.push({ key, names: stillThere, count: v.count, lastAt: v.lastAt });
  }
  out.sort((a, b) => (b.count - a.count) || (b.lastAt - a.lastAt) || a.key.localeCompare(b.key));
  return out.slice(0, Math.max(0, maxSuggest));
}

/**
 * 合并多个技能为「一个新技能的输入」（FR6 US4「自动生成草稿：清单＋说明」/「确认后落库」）。纯函数、确定性、可门禁。
 * 六层逐层并起来：名称＝「组合：A ＋ B」；说明＝点明由哪几个常一起用的技能合并而来（可追溯）；分类＝取首个有分类的、否则「组合技能」；
 * 指令/知识/模板＝各技能正文按「【来自技能：X】」分段拼接（可追溯、不串味）；触发词/示例＝各技能去重合并；能力＝并集。
 * 各字段交由 create 统一 clamp（超上限照 5e 截断、绝不溢出），此处不另设上限、只负责「合得对、标得清」。
 * 隐私/净室：只取传入技能（用户自己的当前技能）的本体字段，绝不引入任何外部/用户对话数据。
 */
export function mergeSkillsInput(
  members: Array<Pick<Skill, 'name' | 'category' | 'description' | 'prompt' | 'triggers' | 'examples' | 'knowledge' | 'templates' | 'capabilities'>>,
): SkillInput {
  const names = members.map((m) => m.name);
  const joinLayer = (pick: (m: (typeof members)[number]) => string | undefined): string =>
    members.map((m) => { const v = (pick(m) || '').trim(); return v ? `【来自技能：${m.name}】\n${v}` : ''; }).filter(Boolean).join('\n\n');
  const mergeSignals = (pick: (m: (typeof members)[number]) => string | undefined): string =>
    [...new Set(members.flatMap((m) => (pick(m) || '').split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean)))].join('、');
  const caps = [...new Set(members.flatMap((m) => (Array.isArray(m.capabilities) ? m.capabilities : [])))];
  // 编排层（FR3 §六层能力包④ / FR6 工作流自沉淀）：常一起用的几个技能合并而来＝天然的「顺序工作流」——
  // 按成员原顺序生成多步编排（每步＝先用某个成员技能办它那段事），让合出来的技能就是一个真正的「多步 composite」，而非只把指令堆在一起。
  const steps = members.map((m) => {
    const d = (m.description || '').trim();
    return d ? `按「${m.name}」处理：${d}` : `按「${m.name}」处理`;
  });
  const prompt = joinLayer((m) => m.prompt) || names.join('、');
  const triggers = mergeSignals((m) => m.triggers);
  const examples = mergeSignals((m) => m.examples);
  const knowledge = joinLayer((m) => m.knowledge);
  const templates = joinLayer((m) => m.templates);
  return {
    name: `组合：${names.join(' ＋ ')}`,
    category: members.find((m) => m.category)?.category || '组合技能',
    description: `由你常一起用的技能合并而来：${names.join('、')}`,
    prompt,
    ...(triggers ? { triggers } : {}),
    ...(examples ? { examples } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(templates ? { templates } : {}),
    ...(caps.length ? { capabilities: caps } : {}),
    ...(steps.length ? { steps } : {}),
  };
}

export class SkillsStore {
  private readonly file: string;
  /**
   * 「自动调用记录」审计（FR2 line192 / NFR 可观测可审计）：独立文件 skill-audit.json，对话热路径不碰，
   * 只在「确有技能被自动应用」时追加一条；通过 recordAudit/listAudit 透传，复用 skillsStore 这一已注入两路由的实例，
   * 无需改任何 bootstrap 接线（chat 路由调 recordAudit、skills 路由调 listAudit）。
   */
  private readonly audit: SkillAuditStore;
  /** 「技能匹配方式」运行时依赖（向量法 embed、对话模型法 llmComplete），由 bootstrap 注入；未注入则对应方式优雅回落关键词法。 */
  private matchDeps: SkillMatchDeps = {};
  /**
   * 向量法的技能签名向量缓存：技能 id → { src, hash, vec }。src＝嵌入源签名(本地/云端向量模型)、hash＝技能签名(skillMatchSignature)哈希。
   * **源没换且签名没变**才复用旧向量、不重复嵌入（嵌入是 CPU 密集/网络往返）；换源(src 变)或签名变即失效重算；技能删了即从缓存清理。
   * 按源隔离是硬要求：本地与云端向量模型是**不同坐标空间**，绝不能拿一个源的旧向量去和另一个源的查询算相似度（会静默出错）。
   * 整进程复用、内存有界（最多用户技能数条向量）。
   */
  private vecCache = new Map<string, { src: string; hash: string; vec: Float32Array }>();
  /** 上面那份内存缓存的**落盘层**（skills-vectors.json·键＝源签名 + 签名摘要）：重启后第一句不再把全部签名重算一遍（125 条实测 3.3 秒）。 */
  private readonly vecFile: VectorFileCache;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'skills.json');
    this.audit = new SkillAuditStore(appDataRoot);
    this.vecFile = new VectorFileCache(path.join(appDataRoot, 'skills-vectors.json'));
  }
  /** 把技能签名向量的落盘层立即写盘（正常靠防抖自动写；测试 / 关停前用）。 */
  flushVectorCache(): void { this.vecFile.flush(); }
  /** 注入「技能匹配方式」运行时依赖（bootstrap 调用一次）：向量法的 embed、对话模型法的 llmComplete。可只注入其一；缺哪个，哪个方式优雅回落关键词法。 */
  setMatchDeps(deps: SkillMatchDeps): void {
    this.matchDeps = { ...this.matchDeps, ...deps };
  }
  /** 该工作区当前的嵌入源（技能自动发现聚簇复用同一把尺·2026-09-21）；没注入 → undefined（调用方回落文字档）。 */
  resolveEmbedFor(workspaceKey: string): { sig: string; embed: (texts: string[]) => Promise<Float32Array[]> } | undefined {
    return this.matchDeps.resolveEmbed?.(workspaceKey);
  }
  private load(): SkillsFile {
    // 首响加速①（《智能体系统首响加速升级优化方案》2026-08-23 主张⑧属实·用户评审）：7.5MB 技能库原先**每次调用**都
    //   全量读盘+JSON.parse——对话每一轮的 autoInject/renderBlock/computeOverride 都会重复解析（一次数十毫秒、占满主线程）。
    //   与会话库同款 mtime+size 缓存：文件没变 → 内存命中零解析；写后即刻刷新缓存（下读免重解析）；损坏路径行为不变。
    try {
      const st = fs.statSync(this.file);
      if (this.cache && st.mtimeMs === this.cache.mtimeMs && st.size === this.cache.size) return this.cache.data;
    } catch {
      this.cache = null; // 文件不存在 → 空库（缓存同步置空）
      return { users: {} };
    }
    const data = readJsonSafe<SkillsFile>(this.file, { users: {} });
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data };
    } catch {
      this.cache = null;
    }
    return data;
  }
  private cache: { mtimeMs: number; size: number; data: SkillsFile } | null = null;
  private save(d: SkillsFile): void {
    writeJsonAtomic(this.file, d);
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtimeMs: st.mtimeMs, size: st.size, data: d }; // 写后即刻刷新缓存（下读免重解析）
    } catch {
      this.cache = null;
    }
  }

  /**
   * 按本角色选定的「技能匹配方式」算出当轮「相关度覆盖表」(OverrideMap)。这是三档方式的总入口：
   *  - 'keyword' / 没有当轮问题 / 无技能 → 返回 null（＝走默认关键词同步打分，零额外开销、零回归）；
   *  - 'vector' → tryVector（本地嵌入语义召回）；依赖缺 / 嵌入失败 → null（优雅回落关键词）；
   *  - 'llm' → **级联回落**（用户 2026-06-29）：先 tryLlm（对话大模型判定）；模型缺失 / 超时 / 返回乱码（→null）时**先回落向量** tryVector，
   *           向量也缺失 / 失败（→null）时**再回落关键词**（返回 null）。
   * ★命门：对话模型返回 **[]（判定都不相关·合法空表）≠失败**——tryLlm 返回空 Map（非 null），原样采用、绝不降级到向量/关键词（[] vs null 之分）。
   * 覆盖表对**全量技能（含停用）**打分，使试触发/诊断（recallDisabledHits 等）在非关键词方式下也准。
   * opts.modelKey＝对话模型法用哪个工作区的对话大模型（默认 username）。T131 起调用方一律传**当前角色工作区键**
   *   （与对话本身同一套模型链）；该工作区没配模型时由注入方的 modelKeyForRun 回落到拥有者账号。
   */
  async computeOverride(username: string, queryText?: string, opts?: SkillMatchOpts): Promise<OverrideMap | null> {
    const q = (queryText || '').trim();
    if (!q) return null; // 没有当轮问题：无可匹配，回落默认（与关键词法 qTokens 空时 score 全 0 同义）
    const method = this.getAutoTriggerPolicy(username).method;
    if (method === 'keyword') return null;
    const all = this.load().users[username]?.list || [];
    if (!all.length) return null;
    // 向量法解析嵌入源、对话模型法取对话链，都按此账号（嵌入源/对话模型均按账号选用；技能按工作区隔离，二者可不同）。
    const modelKey = opts?.modelKey || username;
    if (method === 'vector') return await this.tryVector(all, q, modelKey); // 向量法：失败/依赖缺 → null（回落关键词）
    if (method === 'llm') {
      // 对话模型法·级联回落：LLM →（失败）向量 →（再失败）关键词。模型判定「都不相关」返回空表(非 null)→ 原样采用、不降级。
      // T117：这一级外面套了「缓存 + 首响预算」（llmJudge）——超预算按**与「LLM 失败」完全同一条**回落链走
      //   （viaLlm=null），下面整段复核/级联逻辑一行不动；模型结论照旧算完、进缓存、经 onLate 当轮补注。
      const viaLlm = await this.llmJudge(all, q, modelKey, username, opts);
      // ★ 2026-08-22 真机质量事故（用户「文档整理不再挂任务工作台、一遍直出、质量下滑」）：LLM 判「都不相关」的空表
      //   曾被当最终权威直接采用——但严格型裁判（glm-5.3 逐字执行「宁缺毋滥」）对泛化措辞（「整理成word文档」）
      //   会整批漏判（实测 0 命中；此前同型任务注入 21~43 个）。空表≠权威：先让向量层用**强命中**（≥10·BUG-28 口径不变）
      //   复核一次，有强命中就采纳（语义同源证据胜过裁判空判）；向量也无强命中才尊重空表。LLM **非空**判定照旧原样采用。
      if (viaLlm !== null && viaLlm.size > 0) return viaLlm; // 非空判定＝权威，直接用（原行为不变）
      const viaVec = await this.tryVector(all, q, modelKey);
      // ★ 2026-08-22 质量收口（用户「工作台回来了但质量比 18~21 差很多」）：18~21 的好轮注入 16~21 个技能
      //   （向量相似度 0.63~0.73 全进）；判空复核只放 ≥10(0.67+) 把 0.62~0.66 这条「丰富带」锁在门外（同句只剩 4 个）。
      //   任务型请求（做成/整理/生成/写/发我…）降槛到 ≥7(0.62+)、按分取前 10——丰富带回来、仍封顶防误注洪流；
      //   闲聊/问答（无任务动词）维持 ≥10 严闸——BUG-28「纯 QA 不误注」口径对非任务请求原样保留。
      const taskLike = /做成|整理|生成|帮我|制作|写|做|发我|发我|表格|文档|方案|纪要|汇报|ppt|excel|word|设计|翻译/i.test(q);
      const bar = taskLike ? 7 : 10;
      const cand: Array<[string, { score: number; reason: string }]> = [];
      if (viaVec) {
        for (const [k, v] of viaVec) {
          if ((v?.score || 0) >= bar) cand.push([k, v!]);
        }
      }
      cand.sort((a, b) => b[1].score - a[1].score);
      const strongVec: OverrideMap = new Map(taskLike ? cand.slice(0, 10) : cand);
      if (strongVec.size > 0) {
        if (viaLlm !== null) log.info(`技能匹配·LLM 判空但向量复核出 ${strongVec.size} 条强命中（泛化措辞漏判纠正·宁缺毋滥≠零注入）`);
        return strongVec;
      }
      return viaLlm !== null ? viaLlm : markWeakFallback(viaVec); // 向量无强命中：尊重 LLM 空表；LLM 失败→向量弱命中打记号（网页对话只列名字·F-11）→上层关键词
    }
    return null;
  }

  /** 向量法这一级：依赖缺 / 嵌入失败 → null（让上层回落下一级）；否则返回相关度覆盖表（可能为空表）。modelKey＝按此工作区键解析嵌入源。 */
  private async tryVector(all: Skill[], q: string, modelKey: string): Promise<OverrideMap | null> {
    if (!this.matchDeps.resolveEmbed) return null; // 向量依赖没注入 → 回落下一级（关键词）
    try {
      return await this.computeVectorOverride(all, q, modelKey);
    } catch (e) {
      // T117：嵌入源正在冷却（永久错、真因已经写在模型面板向量分页上了）→ 降级为 debug，
      //   别让每条消息都刷一行 WARN；**绝不静默吞**：进入冷却那一刻由 embed-health 打过一条 WARN（含云端原话）。
      //   其余失败（瞬时抖动/超时）照旧 WARN。
      const msg = (e as Error)?.message || String(e);
      if (msg.startsWith('嵌入源冷却中：')) log.debug(`技能匹配·向量法跳过（${msg}），本轮走关键词`);
      else log.warn(`技能匹配·向量法失败，回落下一级（关键词）：${msg}`);
      return null;
    }
  }

  /** 对话模型法这一级：依赖缺 / 模型出错 / 超时 / 返回无法解析 → null（让上层先回落向量、再回落关键词）；判定「都不相关」返回空表(非 null·不降级)。
   * ★熔断器（2026-08-30）：同账号短窗连败 2 次 → 熔断期内直接 return null（不再白等 20s/次），过后半开重试；成功即清零。 */
  private async tryLlm(all: Skill[], q: string, modelKey: string): Promise<OverrideMap | null> {
    if (!this.matchDeps.llmComplete) return null; // 对话模型依赖没注入 → 回落下一级（先向量）
    if (breakerShouldSkip(modelKey)) return null; // 熔断中：立刻回落（开闸时已播报过一次）；到点自动放 1 次半开探测
    try {
      const r = await this.computeLlmOverride(all, q, modelKey);
      breakerNote(modelKey, true); // 成功＝模型健康：滑窗清零
      return r;
    } catch (e) {
      log.warn(`技能匹配·对话模型法失败，回落下一级（先向量、再关键词）：${(e as Error)?.message || e}`);
      // 熔断记账（T117 滑窗）：最近 SLOTS 次里出现 FAILS 次失败 → 开闸 2 分钟（期间后续消息立刻回落、不再各白等 20s；
      //   到点半开自动重试）。陈年旧败（超 MAX_AGE）不算数——绝不因为「隔了半天各失败一次」把最准的判定路掐掉。
      if (breakerNote(modelKey, false).opened) logBreakerOpened(SKILL_LLM_TIMEOUT_MS, modelKey);
      return null;
    }
  }

  /** 当前技能目录的签名（mtime:size，取自 load() 的读缓存·零额外 IO）：技能一改文件就变 → 判定缓存自动失效。 */
  private catalogSig(): string {
    return this.cache ? `${this.cache.mtimeMs}:${this.cache.size}` : '-';
  }

  /** 对话模型法这一级的**外壳**（T117）：判定结果缓存 + 同键并发去重 + 首响预算，编排全在 match-cache.judgeWithCacheAndBudget（同一逻辑一处）。 */
  private llmJudge(all: Skill[], q: string, modelKey: string, username: string, opts?: SkillMatchOpts): Promise<OverrideMap | null> {
    const ck = overrideCacheKey({ workspaceKey: username, q, method: 'llm', modelKey, listSig: this.catalogSig() });
    return judgeWithCacheAndBudget(ck, () => this.tryLlm(all, q, modelKey), {
      budgetMs: opts?.budgetMs, slowKey: modelKey, // slowKey：同一模型连着慢就少等（只缩网页对话那面·match-cache.effectiveBudgetMs）
      onLate: opts?.onLate,
      onBudgetExceeded: (ms) => log.info(`技能匹配·对话模型法超首响预算 ${ms}ms：本轮先按向量/关键词起跑，模型结论晚到即当轮补注（判定照常跑完·一条不少）`),
    });
  }

  /**
   * 向量法相关度覆盖表：按账号解析「当前嵌入源」（本地/云端向量模型），把每条技能的「语义签名」嵌入成向量
   * （带缓存，只嵌**换了源或签名变了**的）、把当轮问题用**同一源**嵌入成向量，算余弦相似度（归一向量→点积即余弦）
   * → vectorScoreFromSim 折算成与关键词同量纲的分。只把 score>0 的放进表。查询与技能向量必同源，跨源绝不混算。
   */
  private async computeVectorOverride(all: Skill[], query: string, modelKey: string): Promise<OverrideMap> {
    const { sig: srcSig, embed } = this.matchDeps.resolveEmbed!(modelKey); // 当前嵌入源（本地/云端）及其签名
    // 1) 补齐/刷新技能签名向量缓存（**源没换且**签名 hash 没变才复用，换源/签名变则重算，删掉的技能清理出缓存）。
    const sigs = all.map((s) => ({ s, sig: skillMatchSignature(s) }));
    const stale = sigs.filter(({ s, sig }) => {
      if (!sig) return false;
      const c = this.vecCache.get(s.id);
      if (c && c.src === srcSig && c.hash === sha(sig)) return false;
      const disk = this.vecFile.get(srcSig + '\n' + sha(sig)); // 落盘层（上个进程算过的）：命中即进内存缓存、不再嵌入
      if (disk) { this.vecCache.set(s.id, { src: srcSig, hash: sha(sig), vec: disk }); return false; }
      return true;
    });
    if (stale.length) {
      const vecs = await embed(stale.map((x) => x.sig));
      stale.forEach((x, i) => {
        const v = vecs[i];
        if (v) { this.vecCache.set(x.s.id, { src: srcSig, hash: sha(x.sig), vec: v }); this.vecFile.set(srcSig + '\n' + sha(x.sig), v); }
      });
    }
    // 清理已删技能的缓存（防内存泄漏 / 旧 id 误命中）。
    const liveIds = new Set(all.map((s) => s.id));
    for (const id of [...this.vecCache.keys()]) if (!liveIds.has(id)) this.vecCache.delete(id);
    // 2) 用同一源嵌入当轮问题、算相似度（只用同源缓存向量，防换源瞬间拿旧源向量与新源查询混算）。
    const [qvec] = await embed([query]);
    const map: OverrideMap = new Map();
    if (!qvec) return map;
    for (const { s, sig } of sigs) {
      if (!sig) continue; // 空签名技能（没名没说明没触发词）：无从语义匹配，按无关
      const c = this.vecCache.get(s.id);
      if (!c || c.src !== srcSig) continue; // 只用当前源算出的向量（换源后旧向量已在上面重算，这里再兜一层）
      const sim = dot(qvec, c.vec);
      const score = vectorScoreFromSim(sim);
      if (score > 0) map.set(s.id, { score, reason: `语义相关（向量相似度 ${sim.toFixed(2)}）` });
    }
    return map;
  }

  /**
   * 对话模型法相关度覆盖表：把技能列成紧凑「目录」（序号 + 名 + 说明摘要 + 触发词摘要，最多 MAX_LLM_CATALOG 条，按关键词预排取前 N），
   * 让本角色对话大模型判定"当轮问题该用哪几条"（回 JSON：相关技能序号 + 高/中/低）。解析（parseLlmPicks）：
   *   null（解析不出）→ throw（上层 catch 回落关键词）；[]（判定都不相关）→ 空表（如实"无召回"）；有项 → 各按 llmRelevanceScore 折分。
   */
  private async computeLlmOverride(all: Skill[], query: string, modelKey: string): Promise<OverrideMap> {
    const llm = this.matchDeps.llmComplete!;
    // 技能多于上限：按关键词排序取前 N（最可能相关的先进目录），绝不随意截。
    const ranked = this.rankList(all, query).map((x) => x.s);
    const catalog = ranked.slice(0, MAX_LLM_CATALOG);
    const lines = catalog.map((s, i) => {
      const desc = (s.description || '').slice(0, 80);
      const trig = splitTriggers(s.triggers).slice(0, 6).join('、');
      return `${i}. ${s.name}${desc ? `｜${desc}` : ''}${trig ? `｜触发词：${trig}` : ''}`;
    });
    const prompt = [
      '你是技能匹配器。下面是一批"技能"，每条形如「序号. 名称｜说明｜触发词」。',
      '请判断：要回答【用户这句话】，应当调用其中哪几条技能（只挑真正相关的、宁缺毋滥；不相关就别选）。',
      '对每条选中的技能给一个相关档位：高 / 中 / 低。',
      '只输出一个 JSON 数组，元素形如 {"i":序号,"r":"高"}；一个都不相关就输出 []。不要输出任何解释、不要用代码块。',
      '',
      '技能目录：',
      ...lines,
      '',
      `用户这句话：${query}`,
    ].join('\n');
    // T117：判定 JSON 每条约 {"i":NN,"r":"高"} ≈ 16 token，条数多时会被**用户自己配小的**单次最大输出截断 →
    //   parseLlmPicks 解析不出 → 白白回落关键词。这里如实报出「这活至少要这么多」，由注入方**只升不降**地兜底
    //   （用户没配就保持不下发·配得比这还大就一动不动，绝不因为「统一给个值」反把用户的大上限压小）。
    const res = await llm(modelKey, prompt, { minOutputTokens: Math.min(Math.max(catalog.length * 16 + 64, 512), 4096) });
    if (res.error) throw new Error(res.error);
    const picks = parseLlmPicks(res.text || '');
    if (picks === null) throw new Error('对话模型返回无法解析'); // → 上层 catch 回落关键词
    const map: OverrideMap = new Map();
    for (const { i, tier } of picks) {
      const s = catalog[i];
      if (!s) continue; // 序号越界：丢弃（模型偶发幻觉）
      const score = llmRelevanceScore(tier);
      if (score > 0) map.set(s.id, { score, reason: `对话模型判定相关${tier ? `（${tier}）` : ''}` });
    }
    return map;
  }

  /** 列出该用户的全部技能（含停用的，前端自行区分展示）。**置顶优先、其次常用(useCount)优先**（稳定排序）。 */
  list(username: string): { skills: Skill[]; mutedIds: string[] } {
    const u = this.load().users[username] || empty();
    const skills = [...u.list].sort(
      (a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.useCount || 0) - (a.useCount || 0),
    );
    // 一并回「已否决」名单（过滤掉已不存在的技能 id，避免悬空），供前端给被否决技能标「已静音·恢复」。
    const ids = new Set(u.list.map((s) => s.id));
    const mutedIds = (Array.isArray(u.mutedSkillIds) ? u.mutedSkillIds : []).filter((x) => ids.has(x));
    return { skills, mutedIds };
  }

  get(username: string, id: string): Skill | undefined {
    return (this.load().users[username]?.list || []).find((s) => s.id === id);
  }

  // —— 模块G·共享技能库（开发文档 §九）：每用户「只读订阅开关」（默认开）+ 共享库条目计数（与模块C 共享知识库三法同构） ——
  /** 该用户是否订阅共享技能库（默认开；仅当本人显式关掉、在退订集合里才返回 false）。按账号 username 存、跟人走、跨其所有角色一致。 */
  isSharedSubscribed(username: string): boolean {
    if (!username) return false;
    return !this.load().sharedOptOut?.[username];
  }
  /**
   * 设该用户的共享技能库订阅开关：开＝从退订集合移除（回到默认订阅）；关＝记一条退订。
   * **只影响本人对话注入，绝不动共享库数据**（与模块C §5.2 同口径）。
   */
  setSharedSubscribed(username: string, on: boolean): void {
    if (!username) return;
    const d = this.load();
    if (on) {
      if (d.sharedOptOut) {
        delete d.sharedOptOut[username];
        if (!Object.keys(d.sharedOptOut).length) delete d.sharedOptOut; // 集合空了清字段，文件保持干净
      }
    } else {
      (d.sharedOptOut ||= {})[username] = true;
    }
    this.save(d);
  }
  /**
   * 共享技能库当前条目数：供对话注入「**非空才并入**」的零回归门槛——共享库为空时，所有用户仍走原技能注入路径、
   * 与改造前逐字节一致（管理员尚未灌入任何标准技能前，绝不改变任何人的注入行为；与模块C 共享知识库 sharedCount 同一道闸）。
   */
  sharedCount(): number {
    return this.load().users[SHARED_SKILLS_KEY]?.list.length || 0;
  }

  // —— 模块·岗位推荐技能：管理员维护「内置项隐藏名单」（全局一份·与 sharedOptOut 同构的 load/save 持久化） ——
  /** 当前被管理员隐藏的内置岗位推荐项名单（按 name；默认空＝一条都没隐藏）。返回去重后的拷贝，防外部篡改内部数组。 */
  recommendHidden(): string[] {
    const arr = this.load().recommendHidden;
    if (!Array.isArray(arr)) return [];
    return Array.from(new Set(arr.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())));
  }
  /**
   * 覆盖式设「内置岗位推荐项隐藏名单」（全量替换语义，前端传最终名单）：逐条 trim、按 MAX_NAME 截断、去重、按条数封顶（≤500，足够覆盖目录规模又不至于无限堆积）。
   * 空名单时清字段、保持文件干净（与 setSharedSubscribed 同口径）。**只动目录展示，绝不动任何用户已安装的技能数据**。
   */
  setRecommendHidden(names: string[]): void {
    const cleaned = Array.from(
      new Set(
        (Array.isArray(names) ? names : [])
          .filter((x) => typeof x === 'string' && x.trim())
          .map((x) => clampStr(x, MAX_NAME))
          .filter(Boolean),
      ),
    ).slice(0, 500);
    const d = this.load();
    if (cleaned.length) d.recommendHidden = cleaned;
    else delete d.recommendHidden;
    this.save(d);
  }
  /** 管理员自定义岗位推荐条目数：供前端/门禁判断目录是否含管理员增改（与 sharedCount 同构）。 */
  recommendCustomCount(): number {
    return this.load().users[RECOMMEND_CATALOG_KEY]?.list.length || 0;
  }

  /**
   * 能力层白名单目录（FR3 §六层能力包③）：返回 [{tag,label}]，供前端编辑器渲染「可调用系统能力」复选框、并把 tag→人话名对齐到后端唯一真相
   * （前端不再各写一份能力清单，统一从 GET /api/skills/capabilities 取——同一逻辑只留一处）。返回拷贝，防外部篡改内部常量。
   */
  capabilityCatalog(): Array<{ tag: string; label: string }> {
    return SKILL_CAPABILITIES.map((c) => ({ tag: c.tag, label: c.label }));
  }

  /**
   * 「一键补齐」（用户 2026-06-30）：技能编辑页里**只补「还没填」的可选字段**——按已填内容（名称/分类/说明/指令 ＋ 任何已填可选项），
   * 用该账号的对话大模型生成草稿，补进空着的：触发词 / 示例问法 / 可调用系统能力 / 多步编排 / 技能专属知识库 / 产出模板。
   * 复用已注入的 this.matchDeps.llmComplete（与「对话模型法」匹配同一口径，不另起一套模型接线——同一逻辑只留一处）。
   * 铁律（5g 从源头不引入脏数据 ＋ 不偷懒不假装）：
   *  - **只动空字段**：已填的一律不返回、绝不覆盖用户已写的内容（前端也只把返回项填进空框，双保险）；
   *  - 没配对话模型 / 调用超时报错 / 没解析出对象 → 如实回 error，绝不编造（前端原样提示，不假装补齐成功）；
   *  - 能力层只认白名单 tag（sanitizeCapabilities）、编排过 sanitizeSteps、各文本按真实上限 clampStr——与 create/update 保存口径完全一致；
   *  - 名称/指令是必填主体、不在补齐范围（补齐只给可选层做草稿，不替用户写主体）；模型某项没产出就不返回该项（不假装补了）。
   * 返回 filled＝**仅本次真生成、且原本为空**的字段；全填满了 → filled 空对象（ok:true）。
   */
  async autofillSkillFields(
    modelKey: string,
    draft: SkillInput,
  ): Promise<{ ok: boolean; filled: { triggers?: string; examples?: string; knowledge?: string; templates?: string; capabilities?: string[]; steps?: string[] }; error?: string }> {
    const llm = this.matchDeps.llmComplete;
    if (!llm) return { ok: false, filled: {}, error: '还没有配置对话模型。请在左下角的「模型配置」中选好模型，再自动补齐。' };
    const name = clampStr(draft.name, MAX_NAME);
    const prompt = clampStr(draft.prompt, MAX_PROMPT);
    if (!name || !prompt) return { ok: false, filled: {}, error: '请先填写「技能名称」和「指令内容」，我才能据此补齐其它项' };

    // 已填可选项（喂回模型保持风格一致）＋「还空着」的目标（本次只补这些、绝不动已填的）。
    const cur = {
      triggers: clampStr(draft.triggers, MAX_TRIGGERS),
      examples: clampStr(draft.examples, MAX_EXAMPLES),
      knowledge: clampStr(draft.knowledge, MAX_KNOWLEDGE),
      templates: clampStr(draft.templates, MAX_TEMPLATES),
      capabilities: sanitizeCapabilities(draft.capabilities) || [],
      steps: sanitizeSteps(draft.steps) || [],
    };
    const wanted = {
      triggers: !cur.triggers,
      examples: !cur.examples,
      capabilities: !cur.capabilities.length,
      steps: !cur.steps.length,
      knowledge: !cur.knowledge,
      templates: !cur.templates,
    };
    const wantedKeys = (Object.keys(wanted) as Array<keyof typeof wanted>).filter((k) => wanted[k]);
    if (!wantedKeys.length) return { ok: true, filled: {} }; // 全填满了，没有空字段可补

    const promptText = buildAutofillPrompt({
      name,
      category: clampStr(draft.category, MAX_CATEGORY),
      description: clampStr(draft.description, MAX_DESC),
      prompt,
      cur,
      wantedKeys,
    });
    let text = '';
    try {
      // 重活·用户主动点等得起：给足超时，绝不被"匹配判定那条快路径的 20s"误杀（真机"引擎调用超时(>20s)"根因）。
      const res = await llm(modelKey, promptText, { timeoutMs: SKILL_AUTOFILL_TIMEOUT_MS });
      if (res.error) return { ok: false, filled: {}, error: res.error };
      text = res.text || '';
    } catch (e) {
      return { ok: false, filled: {}, error: (e as Error)?.message || '自动补齐调用失败，请稍后再试' };
    }
    const obj = parseLlmObject(text);
    if (!obj) return { ok: false, filled: {}, error: '大模型这次没有返回可用的补齐内容，请再试一次，或手动填写' };

    // 只采纳「本次要补的空字段」，各按与保存完全一致的口径规整；空生成的项不返回（不假装补了）。
    const filled: { triggers?: string; examples?: string; knowledge?: string; templates?: string; capabilities?: string[]; steps?: string[] } = {};
    if (wanted.triggers) {
      const v = clampStr(coerceText(obj.triggers, ', '), MAX_TRIGGERS);
      if (v) filled.triggers = v;
    }
    if (wanted.examples) {
      const v = clampStr(coerceText(obj.examples, '\n'), MAX_EXAMPLES);
      if (v) filled.examples = v;
    }
    if (wanted.knowledge) {
      const v = clampStr(coerceText(obj.knowledge, '\n'), MAX_KNOWLEDGE);
      if (v) filled.knowledge = v;
    }
    if (wanted.templates) {
      const v = clampStr(coerceText(obj.templates, '\n'), MAX_TEMPLATES);
      if (v) filled.templates = v;
    }
    if (wanted.capabilities) {
      const v = sanitizeCapabilities(obj.capabilities);
      if (v) filled.capabilities = v;
    }
    if (wanted.steps) {
      const v = sanitizeSteps(obj.steps);
      if (v) filled.steps = v;
    }
    return { ok: true, filled };
  }

  /**
   * 把「已合成的订阅知识正文」刷进某技能的知识层（FR7 §十「刷新」+ §8.7「可回滚」）。**幂等**：
   *  · 合成正文与现知识层**一字不差** → 不动、不留备份、不落盘（changed=false）——防无关知识变更/重复同步刷出一堆空版本（5g 从根源不引入噪声）；
   *  · 真有变化 → 先把旧版收进备份区(origin='knowledge-sync'，可回滚)，再写入新知识层（空串＝清空知识层，订阅条目全删/全禁用时即清空），落盘（changed=true）。
   * knowledgeText 由 composeSubscribedKnowledge 产出（已带可追溯标注、已限长）；本方法兜底再按 MAX_KNOWLEDGE 截一次，绝不超额。
   * 技能不存在 → {ok:false}。manual（手动同步）与 auto（知识变更自动刷新）两条路共用本入口，口径绝对一致（同一逻辑只留一处）。
   */
  syncKnowledgeFromSources(username: string, id: string, knowledgeText: string): { ok: boolean; changed: boolean; skill?: Skill } {
    const d = this.load();
    const u = d.users[username];
    const s = u?.list.find((x) => x.id === id);
    if (!s || !u) return { ok: false, changed: false };
    const next = (typeof knowledgeText === 'string' ? knowledgeText : '').slice(0, MAX_KNOWLEDGE);
    const cur = s.knowledge || '';
    if (next === cur) return { ok: true, changed: false, skill: s };
    const prev: Skill = { ...s };
    const now = Date.now();
    if (next) s.knowledge = next;
    else delete s.knowledge;
    s.updatedAt = now;
    pushBackup(u, prev, 'knowledge-sync', now, s); // next＝改后的 s，summarizeChange 据此算「知识 N→M 字」
    this.save(d);
    return { ok: true, changed: true, skill: s };
  }

  /**
   * 把该用户「已启用」技能按相关度排序（召回式注入的内部排序，FR2 自动触发 / FR4 解除上限）。
   * 排序＝**置顶优先 → 相关度分(关键词法) → 常用(useCount)**；不传 queryText（当轮用户话）时相关度全 0、回落"置顶+常用"。
   * 返回带分数与可解释理由的已启用技能（含指令本体），renderBlock 与 recall 共用此排序，口径绝对一致。
   */
  private rankedEnabled(
    username: string,
    queryText?: string,
    override?: OverrideMap | null,
  ): Array<{ s: Skill; score: number; reason: string }> {
    return this.rankList((this.load().users[username]?.list || []).filter((s) => s.enabled), queryText, override);
  }

  /**
   * 把**给定**技能集合按相关度排序（置顶优先 → 相关度分 → 常用 useCount）。★唯一一处「技能召回打分 + 排序」逻辑（同一逻辑只留一处）：
   * rankedEnabled（已启用·喂真实注入与 recall/nearMiss/mutedHits）与 recallDisabledHits（已停用·只为试触发诊断）共用它，绝不各写一套
   * 打分排序——根治"启用技能与停用技能在试触发里打分口径不一致"的隐蔽回归。不读库、不改库，纯对入参列表打分排序。
   */
  private rankList(
    list: Skill[],
    queryText?: string,
    override?: OverrideMap | null,
  ): Array<{ s: Skill; score: number; reason: string }> {
    // override＝「技能匹配方式」非关键词档（向量/对话模型）算好的相关度覆盖表：传了就照表取分（取代关键词 scoreSkill），
    // 不在表里＝该方式判定无关、按 0 分；没传（关键词档/回落）＝原样走 scoreSkill 同步打分。★排序规则三档完全一致（同一逻辑只留一处）。
    const qTokens = override ? [] : tokenize(queryText || '');
    const qLower = override ? '' : (queryText || '').toLowerCase();
    const scored = list.map((s) =>
      override
        ? { s, score: override.get(s.id)?.score ?? 0, reason: override.get(s.id)?.reason ?? '' }
        : { s, ...scoreSkill(s, qTokens, qLower) },
    );
    scored.sort(
      (a, b) =>
        Number(!!b.s.pinned) - Number(!!a.s.pinned) ||
        b.score - a.score ||
        (b.s.useCount || 0) - (a.s.useCount || 0),
    );
    return scored;
  }

  /**
   * 自动触发口径（开发文档 §五 line186「召回式注入·关键」）：在「已启用」技能里按相关度排序后，按本角色自动触发策略设闸——
   * 关 → 空；开 → 只留「置顶常驻 或 相关度≥灵敏度阈值」且未被「一键否决」的。**这是 renderBlock（真实注入）与 recall（可见提示）
   * 的唯一共同口径**：看得见的相关技能 == 真正注入给模型的技能，OFF 开关一并静音两者，绝不"提示一套、注入另一套"。
   */
  private autoTriggered(
    username: string,
    queryText?: string,
    override?: OverrideMap | null,
  ): Array<{ s: Skill; score: number; reason: string }> {
    const pol = this.getAutoTriggerPolicy(username);
    if (!pol.enabled) return []; // 本角色关掉自动触发 → 自动注入/推荐彻底静音（含置顶常驻），仍可手动点选
    const min = Math.max(1, pol.minScore);
    const muted = mutedSetOf(this.load().users[username]);
    return oneOfSameName(this.rankedEnabled(username, queryText, override).filter((x) => (x.s.pinned || x.score >= min) && !muted.has(x.s.id)));
  }

  /**
   * 渲染**单个技能**的注入行——四层一次成型：① 指令本体 ②（可选）可调用系统能力指引 ③ 技能专属知识库（调用即 100% 全量） ④ 产出模板。
   * ★唯一一处「技能分层渲染」逻辑（同一逻辑只留一处）：renderBlock（自动召回注入）与 renderSelected（手动 ⚡ 点选注入）共用此法，
   *   绝不两条路各写一遍——根治"自动注入带知识/模板/能力、手动点选却漏掉层"的口径不一致（Round 26/27/30 加层时手动路未跟进的回归）。
   * 入参 total＝当前已用预算；返回新增行 lines、更新后的 total、以及 overBudget（连**指令本体**这行都放不下 → 调用方据此停止再装更多技能）。
   *   能力指引只一行短文本（放不下就静默跳过，不算 overBudget）；技能专属知识库**调用即 100% 全量注入**（专属·全量·必达，用户 2026-06-29 明令）；
   *   模板层整段套用（超预算从开头截断、绝不打散）。
   */


  /**
   * 渲染该用户技能为一段系统提示块（供引擎注入稳定层，让 AI 主动复用用户定义的工作流）。
   * ★召回式注入（开发文档 §五 line186「关键」）：不再"全量注入已启用技能"，只把**命中（或置顶常驻）**的技能装进上下文——
   *   与 recall「与当前输入相关」提示同走 autoTriggered 一个口径（看得见=真注入）；受本角色自动触发开关/灵敏度/一键否决控制，
   *   关掉即返回 ''（普通对话/已关角色零注入）。技能再多也只装命中的，配合 SKILL_INJECT_BUDGET 预算与相关度排序，根治旧"全量塞爆上下文"。
   * 想让某技能"永远生效"＝把它置顶（常驻恒列）；只想"这一轮用"＝在 ⚡ 快捷菜单点选（走 renderSelected，同样带齐三层，另一条路）。
   * 分层渲染收口到 renderSkillLines 一处（同一逻辑只留一处）。
   */
  renderBlock(username: string, queryText?: string, override?: OverrideMap | null): string {
    const ranked = this.autoTriggered(username, queryText, override);
    if (!ranked.length) return '';
    // 技能一·预算降级三段式：命中技能超预算时不再静默丢弃排后者，而是「靠前全量 → 均分只留要点 → 仅列名」优雅收窄，
    //   命中的技能一条都不凭空消失（同一装配逻辑收口在 packSkillsWithDegradation，与手动点选 renderSelected 共用一处）。
    const packed = packSkillsWithDegradation(
      ranked.map((x) => x.s),
      SKILL_INJECT_BUDGET,
      (s, total) => renderSkillLines(s, total),
      (s) => !!s.pinned, // 置顶＝不可截断：任何阶段完整保留
    );
    let block = packed.lines.join('\n');
    if (packed.note) block += '\n' + packed.note;
    return block;
  }

  /**
   * 手动点选技能的注入（FR2「这一轮用」·⚡ 快捷菜单/技能面板"使用"）：把用户**本轮显式选用**的技能（按 id、按选用顺序）渲染成
   *   与自动召回注入**完全同款**的分层块（指令 + 渐进式知识 + 产出模板），交由 chat 路由拼到本轮用户内容前。
   * ★为什么要有这条：手动点选过去只在前端把 s.prompt 拼到消息前、**漏掉了知识层与模板层**，与 renderBlock 自动注入口径不一致
   *   （Round 26/27 给自动路加了两层、手动路没跟进的回归）。此法与 renderBlock 共用 renderSkillLines 一处逻辑补齐，二者带的层数从此一致。
   * force 语义：用户**显式点了就一定带**——不受自动触发开关/灵敏度阈值/一键否决约束（那些只管"自动"该不该悄悄注入）；
   *   但仍受 SKILL_INJECT_BUDGET 总预算保护（选用过多时按选用顺序尽量装、超预算如实标注），技能专属知识库照常 100% 全量注入（专属·全量·必达）。
   * 返回 { block, applied }：block＝注入文本（空＝没有效 id）；applied＝供"本轮应用了技能"可见标识（与自动同形，口径统一不谎报）。
   * 注：专属知识库改为「调用即全量注入」后，不再依赖当轮问题分词，故第三参 _queryText 仅保留接口形态（不参与渲染）。
   */
  renderSelected(
    username: string,
    ids: string[],
    _queryText?: string,
  ): { block: string; applied: Array<{ name: string; reason: string; confidence: SkillConfidence }> } {
    const empty = { block: '', applied: [] as Array<{ name: string; reason: string; confidence: SkillConfidence }> };
    if (!Array.isArray(ids) || !ids.length) return empty;
    const all = this.load().users[username]?.list || [];
    const byId = new Map(all.map((s) => [s.id, s] as const));
    // 按用户选用顺序去重、跳过不存在/已删的 id（绝不报错、绝不注入空壳）。停用技能允许显式点选（用户明确要用就带上）。
    const seen = new Set<string>();
    const chosen: Skill[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      const s = byId.get(id);
      if (s) chosen.push(s);
    }
    if (!chosen.length) return empty;
    // 技能一·预算降级三段式（与 renderBlock 共用同一处装配）：手动选用过多超预算时同样「靠前全量 → 均分只留要点 → 仅列名」，
    //   绝不静默丢掉排后者；applied 由 packed.included 产出——三段式下每个选用技能都在（哪怕仅列名也让模型知道可用），口径不谎报。
    const packed = packSkillsWithDegradation(
      chosen,
      SKILL_INJECT_BUDGET,
      (s, total) => renderSkillLines(s, total),
      (s) => !!s.pinned, // 置顶＝不可截断（与自动召回同口径）
    );
    let block = packed.lines.join('\n');
    if (packed.note) block += '\n' + packed.note;
    const applied = packed.included.map((s) => ({ name: s.name, reason: '你手动选用了该技能', confidence: 'pinned' as SkillConfidence }));
    return { block, applied };
  }

  /**
   * 召回（FR2 自动触发 / 可解释）：给「当轮用户问题」，在该用户「已启用」技能里按相关度排序，返回身份+理由（不含指令正文）。
   *  - onlyMatched=true：只回「置顶(常驻) 或 命中(score>0)」的——供前端"与当前输入相关"提示，避免把不相关的也列出来；
   *  - limit：上限条数（前端提示用，默认不限）。不传 queryText 时回落"置顶+常用"。
   */
  recall(
    username: string,
    queryText?: string,
    opts?: { onlyMatched?: boolean; limit?: number },
    override?: OverrideMap | null,
  ): SkillRecallMatch[] {
    // onlyMatched → 与 renderBlock（真实注入）共用 autoTriggered 同一口径：前端"与当前输入相关"看到的，正是这一轮真正
    // 注入给模型的（含置顶常驻、过阈值、未否决）；关掉自动触发开关即两者一并静音。不限定时回落"全部已启用按相关度排序"
    // （供技能面板/全量浏览，不受开关与阈值约束）。override＝「技能匹配方式」非关键词档算好的覆盖表（向量/对话模型），透传给排序。
    let ranked = opts?.onlyMatched ? this.autoTriggered(username, queryText, override) : this.rankedEnabled(username, queryText, override);
    if (opts?.limit && opts.limit > 0) ranked = ranked.slice(0, opts.limit);
    // 置信度按**当轮灵敏度阈值**折算（与注入同一个 score、同一个 min）：用户调高/调低灵敏度，置信度档位随之变，口径一致。
    const min = Math.max(1, this.getAutoTriggerPolicy(username).minScore);
    return ranked.map(({ s, score, reason }) => ({
      id: s.id,
      name: s.name,
      ...(s.category ? { category: s.category } : {}),
      ...(s.description ? { description: s.description } : {}),
      score,
      reason: reason || (s.pinned ? '常驻技能（已置顶）' : ''),
      pinned: !!s.pinned,
      confidence: confidenceOf(score, min, !!s.pinned),
    }));
  }

  /**
   * 「自动注入」一站式入口（用户 2026-06-29「技能匹配方式」三档统一收口）：按本角色匹配方式算**一次**当轮相关度覆盖表(override)，
   * 用**同一张表**同时产出 ① block＝真实注入文本（renderBlock）② applied＝"本轮自动应用了这些技能"可见标识（recall onlyMatched）。
   * ★这是非确定性方式（尤其对话模型法）下「显示==注入」口径统一的命门：override 只算一次、两路共用，绝不"注入一套、显示另一套"
   *   （关键词法本就确定、算两次也一致；但对话模型法两次调用结果可能不同，故必须共用同一次结果）。
   * keyword 方式 / 没问题 / 依赖缺失 / 任何失败 → override=null → 与旧版关键词同步路径**完全一致**（零回归）。
   * 返回 { block, applied }，与 renderSelected 同形，供 chat/gateway 路由直接使用。opts.modelKey＝对话模型法用哪个工作区的对话大模型（默认 username）。
   */
  async autoInject(
    username: string,
    queryText?: string,
    opts?: SkillAutoInjectOpts,
  ): Promise<SkillAutoInjectResult> {
    // 模块G·共享技能库（开发文档 §九）：本人订阅且共享技能库非空时，routes 传来共享技能键 extraKeys，
    //   把「自己工作区 + 共享库」的技能一并纳入候选、统一去重、按相关度择优、按**同一份预算**注入（绝不各算各的预算把当前最该用的挤掉）。
    //   未并入共享键（extraKeys 空）→ 走下面原路径，对所有用户/角色逐字节零回归。
    //   （注：早期「首席聚合七专家」也走这条路，2026-06-30 已撤——首席现与七专家一样只读自己工作区，extraKeys 不再含别角色键。）
    const extraKeys = (opts?.extraKeys || []).filter((k) => k && k !== username);
    // T117 晚到补注收口成一次「无预算重算」：模型结论晚到时（此刻已进缓存）原样再算一遍，
    //   拿到的就是**LLM 全质量**那份块与可见标识——单库路与共享聚合路同一把尺，绝不为提速少注入。只放一次，不循环。
    let lateFired = false;
    const onLate = opts?.onLate;
    const inner: SkillMatchOpts & { onDemand?: boolean } = {
      modelKey: opts?.modelKey,
      budgetMs: opts?.budgetMs, onDemand: opts?.onDemand === true,
      ...(onLate
        ? {
            onLate: (): void => {
              if (lateFired) return;
              lateFired = true;
              void this.autoInject(username, queryText, { modelKey: opts?.modelKey, extraKeys: opts?.extraKeys })
                .then((r) => onLate(r))
                .catch(() => { /* 补注失败绝不影响已经在跑的这一轮 */ });
            },
          }
        : {}),
    };
    if (extraKeys.length) return this.autoInjectAggregated(username, extraKeys, queryText, inner);
    return this.autoInjectSingle(username, queryText, inner);
  }

  /** 单库路的一次装配（override 只算一次、renderBlock 与 recall 共用同一张表——「显示==真注入」的命门就在这三行）。 */
  private async autoInjectSingle(
    username: string,
    queryText?: string,
    opts?: SkillMatchOpts & { onDemand?: boolean },
  ): Promise<SkillAutoInjectResult> {
    const override = await this.computeOverride(username, queryText, opts);
    const block = this.renderBlock(username, queryText, override);
    const applied = this.recall(username, queryText, { onlyMatched: true }, override).map((m) => ({
      name: m.name,
      reason: m.reason,
      confidence: m.confidence,
    }));
    return opts?.onDemand === true ? withOnDemand(this.autoTriggered(username, queryText, override), Math.max(1, this.getAutoTriggerPolicy(username).minScore), block, applied, (ss) => packSkillsWithDegradation(ss, SKILL_INJECT_BUDGET, renderSkillLines, (x) => !!x.pinned), renderSkillLines, queryText) : { block, applied }; // MEM-01：命中太多时排后面的弱命中只列名字（同一渲染器/装配器·全文随返回值带走）；检查系统本身的一轮全只列名字（F-04）
  }

  /** 取某工作区「本轮自动触发」的技能（含按该工作区匹配方式算好的 override）；与 autoInject 非聚合路同口径。 */
  private async autoTriggeredResolved(
    key: string,
    queryText?: string,
    opts?: SkillMatchOpts,
  ): Promise<Array<{ s: Skill; score: number; reason: string }>> {
    const override = await this.computeOverride(key, queryText, opts);
    return this.autoTriggered(key, queryText, override);
  }

  /**
   * 模块B·首席聚合的技能注入（开发文档 §4.2「把七位专家的技能一并纳入候选，再统一去重、按相关度择优、按预算注入」/ §4.3）。
   * · 候选 = 「首席自己工作区 + 各专家工作区」各自**本轮会自动触发**的技能之并集（每个工作区用它自己的匹配方式/灵敏度/否决，
   *   即"专家最懂自己的技能何时该用"，首席继承这些触发判断——复用既有 autoTriggered，零另写打分）。
   * · 去重 = 按技能名（多位专家的同名技能如「开场问诊」只保留相关度最高的那一份，避免注入多份近似技能浪费预算）。
   * · 排序 = 置顶优先 → 相关度分 → 常用（与 rankList 同口径）。注入 = 复用 renderSkillLines、走**同一份 SKILL_INJECT_BUDGET**。
   * · applied（"本轮自动应用了技能"可见标识）== 真注入的那批（display==injection 命门不破），置信度按首席自己的灵敏度阈值折算。
   */
  private async autoInjectAggregated(
    username: string,
    extraKeys: string[],
    queryText?: string,
    opts?: SkillMatchOpts & { onDemand?: boolean },
  ): Promise<SkillAutoInjectResult> {
    // ① 各工作区候选并集（首席自己在前，专家依传入顺序）。
    const merged: Array<{ s: Skill; score: number; reason: string }> = [];
    for (const key of [username, ...extraKeys]) {
      try {
        const ranked = await this.autoTriggeredResolved(key, queryText, opts);
        for (const e of ranked) merged.push(e);
      } catch {
        /* 单个工作区取候选失败绝不连累整轮聚合（其余专家照常） */
      }
    }
    if (!merged.length) return { block: '', applied: [] };
    // ② 按技能名去重（保留相关度最高的一份；同分保留先到的，置顶优先）。
    const byName = new Map<string, { s: Skill; score: number; reason: string }>();
    for (const e of merged) {
      const prev = byName.get(e.s.name);
      if (!prev) { byName.set(e.s.name, e); continue; }
      const better = Number(!!e.s.pinned) - Number(!!prev.s.pinned) || e.score - prev.score;
      if (better > 0) byName.set(e.s.name, e);
    }
    // ③ 统一排序（与 rankList 同口径：置顶 → 相关度 → 常用）。
    const ranked = [...byName.values()].sort(
      (a, b) =>
        Number(!!b.s.pinned) - Number(!!a.s.pinned) ||
        b.score - a.score ||
        (b.s.useCount || 0) - (a.s.useCount || 0),
    );
    // ④ 同一份预算内注入（复用单技能分层渲染 + 技能一·三段式降级，与 renderBlock/renderSelected 共用同一处装配）：
    //   超预算时同样「靠前全量 → 均分只留要点 → 仅列名」优雅收窄，命中技能一条不静默丢弃；applied 取真进块的那批（口径统一）。
    const min = Math.max(1, this.getAutoTriggerPolicy(username).minScore);
    const meta = new Map(ranked.map((e) => [e.s.id, e] as const)); // 按 id 回查 score/reason（已按名去重、id 唯一）
    const packed = packSkillsWithDegradation(
      ranked.map((e) => e.s),
      SKILL_INJECT_BUDGET,
      (s, total) => renderSkillLines(s, total),
      (s) => !!s.pinned, // 置顶＝不可截断（与另两条注入路同口径）
    );
    let block = packed.lines.join('\n');
    if (packed.note) block += '\n' + packed.note;
    const applied = packed.included.map((s) => {
      const e = meta.get(s.id);
      return {
        name: s.name,
        reason: e?.reason || (s.pinned ? '常驻技能（已置顶）' : ''),
        confidence: confidenceOf(e?.score ?? 0, min, !!s.pinned),
      };
    });
    return opts?.onDemand === true ? withOnDemand(ranked, min, block, applied, (ss) => packSkillsWithDegradation(ss, SKILL_INJECT_BUDGET, renderSkillLines, (x) => !!x.pinned), renderSkillLines, queryText) : { block, applied }; // MEM-01：命中太多时排后面的弱命中只列名字（同一渲染器/装配器·全文随返回值带走）；检查系统本身的一轮全只列名字（F-04）
  }

  /**
   * 「差一点就触发」(near-miss 诊断·只读，FR2「描述即触发」可调试性)：给当轮问题，回那些**确有相关度(score>0)、
   * 却没过当轮灵敏度阈值**、因此这一轮没被自动注入的已启用技能。专治"试触发里看到『这句话不触发任何技能』、
   * 却不知道其实有技能就差一点"——让用户据 score 与阈值的差距，知道"把灵敏度调低一档、或给它补个触发词/示例问法
   * 就会触发"，把命根子的"为什么没召回"讲清楚。
   * ★只读·纯诊断·绝不碰注入：复用 rankedEnabled（与真实注入 autoTriggered/renderBlock 同一套打分排序，单一真相源），
   *   只取**阈值以下、>0**那一段。置顶技能(恒触发)与已命中(≥阈值)的不在此列——它们本就会触发、走 recall/autoTriggered；
   *   被「一键否决」的也排除（用户已明确不要、不该再撩拨）。关掉本角色自动触发开关 → 空（整条静音时无所谓"差一点"）。
   *   置信度恒为 'low'（阈值以下未置顶），UI 据此明确标注"不会触发、仅供诊断"，绝不与真召回混淆。
   */
  recallNearMisses(username: string, queryText?: string, opts?: { limit?: number }, override?: OverrideMap | null): SkillRecallMatch[] {
    const pol = this.getAutoTriggerPolicy(username);
    if (!pol.enabled) return []; // 自动触发关掉 → 此刻不谈"差一点"，与 autoTriggered 同步彻底静音
    const min = Math.max(1, pol.minScore);
    const muted = mutedSetOf(this.load().users[username]);
    let near = this.rankedEnabled(username, queryText, override).filter(
      (x) => x.score > 0 && x.score < min && !x.s.pinned && !muted.has(x.s.id),
    );
    if (opts?.limit && opts.limit > 0) near = near.slice(0, opts.limit);
    return near.map(({ s, score, reason }) => ({
      id: s.id,
      name: s.name,
      ...(s.category ? { category: s.category } : {}),
      ...(s.description ? { description: s.description } : {}),
      score,
      reason: reason || '',
      pinned: false,
      confidence: confidenceOf(score, min, false), // 阈值以下未置顶 → 恒 'low'
    }));
  }

  /**
   * 「被你设为『不自动推荐』、所以这轮没用上」的相关技能（FR2 可解释 · 修『试触发里本该命中的技能凭空消失』的盲区）。
   * 背景：被「一键否决(mutedSkillIds)」的技能既不进 recall(命中) 也不进 recallNearMisses(差一点)——两边都把它过滤掉了，
   *   于是在「试触发」里一条**明明高度匹配**的技能会**凭空消失、且毫无解释**，让人误以为「试触发坏了/功能形同虚设」。
   *   真相是：它匹配得很好，只是你（或就地否决时）把它设成了「不自动推荐」。这里就把这一段如实摆出来，并让前端给「恢复自动推荐」的去处。
   * 口径：给当轮问题，回那些**已启用 + 被否决 + （确有相关度 score>0 或 置顶常驻）**的技能；score≥阈值＝「本会自动用上」，0<score<阈值＝「本就差一点」。
   * ★只读·纯诊断：复用 rankedEnabled（与真实注入 autoTriggered/renderBlock 同一套打分排序，单一真相源）；自动触发总开关关掉 → 空
   *   （整条静音时不谈"被否决挡下"，与 autoTriggered 同步）。没有任何被否决技能 → 空（绝大多数情况，零额外开销）。
   */
  recallMutedHits(username: string, queryText?: string, opts?: { limit?: number }, override?: OverrideMap | null): SkillRecallMatch[] {
    const pol = this.getAutoTriggerPolicy(username);
    if (!pol.enabled) return []; // 自动触发关掉 → 此刻不谈"被否决挡下"，与 autoTriggered 同步彻底静音
    const muted = mutedSetOf(this.load().users[username]);
    if (!muted.size) return []; // 没有被否决的技能：没有盲区可言，省去整轮打分
    const min = Math.max(1, pol.minScore);
    let hits = this.rankedEnabled(username, queryText, override).filter((x) => muted.has(x.s.id) && (x.score > 0 || x.s.pinned));
    if (opts?.limit && opts.limit > 0) hits = hits.slice(0, opts.limit);
    return hits.map(({ s, score, reason }) => ({
      id: s.id,
      name: s.name,
      ...(s.category ? { category: s.category } : {}),
      ...(s.description ? { description: s.description } : {}),
      score,
      reason: reason || (s.pinned ? '常驻技能（已置顶）' : ''),
      pinned: !!s.pinned,
      confidence: confidenceOf(score, min, !!s.pinned),
    }));
  }

  /**
   * 「与这句话相关、但被你『停用』、所以这轮没触发」的技能（FR2 可解释 · 与 recallMutedHits 并列、补『试触发里本该命中的技能凭空消失』的**另一半盲区**）。
   * 背景：rankedEnabled 只排「已启用」技能 → 被「停用(enabled=false)」的技能既不进 recall(命中)、也不进 recallNearMisses(差一点)、更不进 recallMutedHits（那只看已启用里被否决的）。
   *   于是一条「明明匹配这句话、只是被停用」的技能会在「试触发」里**凭空消失、且毫无解释**——与「被一键否决」同属一类 UX 陷阱（用户『试触发形同虚设』的另一来源：停用后忘了，再来试触发就以为坏了）。
   * 这里如实把它们捞回来：只看「确有相关度(score>0)」的停用技能（停用＝整体不可用，置顶在此无意义、**不**据 pinned 纳入，避免无关查询下把置顶却停用的技能也撩出来当噪声），前端给「启用」一键去处。
   * ★只读·纯诊断：复用 rankList（与 rankedEnabled 同一套打分排序，单一真相源）；自动触发总开关关掉 → 空（整条静音时不谈"被停用挡下"，与 autoTriggered/recallMutedHits 同步）；没有任何停用技能 → 空（零额外开销）。
   */
  recallDisabledHits(username: string, queryText?: string, opts?: { limit?: number }, override?: OverrideMap | null): SkillRecallMatch[] {
    const pol = this.getAutoTriggerPolicy(username);
    if (!pol.enabled) return []; // 自动触发关掉 → 此刻不谈"被停用挡下"，与 autoTriggered/recallMutedHits 同步彻底静音
    const u = this.load().users[username];
    const disabled = (u?.list || []).filter((s) => !s.enabled);
    if (!disabled.length) return []; // 没有停用技能：没有盲区可言，省去整轮打分
    const min = Math.max(1, pol.minScore);
    let hits = this.rankList(disabled, queryText, override).filter((x) => x.score > 0); // 只捞真正相关的停用技能（pinned 对停用无意义，不据此纳入）
    if (opts?.limit && opts.limit > 0) hits = hits.slice(0, opts.limit);
    return hits.map(({ s, score, reason }) => ({
      id: s.id,
      name: s.name,
      ...(s.category ? { category: s.category } : {}),
      ...(s.description ? { description: s.description } : {}),
      score,
      reason: reason || '',
      pinned: !!s.pinned,
      confidence: confidenceOf(score, min, false), // 置信度纯按相关度折算（停用技能不按 pinned 抬成"常驻"，免得误导）
    }));
  }

  /**
   * 「试触发 / 自动推荐」一站式只读诊断（/recall 端点收口，用户 2026-06-29「技能匹配方式」）：按本角色匹配方式算**一次**当轮 override，
   * 用**同一张表**一并产出 matches（命中·与真实注入同口径）/ nearMisses（差一点）/ mutedHits（被否决挡下）/ disabledHits（被停用挡下）/ threshold（当轮灵敏度阈值）。
   * 收掉 /recall 端点原来"四次调用各算一遍"的样板，并让非关键词方式下四条诊断都走同一次匹配结果（口径统一、且只算一次省开销）。
   * opts.modelKey＝对话模型法用哪个工作区的对话大模型（默认 username）。
   */
  async recallAll(
    username: string,
    queryText?: string,
    opts?: { limit?: number; modelKey?: string },
  ): Promise<{
    matches: SkillRecallMatch[];
    nearMisses: SkillRecallMatch[];
    mutedHits: SkillRecallMatch[];
    disabledHits: SkillRecallMatch[];
    threshold: number;
  }> {
    const override = await this.computeOverride(username, queryText, opts);
    const limit = opts?.limit;
    return {
      matches: this.recall(username, queryText, { onlyMatched: true, limit }, override),
      nearMisses: this.recallNearMisses(username, queryText, { limit }, override),
      mutedHits: this.recallMutedHits(username, queryText, { limit }, override),
      disabledHits: this.recallDisabledHits(username, queryText, { limit }, override),
      threshold: Math.max(1, this.getAutoTriggerPolicy(username).minScore),
    };
  }

  create(username: string, input: SkillInput): Skill | null {
    return this.createBatch(username, [input])[0] || null;
  }

  createBatch(username: string, inputs: SkillInput[]): Skill[] {
    if (!username || !inputs.length) return [];
    const d = this.load();
    const created: Skill[] = [];
    for (const input of inputs) {
      const entry = this.insertEntry(d, username, input);
      if (entry) created.push(entry);
    }
    if (!created.length) return [];
    this.save(d);
    return created;
  }

  private insertEntry(d: SkillsFile, username: string, input: SkillInput): Skill | null {
    const name = clampStr(input.name, MAX_NAME);
    const prompt = clampStr(input.prompt, MAX_PROMPT);
    if (!name || !prompt) return null;
    const u = (d.users[username] ||= empty());
    const now = Date.now();
    const capabilities = sanitizeCapabilities(input.capabilities);
    const steps = sanitizeSteps(input.steps);
    const knowledgeSources = sanitizeKnowledgeSources(input.knowledgeSources);
    const flows = sanitizeFlowLinks(input.flows);
    const assets = sanitizeAssets(input.assets);
    const s: Skill = {
      id: newId(),
      name,
      category: clampStr(input.category, MAX_CATEGORY) || undefined,
      description: clampStr(input.description, MAX_DESC) || undefined,
      triggers: clampStr(input.triggers, MAX_TRIGGERS) || undefined,
      examples: clampStr(input.examples, MAX_EXAMPLES) || undefined,
      knowledge: clampStr(input.knowledge, MAX_KNOWLEDGE) || undefined,
      templates: clampStr(input.templates, MAX_TEMPLATES) || undefined,
      ...(capabilities ? { capabilities } : {}),
      ...(steps ? { steps } : {}),
      ...(knowledgeSources ? { knowledgeSources } : {}),
      ...(flows ? { flows } : {}),
      ...(assets ? { assets } : {}),
      prompt,
      enabled: input.enabled === undefined ? true : !!input.enabled,
      ...(input.pinned ? { pinned: true } : {}),
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(s);
    return s;
  }

  update(username: string, id: string, patch: SkillInput, origin: SkillBackupOrigin = 'manual-edit'): Skill | null {
    const d = this.load();
    const u = d.users[username];
    const s = u?.list.find((x) => x.id === id);
    if (!s || !u) return null;
    // 先留住旧版（浅拷贝即可：字段都是原始值），改完再判断「内容」是否真的变了，变了才进版本时间线（§8.7）。
    const prev: Skill = { ...s };
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) s.name = n;
    }
    if (patch.category !== undefined) s.category = clampStr(patch.category, MAX_CATEGORY) || undefined;
    if (patch.description !== undefined) s.description = clampStr(patch.description, MAX_DESC) || undefined;
    if (patch.triggers !== undefined) s.triggers = clampStr(patch.triggers, MAX_TRIGGERS) || undefined;
    if (patch.examples !== undefined) s.examples = clampStr(patch.examples, MAX_EXAMPLES) || undefined;
    if (patch.knowledge !== undefined) s.knowledge = clampStr(patch.knowledge, MAX_KNOWLEDGE) || undefined;
    if (patch.templates !== undefined) s.templates = clampStr(patch.templates, MAX_TEMPLATES) || undefined;
    if (patch.flows !== undefined) { const f = sanitizeFlowLinks(patch.flows); if (f) s.flows = f; else delete s.flows; } // 带东西（2026-09-21）
    if (patch.assets !== undefined) { const as = sanitizeAssets(patch.assets); if (as) s.assets = as; else delete s.assets; }
    if (patch.capabilities !== undefined) {
      const caps = sanitizeCapabilities(patch.capabilities);
      if (caps) s.capabilities = caps;
      else delete s.capabilities;
    }
    // 编排层（FR3 §六层能力包④）：多步顺序编排随本次保存更新；传空 → delete（清掉编排，退回纯指令/其余层）。
    if (patch.steps !== undefined) {
      const steps = sanitizeSteps(patch.steps);
      if (steps) s.steps = steps;
      else delete s.steps;
    }
    // 知识订阅（FR7）：是「设置/绑定」不是正文，故不进 contentChanged、不单独产生版本（真正进时间线的是它刷新出来的 knowledge 正文变化）；
    // 但仍随本次保存落盘。取消订阅＝传空 → delete。
    if (patch.knowledgeSources !== undefined) {
      const ks = sanitizeKnowledgeSources(patch.knowledgeSources);
      if (ks) s.knowledgeSources = ks;
      else delete s.knowledgeSources;
    }
    if (patch.prompt !== undefined) {
      const t = clampStr(patch.prompt, MAX_PROMPT);
      if (t) s.prompt = t;
    }
    if (patch.enabled !== undefined) s.enabled = !!patch.enabled;
    if (patch.pinned !== undefined) {
      if (patch.pinned) s.pinned = true;
      else delete s.pinned;
    }
    s.updatedAt = Date.now();
    // 仅当「内容字段」（名称/分类/说明/指令）真有变化时，把旧版收进备份区＝手动编辑前的版本（§8.7-8.8 可回滚）。
    // 纯启停/置顶切换、或内容一字未改的空保存，都不产生版本，避免时间线被无意义记录淹没。
    const contentChanged =
      prev.name !== s.name ||
      prev.prompt !== s.prompt ||
      (prev.category || '') !== (s.category || '') ||
      (prev.description || '') !== (s.description || '') ||
      (prev.triggers || '') !== (s.triggers || '') ||
      (prev.examples || '') !== (s.examples || '') ||
      (prev.knowledge || '') !== (s.knowledge || '') ||
      (prev.templates || '') !== (s.templates || '') ||
      (prev.capabilities || []).join('|') !== (s.capabilities || []).join('|') ||
      (prev.steps || []).join('\n') !== (s.steps || []).join('\n');
    if (contentChanged) pushBackup(u, prev, origin, s.updatedAt, s);
    this.save(d);
    return s;
  }

  setEnabled(username: string, id: string, enabled: boolean): Skill | null {
    return this.update(username, id, { enabled });
  }

  /** 置顶/取消置顶（05 篇模块6"置顶"）。 */
  setPinned(username: string, id: string, pinned: boolean): Skill | null {
    return this.update(username, id, { pinned });
  }

  /** 读本角色「一键否决」自动推荐的技能 id 列表（FR2 line187），已过滤掉不存在的技能 id。 */
  getMutedSkillIds(username: string): string[] {
    const u = this.load().users[username];
    if (!u) return [];
    const ids = new Set(u.list.map((s) => s.id));
    return (Array.isArray(u.mutedSkillIds) ? u.mutedSkillIds : []).filter((x) => ids.has(x));
  }

  /**
   * 一键否决 / 撤销（FR2 line187「用户一键否决」+ line188「任何自动动作都给撤销」）：把某技能加入/移出本角色的「不自动推荐」名单。
   * 否决＝该技能既不再自动推荐(recall)、也不再自动注入上下文(renderBlock)，但仍在技能列表、可手动点选；撤销(muted=false)即恢复自动。
   * 技能不存在 → 返回 null（路由据此回 404）。幂等：重复否决/撤销不报错。**不**碰 updatedAt（否决不是"改技能内容"）、不产版本。
   */
  setSkillMuted(username: string, id: string, muted: boolean): Skill | null {
    const d = this.load();
    const u = d.users[username];
    const s = u?.list.find((x) => x.id === id);
    if (!s || !u) return null;
    const set = mutedSetOf(u);
    if (muted) set.add(id);
    else set.delete(id);
    u.mutedSkillIds = [...set];
    this.save(d);
    return s;
  }

  // ===== 错例考题（FR5/US3 line149「错例存成考题防再犯」/ 开发文档 §五 line365「不该用乱用」/ line221「受控考题回归验证」）=====
  /** 列出本角色的全部错例考题（最近在前；新增时 unshift 保证）。 */
  listExamCases(username: string): SkillExamCase[] {
    return [...(this.load().users[username]?.examCases || [])];
  }
  /**
   * 新增一道错例考题（记下"这句话不该自动触发任何技能"）。空话 → null（路由据此回 400）。
   * 幂等：同一句话只记一条（已存在就回那条、不重复堆）。最多留 MAX_EXAM_CASES 道，超了丢最老的。**不**碰技能本体/版本/updatedAt。
   */
  addExamCase(username: string, text: string): SkillExamCase | null {
    const t = clampStr(text, MAX_EXAM_TEXT);
    if (!t) return null;
    const d = this.load();
    const u = (d.users[username] ||= empty());
    u.examCases ||= [];
    const exist = u.examCases.find((c) => c.text === t);
    if (exist) return exist; // 幂等：同一句话不重复记
    const c: SkillExamCase = { id: newId(), text: t, createdAt: Date.now() };
    u.examCases.unshift(c);
    if (u.examCases.length > MAX_EXAM_CASES) u.examCases = u.examCases.slice(0, MAX_EXAM_CASES);
    this.save(d);
    return c;
  }
  /** 删除一道错例考题，回剩余清单（幂等：不存在也不报错）。 */
  delExamCase(username: string, id: string): SkillExamCase[] {
    const d = this.load();
    const u = d.users[username];
    if (u?.examCases?.length) {
      const next = u.examCases.filter((c) => c.id !== id);
      if (next.length !== u.examCases.length) {
        u.examCases = next;
        this.save(d);
      }
    }
    return [...(d.users[username]?.examCases || [])];
  }
  /**
   * 回归自检：在**当前召回口径**（autoTriggered，与对话里真注入、与「试触发」完全同一套）下逐句重跑全部错例考题，
   * 看每句还会不会触发技能——pass＝当前确实不触发任何技能（没回潮）；没过则 hitSkillNames 列出现在会误触发哪些技能。
   * ★复用 autoTriggered 同一口径：考题"过没过"＝"对话里会不会真乱触发"，绝不前端/此处另写一套判定（同一逻辑只留一处）。
   * ★按本角色「技能匹配方式」逐句算 override（关键词法 override=null 即原同步路径）——于是「准确度」考的就是**当前选定方式**的真实表现：
   *   用户切到向量/对话模型法后，回归自检直接量出"换了方式后误触发减没减"。对话模型法逐句各一次模型往返、会慢，但这是用户显式触发的诊断、慢可接受、且正是要量它。
   */
  async runExamCases(username: string): Promise<{ results: SkillExamCaseResult[]; passN: number; failN: number }> {
    const cases = this.listExamCases(username);
    let passN = 0;
    let failN = 0;
    const results: SkillExamCaseResult[] = [];
    for (const c of cases) {
      const override = await this.computeOverride(username, c.text);
      const hits = this.autoTriggered(username, c.text, override);
      const hitSkillNames = hits.map((h) => h.s.name);
      const pass = hits.length === 0;
      if (pass) passN += 1;
      else failN += 1;
      results.push({ ...c, pass, hitSkillNames });
    }
    return { results, passN, failN };
  }

  /**
   * 一键回退到「旧版纯指令行为」/ 恢复新版能力（FR11 line185「可一键回退到旧版技能行为」）：把某技能置为 / 取消「回退」态。
   * 回退＝被召回/点选时只注入入口层指令、能力·知识·模板三层暂不注入（旧层正文零损失保留，见 renderSkillLines 单点收口）；
   * 取消即恢复六层能力包行为。技能不存在 → 返回 null（路由据此回 404）。幂等：重复回退/恢复不报错。
   * **不**碰 updatedAt（回退是行为开关、不是改内容）、**不**产版本。设回 false 时删字段，存储不留 legacy:false 冗余。
   */
  setLegacy(username: string, id: string, legacy: boolean): Skill | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    if (legacy) s.legacy = true;
    else delete s.legacy;
    this.save(d);
    return s;
  }

  /** 记一次使用（05 篇模块6"技能用量统计"）：useCount +1、更新 lastUsedAt。不动 updatedAt（使用不算"修改"）。 */
  recordUse(username: string, id: string): Skill | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    s.useCount = (s.useCount || 0) + 1;
    s.lastUsedAt = Date.now();
    this.save(d);
    return s;
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((s) => s.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    // 摸全链：删技能时顺手把它从「一键否决」名单清掉，不留悬空 id。
    if (u.mutedSkillIds?.length) u.mutedSkillIds = u.mutedSkillIds.filter((x) => x !== id);
    this.save(d);
    return true;
  }

  /** 把若干技能打成固定格式技能包（剥离 id/时间/用量，只留可复用本体）。exportAll / exportMany 共用此处，口径绝对一致。 */
  /** 一键批量导出（委托 package 族·薄包装）。 */
  exportAll(username: string): SkillsPackage {
    return exportAllSkills(this.load().users[username] || empty());
  }

  /** 选择性导出（FR9 §11.3·委托 package 族）。 */
  exportMany(username: string, ids: string[]): SkillsPackage {
    return exportManySkills(this.load().users[username] || empty(), ids);
  }

  /** 导入预扫描（dry-run·只读·委托 package 族）。 */
  previewImport(username: string, items: unknown): SkillImportPreview {
    return previewImportItems(this.load().users[username] || empty(), items);
  }

  /** §11.4 统一导入管道（委托 package 族；库改动在此收口保存）。 */
  importWithResolution(
    username: string,
    items: unknown,
    resolution?: SkillImportResolution,
    originForOverwrite: SkillBackupOrigin = 'import-overwrite',
  ): SkillImportDetail {
    const d = this.load();
    const u = (d.users[username] ||= empty());
    const { res, changed } = importWithResolutionInto(u, username, items, resolution, originForOverwrite);
    if (changed) this.save(d);
    return res;
  }

  /** 一键批量导入（向后兼容封装·默认「都留」）。 */
  importMany(username: string, items: unknown): SkillImportResult {
    const r = this.importWithResolution(username, items, { default: 'keep' });
    return { imported: r.added + r.kept, skippedDup: r.identicalSkipped, skippedInvalid: r.invalid };
  }

  /** 一键把某技能复制给同一用户的另一个角色（FR10 §12.2·走统一导入管道 origin='role-copy'）。 */
  copySkill(
    fromKey: string,
    skillId: string,
    toKey: string,
    resolution?: SkillImportResolution,
  ): SkillImportDetail | null {
    const src = this.get(fromKey, skillId);
    if (!src) return null;
    return this.importWithResolution(toKey, [buildSkillCopyItem(src)], resolution, 'role-copy');
  }

  /** 管理员·跨用户批量下发（FR10 §12.3·走统一导入管道 origin='admin-dispatch'）。 */
  copySkills(
    fromKey: string,
    skillIds: string[],
    toKey: string,
    resolution?: SkillImportResolution,
  ): SkillImportDetail {
    const d = this.load();
    const u = (d.users[toKey] ||= empty());
    const { res, changed } = dispatchSkills(u, toKey, (id) => this.get(fromKey, id), Array.isArray(skillIds) ? skillIds : [], resolution);
    if (changed) this.save(d);
    return res;
  }

  /** 管理员·技能档案整套克隆（＝ copySkills 取源工作区全部技能）。 */
  cloneProfile(fromKey: string, toKey: string, resolution?: SkillImportResolution): SkillImportDetail {
    const ids = this.list(fromKey).skills.map((s) => s.id);
    return this.copySkills(fromKey, ids, toKey, resolution);
  }

  /** 列出该用户的覆盖备份（FR9 §11.4 备份区），按备份时间倒序（最近被覆盖的在最前）。 */
  listBackups(username: string): { backups: SkillBackup[] } {
    const u = this.load().users[username] || empty();
    const backups = [...(u.backups || [])].sort((a, b) => b.backedUpAt - a.backedUpAt);
    return { backups };
  }

  /**
   * 取技能清单 / manifest（FR1 §三「每个技能带一份清单」）：派生该技能的自描述（身份/触发/能力类型六层/资源/版本/形态）。
   * 只读派生、**不改存储**；技能不存在→null。版本信息取自该技能在备份时间线里的历史版本（按 skillId 命中）。
   */
  manifest(username: string, id: string): SkillManifest | null {
    const s = this.get(username, id);
    if (!s) return null;
    const mine = this.listBackups(username).backups.filter((b) => b.skillId === id);
    return buildSkillManifest(s, mine);
  }

  /**
   * 取技能复盘报告（FR5 §八「复盘」）：把该技能的真实用量 + 自动命中记录 + 六层承载摊开，给出健康结论/诊断/改进方向。
   * 只读派生、**不改存储**；技能不存在→null。审计与技能同按 workspaceKey 取（routes 两处都传 a.workspaceKey，口径一致）；
   * muted 取自本工作区「否决自动触发」名单（解释"为什么没被自动用上"）。本期只给确定性诊断与方向，自动改写为后续里程碑（诚实边界）。
   */
  review(username: string, id: string): SkillReview | null {
    const s = this.get(username, id);
    if (!s) return null;
    const u = this.load().users[username];
    const muted = !!(u && Array.isArray(u.mutedSkillIds) && u.mutedSkillIds.includes(id));
    return buildSkillReview(s, this.audit.list(username), { muted });
  }

  /**
   * 生成"自我进化"提案（FR5 确认闸·**预览·只读不改**）：取本技能 + 本工作区错例考题 + 自动触发策略 + 是否被否决，
   * 交给纯函数 proposeSkillEvolution 算出"该删哪些触发词 + 复验前后误命中数"。技能不存在→null（路由据此 404）。
   * ★只生成提案、绝不落库——真正生效必须经 applyEvolution（你点确认）这道闸（Q1「改进须你点确认才生效」）。
   */
  proposeEvolution(username: string, id: string): SkillEvolutionProposal | null {
    const s = this.get(username, id);
    if (!s) return null;
    const u = this.load().users[username];
    const muted = !!(u && Array.isArray(u.mutedSkillIds) && u.mutedSkillIds.includes(id));
    const examTexts = (u?.examCases || []).map((c) => c.text);
    return proposeSkillEvolution(s, examTexts, this.getAutoTriggerPolicy(username), muted);
  }

  /**
   * 应用"自我进化"提案（FR5 确认闸·**确认即生效**）：**服务端重算**提案（不信任前端回传——单一事实来源、防被改），
   * 若有可应用的改进则把新触发词就地设为当前生效，并把旧版收进版本时间线（origin='evolve'·可回滚）。
   * 返回 { ok, applied, skill?, proposal }：applied=false＝重算后已无可应用的改进（技能/考题可能在预览后变了），如实回执、绝不空写版本。
   * 技能不存在→null（路由据此 404）。★只动 triggers——绝不碰技能名/说明/指令/知识/模板等"本体"（与提案承诺一致）。
   */
  applyEvolution(username: string, id: string): { ok: true; applied: boolean; skill?: Skill; proposal: SkillEvolutionProposal } | null {
    const d = this.load();
    const u = d.users[username];
    const s = u?.list.find((x) => x.id === id);
    if (!s || !u) return null;
    const muted = !!(Array.isArray(u.mutedSkillIds) && u.mutedSkillIds.includes(id));
    const examTexts = (u.examCases || []).map((c) => c.text);
    const proposal = proposeSkillEvolution(s, examTexts, this.getAutoTriggerPolicy(username), muted);
    if (!proposal.actionable) return { ok: true, applied: false, proposal };
    // 真有改进：先留旧版（origin='evolve'＝自我进化前的版本·可回滚），再就地把新触发词设为当前生效（只动 triggers）。
    const prev: Skill = { ...s };
    const now = Date.now();
    s.triggers = proposal.nextTriggers || undefined;
    s.updatedAt = now;
    pushBackup(u, prev, 'evolve', now, s); // next＝改后的 s，summarizeChange→summarizeTriggerChange 据此点名「删除触发词「…」」（自我进化只删过宽/脏触发词，时间线一眼看清删了哪条）
    this.save(d);
    return { ok: true, applied: true, skill: s, proposal };
  }

  /**
   * 从备份恢复（FR9 §11.4「覆盖可回滚」）：把某条备份**新建为一个技能**（不强占旧 id、不覆盖现有同名），浮到最前。
   * 恢复＝把旧版救回来当一个新技能用，用户可再自行处理与现版的关系（更稳妥、绝不二次覆盖丢数据）。备份本身保留（可重复恢复）。
   */
  restoreBackup(username: string, backupId: string): Skill | null {
    const d = this.load();
    const u = d.users[username];
    const b = u?.backups?.find((x) => x.id === backupId);
    if (!u || !b) return null;
    const now = Date.now();
    const s: Skill = {
      id: newId(),
      name: b.name,
      ...(b.category ? { category: b.category } : {}),
      ...(b.description ? { description: b.description } : {}),
      ...(b.triggers ? { triggers: b.triggers } : {}),
      ...(b.examples ? { examples: b.examples } : {}),
      ...(b.knowledge ? { knowledge: b.knowledge } : {}),
      ...(b.templates ? { templates: b.templates } : {}),
      ...(b.capabilities?.length ? { capabilities: b.capabilities } : {}),
      ...(b.steps?.length ? { steps: b.steps } : {}),
      prompt: b.prompt,
      enabled: b.enabled,
      ...(b.pinned ? { pinned: true } : {}),
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(s);
    this.save(d);
    return s;
  }

  /**
   * 回到这个版本（FR5 §8.8「一键回滚·可逆·不丢」）：把某条备份的内容**就地设回当前生效**（改回原技能本体、保留 id/createdAt），
   * 这与 restoreBackup（恢复成一个**新技能**）是两种不同语义——回滚是"让这版重新当家"，恢复是"另存一份副本"。
   * 关键承诺：
   *   ① 当前版不丢：回滚前先把"此刻的当前版"存进备份区（origin='rollback'＝回滚前的版本），它仍留在时间线上；
   *   ② 回滚可逆：因①，回滚后时间线多出"回滚前的版本"，再点它一次即可回退到回滚前——任何版本都不丢（§8.8 line 253）；
   *   ③ 目标备份保留：被回滚到的那条备份**不消耗**，可重复回滚；
   *   ④ 技能已删的退化：目标技能已被删除（无"当前本体"可就地设回）时，退化为 restoreBackup（恢复成新技能，绝不丢这版内容）。
   * 返回 { skill, recoveredAsNew }：recoveredAsNew=true 表示走了④退化分支（救成新技能）。找不到备份 → null（路由据此回 404）。
   */
  rollbackToBackup(username: string, backupId: string): { skill: Skill; recoveredAsNew: boolean } | null {
    const d = this.load();
    const u = d.users[username];
    const b = u?.backups?.find((x) => x.id === backupId);
    if (!u || !b) return null;
    const cur = u.list.find((x) => x.id === b.skillId);
    // ④ 目标技能已删除：没有当前本体可就地设回 → 退化为恢复成新技能（绝不丢这版内容）。
    if (!cur) {
      const s = this.restoreBackup(username, backupId);
      return s ? { skill: s, recoveredAsNew: true } : null;
    }
    const now = Date.now();
    // ① 先把"此刻的当前版"存进备份区（origin='rollback'），当前版不丢、仍留时间线；next＝即将设回的旧版内容，用于算「一句话改动」。
    pushBackup(u, cur, 'rollback', now, {
      name: b.name,
      ...(b.category ? { category: b.category } : {}),
      ...(b.description ? { description: b.description } : {}),
      ...(b.triggers ? { triggers: b.triggers } : {}),
      ...(b.examples ? { examples: b.examples } : {}),
      ...(b.knowledge ? { knowledge: b.knowledge } : {}),
      ...(b.templates ? { templates: b.templates } : {}),
      ...(b.capabilities?.length ? { capabilities: b.capabilities } : {}),
      ...(b.steps?.length ? { steps: b.steps } : {}),
      prompt: b.prompt,
    });
    // ② 就地把目标备份内容设为当前生效（保留 id/createdAt、刷新 updatedAt）。
    cur.name = b.name;
    cur.category = b.category || undefined;
    cur.description = b.description || undefined;
    cur.triggers = b.triggers || undefined;
    cur.examples = b.examples || undefined;
    cur.knowledge = b.knowledge || undefined;
    cur.templates = b.templates || undefined;
    if (b.capabilities?.length) cur.capabilities = b.capabilities; else delete cur.capabilities;
    if (b.steps?.length) cur.steps = b.steps; else delete cur.steps;
    cur.prompt = b.prompt;
    cur.enabled = b.enabled;
    if (b.pinned) cur.pinned = true;
    else delete cur.pinned;
    cur.updatedAt = now;
    // ③ 目标备份 b 保留（不删），可重复回滚。新增了一版「回滚前的版本」，按用户清理策略维持不变量（收藏与当前版受保护）。
    applyRetention(u, username);
    this.save(d);
    return { skill: cur, recoveredAsNew: false };
  }

  /**
   * 版本对比（FR5 §8.8「与当前版并排看 changeSummary」/ Q5「用户怎么区分哪个版本是哪个」）：把两侧版本的内容字段逐项摊开并排对照。
   * 每侧 ref ＝ 'current:<skillId>'（当前在用版）或 一条备份 id（历史版本）——既支持「某历史版 ↔ 当前版」，也支持「任意两历史版」。
   * 只读派生、**不改存储**；任一侧解析不到（技能/备份已删）→ null（路由据此 404）。
   * 诚实/有界：长正文（指令/知识/模板）只回字数 + 开头预览，绝不把十万字知识全量回传（与召回式注入「不全量」同口径）；完整内容请用「回滚/恢复」取回。
   * 字段口径与 summarizeChange（一句话改动）完全一致——同一套内容字段、同一套人话标签，时间线"一句话"与对比"逐项"对得上。
   */
  compareVersions(username: string, aRef: string, bRef: string): SkillVersionCompare | null {
    const u = this.load().users[username];
    const resolve = (ref: string): { side: SkillVersionSide; content: SkillContent } | null => {
      if (typeof ref !== 'string' || !ref) return null;
      if (ref.startsWith('current:')) {
        const id = ref.slice('current:'.length);
        const s = u?.list.find((x) => x.id === id);
        if (!s) return null;
        return { side: { ref, kind: 'current', skillId: s.id, name: s.name, when: s.updatedAt }, content: s };
      }
      const b = u?.backups?.find((x) => x.id === ref);
      if (!b) return null;
      return {
        side: {
          ref,
          kind: 'backup',
          skillId: b.skillId,
          name: b.label || b.name,
          when: b.backedUpAt,
          ...(b.label ? { label: b.label } : {}),
          ...(b.origin ? { origin: b.origin } : {}),
          ...(b.reason ? { reason: b.reason } : {}),
          ...(b.changeSummary ? { changeSummary: b.changeSummary } : {}),
          ...(b.starred ? { starred: true } : {}),
        },
        content: b,
      };
    };
    const A = resolve(aRef);
    const B = resolve(bRef);
    if (!A || !B) return null;
    const { fields, changedCount } = diffSkillVersions(A.content, B.content);
    return { a: A.side, b: B.side, fields, changedCount };
  }

  /** 删除一条覆盖备份（用户确认不再需要这个旧版时）。 */
  removeBackup(username: string, backupId: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u?.backups) return false;
    const i = u.backups.findIndex((x) => x.id === backupId);
    if (i < 0) return false;
    u.backups.splice(i, 1);
    this.save(d);
    return true;
  }

  /**
   * 收藏/取消收藏一条备份（FR5 §8.9「收藏保护」）：收藏＝标为基准/稳定版，默认不参与「一键清理」、也不被软上限自动淘汰。
   * 返回更新后的该条备份（找不到返回 null）。
   */
  setBackupStarred(username: string, backupId: string, starred: boolean): SkillBackup | null {
    const d = this.load();
    const u = d.users[username];
    const b = u?.backups?.find((x) => x.id === backupId);
    if (!u || !b) return null;
    if (starred) b.starred = true;
    else delete b.starred;
    this.save(d);
    return b;
  }

  /**
   * 给某条备份「改名 / 清除自定义名」（FR5 §8.7 label「用户可改名」）：把某版起成好认的名字（如「稳定版」「改对表格那版」）。
   * label 去空白后裁到 MAX_NAME；传空串＝清除自定义名（前端回落按技能名 / 来源显示）。返回更新后的该条备份（找不到返回 null）。
   * 只动用户自定义名，绝不碰备份本体（旧版内容不可变），与「真删/收藏」一样属用户掌控、不擅自写入。
   */
  setBackupLabel(username: string, backupId: string, label: string): SkillBackup | null {
    const d = this.load();
    const u = d.users[username];
    const b = u?.backups?.find((x) => x.id === backupId);
    if (!u || !b) return null;
    const v = clampStr(label, MAX_NAME);
    if (v) b.label = v;
    else delete b.label;
    this.save(d);
    return b;
  }

  /**
   * 批量删除备份（FR5 §8.9「手动删除·多选/全选」）：按 id 一次性删除多条，**真删不进回收站**。
   * 收藏的备份也可被显式选中删除（§8.9「用户仍可单独手动删除收藏」）——这里是用户主动勾选，尊重其选择。
   * 返回真正删掉的条数 + 删后最新列表（倒序）。
   */
  removeBackups(username: string, ids: string[]): { removed: number; backups: SkillBackup[] } {
    const d = this.load();
    const u = d.users[username];
    if (!u?.backups || !ids.length) return { removed: 0, backups: this.listBackups(username).backups };
    const want = new Set(ids);
    const before = u.backups.length;
    u.backups = u.backups.filter((b) => !want.has(b.id));
    const removed = before - u.backups.length;
    if (removed > 0) this.save(d);
    return { removed, backups: this.listBackups(username).backups };
  }

  /**
   * 一键清理·预览（FR5 §8.9「一键清理」dry-run）：算出"只保留最近 N 版 ＋ 我收藏的"之后**将被删除的清单**，绝不改库。
   * keepN＝按备份时间倒序保留的非收藏条数（< 0 视作 0；收藏的恒保留、不计入 N 名额）。
   * 返回将删清单（倒序）、删除条数、约释放字节、清理后将剩条数——供前端列给用户过目确认。
   */
  previewBackupCleanup(
    username: string,
    keepN: number,
  ): { toDelete: SkillBackup[]; deleteCount: number; freedApprox: number; keepCount: number; total: number } {
    const all = this.listBackups(username).backups; // 已倒序（最近在前）
    const keep = Math.max(0, Math.floor(Number(keepN) || 0));
    const toDelete: SkillBackup[] = [];
    let kept = 0;
    for (const b of all) {
      if (b.starred) continue; // 收藏恒保留、不占名额
      if (kept < keep) { kept++; continue; } // 最近 N 条非收藏保留
      toDelete.push(b); // 其余非收藏 → 待删
    }
    const freedApprox = toDelete.reduce((sum, b) => sum + backupBytes(b), 0);
    return {
      toDelete,
      deleteCount: toDelete.length,
      freedApprox,
      keepCount: all.length - toDelete.length,
      total: all.length,
    };
  }

  /**
   * 一键清理·执行（FR5 §8.9「确认后真删、释放空间」）：保留"最近 N 版非收藏 ＋ 全部收藏"，其余**物理删除**（不进回收站、不留软删副本）。
   * 与 previewBackupCleanup 同口径（先算待删、再真删），返回真删条数、约释放字节、清理后最新列表。
   */
  cleanupBackups(
    username: string,
    keepN: number,
  ): { removed: number; freedApprox: number; backups: SkillBackup[] } {
    const { toDelete, freedApprox } = this.previewBackupCleanup(username, keepN);
    if (!toDelete.length) return { removed: 0, freedApprox: 0, backups: this.listBackups(username).backups };
    const del = new Set(toDelete.map((b) => b.id));
    const d = this.load();
    const u = d.users[username];
    if (!u?.backups) return { removed: 0, freedApprox: 0, backups: [] };
    const before = u.backups.length;
    u.backups = u.backups.filter((b) => !del.has(b.id));
    const removed = before - u.backups.length;
    if (removed > 0) this.save(d);
    return { removed, freedApprox, backups: this.listBackups(username).backups };
  }

  /** 读该用户的备份区自动清理策略（FR5 §8.9，默认关）。未设过 → 返回默认 { enabled:false, keepN:20 }。 */
  getRetentionPolicy(username: string): SkillRetentionPolicy {
    const p = this.load().users[username]?.retentionPolicy;
    return p ? { enabled: !!p.enabled, keepN: Math.max(0, Math.floor(p.keepN || 0)) } : { ...DEFAULT_RETENTION };
  }

  /**
   * 设置备份区自动清理策略（FR5 §8.9）：enabled/keepN 可分别更新（不传沿用旧值）；keepN 归一到 [0, MAX_BACKUPS]。
   * 开启或收紧后**立即对现存备份执行一次**（只删非收藏、留最近 keepN 个；当前在用本体不在备份区故天然受保护），
   * 返回归一后的策略 + 本次因策略真删的条数/约释放字节 + 清理后最新备份列表。
   */
  setRetentionPolicy(
    username: string,
    patch: { enabled?: boolean; keepN?: number },
  ): { policy: SkillRetentionPolicy; removed: number; freed: number; backups: SkillBackup[] } {
    const d = this.load();
    const u = (d.users[username] ||= empty());
    const cur = u.retentionPolicy || { ...DEFAULT_RETENTION };
    const enabled = patch.enabled === undefined ? cur.enabled : !!patch.enabled;
    let keepN = patch.keepN === undefined ? cur.keepN : Math.floor(Number(patch.keepN));
    if (!Number.isFinite(keepN) || keepN < 0) keepN = 0;
    if (keepN > MAX_BACKUPS) keepN = MAX_BACKUPS;
    u.retentionPolicy = { enabled, keepN };
    // 开启/收紧策略即刻对现有积压执行一次（applyRetention 内部仅在 enabled 时动手、且只删非收藏）。
    const ret = applyRetention(u, username);
    this.save(d);
    return { policy: { enabled, keepN }, removed: ret.removed, freed: ret.freed, backups: this.listBackups(username).backups };
  }

  /** 读本角色的自动触发策略（FR2，出厂默认开·严格·对话大模型·用户2026-07-08）。未设过 → 默认 { enabled:true, minScore:6, method:'llm' }（含新建用户）；存过的 minScore 归一到 [1, 上限]、method 归一到三档。 */
  getAutoTriggerPolicy(username: string): SkillAutoTriggerPolicy {
    const p = this.load().users[username]?.autoTriggerPolicy;
    if (!p) return { ...DEFAULT_AUTOTRIGGER };
    let minScore = Math.floor(Number(p.minScore));
    if (!Number.isFinite(minScore) || minScore < 1) minScore = 1;
    if (minScore > MAX_AUTOTRIGGER_SCORE) minScore = MAX_AUTOTRIGGER_SCORE;
    return { enabled: !!p.enabled, minScore, method: normalizeMatchMethod(p.method) };
  }

  /**
   * 设本角色的自动触发策略（FR2「可控」）：enabled / minScore / method 可分别更新（不传沿用旧值）；minScore 归一到 [1, MAX_AUTOTRIGGER_SCORE]、method 归一到三档（脏值回落 'keyword'）。
   * 纯配置写入（不像 retention 会顺手删数据）：返回归一后的最新策略。
   */
  setAutoTriggerPolicy(username: string, patch: { enabled?: boolean; minScore?: number; method?: SkillMatchMethod }): SkillAutoTriggerPolicy {
    const d = this.load();
    const u = (d.users[username] ||= empty());
    const cur = this.getAutoTriggerPolicy(username); // 走归一读：cur.method 已是合法三档之一
    const enabled = patch.enabled === undefined ? cur.enabled : !!patch.enabled;
    let minScore = patch.minScore === undefined ? cur.minScore : Math.floor(Number(patch.minScore));
    if (!Number.isFinite(minScore) || minScore < 1) minScore = 1;
    if (minScore > MAX_AUTOTRIGGER_SCORE) minScore = MAX_AUTOTRIGGER_SCORE;
    const method = patch.method === undefined ? cur.method : normalizeMatchMethod(patch.method);
    u.autoTriggerPolicy = { enabled, minScore, method };
    this.save(d);
    return { enabled, minScore, method };
  }

  /**
   * 记一条「本轮自动应用了这些技能」（FR2 可审计）：透传给独立的审计存储（skill-audit.json）。
   * skills 为空 → 不记；query/reason 内部截断（隐私）；尽力而为、绝不抛回对话主流程。
   * **入参就用 recall(onlyMatched) 算出的 appliedSkills**——审计里的"自动调用了什么"与真注入、与网页可见小标识完全同一批。
   */
  recordAudit(
    workspaceKey: string,
    query: string,
    skills: Array<{ name?: string; confidence?: string; reason?: string }>,
    meta?: { convId?: unknown; assistantAt?: unknown }, // 成效账钥匙（2026-09-21）：与会话里那条助手回复的 👍/👎 对账
  ): void {
    this.audit.record(workspaceKey, query, skills, meta);
  }

  /** 列出某工作区的「自动调用记录」（最新在前；limit>0 时只回前 limit 条）。供技能面板「自动调用记录」回看。 */
  listAudit(workspaceKey: string, limit?: number): SkillAuditEntry[] {
    return this.audit.list(workspaceKey, limit);
  }

  /**
   * 列出当前应主动提议的「工作流合并提议」（FR6 US4）：从审计记录里挖「同一组技能常被自动一起用」的组合。
   *  - 已被用户**采纳/忽略**过的组合（workflowHandled）不再提议（主动·不打扰）。
   *  - 只提议「现在还合得起来」的（组合里至少 2 个技能当前仍存在）。
   *  - 纯读：load 当前技能名集合 + 取审计条目，交给纯函数 mineWorkflows，绝不写盘、绝不碰对话热路径。
   */
  workflowSuggestions(workspaceKey: string): WorkflowSuggestion[] {
    const u = this.load().users[workspaceKey];
    if (!u) return [];
    const handled = new Set(Array.isArray(u.workflowHandled) ? u.workflowHandled : []);
    const existingNames = new Set(u.list.map((s) => s.name));
    const entries = this.audit.list(workspaceKey);
    return mineWorkflows(entries, handled, existingNames);
  }

  /**
   * 忽略一条工作流提议（FR6 US4「一键忽略」）：把组合键记进 workflowHandled，之后绝不再就同一组合重复提议。
   * 幂等：已记过返回 true；空键返回 false。
   */
  dismissWorkflow(workspaceKey: string, key: string): boolean {
    const k = (typeof key === 'string' ? key : '').trim();
    if (!k) return false;
    const d = this.load();
    const u = (d.users[workspaceKey] ||= empty());
    const set = new Set(Array.isArray(u.workflowHandled) ? u.workflowHandled : []);
    if (set.has(k)) return true;
    set.add(k);
    u.workflowHandled = [...set];
    this.save(d);
    return true;
  }

  /**
   * 采纳一条工作流提议（FR6 US4「一键采纳·合并成一个技能」）：
   *  - 据组合键解析出当前仍存在的成员技能（不足 2 个 → 合不起来，返回 null）。
   *  - 用 mergeSkillsInput 把六层逐层并成一个新技能的输入，落库（走 create 统一 clamp/版本基线）。
   *  - 同时把该组合记进 workflowHandled（采纳即处理过、不再重复提议）。
   *  - 先存 handled 再 create：create 会重新 load、看得到 handled 改动，绝不互相覆盖。
   */
  adoptWorkflow(workspaceKey: string, key: string): Skill | null {
    const k = (typeof key === 'string' ? key : '').trim();
    if (!k) return null;
    const d = this.load();
    const u = d.users[workspaceKey];
    if (!u) return null;
    const names = k.split(COMBO_SEP);
    const byName = new Map(u.list.map((s) => [s.name, s] as const));
    const members = names.map((n) => byName.get(n)).filter((s): s is Skill => !!s);
    if (members.length < 2) return null; // 组合里现存技能不足两个，合不起来（可能已删/改名）
    const merged = mergeSkillsInput(members);
    const set = new Set(Array.isArray(u.workflowHandled) ? u.workflowHandled : []);
    set.add(k);
    u.workflowHandled = [...set];
    this.save(d);
    return this.create(workspaceKey, merged);
  }
}
