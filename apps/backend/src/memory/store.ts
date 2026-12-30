import { MemoryExtractions } from './extractions.js';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../core/safe-store.js';
import { VectorFileCache } from '../core/vector-file-cache.js'; // 记忆条目向量落盘（首响提速②·2026-09-21）

// 品牌风格族已拆到 ./brandstyle.ts（2026-08-23·数据面纯函数）；这里再导出全家（消费方 import 路径不变）+ 本地引类要用的。
import { normalizeBrandStyle, mergeBrandStyle, brandStyleSig, seedDefaultBrandStyle, type BrandStyle, type BrandLogo } from './brandstyle.js';
import { normalizeDocFormat, mergeDocFormat, DOC_FORMAT_DEFAULTS, type DocFormat } from './docformat.js';
import { normalizePptFormat, mergePptFormat, PPT_FORMAT_DEFAULTS, type PptFormat } from './pptformat.js';
import { VideoFormatStore, type VideoFormat } from './video-store.js';
import { AnimationFormatStore, type AnimationFormat } from './animation-format.js';
export {
  MAX_BRAND_LOGO_BYTES, normalizeBrandStyle, isTransparentPng, brandLogoWarning,
  type WatermarkPosition, type SourceWatermark, type BrandLogo, type BrandStyle,
} from './brandstyle.js';
// 交付偏好族已拆到 ./delivery-pref.ts（T127·纯函数）：格式/位置枚举与缺省推断、「哪条才是默认成文件那条」判别、摘取与注入行唯一渲染处。
import { normDeliveryFormat, normDeliveryLocation, isDeliveryFilePref, splitDelivery, renderDeliveryLine, type DeliveryFormat, type DeliveryLocation } from './delivery-pref.js';
import { normText, dupDirection, overwritesText, type DupDirection } from './dup-merge.js';
import { archiveOverflow, type ArchivedEntry, type ArchiveReason } from './archive.js'; // 记忆满了归档不淘汰（2026-09-21·纯数据操作族）
import { cosineSim, minMaxNorm } from '../core/vector-math.js';
import { tokenize, coverage, keywordMatcher, type KeywordMatcher } from './text-match.js'; // 分词 + 覆盖率（2026-09-15 拆出·与「改口」认定共用一处）
import { correctionVerdict, liveItems, markSuperseded } from './correction.js'; // 记忆「改口」认定（2026-09-15 拆出的纯函数族）
// 时效 / 情境（2026-09-21·用户「不能张冠李戴」）：长期 / 一事一议 / 有时限 三类的写端归一、召回门禁、标签、旧条目确定性分类——纯函数族
import { admissible, normalizeValidityFields, validityLabel, validityStamp, validityNote, spanToFields, applyValidityTo, resolveValidityChange, reclassifyList, parseValidUntil, SPAN_NOTE, type MemoryValidity, type RecallScope } from './validity.js';
export { parseValidUntil, type MemoryValidity, type RecallScope };
// T121·交付口径恒注入段的段首标记（真源在预算仲裁侧：写端渲、读端切，绝不两处各写一份字面）。
import { DELIVERY_PIN_HEADING } from '../context/budget.js';
import { pushFactSections, isRolePrinciple } from './principles.js'; // 出厂角色工作原则单列一段（2026-09-24 自检 P07）
import { withholdSensitive, type SensitiveScope } from './sensitive.js'; // 敏感记忆按需给（2026-09-25 自检 F-09·调用方开了 sensitive: 'gate' 才生效）
import { readJsonStrict } from '../storage/revision-store.js';
import type { ConflictResolution, ImportResolution } from '../core/import-resolution.js';
// 记忆二·换源缓存隔离（2026-07-06）：内置本地嵌入的签名（'local:<模型ID>'）。语义召回未配云端时的本地源、近义去重固定本地源
//   都用它当键前缀——与知识库/技能匹配同一把 resolveKbEmbedding 在「未配云端」时回落的本地 sig **完全一致**（缓存同源共享·DRY 单一真源）。
import { LOCAL_EMBED_SIG } from '../knowledge/embedder.js';

/** 本模块所在目录：用于定位随包只读的 `seed/` 资产（与 seeder.ts 同款两级解析，src/dist 两端一致）。 */

/**
 * 长期记忆存储（06 篇 §2.2）：按用户隔离，落盘到应用数据根。三类记忆齐备——事实(fact) / 偏好(preference) 两类**离散条目** +
 *   **用户画像(profile)** 一段**滚动摘要**（由"自我进化/复盘"持续更新，§2.7；区别于离散条目，是对"用户是谁、在做什么"的概览）。
 * 注入策略（§2.2 轮前预取）：**用户画像始终注入**（小而高价值）；事实/偏好按**相关度**择优注入——关键词命中 × 重要度（用户明示"记住"）× 时近 打分，
 *   取 Top-K 封顶，**绝不无脑全量塞入**（撑爆上下文、稀释重点）。不传当轮上下文时回落为"重要优先 + 时近"封顶。冲突即更新、超上限按"重要度+时近"
 *   把最旧最不重要的**归档**（2026-09-21 起不再淘汰·archive.ts）。角色体系落地后迁移到各角色目录(07 篇)；此处先用 app 数据根、按用户名归属。
 */
export type MemoryKind = 'fact' | 'preference';

/**
 * 记忆分类语义（记忆一·开发文档第三章一 / 第九章）：在「事实/偏好」两类**存储桶(kind)**之上，
 * 叠加一层**可选**语义标签，吸收参考产品「反馈/项目/参考」维度——
 *   feedback＝用户反馈/纠偏（常带「缘由+适用时机」三段式）；project＝项目/工作背景；reference＝参考资料指引；
 *   delivery＝交付口径（T121/T127·**跨会话**的「怎么交付」长期约定：一步一步做/要成品/有目录正文/不要 XX 说辞/
 *     以后长产出默认自动出文件成 Word 存桌面…）——这一类恒注入块首、预算再紧也不裁（见 assembleBlock）。
 * 旧条目无此字段 → 渲染与召回**逐字节按现状**（零回归）。改分类维度只动这一处枚举。
 */
export type MemoryCategory = 'feedback' | 'project' | 'reference' | 'delivery';

/**
 * 写记忆时可带的**可选**三段式增量（记忆一）：分类 + 缘由 + 适用时机。全部缺省即等同现状 add()。
 * 供后端各记忆事件消费方（jobs.ts / 各通道网关）透传引擎 remember 工具带来的分类信息，一处定义、全链复用。
 */
export interface MemoryExtra {
  category?: MemoryCategory;
  /** 缘由：「为什么这么做」，便于模型推理边界（反馈/项目类常用）。 */
  rationale?: string;
  /** 适用时机：「什么时候适用」，渲染成「在…时」可读句。 */
  appliesWhen?: string;
  /** 交付偏好（T127·仅 category='delivery' 的「默认成文件」那条）：默认做成哪种文件 / 默认存到哪。 */
  deliveryFormat?: DeliveryFormat;
  deliveryLocation?: DeliveryLocation;
  /** 时效（2026-09-21）：durable 长期 / situational 一事一议 / temporal 有时限。缺省＝长期（旧路·零回归）。 */
  validity?: unknown;
  /** 一事一议：记下它的那次对话 / 会话键（消费方补，如 conv:<id>）；长期条目也可带，只作「在哪儿学到的」备注。 */
  scopeId?: unknown;
  /** 一事一议：那件事的短名（客户 / 项目 / 事件），别的对话里再提到它就重新生效。 */
  topic?: unknown;
  /** 有时限：到期（时间戳 / 2026-09-26 / 「本周内」「下周五前」这类说法·写端解析，认不出绝不编）。 */
  validUntil?: unknown;
}

/**
 * 记忆二·召回方式（角色级开关）：
 *   keyword＝现状关键词打分召回（**默认**，逐字节零回归）；
 *   semantic＝本地固定嵌入向量召回（「换个说法」也能召回相关记忆）；
 *   hybrid＝关键词分与语义分各自归一后加权融合（兼顾字面命中与语义相近）。
 * 语义/融合**仅在注入 embed（本地固定嵌入 bge-small-zh-v1.5）时生效**；任何异常回退关键词，绝不连累主对话（失败兜底）。
 */
export type RecallMode = 'keyword' | 'semantic' | 'hybrid';

/** 校验/归一召回方式：只认三档，其余（脏数据/没存过/异常值）一律回落缺省 'hybrid'（2026-09-21 起默认融合：本机向量模型现成、零额度；
 *  有了时效门禁与相似度门槛，语义档不再把不相干的塞进来。与技能 normalizeMatchMethod 同款口径）。 */
export function normalizeRecallMode(v: unknown): RecallMode {
  return v === 'semantic' || v === 'keyword' ? v : 'hybrid';
}

/**
 * 记忆二·向量召回用的嵌入函数（**注入式**）：签名同 embedder.ts 的 embed（一批文本 → 一批 512 维归一向量）。
 * **只接受本地固定嵌入、与用户所选对话模型解耦**（鲁棒一）；store 本身不硬依赖 transformers 大依赖，
 * 由后端在装配处注入真 embedder，离线门禁用桩向量即可确定性验证融合/回退逻辑。
 */
export type MemoryEmbedFn = (texts: string[]) => Promise<Float32Array[]>;
export interface MemoryProvenance {
  items: Array<{ kind: 'profile' | 'fact' | 'preference'; ref: string; score: number; note?: string }>;
  truncated: boolean;
}
type TurnScope = { scopeId?: string } & SensitiveScope;
type RecallOptions = TurnScope & { mode?: RecallMode; embed?: MemoryEmbedFn; srcSig?: string; workspaceMode?: true };
type Ranked = { it: MemoryItem; score: number };

function usableVector(v: Float32Array | undefined, dimensions?: number): v is Float32Array {
  if (!v?.length || (dimensions && v.length !== dimensions)) return false;
  let nonzero = false;
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i])) return false;
    if (v[i] !== 0) nonzero = true;
  }
  return nonzero;
}


export interface MemoryItem {
  text: string;
  at: number;
  /** 重要度：用户明示"记住 X"/纠偏暴露的稳定偏好 → true，注入与淘汰时优先保留（§2.2）。 */
  imp?: boolean;
  /**
   * 自动记住（范式六·透明）：true＝这条是 **AI 在对话里自动记下的**（会话后台自动提取「记忆三b」，或模型在对话/外部通道里
   * 调 remember 工具主动记的），**而非用户在记忆面板里手动录入**。供面板把「AI 悄悄记的」与「我自己记的」一眼区分开——
   * 自动条目标蓝并备注「自动记住」，让用户可核对/删除（透明·可干预）。缺省/false＝手动录入或出厂/导入（零回归·不落盘）。
   * 一旦用户手动编辑或再次手动录入同一条 → 视为「用户接管」，清掉本标（变回「我记的」）。
   */
  auto?: boolean;
  /** 语义分类（记忆一·可选）：feedback/project/reference；缺省＝无分类、按现状渲染。 */
  category?: MemoryCategory;
  /** 三段式·缘由（记忆一·可选）：渲染成「因为…」。 */
  rationale?: string;
  /** 三段式·适用时机（记忆一·可选）：渲染成「在…时」。 */
  appliesWhen?: string;
  /** 交付偏好（T127·仅「默认成文件」那条 delivery 偏好）：默认做成哪种文件 / 默认存到哪。 */
  deliveryFormat?: DeliveryFormat;
  deliveryLocation?: DeliveryLocation;
  /** 已被更正（2026-09-15）：AI 认出「同一件事、关键事实变了」时新值照记，旧值留档不删、记下此刻——不再注入、不参与近义比对、淘汰最先让位；手动编辑或再记同一句即撤标（认定见 correction.ts）。 */
  supersededAt?: number;
  /** 时效（2026-09-21·validity.ts）：durable 长期 / situational 一事一议 / temporal 有时限；**没有＝长期**（旧条目零回归）。 */
  validity?: MemoryValidity;
  /** 一事一议：记下它的那次对话 / 会话键；长期条目也可带（只作备注，不参与门禁）。 */
  scopeId?: string;
  /** 一事一议：那件事的短名——别的对话里再提到它就重新生效。 */
  topic?: string;
  /** 有时限：到期时刻（ms）；过了就不再注入（面板可见、可恢复）。 */
  validUntil?: number;
}
/**
 * 记忆六·「已遗忘」墓碑（visible 已遗忘 态）：用户说「忘记 X」→ 确定性删掉的条目正文登记在此，
 * 供面板展示「已遗忘」列表、并让门禁可核验「说忘真忘」（删了才留碑，没删到不留）。仅记正文＋时刻，绝不再参与召回/注入。
 */
