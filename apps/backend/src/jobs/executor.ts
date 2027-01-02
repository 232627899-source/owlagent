import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { engineIdleLabel, startEngineNoProgressWatchdog } from '../core/no-progress.js';
import { createLogger } from '../core/logger.js';
// 联网搜索·套餐 Harness（用户 2026-07-12「外部通道/定时任务也要和对话窗口一样联网搜索」）：与网页对话 chat/routes.ts **共用同一** buildHarnessContext——
//   配了豆包搜索(+套餐密钥)就把 doubao_search 暴露给模型（国内直连、无需 VPN）、没配就只留本地 web_search（DuckDuckGo）。两开关都关→undefined、零下发零回归。
import { buildHarnessContext, onChildRawLines, liveFirst, deadMark, stopEngineAndWait, preventsRoundRetry, engineCrashError } from '../core/engine-run.js';
import type { ModelStore } from '../models/store.js';
import { pickRoleModel, resolveChatDefault } from '../models/model-kinds.js';
import { localModelName, registerLocalModels } from '../models/local-deploy.js'; // 部署本地模型：拉好的模型登记进本工作区（各面同一处）
import { MEMORY_TODO_TOOLS, JOB_UNCARRIED_TOOLS } from '../tools/face-tools.js'; // 各面「接不住结果的工具」同一处真源（假回执防线）
import type { MemoryStore } from '../memory/store.js';
import type { JobExecutor } from './scheduler.js';
import { mediaForTurn } from '../chat/mediaresolve.js';
import { stripThink } from '../core/text-clean.js';
import { usernameForWorkspaceKey } from '../core/workspace-key.js'; // T131：记账反查拥有者账号（单源）
import { UsageAcc, parseUsageEvent, type UsageRecordBits } from '../chat/usage-collect.js'; // T146：模型调用维度台账（六面共用一把尺）
import { acquireEngineSlot } from '../core/fair-gate.js';
import { outboundPolicyFor } from '../core/outbound.js';
import { enterInflight } from '../runtime/inflight.js'; // T94：定时任务在跑时关停要等它到检查点
import { trackEngineChild } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账
import type { ConversationStore, StoredMessage } from '../chat/conversations.js';
// 实时旁观镜像（用户 2026-07-05「让普通用户实时看到 AI 干活过程·定时任务也一样」）：定时任务到点在后台跑引擎时，
//   把过程"直播"进对话作业管理器，供用户自己的网页端订阅旁观。仅 registerMirror 一个入口，纯显示、绝不触发任何副作用（见 chat/jobs.ts）。
import type { ChatJobManager } from '../chat/jobs.js';
import type { MediaStore } from '../media/store.js';
import { engineMediaAccess, mediaAccessForWorkspace } from '../media/access.js';
import { MIN_IMAGE_BYTES } from '../media/store.js';
import type { OutputStore } from '../chat/outputs.js';
import type { ScheduledInbox } from '../chat/scheduled-inbox.js';
import type { PendingDeliverMeta } from './pending-delivery.js'; // T141：排队件来历（TTL 档/同名折叠/归档回写目标任务）
import type { ToolSettingsStore } from '../tools/store.js';
// 角色人设(system) + 已启用技能(skills)：与网页对话/外部通道同口径注入——纯提示上下文、零能力变更（绝不碰下方 allow_* 安全红线）。
import type { PersonaStore } from '../personas/store.js';
import { sharedSkillsKeyFor, SKILL_TURN_BUDGET_MS, type SkillsStore } from '../skills/store.js';
// 全局上下文预算仲裁：人设+技能+记忆在一个总预算内统一取舍，与网页对话/官方网关/个人微信**共用同一处**（context/budget.ts·DRY 收口·杜绝两套实现漂移）。
import { arbitrateContextBudget, contextBudgetFor, memoryCandidate, recombineMemoryTiers } from '../context/budget.js';
import { chainContextWindow } from '../context/model-window.js'; // C16：整条回退链的窗口——认不出就按不知道处理（并如实报一行）
// 知识库（RAG）：与网页对话/官方网关**共用同一条统一知识网关**（knowledge/gateway.ts·gatewayAssemble 向量优先·关键词兜底·无库/未命中→空块）。
//   用户「定时任务和对话窗口一样」——到点跑引擎时，也按本角色的知识库以任务指令作检索、把命中的资料并进记忆桶注入，
//   与它已注入的「记忆」对称（同属"用户存下来供作答的资料"，只注入记忆却独漏知识库＝不对称遗漏）。缺省 deps→不注入·逐字节零回归。
import { gatewayAssemble, gatewayCreateBatchId, gatewayCreateEntries, gatewayCreateFailureNote, supersedeMissNote } from '../knowledge/gateway.js';
import { issueKnowledgeGrant } from '../knowledge/search-grants.js'; // 2026-09-21 干活中途查知识库的检索票
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
// 品牌风格下发口径（LOGO/品牌色/来源水印）与对话/图/改图/导出**共用同一份**（chat/brand-style.ts·同一逻辑只留一处）：
//   用户 2026-07-02「定时任务·外部通道出海报也要和真人在对话窗口直接对话一样自动放 LOGO」——定时任务到点跑引擎时，
//   把该角色配置的标准 LOGO/品牌色随 payload 下发，设计类出稿/出图便自动叠 LOGO（应用内对话与外部通道共用这一次引擎跑，一处修全通道生效）。
import { resolveBrandStyle } from '../chat/brand-style.js';
import { resolveDocFormat, resolvePptFormat, systemWithDocStyle } from '../chat/doc-format.js';
import { resolveVideoFormat } from '../chat/video-format.js';
import { resolveAnimationFormat } from '../chat/animation-format.js';
// 定时任务→外部通道 主动推送/补发「产物」（图片/文件/视频→.mp4 文件）的统一形状——与各网关既有交付方法同形（同一逻辑只留一处）。
import type { ChannelProducts } from '../channels/channel-products.js';
import { hasChannelProducts } from '../channels/channel-products.js';
// 过程回看（2026-09-15）：每一跳把给人看的过程四类（状态 / 工具调用 / 工具结果 / 出错）落一份有界、已脱敏的日志，面板按运行记录只读回看。
import { resolveAppDataRoot } from '../config/paths.js';
import { RunStepsWriter, runStepsFile } from './run-steps.js';

const log = createLogger('jobs-executor');

/**
 * 定时任务里一律关掉的「写记忆 / 写待办」四件工具（2026-09-15）。这一面不落记忆与待办（下方 consume 只收产出类事件，
 * 到点也只读记忆、不提取），工具留着就会对模型回「好的，我记住了」「已记进待办」而实际什么都没存——假回执，
 * 成品里还可能把这句假话发给用户。用户 2026-09-16 拍板：定时任务的记忆与待办保持只读。
 * 名单本身收在 tools/face-tools.ts（各面「接不住结果的工具」同一处真源），这里原名转出、老引用不动。
 */
export const JOB_WRITE_BACK_TOOLS: readonly string[] = MEMORY_TODO_TOOLS;

/** 外部通道（产出去向＝这些之一 → 投递回该通道，走注入的 ChannelDeliver）。其余一律当「应用内对话」。 */
export const EXTERNAL_CHANNELS = ['个人微信', '企业微信', '钉钉', '飞书'];

/**
 * 定时任务执行器（真引擎集成）：以某用户身份把任务 prompt 喂引擎跑一轮，收集产出做成"运行摘要"归档。
 *
 * 复用现有对话执行通路：解析该用户的服务商/模型回退链 + 注入长期记忆，spawn `owlagent_engine.cli chat`、
 * 收集 newline-JSON 事件（delta 文本 / file 文档 / image 图 / error），关闭时拼成摘要。
 *
 * v1：产出"仅留存"（摘要进运行历史，外部投递随通道模块接入）；不开生图（imageGen=null，省额度、更稳）。
 * ⚠️ 真到点触发→真出产物 的端到端只能在部署后真机验（需真模型/真 API）；本文件逻辑经 tsc + 部署步真机"立即运行一次"核验。
 */

/** 与 chat 路由同口径的引擎启动配置（UTF-8、Windows PATH 修正、系统代理透传）。
 *  导出供后台媒体任务扫描器（media/task-scanner.ts spawn `media-poll`）复用同一份口径（同一逻辑只留一处·免漂移）。 */
import { turnKbQuery } from '../knowledge/fusion.js'; // 检查系统本身的一轮不预取知识库（与网页对话同一把尺·2026-09-28）
import { engineSpawnConfig, jobWorkspaceRoot } from '../core/engine-run.js'; // 引擎拉起配置（全后端归一·2026-08-25）+ 定时任务私有工作区（2026-09-16）
import type { UsageRecorder } from '../usage/store.js'; // T146：六面记账点共用的记账依赖面（唯一真源）
export { engineSpawnConfig }; // 原样再导出（task-scanner 等消费方 import 路径不变）

