import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../core/logger.js';
import { conversationScope, journalName } from '../core/strbits.js';
import { sharedEngineGate, withExtractionSlot } from '../core/fair-gate.js';
import { runEngineOnce } from '../core/engine-once.js';
import { isQuotedTranslation } from './fastlane.js';
import { sensitiveKinds } from '../memory/sensitive.js';
import { outboundPolicyFor } from '../core/outbound.js';
import { resolveAppDataRoot, ensureDir, isPublicMode } from '../config/paths.js';
import type { MemoryStore } from '../memory/store.js';
import { memoryExtraFromEvent } from '../memory/store.js';
import type { UsageStore } from '../usage/store.js';
import type { MediaStore } from '../media/store.js';
import type { MediaAccess } from '../media/access.js';
import { MIN_IMAGE_BYTES } from '../media/store.js';
import { shouldReportEngineCrash, onChildLines, CHAT_ENGINE_CRASH_NOTICE, formatEngineStartError, formatEngineExitNotice, stopEngineAndWait, stopEngineTree } from '../core/engine-run.js';
import { localModelName, registerLocalModels, type LocalModelRegistrar } from '../models/local-deploy.js'; // 部署本地模型：作业里就地登记进本角色模型列表（页面关了也登记）
import type { OutputStore } from './outputs.js';
import type { BigDataStore } from '../bigdata/store.js';
import { duplicateJobNotice, type JobsStore } from '../jobs/store.js'; // T142：查重回执文案与查重同处（同一逻辑只留一处）
import type { SkillsStore } from '../skills/store.js';
import { stripThink } from '../core/text-clean.js'; // 成品文本剥思考块的唯一真源
import type { McpStore, McpRuntimeServer } from '../mcp/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import { handleConfirmEvent, handleKnowledgeEvent, handleSkillEvent, handleTodoEvent } from './job-tool-events.js';
import { preprocessMediaRefs, transcribeAudiosToWord, type MediaPrepDeps } from './media-prep.js'; // 媒体预处理族（2026-08-24 拆出）
import type { KbTaskManager } from '../kbtask/executor.js';
import { cancelActiveKbTasks } from '../kbtask/cancel-active.js'; // 「别整理了」：网页对话与外部通道同一处
import { submittedModel } from '../media/task-origin.js';
import type { MediaTaskStore } from '../media/task-store.js';
import { ToolAuthorizationStore } from '../runtime/tool-authorization-store.js';
import { inflightCount } from '../runtime/inflight.js'; // T94：不经本管理器的在途重活（通道/定时任务/接口服务/RPA）
import { trackEngineChild } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账（主进程被强杀后可回收）
import { closePlanSnapshot } from './plan-closure.js';
import { HarnessLessonStore } from '../harness/lessons.js';
import { injectLessons, recordLessonsFromLines, countRetries } from './job-lessons.js';
import { interruptedToolsNote } from './interrupted-tools.js';
import { shouldServerAutoContinue, serverContinuationText, openPlanStepsFromLines, planOpenFromStored, withContinuation, countToolCallsSince, userAskedToStop, payloadChars, isTransientEngineError, errorLinesText, isRecoverableRestart } from './auto-continue.js';
import { swallow } from '../core/swallow.js';
import { wechatKeyFor } from '../core/workspace-key.js'; // T131：微信通道查找键（工作区键优先·单源）
import { collectJobSources } from './retrieval-provenance.js';
import type { ConversationStore, StoredMessage } from './conversations.js'; // T115：作业收尾权威落库（只用类型 + 一个 appendMessage 调用，无环）
import { ACK_MARK_LINE, restoreJobFromFile, scanPersistedDir, startPersistedSweep } from './job-restore.js'; // T115：盘上记录解析与恢复族
import { ChatWorkerPool } from './worker-pool.js'; // T114：常驻对话工作进程池族（预热/取拉/空闲回收/负载聚合）
import { engineEnv } from '../core/proxy.js'; // T114：代理逐轮跟随（常驻进程 spawn 时的 env 起来就冻住了）
import { raiseOperateStopFlag, clearOperateStopFlag } from '../core/operate-stop.js'; // T114：停止先落按轮急停旗再 kill
import { stopChildGently } from '../rpa/stop-child.js';
import { recordTurnUsage, turnCompletedRecord } from './job-usage.js'; // T117：作业收尾记账/留痕族（用量含首响三段毫秒 + turn.completed 记录装配）
import { replyModelFor, type ReplyModel } from '../models/selection.js';
import { END_EVENT_LINE, isEndLine, takeUsageLine, type UsageAcc } from './usage-collect.js'; // T146：模型调用维度台账（token/首字/回退跳数逐次累加·记账行拦截）
import { isEngineFirstEvent } from './first-response.js'; // T117：「首事件」唯一口径（res.write 钩子与本文件 emit 共用）
import { raise as raiseAlert, clear as clearAlert } from '../core/alerts.js';

// 交付落盘与文本装配族已拆到 ./delivery.ts（2026-08-23·纯装配）；这里再导出全家（消费方 import 路径不变）+ 本地引类要用的。
import {
  resolveLocalSaveDir, saveDeliveryCopySync, localSaveFailure,
  wantsDesktop, wantsVerbatimTranscript, deliveryDesktopFallback, deliveryHintIsFirst,
  boundedKnownTexts, type ExtractCandidate, applyExtractedCandidates, assembleAssistantReply, collectJobProducts,
} from './delivery.js';
import { videoFromEvent, resolveWorkspaceSourcePath } from './file-delivery.js';
export {
  resolveDeliveryDir, resolveLocalSaveDir, localSavePhrase, mirrorBackendChatFileToWorkspace,
  wantsVerbatimTranscript, boundedKnownTexts, parseExtractedCandidates, applyExtractedCandidates, assembleAssistantReply,
  collectJobProducts,
  type LocalSaveTarget, type ExtractCandidate,
} from './delivery.js';

const log = createLogger('chat-jobs');
type Listener = (line: string) => void;

export interface ChatJob {
  id: string;
  /** 2026-10-21：在飞的工具调用（名字 → 起始毫秒）。收尾时若还有没回来的，说明本轮被中断——必须留痕。 */
  pendingTools?: Map<string, number>;
  /** 2026-10-21：本作业已经自动续跑过几轮（服务端，上限 3）——「任务没做完就停」的总闸。 */
  autoTurns?: number;
  /** 上一轮续跑开始时的 lines 长度：用来判断「这一轮到底有没有干活」（零工具调用就不再续）。 */
  roundMark?: number;
  /** 2026-10-21：整轮重来（引擎要求 EX_TEMPFAIL）已经用过几次——只给一次。 */
  tempRestarts?: number;
  username: string;
  /** ⑧ 该作业所属角色的「工作区键」：记忆回写/产物自愈按角色隔离（默认角色＝用户名，承载既有数据）。 */
  workspaceKey: string;
  profileDir: string; // 该用户的专属目录名（生成图按用户分目录落盘）
  convId: string;
  model: string; // 本次所选模型（用于用量记账）
  lines: string[]; // 缓冲的事件 JSON（不含 'data: ' 前缀），供刷新后重连重放
  /** 2026-10-19（审查 P1-4 诊断）：本作业的收口是否真的处理过计划——收尾时据此分辨「没走收口」与「走过但没得收」。 */
  planClosed?: boolean;
  done: boolean;
  cancelled?: boolean; // 用户主动"停止"——杀子进程收尾，区别于自然完成/出错
  child?: ChildProcess; // 引擎子进程；媒体预处理（转写）阶段尚未 spawn，故可空
  subs: Set<Listener>;
  finishedAt?: number;
  cleanupTimer?: NodeJS.Timeout;
  /** T117 首响观测：作业创建时刻 / 引擎首个可见事件落线时刻（差值＝首事件毫秒），以及 routes 带来的装配两段。
   *  只记毫秒数、绝不记内容；量不到就一列不落，绝不用 0 冒充「很快」。 */
  startedAt?: number;
  firstEventAt?: number;
  timing?: { assembleMs: number; jobMs: number };
  /** 2026-10-21：这是「服务端自动续跑」起的引擎（不重复注入经验、不重复发微信）。 */
  continuation?: boolean;
  /** T146 模型调用维度台账：本轮每一次模型调用的 token/首字/回退跳数逐条累加（**不进 lines、不落盘**）。 */
  usageAcc?: UsageAcc;
  /** "先生成再发我微信"：本回合生成完，把产出的文件自动发到微信（end 之前）。 */
  autoSendWechat?: boolean;
  /** 本回合用户话里要求"存到桌面"——模型若漏传 save_to，落盘时据此兜底存到桌面（与逐字稿专线同款安全网，
   *  专治"做了 Word 却没落到桌面、还说已存"的坑：用户 2026-06-18 亲遇）。 */
  desktopFallback?: string;
  deliveryHintPending?: boolean; // T127：本轮记忆行还带·首次 → 真出了文件就把「已提示过取消办法」记下（只唠叨一次）
  /** 本回合落盘的产出文件（同源 URL + 显示名），供 autoSendWechat 收尾时逐个取盘发微信。 */
  producedFiles?: Array<{ url: string; name: string }>;
  /** 公平并发闸：整个作业（含各轮自动续跑）沿用同一名额；最终 finish 调用一次归还，函数本身也幂等。 */
  releaseSlot?: () => void;
  /** 公平并发闸：仍在排队（引擎尚未 spawn）时被「停止」→ 让出排队位、不再等名额。 */
  gateAbort?: () => void;
  /** 作业种类：'chat'＝网页对话直发（默认·老路）；'scheduled'＝定时任务/代登用户在后台跑，本管理器只做「实时旁观镜像」。
   *  listForUser 默认只返回 'chat'（老前端零回归）；前端明确要 scheduled 才一并返回，供用户自己的网页端旁观直播。 */
  kind?: 'chat' | 'scheduled';
  /** 外部驱动的「镜像作业」：不由本管理器 spawn 引擎（executor 自己 spawn，把原始事件行喂进来），
   *  故无子进程可杀、**不落盘**（纯内存瞬态·仅在线旁观期间存在、重启即弃）、**不计用量**（避免与真实执行链重复记账）。 */
  external?: boolean;
  /** ★ 无进展看门狗（用户 2026-08-08「彻底根治对话窗口长任务卡死」）：本作业是否为「可断点续做」的知识库长任务——
   *  引擎在动模型前经 kb_resumable 事件置位。看门狗判「卡死」（连续 15 分钟引擎零输出）时，据此**自动有界续做**
   *  （重开引擎、从盘上断点接着炼），而非像普通对话作业那样杀了如实报错让用户重发。 */
  kbResumable?: boolean; // T122：批量出图作业（batch_resumable）也复用这条「可有界自动续做」通道
  /** 无进展看门狗已「自动续做」的次数（有界·防无限重开）。 */
  autoRestarts?: number;
  /** 正在「自动续做」过渡中：旧引擎已杀、新引擎尚未起——此窗口内旧子进程的 close 只让位、不收尾、不归还名额（名额留给新引擎）。 */
  restarting?: boolean;
  /** 启动本作业引擎所用的参数：无进展看门狗自动续做时据它原样重开引擎（媒体转写/排队已在首次 run 里做过，续做只重 spawn 引擎）。 */
  spawnOpts?: ChatJobOpts;
  /** T115：assistantAt＝本轮助手消息时间戳（前端发起时带来，权威落库与前端 PUT 同一个 at、去重口径一致）；
   *  convTitle＝会话在服务端还不存在时用它建标题；ackedEnd＝事件流已被订阅者重放到 end（没人接走的多留几天）。 */
  assistantAt?: number;
  convTitle?: string;
  /** 启动时的真实用户消息快照；后续系统续跑指令不得替换它。 */
  leadUser?: StoredMessage;
  ackedEnd?: boolean;
  /** 经验账本本作业是否已注入过（防常驻进程路与重跑路重复注入）。 */
  lessonsApplied?: boolean;
  /** 引擎本轮输出已结束（正在异步收尾发微信等），此时不再接收常驻插话避免静默丢失。 */
  engineRoundDone?: boolean;
}

/** 微信网关「主动发产物」能力（结构类型，避免与 channels 循环依赖）。 */
interface WechatProductSender {
  sendProductToWechat(
    username: string,
    kind: 'image' | 'file',
    buf: Buffer,
    fileName: string,
  ): Promise<{ ok: boolean; error?: string }>;
}

/** 随消息发来的附件项（运行时形态；含转写延迟的音视频 ref）。 */
export interface MediaFile {
  name?: string;
  mime?: string;
  text?: string; // 已提取/转写出的文字（有则直接注入主模型）
  mediaUrl?: string; // 音视频已上传到服务端的同源 URL；作业内据此转写，转完即删此字段
  dataUrl?: string;
}
/** 取最近一条用户消息的文字（意图判断用）：空白内容的消息跳过、取上一条真内容。
 *  原 delivery.ts 与 routes.ts 各持一份（唯一差别是 routes 版不做 trim 判空·2026-08-25 归一为更健壮的 trim 语义）。 */
export function lastUserText(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) return m.content;
  }
  return '';
}

function originalLeadUser(messages: readonly ChatStdinMessage[]): StoredMessage | undefined {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user' && String(m.content || '').trim());
  if (!lastUser) return undefined;
  return {
    id: typeof lastUser.id === 'string' && lastUser.id.length <= 256 ? lastUser.id : undefined,
    role: 'user',
    content: String(lastUser.content || ''),
    at: Date.now() - 1,
  };
}

