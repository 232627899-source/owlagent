// 模型配置类型面（2026-08-23 从 models/store.ts 拆出）：服务商/模型卡/角色指派/专家模式/共享授权的全部类型与
// 常量（推理档位、角色枚举、默认值）——纯声明面。store.ts 保留 ModelStore（存取/
// 校验/解析）并再导出（消费方 import 路径不变）。

export type ProviderType = 'openai-compatible' | 'anthropic' | 'ollama';

/** 服务商类型白名单（读盘时不在此列的记录按历史残留跳过，文件原样保留、绝不改写用户数据）。 */
export const PROVIDER_TYPES: ReadonlySet<string> = new Set<string>(['openai-compatible', 'anthropic', 'ollama']);
export function isKnownProviderType(t: unknown): t is ProviderType {
  return typeof t === 'string' && PROVIDER_TYPES.has(t);
}

/** 专家模式·「服务商+模型」的规范化去重键（换行分隔——服务商 id 是生成串、不含换行，绝不撞键；仅在内存里做勾选集合/汇总模型定位，绝不落盘）。 */
export function expertRefKey(providerId: string, model: string): string {
  return `${providerId}\n${model}`;
}


/**
 * 对话推理强度（OpenAI 兼容通道·DeepSeek 官方格式）：输入栏那枚「推理」芯片的档位。
 * 取值是「统一档位」的超集（auto/low/medium/high/xhigh/max）：各家只认其中一段，由 models/reasoning.ts 的通道档案
 * 决定「这个模型有哪几档、选了要下发什么」——例如 DeepSeek 只有 low/high/max，GLM/豆包/千问只有开/关两档。
 * 谁家的模型有哪几档见 models/reasoning.ts 的 reasoningKindFor（2026-10-17 用户要输入栏能像主流编码客户端那样切）。
 * 只存**用户真设过**的值：没设＝auto，不下发参数，对不用这个功能的用户零行为变化。
 */
export const CHAT_REASONING = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ChatReasoning = (typeof CHAT_REASONING)[number];
export const DEFAULT_CHAT_REASONING: ChatReasoning = 'auto';

/**
 * 模型用途（用户"七类模型·选中即用"）：给每个用途指定一个具体模型，系统该用途即自动用它。
 * 只存"需指定远程模型"的用途——对话＝defaultProvider/Model（既有机制）。
 * 覆盖 生图/编程/视频/语音/音乐 五类（语音、音乐同属「声音」大类），外加 **向量（embedding）**：
 * 缺省＝内置本地中文向量模型（数据不出本机）；用户也可切到自己配置的云端嵌入模型（用户 2026-07-03
 * 「向量模型不能从本地模型和各种配置好的云模型切换」）——不指派即本地，指派即云端，删除所指服务商自动回落本地。
 */
export type ModelRole = 'image' | 'coding' | 'video' | 'threed' | 'voice' | 'asr' | 'music' | 'embedding' | 'translate';
export interface RoleAssignment {
  providerId: string;
  model: string;
}

/**
 * 「本地」哨兵服务商 id（用户 2026-07-08「语音合成模型也要可以选择本地的」）：
 * 语音合成的缺省兜底是**浏览器嗓音**（不是本地），故"清空角色"无法区分"要浏览器"与"要本地 TTS"——
 * 需要一个显式哨兵把 voice 明确钉到本地包。它绝不是真服务商：resolveRole 在 providers 里找不到它 → 返回 undefined，
 * 于是 resolveSpeechGen 走本地分支（localTtsSpeak），云端扫描被跳过。asr/embedding 不需要它（它俩的缺省兜底本就是本地）。
 */
export const LOCAL_ROLE_PROVIDER = 'local';

export interface ProviderConfig {
  id: string;
  type: ProviderType;
  name: string;
  /** 手动命名优先于旧服务商的默认名称迁移，即使用户选择的名字恰好等于旧名称。 */
  userNamed?: true;
  /** 组合密钥导入时可仅勾选一家，后续增删不能把组合误变为单一分组。 */
  zeroTokenCombined?: true;
  baseURL: string;
  apiKeyEncrypted?: string;
  /** 该服务商主模型的上下文窗口（token）。引擎据此换算压缩阈值（字符≈token×2）；不填＝按模型名推断、再不济回退现值。 */
  contextWindow?: number;
  /** 单次最大输出 token（T112·2026-09-05）：用户显式配了才下发给模型；不配＝按模型默认上限、一个参数都不带。
   *  配了也绝不丢字——引擎写到上限会自动「接着写」把长稿续完（见引擎 agenttrunc）。 */
  maxOutputTokens?: number;
  models: string[];
}