interface EnginePayload {
  outboundPolicy?: { allowPrivate?: boolean };
  providers: unknown[];
  /** 无人值守耐心档（用户 2026-08-12「API 不稳定任务就失败」）：true＝引擎把连接重试/就地重连的耐心拉长
   *  （没人在旁边重发，一次 API 抖动不该判死任务）。纯耐心参数·不碰任何安全闸；网页对话不传＝有人档。 */
  unattended?: boolean;
  /** 专家模式（用户 2026-07-04）：多模型会诊 + 循环深度思考负载。安全无虞——只多做几次模型调用后把结论并进系统提示，
   *  不引入任何高危工具（工具集与红线全不变），故与上方"刻意不带高危开关"的安全红线不冲突（详见 payload 装配处注释）。 */
  expert?: unknown;
  messages: { role: string; content: string }[];
  memory: string;
  imageGen?: unknown;
  videoGen?: unknown;
  threedGen?: unknown;
  musicGen?: unknown;
  speechGen?: unknown;
  logo: null;
  /** 品牌风格（标准 LOGO / 品牌色 / 来源水印）——与对话同口径下发，设计类出图/出稿自动放 LOGO。关闭品牌且无水印时为 null（不下发）。 */
  brandStyle?: Record<string, unknown> | null;
  docFormat?: unknown;
  pptFormat?: Record<string, unknown>;
  videoFormat?: unknown;
  animationFormat?: unknown;
  /** 本轮媒体允许段：由后台可信账号/角色目录恢复，绝不从任务 prompt 取属主。 */
  mediaAccess?: { enforce: boolean; allowedSegments: string[] };
  /** 工具/插件纳管（#437）：本角色关掉的引擎工具真名（cli.py 读 req.disabled_tools → set_disabled_tools）。只做减法·空/缺＝不关任何工具·零回归；绝不放开定时任务本就不带的高危开关（红线不变）。 */
  disabled_tools?: string[];
  /** 干活中途查知识库的检索票（2026-09-21）：定时任务只读知识库，票→本角色工作区；缺＝两件查库工具不暴露。 */
  kb_grant?: string;
  rpa_ws?: string; // 到点跑的 RPA 流程按哪个工作区找（2026-09-23·与面板同一把工作区键）
  skills_on_demand?: Array<{ name: string; text: string }>; // MEM-01：本轮只列了名字的技能全文（2026-09-23）
  memory_on_demand?: Array<{ name: string; text: string; note?: string }>; // 这一轮没展开的敏感记忆（2026-09-25 自检 F-09·引擎 load_rules 取）
  /** 工具·出厂参数覆盖（#438 Part C）：全局管理员配置（纯出稿参数：字体/颜色/追加文本/夹范围数字），cli.py 读 req.tool_overrides → tooloverrides.set_overrides。缺/空＝全出厂·零回归；不涉任何高危能力，上方安全红线分毫不变。 */
  tool_overrides?: Record<string, unknown>;
  /** 模块4 角色人设：本角色选中的人设描述，引擎作 caller_system 注入（cli.py 读 req.system）。与网页对话/外部通道同口径——
   *  定时任务到点也「和真人在对话窗口一样」用该角色口吻作答。纯提示上下文·不碰上方 allow_* 安全红线（绝不因此获得任何高危能力）。空→不下发·零回归。 */
  system?: string;
  /** 模块6 技能：本角色「已启用」技能渲染块，引擎注入稳定层让 AI 主动复用工作流（cli.py 读 req.skills）。与网页对话/外部通道同口径。
   *  纯提示上下文·内部已按技能预算截断·不引入任何工具/能力开关。空→不下发·零回归。 */
  skills?: string;
  /** 联网搜索·套餐 Harness（用户 2026-07-12「和对话窗口一样联网搜索」）：{doubaoSearch,proDataset,planKey?}。引擎据此把豆包搜索 doubao_search /
   *  专业数据集 search_pro_dataset 暴露给模型（仅当对应开关开 且 拿到套餐密钥）。豆包搜索走国内端点、无 VPN 也能用；本地 web_search 恒在（没配套餐时的兜底）。
   *  安全无虞——只是多一个「联网查资料」的只读工具，绝不碰上方 allow_* 高危红线。两开关都关→undefined、不下发、逐字节零回归。 */
  harness?: { doubaoSearch: boolean; proDataset: boolean; planKey?: string };
}

/** 图片落盘装置（产出去向＝对话窗口时用）：把引擎吐的图 base64 落成同源小 URL，供写进会话消息。缺省不装＝老行为（只计数）。 */
interface ImageCapture {
  media: MediaStore;
  outputs?: OutputStore;
  profileDir: string;
  workspaceKey?: string;
  convId?: string;
}
/** 「存入知识库」事件收下的一条（字段口径与对话窗口的入库一致：正文不在这里截短，长度上限由知识库自己按「截断打标」处理）。 */
export interface KnowledgeWrite {
  title: string;
  content: string;
  tags: string[];
  source?: string;
  /** 改口径：这条取代同一个库里哪条旧的（2026-09-27 本机自检 F-15）。 */
  supersedes?: string;
  /** 引擎定好的条目号（回执里已给出·2026-09-28 本机自检 F-15）。 */
  id?: string;
}

/** 引擎 knowledge 事件的四个字段 → 待落库的一条；缺标题或正文返回 null。纯函数（执行器与测试共用）。 */
export function knowledgeWriteOf(f: { id?: unknown; title?: unknown; content?: unknown; tags?: unknown; source?: unknown; supersedes?: unknown }): KnowledgeWrite | null {
  if (typeof f.title !== 'string' || !f.title || typeof f.content !== 'string' || !f.content) return null;
  return {
    title: f.title,
    content: f.content,
    tags: Array.isArray(f.tags) ? f.tags.filter((t): t is string => typeof t === 'string') : [],
    ...(typeof f.source === 'string' && f.source ? { source: f.source } : {}),
    ...(typeof f.supersedes === 'string' && f.supersedes ? { supersedes: f.supersedes.slice(0, 80) } : {}),
    ...(typeof f.id === 'string' && f.id ? { id: f.id.slice(0, 40) } : {}),
  };
}

interface EngineRunResult {
  summary?: string;
  /** AI 在这一轮调「存入知识库」收下的条目：只随成功收尾带出，执行器据此经统一知识网关落库（用户 2026-09-16 拍板「和对话窗口一致」）。 */
  knowledgeWrites?: KnowledgeWrite[];
  /** 部署本地模型（2026-09-18）：这一轮 AI 用 Ollama 拉取完成的模型名——成败都带出（模型已真下到本机），执行器逐轮登记进本工作区模型列表。 */
  localModels?: string[];
  fullText?: string;
  /** 落盘后的图片同源 URL（装了 ImageCapture 才有；否则为空数组、只在摘要里计数）。 */
  images?: string[];
  /** 落盘后的视频同源 URL（装了 ImageCapture=回投对话时才有）——**和真人在对话窗口直接对话一样**：定时任务生成的视频
   *  直接在对话里用 <video> 内联播放、随对话持久化刷新仍在。发外部通道时为空（走 products.files 的 .mp4 真发）、仅注脚里计数。 */
  videos?: string[];
  /** 落盘后可下载的文档卡片（Word/PPT/Excel/PDF…）：小 URL + 文件名——**和真人在对话窗口直接对话一样**，
   *  定时任务做的文件直接在对话里能下载（装了 ImageCapture=回投对话时才有；发外部通道时为空、仅在注脚里计数）。 */
  docs?: Array<{ url: string; name: string; mime?: string; ext?: string }>;
  /** 文档/视频产出的**如实说明**（未随对话下发下载卡时，至少诚实告知在「定时任务」运行记录里可查）。 */
  fileNote?: string;
  /** 产出去向＝外部通道时收集的**原始字节产物**（图片/文件/视频→.mp4）：供投递器把文件真发到微信/企微/钉钉/飞书。
   *  仅 wantProducts（发通道）时收集；回投应用内对话走上面的 images/docs（媒体 URL）路径、products 恒 undefined＝零回归。 */
  products?: ChannelProducts;
  error?: string;
  /** 失败是否「瞬时类」（用户 2026-08-12「API 不稳定任务就失败」）：网络断/超时/5xx/限流/模型挂死＝true——
   *  调用方据此**整轮自动重跑**（产物只在成功时统一投递，重跑绝不重复发件）；鉴权失效/参数错/地区受限＝false（重跑无意义）。 */
  transient?: boolean;
  /** T146 模型调用维度台账：本轮（含工具往返各轮、回退换家轮）token/首字/回退跳数的累加结果。
   *  引擎没吐 usage 事件时为 undefined → 记账退回字符口径（老行为逐字节一致）。 */
  usage?: UsageRecordBits;
}

/** spawn 引擎跑一轮、收集事件 → 产出摘要或错误。失败不抛、统一以 {error} 返回。cap 装上则顺带把图落盘成同源 URL。
 *  wantProducts＝true（发外部通道）时，另把图片/文件/视频的**原始字节**收进 result.products，供投递器真发到通道。
 *  导出只为单测能直接真跑看门狗这一段（经执行器跑会多等 45 秒的整轮重跑间隔）。 */