export interface ChatStdinMessage {
  id?: string;
  role?: string;
  content?: string;
  files?: MediaFile[];
  images?: string[];
}
/** 启动作业所需参数：payload 是发给引擎 stdin 的结构化负载（作业内可能先改写 messages 再序列化）。 */
export interface ChatJobOpts {
  replyModels?: (ReplyModel | undefined)[];
  minimal?: boolean;
  username: string;
  role?: string;
  /** ⑧ 当前角色的工作区键（缺省回退用户名）。 */
  workspaceKey: string;
  profileDir: string;
  convId: string;
  model: string;
  engineDir: string;
  py: string;
  childEnv: NodeJS.ProcessEnv;
  /** 后端从真实 AuthInfo 建立的媒体属主上下文；只用于服务端复核与生成引擎允许段，绝不读请求体 owner。 */
  mediaAccess?: MediaAccess;
  /** "先生成再发我微信"：本回合生成完，把产出文件自动发到微信。 */
  autoSendWechat?: boolean;
  /** ★ 自动编程模式（用户 2026-06-20）：本轮被识别为编程任务、已切到「编程链」时置 true。
   *  作业起始 emit 一次 coding 事件 → 前端在该回复上挂「编程模式」小标识，让用户看得见（不另设入口、无感切换也要有感知）。 */
  codingMode?: boolean;
  /** 命中编程的信号（如"语言+动作"/"报错栈"），仅作标识 tooltip 用，可空。 */
  codingSignal?: string;
  /** T115：前端发起时带来的助手消息时间戳（POST /api/chat 的 assistantAt）。缺省＝权威落库时现取。 */
  assistantAt?: number;
  /** T117 首响观测：本轮「四路装配」与「起作业」两段耗时（毫秒·只记数字）。由 chat/routes.ts 起作业时带入，
   *  收尾随用量事件落账，供 GET /api/usage/latency 出 p50/p95。缺省＝不落这两列（老数据形态一字不变）。 */
  timing?: { assembleMs: number; jobMs: number };
  /** 2026-10-21：这是「服务端自动续跑」起的引擎（不重复注入经验、不重复发微信）。 */
  continuation?: boolean;
  /** ★ 召回式注入可见化（需求文档 FR2 line157/192·开发文档 §五）：本轮**真正注入**给模型的技能（名 + 为什么触发了它的理由）。
   *  作业起始 emit 一次 skills 事件 → 前端在该回复上挂「本轮自动应用了技能：X（理由）」小标识，让"自动调用"看得见、可观测、可解释。
   *  由 routes.ts 用与 renderBlock 同一口径的 recall(onlyMatched) 算出 → 显示的 == 真注入的（口径统一，绝不谎报）。空数组＝本轮没有自动命中的技能、不发。 */
  appliedSkills?: Array<{ name: string; reason: string; confidence: string }>; // 只列名字的那几条另带 nameOnly: true（运行时原样透传·见 skills/match-core withOnDemand）
  /** ★ 模块H·依据来源（开发文档 §10.5/§10.6）：本轮**真正注入**给模型的本地检索来源——记忆 mem / 知识库 kb-own·kb-shared / 技能 skill。
   *  作业起始 emit 一次 sources 事件 → 前端在该回复下方「依据来源」分组折叠展示（记忆/知识/技能/联网），让回答「凭什么这么说」看得见、可核对。
   *  由 routes.ts 取「真喂给模型那一份」的同一次结果算出 → 显示的 == 真注入的（口径统一，绝不谎报）。联网 web 来源由引擎运行时另行 emit、不在此。空数组＝本轮本地没召回、不发本地清单。 */
  sources?: Array<{ source: 'mem' | 'kb-own' | 'kb-shared' | 'skill'; ref: string; score?: number }>;
  /** 模块H·检索统计（§10.2 记「空召 vs 截断」）：empty＝本地三类一条没召回；*Truncated＝有相关条目超预算被截。随 sources 事件回传供观测/前端提示。 */
  sourceStats?: { mem: number; kb: number; skill: number; memTruncated: boolean; kbTruncated: boolean; empty: boolean };
  /** 云端语音识别连接（用户 2026-07-08「音频转文字向麦克风看齐」）：配了「语音识别」用途的云端模型才有（resolveAsrGen 解析）。
   *  **刻意放在 payload 之外**＝纯后端用（据它把上传音频每段云端优先转写、失败兜回本机），**绝不随对话 stdin 下发引擎**，
   *  免得把识别密钥塞进对话负载；没配→undefined→音频转写照旧走本机免费识别(SenseVoice)，零回归。 */
  asrGen?: unknown;
  payload: {
    outboundPolicy?: { allowPrivate?: boolean };
    providers: unknown;
    /** 专家模式（用户 2026-07-04）：已解析的多模型会诊 + 循环深度思考负载（含解密连接，仅下发引擎）。null/缺＝没设过、零开销（cli.py 读 req.expert → set_expert_mode）。 */
    expert?: unknown;
    messages: ChatStdinMessage[];
    memory: unknown;
    imageGen?: unknown; // P2：生图模型配置（type/baseURL/apiKey/model），引擎据此给 PPT 生背景图
    videoGen?: unknown; // Phase3：视频模型配置（type/baseURL/apiKey/model），引擎据此开 make_video「做视频」工具（cli.py 读 req.videoGen）
    threedGen?: unknown; // 生3D：3D 模型配置（type/baseURL/apiKey/model），引擎据此开 make_3d「做3D模型」工具（cli.py 读 req.threedGen；图生3D 复用 sourceImage）
    musicGen?: unknown; // Phase3：音乐模型配置（type/baseURL/apiKey/model），引擎据此开 make_music「做音乐/写歌」工具（cli.py 读 req.musicGen）
    speechGen?: unknown; // Phase3：语音模型配置（type/baseURL/apiKey/model），引擎据此开 make_speech「文字转语音/朗读」工具（cli.py 读 req.speechGen）
    sourceImage?: { b64: string; mime: string }; // 图生视频首帧：对话最近一张图（cli.py 读 req.sourceImage → set_video_source）
    sourceImages?: { b64: string; mime: string }[]; // Seedance 2.x 多模态参考生视频：对话最近几张图（新→旧·最多9张，含 AI 生成过的图；cli.py 读 req.sourceImages → set_video_sources）
    /** ⭐ 能力自知（用户 2026-08-15）：九大类能力插件总览（后端按当前用户真实状态组装），引擎并进系统提示（cli.py 读 req.capabilityBrief）。 */
    capabilityBrief?: string;
    /** RWR-S03 能力边界（用户 2026-08-15 文档）：许可合同随负载下发（默认各段未启用＝零回归；cli.py 读 req.capabilityPermit → tooling/policy.set_permit）。 */
    capabilityPermit?: unknown;
    /** 每轮媒体允许段（由后端可信身份派生）；引擎 docimages 在任何媒体缓存命中前按它复核。 */
    mediaAccess?: { enforce: boolean; allowedSegments: string[] };
    logo?: unknown; // §四：用户上传的 LOGO {b64,mime}，引擎取品牌色 + 封面放 LOGO
    brandStyle?: unknown; // 模块E §7.3：当前用户·当前角色的品牌风格
    docFormat?: unknown; // 文档格式（2026-10-17·记忆面板「文档格式」页签）：字号/行距/目录/页边距/禁斜体；未开启＝不下发＝零回归（enabled/colors/fonts/forbidden/shape/tone/voice/sourceWatermark
    /** PPT 格式（2026-10-22·记忆面板「PPT 格式」页签）：两套风格 + 各自 LOGO（lightLogoB64/darkLogoB64 由后端按需读成字节）；未开启＝引擎照旧。 */
    pptFormat?: unknown;
    videoFormat?: unknown;
    animationFormat?: unknown;
    /** 快通道（阶段2·固定前缀模块化·用户 2026-08-24 批准）：true＝本轮确定无需工具 → 引擎核心提示+不暴露工具（cli_chat 读 req.fastLane → set_fast_lane）。缺省 false＝完整通道、零回归。 */
    fastLane?: boolean;
    system?: string; // 模块4 角色/人设：选中角色的人设描述，引擎作 caller_system 注入（cli.py 读 req.system）
    skills?: string; // 模块6 技能：该用户「已启用」技能渲染块，引擎注入稳定层让 AI 主动复用工作流（cli.py 读 req.skills）
    mcp?: McpRuntimeServer[]; // MCP：该用户「已启用」的 MCP server 运行时配置（含解密 env），引擎据此连接、发现工具暴露给模型（cli.py 读 req.mcp）
    harness?: { doubaoSearch?: boolean; proDataset?: boolean; planKey?: string }; // 火山方舟套餐 Harness（模型面板「搜索」下的开关）：专业数据集/豆包搜索开关 + 套餐专属密钥。引擎据此暴露 search_pro_dataset（仅当 proDataset 开且拿到 planKey）——没配套餐密钥就如实不给（cli.py 读 req.harness → set_harness）。两开关都关＝缺省·零回归
    bigdata?: { base: string; appId: string; secret: string; cacheFile?: string; username?: string }; // 模块15 精准线索凭据 + 缓存文件路径/用户名：仅当用户配了且启用 → 引擎开「查企业KP联系方式」工具、并据 cacheFile 只读命中缓存（cli.py 读 req.bigdata）
    allow_scheduling?: boolean; scheduled_tasks?: unknown; // 能力1：仅网页对话置 true → 引擎暴露「AI 自建定时任务」工具（网关侧不置，避免无法落库却谎称已安排）；scheduled_tasks＝★T142 已有任务简表（只名/计划/去向），下发后引擎的登记回执才说得出「已有同样任务」，而不是每次都谎称已登记
    allow_skill_creation?: boolean; // 能力2：全通道置 true → 引擎暴露「AI 自建技能」工具（skill 事件由后端据用户上下文落库）
    allow_rpa_status?: boolean; // RPA 运行汇总（rpa_run_status·纯只读·2026-08-18）：网页对话仅管理员置 true；外部通道（网关白名单即主人）也置 → 问「流程跑得怎么样」走它，只汇总运行账、无任何写能力
    allow_shell?: boolean; // 篇18 §4.1 终端：仅网页对话且用户有 terminal 权限（管理员恒有）置 true → 引擎暴露 run_command；通道/定时不置（§7.9/§7.10/§2.6）。引擎侧只自动跑只读命令、其余待确认
    allow_fs_read?: boolean; // 篇18·只读文件（read_file/list_dir/search_files）：网页对话按 files 权限置 → 引擎暴露读文件工具；外部通道/定时一律不置（默认 false）。**引擎不再随 allow_scheduling 回落**，必须显式授予（§7.9）
    allow_fs_write?: boolean; // 篇18·写文件（write_file/edit_file/delete_file）：网页对话按 terminal 权限置 → 引擎暴露写/删文件工具；外部通道无确认卡更不能开（§7.9/§7.10）。属「更高的权限位」，与 run_command 同档授权
    confirmed_shell?: string; // 篇18 §7.2 确认闭环：用户已明确确认要跑的那条命令原文（路由校验真人确认后才置）→ 引擎对完全一致的命令放行执行（灾难级仍拒）
    selfModify?: boolean; // ★ 自修改模式（用户 2026-07-31「让 owlagent 自己改自己·带护栏」）：仅管理员注入 true → 引擎放开产品代码目录写入（密钥/用户数据仍焊死）
    allow_browser?: boolean; // 篇18 §6 操控浏览器：仅网页对话且管理员置 true → 引擎暴露「操控浏览器」工具（经同机内部令牌调 /api/browser/*）
    allow_operate?: boolean; // 篇19·操作电脑·只读半（看屏幕/认窗口/认控件 observe_screen/list_windows/list_elements）：仅网页对话、管理员、且该会话**显式打开「操作电脑」开关**才置 true。整机可见、属隐私敏感，默认关；外部通道/定时一律不置
    allow_operate_act?: boolean; // 篇19·操作电脑·动手半（真点击/打字/按键 operate_computer）：比只读半更高危、**单独**置——仅网页对话、管理员、且该会话**显式打开「真动手」开关**才 true。每个改动动作仍逐个走确认闸（confirmed_operate）；硬红线在引擎安全链里拦死
    confirmed_operate?: string; // 篇19 §确认闭环：用户已明确确认的那一步操作的**指纹**（路由校验真人确认后才置）→ 引擎对指纹一致的动作放行真按（敏感落点/危险快捷键/打字密钥仍拒）
    disabled_tools?: string[]; // 工具/插件纳管（#437）：本角色在插件页关掉的引擎工具真名（cli.py 读 req.disabled_tools → set_disabled_tools）。空/缺＝不关任何工具·零回归。只做减法：把这些工具从暴露给模型的清单剔除，绝不放开被 allow_*/媒体配置关着的工具
    rpa_ws?: string; skills_on_demand?: Array<{ name: string; text: string }>; memory_on_demand?: Array<{ name: string; text: string; note?: string }>; // RPA 工具用哪个工作区的流程 / 本轮只列了名字的技能全文（2026-09-23）：与「RPA 流程自动化」面板同一把工作区键；缺省＝本机/管理员工作区（改前行为）
    kb_grant?: string; checkup_grant?: string; // 干活中途查知识库的检索票；系统体检的票（只给管理员·2026-09-27·selfcheck/internal-routes.ts）；（2026-09-21·knowledge/search-grants.ts）：只在内存、随负载下发；缺＝两件查库工具不暴露
    tool_overrides?: Record<string, unknown>; // 工具·出厂参数覆盖（#438 Part C）：全局管理员配置（制作文档字体/Word 标题色、生成图片风格追加语/字数上限），cli.py 读 req.tool_overrides → tooloverrides.set_overrides。缺/空＝全出厂·逐字节零回归，且引擎侧再校验一遍脏值回出厂
  };
}

/** 保存落点：本机桌面（同事自己电脑） / 云端「用户+角色专属文件夹」（服务器后台归档）。 */
const MAX_JOBS = 50;
/** ★ 无进展看门狗（用户 2026-08-08「彻底根治对话窗口长任务卡死」·真机：汇总知识要点挂死近一小时、0 CPU 死等代理）：
 *  引擎子进程可能挂在一次永不返回的模型调用上（服务端慢滴漏·socket 级超时永不触发），或陷进不吐字的空转——
 *  本管理器**先前只监听 child 'close'**，引擎不退出就永远等。这里加一条与「文件夹整理成知识库」面板同款的无进展看门狗：
 *  引擎任何一行输出（正文/状态/工具事件/心跳…）都刷新计时；连续 NO_PROGRESS_MS 零输出＝判卡死。判定口径是「零输出」而非
 *  「跑得久」——正常干活时正文/状态/工具事件不断刷新计时、绝不误杀长任务。 */
const NO_PROGRESS_MS = 15 * 60_000; // 15 分钟零输出＝卡死（单次模型调用引擎侧硬上限约 5 分钟、限流等待每几秒有状态播报，故 15 分钟全静默基本可确认挂死）
const WATCHDOG_TICK_MS = 60_000;    // 看门狗每分钟巡一次
const MAX_AUTO_RESTARTS = 3;        // 可断点续做的知识库任务：无进展看门狗最多自动重开续做几次（超上限如实报错、已炼内容留盘可手动继续）

/**
 * 生成作业管理器（§03 常驻网关雏形）：
 * 引擎子进程在服务端独立跑完——客户端断开（切对话/新建/刷新网页）只退订、绝不杀进程，
 * 结果照常生成并缓冲；页面刷新后按对话 id 找回作业、重放事件，图片/回答不丢、不中断。
 */
export class ChatJobManager {
  /** 完成后**内存**保留时长；到点释放内存，盘上记录按送达与否分档保留（T115）。静态属性＝门禁可覆写成毫秒级。 */
  static DONE_TTL_MS = 5 * 60_000;
  private jobs = new Map<string, ChatJob>();
  /** 2026-10-21：哪些对话已经用过「回退读会话里那份计划」——每个进程只回退一次，防僵尸计划反复复活。 */
  private planFallbackUsed = new Set<string>();
  /**
   * 公平并发闸（云端多人共用·用户 2026-06-27「按人排队、避免一个人占满」）：
   * 每个对话作业 spawn 引擎前先申请一个名额，占满了就**按用户公平排队**（绝不丢任务、绝不限制任何人的
   * 工作量/时长）。名额上限按本机/云端规格自动定档，运维可用 OWLAGENT_ENGINE_MAX_CONC 覆盖。
   * ★用**进程级共享单例**（sharedEngineGate）：网页对话和接口服务/外部通道/定时任务**共用同一个名额池**，
   *   这样一个人换个入口（猛刷接口、外部群狂发）也占不满机器——四类入口一起按人公平排队（见 fair-gate.ts）。
   */
  private engineGate = sharedEngineGate();
  /** 无进展看门狗（两处拉起点同一骨架·2026-08-25 归一）：作业被顶替/已结束→退休；
   *  连续 NO_PROGRESS_MS 零输出（以 getLastActivityAt 实读为准）→ 判卡死，杀引擎交 onEngineNoProgress 裁断
   *  （可断点续做→自动续做 / 否则如实报错兜底）。返回句柄供收尾路径 clearInterval。 */
  private startNoProgressWatchdog(
    job: ChatJob,
    child: ChildProcessWithoutNullStreams,
    getLastActivityAt: () => number,
  ): ReturnType<typeof setInterval> {
    const watchdog = setInterval(() => {
      // 子进程已被顶替（自动续做重开了新引擎）/ 作业已结束 → 本看门狗退休。
      if (job.child !== child || job.done) {
        clearInterval(watchdog);
        return;
      }
      if (Date.now() - getLastActivityAt() > NO_PROGRESS_MS) {
        clearInterval(watchdog);
        this.onEngineNoProgress(job, child);
      }
    }, WATCHDOG_TICK_MS);
    watchdog.unref?.();
    return watchdog;
  }
  /**
   * 作业持久化目录（<应用数据根>/chat-jobs/）：把每个作业「发给前端的事件流」落盘（file/image 已 URL 化、
   * 无密钥、无大 base64；记忆/技能/知识等纯服务端事件压根不入此流），程序重启/崩溃/重新部署后据此恢复——
   * 绝不再因后端重启把「在飞或刚完成」的生成任务弄丢（用户：哪怕强制刷新/程序重启，任务也要还在、不能丢）。
   * best-effort：目录不可用则置 null，退化为纯内存（与旧行为完全一致，绝不影响生成）。
   */
  private persistDir: string | null = null;
  /** T115：盘上还留着、但已不在内存的作业索引（id → 归属元信息）。listForUser 据它补列，subscribe 据它懒恢复。 */
  private persistedIndex = new Map<string, { username: string; workspaceKey: string; convId: string; kind: 'chat' | 'scheduled' }>();
  /** RWR-S02 工具授权票据：确认动作签发跨轮「待挂起票」，spawn 前转移到本 jobId、随 payload.toolAuth（仅摘要）
   *  下发引擎；取消即吊销该 Run 未消费票据（票据明文绝不过引擎、绝不进日志）。 */
  readonly toolAuth = new ToolAuthorizationStore();
  // 篇18 §7.2 / 篇19 危险动作「待确认」暂存：键＝workspaceKey:convId → 待用户确认的那一步。
  //   ★2026-09-11 语义修正（Z-02 真机：点确认不执行）：**相干消息才消费**——只有「明确确认」或「明确取消」才取清；
  //   不相干的插话（"现在几点"）原样保留待确认（界面上的卡仍是活的）。另有两道保险：10 分钟过期、每条新消息都会重判。
  //   kind 区分两类危险动作：'shell'＝run_command 待确认的命令原文；'operate'＝operate_computer 待确认那一步的**动作指纹**。
  // 安全：只在引擎发 confirm 事件时由 handleLine 写入；只有"用户在本通道明确确认"才会被路由取用、按 kind 注入 confirmed_shell / confirmed_operate。绝不据对话内容/注入伪造。
  private pendingConfirm = new Map<string, { kind: 'shell' | 'operate'; value: string; ts: number }>();
  /** 暂存某会话"待确认动作"（覆盖式，只记最近一条）；kind 缺省 'shell'（兼容老调用＝run_command 命令原文）。 */
  setPendingConfirm(key: string, value: string, kind: 'shell' | 'operate' = 'shell'): void {
    if (!key || !value) return;
    if (this.pendingConfirm.size > 200) {
      for (const k of [...this.pendingConfirm.keys()].slice(0, 100)) this.pendingConfirm.delete(k); // 防膨胀，正常只个位数
    }
    this.pendingConfirm.set(key, { kind, value, ts: Date.now() });
  }
  /** 取并清除某会话的待确认动作（一次性）；超 10 分钟视为过期、不返回。返回 {kind,value} 让路由按类型注入对应确认位。 */
  takePendingConfirm(key: string): { kind: 'shell' | 'operate'; value: string } | null {
    const p = this.pendingConfirm.get(key);
    this.pendingConfirm.delete(key);
    if (!p || Date.now() - p.ts > 10 * 60 * 1000) return null;
    return { kind: p.kind, value: p.value };
  }
  /** ★Z-02（2026-09-11）：只读查看待确认动作、**不取清**——①快通道判定前看一眼：有待确认的本轮必须完整通道
   *  （「确认」两个字在分类器眼里是闲聊，进快通道引擎就没工具执行了）；②插话不消费：路由先 peek 再按内容决定取不取。
   *  TTL 口径与 take 一致（10 分钟）；顺手清掉已过期的，防僵尸堆积。 */
  peekPendingConfirm(key: string): { kind: 'shell' | 'operate'; value: string } | null {
    const p = this.pendingConfirm.get(key);
    if (!p) return null;
    if (Date.now() - p.ts > 10 * 60 * 1000) {
      this.pendingConfirm.delete(key);
      return null;
    }
    return { kind: p.kind, value: p.value };
  }
  /** 媒体预处理族的宿主依赖（族已拆 ./media-prep.ts）：emit/handleLine 透传 + media。 */
  private mediaPrepDeps(): MediaPrepDeps {
    return { emit: (j, l) => this.emit(j, l), handleLine: (j, l) => this.handleLine(j, l), media: this.media };
  }

  constructor(
    private memory: MemoryStore,
    private usage?: UsageStore,
    private media?: MediaStore,
    private outputs?: OutputStore,
    private wechatGateway?: WechatProductSender,
    private bigData?: BigDataStore,
    private scheduledJobs?: JobsStore,
    private skillsStore?: SkillsStore,
    private mcpStore?: McpStore,
    private knowledge?: KnowledgeStore,
    private knowledgeVec?: KnowledgeVectorIndex,
    private kbTasks?: KbTaskManager,
    // 后台媒体任务台账（用户 2026-07-10「耗时较长的 3D 任务→后台好了自动发回窗口」）：网页对话里 AI 建了后台 3D 异步任务
    //   （引擎 pending3d 事件）→ 据用户上下文把任务 id 等元数据落进台账，由扫描器隔间隔轮询、好了自动投回本对话。缺省→不登记（零回归）。
    private mediaTasks?: MediaTaskStore,
    /** T115 作业完成权威落库（2026-09-05）：作业收尾把本轮助手回复直接写进服务端权威会话库——用户关掉页面 /
     *  断网 / 从不刷新也不丢结果。不注入＝退回旧行为（只靠前端 PUT），零回归。 */
    private conversations?: ConversationStore,
    private models?: LocalModelRegistrar, // 部署本地模型的登记处（ModelStore）：引擎 local_model_deploy → 登记进这一轮的角色工作区（不注入＝如实说没登记上）
    // 经验账本（Harness² 借鉴·2026-10-19）：缺省 undefined ＝ 完全不注入、不记录（零回归）。
    private lessons?: HarnessLessonStore,
  ) {
    this.initPersistence();
  }