export interface ForgottenEntry {
  text: string;
  at: number;
}
interface UserMemory {
  facts: MemoryItem[];
  preferences: MemoryItem[];
  /** 用户画像：一段滚动更新的概览摘要（自我进化产物，§2.7）。 */
  profile?: string;
  /** 记忆二·召回方式（角色级·可选）：keyword / semantic / hybrid(默认·2026-09-21 起)；缺省即 hybrid；明确选了哪一档都落盘。 */
  recallMode?: RecallMode;
  /** 记忆六·「已遗忘」墓碑（可选·仅遗忘过才落盘）：真删掉的条目正文＋时刻，供可见「已遗忘」态展示。 */
  forgotten?: ForgottenEntry[];
  /** 归档（2026-09-21·archive.ts）：溢出 / 整并进别条 / 手动归档的条目——不注入不召回、面板可恢复可彻底删；仅归档过才落盘。 */
  archived?: ArchivedEntry[];
  /** 记忆三·会话后台自动提取开关（角色级·可选）：缺省＝开（2026-09-21 起默认开）；false＝用户明确关掉（显式落盘）。 */
  autoExtract?: boolean;
  /** 记忆三·上次自动提取的时刻（可选·仅开启并跑过才落盘）：按角色纯时间节流用，距上次不足 AUTO_EXTRACT_MIN_GAP_MS 一律跳过。 */
  extractAt?: number;
  /** 交付偏好「已提示过怎么取消」的时刻（T127）：置了就不再带·首次标记，从此不再唠叨（只提醒一次）。 */
  deliveryHintedAt?: number;
  /**
   * 品牌风格（模块E §7.1）：记忆下的单值子结构，按工作区键隔离。**仅在用户自定义过才落盘**——
   * 未设置时 getBrandStyle() 回落到出厂默认（seed/brand-style.json）；故"是否落盘"即"是否被定制"，
   * 决定导出时是否多吐一条 brand-style（与 line 38 预留口径一致）。
   */
  brandStyle?: BrandStyle;
  /**
   * 文档格式（2026-10-17）：记忆下的单值子结构，按工作区键隔离。**仅在用户改过才落盘**——
   * 未设置时 getDocFormat() 回落到出厂默认（与现有出稿版式对齐）；故「是否落盘」即「是否被定制」。
   */
  docFormat?: DocFormat;
  /** PPT 格式（2026-10-22）：两套风格 + 各自 LOGO + 默认风格。未设置 → 引擎照旧（自动挑深浅、用品牌风格 LOGO）。 */
  pptFormat?: PptFormat;
  /** 视频格式：画幅、帧率、封装、质量、默认 LOGO 与字幕样式；未设置 → 不启用。 */
  videoFormat?: VideoFormat;
  animationFormat?: AnimationFormat;
}
interface MemoryFile {
  users: Record<string, UserMemory>;
}

// —— 一键批量导出 / 导入（记忆包，模块D §6.3：从零新增四步，与技能/知识对齐）——
// 固定格式的记忆包＝单个 JSON 对象：可下载备份、迁移到别处或别的角色一键导入。
// items 覆盖三类记忆：事实(fact)/偏好(preference) 两类离散条目 + 用户画像(profile) 单值摘要。
// 导出剥离实例字段（时间戳 at），只留本体（kind/text/imp）；导入时离散条目重新生成 at、画像为单值。
// 【模块E 预留】品牌风格(brandStyle)亦存于记忆层、为单值，将于模块E 以同一套 kind 判别**增量并入** items（导出多吐一条、导入多认一条），不改本包结构。
export const MEMORY_PKG_KIND = 'owlagent-memory-package';
export const MEMORY_PKG_VERSION = 1;
/**
 * 记忆包条目的种类：fact/preference＝离散条目（可多条、带 imp）；profile＝用户画像（单值）；
 * brand-style＝品牌风格（单值，模块E §7.1；本体 JSON 序列化进 text，**不改本包结构**——line 38 预留口径）。
 */
export type MemoryPackKind = 'fact' | 'preference' | 'profile' | 'brand-style';
/** 单值记忆项在「冲突清单/逐项裁决」里的显示名（前端据此渲染、回传 perName 键）；离散条目（fact/preference）为追加式、永不冲突。 */
export const PROFILE_CONFLICT_NAME = '用户画像';
/** 品牌风格（单值）在冲突清单/逐项裁决里的显示名 + 选择性导出的 ref；与 profile 同为单值语义。 */
export const BRAND_STYLE_CONFLICT_NAME = '品牌风格';
export const BRAND_STYLE_REF = 'brand-style';
export interface MemoryPackItem {
  kind: MemoryPackKind;
  text: string;
  /** 重要度（仅 fact/preference）：导出留存、导入恢复。 */
  imp?: boolean;
  /** 记忆一·分类语义（仅 fact/preference·可选）：导出留存、导入恢复，绝不静默丢失（5f）。 */
  category?: MemoryCategory;
  rationale?: string;
  appliesWhen?: string;
  /** 交付偏好结构化字段（T127·仅 delivery）：随包导出/导入，绝不静默丢失（5f）。 */
  deliveryFormat?: DeliveryFormat;
  deliveryLocation?: DeliveryLocation;
  /** 时效 / 情境（2026-09-21）：随包导出/导入，绝不静默丢失（5f）。 */
  validity?: MemoryValidity;
  scopeId?: string;
  topic?: string;
  validUntil?: number;
  /** 归档条目（2026-09-21）：随包走、导入仍归档（原因随带）；缺省＝在册条目。 */
  archived?: ArchiveReason;
}
export interface MemoryPackage {
  kind: string;
  version: number;
  exportedAt: number;
  count: number;
  items: MemoryPackItem[];
}
/** 预扫描里单条的分类：全新 / 与既有完全相同(自动略过) / 单值项冲突(需裁决·仅画像类) / 非法(正文为空)。 */
export type MemoryImportItemStatus = 'new' | 'identical' | 'conflict' | 'invalid';
/** 预扫描（dry-run）里的一条：只读分类，绝不改库。name＝单值项的显示名（画像）；离散条目 name 为空。 */
export interface MemoryImportPreviewItem {
  kind: MemoryPackKind;
  name?: string;
  status: MemoryImportItemStatus;
  /** 单值项冲突时：既有/待导入正文字数，便于对比。 */
  existingLen?: number;
  incomingLen?: number;
}
/** 预扫描结果：逐条分类 + 四类计数 + 去重后的冲突项名清单（单值项；与技能/知识 conflictNames 同名同义，前端面板复用）。 */
export interface MemoryImportPreview {
  items: MemoryImportPreviewItem[];
  counts: { new: number; identical: number; conflict: number; invalid: number };
  conflictNames: string[];
}
/**
 * 带冲突裁决的批量导入明细回执（与技能/知识 ImportDetail 同形）：
 *  - added＝新增离散条目 + 首次写入的单值项；overwritten＝单值项被覆盖；skipped＝单值项保留现有（skip/keep）；
 *  - kept＝离散条目「都留」（记忆离散条目本为追加式，仅相同才略过，故一般为 0，保留字段对齐口径）；
 *  - identicalSkipped＝完全相同自动略过；invalid＝正文为空。
 */
export interface MemoryImportDetail {
  added: number;
  overwritten: number;
  skipped: number;
  kept: number;
  identicalSkipped: number;
  invalid: number;
}

// ════════════════════════════════════════════════════════════════════════════
// 模块E §7.1·品牌风格（LOGO + 设计风格）：记忆下的单值子结构，按工作区键隔离。
//   开启后由「出图/出稿入口」一处自动注入（§7.3，引擎侧落地）；含来源水印子结构 §7.5（默认关）。
//   存储/读取/校验/归一/导入导出 全收口在本文件（同一逻辑只留一处）。
// ════════════════════════════════════════════════════════════════════════════

/** 水印位置：四角 + 居中（与 seed/前端取值一致）。 */
// export 是 C26 加的，值一个字没动：归还的 _memory_store_test.ts 直接 import 它来断上限，从此不会再出现「产品把 60 改成 200、测试还在断 60」那种过期断言（那正是它当初被隔离的原因）。
export const MAX_ITEMS = 200; // 每类**存储**上限：超出按"重要度+时近"淘汰最旧最不重要的（"有上限会遗忘"，§2.2）。注意存储≠注入——注入另由 INJECT_CAP 按相关度择优封顶，故多记不撑上下文：长期记忆"记得多"而"用时只取最相关的几条"。
const MAX_TEXT = 300; // 单条最长字符
const MAX_PROFILE = 1500; // 用户画像字符上限（§05 模块16 设置：用户画像字符上限）
const INJECT_CAP = 24; // 每类每轮最多注入条数（相关度择优、防撑爆上下文，§2.2）
const MAX_CLAUSE = 200; // 三段式「缘由/适用时机」单段字符上限（记忆一）：短句即可、防超长。
const MAX_FORGOTTEN = 100; // 记忆六·「已遗忘」墓碑保留上限：只留最近 N 条，超出丢最旧（墓碑仅供展示、不参与召回，撑不爆上下文）。
const FORGET_COVER = 0.6; // 记忆六·遗忘匹配的「query token 被条目覆盖率」阈值（保守·宁可不删绝不误删无关条目）：非子串时，query 的 token 有≥此比例出现在条目里才判为「要忘的那条」（换语序/中间插字也认得出）。
const FORGET_COVER_MIN_TOK = 2; // 覆盖率法只在 query 有≥此数 token 时启用（防「北京」这类极短 query 覆盖到一堆无关长条目→短 query 只走子串）。
// 记忆三·会话后台自动提取（默认关·灰度）——节流/去重阈值。默认关＝完全回到现状（零回归）。
const AUTO_EXTRACT_MIN_GAP_MS = 60_000; // 两次自动提取的最小间隔（按角色·纯时间节流）：距上次不足此值一律跳过，避免频繁运行、不打扰主对话。
const EXTRACT_COVER = 0.8; // 去重「已覆盖」判定阈值（保守·偏高）：候选的 token 有≥此比例已被某条既有记忆覆盖 → 判为重复、跳过不记（宁可偶尔漏跳也绝不误吞真新记忆）。
// 记忆·近义重复体检（#432·帮用户挑出记忆页里已有的旧重复、逐条确认后再删）——**独立于上面确定性去重层**的判等阈值。
const NEARDUP_COSINE = 0.86; // 向量档「像是同一个意思」的余弦下限（注入了本地固定嵌入 bge-small-zh 时用）：偏高求稳、宁缺毋滥，最终由用户逐条确认兜底。
const NEARDUP_TOKEN = 0.72; // 文字档（未注入嵌入时回退）：需**双向** token 覆盖都≥此值才算近义——认得出换语序/近义词少量替换；整句换成完全不同的词认不出（如实告知用户）。

function emptyMem(): UserMemory {
  return { facts: [], preferences: [], profile: '' };
}

/** 记忆条目对当前上下文的相关度：关键词命中×3 + 重要度×5 + 时近(0~3 衰减)。 */
function scoreItem(item: MemoryItem, hits: number, now: number): number {
  const ageDays = (now - item.at) / 86_400_000;
  return hits * 3 + (item.imp ? 5 : 0) + Math.max(0, 3 - ageDays * 0.1);
}

/** 融合档默认权重：关键词分占比（语义分占 1-此值）。任一路异常即整体回退纯关键词。 */
const HYBRID_KEYWORD_WEIGHT = 0.5;

/** 来源标注正文截断到 ~60 字（collectProvenance 同步/语义两版共用一处）。 */
function snip60(t: string): string {
  const s = (t || '').trim().replace(/\s+/g, ' ');
  return s.length > 60 ? s.slice(0, 60) + '…' : s;
}

// —— 记忆一·分类语义与三段式渲染（本模块内收口，同一逻辑只留一处）——
const MEMORY_CATEGORIES = new Set<MemoryCategory>(['feedback', 'project', 'reference', 'delivery']);
const CATEGORY_LABEL: Record<MemoryCategory, string> = { feedback: '反馈', project: '项目', reference: '参考', delivery: '交付口径' };

/** 归一分类：合法枚举才留，否则 undefined（旧数据/脏输入零污染）。 */
function normCategory(v: unknown): MemoryCategory | undefined {
  return typeof v === 'string' && MEMORY_CATEGORIES.has(v as MemoryCategory) ? (v as MemoryCategory) : undefined;
}
/** 归一一段短句（缘由/适用时机）：去首尾空白 + 限长；空 → undefined。 */
function normClause(v: unknown): string | undefined {
  const s = (typeof v === 'string' ? v : '').trim().slice(0, MAX_CLAUSE);
  return s || undefined;
}

/**
 * 记忆一·从引擎「记忆回写事件」里摘出分类三段字段（category/rationale/appliesWhen），归一成 MemoryExtra。
 * **五路消费方（网页 chat/jobs、微信/钉钉/飞书/企业微信四通道）共用此一处**，杜绝「改一处漏一处」的隐蔽回归——
 * 事件键已由引擎 memory_event 统一成驼峰、与 add() 的 MemoryExtra 完全对齐，这里只做防御式归一（脏值/缺省→undefined，零污染、零回归）。
 */
export function memoryExtraFromEvent(
  ev: { category?: unknown; rationale?: unknown; appliesWhen?: unknown; deliveryFormat?: unknown; deliveryLocation?: unknown; validity?: unknown; topic?: unknown; validUntil?: unknown },
): MemoryExtra {
  // 交付偏好两字段（T127）原样透传，**真正的归一放在 add() 里**——那里才拿得到正文、能在模型漏填时按正文推断。
  // 时效三字段（2026-09-21）同样原样透传、add() 里归一（认不出的到期说法在那儿降档，绝不编日期）；scopeId 由各消费方按自己的会话键补。
  return {
    category: normCategory(ev.category), rationale: normClause(ev.rationale), appliesWhen: normClause(ev.appliesWhen),
    deliveryFormat: ev.deliveryFormat as DeliveryFormat | undefined, deliveryLocation: ev.deliveryLocation as DeliveryLocation | undefined,
    validity: ev.validity, topic: ev.topic, validUntil: ev.validUntil,
  };
}