export function runEngineToSummary(
  py: string,
  engineDir: string,
  childEnv: NodeJS.ProcessEnv,
  payload: EnginePayload,
  cap?: ImageCapture,
  wantProducts?: boolean,
  /** 实时旁观镜像（用户 2026-07-05）：每读到一条引擎**原始事件行**就回调一次，供把过程"直播"给用户自己的网页端。
   *  缺省 undefined＝逐字节零回归（不回调、行为与从前完全一致）。回调自身异常绝不影响本作业主流程（已 try/catch 吞掉）。 */
  onLine?: (rawLine: string) => void,
): Promise<EngineRunResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'chat'], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ error: '引擎启动失败：' + (e as Error).message });
      return;
    }
    // —— 无进展看门狗（用户 2026-08-11「定时任务的引擎也要防挂死」）：与对话窗口/知识库整理同款——
    //   本函数先前只在 child 'close'/'error' 时 resolve，引擎若挂在一次永不返回的模型调用上（服务端慢滴漏、
    //   socket 级超时永不触发），子进程不退出 → close 永不触发 → 本 Promise 永不 resolve → 上层 finally{release()}
    //   永不执行 → 全后端唯一的引擎名额池被泄漏占用，反复挂死会把网页对话/外部通道/定时任务一起饿死。
    //   这里加：引擎任何输出都刷新计时；连续 NO_PROGRESS_MS 零输出＝判卡死 → 杀子进程并如实报错（触发 close → done）。
    //   done() 幂等，清看门狗、防重复 resolve。定时任务不做断点续做（无 kb_resumable 语义），超时即如实收尾。
    let resolved = false;
    let stopping = false;
    let effects = false;
    let completed = false;
    const done = (r: EngineRunResult): void => {
      if (resolved) return;
      resolved = true;
      watchdog.stop();
      if (r.error && r.transient && (effects || stripThink(text).trim())) {
        r = { ...r, transient: false, error: r.error + '。本轮已有操作或输出，未自动重复执行。' };
      }
      // T146：成功、出错、被看门狗杀掉——不管哪条收尾路径，这一轮真烧掉的 token 都随结果带出去记账
      //   （失败轮同样花了钱，漏记就是少算钱）；引擎没吐 usage 时 usage 恒 undefined＝老行为逐字节一致。
      resolve({ ...r, ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}), ...(localModels.length ? { localModels } : {}) }); // 拉好的本地模型成败都带出去登记
    };
    const watchdog = startEngineNoProgressWatchdog((idle) => {
      if (resolved) return;
      log.warn('定时任务引擎连续 ' + engineIdleLabel(idle) + '零输出，终止子进程');
      stopping = true;
      void stopEngineAndWait(child).then(exited => done({
        error: exited ? '引擎长时间无响应，已中止本次任务' : '引擎长时间无响应，未确认旧进程已退出',
        transient: exited,
      }));
    });
    let text = '';
    const files: string[] = [];
    let videos = 0;
    let imageCount = 0;
    const imageUrls: string[] = [];
    // 回投对话时落盘的视频同源 URL（装了 cap 才落）：随消息用 <video> 内联播放（和真人对话窗口 chat/jobs.ts 同一条管道）。
    const videoUrls: string[] = [];
    // 落盘成下载卡片的文档（Word/PPT/Excel/PDF…）：装了 cap（回投对话）才落，供随消息下发"下载卡片"。
    const docItems: Array<{ url: string; name: string; mime?: string; ext?: string }> = [];
    // 发外部通道用的原始字节产物（wantProducts 才收）：图片/文件；视频折成 .mp4 塞进 prodFiles（与 gateway-reply 交互路径同一约定）。
    const prodImages: Array<{ b64?: string; mime?: string }> = [];
    const prodFiles: Array<{ name?: string; mime?: string; ext?: string; b64?: string }> = [];
    let err = '';
    let errTransient = false;  // 失败是否瞬时类（引擎 error 事件带 transient 字段；看门狗杀进程＝挂死也算瞬时）
    const knowledgeWrites: KnowledgeWrite[] = []; // 「存入知识库」收下的条目：只随成功收尾交出（失败轮不落、重跑不重复落）
    const localModels: string[] = []; // 部署本地模型：拉取完成的模型名（成败都随结果带出，执行器据此登记）
    const usageAcc = new UsageAcc();  // T146：本轮每次模型调用的 token/首字/回退跳数逐条累加
    const consume = (line: string) => {
      const s = line.trim();
      if (!s) return;
      try {
        const ev = JSON.parse(s) as {
          type?: string;
          text?: string;
          name?: string;
          b64?: string;
          ext?: string;
          mime?: string;
          error?: string;
          transient?: boolean;
          images?: Array<{ b64?: string; mime?: string; url?: string }>;
          video?: { b64?: string; mime?: string };
          title?: unknown;
          content?: unknown;
          tags?: unknown;
          source?: unknown;
        };
        // T146 模型调用记账事件：累进本轮账本即返回——纯服务端信号，不参与正文/产物/错误任何判定。
        //   ★每一轮（含工具往返、回退换家）都真烧了钱，逐条累加，绝不漏记。
        if (!ev?.type) return;
        watchdog.touch();
        if (ev.type === 'done') { completed = true; return; }
        if (preventsRoundRetry(ev)) effects = true;
        if (ev.type === 'usage') {
          usageAcc.add(parseUsageEvent(ev));
          return;
        }
        // 引擎请求重跑，最终还要核对已有输出和工具调用，防止重复投递。
        if (ev.type === 'recoverable_restart') {
          err = (ev.error || '模型调用挂死，需整轮重跑').slice(0, 300);
          errTransient = true;
          return;
        }
        if (ev.type === 'turn_reset') text = '';
        else if ((ev.type === 'delta' || ev.type === 'text') && ev.text) text += ev.text;
        else if (ev.type === 'file' && ev.name) {
          files.push(ev.name);
          // 产出去向＝对话窗口：把文档 base64 落盘成同源小 URL → 随消息出「下载卡片」（和真人在对话窗口直接对话一样：
          //   定时任务做的 Word/PPT/Excel/PDF 直接在对话里点开就能下载，绝不只报个文件名让用户去面板翻）。
          //   与交互对话 chat/jobs.ts 走**同一条下游管道**（media.saveFileB64：任何扩展名放行、只落小 URL 不塞大 base64）。
          //   cap 缺省（发外部通道）时不落卡片，退回下面注脚"去运行记录看"（外部通道的文件投递另做，不假装已附）。
          if (cap && ev.b64) {
            try {
              const url = cap.media.saveFileB64(cap.profileDir, ev.b64, ev.ext || 'bin', ev.mime, ev.name);
              docItems.push({ url, name: ev.name, mime: ev.mime, ext: ev.ext });
            } catch (e) {
              log.warn('定时产出文档落盘失败（本份跳过，仍在摘要里计名）：' + (e as Error).message);
            }
          }
          // 发外部通道：收原始字节，供把文档真发到微信/企微/钉钉/飞书（复用各网关文件直发路径）。
          if (wantProducts && ev.b64) prodFiles.push({ name: ev.name, mime: ev.mime, ext: ev.ext, b64: ev.b64 });
        }
        else if (ev.type === 'video') {
          videos += 1;
          // 产出去向＝对话窗口：把视频 mp4 base64 落盘成同源小 URL → 随消息用 <video> **内联播放**（和真人在对话窗口直接对话一样：
          //   chat/jobs.ts 生成视频就是这么落盘的；刷新后仍在——权威副本在会话库）。绝不再"只 videos+=1 计数、把几 MB 视频字节丢了、
          //   还谎报'已生成视频 N 段（可在运行记录里查看）'"——那份字节本就没处可查。cap 缺省（发外部通道）时走下面的 prodFiles。
          if (cap && ev.video?.b64) {
            try {
              const url = cap.media.saveFileB64(cap.profileDir, ev.video.b64, 'mp4', ev.video.mime || 'video/mp4', '视频');
              videoUrls.push(url);
            } catch (e) {
              log.warn('定时产出视频落盘失败（本段跳过，仍在摘要里计数）：' + (e as Error).message);
            }
          }
          // 发外部通道：视频折成 .mp4 文件（与 gateway-reply 交互路径同一约定），走文件直发通道真发到平台。
          if (wantProducts && ev.video?.b64) {
            prodFiles.push({ name: '视频.mp4', mime: ev.video.mime || 'video/mp4', ext: 'mp4', b64: ev.video.b64 });
          }
        }
        else if (ev.type === 'image' && Array.isArray(ev.images)) {
          imageCount += ev.images.length;
          // 产出去向＝对话窗口：把图 base64 落盘成同源 URL，好写进会话消息、在对话里直接看得见（如定时生成的海报）。
          if (cap) {
            for (const im of ev.images) {
              try {
                if (im.url) { imageUrls.push(im.url); continue; }
                if (!im.b64) continue;
                if (Buffer.byteLength(im.b64, 'base64') < MIN_IMAGE_BYTES) continue; // 空图/坏图不落盘
                const url = cap.media.save(cap.profileDir, im.b64, im.mime);
                imageUrls.push(url);
                // 对话↔生成图的权威记录（浏览器没来得及写盘时可据此自愈，图不再"丢"）。
                if (cap.outputs && cap.workspaceKey && cap.convId) {
                  cap.outputs.record(cap.workspaceKey, cap.convId, { url, mime: im.mime, at: Date.now() });
                }
              } catch (e) {
                log.warn('定时产出图片落盘失败（本张跳过）：' + (e as Error).message);
              }
            }
          }
          // 发外部通道：收原始图字节（跳过空图/坏图与 url 图），供把海报/配图真发到平台。
          if (wantProducts) {
            for (const im of ev.images) {
              if (!im.b64) continue;
              if (Buffer.byteLength(im.b64, 'base64') < MIN_IMAGE_BYTES) continue;
              prodImages.push({ b64: im.b64, mime: im.mime });
            }
          }
        } else if (ev.type === 'local_model_deploy') {
          // 部署本地模型（2026-09-18）：此前这一面不接这个事件——模型拉下来了却不登记，工具还回「正在登记进模型列表」（假回执）。
          const m = localModelName((ev as { model?: unknown }).model);
          if (m) localModels.push(m);
        } else if (ev.type === 'knowledge') {
          // 「存入知识库」（用户 2026-09-16 拍板·和对话窗口一致）：此前这一面不接这个事件，工具回「已提交导入」却什么都没存（假回执）。
          //   这里只收着，成功收尾时随结果交出，由执行器经统一知识网关落库。
          const kw = knowledgeWriteOf({ id: (ev as { id?: unknown }).id, title: ev.title, content: ev.content, tags: ev.tags, source: ev.source, supersedes: (ev as { supersedes?: unknown }).supersedes });
          if (kw) knowledgeWrites.push(kw);
        } else if (ev.type === 'error' && ev.error) { err = ev.error; errTransient = ev.transient === true; }
      } catch {
        /* 非 JSON 行忽略 */
      }
    };
    // 每条原始事件行：本地 consume（收集摘要/落盘/收产物）+ 若装了 onLine，则原样"直播"给镜像（转发出错绝不影响主流程）。
    const feed = (rawLine: string) => {
      if (stopping || resolved) return;
      consume(rawLine);
      if (onLine) {
        try {
          onLine(rawLine);
        } catch {
          /* 实时旁观镜像转发出错绝不影响本作业主流程 */
        }
      }
    };
    const readLines = onChildRawLines(child.stdout, feed);
    child.stderr.on('data', (d: Buffer) => { log.warn('引擎 stderr：' + d.toString('utf-8').slice(0, 160)); });
    child.on('error', (e) => { if (!stopping) done({ error: '引擎运行失败：' + e.message }); });
    child.on('close', (code, signal) => {
      if (stopping || resolved) return;
      const restJe = readLines.takeRest();
      if (restJe.trim()) feed(restJe); // 残行 flush（最后一行没带换行也不丢）
      if (!err && code === 0 && !completed) err = '引擎未返回完成标记，请检查已有结果。';
      if (!err && (code !== 0 || signal)) {
        err = engineCrashError({ code, signal, hasOutput: false }) || '引擎提前退出，本次任务未完成';
        errTransient = code === 75;
      }
      if (err) {
        done({ error: err, transient: errTransient });
        return;
      }
      const parts: string[] = [];
      // 剥离思考过程：定时任务的摘要 / 全文都是给真人看的产出（可能再发微信），不该混进模型 <think> 内心独白。
      const t = stripThink(text).trim();
      if (t) parts.push(t.slice(0, 280));
      if (files.length) parts.push('生成文档：' + files.join('、'));
      if (imageCount) parts.push(`生成图片 ${imageCount} 张`);
      if (videos) parts.push(`生成视频 ${videos} 段`);
      // 文档/视频注脚：已落成"随消息内联/下载"的（docItems 下载卡、videoUrls 内联播放，回投对话时）→ 绝不再说"去面板查"（就和真人对话一样）；
      //   只有没落成的（发外部通道 / 落盘失败那几份）才如实告知去运行记录看，绝不假装已附在对话里，更绝不把已内联的视频谎报成"去运行记录查看"。
      const undelivered = Math.max(0, files.length - docItems.length);
      const undeliveredVideos = Math.max(0, videos - videoUrls.length);
      const noteBits: string[] = [];
      if (undelivered) noteBits.push(`已生成文档 ${undelivered} 份`);
      if (undeliveredVideos) noteBits.push(`已生成视频 ${undeliveredVideos} 段`);
      const fileNote = noteBits.length ? `📎 ${noteBits.join('；')}（可在「定时任务」运行记录里查看）` : undefined;
      done({
        summary: parts.join(' ｜ ') || '已完成（无文本产出）',
        fullText: t,
        images: imageUrls,
        videos: videoUrls.length ? videoUrls : undefined,
        docs: docItems.length ? docItems : undefined,
        fileNote,
        // 发外部通道时把收好的原始字节产物一并交出（回投对话时 wantProducts=false，两数组恒空→products=undefined 零回归）。
        products: wantProducts && (prodImages.length || prodFiles.length) ? { images: prodImages, files: prodFiles } : undefined,
        knowledgeWrites: knowledgeWrites.length ? knowledgeWrites : undefined,
      });
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      stopping = true;
      void stopEngineAndWait(child).then(() => done({ error: '发送任务给引擎失败：' + (e as Error).message }));
    }
  });
}