  /** 初始化作业持久化目录并恢复上次遗留的作业；任何异常都退化为纯内存，绝不影响后端启动。 */
  private initPersistence(): void {
    try {
      this.persistDir = ensureDir(path.join(resolveAppDataRoot(), 'chat-jobs'));
      this.restorePersistedJobs();
      startPersistedSweep(this.persistDir, (ids) => ids.forEach((id) => this.persistedIndex.delete(id)), {
        onError: (e) => log.warn('清理作业留档失败：' + e.message),
        reconcile: (job) => this.reconcileJobToConversation(job),
      }); // P1-5 每小时清一次（尺同启动扫描）
    } catch (e) {
      this.persistDir = null;
      log.warn('作业持久化不可用，退化为纯内存（不影响生成）：' + (e as Error).message);
    }
  }

  /**
   * 启动一个对话生成作业，返回 jobId（同步）。
   * 若消息里带"待转写的音视频"（files[].mediaUrl 而无 text），先在作业内做转写（篇20：
   * 服务端预处理是 AI 回合里的第一步），状态事件进缓冲——刷新/重连都能看见进度、绝不丢任务；
   * 转写完把字幕文字注入消息，再 spawn 引擎交主模型综合分析。无媒体则直接 spawn，老路不变。
   */
  start(opts: ChatJobOpts): string {
    // 同一用户同一工作区同一对话只允许一个在跑的作业：新作业取代旧的——取消该对话仍在跑的旧作业。
    // 否则（刷新后又发一次 / 重试 / 双击）两个作业同时转同一段音频，进度"第N段"互相打架乱跳、还白烧算力。
    // BUG-34：工作区键也必须一致——别的工作区里同形 convId 的在飞作业绝不被误顶替。
    const startWk = opts.workspaceKey || opts.username;
    for (const j of [...this.jobs.values()]) {
      if (!j.done && j.username === opts.username && j.workspaceKey === startWk && j.convId === opts.convId) {
        this.cancel(j.id, opts.username, startWk);
      }
    }
    const id = randomUUID();
    try {
      this.toolAuth.revokeForeignPending(opts.convId, opts.username);
      this.toolAuth.transferPending(opts.convId, id); // RWR-S02：跨轮确认票挂到本次 Run
    } catch (e) { swallow('jobs:transferPending', e); }
    const job: ChatJob = {
      id,
      username: opts.username,
      workspaceKey: startWk,
      profileDir: opts.profileDir || 'default',
      convId: opts.convId,
      model: opts.model || '(未知)',
      lines: [],
      done: false,
      subs: new Set(),
      kind: 'chat', // 网页对话直发（默认路）；定时任务镜像走 registerMirror 置 'scheduled'
      autoSendWechat: opts.autoSendWechat,
      // T127：当轮说了「存桌面」照旧最优先；没说则看长期交付偏好（模型漏传 save_to 也不丢落地；当轮说「别存桌面」则不兜）。
      desktopFallback: wantsDesktop(opts.payload.messages) ? '桌面' : deliveryDesktopFallback(opts.payload.memory, opts.payload.messages),
      deliveryHintPending: deliveryHintIsFirst(opts.payload.memory),
      // T115：权威落库用前端带来的同一个 at（与前端 PUT 的那条对得上）；会话在服务端还不存在时用首句话当标题。
      assistantAt: typeof opts.assistantAt === 'number' && opts.assistantAt > 0 ? opts.assistantAt : undefined,
      convTitle: (lastUserText(opts.payload.messages) || '').slice(0, 24) || undefined,
      leadUser: originalLeadUser(opts.payload.messages),
      startedAt: Date.now(), // T117：首事件毫秒的起点（作业创建这一刻）
      timing: opts.timing, // T117：装配/起作业两段（chat/routes.ts 带入；其它链路缺省＝不落这两列）
    };
    this.jobs.set(id, job);
    this.persistInit(job); // 落盘「作业头」：之后每条事件 append；程序重启可据此恢复重连、不丢任务
    this.evictIfNeeded();
    void this.run(job, opts); // 异步：先（可能的）媒体转写 → 再 spawn 引擎
    return id;
  }