/**
 * 记忆一·把一条记忆渲染成注入行正文：无新字段 → 就是 text（**逐字节零回归**）；
 * 有分类/缘由/适用时机 → 拼成「【分类】正文（因为…，在…时适用）」可读句，便于模型据此推理边界。
 * renderBlock 与（未来的）来源标注共用此一处，绝不出现「显示的≠真注入的」。
 */
function renderItemText(it: MemoryItem): string {
  const tag = it.category ? `【${CATEGORY_LABEL[it.category]}】` : '';
  let clause = '';
  if (it.rationale && it.appliesWhen) clause = `（因为${it.rationale}，在${it.appliesWhen}时适用）`;
  else if (it.rationale) clause = `（因为${it.rationale}）`;
  else if (it.appliesWhen) clause = `（适用于${it.appliesWhen}时）`;
  // 时效 / 情境（2026-09-21）：一事一议、有时限的条目在行首写明「哪天记的、为哪件事 / 到什么时候」——模型看得出它是哪件事、
  //   什么时候的，才判断得了该不该套用；长期条目一个字不加（旧路零回归）。
  return validityStamp(it) + tag + it.text + clause;
}
/** 语义召回的相似度门槛（2026-09-21）：纯语义档不够像的**不进**——此前是「把名额填满」，只要库里有东西每轮必拉满 24 条。
 *  本地 bge-small-zh 的归一余弦：无关中文句子多在 0.3~0.45，相关的通常 0.55 以上；取 0.5 宁可少召回。融合档：关键词没命中的条目同样要过这道门槛。 */
export const SEMANTIC_MIN_SIM = 0.5;

// —— 记忆·近义重复体检（#432）：成组数据形状 + 纯函数分组底座（离线可测·无副作用·**绝不碰确定性去重层**）——
/** #432·近义重复体检里的一条：kind+at 定位，正文与标记供面板展示与「建议保留」判断。 */
export interface NearDupItem {
  kind: MemoryKind;
  at: number;
  text: string;
  imp?: boolean;
  auto?: boolean;
  /** 建议保留（组内最重要且最新的一条）：默认帮用户选出「该留哪条」，用户可改；**绝不据此自动删**。 */
  keepSuggested?: boolean;
}
/** #432·近义重复体检的一组：≥2 条意思相同、只是换了说法的记忆（同一 kind 内）。 */
export interface NearDupGroup {
  kind: MemoryKind;
  items: NearDupItem[];
}

/**
 * 记忆·近义重复分组·纯函数底座（#432·离线可测·无副作用·**绝不碰确定性去重层 isCovered/filterUncovered**）：
 * 给 n 条记忆两两「像不像」的判定 isDup(i,j)，用并查集把互相近义的连成一组——A~B、B~C 即便 A≁C 也并进同一组
 * （宁可把一小簇都摆给用户一起看，也不漏拆）。只回**≥2 条**的组（单条不算重复），组内保持原下标升序、组间按最小下标升序（稳定可复现）。
 * 「像不像」从哪来（向量余弦 / 双向 token 覆盖）由调用方决定，这里只管「成组」这件确定的事，故能拿桩判定精确验证分组逻辑。
 */
export function groupNearDuplicates(n: number, isDup: (i: number, j: number) => boolean): number[][] {
  const parent = Array.from({ length: Math.max(0, n) }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (isDup(i, j)) union(i, j);
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const g = buckets.get(r);
    if (g) g.push(i);
    else buckets.set(r, [i]);
  }
  const groups: number[][] = [];
  for (const g of buckets.values()) if (g.length >= 2) groups.push(g.slice().sort((a, b) => a - b));
  groups.sort((a, b) => a[0] - b[0]);
  return groups;
}