/**
 * 组装调度器要的执行器：注入 modelStore + memory，按「键」解析模型 + 记忆，跑引擎拿摘要。
 * ⑧：第一个参数（沿用形参名 username）实为该任务所属角色的**工作区键**（默认角色＝用户名）——
 * 故执行器取的模型/记忆即"该角色的"，与对话生成同口径（默认角色沿用既有数据）。
 */
/** 把定时任务产出投递到外部通道（如「个人微信」）。products＝随文本一起真发的图片/文件（海报/文档/音视频…）；返回 {ok, error?}（error 友好可读，记进运行摘要）。 */
export type ChannelDeliver = (
  output: string,
  username: string,
  text: string,
  products?: ChannelProducts,
  /** 产物落盘归属目录（角色/工作区隔离）：企微/钉钉排队 & 微信超窗补发时，把产物字节先存进该用户媒体库拿同源 URL 再排队（绝不把 b64 塞进 pending JSON）。 */
  profileDir?: string,
  /** ★T141：排队件的来历（决定 TTL 档与同名折叠判据·并让归档件能写回来源任务的运行记录）。缺省 kind='brief'＝与旧件同档，逐字节零回归。 */
  meta?: PendingDeliverMeta,
) => Promise<{ ok: boolean; error?: string }>;

/** 执行器的可选依赖：外部通道投递器 + 应用内对话回投（会话库/媒体/图恢复记录/实时收件箱）。都缺省＝退回老「仅留存面板」行为。 */
export interface JobExecutorDeps {
  accounts?: import('../auth/accounts.js').AccountStore;
  deliver?: ChannelDeliver;
  conversations?: ConversationStore;
  media?: MediaStore;
  outputs?: OutputStore;
  inbox?: ScheduledInbox;
  toolSettings?: ToolSettingsStore; // 工具/插件纳管（#437）：定时任务到点按本角色在插件页关掉的工具下发 disabled_tools（缺省→不关任何工具·零回归）
  personas?: PersonaStore; // 角色人设：定时任务到点按本角色选中的人设注入 system——与网页/通道同口径「和对话窗口一样」。缺省→不注入·逐字节零回归。
  skills?: SkillsStore; // 本角色已启用技能：到点按任务文本自动召回该角色技能注入 skills——与网页/通道同口径。缺省→不注入·逐字节零回归。
  /** 实时旁观镜像（用户 2026-07-05）：仅当结果**回投到已存在的发起对话**时，注册一个瞬态镜像作业把过程"直播"给用户自己的网页端。
   *  缺省 undefined＝不注册镜像·逐字节零回归（权威投递路径 deliverJobResult 分毫不变）。绝不为发外部通道/新开对话/无对话的情形注册。 */
  chatJobs?: ChatJobManager;
  knowledge?: KnowledgeStore; // 知识库（RAG）：到点按本角色的知识库、以任务指令作检索注入命中的资料——与网页/官方网关同口径「和对话窗口一样」。缺省→不注入·逐字节零回归。
  vectorIndex?: KnowledgeVectorIndex; // 知识库向量检索（本地固定嵌入）：与 knowledge 配套，向量优先命中；缺省或未就绪→pickKnowledgeForChat 自动回落关键词检索（零回归）。
  /** T131 用量记账：定时任务到点跑引擎也进台账（每轮含重试轮各一条·记到**账号**名下）。缺省→不记账·零回归。 */
  usage?: UsageRecorder;  // T146：记账入参形状收归 usage/store.ts 一处真源（加列不必六处各改一遍）
  /** 引擎替身（只给测试用·2026-09-15）：缺省＝真 spawn 引擎。有了它，测试能截下真正要发出的 payload 与事件流做行为断言，不必读源码文本。 */
  runEngine?: typeof runEngineToSummary;
}

/**
 * 把「存下来的任务指令」包成一条**到点·立即执行**的用户消息（用户 2026-07-02 真机坑「1 分钟后帮我设计一张海报」→
 * 到点非但没设计，反而回「请告诉我到点是哪天几点、我没有定时任务工具无法弹提醒」的定盘星）：
 * 定时任务到点就该**像用户此刻当面请你做这件事一样**——直接动手、该调工具（生图/文档/视频…）就调、产出真成品；
 * 绝不能把它当成"要不要排程 / 提醒"的问题去反问时间、说"没有定时任务工具"、或又去登记一个新任务。触发时刻＝**现在**。
 * 兼顾两类：①要动手做的事（做海报 / 写稿 / 查资料 / 出报表…）→ 立刻做出成品；②纯提醒（提醒吃药 / 开会…）→ 直接把提醒说出来。
 * 抽成纯函数（同一逻辑只留一处·可测·门禁钉死），执行时用它替代「原样把 job.prompt 当用户消息」。
 */