/** 专家模式·「服务商+具体模型」引用（用户 2026-07-04：参与会诊要能精确到子模型，而非整家服务商）。 */
export interface ExpertModelRef {
  providerId: string;
  model: string;
}

/**
 * 专家模式（用户 2026-07-04）：按 用户/角色 隔离（存于各自工作区），控制答前更审慎的思考方式。
 *   moaOn＝多模型会诊开关；deepOn＝循环深度思考开关（两者可各自独立开、也可叠加）；
 *   moaModels＝参与会诊的「服务商+具体模型」子集（缺省/空＝每个服务商各取一个代表模型参与，绝不把中转站等一家几十个模型全拉进来）；
 *   synthModel＝「汇总模型」的服务商+具体模型（缺省/未设＝自动，用参与会诊的主模型汇总）。
 * 只存"用户真设过"的字段（全默认＝不落 expert 记录，保持 models.json 精简、对没用专家模式的用户零影响）。
 */
export interface ExpertModeConfig {
  moaOn?: boolean;
  deepOn?: boolean;
  moaModels?: ExpertModelRef[];
  synthModel?: ExpertModelRef;
}

/** 专家模式·面板回显（脱敏，可回前端）：开关 + 已选参与会诊的「服务商+模型」子集 + 汇总模型（null＝自动）。 */
export interface PublicExpert {
  moaOn: boolean;
  deepOn: boolean;
  moaModels: ExpertModelRef[];
  synthModel: ExpertModelRef | null;
}

/**
 * 专家模式·可选模型条目（脱敏）：供前端渲染「参与会诊」勾选框与「汇总模型」下拉。
 * **每个服务商把它名下的每个模型各列一条**（中转站里 52 个模型就 52 条、可各自勾）；
 * isDefault＝该服务商的代表模型（默认排在前、也是"没特意选子集时"缺省参与会诊的那一个）。
 */
export interface ExpertCandidate {
  providerId: string;
  name: string;
  model: string;
  isDefault: boolean;
}

/** 专家模式·下发引擎的已解析连接（含解密密钥，**仅供 spawn 引擎**，绝不回前端）。 */
export interface ResolvedExpertProvider {
  type: ProviderType;
  baseURL: string;
  apiKey?: string;
  model: string;
}

/** 专家模式·下发引擎的完整负载（engine set_expert_mode 消费）：moaProviders＝已解析的参与会诊模型；synthProvider＝汇总模型（null＝自动）。 */
export interface ResolvedExpert {
  moaOn: boolean;
  deepOn: boolean;
  moaProviders: ResolvedExpertProvider[];
  synthProvider: ResolvedExpertProvider | null;
}

export interface ModelsConfig {
  providers: ProviderConfig[];
  defaultProvider?: string;
  defaultModel?: string;
  /** 模型用途分配（七类模型·按用途指定具体模型）：生图/编程/视频/语音 → {providerId, model}。 */
  roles?: Partial<Record<ModelRole, RoleAssignment>>;
  /** 专家模式（多模型会诊 + 循环深度思考）：按 用户/角色 隔离；全默认时不落此字段。 */
  expert?: ExpertModeConfig;
  /** 对话推理强度（认 reasoning_effort 的 OpenAI 兼容通道·目前＝DeepSeek 官方域名）：未设＝auto（不带参、按模型默认）。 */
  chatReasoning?: ChatReasoning;
  /**
   * 中转站媒体模型的「全面参数配置」（用户 2026-07-03「把多模态大模型的所有功能都配置进去」）：
   * 结构＝服务商 id → 模型 id → {参数名: 值}。只存用户在「参数配置」里**显式设过**的媒体模型（生图/视频/语音/音乐）参数，
   * 随对应用途的生成一起注入引擎（imageGen/videoGen/speechGen/musicGen 上挂 userParams）。
   * 只留原始基本类型值（字符串/数字/布尔），引擎侧再按模型 schema 逐一校验规整（选项外/越界的丢弃），双保险不发会被平台拒的参数。
   */
  mediaParams?: Record<string, Record<string, Record<string, unknown>>>;
  /**
   * 火山方舟 Agent Plan 套餐工具开关（用户 2026-07-08「专业数据集和豆包搜索…可以在搜索引擎选项卡和数据集选项卡里面开启和关闭」）：
   * doubaoSearch＝豆包搜索（模型面板「搜索 → 搜索引擎」），proDataset＝专业数据集（模型面板「搜索 → 数据集」）。
   * 两者都靠火山方舟套餐专属密钥（/api/plan/v3）驱动；缺省（未开）时不落此字段，保持 models.json 精简；只存 true（开启），关闭即删键。
   */
  harness?: { doubaoSearch?: boolean; proDataset?: boolean };
}