export class MemoryStore {
  readonly extractions = new MemoryExtractions();
  private readonly file: string;
  /** 记忆二·记忆条目向量缓存（键＝**嵌入源签名 + 归一文本**）：首次语义召回按需嵌入、之后复用；文本变了键就变→自动重嵌。
   * **键带嵌入源签名（sig）＝换源缓存隔离**（2026-07-06·命门）：本地/云端向量是两套坐标系、绝不跨源混算（换源即在新源空间重算）。
   * 2026-09-21 起带落盘层（memory-vectors.json·只存摘要与向量）：重启后第一句不再把整个工作区的条目重算一遍（首响提速②）。 */
  private readonly vecCache: VectorFileCache;
  /** 记忆·**本地固定嵌入**（bge-small-zh·鲁棒一·进程内·零额度），bootstrap 启动时注入一次。用途：①近义去重（nearDuplicatesAuto/findNearDuplicates·判重靠绝对阈值 NEARDUP_COSINE、按本地坐标系调校，故**不**随换源开关走）；②语义召回**未注入嵌入源解析器**时的本地回落。未注入＝语义档自动回落关键词。 */
  private embedFn?: MemoryEmbedFn;
  /**
   * 记忆二·语义/融合**召回**的嵌入源解析器（**注入式**·2026-07-06·与知识库检索、技能匹配·向量档**同一把** resolveKbEmbedding）：
   * 按工作区（角色）取当前嵌入源——模型面板配了云端向量模型就用它（把每轮召回嵌入摊给云端·解决云端上百人并发时本地向量排队、等待久），
   * 没配/被删一律诚实回内置本地 bge-small-zh。**只** renderBlockAuto/collectProvenanceAuto 的 semantic/hybrid 召回据此按源分发；
   * 未注入 → 回落 embedFn（本地）。近义去重刻意**不**走它（见 embedFn·阈值调校缘故）。
   */
  private embedResolver?: (username: string) => { sig: string; embed: MemoryEmbedFn };
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'memory.json');
    this.vecCache = new VectorFileCache(path.join(appDataRoot, 'memory-vectors.json'));
  }
  flushVectorCache(): void { this.vecCache.flush(); } // 记忆条目向量落盘层立即写盘（正常靠防抖自动写；测试 / 关停前用）

  /** mtime+size 读缓存（2026-08-30·与技能/人设库同款已验优化）：每条消息的记忆注入/画像读取都走 load——
   *  此前每次全量读盘+解密+解析（记忆是机密加密库·读一次两重开销）；文件真变才重读，写后即刻刷新缓存。 */
  private ioCache: { mtimeMs: number; size: number; data: MemoryFile } | null = null;

  private load(): MemoryFile {
    try {
      const st = fs.statSync(this.file);
      if (this.ioCache && st.mtimeMs === this.ioCache.mtimeMs && st.size === this.ioCache.size) return this.ioCache.data;
    } catch {
      /* 文件不存在：走 readJsonStrict 回空库 */
    }
    const data = readJsonStrict<MemoryFile>(this.file, { users: {} }); // RWR-D05：空文件也当损坏（绝不静默清空记忆）
    try {
      const st = fs.statSync(this.file);
      this.ioCache = { mtimeMs: st.mtimeMs, size: st.size, data };
    } catch {
      this.ioCache = null;
    }
    return data;
  }
  private save(d: MemoryFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
    try {
      const st = fs.statSync(this.file);
      this.ioCache = { mtimeMs: st.mtimeMs, size: st.size, data: d }; // 写后真实 stat 刷新（写后读零重读零解密）
    } catch {
      this.ioCache = null;
    }
  }

  /** 溢出归档时通知接线方（bootstrap 挂后台整并）；缺省无。 */
  onOverflow?: (username: string, kind: MemoryKind, count: number) => void;
  /** 归档族的进出口（archive.ts 只做纯数据操作）：读盘 → fn 就地改 → 写盘（save=false 只读）。本文件封顶所迫，不另开一组薄壳。 */
  withUser<T>(username: string, fn: (u: UserMemory) => T, save = true): T {
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    const r = fn(u);
    if (save) this.save(d);
    return r;
  }

  get(username: string): UserMemory {
    const u = this.load().users[username];
    if (!u) return emptyMem();
    return {
      facts: u.facts || [],
      preferences: u.preferences || [],
      profile: u.profile || '',
      ...(u.archived?.length ? { archived: u.archived } : {}), // 归档随 get() 带出（导出打包要用；注入 / 召回从不读它）
      ...(u.brandStyle ? { brandStyle: u.brandStyle } : {}),
      ...(u.deliveryHintedAt ? { deliveryHintedAt: u.deliveryHintedAt } : {}), // T127：不带出来 → renderBlock 里·首次永不消失
    };
  }

  /**
   * 写入一条记忆：冲突即更新（近似重复→替换并刷新时间/重要度），超上限按"重要度+时近"淘汰（§2.2）。
   * important=true 表示用户明示"记住"/稳定偏好——注入与淘汰时优先保留。返回是否真的写入/更新了。
   */
  /**
   * 写一条记忆。auto＝这条是不是「AI 在对话里自动记下的」（会话后台自动提取，或模型 remember 工具主动记）——
   * 供面板把「AI 悄悄记的」标蓝备注、与「用户手动录入」区分（范式六·透明）。缺省 false＝手动/出厂/导入（零回归）。
   */
  add(username: string, kind: MemoryKind, rawText: string, important = false, extra?: MemoryExtra, auto = false): boolean {
    if (!(rawText || '').trim()) return false;
    const d = this.load();
    const over = this.insertMemory(d, username, kind, rawText, important, extra, auto);
    if (over === null) return false;
    this.save(d);
    if (over) this.onOverflow?.(username, kind, over);
    return true;
  }

  /** 出厂资料按工作区合并写入，沿用单条写入的归一、去重和归档规则。 */
  addSeedBatch(username: string, items: { kind: MemoryKind; text: string; important: boolean }[]): void {
    if (!items.length) return;
    const d = this.load();
    const overflow = new Map<MemoryKind, number>();
    for (const { kind, text, important } of items) {
      const count = this.insertMemory(d, username, kind, text, important);
      if (count) overflow.set(kind, (overflow.get(kind) || 0) + count);
    }
    this.save(d);
    for (const [kind, count] of overflow) this.onOverflow?.(username, kind, count);
  }

  private insertMemory(d: MemoryFile, username: string, kind: MemoryKind, rawText: string, important = false, extra?: MemoryExtra, auto = false): number | null {
    const text = (rawText || '').trim().slice(0, MAX_TEXT);
    if (!text) return null;
    // 记忆一·可选三段式（分类/缘由/适用时机）：归一后仅在提供时写入，绝不覆盖既有为空 → 零回归。
    const category = normCategory(extra?.category);
    const rationale = normClause(extra?.rationale);
    const appliesWhen = normClause(extra?.appliesWhen);
    // 交付偏好（T127）：只有 category='delivery' 且这条**就是「默认成文件」那条**才落这两个字段（缺省按正文推断·模型漏填不丢能力）。
    const isDeliv = category === 'delivery' && isDeliveryFilePref(extra?.deliveryFormat, extra?.deliveryLocation, text);
    const dFmt = isDeliv ? normDeliveryFormat(extra?.deliveryFormat, text) : undefined;
    const dLoc = isDeliv ? normDeliveryLocation(extra?.deliveryLocation, text) : undefined;
    // 时效 / 情境（2026-09-21）：写端归一——有时限却解析不出日期的降档、一事一议没情境的按长期，绝不编日期、绝不让条目进不了任何一轮。
    //   交付口径永远长期（它天生是跨会话约定）。
    const span = isDeliv || category === 'delivery'
      ? normalizeValidityFields({ scopeId: extra?.scopeId })
      : normalizeValidityFields({ validity: extra?.validity, scopeId: extra?.scopeId, topic: extra?.topic, validUntil: extra?.validUntil });
    const u = (d.users[username] ||= emptyMem());
    const list = kind === 'preference' ? u.preferences : u.facts;
    // 冲突即更新：已存在高度相似的条目 → 替换文本、刷新时间，不堆叠两条。
    const key = normText(text);
    let dir: DupDirection = 'none';
    const dup = list.find((it) => (dir = dupDirection(normText(it.text), key)) !== 'none');
    if (dup) {
      // T174：只有「同一句」或「新来的更全」才改写正文；**旧⊇新时保留原来那句长的**——
      //   先记「张三 138xxxx 周二联系」再记「张三」，绝不能把电话和时机弄丢（信息只增不减·绝不丢字）。
      if (overwritesText(dir)) dup.text = text;
      dup.at = Date.now();
      delete dup.supersededAt; // 又记了一次同一句＝重新确认这个说法 → 撤掉「已更正」（重新注入）
      if (important) dup.imp = true;
      // 自动记住标（透明）：用户手动再记同一条（auto=false）＝接管这条 → 清掉「自动」标（变回「我记的」）；
      //   AI 再记同一条（auto=true）则**保持原样**——绝不把用户已手动录入/接管的条目倒退成「自动」。
      if (!auto) delete dup.auto;
      // 再次记忆同一条且带了更丰富的分类信息 → 增量补齐（只在本次提供时设，不清空既有）。
      if (category) dup.category = category;
      if (rationale) dup.rationale = rationale;
      if (appliesWhen) dup.appliesWhen = appliesWhen;
      if (dFmt) dup.deliveryFormat = dFmt;
      if (dLoc) dup.deliveryLocation = dLoc;
      // 再记同一句且这次带了时效 → 按这次的（用户/模型最新的判断）；没带就不动既有的（绝不把一事一议悄悄抹成长期）。
      if (span.validity) applyValidityTo(dup, span);
      else if (span.scopeId && !dup.scopeId) dup.scopeId = span.scopeId;
    } else {
      // 交付偏好是**单值**：只清同为「默认成文件」的旧条（两条打架取谁都不对），绝不误伤别的交付口径条目。
      if (isDeliv) for (let i = list.length - 1; i >= 0; i--) if (list[i].deliveryFormat || list[i].deliveryLocation) list.splice(i, 1);
      list.push({
        text,
        at: Date.now(),
        ...(important ? { imp: true } : {}),
        ...(auto ? { auto: true } : {}),
        ...(category ? { category } : {}),
        ...(rationale ? { rationale } : {}),
        ...(appliesWhen ? { appliesWhen } : {}),
        ...(dFmt ? { deliveryFormat: dFmt } : {}),
        ...(dLoc ? { deliveryLocation: dLoc } : {}),
        ...spanToFields(span),
      });
    }
    // 超上限（2026-09-21 起不再删）：尾部溢出的整体归档（archive.ts·同一排序口径·面板可恢复），并通知接线方去后台整并。
    const over = archiveOverflow(u, kind, list, MAX_ITEMS);
    return over.length;
  }

  /** 读用户画像（滚动摘要）。 */
  getProfile(username: string): string {
    return this.get(username).profile || '';
  }

  /** 写/更新用户画像（自我进化复盘产物或用户手编）。封顶 MAX_PROFILE。返回最终文本。 */
  setProfile(username: string, rawText: string): string {
    const text = (rawText || '').trim().slice(0, MAX_PROFILE);
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.profile = text;
    this.save(d);
    return text;
  }

  // —— 记忆二·召回方式（角色级开关）+ 本地固定嵌入注入（与技能「匹配方式 + setMatchDeps」同构）——

  /**
   * 注入**本地固定嵌入**（bge-small-zh·鲁棒一·进程内·本地·零额度·懒加载）：bootstrap 启动时注一次。用途：
   *   ①近义去重（阈值 NEARDUP_COSINE 按本地坐标系调校·**不**随换源走）；②语义召回在**未注入嵌入源解析器**时的本地回落。
   * 不注入＝语义档自动回落关键词（绝不卡死主对话）。
   */
  setEmbedder(embed: MemoryEmbedFn): void {
    this.embedFn = embed;
  }

  /**
   * 注入「语义召回·嵌入源解析器」（2026-07-06·与知识库检索、技能匹配·向量档**同一把** resolveKbEmbedding）：bootstrap 启动时注一次。
   * semantic/hybrid 档的**每轮召回**据此按工作区解析当前嵌入源（配了云端向量模型就摊给云端·解决云端上百人并发时本地向量排队、等待久）；
   * 没配/被删 → 解析器自身回内置本地。**只召回走它**；近义去重仍固定本地 embedFn（阈值调校缘故·别悄悄把它也接上换源）。
   */
  setEmbeddingResolver(resolver: (username: string) => { sig: string; embed: MemoryEmbedFn }): void {
    this.embedResolver = resolver;
  }

  /**
   * 记忆二·召回用嵌入源解析（**同一逻辑只留一处**·mode+源的解析都收在 Auto 入口）：
   *   注了解析器 → 按角色取当前源（本地/云端可切·sig 供缓存按源隔离）；
   *   没注解析器但注了本地固定嵌入 → 包成本地源（sig=LOCAL_EMBED_SIG，与「未配云端」时解析器回落的本地 sig 一致 → 缓存同源共享）；
   *   两者都没有 → undefined（语义档自动回落关键词·零回归）。
   */
  private resolveRecallEmbed(username: string): { sig: string; embed: MemoryEmbedFn } | undefined {
    if (this.embedResolver) return this.embedResolver(username);
    if (this.embedFn) return { sig: LOCAL_EMBED_SIG, embed: this.embedFn };
    return undefined;
  }

  /** 读某角色（工作区）的召回方式；缺省/脏值 → hybrid（2026-09-21 起默认融合）。 */
  getRecallMode(username: string): RecallMode {
    return normalizeRecallMode(this.load().users[username]?.recallMode);
  }

  /** 设某角色（工作区）的召回方式（keyword/semantic/hybrid）。明确选了哪一档都落盘（2026-09-21 起 keyword 不再与「没选过」同义）。返回归一后的最终值。 */
  setRecallMode(username: string, mode: unknown): RecallMode {
    const m = normalizeRecallMode(mode);
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.recallMode = m;
    this.save(d);
    return m;
  }

  /** 角色按各自的开关和时间间隔提取记忆。只有用户明确关闭时才停用。 */
  getAutoExtract(username: string): boolean {
    return this.load().users[username]?.autoExtract !== false;
  }

  /** 设某角色（工作区）后台自动提取开关。关＝显式落 false（与「没设过＝开」分得清），同时清掉节流时刻。返回最终值。 */
  setAutoExtract(username: string, on: unknown): boolean {
    const enabled = on === true || on === 'true' || on === 1 || on === '1';
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.autoExtract = enabled;
    if (!enabled) delete u.extractAt; // 关掉即清节流账，之后重开从头计（不残留旧时刻误挡首次）
    this.save(d);
    if (!enabled) this.extractions.cancel(username);
    return enabled;
  }

  /** 允许提取的同时记下时间，连续回合共享同一个间隔。 */
  claimAutoExtraction(username: string, now: number = Date.now(), minGapMs: number = AUTO_EXTRACT_MIN_GAP_MS): boolean {
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    if (u.autoExtract === false || this.extractions.has(username)) return false;
    if (typeof u.extractAt === 'number' && now - u.extractAt < minGapMs) return false; // 节流：距上次不足间隔
    u.extractAt = now;
    this.save(d);
    return true;
  }

  /**
   * 记忆三·去重：候选文本是否**已被**某条既有记忆覆盖（"已覆盖范围跳过、不重复记"）。保守（偏高阈值）——
   * 归一后候选是某条既有条目的子串，或候选 token 有 ≥ EXTRACT_COVER 比例已出现在某条既有条目里 → 判已覆盖。
   * 注意方向：只判「候选 ⊆ 既有」不判反向——候选比既有更丰富（超集）时不算覆盖，仍放它进 add（由 add 决定合并/新增）。
   */
  isCovered(username: string, text: string): boolean {
    const cn = normText(text);
    if (!cn) return true; // 空候选＝无内容，视作已覆盖（不记）
    const ctok = new Set(tokenize(text));
    const u = this.load().users[username];
    if (!u) return false;
    for (const it of [...(u.facts || []), ...(u.preferences || [])]) {
      const en = normText(it.text);
      if (!en) continue;
      if (en.includes(cn)) return true; // 候选是既有条目的子串 → 已覆盖
      if (ctok.size && coverage(ctok, new Set(tokenize(it.text))) >= EXTRACT_COVER) return true; // 换说法的近重复
    }
    return false;
  }

  /**
   * 记忆三·过滤出「真正新」的候选（既剔除已被既有记忆覆盖的，也剔除本批内部互相重复的）：
   * 供编排层拿到轻量模型抽取的一串候选后、写库前调用，保证"不重复记"。保序、去空白、逐条按 isCovered + 批内覆盖判重。
   */
  filterUncovered(username: string, candidates: string[]): string[] {
    const out: string[] = [];
    const accTok: Set<string>[] = []; // 本批已接受项的 token 集，用于批内互相判重
    for (const raw of candidates || []) {
      const text = (raw || '').trim();
      if (!text) continue;
      if (this.isCovered(username, text)) continue; // 已被既有记忆覆盖
      const tok = new Set(tokenize(text));
      const cn = normText(text);
      // 批内判重：与已接受的某条互为近重复（子串或高覆盖）→ 跳过，只留先出现的那条
      const dupInBatch = out.some((a, i) => {
        const an = normText(a);
        if (an.includes(cn) || cn.includes(an)) return true;
        return tok.size ? coverage(tok, accTok[i]) >= EXTRACT_COVER : false;
      });
      if (dupInBatch) continue;
      out.push(text);
      accTok.push(tok);
    }
    return out;
  }

  // —— 文档格式（2026-10-17）：读/写。未改过 → 回落出厂默认（=现有出稿版式，零回归）。——

  /** 读文档格式：已改过 → 归一后的存储值；没改过 → 出厂默认（始终返回全新对象，调用方可放心改）。 */
  getDocFormat(username: string): DocFormat {
    const u = this.load().users[username];
    return u?.docFormat ? normalizeDocFormat(u.docFormat) : normalizeDocFormat(DOC_FORMAT_DEFAULTS);
  }

  /** 是否「已改过」文档格式（已落盘）。 */
  isDocFormatCustomized(username: string): boolean {
    return !!this.load().users[username]?.docFormat;
  }

  /** 写文档格式（部分更新）：以当前生效值为底，合并 patch 后归一落盘；返回落盘后的最终值。 */
  setDocFormat(username: string, patch: unknown): DocFormat {
    const merged = mergeDocFormat(this.getDocFormat(username), patch);
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.docFormat = merged;
    this.save(d);
    return merged;
  }

  /** 重置文档格式：清掉定制值、回到出厂默认。返回出厂默认值。 */
  resetDocFormat(username: string): DocFormat {
    const d = this.load();
    const u = d.users[username];
    if (u && u.docFormat) {
      delete u.docFormat;
      this.save(d);
    }
    return normalizeDocFormat(DOC_FORMAT_DEFAULTS);
  }
  // —— PPT 格式（2026-10-22）：两套风格 + 各自 LOGO + 默认风格。未改过 → 回落「未启用」（引擎照旧）。 ——

  /** 读 PPT 格式：已改过 → 归一值；没改过 → 出厂默认（未启用）。 */
  getPptFormat(username: string): PptFormat {
    const u = this.load().users[username];
    return u?.pptFormat ? normalizePptFormat(u.pptFormat) : normalizePptFormat(PPT_FORMAT_DEFAULTS);
  }

  /** 是否「已改过」PPT 格式（已落盘）。 */
  isPptFormatCustomized(username: string): boolean {
    return !!this.load().users[username]?.pptFormat;
  }

  /** 写 PPT 格式（部分更新）：以当前生效值为底合并归一后落盘；返回落盘后的最终值。 */
  setPptFormat(username: string, patch: unknown): PptFormat {
    const merged = mergePptFormat(this.getPptFormat(username), patch);
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.pptFormat = merged;
    this.save(d);
    return merged;
  }

  /** 重置 PPT 格式：清掉定制值、回到出厂（未启用）。 */
  resetPptFormat(username: string): PptFormat {
    const d = this.load();
    const u = d.users[username];
    if (u && u.pptFormat) {
      delete u.pptFormat;
      this.save(d);
    }
    return normalizePptFormat(PPT_FORMAT_DEFAULTS);
  }

  private readonly videoFormats = new VideoFormatStore<UserMemory>(() => this.load().users, (users) => this.save({ users }), emptyMem);
  getVideoFormat(username: string): VideoFormat { return this.videoFormats.get(username); }
  isVideoFormatCustomized(username: string): boolean { return this.videoFormats.customized(username); }
  setVideoFormat(username: string, patch: unknown): VideoFormat { return this.videoFormats.set(username, patch); }
  resetVideoFormat(username: string): VideoFormat { return this.videoFormats.reset(username); }
  readonly animationFormats = new AnimationFormatStore<UserMemory>(() => this.load().users, (users) => this.save({ users }), emptyMem);

  // —— 品牌风格（模块E §7.1）：读/写/重置/加 LOGO。未定制过 → 回落出厂默认（seed/brand-style.json）。——

  /** 读品牌风格：已定制 → 归一后的存储值；未定制 → 出厂默认（始终返回全新对象，调用方可放心改）。 */
  getBrandStyle(username: string): BrandStyle {
    const u = this.load().users[username];
    return u?.brandStyle ? normalizeBrandStyle(u.brandStyle) : seedDefaultBrandStyle();
  }

  /**
   * 是否「已定制过」品牌风格（已落盘 brandStyle）。等价于「导出会多吐一条 brand-style」的判断口径（line 38/601），
   * 供前端决定是否在记忆·选择性导出里列出「品牌风格」一项（未定制＝还是出厂默认、不必导出）。
   */
  isBrandStyleCustomized(username: string): boolean {
    return !!this.load().users[username]?.brandStyle;
  }

  /**
   * 写品牌风格（部分更新）：以「当前生效值（定制值或出厂默认）」为底，合并 patch 后归一落盘。
   * 一经写入即视为「已定制」（之后导出会多吐一条 brand-style）。返回落盘后的最终值。
   */
  setBrandStyle(username: string, patch: unknown): BrandStyle {
    const merged = mergeBrandStyle(this.getBrandStyle(username), patch);
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    u.brandStyle = merged;
    this.save(d);
    return merged;
  }

  /** 重置品牌风格（§7.1「可清」）：清掉定制值、回到出厂默认。返回出厂默认值。 */
  resetBrandStyle(username: string): BrandStyle {
    const d = this.load();
    const u = d.users[username];
    if (u && u.brandStyle) {
      delete u.brandStyle;
      this.save(d);
    }
    return seedDefaultBrandStyle();
  }

  /** 默认追加一条 LOGO 引用；replaceFirst=true 时只替换首项并保留后续素材。返回更新后的品牌风格。 */
  addBrandLogo(username: string, logo: BrandLogo, replaceFirst = false): BrandStyle {
    const cur = this.getBrandStyle(username);
    const logos = replaceFirst ? [logo, ...cur.logos.slice(1)] : [...cur.logos, logo];
    return this.setBrandStyle(username, { logos });
  }

  /**
   * 拼成给系统提示易变层注入的记忆块（§2.2 轮前预取）。
   * - 用户画像**始终注入**（小而高价值的概览）。
   * - 事实/偏好按**相关度**择优注入：给了 context（当轮用户话）→ 关键词命中+重要度+时近打分取 Top-K；
   *   没给 context → 重要优先 + 时近，封顶 INJECT_CAP。重要条目（用户明示"记住"）始终保留。
   * 无任何记忆则返回空串。
   */
  /** 注入视图（2026-09-15）：与 get() 同形、只剔掉「已被更正」的旧值——模型只看最新说法（面板仍走 get() 看全量留档）。 */
  private injectable(username: string, scope?: RecallScope & SensitiveScope): UserMemory {
    const u = this.get(username);
    // 时效 / 情境门禁（2026-09-21）先于相关度：过期的、不在这件事里的一律不进——不管语义多像、不管标没标重要。
    //   旧条目（没有 validity）恒过门（逐字节零回归）；没给情境时，一事一议的只有「当轮话里再提到那件事」才进。
    const sc: RecallScope & SensitiveScope = scope || {};
    const gate = (list: MemoryItem[]) => withholdSensitive(liveItems(list).filter((it) => admissible(it, sc) === 'ok'), sc); // 敏感条目这一轮用不着就先不进（见 sensitive.ts）
    const profile = sc.sensitive === 'gate' && u.profile
      ? withholdSensitive(u.profile.split(/\r?\n/).map(text => ({ text })), sc).map(it => it.text).join('\n')
      : u.profile;
    return { ...u, profile, facts: gate(u.facts), preferences: gate(u.preferences) };
  }

  /** 自动回顾只按本会话可见的普通条目去重，不把隐私、过期记忆和角色指令交给后台模型。 */
  extractionItems(username: string, scopeId: string): MemoryItem[] {
    const visible = this.injectable(username, { scopeId, sensitive: 'gate' });
    return [...visible.facts, ...visible.preferences].filter(it => !isRolePrinciple(it.text)).sort((a, b) => b.at - a.at);
  }

  /**
   * 按当轮上下文从某一类记忆里**择优挑出本轮该注入的条目**（§2.2 轮前预取的挑选核心）。
   * renderBlock（拼文本）与 collectProvenance（出来源标签）共用这**一处**挑选逻辑——口径统一、绝不"显示的≠真注入的"（模块H 铁律）。
   */
  private pickForContext(list: MemoryItem[], match: KeywordMatcher, now: number): Ranked[] {
    const ranked = list.map(it => ({ it, score: scoreItem(it, match?.(it.text) ?? 0, now) }));
    if (ranked.length <= INJECT_CAP) return ranked;
    if (!match) {
      return ranked.sort((a, b) => Number(!!b.it.imp) - Number(!!a.it.imp) || b.it.at - a.it.at).slice(0, INJECT_CAP);
    }
    const picked = [...ranked].sort((a, b) => b.score - a.score).slice(0, INJECT_CAP);
    const selected = new Set(picked);
    for (const row of ranked) if (row.it.imp && !selected.has(row)) picked.push(row);
    return picked;
  }

  /**
   * 记忆二·把「画像 + 已挑选的事实/偏好条目」拼成注入块——renderBlock（同步·关键词）与 renderBlockSmart（异步·语义/融合）
   * 共用这**唯一一处**拼装：两条召回路径**挑选逻辑不同、渲染绝不分叉**，产出块格式逐字节一致（显示即注入不破）。
   */
  private assembleBlock(profile: string | undefined, facts: MemoryItem[], prefs: MemoryItem[], delivery?: MemoryItem, hinted = false): string {
    const lines: string[] = [];
    // T121·交付口径恒注入段：交付口径类条目（含 T127「默认成文件」那条）一律排块首、段首打 DELIVERY_PIN_HEADING——
    //   预算仲裁（context/budget.splitPinnedMemoryBlock）据此切出这一段永不裁。没有这类条目＝一行都不加（逐字节零回归）。
    const pinnedPrefs = prefs.filter((it) => it.category === 'delivery');
    const restPrefs = prefs.filter((it) => it.category !== 'delivery');
    if (delivery || pinnedPrefs.length) {
      lines.push(DELIVERY_PIN_HEADING);
      if (delivery) lines.push(renderDeliveryLine(delivery, snip60(delivery.text), hinted));
      for (const it of pinnedPrefs) lines.push('- ' + renderItemText(it));
    }
    if (profile && profile.trim()) {
      if (lines.length) lines.push('');
      lines.push('【用户画像】', profile.trim());
    }
    pushFactSections(lines, facts, renderItemText); // 出厂角色工作原则单列一段在前、再「已知事实：」（principles.ts·没有原则条目＝与旧写法逐字节相同）
    if (restPrefs.length) {
      if (lines.length) lines.push('');
      lines.push('用户偏好：');
      for (const it of restPrefs) lines.push('- ' + renderItemText(it));
    }
    if ([...facts, ...prefs].some((it) => it.validity === 'situational' || it.validity === 'temporal')) {
      lines.push('', SPAN_NOTE);
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  renderBlock(username: string, context?: string, scope?: { scopeId?: string } & SensitiveScope): string {
    const u = this.injectable(username, { ...scope, text: context });
    const now = Date.now();
    const { delivery, rest } = splitDelivery(u.preferences); // T127：交付偏好那一条不占 INJECT_CAP 名额、单独固定渲一行
    const match = u.facts.length > INJECT_CAP || rest.length > INJECT_CAP ? keywordMatcher(context) : null;
    const pick = (items: MemoryItem[]) => items.length <= INJECT_CAP ? items : this.pickForContext(items, match, now).map(r => r.it);
    return this.assembleBlock(u.profile, pick(u.facts), pick(rest), delivery, !!u.deliveryHintedAt);
  }

  /** T127·极简模式专用：只渲交付口径恒注入段（记忆整块跳过时也别丢这条能力·《极简＝能力全开》）。没有→空串。 */
  renderDeliveryLineOnly(username: string): string {
    const u = this.injectable(username);
    const { delivery, rest } = splitDelivery(u.preferences);
    return this.assembleBlock('', [], rest.filter((it) => it.category === 'delivery'), delivery, !!u.deliveryHintedAt);
  }

  /**
   * 模块H·来源标注（开发文档 §10.5）：把「本轮**真注入**给模型的记忆条目」结构化吐出来，作为「依据来源说明」的事实底座。
   * 与 renderBlock 共用同一处 pickForContext 挑选逻辑 → **吐出来的 == 真注入的**（绝不张冠李戴、绝不凭空标注）。
   * - 用户画像始终注入（score 给最高位，恒在最前）；事实/偏好按相关度择优。
   * - truncated：库里某类条目数 > 注入封顶 INJECT_CAP（有相关条目因预算被截断），供审计区分「空召」与「截断」。
   * 返回 ref＝条目正文（截断到 ~60 字、便于前端展示与核对）；score＝相关度分（画像恒高位）。
   */
  collectProvenance(username: string, context?: string, scope?: TurnScope): MemoryProvenance {
    const u = this.injectable(username, { ...scope, text: context });
    const match = u.facts.length || u.preferences.length ? keywordMatcher(context) : null;
    const now = Date.now();
    const { delivery, rest } = splitDelivery(u.preferences);
    const rank = (items: MemoryItem[]) => this.pickForContext(items, match, now);
    return this.provenance(u, delivery, rank(u.facts), rank(rest), 10);
  }

  private provenance(u: UserMemory, delivery: MemoryItem | undefined, facts: Ranked[], prefs: Ranked[], scale: number): MemoryProvenance {
    const items: MemoryProvenance['items'] = [];
    if (u.profile?.trim()) items.push({ kind: 'profile', ref: '用户画像（对你的整体了解）', score: 9999 });
    if (delivery) items.push({ kind: 'preference', ref: snip60(delivery.text), score: 9998 });
    for (const [kind, list] of [['fact', facts], ['preference', prefs]] as const) {
      for (const { it, score } of list) {
        items.push({ kind, ref: snip60(it.text), score: Math.round(score * scale) / scale, ...validityNote(it) });
      }
    }
    return { items, truncated: u.facts.length > INJECT_CAP || u.preferences.length > INJECT_CAP };
  }

  // —— 记忆二·语义/融合召回（异步路径）——
  /**
   * 记忆条目按需嵌入成向量（懒建 + 进程内缓存）：命中缓存直接用，未命中的一批**一次性**嵌入（分批由 embedder 内部控内存）。
   * **键＝嵌入源签名 srcSig ＋ 归一文本** → 同源同文本共享向量、文本改了自动重嵌、**换源即换键**（旧源向量绝不被新源查询命中·换源缓存隔离）。
   * srcSig / normText 均不含换行，故 `srcSig + '\n' + normText` 一一对应、绝不串键。
   */
  private async embedItems(items: MemoryItem[], srcSig: string, embed: MemoryEmbedFn, dimensions?: number): Promise<Map<MemoryItem, Float32Array>> {
    const out = new Map<MemoryItem, Float32Array>();
    const need: MemoryItem[] = [];
    for (const it of items) {
      const cached = this.vecCache.get(srcSig + '\n' + normText(it.text));
      if (usableVector(cached, dimensions)) out.set(it, cached);
      else need.push(it);
    }
    if (need.length) {
      const vecs = await embed(need.map((it) => it.text));
      for (let i = 0; i < need.length; i++) {
        const v = vecs[i];
        if (usableVector(v, dimensions)) {
          this.vecCache.set(srcSig + '\n' + normText(need[i].text), v);
          out.set(need[i], v);
        }
      }
    }
    const size = dimensions || out.get(items[0])?.length;
    if (out.size !== items.length || [...out.values()].some(v => v.length !== size)) {
      throw new Error('记忆向量不完整或维度不一致');
    }
    return out;
  }

  /**
   * 按召回方式从某一类记忆里择优挑本轮该注入的条目（带分）——**renderBlockSmart 与 collectProvenanceSmart 共用这一处**
   * （显示即注入不破，语义档同样成立）。keyword、或无 src（嵌入源）、或无当轮上下文、或条数未超注入封顶（本就全注入、无需择优）
   * → 完全沿用同步 pickForContext（逐字节零回归）。semantic＝纯余弦；hybrid＝关键词分与语义分各自 min-max 归一后加权融合。
   * 查询每轮**现算不缓存**（永远与本源同坐标系）、条目向量按 src.sig 走缓存（换源即换键）。任何异常（嵌入未就绪/抛错）→ 回退纯关键词，**绝不连累主对话**（失败兜底）。
   */
  private async rankSmart(
    list: MemoryItem[],
    match: KeywordMatcher,
    rawContext: string,
    now: number,
    mode: RecallMode,
    src?: { sig: string; embed: MemoryEmbedFn; query: () => Promise<Float32Array[]> },
  ): Promise<Ranked[]> {
    if (mode === 'keyword' || !src || !rawContext.trim() || list.length <= INJECT_CAP) {
      return this.pickForContext(list, match, now);
    }
    try {
      const [qv] = await src.query();
      if (!usableVector(qv)) throw new Error('嵌入未就绪');
      const itemVecs = await this.embedItems(list, src.sig, src.embed, qv.length);
      const sem = list.map(it => cosineSim(qv, itemVecs.get(it)!));
      // 纯语义档不做关键词全表扫描。融合档计数和打分共用一次匹配。
      const hits = mode === 'semantic' ? [] : list.map(it => match?.(it.text) ?? 0);
      const kwN = minMaxNorm(hits.map((count, i) => scoreItem(list[i], count, now)));
      const semN = mode === 'semantic' ? [] : minMaxNorm(sem);
      const w = HYBRID_KEYWORD_WEIGHT;
      const order = list
        .map((it, i) => ({ it, score: mode === 'semantic' ? sem[i] : w * kwN[i] + (1 - w) * semN[i] }))
        .filter((_, i) => !!hits[i] || sem[i] >= SEMANTIC_MIN_SIM);
      order.sort((a, b) => b.score - a.score || Number(!!b.it.imp) - Number(!!a.it.imp) || b.it.at - a.it.at);
      const picked = order.slice(0, INJECT_CAP);
      const set = new Set(picked.map((p) => p.it));
      for (const it of list) if (it.imp && !set.has(it)) picked.push({ it, score: scoreItem(it, match?.(it.text) ?? 0, now) }); // 重要条目始终补回（与 pickForContext 一致）
      return picked;
    } catch {
      return this.pickForContext(list, match, now);
    }
  }

  /** 同一轮只选一次记忆。事实和偏好共用查询向量，结果和失败状态都不跨请求。 */
  private async selectTurn(username: string, context: string | undefined, opts?: RecallOptions, scores = true) {
    const u = this.injectable(username, { ...opts, text: context });
    const { delivery, rest } = splitDelivery(u.preferences);
    const rank = u.facts.length > INJECT_CAP || rest.length > INJECT_CAP;
    const match = rank || (scores && (u.facts.length || rest.length)) ? keywordMatcher(context) : null;
    const now = Date.now();
    // 先做权限、时效和数量筛选。无需向量排名时不读模型配置和密钥。
    const resolved = opts?.workspaceMode && rank && context?.trim() ? this.recallOptions(username) : opts;
    const mode = resolved?.mode ?? 'keyword';
    const embed = resolved?.embed;
    let query: Promise<Float32Array[]> | undefined;
    const src = mode === 'keyword' || !embed ? undefined : {
      sig: resolved?.srcSig ?? LOCAL_EMBED_SIG, embed,
      query: () => (query ??= Promise.resolve().then(() => embed([context || '']))),
    };
    const facts = await this.rankSmart(u.facts, match, context || '', now, mode, src);
    const prefs = await this.rankSmart(rest, match, context || '', now, mode, src);
    return { u, delivery, facts, prefs, scale: src ? 1000 : 10 };
  }

  async renderBlockSmart(username: string, context: string | undefined, opts?: RecallOptions,
                         onSources?: (result: MemoryProvenance) => void): Promise<string> {
    if (!onSources && !opts?.workspaceMode && (!opts?.embed || !opts.mode || opts.mode === 'keyword')) {
      return this.renderBlock(username, context, opts);
    }
    const { u, delivery, facts, prefs, scale } = await this.selectTurn(username, context, opts, !!onSources);
    onSources?.(this.provenance(u, delivery, facts, prefs, scale));
    return this.assembleBlock(u.profile, facts.map(x => x.it), prefs.map(x => x.it), delivery, !!u.deliveryHintedAt);
  }

  async collectProvenanceSmart(username: string, context: string | undefined, opts?: RecallOptions): Promise<MemoryProvenance> {
    const { u, delivery, facts, prefs, scale } = await this.selectTurn(username, context, opts);
    return this.provenance(u, delivery, facts, prefs, scale);
  }

  private recallOptions(username: string): RecallOptions {
    const mode = this.getRecallMode(username);
    if (mode === 'keyword') return { mode };
    try {
      const src = this.resolveRecallEmbed(username);
      return { mode, embed: src?.embed, srcSig: src?.sig };
    } catch {
      // 向量配置暂不可用时，仍按相同会话范围和敏感规则筛选。
      return { mode: 'keyword' };
    }
  }

  async renderBlockAuto(username: string, context?: string, scope?: TurnScope,
                        onSources?: (result: MemoryProvenance) => void): Promise<string> {
    return this.renderBlockSmart(username, context, { ...scope, workspaceMode: true }, onSources);
  }

  async collectProvenanceAuto(username: string, context?: string, scope?: TurnScope): Promise<MemoryProvenance> {
    return this.collectProvenanceSmart(username, context, { ...scope, workspaceMode: true });
  }

  /**
   * 记忆三b·「AI 自动记一条」带**近义重复写入闸**（异步·#436·用户 2026-07-04「重复意思的记忆就不要自动记住」）：
   * 落库前先看这条与库里**同类**既有条目是不是「意思相同、只是换了个说法」——是就**不记**（返回 false），从写入口把语义近重复掐掉；
   * 判「像不像」与近义重复体检 findNearDuplicates **同一套口径**：注入了本地固定嵌入（bge-small-zh）→ 向量余弦≥NEARDUP_COSINE
   *   （换成字面几乎不重叠的说法也认得出）；没注入/嵌入抛错 → 回退**双向** token 覆盖≥NEARDUP_TOKEN（认得出换语序/少量近义词替换）。
   * **只此一条给「AI 自动记」用**（会话后台自动提取 / 模型 remember 工具 / 各渠道网关）；用户手动录入永远直接走 add（auto=false·
   *   绝不进这道闸——用户明示要记的一律照记，是否近义交由「近义重复体检」里用户自己逐条定夺）。落库形状与 add 逐字节一致（auto=true）。
   * 兜底：判等全程 try/catch，任何异常都**放行照记**（宁可偶尔放进一条近义重复，也绝不吞掉真新记忆、绝不卡住后台任务）。返回是否真的记了。
   */
  async addAuto(username: string, kind: MemoryKind, rawText: string, important = false, extra?: MemoryExtra, task?: { readonly destroyed: boolean }): Promise<boolean> {
    const text = (rawText || '').trim();
    if (!text) return false;
    const near = await this.nearDuplicatesAuto(username, kind, text);
    if (task?.destroyed) return false;
    // ★2026-09-15 优化盘点：「像」不等于「重复」——意思相近但关键事实变了（报价/电话/日期/格式）是改口，新值绝不许被吞（认定见 correction.ts）。
    const verdicts = near.map((it) => correctionVerdict(it.text, text));
    if (verdicts.includes('duplicate')) return false; // 与某条既有记忆同一件事、关键事实也没变 → 不自动记（#436 原口径）
    const ok = this.add(username, kind, text, important, extra, true);
    const olds = near.filter((_, i) => verdicts[i] === 'correction');
    if (ok && olds.length) this.supersede(username, kind, olds);
    return ok;
  }

  /** 把被新说法更正掉的旧值标「已更正」（留档不删·不再注入；at+正文精确定位）。 */
  private supersede(username: string, kind: MemoryKind, olds: MemoryItem[]): void {
    const d = this.load();
    const u = d.users[username];
    if (u && markSuperseded(kind === 'preference' ? u.preferences : u.facts, olds, Date.now())) this.save(d);
  }

  /**
   * 记忆三b·候选的**同类近义**既有条目（addAuto 的判等内核·与 findNearDuplicates 逐字节同口径）：
   * 注入嵌入 → 与候选向量余弦≥NEARDUP_COSINE 的条目；没注入/抛错 → 回退**双向** token 覆盖都≥NEARDUP_TOKEN 的条目。
   * 只比同一类（事实/偏好各自比·与体检分组不跨类一致），只比**仍有效**的条目（已被更正的旧值不参与——否则「改回原来的值」会被那条旧值当成重复挡掉）。
   * 空文本/无既有/任何异常 → []（放行）。**绝不改库、绝不碰确定性去重层 isCovered/filterUncovered。**
   */
  private async nearDuplicatesAuto(username: string, kind: MemoryKind, text: string): Promise<MemoryItem[]> {
    try {
      const cand = (text || '').trim();
      if (!cand) return [];
      const u = this.get(username);
      const list = liveItems(kind === 'preference' ? u.preferences : u.facts);
      if (!list.length) return [];
      // 向量档：与近义重复体检同口径（bge-small-zh·余弦≥NEARDUP_COSINE）——换个字面几乎不重叠的说法也认得出。
      if (this.embedFn) {
        try {
          const [cv] = await this.embedFn([cand]);
          if (usableVector(cv)) {
            const vecMap = await this.embedItems(list, LOCAL_EMBED_SIG, this.embedFn, cv.length);
            // 向量跑通：与谁都不近义就是空数组 → 放行
            return list.filter((it) => {
              const v = vecMap.get(it);
              return !!v && cosineSim(cv, v) >= NEARDUP_COSINE;
            });
          }
        } catch {
          /* 嵌入抛错 → 落回文字档 */
        }
      }
      // 文字档回退：双向 token 覆盖都≥NEARDUP_TOKEN 才算近义（认得出换语序/少量替换；整句换成完全不同的词认不出，如实放行）。
      const ctok = new Set(tokenize(cand));
      if (!ctok.size) return [];
      return list.filter((it) => {
        const itok = new Set(tokenize(it.text));
        return itok.size > 0 && coverage(ctok, itok) >= NEARDUP_TOKEN && coverage(itok, ctok) >= NEARDUP_TOKEN;
      });
    } catch {
      return []; // 兜底：任何异常都放行照记（绝不吞真新记忆、绝不卡住后台）
    }
  }

  /**
   * 记忆·近义重复体检（#432·**独立于确定性去重层**·只读不删）：把「事实/偏好」里意思相同、只是换了说法的**旧**条目
   * 成组挑出来，供面板逐条确认删除——补上 #431「只拦住新的重复自动记、拦不了此前已积累旧重复」的缺口。判「像不像」：
   *   注入了本地固定嵌入(bge-small-zh) → 用向量余弦（换成完全不同的说法也认得出，method='vector'）；
   *   没注入/嵌入抛错 → 回退**双向** token 覆盖（认得出换语序/近义词少量替换，整句换成完全不同的词认不出，method='token'）。
   * 事实、偏好**各自成组**（不跨类）；组内按「重要优先、其次最新」排序，首条标 keepSuggested（建议保留、用户可改）。
   * 全程 try/catch 兜底：嵌入抛错就地回退文字档，绝不抛给上层。**绝不改库、绝不碰 isCovered/filterUncovered 那层。**
   */
  async findNearDuplicates(username: string): Promise<{ groups: NearDupGroup[]; method: 'vector' | 'token' }> {
    const u = this.injectable(username); // 已被更正的旧值不进体检（它和替代它的新说法本就「像」，摆出来只会诱人删掉留档）
    const all = [...u.facts, ...u.preferences];
    let vecMap: Map<MemoryItem, Float32Array> | null = null;
    if (this.embedFn && all.length >= 2) {
      try {
        vecMap = await this.embedItems(all, LOCAL_EMBED_SIG, this.embedFn); // 复用向量缓存（近义去重固定本地源）；抛错 → 本次整轮回退文字档
      } catch {
        vecMap = null;
      }
    }
    const method: 'vector' | 'token' = vecMap ? 'vector' : 'token';
    const groups: NearDupGroup[] = [];
    for (const kind of ['fact', 'preference'] as const) {
      const list = kind === 'preference' ? u.preferences : u.facts;
      if (list.length < 2) continue;
      let isDup: (i: number, j: number) => boolean;
      if (vecMap) {
        const vv = list.map((it) => vecMap!.get(it));
        isDup = (i, j) => {
          const a = vv[i];
          const b = vv[j];
          return !!a && !!b && cosineSim(a, b) >= NEARDUP_COSINE;
        };
      } else {
        const toks = list.map((it) => new Set(tokenize(it.text)));
        isDup = (i, j) => {
          const a = toks[i];
          const b = toks[j];
          return a.size > 0 && b.size > 0 && coverage(a, b) >= NEARDUP_TOKEN && coverage(b, a) >= NEARDUP_TOKEN;
        };
      }
      for (const idxs of groupNearDuplicates(list.length, isDup)) {
        // 组内「重要优先、其次最新」排序，首条建议保留（用户可改；仅是建议，绝不据此自动删）。
        const ordered = idxs
          .map((i) => list[i])
          .sort((x, y) => Number(!!y.imp) - Number(!!x.imp) || y.at - x.at);
        const items: NearDupItem[] = ordered.map((it, k) => ({
          kind,
          at: it.at,
          text: it.text,
          ...(it.imp ? { imp: true } : {}),
          ...(it.auto ? { auto: true } : {}),
          ...(k === 0 ? { keepSuggested: true } : {}),
        }));
        groups.push({ kind, items });
      }
    }
    return { groups, method };
  }

  /** 列出（供"记忆片段面板"查看/编辑用），含用户画像。 */
  list(username: string): { facts: MemoryItem[]; preferences: MemoryItem[]; profile: string } {
    const u = this.get(username);
    return { facts: [...u.facts], preferences: [...u.preferences], profile: u.profile || '' };
  }

  /**
   * 删除一条记忆（按种类 + 时间戳 at 定位）。返回是否删到。
   *
   * 关键消歧（#434）：add() 用 Date.now() 记 at，**同毫秒批量写入会撞同一个 at**（渠道网关/定时任务里 for 循环
   *   成批 add 尤其常见）。只按 at 定位「首个命中」时，用户在列表里点【第二条】的删除，后端可能删掉排在前面的
   *   【第一条】——把用户的选择做反；而普通删除又不进「已遗忘」墓碑、删错就捞不回。故带上 wantText（用户看到并点的
   *   那条正文）时按 **at+正文** 精确定位，同 at 多条也删中用户真正点的那条；带了正文却一条都不匹配 → 不删（返 false，
   *   绝不退回「按 at 删首个」那正是要根除的误删）；缺正文（其它调用方/老前端）才退回按 at 首个命中（向后兼容）。
   *   归一＝小写+去空白，精确相等、绝不子串误伤。
   */
  remove(username: string, kind: MemoryKind, at: number, wantText?: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const list = kind === 'preference' ? u.preferences : u.facts;
    const want = typeof wantText === 'string' && wantText.trim() ? normText(wantText) : null;
    const i = want
      ? list.findIndex((it) => it.at === at && normText(it.text) === want)
      : list.findIndex((it) => it.at === at);
    if (i < 0) return false;
    list.splice(i, 1);
    this.save(d);
    return true;
  }

  /**
   * 按「归一后文本精确相等」删除记忆条目，命中的**全部**删（不依赖 at 唯一性）。返回删除条数。
   * 存在必要性：add() 用 Date.now() 记 at、同毫秒批量写入会撞同一个 at，remove(at) 只按 at 定位首个命中，
   *   在「同 at 有多条、要删的那条不在首个」时会误删旁边那条。做「按内容精准删某几条出厂原文」这类操作必须
   *   按内容识别、且一次删净所有同文条目，故单开这条确定性接口（归一＝小写+去空白，精确相等、绝不子串误伤）。
   */
  removeByExactText(username: string, kind: MemoryKind, rawText: string): number {
    const key = normText((rawText || '').trim());
    if (!key) return 0;
    const d = this.load();
    const u = d.users[username];
    if (!u) return 0;
    const list = kind === 'preference' ? u.preferences : u.facts;
    let removed = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (normText(list[i].text) === key) {
        list.splice(i, 1);
        removed += 1;
      }
    }
    if (removed) this.save(d);
    return removed;
  }

  /**
   * 记忆·按用户勾选**批量删除**指定条目（#432·kind+at+正文 逐条精确定位）：删掉的正文进「已遗忘」墓碑
   * （可见·可核验·复用记忆六那套，便于事后翻查/兜底）。**只删传进来的这几条**、逐条精确命中才删
   * （没命中就跳过、绝不多删）；**绝不按相似度自动扩删**——「删哪几条」完全由用户在面板逐条勾选决定，这里只忠实执行。
   *
   * 关键消歧（#432 补丁）：add() 用 Date.now() 记 at，**同毫秒批量写入会撞同一个 at**（近义重复恰恰常是同一次
   * 对话批量提取写入的、尤其容易同 at）。若只按 at 定位「首个命中」，用户在面板按【正文】勾「留 A 删 B」时，
   * 后端可能删掉排在前面的 A、留下 B——把用户的选择**做反**。故这里带上正文时按 **kind+at+正文** 精确定位，
   * 同 at 多条也删中用户真正勾的那条；带了正文却一条都不匹配 → 跳过、**绝不退回「按 at 删首个」**（那正是要根除的误删）。
   * 返回真正删掉的正文列表（空＝一条没命中，则不写盘、不留墓碑）。
   */
  removeMany(username: string, targets: Array<{ kind: MemoryKind; at: number; text?: string }>): { removed: string[] } {
    if (!Array.isArray(targets) || !targets.length) return { removed: [] };
    const d = this.load();
    const u = d.users[username];
    if (!u) return { removed: [] };
    const removed: string[] = [];
    for (const t of targets) {
      const kind = t?.kind === 'fact' || t?.kind === 'preference' ? t.kind : null;
      const at = Number(t?.at);
      if (!kind || !Number.isFinite(at)) continue; // 脏目标（无 kind/at）→ 跳过，绝不误删
      const list = kind === 'preference' ? u.preferences : u.facts;
      // 带正文 → kind+at+正文精确定位（同 at 多条也删中用户真正勾的那条）；缺正文（其它调用方）才退回按 at 首个命中（向后兼容）。
      const wantText = typeof t?.text === 'string' && t.text.trim() ? normText(t.text) : null;
      const i = wantText
        ? list.findIndex((it) => it.at === at && normText(it.text) === wantText)
        : list.findIndex((it) => it.at === at);
      if (i < 0) continue; // 没命中（已被删 / at 或正文不对）→ 跳过
      removed.push(list[i].text);
      list.splice(i, 1);
    }
    if (!removed.length) return { removed: [] }; // 一条没删到 → 不写盘、不留墓碑（诚实）
    const now = Date.now();
    const tomb = (u.forgotten ||= []);
    for (const text of removed) tomb.push({ text, at: now });
    if (tomb.length > MAX_FORGOTTEN) tomb.splice(0, tomb.length - MAX_FORGOTTEN); // 只留最近 N 条墓碑
    this.save(d);
    return { removed };
  }

  /**
   * 记忆六·严格遗忘：用户说「忘记 X」→ 据 query **确定性匹配并真删**相关条目（事实/偏好两类），
   * 删掉的正文进「已遗忘」墓碑（visible 已遗忘 态，供面板展示 + 门禁核验「说忘真忘」）。删掉即从库消失，
   * 之后 renderBlock/collectProvenance 自然再也召不到、注不进（杜绝「嘴上说忘、实际还在用」）。
   * 匹配**保守**（宁可不删、绝不误删无关条目）：归一后**双向子串**命中（较短侧≥2 字防单字误伤）或 **token-Jaccard ≥ 阈值**。
   * 返回真正删掉的条目正文列表（供引擎 forget 回执 + 通道诚实告知；空列表＝没找到该忘的、绝不假装已忘、不留墓碑）。
   */
  forget(username: string, query: string): { removed: string[] } {
    const q = (query || '').trim();
    if (!q) return { removed: [] };
    const qn = normText(q);
    if (!qn) return { removed: [] };
    const qtok = new Set(tokenize(q));
    const match = (text: string): boolean => {
      const tn = normText(text);
      if (!tn) return false;
      const minLen = Math.min(qn.length, tn.length);
      if (minLen >= 2 && (tn.includes(qn) || qn.includes(tn))) return true; // 双向子串（较短侧≥2 字，防单字过度匹配误删）
      // token 覆盖（换语序/插字也认得出）：仅当 query token 数达下限才启用，短 query 只走子串、防误伤无关长条目。
      if (qtok.size >= FORGET_COVER_MIN_TOK && coverage(qtok, new Set(tokenize(text))) >= FORGET_COVER) return true;
      return false;
    };
    const d = this.load();
    const u = d.users[username];
    if (!u) return { removed: [] };
    const removed: string[] = [];
    for (const key of ['facts', 'preferences'] as const) {
      const keep: MemoryItem[] = [];
      for (const it of u[key] || []) {
        if (match(it.text)) removed.push(it.text);
        else keep.push(it);
      }
      u[key] = keep;
    }
    if (!removed.length) return { removed: [] }; // 没删到 → 不写盘、不留墓碑（诚实：没找到就是没找到）
    const now = Date.now();
    const tomb = (u.forgotten ||= []);
    for (const text of removed) tomb.push({ text, at: now });
    if (tomb.length > MAX_FORGOTTEN) tomb.splice(0, tomb.length - MAX_FORGOTTEN); // 只留最近 N 条墓碑
    this.save(d);
    return { removed };
  }

  /** T127：记下「交付偏好的首次提示已经给过了」——由真出了文件的那一侧（chat/jobs.ts）回写，之后渲染行不再带·首次（只唠叨一次）。 */
  markDeliveryHinted(username: string): void {
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    if (!u.deliveryHintedAt) { u.deliveryHintedAt = Date.now(); this.save(d); }
  }

  /** 记忆六·可见「已遗忘」态：返回墓碑列表（早→晚），供面板展示「已遗忘：X」，兑现「说忘真忘」可核验承诺。 */
  listForgotten(username: string): ForgottenEntry[] {
    const u = this.load().users[username];
    return u?.forgotten ? [...u.forgotten] : [];
  }

  /**
   * 编辑一条记忆文本（按种类 + 时间戳 at 定位）。返回是否改到。
   *
   * 关键消歧（#434，同 remove）：同毫秒批量写入会撞同一个 at，只按 at 定位会改错条。带上 prevText（这条**改动前**的
   *   原正文，用于识别是同 at 里的哪一条）时按 **at+原正文** 精确定位；带了 prevText 却不匹配 → 不改（返 false）；
   *   缺 prevText（其它调用方/老前端）才退回按 at 首个命中（向后兼容）。rawText 是要改成的新正文。
   */
  update(username: string, kind: MemoryKind, at: number, rawText: string, prevText?: string): boolean {
    const text = (rawText || '').trim().slice(0, MAX_TEXT);
    if (!text) return false;
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const list = kind === 'preference' ? u.preferences : u.facts;
    const want = typeof prevText === 'string' && prevText.trim() ? normText(prevText) : null;
    const it = want ? list.find((x) => x.at === at && normText(x.text) === want) : list.find((x) => x.at === at);
    if (!it) return false;
    it.text = text;
    delete it.auto; // 用户手动编辑 = 接管这条 → 清掉「自动记住」标（变回「我记的」，与手动再录同款口径）
    delete it.supersededAt; // 手动编辑＝重新确认这条 → 撤掉「已更正」、重新注入
    this.save(d);
    return true;
  }

  /**
   * 手动标记/取消一条记忆为"重要"（范式六·可干预：用户也能定哪条优先保留与注入，不只 AI 设）。返回是否改到。
   * 关键消歧（#434，同 remove）：带上 wantText 时按 at+正文精确定位，防同 at 多条标错条；缺正文退回按 at 首个（向后兼容）。
   */
  setImportant(username: string, kind: MemoryKind, at: number, important: boolean, wantText?: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const list = kind === 'preference' ? u.preferences : u.facts;
    const want = typeof wantText === 'string' && wantText.trim() ? normText(wantText) : null;
    const it = want ? list.find((x) => x.at === at && normText(x.text) === want) : list.find((x) => x.at === at);
    if (!it) return false;
    if (important) it.imp = true;
    else delete it.imp;
    this.save(d);
    return true;
  }
  /**
   * 改一条记忆的时效（2026-09-21·面板「长期 / 一事一议 / 有时限」）：裁决在 validity.resolveValidityChange（认不出到期 / 一事一议没话题 → false）；
   * 「已过期」的条目把它改成长期 / 换个日期即恢复。wantText 同 setImportant：同毫秒撞 at 时消歧。
   */
  setValidity(username: string, kind: MemoryKind, at: number, fields: { validity?: unknown; topic?: unknown; validUntil?: unknown }, wantText?: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const list = kind === 'preference' ? u.preferences : u.facts;
    const want = typeof wantText === 'string' && wantText.trim() ? normText(wantText) : null;
    const it = want ? list.find((x) => x.at === at && normText(x.text) === want) : list.find((x) => x.at === at);
    if (!it) return false;
    const span = resolveValidityChange(it, fields);
    if (!span) return false;
    applyValidityTo(it, span);
    delete it.auto; // 用户亲手定了时效＝接管这条
    this.save(d);
    return true;
  }
  /** 旧记忆按时效整理（2026-09-21·只标不删·确定性·幂等，规则在 validity.reclassifyList）：返回改了哪几条（面板列给用户扫一眼）。 */
  reclassify(username: string): Array<{ kind: MemoryKind; at: number; text: string; label: string }> {
    const d = this.load();
    const u = d.users[username];
    if (!u) return [];
    const changed: Array<{ kind: MemoryKind; at: number; text: string; label: string }> = [];
    for (const [kind, list] of [['fact', u.facts], ['preference', u.preferences]] as Array<[MemoryKind, MemoryItem[]]>) {
      for (const it of reclassifyList(list)) changed.push({ kind, at: it.at, text: it.text, label: validityLabel(it) });
    }
    if (changed.length) this.save(d);
    return changed;
  }

  /** 清空记忆：给 kind 只清该类，不给则两类全清（不动用户画像，画像另有编辑入口）。返回清掉的条数。 */
  clear(username: string, kind?: MemoryKind): number {
    this.extractions.cancel(username);
    const d = this.load();
    const u = d.users[username];
    if (!u) return 0;
    let n = 0;
    if (!kind || kind === 'fact') {
      n += u.facts.length;
      u.facts = [];
    }
    if (!kind || kind === 'preference') {
      n += u.preferences.length;
      u.preferences = [];
    }
    this.save(d);
    return n;
  }

  // —— 一键批量导出 / 导入（记忆包，模块D §6.3 四步）——

  /** 把若干记忆项打成固定格式记忆包（剥离时间戳，只留 kind/text/imp）。exportAll / exportMany 共用此处，口径绝对一致。 */
  private packItems(u: UserMemory, want?: Set<string>): MemoryPackItem[] {
    const items: MemoryPackItem[] = [];
    // 记忆一·三段式随包导出：分类/缘由/适用时机在则带上（绝不静默丢失，5f）。
    const packExtra = (it: MemoryItem): Partial<MemoryPackItem> => ({
      ...(it.category ? { category: it.category } : {}),
      ...(it.rationale ? { rationale: it.rationale } : {}),
      ...(it.appliesWhen ? { appliesWhen: it.appliesWhen } : {}),
      ...(it.deliveryFormat ? { deliveryFormat: it.deliveryFormat } : {}), // T127·交付偏好随包走（绝不静默丢失）
      ...(it.deliveryLocation ? { deliveryLocation: it.deliveryLocation } : {}),
      ...(it.validity ? { validity: it.validity } : {}), // 时效 / 情境（2026-09-21）随包走
      ...(it.scopeId ? { scopeId: it.scopeId } : {}),
      ...(it.topic ? { topic: it.topic } : {}),
      ...(it.validUntil !== undefined ? { validUntil: it.validUntil } : {}),
    });
    for (const f of u.facts) if (!want || want.has(`fact:${f.at}`)) items.push({ kind: 'fact', text: f.text, ...(f.imp ? { imp: true } : {}), ...packExtra(f) });
    for (const p of u.preferences)
      if (!want || want.has(`preference:${p.at}`)) items.push({ kind: 'preference', text: p.text, ...(p.imp ? { imp: true } : {}), ...packExtra(p) });
    for (const e of u.archived || []) if (!want || want.has(`archived:${e.at}`)) items.push({ kind: e.kind, text: e.text, ...(e.imp ? { imp: true } : {}), ...packExtra(e), archived: e.reason }); // 归档随包走（2026-09-21）
    if (u.profile && u.profile.trim() && (!want || want.has('profile'))) items.push({ kind: 'profile', text: u.profile.trim() });
    // 品牌风格（模块E §7.1）：仅在用户定制过（已落盘 brandStyle）才多吐一条；本体 JSON 序列化进 text（不改本包结构，line 38 预留口径）。
    if (u.brandStyle && (!want || want.has(BRAND_STYLE_REF))) items.push({ kind: 'brand-style', text: brandStyleSig(u.brandStyle) });
    return items;
  }
  private toPackage(items: MemoryPackItem[]): MemoryPackage {
    return { kind: MEMORY_PKG_KIND, version: MEMORY_PKG_VERSION, exportedAt: Date.now(), count: items.length, items };
  }

  /** 一键批量导出：把该用户全部记忆（事实/偏好/画像）导成固定格式记忆包。 */
  exportAll(username: string): MemoryPackage {
    return this.toPackage(this.packItems(this.get(username)));
  }

  /**
   * 选择性导出（模块D §6.3，与技能/知识对齐）：只导出 refs 指定的记忆项 → 一个记忆包。
   * ref 形如 `fact:<at>` / `preference:<at>` / `profile` / `brand-style`（离散条目以时间戳 at 定位，画像/品牌风格为单值）；
   * 自动忽略非字符串项、不存在的 ref 静默跳过；空 refs → 空包（前端在「未勾选」时本就该拦截）。保持列表原顺序。
   */
  exportMany(username: string, refs: string[]): MemoryPackage {
    const want = new Set((Array.isArray(refs) ? refs : []).filter((x) => typeof x === 'string'));
    return this.toPackage(this.packItems(this.get(username), want));
  }

  /**
   * 导入预扫描（dry-run，模块D §6.3 / 与技能·知识同口径）：**只读、绝不改库**，逐条分类，产出冲突清单供前端裁决。
   *  - 离散条目（fact/preference）＝追加式：与既有同类**正文一字不差**→ identical 自动略过；否则 new。永不 conflict；
   *  - 单值项（profile）：既有为空→ new；正文相同→ identical；不同→ conflict（需选 覆盖/保留）；
   *  - 正文为空或 kind 非法 → invalid。
   */
  previewImport(username: string, items: unknown): MemoryImportPreview {
    const arr = Array.isArray(items) ? items : [];
    const u = this.get(username);
    const factSet = new Set(u.facts.map((it) => normText(it.text)));
    const prefSet = new Set(u.preferences.map((it) => normText(it.text)));
    const curProfile = normText(u.profile || '');
    const curBrandSig = u.brandStyle ? brandStyleSig(u.brandStyle) : ''; // 单值品牌风格的既有签名（未定制＝空）
    const out: MemoryImportPreviewItem[] = [];
    const counts = { new: 0, identical: 0, conflict: 0, invalid: 0 };
    const conflictNames = new Set<string>();
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') {
        out.push({ kind: 'fact', status: 'invalid' });
        counts.invalid++;
        continue;
      }
      const it = raw as { kind?: unknown; text?: unknown };
      const kind: MemoryPackKind | null =
        it.kind === 'fact' || it.kind === 'preference' || it.kind === 'profile' || it.kind === 'brand-style' ? it.kind : null;
      const text = (typeof it.text === 'string' ? it.text : '').trim();
      if (!kind || !text) {
        out.push({ kind: kind || 'fact', status: 'invalid' });
        counts.invalid++;
        continue;
      }
      if (kind === 'profile') {
        const n = normText(text.slice(0, MAX_PROFILE));
        if (!curProfile) {
          out.push({ kind, name: PROFILE_CONFLICT_NAME, status: 'new', incomingLen: text.length });
          counts.new++;
        } else if (curProfile === n) {
          out.push({ kind, name: PROFILE_CONFLICT_NAME, status: 'identical', existingLen: (u.profile || '').length, incomingLen: text.length });
          counts.identical++;
        } else {
          out.push({ kind, name: PROFILE_CONFLICT_NAME, status: 'conflict', existingLen: (u.profile || '').length, incomingLen: text.length });
          counts.conflict++;
          conflictNames.add(PROFILE_CONFLICT_NAME);
        }
        continue;
      }
      if (kind === 'brand-style') {
        // 单值品牌风格：text 是 JSON 本体。解析失败/非对象 → invalid；既有为空 → new；签名相同 → identical；不同 → conflict。
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        if (!parsed || typeof parsed !== 'object') {
          out.push({ kind, name: BRAND_STYLE_CONFLICT_NAME, status: 'invalid' });
          counts.invalid++;
          continue;
        }
        const incomingSig = brandStyleSig(parsed as BrandStyle);
        if (!curBrandSig) {
          out.push({ kind, name: BRAND_STYLE_CONFLICT_NAME, status: 'new', incomingLen: incomingSig.length });
          counts.new++;
        } else if (curBrandSig === incomingSig) {
          out.push({ kind, name: BRAND_STYLE_CONFLICT_NAME, status: 'identical', existingLen: curBrandSig.length, incomingLen: incomingSig.length });
          counts.identical++;
        } else {
          out.push({ kind, name: BRAND_STYLE_CONFLICT_NAME, status: 'conflict', existingLen: curBrandSig.length, incomingLen: incomingSig.length });
          counts.conflict++;
          conflictNames.add(BRAND_STYLE_CONFLICT_NAME);
        }
        continue;
      }
      const set = kind === 'preference' ? prefSet : factSet;
      if (set.has(normText(text.slice(0, MAX_TEXT)))) {
        out.push({ kind, status: 'identical' });
        counts.identical++;
      } else {
        out.push({ kind, status: 'new' });
        counts.new++;
      }
    }
    return { items: out, counts, conflictNames: [...conflictNames] };
  }

  /**
   * 带冲突裁决的批量导入（模块D §6.3 落地核心，与技能/知识同口径）。一次落盘。
   *  - 离散条目（fact/preference）＝追加式：正文与既有/本批同类一字不差 → identicalSkipped；否则新增 added（重新生成唯一 at、保留 imp）；超 MAX_ITEMS 按「重要度+时近」淘汰；
   *  - 单值项（profile）：既有为空 → 写入 added；相同 → identicalSkipped；不同 → 按裁决 overwrite（覆盖既有→overwritten）/ skip|keep（保留现有、不导入→skipped）；
   *  - 正文为空或 kind 非法 → invalid。
   * 裁决来源：resolution.perName[显示名] 优先；否则 resolution.default（缺省 'keep' ＝保守：离散条目照常追加、画像保留现有不覆盖）。
   */
  importWithResolution(username: string, items: unknown, resolution?: ImportResolution): MemoryImportDetail {
    const res: MemoryImportDetail = { added: 0, overwritten: 0, skipped: 0, kept: 0, identicalSkipped: 0, invalid: 0 };
    const arr = Array.isArray(items) ? items : [];
    if (!username || !arr.length) return res;
    const def: ConflictResolution = resolution?.default || 'keep';
    const perName = resolution?.perName || {};
    const d = this.load();
    const u = (d.users[username] ||= emptyMem());
    const factSigs = new Set(u.facts.map((it) => normText(it.text)));
    const prefSigs = new Set(u.preferences.map((it) => normText(it.text)));
    // 离散条目导入用的唯一时间戳计数器（保证本批每条 at 互不相同、且都比既有的新——at 是条目标识，绝不可撞）。
    const maxAt = (list: MemoryItem[]): number => list.reduce((m, it) => Math.max(m, it.at), 0);
    let factTs = Math.max(Date.now(), maxAt(u.facts) + 1);
    let prefTs = Math.max(Date.now(), maxAt(u.preferences) + 1);
    let changed = false;
    let factGrew = false;
    let prefGrew = false;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') {
        res.invalid++;
        continue;
      }
      const it = raw as { kind?: unknown; text?: unknown; imp?: unknown; category?: unknown; rationale?: unknown; appliesWhen?: unknown; deliveryFormat?: unknown; deliveryLocation?: unknown; validity?: unknown; scopeId?: unknown; topic?: unknown; validUntil?: unknown; archived?: unknown };
      const kind: MemoryPackKind | null =
        it.kind === 'fact' || it.kind === 'preference' || it.kind === 'profile' || it.kind === 'brand-style' ? it.kind : null;
      const rawText = (typeof it.text === 'string' ? it.text : '').trim();
      if (!kind || !rawText) {
        res.invalid++;
        continue;
      }
      if (kind === 'profile') {
        const text = rawText.slice(0, MAX_PROFILE);
        const cur = u.profile || '';
        if (!cur.trim()) {
          u.profile = text;
          res.added++;
          changed = true;
        } else if (normText(cur) === normText(text)) {
          res.identicalSkipped++;
        } else {
          const how: ConflictResolution = perName[PROFILE_CONFLICT_NAME] || def;
          if (how === 'overwrite') {
            u.profile = text;
            res.overwritten++;
            changed = true;
          } else {
            res.skipped++; // skip / keep：单值项保留现有、不导入
          }
        }
        continue;
      }
      if (kind === 'brand-style') {
        // 单值品牌风格：text 是 JSON 本体。解析失败/非对象 → invalid；既有为空 → 写入(added)；相同 → identicalSkipped；不同 → 按裁决 覆盖/保留。
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = undefined;
        }
        if (!parsed || typeof parsed !== 'object') {
          res.invalid++;
          continue;
        }
        const incoming = normalizeBrandStyle(parsed);
        const curSig = u.brandStyle ? brandStyleSig(u.brandStyle) : '';
        if (!curSig) {
          u.brandStyle = incoming;
          res.added++;
          changed = true;
        } else if (curSig === brandStyleSig(incoming)) {
          res.identicalSkipped++;
        } else {
          const how: ConflictResolution = perName[BRAND_STYLE_CONFLICT_NAME] || def;
          if (how === 'overwrite') {
            u.brandStyle = incoming;
            res.overwritten++;
            changed = true;
          } else {
            res.skipped++; // skip / keep：单值项保留现有、不导入
          }
        }
        continue;
      }
      const text = rawText.slice(0, MAX_TEXT);
      const sig = normText(text);
      const sigs = kind === 'preference' ? prefSigs : factSigs;
      if (sigs.has(sig)) {
        res.identicalSkipped++;
        continue;
      }
      sigs.add(sig);
      const imp = !!it.imp;
      // 记忆一·三段式随包导入：归一后带上（缺省即无、零回归）。
      const category = normCategory(it.category);
      const rationale = normClause(it.rationale);
      const appliesWhen = normClause(it.appliesWhen);
      // T127·交付偏好随包导入：仍按 add() 那把尺判「是不是默认成文件那条」+ 缺省推断（口径一处、绝不分叉）。
      const isDeliv = category === 'delivery' && isDeliveryFilePref(it.deliveryFormat, it.deliveryLocation, text);
      const extraFields = {
        ...(category ? { category } : {}),
        ...(rationale ? { rationale } : {}),
        ...(appliesWhen ? { appliesWhen } : {}),
        ...(isDeliv ? { deliveryFormat: normDeliveryFormat(it.deliveryFormat, text), deliveryLocation: normDeliveryLocation(it.deliveryLocation, text) } : {}),
        // 时效 / 情境随包导入（2026-09-21）：同一把归一尺（到期已是时间戳则原样认）
        ...(isDeliv ? {} : spanToFields(normalizeValidityFields({ validity: it.validity, scopeId: it.scopeId, topic: it.topic, validUntil: it.validUntil }))),
      };
      // 归档条目随包导入（2026-09-21）：仍进归档表（不注入不召回），原因随带；与在册同文的按 identical 已跳过。
      if (it.archived) { (u.archived ||= []).push({ text, at: kind === 'preference' ? prefTs++ : factTs++, kind, ...(imp ? { imp: true } : {}), ...extraFields, archivedAt: Date.now(), reason: it.archived === 'consolidated' || it.archived === 'manual' ? it.archived : 'overflow' }); res.added++; changed = true; continue; }
      if (kind === 'preference') {
        u.preferences.push({ text, at: prefTs++, ...(imp ? { imp: true } : {}), ...extraFields });
        prefGrew = true;
      } else {
        u.facts.push({ text, at: factTs++, ...(imp ? { imp: true } : {}), ...extraFields });
        factGrew = true;
      }
      res.added++;
      changed = true;
    }
    // 超存储上限（2026-09-21 起不再删）：溢出的整体归档（archive.ts·与 add() 同一口径、可恢复）。
    if (factGrew) archiveOverflow(u, 'fact', u.facts, MAX_ITEMS);
    if (prefGrew) archiveOverflow(u, 'preference', u.preferences, MAX_ITEMS);
    if (changed) this.save(d);
    return res;
  }
}