export function buildFireTimePrompt(job: { prompt: string; name?: string }, opts?: { lateNote?: string }): string {
  const task = (job.prompt || '').trim();
  // ★T142 补跑时给模型一句诚实交代：这是补跑、原定几点——照常把活干完，**绝不因为"过了点"就跳过或改成反问用户**。
  //   不是补跑（lateNote 空）时这一句压根不出现，提示词逐字节与从前一致。
  const late = (opts?.lateNote || '').trim();
  return (
    '【定时任务到点·立即执行】现在正是这个定时任务的触发时刻。请把下面这件事，当作用户此刻正当面请你做的事，' +
    '立刻、直接动手完成——该生成图片 / 文档 / 视频就调用相应能力，产出真正的成品，就像用户刚刚亲口对你说这句话一样。\n' +
    '· 如果这是要你**动手做**的事（如做海报、写稿、查资料、出报表），现在就做出成品，别只答应、别只列步骤、别只给方案。\n' +
    '· 如果这只是**提醒**用户去做某事（如提醒吃药、提醒开会），就直接把提醒的话说出来。\n' +
    '· 绝不要把它当成"要不要排程 / 提醒"来处理：不要反问"到点是哪天几点"，不要说"没有定时任务工具、无法自动提醒"，' +
    '也不要再去登记 / 创建新的定时任务——触发时间就是此刻，直接做即可。\n' +
    (late ? `· ${late}——这是一次**补跑**：照常把这件事完整做完，别因为"已经过了点"就跳过、就只说明情况、或改成反问用户。\n` : '') +
    '\n要执行的任务：\n' + (task || '（未填写具体任务）')
  );
}

/** 拼装「回投到对话」的那条助手消息正文：⏰ 前缀点明来自定时任务 + 正文（+ 文档/视频如实说明）。 */
function buildDeliveredContent(jobName: string, text: string, fileNote?: string): string {
  const head = `⏰ 定时任务「${(jobName || '定时任务').slice(0, 60)}」\n\n`;
  const body = (text || '').trim();
  const parts = [head + (body || '（本次没有文字产出）')];
  if (fileNote) parts.push(fileNote);
  return parts.join('\n\n');
}

/** 产出去向路由的判定结果（纯数据，供投递环节消费）。 */
export interface JobOutputRouting {
  /** 归一后的产出去向文字。 */
  out: string;
  /** 是否外部通道（个人微信/企业微信/钉钉/飞书）→ 走 ChannelDeliver。 */
  isChannel: boolean;
  /** 发起任务的那条对话 id（从对话里定的任务才有）。 */
  originConvId: string;
  /** 发起任务的工作区键（回投到哪个用户/角色的会话库）。 */
  wk: string;
  /** 是否具备"回投应用内对话"的条件（有会话库 + 知道工作区）。 */
  canInApp: boolean;
  /** 是否要新开一个对话承接（选了「新建对话窗口」或压根没有发起对话）。 */
  wantNew: boolean;
  /** 最终落到哪条对话（回投＝originConvId；新开＝新 id）。 */
  targetConvId: string;
  /** 产物落盘归属目录（角色/工作区隔离）。 */
  profileDir: string;
}

/**
 * 产出去向路由（纯函数·可测·用户 2026-07-02 真机坑「定时任务没发到当前对话窗口」的定盘星）：
 * - 外部通道（个人微信/企业微信/钉钉/飞书）→ isChannel，走注入的 ChannelDeliver。
 * - 其余（含「当前对话窗口」/空/自由词）→ 应用内对话：有发起对话就回投那条、否则新开一条。
 * - 明确「新建对话窗口」或压根没有发起对话 → wantNew 开新对话。
 * ★红线：**「当前对话窗口」绝不是通道**，绝不能落进 isChannel 分支——否则会被当外部通道投递、报出「未发到当前对话窗口」。
 */
export function resolveJobOutputRouting(
  job: { output?: string; originConvId?: string; originWorkspaceKey?: string; originProfileDir?: string },
  username: string,
  hasConversations: boolean,
  newConvId: () => string = randomUUID,
): JobOutputRouting {
  const out = (job.output || '').trim();
  const isChannel = EXTERNAL_CHANNELS.includes(out);
  const originConvId = (job.originConvId || '').trim();
  const wk = (job.originWorkspaceKey || '').trim();
  const canInApp = !!(hasConversations && wk); // 有会话库 + 知道回哪个工作区，才能回投对话
  const wantNew = out === '新建对话窗口' || !originConvId;
  const targetConvId = wantNew ? newConvId() : originConvId;
  const profileDir = (job.originProfileDir || wk || username || '').trim() || username;
  return { out, isChannel, originConvId, wk, canInApp, wantNew, targetConvId, profileDir };
}

/**
 * 把引擎产出按去向投递，返回追加进运行摘要的「投递注脚」（纯投递逻辑·可测）：
 * - 外部通道 → ChannelDeliver，成败如实记（绝不假装已发）。
 * - 应用内对话 → 写服务端权威会话库（刷新即在）+ 塞实时收件箱（用户正开着页面时当场弹出来）。
 * - 都不满足（无会话库/拿不到工作区）→ 退回老行为，仅面板留存（空注脚）。
 */
export async function deliverJobResult(
  routing: JobOutputRouting,
  job: { id: string; name: string },
  result: {
    fullText?: string;
    images?: string[];
    videos?: string[];
    docs?: Array<{ url: string; name: string; mime?: string; ext?: string }>;
    fileNote?: string;
    products?: ChannelProducts;
  },
  deps: { deliver?: ChannelDeliver; conversations?: ConversationStore; inbox?: ScheduledInbox },
  username: string,
): Promise<string> {
  const { out, isChannel, canInApp, wantNew, targetConvId, wk, profileDir } = routing;
  const { deliver, conversations, inbox } = deps;
  if (isChannel) {
    // 外部通道（在哪个通道建的任务、产出就发回哪个通道）：文本 + 产物（海报/文档/音视频…）一起真发；
    //   成败都如实记进摘要（绝不假装已发；微信受"防打扰窗口"限制时也老实说）。只有文字也能发、只有产物没文字也照发。
    if (deliver && (result.fullText || hasChannelProducts(result.products))) {
      try {
        const dr = await deliver(out, username, result.fullText || '', result.products, profileDir, {
          // 只有产物没正文（一张海报/一份 Word）＝ file 档（放得久一些）；其余定时产出＝ brief 档。
          kind: hasChannelProducts(result.products) && !(result.fullText || '').trim() ? 'file' : 'brief',
          jobId: job.id,
          jobName: job.name,
        });
        return dr.ok ? `（已发送到${out}）` : `（未发到${out}：${dr.error || '失败'}）`;
      } catch (e) {
        return `（发送到${out}出错：${(e as Error).message}）`;
      }
    }
    return '';
  }
  if (canInApp && conversations) {
    // 应用内对话：把结果写进服务端权威会话库（刷新即在）+ 塞进实时收件箱（用户正开着页面时当场弹出来）。
    try {
      const at = Date.now();
      const content = buildDeliveredContent(job.name, result.fullText || '', result.fileNote);
      const images = result.images && result.images.length ? result.images : undefined;
      // AI 生成的视频随消息用 <video> 内联播放——和真人在对话窗口直接对话一样，刷新后仍在（权威副本在会话库）。
      const videos = result.videos && result.videos.length ? result.videos : undefined;
      // AI 生成的可下载文档（Word/PPT/Excel/PDF…）随消息带下载卡片——和真人在对话窗口直接对话一样，刷新后卡片仍在（权威副本在会话库）。
      const docs = result.docs && result.docs.length ? result.docs : undefined;
      const msg: StoredMessage = { role: 'assistant', content, images, videos, docs, at };
      const title = wantNew
        ? job.name || '定时任务'
        : conversations.titleOf(wk, targetConvId) || job.name || '定时任务';
      conversations.appendMessage(wk, targetConvId, msg, { createTitle: title });
      inbox?.enqueue(wk, {
        convId: targetConvId,
        title,
        isNew: wantNew,
        content,
        images,
        videos,
        docs,
        at,
        jobId: job.id,
        jobName: job.name,
      });
      return wantNew ? '（结果已送到新的对话窗口）' : '（结果已回到发起的对话窗口）';
    } catch (e) {
      return `（回投对话失败：${(e as Error).message}；结果仍在「定时任务」运行记录）`;
    }
  }
  // 其余（无会话库/拿不到工作区）：退回老行为——仅留存到面板运行记录。
  return '';
}

/**
 * 定时任务**失败**时的诚实告知（与成功投递 deliverJobResult 对称·绝不让到点结果静默消失）：
 * 之前引擎一出错就只把错误记进「运行记录」，用户在期望看到早报的对话窗口里**干等一份永远不来的结果**、
 * 还以为是"没消息就是没事"——这与全线诚实底线「绝不把失败伪装成成功/绝不让用户被蒙在鼓里」相悖。
 * 现在：把「本轮没能完成 + 原因」如实写进**发起对话**（+ 实时收件箱当场弹），让他在原地就看到"这次没成、为什么"。
 * **刻意只投应用内对话、不主动发到外部通道**（微信/企业微信/钉钉/飞书）：把错误播到群里 / 撞"防打扰窗口"是另一个
 *   产品决定，此处不自动做——外部通道失败仍只留运行记录（与旧行为一致·零回归）。无会话库/拿不到工作区 → 空注脚（同成功路口径）。
 * 任何异常都吞成注脚，绝不因"告知失败"再把整条定时 tick 带崩。
 */