/**
 * 共享授权（用户 2026-06-30「共享模型」）：把 from 工作区已配置的模型，借给 to 工作区使用。
 * **覆盖式·单一真源（非拷贝）**：只存「谁借给谁」，被共享方读取时实时叠加授权方的当前服务商——
 *   授权方改/删模型，被共享方即时跟随；绝不复制密钥（单一真源，拷贝必漂移）。
 * from/to 都是「工作区键」（默认角色＝用户名、其余＝r:&lt;id&gt;）；取消共享＝删掉对应授权条目。
 */
export interface ShareGrant {
  from: string;
  to: string;
  createdAt: number;
  /**
   * 只共享这些服务商 id（用户 2026-07-01「可以选中具体共享哪一个模型」）：
   *   缺省（undefined）＝共享授权方**全部**服务商（向后兼容老授权/老用例，行为不变）；
   *   有值＝只借这几个服务商（含其密钥与名下全部模型 id，整体一起过去）。
   * 一个授权方对所有被共享对象采用**同一套**所选服务商（口径唯一、面板无歧义）。
   */
  providerIds?: string[];
}

export interface ModelsFile {
  users: Record<string, ModelsConfig>;
  /** 共享授权台账（缺省＝无任何共享）：只在确有共享时写入，没共享的文件分毫不动（保持零行为变化）。 */
  shares?: ShareGrant[];
}

/** 对外脱敏结构：绝不含明文 Key，只标记 hasKey。 */
export interface PublicProvider {
  id: string;
  type: ProviderType;
  name: string;
  baseURL: string;
  hasKey: boolean;
  /** 该服务商主模型的上下文窗口（token）。引擎据此换算压缩阈值（字符≈token×2）；不填＝按模型名推断、再不济回退现值。 */
  contextWindow?: number;
  /** 单次最大输出 token（T112）：面板要回显才能改；没配就不出现这个键。 */
  maxOutputTokens?: number;
  models: string[];
}

export interface UpsertInput {
  id?: string;
  zeroTokenCombined?: true;
  type: ProviderType;
  name: string;
  baseURL: string;
  apiKey?: string;
  /** 该服务商主模型的上下文窗口（token）。引擎据此换算压缩阈值（字符≈token×2）；不填＝按模型名推断、再不济回退现值。 */
  contextWindow?: number;
  /** 单次最大输出 token（T112）：传 0 ＝ 用户要清空、回到「不限制」；不带该键＝完全不动已存值。 */
  maxOutputTokens?: number;
  models: string[];
  /** 与服务商同一次提交。缺少的用途不覆盖已有绑定。 */
  assignments?: Partial<Record<'chat' | ModelRole, string>>;
}

/** 比较两组「所选服务商 id」是否等价：undefined（＝共享全部）只和 undefined 相等；数组按集合比（无视顺序）。 */
export function sameIdSet(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  const sb = new Set(b);
  return a.every((x) => sb.has(x));
}

/**
 * 模型服务商配置存储：按用户隔离，API Key 经保险库加密落盘（09 篇凭据隔离）。
 * P2 先存于应用数据根，后续可迁移至各角色目录。
 */