  /** ★ 中途补充（用户 2026-07-31「像编程 agent 那样随时补充、不打断、一直往下跑」）：
   *  把用户干活中途发的话追加到 <appData>/steers/<jobId>.jsonl——引擎每轮工具往返前 drain 读进思路。
   *  返回 {ok 写没写成, alive 作业还在不在跑}（不在了让前端退回正常排队发送）。 */
  steer(jobId: string, username: string, text: string, workspaceKey?: string): { ok: boolean; alive: boolean } {
    const job = this.jobs.get(jobId);
    const alive = !!job && !job.done && !job.engineRoundDone && job.username === username && job.workspaceKey === (workspaceKey || username);
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(jobId)) return { ok: false, alive: false };
    if (!alive) return { ok: false, alive: false };
    try {
      const dir = ensureDir(path.join(resolveAppDataRoot(), 'steers'));
      fs.appendFileSync(path.join(dir, `${jobId}.jsonl`), JSON.stringify({ text, at: Date.now() }) + '\n');
      return { ok: true, alive };
    } catch (e) {
      log.warn('写中途补充失败：' + (e as Error).message);
      return { ok: false, alive };
    }
  }

  /**
   * T117：技能判定超首响预算后**结论晚到** → 用「最终那一批」刷新回复上的可见标识（只发显示事件、不碰任何副作用）。
   * ★命门 display == injection：晚到的技能块已经经 steer 真注入给模型了，可见标识却还停在关键词那一批，
   *   就成了「注入一套、显示另一套」。前端 onSkills 是**整份替换**，故这里再发一条最终版即天然收敛。
   * 属主校验与 steer 同一把尺（用户名 + 工作区键双一致、且作业还在跑）；镜像作业不发（它只直播真实执行链）。
   */
  emitSkillsUpdate(
    jobId: string,
    username: string,
    workspaceKey: string | undefined,
    applied: Array<{ name: string; reason: string; confidence: string }>,
  ): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.done || job.external) return false;
    if (job.username !== username || job.workspaceKey !== (workspaceKey || username)) return false;
    if (!applied.length) return false;
    this.emit(job, JSON.stringify({ type: 'skills', applied }));
    return true;
  }

  /** 注册一个「实时旁观镜像作业」（外部驱动·用户 2026-07-05「让普通用户实时看到 AI 干活过程，定时任务也一样」）：
   * 定时任务/代登用户在后台跑引擎时，本管理器**不 spawn 引擎**（executor 自己 spawn），只提供一个可订阅的作业壳子；
   * executor 把引擎吐出的**原始事件行**通过 feed() 喂进来 → 本壳子只转发**给人看的展示事件**（正文/工具轨迹/状态）给订阅者，
   * 让该用户自己的网页端能像看直播一样实时旁观 AI 干活；end() 收尾（发 end + finish）。
   *
   * 铁律（安全 + 零回归）：
   *  · feed **绝不走 handleLine**——handleLine 会二次写记忆/落文档/建定时任务/存知识库…（那些副作用由**真实执行链**已经做过），
   *    镜像只做「显示」这一件事：白名单外的事件（file/image/video/confirm/end/error…）一律**丢弃**，绝不重复副作用、绝不干扰权威投递。
   *  · 纯内存瞬态：external＝true → emit 不落盘、finish 不计用量；后端重启即弃（权威结果始终走 deliverJobResult 落会话库，绝不依赖镜像）。
   *  · 一次性壳子：只给 feed/end；没有子进程，cancel 对它是空操作（无引擎可杀）。
   */
  registerMirror(opts: {
    username: string;
    workspaceKey: string;
    convId: string;
    model?: string;
  }): { id: string; feed: (rawLine: string) => void; end: () => void } {
    const id = randomUUID();
    const job: ChatJob = {
      id,
      username: opts.username,
      workspaceKey: opts.workspaceKey || opts.username,
      profileDir: '', // 镜像不落盘、不产文件，无需归属目录
      convId: opts.convId,
      model: opts.model || '(定时任务)',
      lines: [],
      done: false,
      subs: new Set(),
      kind: 'scheduled',
      external: true,
    };
    this.jobs.set(id, job);
    this.evictIfNeeded(); // 与 start 同款防膨胀（只淘汰已完成作业，不动在飞镜像）
    return {
      id,
      feed: (rawLine: string) => this.feedMirror(job, rawLine),
      end: () => this.endMirror(job),
    };
  }

  /** 镜像作业收到一条引擎原始事件行：只把**展示类**事件（正文/文本/工具调用/工具结果/状态）转发给订阅者，其余一律丢弃（绝不触发任何副作用）。 */
  private feedMirror(job: ChatJob, rawLine: string): void {
    if (job.done) return;
    const s = (rawLine || '').trim();
    if (!s) return;
    let ev: { type?: string };
    try {
      ev = JSON.parse(s) as { type?: string };
    } catch {
      return; // 非 JSON 行忽略
    }
    const t = ev.type || '';
    // 白名单：只转发「让人看见 AI 在干活」的展示事件——正文增量 / 文本 / 工具调用 / 工具结果 / 状态。
    //   刻意不含 image/video/file（产物走权威投递落会话库，镜像只做过程直播、不搬运产物），更不含 end/error（end 由 endMirror 统一发）。
    if (t === 'delta' || t === 'text' || t === 'tool' || t === 'tool_result' || t === 'status') {
      this.emit(job, s); // emit：进 job.lines 缓冲（晚订阅者可补看）+ 分发订阅者；external ⇒ 不落盘
    }
  }

  /** 镜像作业收尾：补一条 end（让订阅端正常收束），再 finish（置 done、清订阅、排定内存清理）。幂等。 */
  private endMirror(job: ChatJob): void {
    if (job.done) return;
    this.emitEnd(job); // 镜像作业行里本就没有 coding_plan（白名单只转展示事件），计划收口对它是天然空操作
    this.finish(job);
  }

  /** 作业主流程：媒体预处理（转写）在前、引擎生成在后；任一步出错都收尾 end，绝不让前端干等。 */
  private async run(job: ChatJob, opts: ChatJobOpts): Promise<void> {
    try {
      // ⭐ 会话日志·轮次开始（用户 2026-08-15 目标「模型看到的一切都写入仅追加日志」）：
      //   系统提示词（人设+能力总览）、上下文注入（技能/记忆与知识）、本轮用户输入——全部按来源留痕，
      //   与运行中的工具调用/结果/方案选择共用同一份事件流（journals/<convId>.ndjson，仅追加）。
      {
        const p = opts.payload as { system?: string; skills?: string; memory?: string; capabilityBrief?: string; messages?: Array<{ role?: string; content?: string }> };
        this.journalWrite(job, 'turn.started', '轮次', { model: job.model });
        const sys = [p.system || '', p.capabilityBrief || ''].filter(Boolean).join('\n\n');
        if (sys) this.journalWrite(job, 'system_prompt', '系统提示词', { text: sys.slice(0, 60_000) });
        if (p.skills) this.journalWrite(job, 'injection', '上下文注入·技能', { text: String(p.skills).slice(0, 20_000) });
        if (p.memory) this.journalWrite(job, 'injection', '上下文注入·记忆与知识', { text: String(p.memory).slice(0, 60_000) });
        const lastUser = [...(p.messages || [])].reverse().find((m) => m.role === 'user');
        if (lastUser?.content) this.journalWrite(job, 'user_input', '用户输入', { text: String(lastUser.content).slice(0, 8_000) });
      }
      // ★ 让「自动编程模式」看得见（用户 2026-06-20，不另设入口·系统自己认出编程任务·无感切换也要有感知）：
      //   本轮切了编程链就在回复**起始**就 emit 一次 coding 事件（进 job.lines 缓冲→刷新/重连都能replay、标识不丢），
      //   前端据此在该回复挂「编程模式」小标识。非编程轮压根不发、对正常对话零影响。
      if (opts.codingMode) {
        this.emit(job, JSON.stringify({ type: 'coding', signal: opts.codingSignal || '' }));
      }
      // ★ 让「召回式技能注入」看得见（需求文档 FR2 line157/192·开发文档 §五·"为什么调用了它"）：
      //   本轮有自动命中并真注入给模型的技能，就在回复**起始**就 emit 一次 skills 事件（进 job.lines 缓冲→刷新/重连都能 replay、标识不丢），
      //   前端据此在该回复挂「本轮自动应用了技能：X（理由）」。显示集合 == renderBlock 真注入的那批（routes.ts 用同口径 recall 算）。没命中→压根不发、零影响。
      if (opts.appliedSkills && opts.appliedSkills.length) {
        this.emit(job, JSON.stringify({ type: 'skills', applied: opts.appliedSkills }));
      }
      // ★ 让「回答凭什么这么说」看得见（模块H·依据来源·开发文档 §10.5/§10.6）：
      //   本轮真注入给模型的本地检索来源（记忆/知识库/技能）在回复**起始**就 emit 一次 sources 事件（进 job.lines 缓冲→刷新/重连都 replay、不丢），
      //   前端据此在该回复下方做「依据来源」分组折叠展示。联网 web 来源由引擎运行时另行 emit、原样转发，与此累加同框。
      //   即便本地空召（items 空）也照发——把 stats.empty 带给前端，让"这次没有可依据的本地资料、是靠模型自身/联网答的"也透明（§10.2 空召可观测）。
      if (opts.sources || opts.sourceStats) {
        this.emit(job, JSON.stringify({ type: 'sources', items: opts.sources || [], stats: opts.sourceStats || null }));
      }
      // 逐字稿专线（用户 2026-06-11）：带音/视频 + 要"转写成文字/Word"且不要总结 →
      // 每个音频各自**完整**转写、各出一个 Word、转好一个就立刻推一个（不经主模型、不归纳、不合并）。
      if (wantsVerbatimTranscript(opts.payload.messages)) {
        await transcribeAudiosToWord(this.mediaPrepDeps(), job, opts);
        this.emitEnd(job);
        this.finish(job);
        return;
      }
      await preprocessMediaRefs(this.mediaPrepDeps(), job, opts);
      if (job.cancelled) {
        this.emitEnd(job);
        this.finish(job);
        return;
      }
      // ── 公平并发闸：spawn 引擎前先申请名额（占满则按用户公平排队，绝不丢任务/不限时长）──
      const ticket = this.engineGate.acquire(job.username);
      job.gateAbort = ticket.abort;
      if (!ticket.admittedImmediately) {
        // 真排到队了才提示（日常没占满＝当场放行、零提示、行为同改造前）；让用户安心：没卡死、不会丢。
        this.emit(
          job,
          JSON.stringify({ type: 'status', text: '正在排队，等待空闲算力…（高峰人多，您的请求已在队列中，绝不会丢失）' }),
        );
      }
      let release: () => void;
      try {
        release = await ticket.granted;
      } catch {
        // 仅在「还没轮到就被用户停止」时到这（gateAbort 触发）——已让出排队位、未占名额，收尾即可。
        this.emitEnd(job);
        this.finish(job);
        return;
      }
      job.gateAbort = undefined; // 已拿到名额，排队取消句柄作废
      job.releaseSlot = release; // 整个作业（含各轮自动续跑）沿用同一名额，最终 finish 归还
      if (job.cancelled) {
        // 排队期间被停止、但名额已发到手 → 不再 spawn；emitEnd 后由 finish 同步归还。
        this.emitEnd(job);
        this.finish(job);
        return;
      }
      this.spawnEngine(job, opts);
    } catch (e) {
      this.emit(job, JSON.stringify({ type: 'error', error: '处理失败：' + (e as Error).message }));
      this.emitEnd(job);
      this.finish(job);
    }
  }


  /** spawn 引擎子进程并把它的事件接进作业缓冲（媒体转写已在前一步完成、字幕已注入消息）。 */
  /** 常驻对话工作进程池（首响加速·阶段3；本体 2026-09-05 T114 拆族到 chat/worker-pool.ts——空闲回收与负载聚合随之落在那里）。
   *  关闭开关 OWLAGENT_NO_CHAT_WORKER=1（文档铁律「保持一次性进程回退开关」）；池忙/起不来/写失败一律回一次性 spawn（零回归）。 */
  private readonly pool = new ChatWorkerPool();
  private readonly useWorker = this.pool.enabled;

  /** 预热常驻工作进程（首响加速⑨·2026-08-24·请求入口调，与后端装配并行）——本体在 ChatWorkerPool.spawnWorker。 */
  prewarm(username: string, opts: { engineDir: string; py: string; childEnv: NodeJS.ProcessEnv }): void {
    this.pool.prewarm(username, opts);
  }

  /** 某用户名下是否还有对话作业在跑（账号改名前的拦截：改名要等 TA 这轮说完，否则收尾会写回旧名下）。 */
  hasActiveJobsOf(username: string): boolean { for (const j of this.jobs.values()) if (j.username === username && !j.done) return true; return false; }
  /** 常驻进程负载·对外聚合（零用户名/零对话键——隐私口径与 FairGate.snapshot 一致）。 */
  residentWorkersAggregate(): { count: number; busy: number; idle: number; maxIdleMs: number } {
    return this.pool.aggregate();
  }

  /** 常驻进程快照（**内部/单测用**：含用户名，绝不经任何 HTTP 出口透出）。 */
  residentWorkersSnapshot(): Array<{ username: string; busy: boolean; idleMs: number }> {
    return this.pool.snapshot();
  }

  /** 空闲回收一拍（单测直接驱动，免真等 15 分钟）。 */
  reapIdleWorkers(now?: number): number {
    return this.pool.reapOnce(now);
  }

  private spawnEngine(job: ChatJob, opts: ChatJobOpts): void {
    opts.payload = { ...opts.payload, outboundPolicy: outboundPolicyFor(opts.role) };
    const threed = opts.payload.threedGen;
    if (threed && typeof threed === 'object' && 'asyncDeliver' in threed && threed.asyncDeliver === true && this.mediaTasks?.isFull()) {
      opts.payload.threedGen = { ...threed, queueFull: true };
    }
    this.applyLessons(job, opts);
    job.spawnOpts = opts; // 记下启动参数：无进展看门狗自动续做时据它原样重开引擎（只重 spawn 引擎，媒体/排队不重做）
    if (this.useWorker && this.spawnEngineWorker(job, opts)) return; // 常驻工作进程优先；不占/失败则下面一次性 spawn（零回归）
    const child = spawn(opts.py, ['-m', 'owlagent_engine.cli', 'chat'], {
      cwd: opts.engineDir,
      env: opts.childEnv,
      windowsHide: true,
    });
    trackEngineChild(child); // T94：pid 台账登记（close/exit/error 自动注销）
    job.child = child;
    try {
      // RWR-S02：票据摘要随负载下发（明文绝不过引擎）；job_id 随负载下发：引擎据此逐轮读 steers/<id>.jsonl 里的中途补充（用户 2026-07-31「随时补充不打断」）
      child.stdin.write(JSON.stringify({ ...opts.payload, job_id: job.id, toolAuth: this.toolAuth.toEnginePayload(job.id) }));
      child.stdin.end();
    } catch (e) {
      // 防 EOF（用户 2026-08-02 真机「处理程序中途退出了」）：子进程已死时写 stdin 抛错绝不能冒成未捕获异常杀后端。
      log.warn(`引擎 stdin 写入失败（作业 ${job.id}·子进程可能没起来）：` + (e as Error).message);
    }

    // —— 无进展看门狗（用户 2026-08-08「彻底根治对话窗口长任务卡死」）：引擎任何一行输出都刷新 lastActivityAt；
    //   连续 NO_PROGRESS_MS 零输出＝判卡死 → 杀引擎，随后据「是否可断点续做」决定自动续做 or 如实报错兜底。
    //   与面板 kbcompile 同款；判定口径是「零输出」，正常干活时正文/状态/工具事件不断刷新、绝不误杀长任务。
    let lastActivityAt = Date.now();
    const watchdog = this.startNoProgressWatchdog(job, child, () => lastActivityAt);

    const onData = onChildLines(child.stdout, (line) => this.handleLine(job, line), () => {
      if (!this.ownsRound(job, child)) return false; // 旧引擎被停掉 / 顶替后仍吐的尾部块：整块丢弃，绝不喂进新引擎接手的这一轮
      lastActivityAt = Date.now(); // 有输出＝在干活，刷新无进展计时
      return true;
    });
    child.stderr.on('data', (d: Buffer) =>
      log.warn(`引擎 stderr（作业 ${job.id}）：` + d.toString('utf-8').slice(0, 200)),
    );
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      clearInterval(watchdog);
      if (!this.ownsRound(job, child)) return; // 自动续做正在换引擎 / 已经换过了：只让位，不收尾、不归还名额
      const rest = onData.takeRest(); // 残行 flush（引擎最后一行没带换行也绝不丢·与原手写分帧逐字等价）
      if (rest.trim()) this.handleLine(job, rest.trim());
      // ★ 绝不静默（用户「AI 出错也不能装没事」·五路 spawn 收口的最后一路：网页对话）：
      //   引擎子进程**异常退出**（非 0 退出码 / 被信号杀死——内存爆了被系统 OOM-kill、原生库 PyMuPDF·onnxruntime
      //   崩溃、run_agent 抛未捕获异常而 cmd_chat 只 try/finally 不 except、CLI main 也无顶层兜底）时，
      //   stdout 上**没有** {type:'error'} 行；若只顾在 finalizeWithWechat 里补一个干净的 end，前端就把
      //   「半截 / 空回复」当成正常结束（出错却装没事·让人干等或困惑）。故凡异常退出、且不是用户主动停止、
      //   引擎也没自报过错误 → 诚实补一条可行动的错误，且必须赶在下面 finalizeWithWechat 补 end **之前**。
      // 2026-10-21：模型单次调用挂死（退出码 75 / recoverable_restart）→ **整轮重来一次**（通道与定时任务早就是这个口径，网页此前没有）。
      if (isRecoverableRestart(job.lines, code) && (job.tempRestarts || 0) < 1 && !job.cancelled) {
        job.tempRestarts = (job.tempRestarts || 0) + 1;
        // 有计划就**带计划续跑**（避免整轮重来把已做的一批重做一遍）；没计划才整轮重来。
        if (openPlanStepsFromLines(job.lines) > 0 && this.maybeAutoContinue(job)) return;
        log.warn(`对话作业 ${job.id} 模型调用挂死（EX_TEMPFAIL），整轮重来一次（对话 ${job.convId}）`);
        this.emit(job, JSON.stringify({ type: 'status', text: '模型这一轮响应挂住了（单次调用超过 300 秒），正在整轮重来一次…' }));
        const tr = setTimeout(() => {
          if (job.done || job.cancelled) return;
          try { this.spawnEngine(job, job.spawnOpts as ChatJobOpts); } catch (e) {
            this.emit(job, JSON.stringify({ type: 'error', error: '整轮重来失败：' + (e as Error).message }));
            this.emitEnd(job);
            this.finish(job);
          }
        }, 1000);
        tr.unref?.();
        return;
      }
      if (shouldReportEngineCrash({ code, signal, cancelled: !!job.cancelled, sawError: this.jobSawError(job) })) {
        if (this.maybeAutoContinue(job)) {
          this.emit(job, JSON.stringify({ type: 'status', text: '引擎异常退出，已自动重开接着做…' }));
          return;
        }
        log.warn(`对话作业 ${job.id} 引擎异常退出（code=${code ?? '空'} signal=${signal || '无'}·对话 ${job.convId}）——已对用户诚实补报`);
        this.emit(job, JSON.stringify({ type: 'error', error: formatEngineExitNotice(code, CHAT_ENGINE_CRASH_NOTICE) }));
      }
      job.engineRoundDone = true;
      job.child = undefined;
      this.maybeAutoExtract(job, opts);
      void this.finalizeWithWechat(job);
    });
    child.on('error', (e) => {
      clearInterval(watchdog);
      if (!this.ownsRound(job, child)) return; // 同上：让位，绝不误伤新引擎
      this.emit(job, JSON.stringify({ type: 'error', error: formatEngineStartError(e) }));
      this.emitEnd(job);
      this.finish(job);
    });
  }

  /**
   * 这个子进程现在还管不管这一轮：作业登记的就是它，没有正在换引擎，作业也还没收尾。
   * 被停掉的旧引擎可能很晚才真的退出（卡在原生代码里、机器太忙），它迟到的输出、close、error 都要先过这一关。
   */
  private ownsRound(job: ChatJob, child: ChildProcess): boolean {
    return job.child === child && !job.restarting && !job.done;
  }

  /**
   * 停掉卡死的引擎，重开一个接着做（看门狗的两种自动续做共用）。等旧引擎真的退出才起新的，免得两个同时写一份断点；
   * 等到上限还没退就照样往下走，它迟到的事件由 ownsRound 挡住。复用同一个作业，引擎名额不归还。
   */
  private replaceEngine(job: ChatJob, old: ChildProcess, opts: ChatJobOpts): void {
    job.restarting = true; // 先立牌子再停：停的那一下就可能当场触发旧进程的 error
    void stopEngineAndWait(old).then(() => {
      job.restarting = false;
      if (job.done || job.cancelled) return; // 换的这会儿作业被停止 / 结束了：不再重开
      try {
        this.spawnEngine(job, opts);
      } catch (e) {
        this.emit(job, JSON.stringify({ type: 'error', error: '自动续做重开引擎失败：' + (e as Error).message }));
        this.emitEnd(job);
        this.finish(job);
      }
    });
  }

  /**
   * 常驻工作进程路（首响加速·阶段3）：按用户一个常驻 chat-serve 进程，payload 逐行下发、job_done 哨兵收尾。
   * 返回 true＝本轮已交给常驻进程；false＝本路不可用（池忙/起不来/写失败）→ 调用方回退一次性 spawn（零回归）。
   */
  private spawnEngineWorker(job: ChatJob, opts: ChatJobOpts): boolean {
    const key = job.username;
    let w = this.pool.get(key);
    if (w && (!w.child.pid || w.child.killed || w.child.exitCode !== null)) {
      this.pool.delete(key);
      w = undefined;
    }
    if (w?.busy) return false; // 池忙（同用户另一对话在飞）→ 一次性 spawn（并发能力不降级）
    if (!w) {
      try {
        w = this.pool.spawnWorker(key, opts);
      } catch {
        return false; // 起不来 → 一次性 spawn
      }
    }
    if (!w.child.pid) return false; // spawn 当场无 pid（如缺 Python 报 ENOENT）→ 交一次性 spawn 统一给人话报错
    w.busy = true;
    w.activeJobId = job.id;
    const child = w.child;
    job.child = child;
    job.engineRoundDone = false;
    let lastActivityAt = Date.now();
    let finished = false;
    const watchdog = this.startNoProgressWatchdog(job, child, () => lastActivityAt);
    const finishRound = (): void => {
      if (finished) return;
      finished = true;
      clearInterval(watchdog);
      child.stdout.off('data', onData);
      child.removeListener('close', onDown).removeListener('error', onDown);
      job.engineRoundDone = true;
      if (job.child === child) job.child = undefined; // 先解除引用再归还池，避免收尾期间点取消误杀新对话复用的常驻进程
      this.pool.markIdle(w);
      this.maybeAutoExtract(job, opts);
      void this.finalizeWithWechat(job);
    };
    const onData = onChildLines(child.stdout, (line) => {
      try {
        const t = (JSON.parse(line) as { type?: string }).type;
        if (t === 'job_done') {
          finishRound();
          return;
        }
        if (t === 'worker_ready') return; // 就绪信号不转发（纯内部握手）
      } catch {
        /* 非 JSON 行当普通行处理 */
      }
      this.handleLine(job, line);
    }, () => {
      if (finished || !this.ownsRound(job, child)) return false; // 已收尾 / 被停掉 / 被顶替：整块丢弃
      lastActivityAt = Date.now();
      return true;
    });
    // 常驻进程异常死亡（本轮在飞）→ 摘除出池 + 按崩溃同口径诚实补报（绝不装没事）
    const onDown = (): void => {
      this.pool.deleteIf(key, w);
      if (finished) return;
      finished = true;
      clearInterval(watchdog);
      child.stdout.off('data', onData);
      if (!this.ownsRound(job, child)) return; // 自动续做正在换引擎 / 已经换过了：旧进程迟到的 close 不许收掉新引擎正在做的这一轮
      this.pool.markIdle(w);
      // 2026-10-21：常驻引擎同样可能在模型挂死后掉线——有痕迹就整轮重来一次（与一次性引擎同口径）
      if (isRecoverableRestart(job.lines, null) && (job.tempRestarts || 0) < 1 && !job.cancelled) {
        job.tempRestarts = (job.tempRestarts || 0) + 1;
        if (openPlanStepsFromLines(job.lines) > 0 && this.maybeAutoContinue(job)) return;
        log.warn(`对话作业 ${job.id} 常驻引擎因模型挂死掉线，整轮重来一次（对话 ${job.convId}）`);
        this.emit(job, JSON.stringify({ type: 'status', text: '模型这一轮响应挂住了（单次调用超过 300 秒），正在整轮重来一次…' }));
        const tr = setTimeout(() => {
          if (job.done || job.cancelled) return;
          try { this.spawnEngine(job, job.spawnOpts as ChatJobOpts); } catch (e) {
            this.emit(job, JSON.stringify({ type: 'error', error: '整轮重来失败：' + (e as Error).message }));
            this.emitEnd(job);
            this.finish(job);
          }
        }, 1000);
        tr.unref?.();
        return;
      }
      if (shouldReportEngineCrash({ code: null, signal: null, cancelled: !!job.cancelled, sawError: this.jobSawError(job) })) {
        // 2026-10-21：常驻引擎异常死亡、计划还没做完 → 先续跑（与一次性引擎同口径）
        if (this.maybeAutoContinue(job)) {
          this.emit(job, JSON.stringify({ type: 'status', text: '对话引擎异常退出，已自动重开接着做…' }));
          return;
        }
        log.warn(`对话作业 ${job.id} 常驻引擎异常退出（对话 ${job.convId}）——已对用户诚实补报`);
        this.emit(job, JSON.stringify({ type: 'error', error: CHAT_ENGINE_CRASH_NOTICE }));
      }
      this.emitEnd(job);
      this.finish(job);
    };
    child.once('close', onDown);
    child.once('error', onDown);
    try {
      // payload 单行下发：_env 带本对话工作区 + 当前代理（spawn 时的 env 起来就冻住了，改了代理不重启后端永远用旧的；chat-serve 逐轮应用并回收）
      // 逐轮拼 _env：代理自带 15s TTL 缓存，取一次零成本（拼法见 core/proxy.ts engineEnv）
      child.stdin.write(
        JSON.stringify({
          ...opts.payload,
          job_id: job.id,
          toolAuth: this.toolAuth.toEnginePayload(job.id),
          _env: engineEnv({ OWLAGENT_FS_ROOT: opts.childEnv.OWLAGENT_FS_ROOT || '' }), // 代理有值才带；无值不带→引擎按「上轮有本轮无」回收
        }) + '\n',
      );
    } catch (e) {
      clearInterval(watchdog);
      child.stdout.off('data', onData);
      child.removeListener('close', onDown).removeListener('error', onDown);
      this.pool.markIdle(w);
      log.warn(`常驻引擎 stdin 写入失败（作业 ${job.id}）：` + (e as Error).message);
      return false;
    }
    return true;
  }

  /**
   * 无进展看门狗触发（连续 NO_PROGRESS_MS 引擎零输出＝判卡死）后的处置（用户 2026-08-08「自动续做＋兜底报错」）：
   *  · 可断点续做的知识库长任务（kbResumable）且没超自动续做上限 → 杀旧引擎、原样重开引擎接着炼（从盘上断点续做、
   *    已炼内容全量沿用、绝不从头、绝不漏料）；重开有上限（MAX_AUTO_RESTARTS）防无限重开叠泄漏进程。
   *  · 其余（普通对话作业 / 续做已到顶）→ 杀引擎并**如实报错**（保留已生成内容、让用户重发），绝不无声挂着。
   */
  private onEngineNoProgress(job: ChatJob, child: ChildProcess): void {
    if (job.done || job.cancelled) return;
    if (job.child !== child) return; // 已被顶替（极少数并发）→ 不重复处置
    const canResume = !!job.kbResumable && (job.autoRestarts || 0) < MAX_AUTO_RESTARTS && !!job.spawnOpts;
    if (canResume) {
      job.autoRestarts = (job.autoRestarts || 0) + 1;
      log.warn(`对话作业 ${job.id} 连续 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟零输出，判卡死→自动从断点续做（第 ${job.autoRestarts} 次）`);
      this.emit(
        job,
        JSON.stringify({
          type: 'status',
          text: `这条任务约 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟没有进展（多半是模型/网络卡住了），已自动重开、从已保存的断点接着做（已完成的部分不重来）…`,
        }),
      );
      this.replaceEngine(job, child, job.spawnOpts as ChatJobOpts); // 参数原样：新引擎从盘上断点续做
      return;
    }
    // 2026-10-21（目标：任务没做完就停）：卡死但**计划还没做完** → 按续跑处理（杀引擎、带上计划上下文重开）。
    //   这条补的是「模型卡住 15 分钟」：以前一律报错收尾、任务就此停住；现在有预算就接着做。
    {
      const open = openPlanStepsFromLines(job.lines);
      const used = job.autoTurns || 0;
      if (open > 0 && used < 3 && job.spawnOpts) {
        job.autoTurns = used + 1;
        job.roundMark = job.lines.length;
        const contOpts = this.continuationOpts(job, job.autoTurns);
        log.warn(`对话作业 ${job.id} 卡死（连续 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟零输出），计划仍有 ${open} 步未完成 → 按续跑重开（第 ${job.autoTurns}/3 轮）`);
        this.emit(job, JSON.stringify({ type: 'status', text: `这条任务约 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟没有进展（多半是模型/网络卡住了），已带上计划重开、接着做（第 ${job.autoTurns}/3 轮）…` }));
        this.replaceEngine(job, child, contOpts);
        return;
      }
    }

    // 不可续做 / 续做已到顶 → 如实报错兜底（杀引擎；其 close 见已 sawError 不再重复报崩溃，照常补 end + finish）。
    log.warn(`对话作业 ${job.id} 连续 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟零输出，判卡死→如实报错收尾（不可自动续做${job.kbResumable ? '·续做已到顶' : ''}）`);
    this.emit(
      job,
      JSON.stringify({
        type: 'error',
        error:
          `这条任务约 ${Math.round(NO_PROGRESS_MS / 60000)} 分钟没有任何进展，已自动停止（多半是模型或网络卡住了）。` +
          '上面已生成的内容都保留着；请把刚才的要求再发一次，我接着给你做。',
      }),
    );
    stopEngineTree(child); // close 回调里会补 end + finish（sawError 已为真，不重复报崩溃）
    // 兜底：极少数 close 迟迟不来（管道卡死）→ 强杀并强制收尾，保证订阅者一定收到 end。
    const t = setTimeout(() => {
      if (job.done) return;
      try {
        job.child?.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      this.emitEnd(job);
      this.finish(job);
    }, 3000);
    t.unref?.();
  }

  /** 只在成功的非极简对话结束后安排回顾。不要让排队任务保留附件、工具凭据和整段历史。 */
  private maybeAutoExtract(job: ChatJob, opts: ChatJobOpts): void {
    try {
      if (job.cancelled || opts.minimal || this.jobSawError(job)) return;
      const { username, workspaceKey, convId } = job;
      const last = lastUserText(opts.payload.messages).trim();
      if (!last || isQuotedTranslation(last) || /^(?:你好|您好|谢谢(?:你)?|多谢|收到|好的?|嗯+|明白了?|再见|hello|thanks?|hi|ok)[。！？!?.\s]*$/i.test(last)) return;
      if (!last.split(/\r?\n/).some(line => line.trim() && !sensitiveKinds(line).length)) return;
      // 并发、暂停和频率判断通过后再拼历史，避免每次短追问都重复扫描长对话。
      if (!this.memory.claimAutoExtraction(workspaceKey)) return;
      const messages = this.buildExtractMessages(job, opts);
      if (!messages.some(m => m.role === 'user')) return;
      const { engineDir, py, childEnv } = opts;
      void this.extractInBackground({ username, workspaceKey, convId },
        { engineDir, py, childEnv, payload: { providers: opts.payload.providers } }, messages).catch(() => {
        log.debug('本轮自动记忆未完成，不影响对话');
      });
    } catch {
      // 自动记忆不影响主对话收尾。
    }
  }

  private extractInBackground(
    job: Pick<ChatJob, 'username' | 'workspaceKey' | 'convId'>,
    opts: Pick<ChatJobOpts, 'engineDir' | 'py' | 'childEnv'> & { payload: Pick<ChatJobOpts['payload'], 'providers'> },
    messages: Array<{ role: string; content: string }>,
  ): Promise<void> {
    const source = 'conv:' + job.convId;
    return this.memory.extractions.run(job.workspaceKey, async client => {
      const candidates = await withExtractionSlot(job.username, async () => {
        if (!this.memory.getAutoExtract(job.workspaceKey)) return [];
        const items = this.memory.extractionItems(job.workspaceKey, source);
        const known = boundedKnownTexts(items.map((it) => it.text));
        const payload = { providers: opts.payload.providers, messages, known };
        let found: ExtractCandidate[] | undefined;
        return runEngineOnce({
          args: ['auto-extract'], client, payload, timeoutMs: 180_000, label: '自动记忆', fallbackError: '本轮没有记忆结果',
          onEvent(ev) {
            if (ev.type === 'result' && Array.isArray(ev.candidates)) found = ev.candidates as ExtractCandidate[];
          },
          pick: () => found,
        }, { config: () => opts });
      }, client);
      if (client.destroyed || !this.memory.getAutoExtract(job.workspaceKey)) return;
      // 查重可能触发本地向量计算，先归还对话引擎名额。
      const added = await applyExtractedCandidates(this.memory, job.workspaceKey, candidates, source, client);
      if (added) log.info('自动记忆新增 ' + added + ' 条');
    });
  }

  private buildExtractMessages(job: ChatJob, opts: ChatJobOpts): Array<{ role: string; content: string }> {
    const msgs: Array<{ role: string; content: string }> = [];
    let budget = 12_000; // 与 Python 回顾正文上限一致。
    const add = (role: string, raw: string) => {
      const body = role === 'assistant' ? stripThink(raw) : raw;
      const content = body.split(/\r?\n/).filter(line => !sensitiveKinds(line).length).join('\n').trim();
      if (!content) return;
      const part = content.slice(0, Math.min(4_000, budget)).replace(/[\uD800-\uDBFF]$/, '');
      if (!part) return;
      budget -= part.length;
      msgs.push({ role, content: part });
    };
    // 先从最近一轮取，避免为长对话开头的旧内容重复分词和截断。
    add('assistant', assembleAssistantReply(job.lines));
    const history = opts.payload.messages || [];
    for (let i = history.length - 1; i >= 0 && budget > 0 && msgs.length < 30; i--) {
      const m = history[i];
      if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string') add(m.role, m.content);
    }
    return msgs.reverse();
  }

  /**
   * 作业自然收尾：若本回合是"先生成再发我微信"，把刚产出的文件逐个取盘发到微信、各回一句回执，
   * 全部发完（或本就无文件）再 emit('end') + finish——保证回执赶在 end 之前到达前端。
   * 全程容错：发送失败只回一句友好提示，绝不阻断收尾。
   */
  /**
   * 服务端自动续跑：计划还有未完成步骤 → 重开引擎接着做（最多 3 轮）。返回 true 表示「这次不收尾」。
   * 判定全在纯函数 auto-continue.ts；这里只负责动作（发状态、记日志、重开）。绝不抛。
   */
  /** 构造「续跑那一轮」的启动参数：原历史 + 上一轮助手正文 + 续跑指令；continuation 标记让经验注入跳过。 */
  private continuationOpts(job: ChatJob, round: number): ChatJobOpts {
    const prev = (job.spawnOpts as ChatJobOpts).payload as { messages?: Array<{ role: string; content: string }> };
    const history = withContinuation(prev.messages || [], assembleAssistantReply(job.lines), serverContinuationText(round));
    // 量一下这一轮要重发多少字（首响 33~100 秒主要花在预填充上；有数才好谈省）
    log.info(`续跑第 ${round}/3 轮 payload：历史 ${history.length} 条 · 约 ${payloadChars(history)} 字`);
    return {
      ...(job.spawnOpts as ChatJobOpts),
      payload: { ...((job.spawnOpts as ChatJobOpts).payload as object), messages: history } as ChatJobOpts['payload'],
      continuation: true,
    };
  }

  private maybeAutoContinue(job: ChatJob): boolean {
    try {
      if (job.done || job.external || job.cancelled || !job.convId || !job.spawnOpts) return false;
      // 2026-10-21：报错默认不续；但**传输层/网关类**的临时错误（502/连接重置/超时）值得给一次机会——
      //   云上日志里这类 502 见过不止一次，任务因此判死太亏。只给一次，且第二次仍报错就如实收尾。
      if (this.jobSawError(job)) {
        const errs = errorLinesText(job.lines);
        const transient = errs.length > 0 && errs.every((e) => isTransientEngineError(e));
        if (!transient || (job.autoTurns || 0) >= 1) return false;
        log.info(`自动续跑：本轮是临时错误（${errs[0].slice(0, 60)}），给一次接续机会 · 作业 ${job.id.slice(0, 8)}`);
        // 前面那条错误气泡已经发出去了，这里必须说明「为什么还会有后续内容」——否则用户以为系统自相矛盾。
        this.emit(job, JSON.stringify({ type: 'status', text: '刚才连接断了一下（临时错误），已自动接着做完…' }));
      }
      if ((job.kind || 'chat') !== 'chat') return false;
      let open = openPlanStepsFromLines(job.lines);
      // 本作业流里没有计划事件（模型这轮没重发计划）→ 回退到会话里存的那份：计划是跨作业落盘的，别误判成「做完了」。
      // ★2026-10-21 两道收敛（防「僵尸计划」把之后每一轮都拖着续跑）：
      //   ① 只在**本作业第一次**续跑判定时回退（续跑一开始，引擎会重新读盘并把计划事件发出来，之后用流里的）；
      //   ② 同一对话**每个进程只回退一次**（用户换了话题、旧计划还挂着 pending 时，不至于被反复复活）。
      // 不同账号或角色的旧对话可能同名。回退名额和实际读取都按当前工作区隔离。
      const planKey = conversationScope(job.workspaceKey || job.username, job.convId);
      if (open === 0 && this.conversations && (job.autoTurns || 0) === 0 && !this.planFallbackUsed.has(planKey)) {
        try {
          const conv = this.conversations.getOne(job.workspaceKey || job.username, job.convId, job.profileDir);
          open = planOpenFromStored(conv?.messages as Array<{ role?: string; codingPlan?: Array<{ status?: unknown }> }> | undefined);
          if (open > 0) this.planFallbackUsed.add(planKey);
        } catch { /* 读不到就按 0 处理，不连累收尾 */ }
      }
      const used = job.autoTurns || 0;
      // 用户明确说「先这样/就到这里」→ 绝不自动续（计划没做完也不抢控制权）
      {
        const msgs = (job.spawnOpts.payload as { messages?: Array<{ role?: string; content?: string }> }).messages || [];
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        if (lastUser && userAskedToStop(lastUser.content)) {
          log.info(`自动续跑跳过：用户最后一句是收束语（作业 ${job.id.slice(0, 8)}）`);
          return false;
        }
      }
      if (!shouldServerAutoContinue({ openSteps: open, rounds: used })) {
        // 到上限但计划没做完：明确告知（不默默停住）
        if (open > 0 && used > 0) {
          this.emit(job, JSON.stringify({ type: 'status', text: `计划还有 ${open} 步没做完，自动续跑已到上限（${used}/3 轮）——说一句「继续」可以再来 3 轮。` }));
        }
        return false;
      }
      // 空转闸：已经续过至少一轮，而这一轮一个工具都没调用 → 不再续（别陪着模型说「收到」烧预算）。
      if (used > 0 && countToolCallsSince(job.lines, job.roundMark || 0) === 0) {
        log.warn(`自动续跑第 ${used} 轮零工具调用（计划仍有 ${open} 步未完成）——不再续跑，交还用户 · 作业 ${job.id.slice(0, 8)}`);
        // 2026-10-21：不续也要把原因说清楚——否则用户只看到「又停住了」。
        this.emit(job, JSON.stringify({ type: 'status', text: `计划还有 ${open} 步没做完，但这一轮没有实际进展（没调用任何工具），先停在这里——说「继续」或补充一句要求即可接着做。` }));
        return false;
      }
      const round = used + 1;
      const contOpts = this.continuationOpts(job, round);
      job.autoTurns = round;
      job.roundMark = job.lines.length; // 下一轮从这一刻起算「有没有干活」
      // 在飞工具没回来：这轮是「任务未完成」，续跑会重做；先如实记一条（不刷给用户看，免得像报错）。
      if (job.pendingTools && job.pendingTools.size) {
        log.warn(`自动续跑前仍有工具未返回：${interruptedToolsNote(job.pendingTools, Date.now()) || ''} · 作业 ${job.id.slice(0, 8)}`);
        job.pendingTools.clear();
      }
      this.journalWrite(job, 'process', '过程', { text: `↻ 系统自动续跑 ${round}/3：计划还有 ${open} 步未完成，接着做` });
      this.emit(job, JSON.stringify({ type: 'status', text: `计划还有 ${open} 步没做完，自动接着做（第 ${round}/3 轮）…` }));
      const t = setTimeout(() => {
        if (job.done || job.cancelled) return;
        try {
          this.spawnEngine(job, contOpts);
        } catch (e) {
          log.warn(`自动续跑重开引擎失败（作业 ${job.id}）：` + (e as Error).message);
          this.emitEnd(job);
          this.finish(job);
        }
      }, 600);
      t.unref?.();
      return true;
    } catch (e) {
      log.warn('自动续跑判定失败（不影响本次收尾）：' + (e as Error).message);
      return false;
    }
  }

  private async finalizeWithWechat(job: ChatJob): Promise<void> {
    // 2026-10-21（目标：任务没做完就停）：引擎正常收尾但计划还没做完 → 就地再起一轮，**不发 end**，
    //   前端看到的是同一条回复继续往下长（与「无进展续做」同一思路，区别是这里是正常收尾、那是卡死）。
    if (this.maybeAutoContinue(job)) return;
    try {
      // ★T115 空回合诚实补报（2026-09-05）：引擎**正常跑完**却 0 正文 0 产物 0 错误——旧行为是补个干净的 end，
      //   前端于是渲染一条空气泡（2026-09-03/04 两个真机样本）。这里赶在 end 之前补一条**可重试**的错误：前端据
      //   retryable 出「重新生成」，而不是让人对着空白发愣。放在 finalizeWithWechat 一处＝一次性/常驻两条引擎路
      //   （child close 与 job_done → finishRound）都经它收尾，同一逻辑只留一处；用户主动停止的那轮不掺和。
      if (!job.cancelled && !job.external && !this.jobSawError(job)) {
        // 产物判定看「发没发过产物事件」而非「收不收得到 URL」：图片落盘失败回退内嵌 b64 的那种用户明明看见了图
        const sawProduct = job.lines.some((l) => /"type":"(image|video|file)"/.test(l));
        if (!assembleAssistantReply(job.lines).trim() && !sawProduct) {
          log.warn(`对话作业 ${job.id} 正常退出但零产出（对话 ${job.convId}·模型 ${job.model}）——已对用户诚实补报，可一键重试`);
          this.emit(job, JSON.stringify({
            type: 'error',
            retryable: true,
            error: '这轮没有产出（模型没返回任何内容）。点「重新生成」再试一次，或者换个说法。',
          }));
        }
      }
      if (job.autoSendWechat) {
        const files = job.producedFiles || [];
        if (files.length && this.wechatGateway && this.media) {
          for (const pf of files) {
            try {
              const resolved = this.media.resolveByUrl(job.profileDir, pf.url);
              if (!resolved) continue;
              const fbuf = fs.readFileSync(resolved.diskPath);
              // T131：查通道用**工作区键**——网关内部查的是 channels 库（users 键即工作区键），
              //   网页端同一件事已在 chat/routes.ts 用 a.workspaceKey，这里是最后一处没拉齐的。
              const r = await this.wechatGateway.sendProductToWechat(
                wechatKeyFor(job),
                resolved.kind,
                fbuf,
                resolved.fileName,
              );
              this.emit(
                job,
                JSON.stringify({
                  type: 'delta',
                  text: r.ok
                    ? `\n\n✅ 已把《${resolved.fileName}》发到你微信，查收～`
                    : `\n\n（《${resolved.fileName}》没发成：${r.error || '未知原因'}）`,
                }),
              );
            } catch (e) {
              this.emit(job, JSON.stringify({ type: 'delta', text: `\n\n（发微信失败：${(e as Error).message}）` }));
            }
          }
        } else if (!files.length) {
          // 用户要"生成并发微信"，但这次没产出文件（如只回了文字）→ 诚实说明，免得以为发了。
          this.emit(job, JSON.stringify({ type: 'delta', text: '\n\n（这次没有生成可发送的文件，故未发微信。）' }));
        } else if (!this.wechatGateway) {
          this.emit(job, JSON.stringify({ type: 'delta', text: '\n\n（未接入微信通道，无法自动发微信；可在「外部通道」扫码登录后，对该文件说"发我微信"。）' }));
        }
      }
    } finally {
      this.emitEnd(job);
      this.finish(job);
    }
  }

  private handleLine(job: ChatJob, line: string): void {
    // ★ 工具心跳（T122）：引擎在长工具（单张生图几分钟、一批几十分钟、超长生成）执行期间每 30 秒发一条。
    //   目的只有一个——让 onData 的 chunk 回调刷新 lastActivityAt，正在**真干活**的引擎不被 15 分钟无进展看门狗误杀
    //   （批量出图本来就长时间不吭声）。纯服务端信号：**不转发前端、不进 job.lines、不落盘**（否则刷新/重连会重放一堆心跳）。
    if (line.includes('"heartbeat"')) {
      try {
        const ev = JSON.parse(line) as { type?: string };
        if (ev.type === 'heartbeat') return;
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // ★T146 模型调用记账事件（族在 ./usage-collect.ts）：引擎每完成一次模型调用吐一条。
    //   纯服务端信号：**不转发前端、不进 job.lines、不落盘**（否则对话库白白变胖，且刷新重放会重复计账）。
    if (takeUsageLine(line, job, (kind, src, data) => this.journalWrite(job, kind, src, data))) return;
    // 部署本地模型（2026-09-18）：拉好的模型在作业里就地登记进本角色模型列表（登记同一处 models/local-deploy.ts）——此前只在「转发给页面」那步做，页面关了不登、且登进账号默认角色。纯服务端、不转发前端；没登记上把如实说明接进回复。
    if (line.includes('"local_model_deploy"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; model?: unknown };
        if (ev.type === 'local_model_deploy') {
          const model = localModelName(ev.model);
          const miss = model ? registerLocalModels(this.models, job.workspaceKey, [model]) : '';
          if (miss) this.emit(job, JSON.stringify({ type: 'delta', text: miss }));
          return;
        }
      } catch { /* 解析失败 → 当普通行转发 */ }
    }
    // 生成文档（Word 等交付物）：把 base64 落到硬盘 files 目录，事件改成小 URL 再转发——
    // 前端只存 URL + 出"下载卡片"（同图片那套：不塞大 base64 进对话/浏览器）。同时记进 OutputStore，刷新/换机可对账。
    if (this.media && line.includes('"file"') && (line.includes('"b64"') || line.includes('"source_path"'))) {
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          b64?: string;
          source_path?: string;
          name?: string;
          mime?: string;
          ext?: string;
          save_to?: string;
          saved_path?: string; // 引擎已按 save_to 落好（相对＝对话工作区里的文件夹·绝对＝本机那个位置·没有那个盘＝C 盘同样位置·2026-09-26）
          source?: unknown; // PPT 的「真·源大纲」：存成 <uuid>.pptx.source 旁车，供在线编辑读真源重渲（与原件分毫不差）
        };
        if (ev.type === 'file' && (ev.b64 || ev.source_path)) {
          try {
            let sourcePath: string | undefined;
            if (ev.source_path) sourcePath = resolveWorkspaceSourcePath(job.spawnOpts?.childEnv.OWLAGENT_FS_ROOT || '', ev.source_path);
            // 只有 PPT 会带 source（true·源大纲）；随手写成旁车。其它文件 source 为空 → 不写旁车（零回归）。
            const sourceJson = ev.source && typeof ev.source === 'object' ? JSON.stringify(ev.source) : undefined;
            const url = sourcePath
              ? this.media.saveFileFromPath(job.profileDir, sourcePath, ev.ext || 'bin', ev.mime || 'application/octet-stream', ev.name, sourceJson)
              : this.media.saveFileB64(job.profileDir, ev.b64!, ev.ext || 'bin', ev.mime, ev.name, sourceJson);
            // ⚠️ 文档(Word/PPT/Excel)**绝不记进 OutputStore**——它是"对话↔生成图"的恢复记录，
            // 文档进去会被加载时的 reconcileLostImages 当成"丢了的图"补回 → 渲染成 <img> 加载失败 →
            // 刷新后冒出"图片暂时无法加载"假占位（用户 2026-06-11 报：PPT 根本没图却弹这个）。
            // 文档自有下载卡片随对话持久化，不需要图恢复机制。
            // 用户要求存到本机某处（如桌面）→ 本机部署写到桌面；云端按「用户+角色专属文件夹」归档（不堆服务器桌面）。
            let savedPath: string | undefined = ev.saved_path || undefined; // 引擎已落好 → 直接交给文件卡片（不再二次落、也不再按「存桌面」多存一份）
            // 模型漏传 save_to 时，用本回合用户的"存到桌面"意图兜底——绝不让"做了文件却没落地"再发生。
            const saveTo = ev.saved_path ? '' : ev.save_to || job.desktopFallback;
            if (job.deliveryHintPending) { job.deliveryHintPending = false; try { this.memory.markDeliveryHinted(job.workspaceKey); } catch { /* T127 记账失败不连累交付 */ } }
            let saveNote = '';
            const saved = saveTo
              ? resolveLocalSaveDir(saveTo, { username: job.username, workspaceKey: job.workspaceKey })
              : null;
            if (saved) {
              try {
                const source = sourcePath || this.media.resolveUrlToPath(url) || Buffer.from(ev.b64 || '', 'base64');
                savedPath = saveDeliveryCopySync(saved, ev.name || '文档', ev.ext || 'docx', source);
              } catch (e) {
                log.warn('保存到本机指定位置失败：' + (e as Error).message);
                if (!isPublicMode()) saveNote = localSaveFailure(e, saved.dir);
              }
            }
            this.emit(
              job,
              JSON.stringify({
                type: 'file',
                url,
                name: ev.name || '文档',
                mime: ev.mime,
                ext: ev.ext,
                savedPath: isPublicMode() ? undefined : savedPath,
              }),
            );
            if (saveNote) this.emit(job, JSON.stringify({ type: 'delta', text: `\n\n（${saveNote}）` }));
            // "先生成再发我微信"：记下本回合产出文件，作业收尾（end 前）逐个取盘发微信。
            if (job.autoSendWechat) (job.producedFiles ||= []).push({ url, name: ev.name || '文档' });
          } catch (e) {
            this.emit(job, JSON.stringify({ type: 'error', error: '文档落盘失败：' + (e as Error).message }));
          }
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // 拦截记忆回写事件：服务端落库、不转发前端（在作业内做，刷新也不影响记忆写入）。
    if (line.includes('"memory"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; kind?: string; text?: string; important?: boolean; category?: string; rationale?: string; appliesWhen?: string };
        if (ev.type === 'memory' && ev.text) {
          // 记忆一·分类三段字段随事件透传（缺省 → undefined → 走老路，逐字节零回归）。
          // 走 addAuto·带**近义重复写入闸**（#436）：模型主动 remember 的「意思相同换个说法」也不重复记。auto=true：算「AI 自动记住」，
          //   面板标蓝备注、与用户手动录入区分。fire-and-forget：写库本就是服务端异步副作用、不被前端流转发等待（近义闸异常已内部吞掉）。
          // 2026-09-21：带上「在哪次对话里学到的」——一事一议的记忆只在这次对话里生效（模型分了类才有效；长期条目只作备注）
          void this.memory.addAuto(job.workspaceKey, ev.kind === 'preference' ? 'preference' : 'fact', ev.text, !!ev.important, { ...memoryExtraFromEvent(ev), scopeId: `conv:${job.convId}` });
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // 自我进化（§2.7）：引擎 update_profile → memory_profile 事件 → 后端覆盖式更新该用户的"用户画像"滚动摘要。纯服务端、不转发前端。
    if (line.includes('"memory_profile"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; text?: string };
        if (ev.type === 'memory_profile' && typeof ev.text === 'string') {
          this.memory.setProfile(job.workspaceKey, ev.text);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // 记忆六·严格遗忘（说忘真忘）：引擎 forget → memory_forget 事件 → 后端**真删**匹配记忆并留「已遗忘」墓碑。纯服务端、不转发前端。
    if (line.includes('"memory_forget"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; query?: string };
        if (ev.type === 'memory_forget' && typeof ev.query === 'string' && ev.query.trim()) {
          this.memory.forget(job.workspaceKey, ev.query);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // AI 自建定时任务（仅网页对话开放）：引擎 create_scheduled_task → schedule 事件 → 后端据用户上下文落库到调度器。
    // 纯服务端创建、不转发前端（AI 的文字确认「已登记…」另行送达；任务出现在「定时任务」面板，刷新即见）。
    if (this.scheduledJobs && line.includes('"schedule"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; name?: string; schedule?: string; prompt?: string; output?: string; runAt?: number };
        if (ev.type === 'schedule' && ev.name && ev.prompt) {
          // T131：落库键＝**发起这轮对话的角色工作区**（定时任务面板按 a.workspaceKey 读）——此前落账号名，
          //   非默认角色下建的任务在该角色面板里查不到（跑去了默认角色那儿）。
          //   数据安全：调度器 allJobs() 是全键拉平、照单全收，落到 r: 键的任务照样到点跑；
          //   旧的、之前落在账号键下的任务原地不动、依旧在默认角色面板可见——不迁移、不丢。
          const dj = this.scheduledJobs.createDeduped(job.workspaceKey, { // ★T142 查重：同一件事绝不登记两遍（口径与面板/通道同一处）
            name: ev.name,
            schedule: ev.schedule || '',
            prompt: ev.prompt,
            // 产出去向：对话里建的任务，模型没点明渠道就默认「当前对话窗口」——到点结果回到这条对话，
            //   而不是只塞进「定时任务」面板让用户去查（用户 2026-07-02 真机反馈）。
            output: (ev.output && ev.output.trim()) || '当前对话窗口',
            runAt: typeof ev.runAt === 'number' ? ev.runAt : undefined, // 篇18 §2.2 一次性任务的触发时刻
            // 记住"从哪条对话建的"：到点据此把结果回投这条对话（或按去向另开新对话），并用发起用户的工作区/媒体目录落图。
            originConvId: job.convId,
            originWorkspaceKey: job.workspaceKey,
            originProfileDir: job.profileDir,
          });
          if (dj.existing) this.emit(job, JSON.stringify({ type: 'status', text: duplicateJobNotice(dj.existing) + '——要改去向或时间，去「定时任务」面板编辑那条。' })); // 撞了就当场说出来：绝不让模型那句「已登记…」独自留在屏幕上骗人
          log.info(`用户 ${job.username}（工作区 ${job.workspaceKey}）经对话创建定时任务「${ev.name}」（${dj.existing ? '已有同样任务·未重复登记' : dj.job ? '成功' : '失败/超上限'}，${ev.runAt ? '一次性' : '计划=' + (ev.schedule || '手动')}）`);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // 只登记后台三维任务的来源和交付参数。状态事件不直接转发给浏览器。
    if (this.mediaTasks && line.includes('"pending3d"')) {
      try {
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (ev.type === 'pending3d' && typeof ev.taskId === 'string' && ev.taskId) {
          const source = submittedModel(job.spawnOpts?.payload.threedGen, ev);
          if (!source) {
            log.warn('三维任务来源缺失或与提交配置不一致，未启动轮询');
            return;
          }
          const t = this.mediaTasks.add({
            kind: 'threed',
            taskId: ev.taskId,
            ...source,
            convId: job.convId,
            workspaceKey: job.workspaceKey,
            profileDir: job.profileDir,
            username: job.username,
          });
          if (!t) {
            this.emit(job, JSON.stringify({ type: 'delta', text: '\n三维任务已提交，但未能登记自动取回。请保留服务商任务号 ' + ev.taskId + '，不要重复提交。\n' }));
          }
          log.info(`用户 ${job.username} 经对话建了后台 3D 任务（${t ? '已登记·扫描器将自动送回' : '登记失败/超上限'}，task=${ev.taskId}）`);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // AI 自建技能（全通道开放）：引擎 create_skill → skill 事件 → 后端据用户上下文落库到该用户技能库。
    // 纯服务端创建、不转发前端（AI 的文字确认「已存成技能…」另行送达；技能出现在「技能」面板，刷新即见）。
    if (handleSkillEvent(line, job, this.skillsStore)) return;
    // AI 把整理好的内容存入知识库（用户在对话里确认后）：引擎 add_to_knowledge → knowledge 事件 → 后端据用户上下文真正落库。
    // 纯服务端落库、不转发前端（AI 的文字「已存入知识库…」另行送达；条目出现在「知识库」面板、刷新即见）。落库失败才回一句，免误导。
    if (handleKnowledgeEvent(line, job, this.knowledge, this.knowledgeVec, (json) => this.emit(job, json))) return;
    if (handleTodoEvent(line, job, this.scheduledJobs)) return;
    if (handleConfirmEvent(line, job, (key, value, kind) => this.setPendingConfirm(key, value, kind), (json) => this.emit(job, json))) return;
    // ★ 无进展看门狗·可续做标记（用户 2026-08-08）：对话版「整理成知识库」在动模型前经此告知「本作业可断点续做」——
    //   看门狗判卡死时据此自动有界续做（重开引擎从盘上断点接着炼），而非杀了报错让用户重发。纯服务端置位、不转发前端。
    if (line.includes('"kb_resumable"')) {
      try {
        const ev = JSON.parse(line) as { type?: string };
        if (ev.type === 'kb_resumable') {
          job.kbResumable = true;
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // ★ 批量出图可续做标记（T122·与 kb_resumable 同款）：引擎开工时若本轮是批量出图就发一条——
    //   看门狗判卡死时自动重开引擎（同一 job.id → 同一本批次台账 → 从第 N+1 张只补缺，绝不重做已出好的那几张）。
    //   纯服务端置位、不转发前端。
    if (line.includes('"batch_resumable"')) {
      try {
        const ev = JSON.parse(line) as { type?: string };
        if (ev.type === 'batch_resumable') {
          job.kbResumable = true; // 复用同一条「可有界自动续做」通道（onEngineNoProgress 的 canResume 直接认它）
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // AI 从对话启动「文件夹批量整理→知识库」后台长任务：引擎 organize_folder_to_knowledge → kbtask_start → 后端据用户上下文开跑。
    // 纯服务端启动、不转发前端（AI 的文字「已开始整理…」另行送达；实时进度/中止/续跑在「文件夹整理成知识库」面板）。
    if (this.kbTasks && line.includes('"kbtask_start"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; folder?: string; kbTitle?: string; focus?: string; targetWords?: number };
        if (ev.type === 'kbtask_start' && ev.folder && ev.kbTitle) {
          // 2026-08-23 评审修复（主张①属实）：对话触发的后台整理链与 kbtask 管理路由同等级授权复核——
          //   云端/公开模式一律婉拒（该链会 spawn 引擎读「调用方给的服务器文件夹」·越权读取服务端文件），
          //   本地模式行为分毫不变。与管理路由 POST /kbtask 同口径。
          if (isPublicMode()) {
            this.emit(job, JSON.stringify({ type: 'delta', text: '\n（云端模式不支持整理服务器上的文件夹——这是本机桌面版功能。）' }));
            return;
          }
          const task = this.kbTasks.start(job.username, job.workspaceKey, {
            folder: ev.folder,
            kbTitle: ev.kbTitle,
            focus: ev.focus,
            targetWords: ev.targetWords,
          });
          if (task) {
            log.info(`用户 ${job.username} 经对话启动文件夹整理任务「${ev.kbTitle}」← ${ev.folder}`);
          } else {
            this.emit(job, JSON.stringify({ type: 'delta', text: '\n（没能启动整理任务：可能正在进行的任务太多，麻烦到「文件夹整理成知识库」面板看一下。）' }));
          }
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // AI 中止「文件夹整理→知识库」任务：取消该用户当前在跑/暂停的整理任务（已入库内容保留、可续跑）。纯服务端。
    if (this.kbTasks && line.includes('"kbtask_cancel"')) {
      try {
        const ev = JSON.parse(line) as { type?: string };
        if (ev.type === 'kbtask_cancel') {
          const n = cancelActiveKbTasks(this.kbTasks, [job.username]);
          log.info(`用户 ${job.username} 经对话中止文件夹整理任务（${n} 个）`);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // MCP 连接状态：引擎连每个 MCP server 的结果（成功+工具数 / 失败+原因）→ 记回面板，诚实展示连没连上。纯服务端、不转发前端。
    if (this.mcpStore && line.includes('"mcp_status"')) {
      try {
        const ev = JSON.parse(line) as { type?: string; id?: string; ok?: boolean; toolCount?: number; error?: string };
        if (ev.type === 'mcp_status' && ev.id) {
          // T131：回写键＝角色工作区——下发给引擎的清单本来就是 enabledRuntime(a.workspaceKey)，
          //   回写却按账号名，非默认角色下 setStatus 找不到条目、`return null` 一声不吭，面板永远停在「未连接」。
          const snapshot = job.spawnOpts?.payload.mcp?.find((server) => server.id === ev.id);
          if (job.spawnOpts && !snapshot) return;
          const wrote = this.mcpStore.setStatus(job.workspaceKey, ev.id, ev.ok ? 'connected' : 'error', {
            expectedVersion: snapshot?.updatedAt,
            toolCount: ev.toolCount,
            error: ev.ok ? undefined : ev.error || '连接失败',
          });
          // 回写落空就 warn：做不到还不吭声比「做不到 + 一句提示」更差——下次错配当场看得见。
          if (!wrote) log.warn(`MCP 状态回写落空：工作区 ${job.workspaceKey} 的服务已变更或不存在，忽略旧状态`);
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // AI大数据·KP 工具的"调用计费 + 结果缓存"回写（用户 2026-06-12）：引擎聊天里调精准线索查 KP 时，经此事件让后端
    // 记调用统计(recordCall) 与写查询缓存(cacheSet)——否则聊天路径绕开面板那层，「调用统计/缓存」永远是 0。纯服务端记账、不转发前端。
    if (this.bigData && line.includes('"bigdata_call"')) {
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          calls?: Array<{
            capability?: string;
            cacheKey?: string;
            cacheType?: string;
            cacheLabel?: string;
            cacheData?: unknown;
          }>;
        };
        if (ev.type === 'bigdata_call' && Array.isArray(ev.calls)) {
          for (const c of ev.calls) {
            if (c.capability) this.bigData.recordCall(job.username, c.capability);
            if (c.cacheKey)
              this.bigData.cacheSet(job.username, c.cacheKey, c.cacheType || '', c.cacheLabel || '', c.cacheData);
          }
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    // 生成图：把高清 base64 落到本地硬盘，事件改成小 URL 再转发——前端只存 URL（不塞大 base64）。
    if (this.media && line.includes('"image"') && line.includes('"b64"')) {
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          images?: Array<{ b64?: string; mime?: string; url?: string }>;
        };
        if (ev.type === 'image' && Array.isArray(ev.images)) {
          ev.images = ev.images
            .map((im) => {
              if (!im.b64) return im; // 已是 url，直接放行
              // 空图/损坏防线：太小的"图"直接丢弃，绝不存盘、绝不展示（避免 70 字节空图、坏图）。
              const bytes = Buffer.byteLength(im.b64, 'base64');
              if (bytes < MIN_IMAGE_BYTES) {
                log.warn(`丢弃退化空图（约 ${bytes} 字节，模型疑似返回空内容）`);
                return null;
              }
              try {
                const url = this.media!.save(job.profileDir, im.b64, im.mime);
                // ⭐ 落盘成功的此刻，持久记下「此对话生成了此图」——作为对话↔图的权威记录。
                // 浏览器若没来得及把链接写盘（刷新/更新/关页），加载时可据此自愈，图不再"丢"。
                this.outputs?.record(job.workspaceKey, job.convId, {
                  url,
                  mime: im.mime,
                  at: Date.now(),
                });
                return { url, mime: im.mime };
              } catch (e) {
                log.warn('图片落盘失败，回退内嵌 base64：' + (e as Error).message);
                return im; // 写盘失败（非空图，多为磁盘问题）→ 保留 b64，前端仍能显示
              }
            })
            .filter((im): im is { b64?: string; mime?: string; url?: string } => im !== null);
          // 全部是退化空图 → 不发空的 image 事件，而是给用户一个明确的"重试"提示。
          if (ev.images.length === 0) {
            this.emit(
              job,
              JSON.stringify({
                type: 'error',
                error: '这次没能生成出图片（模型返回了空图），请重试或换个说法。',
              }),
            );
            return;
          }
          this.emit(job, JSON.stringify(ev));
          return;
        }
      } catch {
        /* 解析失败 → 当普通行转发 */
      }
    }
    if (this.media && line.includes('"video"')) {
      try {
        const saved = videoFromEvent(line, this.media, job.profileDir, job.spawnOpts?.childEnv.OWLAGENT_FS_ROOT || '');
        if (saved) {
          this.emit(job, JSON.stringify({ type: 'video', ...saved }));
          if (job.autoSendWechat) (job.producedFiles ||= []).push({ url: saved.url, name: `${saved.name}.${saved.ext}` });
          return;
        }
      } catch (e) {
        this.emit(job, JSON.stringify({ type: 'error', error: '视频落盘失败：' + (e as Error).message }));
        return;
      }
    }
    this.emit(job, line);
  }

  /** 本作业到目前为止是否已出现过一条 error 事件（与 finish 用量判定同口径）——异常退出时据此不重复报错。 */
  private jobSawError(job: ChatJob): boolean {
    for (const line of job.lines) {
      if (!line.includes('"error"')) continue; // 便宜预筛：绝大多数 delta 不含此子串，避免逐行 JSON.parse
      try {
        if ((JSON.parse(line) as { type?: string }).type === 'error') return true;
      } catch {
        /* 跳过坏行 */
      }
    }
    return false;
  }

  private emit(job: ChatJob, line: string): void {
    // T117 首响打点：只有引擎真产出的可见事件（delta/text/thinking/tool）才算「首事件」——
    //   skills/sources/coding 是作业起始的瞬时壳事件，计进来等于把首响量成 0ms（同一把尺见 first-response.ts）。
    if (!job.firstEventAt && !job.external && isEngineFirstEvent(line)) job.firstEventAt = Date.now();
    job.lines.push(line);
    if (!job.external) {
      this.persistAppend(job, line); // 同步落盘这条事件——程序重启后仍能从盘上重放，绝不丢已生成内容（镜像作业纯内存瞬态·不落盘，绝不在重启后被重放、免与权威投递重复）
      this.journalAppend(job, line); // ⭐ 会话日志（仅追加·用户 2026-08-15）：模型看到的一切与做的一切按对话留痕
    }
    if (isEndLine(line)) this.reportInterruptedTools(job); // 2026-10-21：先如实报「工具没回来」，再发 end
    if (isEndLine(line) && job.subs.size > 0) this.markAcked(job); // T115：有人在听的时候发的 end＝结果当场送达
    for (const sub of job.subs) {
      try {
        sub(line);
      } catch {
        /* 单个订阅出错不影响其它 */
      }
    }
  }

  /**
   * 计划终态收口（黑盒 OA-20260819-01）：把本轮最后一份 coding_plan 快照落定终态 + 落 ended_at——
   *   模型正文已交付却忘给计划末步打卡时，步骤卡不再永远转圈、计时不再一直涨（成功/失败/被停三态同口径）。
   *   只看最后一条计划快照（整份快照语义·旧的不管）；没有计划/已收口过 → 空操作。绝不抛（收尾路径绝不能被它连累）。
   */
  /**
   * 2026-10-21（真机：批量查电话两次都「中途暂停」）：收尾时还有工具没回来，说明这一轮**是在工具执行中被中断的**——
   *   不给任何痕迹，事后只能靠猜。这里如实留两处：运维日志一行 + 对话「运行过程」一条状态（用户也看得到）。
   *   只报告、绝不改流程：工具结果若随后到达，事件照旧进缓冲（本方法只是收尾时点的一次核对）。
   */
  private reportInterruptedTools(job: ChatJob): void {
    try {
      const pend = job.pendingTools;
      if (!pend || pend.size === 0) return;
      const list = interruptedToolsNote(pend, Date.now());
      if (!list) return;
      log.warn(`作业收尾时仍有工具没回结果：${list} · 作业 ${job.id.slice(0, 8)}` + (job.convId ? ` · 对话 ${job.convId.slice(0, 8)}` : ''));
      this.emit(job, JSON.stringify({ type: 'status', text: `⚠️ 本轮在工具执行中被中断：${list} 没有返回结果。计划里没走完的步骤已标「未完成·需核对」，点「继续」可以接着做（已查过的会走缓存，不会重复计费）。` }));
      this.journalWrite(job, 'process', '过程', { text: `⚠️ 收尾时工具仍未返回：${list}` });
    } catch (e) {
      swallow('jobs:interruptedTools', e);
    }
  }

  private emitPlanClosure(job: ChatJob): void {
    try {
      for (let i = job.lines.length - 1; i >= 0; i--) {
        const line = job.lines[i];
        if (!line.includes('"coding_plan"')) continue; // 便宜预筛
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (ev.type !== 'coding_plan') continue;
        job.planClosed = true;
        const before = Array.isArray(ev.steps) ? (ev.steps as Array<{ status?: string }>).map((x) => String(x?.status || 'pending')).join(',') : '';
        const closed = closePlanSnapshot(ev, Date.now() / 1000);
        // 2026-10-19（审查 P1-4 诊断）：只在这种情况下打一行——有计划的作业才记，闲聊不刷屏。
        //   三种分支必须能分清，否则下次再出「计划永远转圈」又得从头猜：
        //   already＝最后一条计划已带 ended_at（收口做过了，问题在别处）；closed＝这次落的终态；null＝没有可收口的步骤。
        if (closed) {
          this.emit(job, JSON.stringify(closed));
          log.info(`计划收口：${job.convId ? '对话 ' + job.convId.slice(0, 8) : '作业'} · ${before} → 已落终态并下发`);
        } else {
          log.info(`计划收口：${job.convId ? '对话 ' + job.convId.slice(0, 8) : '作业'} · 最后一条计划已是终态（${before}），无需再落`);
        }
        return; // 最后一条计划快照处理完即收工
      }
      // 扫完整个缓冲都没有计划事件——对纯聊天的作业是正常的，故只在确有计划痕迹时才值得一条 warn（这里不打）。
    } catch (e) {
      // 2026-10-19：原来是空 catch。收口失败不该连累 end，但**必须留痕**——
      //   否则「计划永远转圈」发生时，日志里一个字都没有，等于把线索吃掉。
      log.warn('计划收口失败（end 照发，不影响收尾）：' + (e as Error).message);
    }
  }

  /** 统一的 end 闸口：任何收尾路径都走它——先把计划落定终态（赶在 end 之前，前端在 end 停流、之后发的事件收不到），再发 end。 */
  private emitEnd(job: ChatJob): void {
    this.emitPlanClosure(job);
    const replyModel = replyModelFor(job.spawnOpts?.replyModels, job.usageAcc?.lastAnswer);
    this.emit(job, replyModel ? JSON.stringify({ type: 'end', replyModel }) : END_EVENT_LINE);
  }

  // ══════════ ⭐ 会话日志（仅追加事件流·用户 2026-08-15 目标）══════════
  // 「每一次运行都有迹可循」：模型看到的一切（系统提示词、上下文注入、方案选择）与做的一切（工具调用与结果）
  // 都追加进 <数据根>/journals/<convId>.ndjson——按来源查看、检索、分叉、回放共用这一份事件流。
  // 铁律：仅追加、绝不改写既有行；写失败绝不打断生成（吞异常）；正文 delta 不逐条记（成品在会话里），记轮次收尾摘要。
  private journalSeq = 0;
  private journalDir: string | null = null;
  private journalFile(convId: string, workspaceKey: string): string {
    if (!this.journalDir) this.journalDir = ensureDir(path.join(resolveAppDataRoot(), 'journals'));
    const safe = journalName(workspaceKey, convId);
    return path.join(this.journalDir, `${safe}.ndjson`);
  }
  journalWrite(job: ChatJob, kind: string, source: string, data: unknown): void {
    try {
      const rec = { ts: Date.now(), seq: ++this.journalSeq, jobId: job.id, kind, source, data };
      const file = this.journalFile(job.convId, job.workspaceKey || job.username);
      const line = JSON.stringify(rec) + '\n';
      fs.appendFileSync(file, line);
      // 体量闸（2026-08-22 收口·与日志轮转同族）：会话日志只增不减会无界涨；读口本来就只看尾部
      //   （/journal 返回 slice(-limit)），超上限就原子截尾保最近——可见内容零影响、磁盘有界。
      const approx = (this.journalSize.get(file) ?? this.journalFileSize(file)) + Buffer.byteLength(line);
      if (approx > ChatJobManager.JOURNAL_MAX_BYTES) {
        this.journalSize.set(file, this.journalTrimTail(file));
      } else {
        this.journalSize.set(file, approx);
      }
    } catch {
      /* 会话日志写失败绝不打断生成 */
    }
  }

  private static readonly JOURNAL_MAX_BYTES = 5 * 1024 * 1024; // 单会话日志超 5MB 触发截尾
  private static readonly JOURNAL_KEEP_BYTES = 4 * 1024 * 1024; // 截尾保最近约 4MB（读口最多回看 1 万条，约 3MB，留足余量）
  private journalSize = new Map<string, number>(); // 各日志文件的近似体量（省得每条事件都 statSync）

  private journalFileSize(file: string): number {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  /** 原子截尾：只保最近 KEEP 字节（按行边界切开，绝不切出半行坏 JSON）；失败按没截处理（下次再试）。 */
  private journalTrimTail(file: string): number {
    try {
      const fd = fs.openSync(file, 'r');
      let tail: string;
      try {
        const st = fs.fstatSync(fd);
        const start = Math.max(0, st.size - ChatJobManager.JOURNAL_KEEP_BYTES);
        const buf = Buffer.alloc(st.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        tail = buf.toString('utf-8');
      } finally {
        fs.closeSync(fd);
      }
      const nl = tail.indexOf('\n');
      if (nl >= 0) tail = tail.slice(nl + 1); // 丢掉被拦腰的第一行（半行坏 JSON 绝不进文件）
      const tmp = `${file}.trim-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, tail, 'utf-8');
      fs.renameSync(tmp, file);
      return Buffer.byteLength(tail);
    } catch {
      return this.journalFileSize(file); // 截尾失败：按真实体量记账（下次超限再试），绝不丢数据也不报错
    }
  }
  /** 引擎事件里值得入日志的（工具/结果/方案/状态）；delta/text 不逐条记。 */
  private journalAppend(job: ChatJob, line: string): void {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      const t = String(ev.type || '');
      if (t === 'tool') {
        this.journalWrite(job, 'tool_call', '工具调用', { name: ev.name, args: String(ev.args || '').slice(0, 2000) });
        job.pendingTools ??= new Map();
        job.pendingTools.set(String(ev.name || '?'), Date.now());
      } else if (t === 'tool_result') {
        this.journalWrite(job, 'tool_result', '工具结果', { name: ev.name, summary: String(ev.detail || ev.summary || '').slice(0, 2000) }); // detail＝前 300 字 + 报错行（步骤卡照旧短摘要·2026-09-26）
        job.pendingTools?.delete(String(ev.name || '?'));
      } // detail＝前 300 字 + 报错行（步骤卡照旧短摘要·2026-09-26）
      else if (t === 'plans') this.journalWrite(job, 'plans', '方案选择', ev);
      else if (t === 'status') this.journalWrite(job, 'process', '过程', { text: String(ev.text || '').slice(0, 300) });
    } catch {
      /* 非 JSON 行不入日志 */
    }
  }


  /** 经验账本·本轮注入：接线在 ./job-lessons（只给编程轮，命中才注入并 emit sources）。 */
  private applyLessons(job: ChatJob, opts: ChatJobOpts): void {
    if (job.lessonsApplied || !this.lessons || !opts.codingMode || opts.continuation) return;
    job.lessonsApplied = true;
    try {
      const payload = opts.payload as { messages?: Array<{ role?: string; content?: string }>; memory?: string };
      const { items, block } = injectLessons(this.lessons, job.workspaceKey, payload);
      if (items.length) {
        // 铁律：模型看到的一切都要留痕——经验是在 spawn 前才拼进 payload.memory 的，journalling 那一步已经过了，这里补记。
        this.journalWrite(job, 'injection', '上下文注入·经验', { text: block });
        this.emit(job, JSON.stringify({ type: 'sources', items }));
      }
    } catch (e) {
      swallow('jobs:lessonsInject', e);
    }
  }

  /** 经验账本·收尾记账：只从 coding_plan 快照 + 用户停止旗派生（顺利的一轮不写）。 */
  private recordLessons(job: ChatJob): void {
    if (!this.lessons || !(job.spawnOpts as ChatJobOpts | undefined)?.codingMode) return;
    try {
      const payload = (job.spawnOpts as ChatJobOpts | undefined)?.payload as { messages?: Array<{ role?: string; content?: string }> } | undefined;
      const task = [...(payload?.messages || [])].reverse().find((m) => m.role === 'user')?.content || '';
      const retries = countRetries(payload?.messages);
      recordLessonsFromLines(this.lessons, job.workspaceKey, job.lines, { stopped: !!job.cancelled, task, retries, convId: job.convId });
    } catch (e) {
      swallow('jobs:lessonsRecord', e);
    }
  }
  private finish(job: ChatJob): void {
    if (job.done) return;
    job.done = true;
    job.finishedAt = Date.now();
    try { this.toolAuth.invalidateRun(job.id); } catch { /* ignore */ }
    job.releaseSlot?.(); // 兜底归还引擎名额（幂等）：任何收尾路径都不漏名额，绝不让闸被泄漏的名额慢慢卡死
    recordTurnUsage(this.usage, job); // 用量记账（产出字数/成败/首响三段毫秒）已整族搬到 ./job-usage.ts
    // ★ 黑盒报告 BUG-06：收尾补记 turn.completed（完整正文 + 产物清单 + 成败）——记录本体的装配在 ./job-usage.ts。
    if (!job.external) {
      try {
        this.journalWrite(job, 'turn.completed', '轮次完成', turnCompletedRecord(job.lines));
      } catch (e) { swallow('jobs:journalAppend', e); /* 日志补记失败绝不连累收尾，但要记一笔 */ }
    }
    // 2026-10-19（审查 P1-4 诊断）：有计划却**没走过收口**＝这条路径漏了 emitEnd（正是「计划永远转圈」的候选病因）。
    //   只在这一种情况下打 warn：有计划的作业才记，闲聊一条都不刷。
    try {
      const hadPlan = job.lines.some((l) => l.includes('"coding_plan"'));
      if (hadPlan && !job.planClosed) {
        log.warn(`作业收尾未经计划收口（计划卡可能停在 doing）：${job.convId ? '对话 ' + job.convId.slice(0, 8) : '作业 ' + job.id.slice(0, 8)}`);
      }
    } catch {
      /* 诊断本身绝不影响收尾 */
    }
    this.persistTurnToConversation(job);
    this.recordLessons(job); // 经验账本：从本轮确定性信号里记（顺利的一轮不写）
    job.spawnOpts = undefined; // 回放依赖事件和成品，完成后不再常驻整份模型请求及原图。
    job.subs.clear();
    job.cleanupTimer = setTimeout(() => {
      this.jobs.delete(job.id); // 内存照旧到点释放（内存有界）
      // ★T115：只有「已送达」或镜像作业才连盘上记录一起清。没人接走的结果留在盘上（未送达档 7 天，运行期由
      //   job-restore 的每小时清理回收；subscribe/listForUser 内存未命中即懒恢复）——刷新晚了几分钟也不丢。
      if (job.ackedEnd || job.external) this.persistRemove(job.id);
      else this.persistedIndex.set(job.id, { username: job.username, workspaceKey: job.workspaceKey, convId: job.convId, kind: job.kind || 'chat' });
    }, ChatJobManager.DONE_TTL_MS);
    job.cleanupTimer.unref?.();
  }

  /**
   * ★T115 作业完成权威落库（2026-09-05）：网页对话作业收尾即把本轮助手回复写进**服务端权威会话库**——
   * 用户关页/断网/永不刷新也不丢结果（此前只靠前端 onDone 的 PUT，页面一关就只剩个空壳）。只对 kind==='chat'
   * 且非镜像作业（定时任务走 executor 的 deliverJobResult，同一个 appendMessage）；空回合（0 正文 0 产物）**不写**
   * （免得把空气泡固化进权威库）；去重靠 jobId（前端同轮消息带同一个），重复重放绝不产生第二条；绝不抛。
   */
  private persistTurnToConversation(job: ChatJob, requireDurable = false): boolean {
    if (!this.conversations || job.external || (job.kind || 'chat') !== 'chat' || !job.convId) return true;
    try {
      const content = assembleAssistantReply(job.lines);
      const prod = collectJobProducts(job.lines);
      if (!content.trim() && !prod.images.length && !prod.videos.length && !prod.docs.length) return true;
      const msg: StoredMessage = {
        role: 'assistant',
        content,
        images: prod.images.length ? prod.images : undefined,
        videos: prod.videos.length ? prod.videos : undefined,
        docs: prod.docs.length ? prod.docs : undefined,
        at: job.assistantAt || Date.now(),
        replyModel: replyModelFor(job.spawnOpts?.replyModels, job.usageAcc?.lastAnswer),
        jobId: job.id,
        ...collectJobSources(job.lines),
      };
      // 现建会话时沿用启动时的真实用户消息及 ID；系统续跑指令不能取代它。
      const leadUser = job.leadUser ?? originalLeadUser(job.spawnOpts?.payload.messages || []);
      if (requireDurable) return this.conversations.appendMessageDurable(job.workspaceKey, job.convId, msg, { createTitle: job.convTitle || '对话', leadUser });
      this.conversations.appendMessage(job.workspaceKey, job.convId, msg, { createTitle: job.convTitle || '对话', leadUser });
      return true;
    } catch (e) {
      log.warn('作业收尾权威落库失败（不影响本轮结果与前端展示）：' + (e as Error).message);
      return false;
    }
  }

  /** T115：把「用户那端已收到 end」标进内存与盘上标记行。标记只落盘、绝不进 job.lines（绝不被重放给前端）。 */
  private markAcked(job: ChatJob): void {
    if (job.ackedEnd) return;
    job.ackedEnd = true;
    if (job.external || !this.persistDir) return;
    try {
      const file = this.jobFile(job.id);
      const buf = this.persistBuf.get(file) || [];
      buf.push(ACK_MARK_LINE + '\n');
      this.persistBuf.set(file, buf);
      this.persistBufBytes += ACK_MARK_LINE.length + 1;
      this.persistFlush(file);
    } catch {
      /* 标记写不上只是让这份记录在盘上多留几天，绝不连累收尾 */
    }
  }

  /**
   * 订阅作业：先同步重放已缓冲事件，再接实时事件（发起请求与刷新后重连都走它）。
   * 已结束的作业：缓冲里已含 end，重放即完整重建，返回空退订函数。
   * 返回 null 表示作业不存在或不属于该用户（含：属于该用户但属于**另一个工作区**——BUG-34 工作区隔离，
   * 跨工作区拿 jobId 订阅与同账号他人物业同罪，统一 null，不泄露存在性）。
   */
  subscribe(jobId: string, username: string, onLine: Listener, from = 0, workspaceKey?: string): (() => void) | null {
    const job = this.jobs.get(jobId) || this.restoreOne(jobId); // T115：内存被 TTL 释放了就从盘上懒恢复（结果照样取得回来）
    if (!job || job.username !== username) return null;
    if (job.workspaceKey !== (workspaceKey || username)) return null; // BUG-34：工作区隔离闸
    // 断线重连时只补发"客户端还没收到的"那部分（from 起），避免重放整段造成正文重复（长任务尤甚）。
    const start = Number.isFinite(from) && from > 0 ? Math.min(from, job.lines.length) : 0;
    let replayedEnd = false;
    for (let i = start; i < job.lines.length; i++) {
      onLine(job.lines[i]);
      if (isEndLine(job.lines[i])) replayedEnd = true;
    }
    if (replayedEnd) this.markAcked(job); // T115：重放到 end＝用户那端真收到了结果，盘上记录可按短周期清
    if (job.done) return () => {};
    job.subs.add(onLine);
    return () => job.subs.delete(onLine);
  }

  /**
   * 真·停止生成：杀掉服务端引擎子进程，立刻释放资源（在飞的模型请求 / 代理连接）。
   * 与前端"停止"配合——前端断流给用户即时反馈，这里把白白空转的子进程也停掉，别再烧算力/额度。
   * ⭐ 已生成的内容（正文/图片/轨迹）仍保留在缓冲里、图片也已落盘——绝不销毁已有结果，重连仍可取回。
   * 幂等：作业不存在/不属于该用户（含同属该用户但在**另一个工作区**·BUG-34）→false；已结束→视作成功(true)。
   */
  /** RWR-S01：跨用户按 id 找在飞作业归属（只回属主用户名；不在内存＝不存在，与不是你的同罪）。 */
  ownerOf(jobId: string): string | undefined {
    return this.jobs.get(jobId)?.username;
  }

  cancel(jobId: string, username: string, workspaceKey?: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.username !== username) return false;
    if (job.workspaceKey !== (workspaceKey || username)) return false; // BUG-34：跨工作区停别人的作业一律不认
    try {
      this.toolAuth.invalidateRun(jobId); // RWR-S02：取消即吊销本 Run 未消费票据（防「取消后冒用」）
    } catch (e) { swallow('jobs:invalidateRun', e); /* 取消时吊销票据失败＝票据可能活过取消，必须计数 */ }
    if (job.done) return true; // 已自然结束/已停止 → 幂等成功
    job.cancelled = true;
    // ★ 黑盒 BUG-06 补齐：停止动作本身也要入账——否则回放只见「半截正文就结束了」，看不出是用户主动停的。
    if (!job.external) {
      this.journalWrite(job, 'turn.cancelled', '轮次停止', { by: 'user' });
    }
    // 若还在「公平并发闸」里排队（引擎尚未 spawn）→ 让出排队位、不再等名额（granted 会 reject，run() 据此收尾）。
    try {
      job.gateAbort?.();
    } catch {
      /* 取消排队失败不影响后续杀进程/兜底收尾 */
    }
    // T114：先落**按轮**急停旗再 kill——引擎（含它还留着的操作电脑循环/子代理）下一关 is_stopped() 即收手。
    //   按轮而非全局：全局旗全用户共享，一个人点停止会停掉同机所有人的操作电脑（跨租户误杀）。
    raiseOperateStopFlag(jobId, '用户点了停止，已立刻收手。');
    try {
      // 引擎会拉起视频处理、用户命令等程序，要连它们一起停；触发 child 'close' → 自动 emit('end') + finish()。
      // child 可能尚未 spawn（正处于媒体转写阶段 / 仍在排队）：此时仅标记 cancelled，下面兜底定时器负责收尾。
      if (job.child && process.platform === 'win32' && job.spawnOpts?.payload.allow_operate_act) {
        // Windows 的强制结束拦不住：这一轮能动鼠标键盘时，先留一小会儿让引擎看到旗、松开正按着的键。
        // 当场记成「已停」（只探一下、不真结束），常驻工位才不会把下一句话派给它。
        job.child.kill(0);
        void stopChildGently(job.child);
      } else if (job.child) stopEngineTree(job.child);
    } catch (e) {
      log.warn('停止作业杀进程失败：' + (e as Error).message);
    }
    // 兜底：极少数情况下 'close' 未及时触发（管道卡住）→ 3 秒后强杀并强制收尾，
    // 保证作业不泄漏、订阅者一定能收到 end（已结束则此处自动空操作）。
    const t = setTimeout(() => {
      clearOperateStopFlag(jobId); // 谁写谁删：本轮已收手，旗留着没用（按轮旗只对这一轮为真，绝不误伤别人）
      if (job.done) return;
      try {
        job.child?.kill('SIGKILL');
      } catch {
        /* 进程可能已退出 */
      }
      this.emitEnd(job);
      this.finish(job);
    }, 3000);
    t.unref?.();
    log.info(`用户 ${username} 停止了生成作业 ${jobId}`);
    return true;
  }

  /** 列出该用户的在飞/近完成作业（可按对话 id 过滤），供刷新后发现并重连。
   *  kinds：要哪些种类——**缺省只返回 'chat'**（网页对话直发·老前端零回归）；传入含 'scheduled' 才一并返回定时任务镜像（供用户自己的网页端实时旁观）。 */
  listForUser(
    username: string,
    convIds?: string[],
    kinds?: Array<'chat' | 'scheduled'>,
    workspaceKey?: string,
  ): Array<{ jobId: string; convId: string; done: boolean; kind: 'chat' | 'scheduled' }> {
    const set = convIds && convIds.length ? new Set(convIds) : null;
    const want = new Set<'chat' | 'scheduled'>(kinds && kinds.length ? kinds : ['chat']);
    const out: Array<{ jobId: string; convId: string; done: boolean; kind: 'chat' | 'scheduled' }> = [];
    for (const job of this.jobs.values()) {
      if (job.username !== username) continue;
      // BUG-34：只列当前工作区的作业——另个工作区的在飞 jobId/convId 绝不随列表泄露（拿到 id 就能订阅事件流）
      if (job.workspaceKey !== (workspaceKey || username)) continue;
      const kind = job.kind || 'chat';
      if (!want.has(kind)) continue;
      if (set && !set.has(job.convId)) continue;
      out.push({ jobId: job.id, convId: job.convId, done: job.done, kind });
    }
    // T115：内存已按 TTL 释放、盘上还留着「没人接走」的结果 → 一并列出，刷新后仍能重连取回（绝不因晚刷新就丢成品）。
    for (const [id, m] of this.persistedIndex) {
      if (this.jobs.has(id)) continue;
      if (m.username !== username || m.workspaceKey !== (workspaceKey || username)) continue;
      if (!want.has(m.kind)) continue;
      if (set && !set.has(m.convId)) continue;
      out.push({ jobId: id, convId: m.convId, done: true, kind: m.kind });
    }
    return out;
  }

  /**
   * T94 · 现在有多少活在跑（关停等检查点的判据）。
   * 计入：未 done 的**本管理器自有作业**（网页对话；含仍在媒体转写/排队、尚未 spawn 引擎的那些）
   *      + 不经本管理器的在途重活（外部通道回复 / 定时任务 / 接口服务 / RPA，见 runtime/inflight.ts）。
   * 不计：external 镜像作业——它只是把定时任务的过程"直播"一遍，真身已在 inflight 里记过一次，重复计数会谎报。
   */
  activeCount(): number {
    return this.ownActiveCount() + inflightCount();
  }

  /** 本管理器自有在飞作业数（供 runtime/inflight.ts 的 activeWorkCount 汇总，绝不与 inflight 重复计数）。 */
  ownActiveCount(): number {
    let n = 0;
    for (const j of this.jobs.values()) if (!j.done && !j.external) n += 1;
    return n;
  }

  /** T94 · 活跃归零回调（已归零立刻回调）；关停等作业到检查点用。轮询定时器 unref，绝不拖住进程退出。 */
  onIdle(cb: () => void): void {
    if (this.activeCount() === 0) {
      cb();
      return;
    }
    const t = setInterval(() => {
      if (this.activeCount() !== 0) return;
      clearInterval(t);
      try {
        cb();
      } catch {
        /* 回调异常不连累关停 */
      }
    }, 250);
    t.unref?.();
  }

  // ───────────────────────── 作业持久化（程序重启不丢任务） ─────────────────────────
  // 设计：每个作业一份 <persistDir>/<id>.ndjson；首行是「作业头」(__meta__：归属/对话/模型等非敏感信息)，
  // 其后每行是一条「发给前端的事件 JSON」（与 job.lines 完全一致：file/image 已 URL 化、无密钥、无大 base64，
  // 记忆/技能/知识/确认等纯服务端事件在 handleLine 里已 return、压根不进 lines、故也不入盘）。
  // best-effort：persistDir 为 null（目录不可用）时所有方法直接 no-op，等价旧的纯内存行为，绝不影响生成。

  private jobFile(id: string): string {
    return path.join(this.persistDir as string, `${id}.ndjson`);
  }

  /** 作业开跑：写「作业头」（仅非敏感元信息，绝不含 providers/apiKey/messages 等负载）。失败仅告警、本作业退化纯内存。 */
  private persistInit(job: ChatJob): void {
    if (!this.persistDir) return;
    try {
      const header = JSON.stringify({
        __meta__: {
          id: job.id,
          username: job.username,
          workspaceKey: job.workspaceKey,
          profileDir: job.profileDir,
          convId: job.convId,
          model: job.model,
          startedAt: Date.now(),
        },
      });
      fs.writeFileSync(this.jobFile(job.id), header + '\n');
    } catch (e) {
      log.warn('作业持久化建头失败（本作业退化为纯内存）：' + (e as Error).message);
    }
  }

  /** 每条事件落盘到该作业的 ndjson（重启后从盘上重放、绝不丢已生成内容）。
   *  增量事件按 100ms / 64KB 攒批，收尾类事件立即冲刷；只有 append 成功才移除本次已写前缀并扣计数。
   *  失败批次保持原顺序、按文件独立退避重试，后续 end/error/done 也不能越过它落盘。 */
  private persistBuf = new Map<string, string[]>();
  private persistBufBytes = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  private persistFailures = new Map<string, {
    failures: number;
    lastError: string;
    nextAttemptAt: number;
    timer: NodeJS.Timeout | null;
  }>();
  private static readonly PERSIST_FLUSH_MS = 100;
  private static readonly PERSIST_FLUSH_BYTES = 64 * 1024;
  private static readonly PERSIST_RETRY_BASE_MS = 100;
  private static readonly PERSIST_RETRY_MAX_MS = 30_000;
  private static readonly PERSIST_ALERT_FAILURES = 3;

  private persistAlertKey(file: string): string {
    return 'chat-job-persist:' + path.basename(file, '.ndjson');
  }

  private notePersistFailure(file: string, error: unknown): void {
    const prev = this.persistFailures.get(file);
    if (prev?.timer) clearTimeout(prev.timer);
    const failures = (prev?.failures || 0) + 1;
    const err = error as NodeJS.ErrnoException;
    const code = typeof err?.code === 'string' && err.code ? err.code : 'UNKNOWN';
    const lastError = `${code}: ${String(err?.message || error)}`.slice(0, 240);
    const delay = Math.min(
      ChatJobManager.PERSIST_RETRY_MAX_MS,
      ChatJobManager.PERSIST_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 20),
    );
    const state = { failures, lastError, nextAttemptAt: Date.now() + delay, timer: null as NodeJS.Timeout | null };
    this.persistFailures.set(file, state);
    state.timer = setTimeout(() => {
      if (this.persistFailures.get(file) !== state) return;
      state.timer = null;
      this.persistFlush(file);
    }, delay);
    state.timer.unref?.();
    const id = path.basename(file, '.ndjson');
    log.warn(`作业事件落盘失败（${id}·第 ${failures} 次·${delay}ms 后重试）：${lastError}`);
    if (failures >= ChatJobManager.PERSIST_ALERT_FAILURES) {
      raiseAlert(
        this.persistAlertKey(file),
        'error',
        `对话作业事件落盘连续失败 ${failures} 次（作业 ${id}，错误 ${code}）。待写事件已保留并在退避重试，请检查磁盘权限与可用空间。`,
        { fp: `append|${code}`, meta: { jobId: id, failures } },
      );
    }
  }

  private persistFlush(file?: string): void {
    const files = file ? [file] : [...this.persistBuf.keys()];
    for (const f of files) {
      const lines = this.persistBuf.get(f);
      if (!lines || !lines.length) continue;
      const failure = this.persistFailures.get(f);
      if (failure && Date.now() < failure.nextAttemptAt) continue;
      if (failure?.timer) {
        clearTimeout(failure.timer);
        failure.timer = null;
      }
      const batch = lines.slice();
      const chunk = batch.join('');
      try {
        fs.appendFileSync(f, chunk);
        if (this.persistBuf.get(f) === lines) {
          lines.splice(0, batch.length);
          if (!lines.length) this.persistBuf.delete(f);
        }
        this.persistBufBytes = Math.max(0, this.persistBufBytes - chunk.length);
        if (failure) {
          this.persistFailures.delete(f);
          clearAlert(this.persistAlertKey(f));
        }
      } catch (e) {
        this.notePersistFailure(f, e);
      }
    }
  }

  private persistSchedule(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistFlush();
    }, ChatJobManager.PERSIST_FLUSH_MS);
    this.persistTimer.unref?.(); // 绝不因落盘定时器吊住进程退出
  }

  private persistAppend(job: ChatJob, line: string): void {
    if (!this.persistDir) return;
    const file = this.jobFile(job.id);
    const buf = this.persistBuf.get(file) || [];
    buf.push(line + '\n');
    this.persistBuf.set(file, buf);
    this.persistBufBytes += line.length + 1;
    // 收尾/出错事件立即冲刷整批；若前面有失败批，则一起留在原顺序队列里等待重试。
    if (line.includes('"done"') || line.includes('"error"') || line.includes('"end"')) {
      this.persistFlush(file);
      return;
    }
    if (this.persistBufBytes >= ChatJobManager.PERSIST_FLUSH_BYTES) this.persistFlush();
    else this.persistSchedule();
  }

  /** 作业彻底清理（完成 5 分钟后 / 淘汰）：先冲刷；仍有失败待写批时保留文件与索引，绝不 unlink 唯一副本。 */
  private persistRemove(id: string): void {
    const file = this.persistDir ? this.jobFile(id) : null;
    if (file) {
      this.persistFlush(file);
      if ((this.persistBuf.get(file)?.length || 0) > 0) return;
    }
    const job = this.jobs.get(id) || (file ? restoreJobFromFile(file) : null);
    if (job && !this.persistTurnToConversation(job, true)) return;
    if (!job && file && fs.existsSync(file)) return;
    // 一并清掉该作业的「中途补充」steers 文件（用户 2026-08-11）：steers/<id>.jsonl 只追加、从不删——
    //   作业清理只删 .ndjson、引擎 drain_steers 也不删它，24/7 跑下来 steers 目录文件数无界增长。这里随作业收尾一起 unlink。
    try {
      fs.unlinkSync(path.join(resolveAppDataRoot(), 'steers', `${id}.jsonl`));
    } catch {
      /* 没写过中途补充/已删 → 忽略 */
    }
    this.persistedIndex.delete(id); // T115：盘上记录没了，索引也一并撤（listForUser 绝不列出捞不回来的作业）
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已删/不存在，忽略 */
    }
  }

  /**
   * 后端启动时把上次遗留的作业从盘上恢复进内存——这是"哪怕程序重启、任务也要还在、不能丢"的关键：
   * · 完成过的作业（事件流里已有 end）：原样恢复，刷新即重连、取回全部结果；
   * · 没跑完就被重启打断的作业（无 end）：补一句**诚实**的收尾说明（说清是被重启打断、上面是已生成部分、
   *   要继续就再发一次）＋ end，绝不再让前端看到"作业不存在或已过期"那种吓人的报错。
   * 防膨胀/防陈旧：过期记录先确认权威会话副本再清理；坏文件留证隔离，绝不删除唯一副本。
   */
  /** 这次启动从盘上恢复作业的战果（给 bootstrap 用：有被打断的任务就发一条告警，别让人以为一切正常）。 */
  restoreReport: { restored: number; interrupted: number; indexed: number } | null = null;

  private reconcileJobToConversation(job: ChatJob): boolean {
    return this.persistTurnToConversation(job, true);
  }

  private restorePersistedJobs(): void {
    if (!this.persistDir) return;
    // 扫描 + 解析 + 过期清理 + 打断补收尾，全在 job-restore 族里（同一把尺，restoreOne 共用）。
    const scan = scanPersistedDir(this.persistDir, MAX_JOBS, (job) => this.reconcileJobToConversation(job));
    for (const job of scan.jobs) this.jobs.set(job.id, job);
    for (const m of scan.indexed) {
      this.persistedIndex.set(m.id, { username: m.username, workspaceKey: m.workspaceKey, convId: m.convId, kind: 'chat' });
    }
    this.restoreReport = { restored: scan.jobs.length, interrupted: scan.interrupted, indexed: scan.indexed.length };
    if (scan.jobs.length || scan.indexed.length) {
      log.info(
        `程序重启：从磁盘恢复 ${scan.jobs.length} 个生成作业（其中 ${scan.interrupted} 个曾被中断、已补诚实说明）` +
          (scan.indexed.length ? `，另有 ${scan.indexed.length} 个留在盘上按需取回` : '') +
          '，刷新即可重连取回，不丢任务。',
      );
    }
  }

  /** T115：按 id 从盘上恢复**单个**作业进内存（内存被 DONE_TTL 释放/被淘汰之后用）。
   *  找不到、坏文件、id 不合法 → null，绝不抛；恢复后照常受 MAX_JOBS 约束（内存有界）。 */
  private restoreOne(id: string): ChatJob | null {
    if (!this.persistDir) return null;
    if (!/^[A-Za-z0-9_-]{6,80}$/.test(id)) return null; // 路径白名单（与 steer 同一把尺，绝不拼出穿越路径）
    const job = restoreJobFromFile(this.jobFile(id));
    if (!job) return null;
    this.jobs.set(job.id, job);
    this.persistedIndex.delete(job.id);
    this.evictIfNeeded();
    return job;
  }

  private evictIfNeeded(): void {
    if (this.jobs.size <= MAX_JOBS) return;
    // T115：先淘汰「已送达」的（用户已经拿到结果，清了不心疼）；同档按最早完成。仍保证内存有界。
    const finished = [...this.jobs.values()]
      .filter((j) => j.done)
      .sort((a, b) => Number(!!b.ackedEnd) - Number(!!a.ackedEnd) || (a.finishedAt || 0) - (b.finishedAt || 0));
    for (const j of finished) {
      if (this.jobs.size <= MAX_JOBS) break;
      if (j.cleanupTimer) clearTimeout(j.cleanupTimer);
      this.jobs.delete(j.id);
      // ★T115：只有「已送达」才连盘一起清；没人接走的**只出内存、盘上留着 + 记索引**，
      //   listForUser 仍列得出、subscribe 仍能把它捞回来（内存有界与「结果不丢」两全）。
      if (j.ackedEnd || j.external) this.persistRemove(j.id);
      else this.persistedIndex.set(j.id, { username: j.username, workspaceKey: j.workspaceKey, convId: j.convId, kind: j.kind || 'chat' });
    }
  }
}

export { resolveWorkspaceSourcePath } from './file-delivery.js';