export async function deliverJobFailure(
  routing: JobOutputRouting,
  job: { id: string; name: string },
  errorText: string,
  deps: { conversations?: ConversationStore; inbox?: ScheduledInbox },
): Promise<string> {
  const { isChannel, canInApp, wantNew, targetConvId, wk } = routing;
  const { conversations, inbox } = deps;
  // 外部通道失败：刻意不主动播错误（往群里/撞防打扰窗口报错是另一个产品决定）→ 退回老行为仅面板运行记录留错。
  if (isChannel) return '';
  // 无会话库/拿不到工作区：无处回投 → 空注脚（与成功路口径一致·零回归）。
  if (!(canInApp && conversations)) return '';
  try {
    const at = Date.now();
    const content = `【定时任务：${job.name || '定时任务'}】这次没能完成：${errorText || '未知错误'}\n（已记入「定时任务」运行记录；可稍后重试或检查模型配置。）`;
    const title = wantNew
      ? job.name || '定时任务'
      : conversations.titleOf(wk, targetConvId) || job.name || '定时任务';
    conversations.appendMessage(wk, targetConvId, { role: 'assistant', content, at }, { createTitle: title });
    inbox?.enqueue(wk, { convId: targetConvId, title, isNew: wantNew, content, at, jobId: job.id, jobName: job.name });
    return wantNew ? '（失败说明已送到新的对话窗口）' : '（失败说明已回到发起的对话窗口）';
  } catch (e) {
    // 连"告知失败"这一步也出错：吞成注脚，绝不因此把整条定时 tick 带崩（错误本身仍在运行记录）。
    return `（失败说明也没能回投对话：${(e as Error).message}；错误仍在「定时任务」运行记录）`;
  }
}

export function createJobExecutor(modelStore: ModelStore, memory: MemoryStore, deps: JobExecutorDeps = {}): JobExecutor {
  const { deliver, conversations, media, outputs, inbox, toolSettings, personas, skills: skillsStore, chatJobs, knowledge, vectorIndex, usage } = deps;
  return async (username, job, ctx) => {
    const config = modelStore.getConfig(username);
    const head = resolveChatDefault(config);
    if (!head) return { error: '没有可用的对话模型，任务无法执行' };
    const { provider, model: defaultModel } = head;
    const providers = liveFirst(modelStore, username, [provider, ...config.providers.filter((p) => p.id !== provider.id)]) // 顺带挂密钥巡检结论
      .map((p) => ({
        type: p.type,
        baseURL: p.baseURL,
        apiKey: modelStore.getApiKey(username, p.id),
        ...deadMark(p),
        model: p.id === provider.id ? defaultModel : pickRoleModel(p, 'chat'), // 备用那几家只挑能聊天的模型（纯生图 / 视频服务商不进对话链·2026-09-24 自检 v2·N7）
        contextWindow: p.contextWindow, // T113：定时任务最长跑、最需要大窗口，不带就白配
        maxOutputTokens: p.maxOutputTokens, // T112：改一处先摸全链——对话窗口设了、定时任务不生效＝两套行为
      }))
      .filter((p) => p.model);
    if (!providers.length) return { error: '没有可用的模型' };

    // 安全红线（篇18 §7.9 同级·无人值守不授高危）：定时任务执行的 payload **刻意不带** allow_shell / allow_fs_read /
    //   allow_fs_write / allow_operate / allow_operate_act / allow_browser——引擎侧这些缺省即关(cli.py set_*)。
    //   故即便有人用「提示注入」骗机器人在外部通道里建了个恶意定时任务，到点跑时也只有「聊天＋生图＋生视频」，
    //   绝拿不到跑命令 / 读写删文件 / 操作电脑 / 开浏览器的能力，碰不到本机（堵死「当场不给、改成定时延后借尸还魂」的绕行）。
    //   ⚠️ 谁要往这个 payload 里加上述任何高危开关（如想让定时编程任务能跑命令），必须先过安全评审 + 想清楚注入面，绝不能顺手加。
    // 记忆二·按本角色召回方式（keyword/semantic/hybrid）注入：以任务指令作相关度上下文，renderBlockAuto 读本角色开关 + 已注入的本地固定嵌入；keyword 或嵌入未就绪 → 逐字节回落同步关键词（零回归）。
    //   （2026-08-22：memoryBlock 已下移进下方三路并行 Promise.all——同一次注入、口径不变。）
    // 角色人设 + 已启用技能（与网页对话/外部通道同口径·用户「定时任务和对话窗口一样」）：
    //   · 人设 system：本角色选中的人设文本（同步取·空→undefined 不下发）——让到点作答用该角色口吻，和真人在对话窗口一样。
    //   · 技能 skills：以**原始任务文本**（非"立即执行"框定文本）作相关度、按本角色匹配方式自动召回（keyword 档零模型调用·逐字节零回归；
    //     对话模型档与外部通道同款、任何失败优雅回落 keyword/空）；块内已按技能预算截断。
    //   两者都是**纯提示上下文**，绝不碰上方安全红线：不新增任何工具/能力开关，无人值守场景的授权面分毫不变。缺省 deps→均 undefined、payload 逐字节零回归。
    const systemPrompt = personas?.activePrompt(username) || undefined;
    // 模块G·共享技能库（开发文档 §九）：本人订阅且共享库非空→并入共享技能键（与网页/官方网关/个人微信/接口共用同一处判定 sharedSkillsKeyFor），
    //   让定时任务到点也复用公司下发的标准工作流——与它已注入的「自己工作区技能」对称（都注入了自己的、就不该独漏掉订阅的标准技能）·「和对话窗口一样」；
    //   未订阅/共享库空→undefined→autoInject 走原 2 参路径（逐字节零回归）。纯提示上下文·不碰上方安全红线（不新增任何高危开关）。
    // 知识库（RAG）·与网页对话/官方网关**共用同一条统一知识网关**（gatewayAssemble·向量优先·关键词兜底）：以**原始任务文本**作检索，
    //   命中的资料作「用户存下来供作答的资料」并进记忆桶（memoryFinal）一起走仲裁——与它已注入的「记忆」对称，「和对话窗口一样」。
    //   共享库判定收口在网关内（作用域 account=username·与网页/官方网关同一口径），复用公司下发的标准知识。
    //   无知识库 / 未命中 / deps 缺省 → 空块 → memoryFinal 逐字节等同 memoryBlock（老用户零回归）。纯提示上下文·不碰上方安全红线。
    // ★2026-08-22 三路并行（与网页端/外部通道同法收口）：记忆/技能/知识库互相独立（纯读·向量缓存写入幂等），并行只等最慢一路、结果逐项一致。
    const skillsShared = sharedSkillsKeyFor(skillsStore, username);
    // C16：本轮那条链的上下文窗口（链上最小非零值）。知识条数与总预算据此放开；取最小是因为回退链上
    //   每一家共用同一份 system（知识都在里面），按大窗那家装配的上下文换到小窗那家就是必炸。
    const jobCtxWindow = chainContextWindow(providers, (m) => log.info(m)); // 认不出的家如实报一行（同名只报一次）
    let skillsOnDemand: Array<{ name: string; text: string }> | undefined; // MEM-01：本轮只列了名字的技能全文
    const memScope = { scopeId: `job:${job.id}`, sensitive: 'gate' as const, onDemand: [] as Array<{ name: string; text: string; note?: string }> }; // 敏感记忆这一轮用不着就按需给（2026-09-25 自检 F-09）
    const [memoryBlock, skillsBlock, kbBlock] = await Promise.all([
      memory.renderBlockAuto(username, job.prompt, memScope), // 2026-09-21：一事一议的对话备忘不串进定时任务
      skillsStore
        // T117：定时任务同款首响预算（超预算先起跑·那次判定照旧跑完、结论进缓存供下一轮命中；本路无作业壳故不做当轮补注）。
        ? skillsStore.autoInject(username, job.prompt, { ...(skillsShared ? { extraKeys: [skillsShared] } : {}), budgetMs: SKILL_TURN_BUDGET_MS, onDemand: true }).then((r) => {
            skillsOnDemand = r?.onDemand;
            return r?.block || undefined;
          })
        : Promise.resolve(undefined),
      gatewayAssemble({ knowledge, vectorIndex }, { account: username, workspaceKey: username, channel: 'job', ctxWindow: jobCtxWindow }, turnKbQuery(job.prompt, '')).then((r) => r.block),
    ]);
    // 全局上下文预算仲裁（与网页对话/官方网关/个人微信共用同一处·context/budget.ts）：人设(pinned·恒注入不裁)＋技能＋知识＋记忆
    //   在一个总预算内统一取舍，杜绝「各自封顶后简单拼接、整体过长」。默认预算宽松→正常一律 passthrough·逐字节零回归；
    //   仅极端叠加超长才从低优先级（记忆→知识→技能）让位、人设永不裁；任何异常原样返回（绝不成新单点故障）。
    //   阶段2·§10.3：知识独立中高档（不再并入记忆桶）；passthrough 时 recombineMemoryTiers 逐字节等同旧复合块。
    const budgeted = arbitrateContextBudget([
      { tier: 'persona', text: systemPrompt || '', pinned: true },
      { tier: 'skills', text: skillsBlock || '' },
      { tier: 'knowledge', text: kbBlock || '' },
      memoryCandidate(memoryBlock), // T121：交付口径段进档内恒注入（永不裁）；定时任务不提取记忆，故此处只读不写
    ], contextBudgetFor(jobCtxWindow)); // C16：大窗模型上总预算随之抬高（地板恒为 400000·小窗零回归）
    const brandStyle = resolveBrandStyle(memory, media, username);
    const mediaAccess = mediaAccessForWorkspace(media, username);
    const docFormat = resolveDocFormat(memory, media, username, brandStyle, mediaAccess);
    const pptFormat = resolvePptFormat(memory, media, username, mediaAccess);
    const videoFormat = resolveVideoFormat(memory, media, username, mediaAccess);
    const payload: EnginePayload = {
      outboundPolicy: outboundPolicyFor(deps.accounts?.findByUsername(username)?.role),
      providers,
      // 无人值守耐心档（用户 2026-08-12「API 不稳定任务就失败」）：定时任务没人在旁边重发——引擎据此把
      //   连接重试 12→24 轮、就地重连 4→8 次，配合本层 transient 整轮重跑，API 抖动不再直接判死任务。纯耐心参数、不碰安全闸。
      unattended: true,
      // ★专家模式（用户 2026-07-04）：定时任务到点也照该角色配置的「多模型会诊 / 循环深度思考」更审慎作答（username＝工作区键、隔离同源）。
      //   仅多做几次模型调用＋把结论并进系统提示，**不碰上方安全红线**——绝不因此获得跑命令/读写删文件/操作电脑/浏览器的能力。没设过→null 不下发、零开销。
      expert: modelStore.resolveExpert(username),
      // ★到点即时执行（用户 2026-07-02 真机坑）：绝不原样把 job.prompt 当普通用户消息（模型会又当成"要排程/提醒"去反问时间）——
      //   包成「到点·立即执行」指令，让它就当用户此刻当面请你做，直接动手产出成品（同一逻辑只留一处·buildFireTimePrompt 已门禁钉死）。
      messages: [{ role: 'user', content: buildFireTimePrompt(job, { lateNote: ctx?.lateNote }) }],
      memory: recombineMemoryTiers(budgeted.byTier), // 以任务指令作相关度上下文择优注入记忆（用原始任务文本、不掺"立即执行"框定的噪声）·经全局预算仲裁（正常 passthrough·逐字节零回归）
      // 定时任务也能出图 / 出 PPT 配图 / 做视频（用户 2026-06-15：定时任务也要能做视频）——
      // 与对话/通道同口径解析该用户的生图/视频模型；任务 prompt 不需要图/视频时模型自然不调、不白花额度。
      ...mediaForTurn(modelStore, username).generation(),
      logo: null,
      // ★用户 2026-07-02：定时任务到点做海报/设计类出图，要**和真人在对话窗口直接对话一样**自动把 LOGO 放上去
      //   （直接发消息设计海报会自动叠 LOGO，定时任务/外部通道微信·企业微信·钉钉·飞书也必须一样）。
      //   与对话/图/改图/导出共用同一份 resolveBrandStyle（chat/brand-style.ts）：按本角色（username＝工作区键）配置的
      //   标准 LOGO/品牌色/来源水印下发；品牌关且无水印时返回 null（零回归、不下发）。应用内对话与外部通道同走这一次引擎跑，
      //   故此处一处补齐即所有产出去向统一生效（外部通道投递的是同一引擎产出）。logo 仍为 null＝本轮无用户上传图，标准 LOGO 走 brandStyle.logoB64。
      brandStyle,
      docFormat,
      pptFormat,
      videoFormat,
      animationFormat: resolveAnimationFormat(memory, username, media, mediaAccess),
      mediaAccess: engineMediaAccess(media, mediaAccess),
      // 工具/插件纳管（#437）：定时任务到点也按本角色在插件页关掉的工具下发 disabled_tools（引擎据此从暴露给模型的清单剔除·**只减不增**）。
      //   这只是一份「减法名单」——只可能让本轮暴露的工具更少，绝不会重新打开上方本就不授予的跑命令/读写删文件/操作电脑/浏览器等高危开关，
      //   无人值守场景只会更安全。缺省→空·零回归。
      //   2026-09-15：再叠上 JOB_WRITE_BACK_TOOLS（写记忆 / 写待办四件·这一面不落，留着就是假回执）——同样只减不增。
      //   2026-09-18：再叠上 JOB_UNCARRIED_TOOLS（中止「文件夹整理」任务——这一面从没接过，无人值守也不该替人停掉长任务）。
      disabled_tools: [...(toolSettings?.disabledEngineTools(username) || []), ...JOB_WRITE_BACK_TOOLS, ...JOB_UNCARRIED_TOOLS],
      rpa_ws: username, // 到点跑的流程按本角色工作区找（面板「定时执行」挂进来的就是这个工作区的流程·2026-09-23）
      kb_grant: knowledge ? issueKnowledgeGrant({ account: username, workspaceKey: username, channel: 'job', ctxWindow: jobCtxWindow }) : undefined, // 2026-09-21 干活中途查知识库（只读·与轮前预取同作用域）
      // 工具·出厂参数覆盖（#438 Part C）：全局管理员配置，定时任务到点也同口径下发；没调过→{}＝引擎全出厂·零回归（纯出稿参数·不涉高危能力）。
      tool_overrides: toolSettings?.effectiveOverrides(),
      // 角色人设 + 技能（纯提示上下文·同口径「和对话窗口一样」·经上方全局预算仲裁）：空则不下发、逐字节零回归；两者绝不引入任何高危能力，上方 allow_* 红线分毫不变。
      system: systemWithDocStyle(budgeted.byTier.persona || undefined, docFormat, job.prompt),
      skills: budgeted.byTier.skills || undefined,
      skills_on_demand: skillsOnDemand, // MEM-01（2026-09-23）
      memory_on_demand: memScope.onDemand.length ? memScope.onDemand : undefined, // 这一轮没展开的敏感记忆（F-09）
      // ★联网搜索「和对话窗口一样」（用户 2026-07-12）：定时任务到点跑引擎时，把本角色配的「豆包搜索/专业数据集」套餐开关 + 套餐密钥同口径下发，
      //   引擎据此让模型能像网页对话一样联网查天气/资讯/资料（豆包搜索走国内端点、无需 VPN）。没配豆包搜索→undefined→只留本地 web_search 兜底（正是用户要的「没配就用本地搜索」）。
      //   纯只读联网查询工具·不碰上方安全红线（绝不因此获得跑命令/读写删文件/操作电脑/浏览器能力）。此前定时任务漏传它→国内只有被墙的 DuckDuckGo→联网必失败，这里补齐。
      harness: buildHarnessContext(modelStore, username),
    };
    const { engineDir, py, childEnv } = engineSpawnConfig();
    // 按任务隔离引擎工作区（2026-09-16·三面清单核实时发现）：此前这里不设 OWLAGENT_FS_ROOT，所有用户的定时任务共用 <数据根>/workspace——
    //   甲的未收尾步骤计划 / 草稿续写点 / 抓取台账会被乙的下一次运行读到、还会挡住乙新报的计划。与对话（conv-<id>）同口径各用一份私有目录，
    //   同一任务下一次运行照旧回到自己这份（断点续做不丢）。runEngineToSummary 每次一次性 spawn，env 只作用于这一次，不碰全局共用的常驻工位。
    const jobRoot = jobWorkspaceRoot(childEnv, username, job.id);
    if (jobRoot) childEnv.OWLAGENT_FS_ROOT = jobRoot;

    // ── 先定产出去向（纯函数·可测·「当前对话窗口」绝不当通道），再决定要不要把图落盘（发外部通道无需落盘、省事）──
    const routing = resolveJobOutputRouting(job, username, !!conversations);
    const { isChannel, canInApp, wantNew, wk, targetConvId, profileDir } = routing;
    const cap: ImageCapture | undefined =
      !isChannel && canInApp && media
        ? { media, outputs, profileDir, workspaceKey: wk, convId: targetConvId }
        : undefined;

    // 过全后端共享的公平并发闸（按角色/用户工作区排队）：定时任务到点 spawn 引擎也共用同一个名额池，
    //   与网页对话/接口服务/外部通道一起按人排队——高峰期一堆定时任务齐发也占不满机器、挤不死真人对话。
    //   runEngineToSummary 永远 resolve（自吞所有异常），finally 必到、名额一定归还，绝不泄漏、绝不死锁。
    const priority = ctx?.scheduled ? 'scheduled' : 'interactive';
    let release = await acquireEngineSlot(username, priority);
    // T94：定时任务是最典型的「在跑的活」——它既不算本管理器自有作业（只注册 external 镜像）、也不走通道链，
    //   不在这里登记的话，关停时会报「0 个作业在跑」把正跑到一半的任务直接砍掉。
    const leaveInflight = enterInflight('scheduled');
    let r: EngineRunResult;
    let modelNote = ''; // 部署本地模型没登记上的如实说明（见 registerRoundModels）
    // 实时旁观镜像（用户 2026-07-05「定时任务也要实时看到 AI 干活过程」）：仅当结果**回投到已存在的发起对话**时才直播——
    //   那条对话用户可能正开着，registerMirror 给出一个可订阅的瞬态作业壳子，把引擎原始事件里「给人看的展示事件」转发过去。
    //   发外部通道 / 新开对话 / 无会话库 一律不注册（前端也无处旁观），逐字节零回归。username＝该角色工作区键，默认角色＝账号本身，
    //   正好匹配用户自己网页端按账号的归属过滤；非默认角色不直播＝已知 v1 限制（只是没直播、绝不出错）。镜像只显示、不触发任何副作用（见 chat/jobs.ts）。
    let mirror: ReturnType<ChatJobManager['registerMirror']> | undefined;
    let steps: RunStepsWriter | undefined;
    try {
      if (chatJobs && !isChannel && canInApp && !wantNew) {
        mirror = chatJobs.registerMirror({ username, workspaceKey: wk, convId: targetConvId, model: providers[0]?.model });
      }
      // 镜像和过程记录共用各轮原始事件。初始化也放在名额的清理范围内。
      if (ctx?.runAt) steps = new RunStepsWriter(runStepsFile(resolveAppDataRoot(), username, job.id, ctx.runAt));
      const onLine = steps ? (line: string) => { steps?.feed(line); mirror?.feed(line); } : mirror?.feed;
      // 发外部通道（isChannel）时 wantProducts=true：把图片/文件/视频原始字节收好，供投递器真发到通道（回投对话则走 cap 的媒体 URL 路径）。
      //   装了 mirror 则把引擎每条**原始事件行**"直播"给它（mirror.feed 内只转发展示事件、白名单外一律丢弃，绝不重复副作用）。
      // ★瞬时失败整轮重跑（用户 2026-08-12「API 不稳定任务就失败」）：引擎报 transient（网络断/超时/5xx/限流/模型挂死）时，
      //   不像从前一次失败就判死任务——隔 45s/90s 自动整轮重跑至多 2 次。安全依据：产物只在**成功**后统一投递（见下方 deliverJobResult），
      //   失败轮零产出落袋，重跑绝不重复发件；且每轮都是全新子进程+全新连接+独立看门狗，对持续几分钟的 API 抖动最有效。
      //   非瞬时失败（鉴权失效/参数错/地区受限）照旧一次即收尾、绝不空烧。
      const TRANSIENT_RETRY_WAITS_MS = [45_000, 90_000];
      // T131 记账：executor 的第一形参名叫 username、实为**工作区键**（默认角色＝账号名、其余＝r:<id>）——
      //   账要落到人头上，先反查拥有者；反查不到就原样记回该键（绝不丢账）。
      //   ★每轮各记一条（含重试轮）是刻意的：重试轮也真烧了模型额度，漏记就是少算钱。
      const billTo = usernameForWorkspaceKey(username, { personas });
      const billOnce = (res: EngineRunResult): void => {
        if (!usage) return;
        try {
          // T146：model 以**真正跑的那家**为准（回退换家后不是 providers[0] 了）——要和服务商账单对得上；
          //   token 列由引擎 usage 事件逐轮累加而来，采集不到就一列都不落（绝不用 0 冒充真值）。
          const { model: realModel, ...tok } = res.usage || {};
          usage.record(billTo, {
            model: String(realModel || (providers[0] as { model?: unknown })?.model || ''),
            outChars: (res.fullText || res.summary || '').length,
            ok: !res.error,
            workspaceKey: username,
            source: 'job',
            ...tok,
          });
        } catch { /* 记账失败绝不连累任务 */ }
      };
      const runEngine = deps.runEngine ?? runEngineToSummary; // 测试替身缺省＝真 spawn 引擎
      // 部署本地模型（2026-09-18）：每一轮（含失败轮——模型已经真下到本机）拉好的都登记进本工作区模型列表（登记同一处 models/local-deploy.ts）；
      //   没登记上的如实记一句，随产出与运行记录带给用户。
      const registerRoundModels = (res: EngineRunResult): void => {
        modelNote += registerLocalModels(modelStore, username, res.localModels);
      };
      let round = 1;
      steps?.note('attempt', '开跑', { text: `第 ${round} 轮开跑`, round });
      r = await runEngine(py, engineDir, childEnv, payload, cap, isChannel, onLine);
      billOnce(r);
      registerRoundModels(r);
      steps?.note('attempt_end', '收尾', { text: r.error ? `第 ${round} 轮没成：${r.error}` : `第 ${round} 轮跑完`, round, ok: !r.error });
      for (let retryIdx = 0; r.error && r.transient && retryIdx < TRANSIENT_RETRY_WAITS_MS.length; retryIdx += 1) {
        const waitMs = TRANSIENT_RETRY_WAITS_MS[retryIdx];
        log.warn(`定时任务遇到瞬时失败（${r.error.slice(0, 120)}），${Math.round(waitMs / 1000)} 秒后自动整轮重跑（第 ${retryIdx + 2} 轮）`);
        // 这句重跑说明同时进实时旁观镜像与过程日志（onLine 两边都喂）
        onLine?.(JSON.stringify({ type: 'status', text: `模型暂时不稳定，${Math.round(waitMs / 1000)} 秒后自动重试（第 ${retryIdx + 2} 次）…` }));
        // 退避时引擎已退出。只保留任务租约、关停登记和镜像，重试按原优先级重新排队。
        release();
        await new Promise((res) => setTimeout(res, waitMs));
        release = await acquireEngineSlot(username, priority);
        round += 1;
        steps?.note('attempt', '开跑', { text: `第 ${round} 轮开跑（自动重跑）`, round });
        r = await runEngine(py, engineDir, childEnv, payload, cap, isChannel, onLine);
        billOnce(r);
        registerRoundModels(r);
        steps?.note('attempt_end', '收尾', { text: r.error ? `第 ${round} 轮没成：${r.error}` : `第 ${round} 轮跑完`, round, ok: !r.error });
      }
    } finally {
      leaveInflight();
      release();
      try {
        mirror?.end();
      } finally {
        steps?.close();
      }
    }
    if (r.error) {
      // 引擎出错：绝不再"只记运行记录、发起对话干等一份永远不来的结果"——把「本轮没能完成 + 原因」如实回投发起对话
      //   （与成功投递 deliverJobResult 对称·仅应用内对话、刻意不发外部通道）。failNote 空＝无处回投（外部通道/无会话库）→
      //   退回老行为仅留运行记录（零回归）。summary 记进运行记录只作"失败已告知何处"的线索，status 仍由 error 判为 'error'。
      const failNote = await deliverJobFailure(routing, job, r.error, { conversations, inbox });
      return { error: r.error, summary: failNote || undefined };
    }

    // ── 「存入知识库」落库（用户 2026-09-16 拍板「真入库、和对话窗口一致」）：只落成功那一轮收下的条目，走统一知识网关（落库 + 向量索引同一处），
    //    渠道记为 job；哪条没存成就在产出与运行记录里如实补一句（绝不再像从前那样回「已提交导入」却什么都没存）。
    let kbNote = '';
    for (const k of r.knowledgeWrites || []) {
      const scope = { account: username, workspaceKey: username, channel: 'job' as const };
      const result = knowledge
        ? gatewayCreateEntries({ knowledge, vectorIndex }, scope, k, { batchId: gatewayCreateBatchId(`job:${job.id}`, k) })
        : { complete: false, entries: [], created: 0, total: 0 };
      if (result.complete) log.info(`定时任务「${job.name}」把「${k.title}」完整存入知识库（${result.total} 块）`);
      else kbNote += `\n（${gatewayCreateFailureNote(k, result)}）`;
      const miss = supersedeMissNote(k, result.entries[0] || null);
      if (miss) kbNote += `\n（${miss}）`;
    }
    kbNote += modelNote; // 本地模型没登记上的说明同走这条「如实补一句」（产出与运行记录都带上）

    // ── 产出投递（用户 2026-07-02：结果该出现在用户预期的地方，绝不只塞进面板让他去查）─────────────
    //   纯投递逻辑抽进 deliverJobResult（可测·门禁钉死「当前对话窗口」必回投对话而非报「未发到」）。
    const note = await deliverJobResult(
      routing,
      job,
      { fullText: kbNote ? (r.fullText || '') + kbNote : r.fullText, images: r.images, videos: r.videos, docs: r.docs, fileNote: r.fileNote, products: r.products },
      { deliver, conversations, inbox },
      username,
    );
    // ★T142「反问不算成功」的原料：本轮真产出件数（图 + 视频 + 文档 + 通道产物）。
    //   调度器据它判 incomplete——0 件且只回了一句反问＝没干成，绝不记成成功。这里只**如实数数**，不改任何投递行为。
    const products =
      (r.images?.length || 0) +
      (r.videos?.length || 0) +
      (r.docs?.length || 0) +
      (r.products?.images?.length || 0) +
      (r.products?.files?.length || 0);
    return { summary: (r.summary || '') + kbNote + note, products };
  };
}
