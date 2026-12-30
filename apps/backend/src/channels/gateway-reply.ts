/**
 * 外部通道·共享引擎回复核心：为某工作区(角色)就一条用户消息生成回复。
 *
 * 与个人微信网关 generateAndReply 完全同一套上下文装配——providers(回退链) + 选中角色人设(caller_system) +
 * 长期记忆块(按当轮问题相关度) + 知识库 RAG + 多轮历史 → runEngineChat。供钉钉/飞书/企业微信/QQ 等官方网关复用，
 * 保证各通道与网页端行为一致（自我进化的记忆/知识库/人设在所有通道生效）。
 *
 * 注：本助手只做「文本进、引擎产出出」；平台侧的收发/ACK/重连/分段发送由各平台网关负责。
 */
import { randomUUID } from 'node:crypto';
import {
  runEngineChat,
  type EngineChatResult,
} from './engine-chat.js'; // 引擎对话驱动族（2026-08-30 拆出·消除与 wechat-gateway 的循环互引）
import { buildProviders } from '../core/engine-run.js'; // 回退链归一（2026-08-25·单源在 core）
import { usernameForWorkspaceKey } from '../core/workspace-key.js'; // T131：记账反查拥有者账号（单源）
import { markdownToPlain } from './wechat-text.js'; // 纯函数族单源（2026-08-23 拆出）
// 联网搜索·套餐 Harness（用户 2026-07-12「外部通道也要和对话窗口一样联网搜索」）：与网页对话 chat/routes.ts **共用同一** buildHarnessContext——
//   配了豆包搜索(+套餐密钥)就把 doubao_search 暴露给模型（国内直连、无需 VPN）、没配就只留本地 web_search 兜底。
import { buildHarnessContext } from '../core/engine-run.js';
import { enterDeliveryScope, latePrefix, type PendingArchivedItem, type PendingDeliveryStore } from '../jobs/pending-delivery.js'; // T141：「补发」意图从归档取原文
import { resolveChannelProductRefs, resolvedRefsToChannelProducts } from './channel-products.js'; // T141：归档件产物引用就地反解回字节
import { recordFileProductToWeb } from './gateway-products.js'; // T144：产物落网页记录单源（含成品正文 extractedText）
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';
import { canReadMediaSeg, engineMediaAccess, mediaAccessForWorkspace, resolveMediaUrl, type MediaAccess } from '../media/access.js';
import type { MemoryStore, MemoryProvenance } from '../memory/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { PersonaStore } from '../personas/store.js';
import type { ChannelMessage, ChannelMessagesStore } from './messages-store.js';
import { duplicateJobNotice, type JobsStore } from '../jobs/store.js'; // T142：查重回执文案与查重同处
import type { ToolSettingsStore } from '../tools/store.js';
import { sharedSkillsKeyFor, SKILL_TURN_BUDGET_MS, type SkillsStore } from '../skills/store.js';
import { saveSkillFromChat } from '../skills/chatsave.js';
import { createLiveFeeder, clearLiveSession, abortSourceOf, type LiveFeeder } from './progress.js'; // ★实时流式（2026-08-28）
import { friendlyChannelError } from './gateway-common.js'; // ★T147：错误话术单源翻译（四网关同一把尺）
import type { McpStore } from '../mcp/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
// P0·知识一（开发文档最高优先级）：外部通道知识装配复用网页端**同一条统一知识网关**（向量优先·回退关键词·并入共享库）。
import { gatewayAssemble, gatewayCreateBatchId, gatewayCreateEntries, gatewayCreateFailureNote, supersedeMissNote } from '../knowledge/gateway.js';
import { turnKbQuery, prevUserTextOf } from '../knowledge/fusion.js'; // 2026-09-25 短句追问带上一句查知识库（与网页对话同一把尺）
import { issueKnowledgeGrant } from '../knowledge/search-grants.js'; // 2026-09-21 干活中途查知识库的检索票
// P0·预算一（开发文档第六章）：全局上下文预算仲裁（骨架），与网页端共用同一处（DRY 收口）。
import { arbitrateContextBudget, contextBudgetFor, memoryCandidate, recombineMemoryTiers } from '../context/budget.js';
import { chainContextWindow } from '../context/model-window.js'; // C16：整条回退链的窗口——认不出就按不知道处理（并如实报一行）
import { persistDeliveryCalibers } from '../chat/delivery.js'; // T121：交付口径识别与落库的唯一真源（与网页对话共用一处）
// 06 篇 §四「会话检索 / 管理待办」：与网页端 chat/routes.ts 同口径，让外部通道 AI 也会"回忆过去"翻旧对话、也替用户记着未完成待办。
import { buildConvRecallBlock, type ConversationStore } from '../chat/conversations.js';
// 模块E·品牌风格（用户 2026-07-04）：外部通道出海报/出稿也要**和真人在对话窗口一样**自动放 LOGO/品牌色——与网页端 chat/routes.ts、
//   定时任务 jobs/executor 共用同一份 resolveBrandStyle（同一逻辑只留一处·DRY 收口）。品牌关且无水印→返回 null（零回归、不下发）。
import { resolveBrandStyle } from '../chat/brand-style.js';
import { resolveDocFormat, resolvePptFormat, systemWithDocStyle } from '../chat/doc-format.js';
import { resolveVideoFormat } from '../chat/video-format.js';
import { resolveAnimationFormat } from '../chat/animation-format.js';
// ★依据来源（2026-08-29 第十三轮·模块H）：与网页端 chat/routes.ts **共用同一** buildRetrievalProvenance（DRY）。
import { buildRetrievalProvenance } from '../chat/routes.js';
// ★音视频附件转写（2026-08-29）：与主对话作业内（chat/media-prep.ts）同一台 preprocessMedia——断点续传/转完删源/失败给话。
import { preprocessMedia, buildMediaText, mimeFromUrl, readTranscriptDoneCache } from '../media/media-preprocess.js';
// ★云端语音识别优先档（2026-08-29 第十轮·与主对话/麦克风同一口径）：配了云端识别→每段云端优先、失败自动兜回本机（用户 2026-07-08）。
import { mediaForTurn, type MediaGenConn } from '../chat/mediaresolve.js';
import { cloudAsrFor } from '../chat/media-prep.js';
import fs from 'node:fs';
import { createLogger } from '../core/logger.js';
import { isPublicMode } from '../config/paths.js'; // ★kbtask 越权复核（与 kbtask 路由同口径）
import { registerLocalModels } from '../models/local-deploy.js'; // 部署本地模型：登记进本工作区模型列表（各面同一处）
import { classifyChannelFastLane } from '../chat/fastlane.js'; // 快通道（2026-09-18·外部通道接上·与网页对话同一套判据）
import { CHANNEL_UNCARRIED_TOOLS, withUncarried } from '../tools/face-tools.js'; // 各面「接不住结果的工具」同一处真源（通道面一件不关·用户自己接的通道）
import { cancelActiveKbTasks, type KbTaskCanceller } from '../kbtask/cancel-active.js'; // 「别整理了」：网页对话与外部通道同一处
const log2 = createLogger('channel-gw-reply');
import type { UsageRecorder } from '../usage/store.js'; // T146：六面记账点共用的记账依赖面（唯一真源）

/**
 * ★音视频附件转写（2026-08-29·把当轮 user 消息 files 里的 mediaUrl 引用转成 text）：
 * 与 chat/media-prep.ts preprocessMediaRefs 同一台机器、同一套断点缓存与删源口径——不另写一份转写逻辑；
 * 区别仅在宿主：通道无作业壳，进度喂直播表（feeder.status·网页端实时看到「正在转写…」）、取消走 feeder.aborted。
 */
export async function transcribeMediaRefs(
  s: GatewayReplyStores,
  workspaceKey: string,
  messages: Array<{ role?: string; content?: string; files?: NonNullable<ChannelAttachments['files']> }>,
  feeder?: LiveFeeder,
  access?: MediaAccess,
  selectedMedia?: ReturnType<typeof mediaForTurn>,
): Promise<void> {
  const media = s.media;
  if (!media) return;
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  let asrGen: MediaGenConn | null | undefined;
  for (const m of messages) {
    if (!m || m.role !== 'user' || !Array.isArray(m.files)) continue;
    for (const f of m.files) {
      if (!f || !f.mediaUrl) continue; // mediaUrl 尚在即未完成；已有部分 text 也要继续断点重试
      const url = f.mediaUrl;
      const name = f.name || '媒体文件';
      const mime = f.mime || mimeFromUrl(url);
      // 与网页作业同一顺序：拒绝时不建/读缓存、不读源、不调 ASR、不删源。
      const resolved = resolveMediaUrl(media, url, owner);
      if (resolved.kind === 'invalid') {
        f.text = `［附件「${name}」地址无效，已拒绝转写］`;
        delete f.mediaUrl;
        feeder?.status(`附件「${name}」地址无效，已拒绝转写`);
        continue;
      }
      if (resolved.kind === 'denied') {
        f.text = `［附件「${name}」无权读取，已拒绝转写］`;
        delete f.mediaUrl;
        feeder?.status(`附件「${name}」无权读取，已拒绝转写`);
        continue;
      }
      // 旧缓存按工作区键存放，只有该段本身也通过无撞名属主复核才沿用；否则退回可信专属目录。
      const storageKey = canReadMediaSeg(media, media.userSeg(workspaceKey), owner) ? workspaceKey : owner.profileDir;
      const cacheDir = media.transcriptCacheDir(storageKey, media.mediaKeyFromUrl(url));
      // 断点续传①：先授权再读 done.txt；新缓存校验版本/源指纹，旧缓存仅在源已删除时只读兜底。
      const cached = readTranscriptDoneCache(cacheDir, resolved.kind === 'ok' ? resolved.path : undefined);
      if (cached) {
        f.text = buildMediaText(name, { subtitle: cached, notes: [], ok: true, done: true }) || cached;
        delete f.mediaUrl;
        continue;
      }
      if (resolved.kind !== 'ok') {
        f.text = `［附件「${name}」找不到了（可能已过期），这次没能分析它］`;
        continue;
      }
      const diskPath = resolved.path;
      feeder?.status(`正在转写「${name}」…`);
      let fullyDone = false;
      try {
        // 只有通过授权、有源且没有完整缓存的附件才需要识别模型。每份文件独享失败计数。
        if (asrGen === undefined) asrGen = (selectedMedia ?? mediaForTurn(s.modelStore, workspaceKey)).connection('asr');
        const cloudAsr = cloudAsrFor(asrGen, undefined, {});
        const result = await (s.preprocess ?? preprocessMedia)(
          diskPath,
          mime,
          media.scratchDir(storageKey),
          (text) => feeder?.status(text),
          () => feeder?.aborted() === true, // 停止生成 → 转写循环及时收手，不白烧
          cacheDir, // 断点续传②：按段缓存，断了从断点接着转
          cloudAsr, // 云端语音识别优先（配了才有·失败自动兜回本机·与主对话同一档）
        );
        fullyDone = result.done;
        f.text = buildMediaText(name, result) || `［附件「${name}」没分析出可用内容］`;
      } catch (e) {
        fullyDone = false; // 失败 → 保留源，下次断点续传
        f.text = `［附件「${name}」转写失败：${(e as Error).message}］`;
        feeder?.status(`附件「${name}」转写失败`);
      } finally {
        // 只在「整篇转完」时删源（与主对话同一口径）；被取消/没转完 → 保留源续跑。
        if (fullyDone && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
          try {
            fs.unlinkSync(diskPath);
          } catch { /* 已删/不存在，忽略 */ }
        }
        if (fullyDone) delete f.mediaUrl; // 失败/取消保留引用，下一轮即使已有部分 text 也能续跑
      }
    }
  }
}

/** ★网页输入框附件（2026-08-28·与主对话同款能力）：随当轮消息发给引擎——
 *  images＝图片 dataUrl 数组（识图）；files＝文档（text＝已提取文字直喂 / dataUrl＝原始字节 / mediaUrl＝音视频转写引用）。
 *  与主对话 ChatStdinMessage 同构（引擎 cli_chat/agent 原生识别·零改动）。只挂当轮，不进多轮 history 重放（防大 base64 重复发）。 */
export interface ChannelAttachments {
  images?: string[];
  files?: Array<{ name?: string; mime?: string; text?: string; dataUrl?: string; mediaUrl?: string }>;
}

/** 各平台网关共用的 store 集合（按工作区 workspaceKey 隔离取数）。 */
export interface GatewayReplyStores {
  modelStore: ModelStore;
  memory: MemoryStore;
  /** 媒体存储（模块E·品牌风格）：把本角色标准 LOGO 反解成 base64 随 payload 下发，让外部通道出海报/出稿也自动放 LOGO（与网页端一致）。
   *   可选：未传 → 品牌色/字体/水印仍照常下发，仅不带 LOGO 字节（不阻断，逐字节零回归）。 */
  media?: MediaStore;
  /** 测试替身入口；生产缺省始终使用真实 preprocessMedia。 */
  preprocess?: typeof preprocessMedia;
  runChat?: typeof runEngineChat;
  knowledge: KnowledgeStore;
  /** 知识库向量索引（P0·知识一）：外部通道知识装配与网页端对齐——向量优先、回退关键词。
   *   可选：旧构造未传 → pickKnowledgeForChat 自动回退关键词，逐字节零回归。 */
  vectorIndex?: KnowledgeVectorIndex;
  personas: PersonaStore;
  messages: ChannelMessagesStore;
  /** 定时任务存储：外部通道里"建定时任务"也能落库到调度器（与网页端一致）。 */
  jobs?: JobsStore;
  /** 技能存储：把该用户「已启用」技能注入系统提示，外部通道里 AI 也按用户定义的工作流做（全通道一致）。 */
  skills?: SkillsStore;
  /** MCP 存储：把该用户「已启用」MCP server 下发给引擎，外部通道里 AI 也能用其外部工具（全通道一致；无启用→零影响）。 */
  mcp?: McpStore;
  /** 会话存储（06 篇 §四「会话检索」）：用户"回忆过去"时自动召回相关既往对话（与网页端一致；高精度闸，普通提问不召回；未接/无命中→空块、零回归）。 */
  conversations?: ConversationStore;
  /** 工具/插件纳管（#437）：按本角色在插件页关掉的工具下发 disabled_tools（外部通道与网页/定时同口径）。缺省→不关任何工具·零回归。 */
  toolSettings?: ToolSettingsStore;
  /** ★知识库整理任务（2026-08-29 第十八轮）：AI 从通道说「把这个文件夹整理成知识库」→ 真启动后台长任务（与主对话同语义）。可选：未注入→不启动·提示走面板。 */
  kbTasks?: { start(username: string, workspaceKey: string, input: { folder?: unknown; kbTitle?: unknown; focus?: unknown; targetWords?: unknown }): { id?: string } | null } & Partial<KbTaskCanceller>;
  /** ★大数据计费统计/查询缓存（第十八轮）：AI 大数据工具真调用→记统计+写缓存（与主对话同语义）。可选。 */
  bigData?: { recordCall(username: string, capability: string): unknown; cacheSet(username: string, key: string, type: string, label: string, data: unknown): void };
  /** ★用量记账（2026-08-29 第二十轮·与主对话 jobs 同语义）：通道回复也记模型/出字量/成败——用量统计面板看得到通道消耗。可选。 */
  usage?: UsageRecorder;  // T146：记账入参形状收归 usage/store.ts 一处真源（加列不必六处各改一遍）
  /** ★T141 补发队列：用户说「补发 / 发我原文 / 全部补发」时从归档取原文直推（**不进模型**·四通道同一处）。缺省→不识别、零回归。 */
  pending?: PendingDeliveryStore;
}

/** 「补发」意图的严格短语（整条消息就这么一句才算数——防误伤正常提问，如「把这份报告补发给客户并写封邮件」绝不命中）。 */
const RECALL_RE = /^(请)?(帮我)?(把)?(那些|刚才|之前|早前)?(的)?(内容|产出|原文)?(全部|都)?(补发|重发|再发一遍|发我|推送原文|发原文)(一下|吧|给我)?$/;
/** 通道展示名 → 补发队列平台键（映射不到＝不是 IM 通道，一律不识别，网页输入框路径绝不误触发）。 */
const RECALL_PLATFORM: Record<string, string> = { 个人微信: 'wechat', 微信: 'wechat', 企业微信: 'wecom', 钉钉: 'dingtalk', 飞书: 'feishu' };

export interface GatewayProductDeliveryResult {
  /** 旧 drain 的成功口径；企微保留其原有语义。 */
  ok: boolean;
  /** recall 专用严格口径：每个应发产物都已真实发送成功。 */
  confirmed: boolean;
  deliveredHashes: string[];
}

export function deliveryHashOf(product: object): string | undefined {
  const hash = (product as { deliveryHash?: unknown }).deliveryHash;
  return typeof hash === 'string' && hash ? hash : undefined;
}

export interface GatewayReplyResult extends EngineChatResult {
  /** 正文所有片段确认成功后调用；后续重试不再重复正文。 */
  markRecalledTextDelivered?: () => void;
  /** 单个产物真实发送成功即记录（即使后续整体失败，重试也不重复发它）；不得借此标 recalled。 */
  markRecalledProductsDelivered?: (hashes: string[]) => void;
  /** 仅归档补发结果携带：平台确认正文与全部产物送达后调用；失败时不调用，下轮即可重试。 */
  confirmRecalledDelivery?: () => void;
}

/**
 * ★T141「补发」意图（不进模型·四通道同一处）：读取/预留归档 id → 各网关发送正文及产物 → 明确确认。
 * 产物 denied/invalid/read-error 会明确失败，不会被静默丢弃；正文和逐项产物状态分别持久化，部分失败可精确重试。
 */
export function maybeRecall(s: GatewayReplyStores, workspaceKey: string, deliverLabel: string | undefined, text: string, deferConfirmation = false): GatewayReplyResult | null {
  const platform = RECALL_PLATFORM[(deliverLabel || '').trim()];
  if (!s.pending || !platform) return null;
  const t = (text || '').trim();
  if (!t || t.length > 12 || !RECALL_RE.test(t)) return null;
  const all = /全部|都/.test(t);
  const got = all ? s.pending.recallAll(workspaceKey, platform) : [s.pending.recallOldest(workspaceKey, platform)].filter(Boolean) as PendingArchivedItem[];
  if (!got.length) {
    return { text: '归档里暂时没有待补发的内容了（早前那些都已经发给您了）。', files: [], images: [] };
  }
  const now = Date.now();
  const textItems = got.filter((it) => !it.recallTextDeliveredAt);
  const textIds = textItems.map((it) => it.id!);
  const body = textItems
    .map((it) => `【${it.name || '定时产出'}·${latePrefix(it.at, now)}】\n${it.text || '（这条当时只有文件、没有正文）'}`)
    .join('\n\n———\n\n');
  const refs = got.flatMap((it) => it.files || []);
  const resolved = resolveChannelProductRefs(s.media, refs, mediaAccessForWorkspace(s.media, workspaceKey));
  const blocked = resolved.filter((item) => item.status !== 'ok');
  if (blocked.length) {
    const detail = blocked.slice(0, 3).map((item) =>
      `${item.ref.name || '产物'}(${item.status}${item.error ? `：${item.error}` : ''})`,
    ).join('；');
    return {
      text: '',
      files: [],
      images: [],
      error: `归档产物未能完整读取，本次补发未确认，可修复后重试：${detail}${blocked.length > 3 ? `；另 ${blocked.length - 3} 项` : ''}`,
    };
  }
  const seenHashes = new Set<string>();
  const toSend = resolved.filter((item) => {
    if (!item.deliveryHash) return true;
    if (seenHashes.has(item.deliveryHash)
      || s.pending!.isDeliveredRecently(item.deliveryHash, workspaceKey, platform)) return false;
    seenHashes.add(item.deliveryHash);
    return true;
  });
  const qp = resolvedRefsToChannelProducts(toSend);
  const imageRefs = toSend.filter((item) => item.ref.kind === 'image');
  const fileRefs = toSend.filter((item) => item.ref.kind !== 'image');
  qp.images.forEach((product, i) => {
    const hash = imageRefs[i]?.deliveryHash;
    if (hash) Object.defineProperty(product, 'deliveryHash', { value: hash, enumerable: false });
  });
  qp.files.forEach((product, i) => {
    const hash = fileRefs[i]?.deliveryHash;
    if (hash) Object.defineProperty(product, 'deliveryHash', { value: hash, enumerable: false });
  });
  const result: GatewayReplyResult = { text: body, files: qp.files, images: qp.images };
  const deliverableHashes = new Set(toSend.flatMap((item) => item.deliveryHash ? [item.deliveryHash] : []));
  const markProducts = (hashes: Iterable<string>): void => {
    for (const hash of hashes) {
      if (deliverableHashes.has(hash)) s.pending!.markDelivered(hash, workspaceKey, platform);
    }
  };
  let textConfirmed = textIds.length === 0;
  let confirmed = false;
  Object.defineProperties(result, {
    markRecalledTextDelivered: {
      enumerable: false,
      value: () => {
        if (textConfirmed) return;
        s.pending!.markRecalledTextDelivered(workspaceKey, platform, textIds);
        textConfirmed = true;
      },
    },
    markRecalledProductsDelivered: { enumerable: false, value: markProducts },
    confirmRecalledDelivery: {
      enumerable: false,
      value: () => {
        if (confirmed || !textConfirmed) return;
        markProducts(deliverableHashes);
        s.pending!.markRecalled(workspaceKey, platform, got.map((it) => it.id!));
        confirmed = true;
      },
    },
  });
  if (!deferConfirmation) {
    result.markRecalledTextDelivered?.();
    result.confirmRecalledDelivery?.();
  }
  return result;
}

/** 回挂时用到的消息形态（引擎 payload 的 messages 元素·只碰这三个字段）。 */
type ReattachMsg = { role?: string; content?: string; files?: NonNullable<ChannelAttachments['files']> };
/** 媒体库里「产物 URL → 本机路径」的最小面（便于离线直测：桩一个同名方法即可）。 */
type UrlResolver = { resolveUrlToPath(url: string): string | null };

/** 「刚才那份文档/上面那个 Word/据它做个 PPT」——只有真在说自家产物时才回挂（普通闲聊零命中、不白灌上下文）。 */
const WANTS_DOC_RE = /(刚才|刚刚|上面|上述|之前|前面|这个|那个|那份|这份)\s*(的)?\s*(文档|文件|word|文稿|表格|excel|ppt|幻灯|演示|报告|方案|稿子|pdf)|(把|据|根据|基于|按)\s*(它|这|那|上面|以上|刚才)/i;
/** 内联文本块的合计上限：超出的那份**不丢**、改走读盘（引擎侧内联 20 万字，拿到的比这更多）。 */
const DOC_INLINE_BUDGET = 40000;

/**
 * ★文档回挂（T144·2026-09-05）：通道里 allow_fs_read 恒 false（安全红线不动·篇18 §7.9），模型手上没有 read_file——
 * 于是用户说「把刚才那份 Word 做成 PPT」时它看不见自己刚做的东西，只能凭空另做一个（内容对不上、白做），
 * 或者干说一句「正在读取…」占位（它没有后台线程，这一轮说完就结束了＝骗用户干等）。
 *
 * 这里把最近 1~2 份**自家**文档产物按两档回挂：
 *   ①有完整正文（引擎出文件时随事件带回、落在 ChannelMessage.extractedText）→ 直接拼成文本块进对应 assistant 历史；
 *   ②没有/被截断 → 读媒体库字节转 dataUrl 挂当轮 user 消息 files，交引擎 attachops.enrich_attachments_in_messages
 *     抽全文（内联上限 20 万字、再超落盘指路——比内联那份拿到的**更多**，降级方向永远朝「拿到更多」走）。
 * 两条路都拿不到（文件已被清理/格式读不出）→ **一个字的假内容都不注入**，由 prompt.py 的
 * 【文件正文拿不到时·如实说】规矩让模型明说「读不到那份文件」并给替代路径（工作区同名文件可按名 source_path 加工）。
 *
 * 原地改写 msgs / 历史消息（与既有近图回挂同一手法）；单份失败只跳过这一份，绝不因此断掉整条对话。
 */
export function reattachOwnDocProducts(
  media: UrlResolver | undefined,
  histSrc: ChannelMessage[],
  msgs: ReattachMsg[],
  text: string,
  access?: MediaAccess,
): void {
  if (!media || !WANTS_DOC_RE.test(text || '')) return;
  const cur = msgs[msgs.length - 1];
  const already = new Set((cur?.files || []).map((f) => (f.name || '').toLowerCase()));
  let picked = 0;
  let inlineBudget = DOC_INLINE_BUDGET;
  for (let i = histSrc.length - 1; i >= 0 && picked < 2; i--) {
    const rec = histSrc[i];
    if (!rec || rec.direction !== 'out' || rec.kind !== 'file' || !rec.url) continue;
    const dname = rec.fileName || '文件';
    if (already.has(dname.toLowerCase())) { picked += 1; continue; } // 当轮已带同名附件·不重复灌
    const txt = rec.extractedText;
    if (!rec.extractedTruncated && txt && txt.length <= inlineBudget) {
      const m = msgs[i];
      if (m && m.role === 'assistant') {
        m.content = `${m.content}\n\n【这份文件《${dname}》的正文（系统回挂·供你据它继续加工）】\n${txt}`;
        inlineBudget -= txt.length;
        picked += 1;
        continue;
      }
    }
    // 读盘兜底：正文没有/被截/找不到对应 assistant 消息 → 原件随当轮进引擎，抽全文
    try {
      const resolved = resolveMediaUrl(media as MediaStore, rec.url, access);
      if (resolved.kind !== 'ok') continue;
      const dp = resolved.path;
      const st = fs.statSync(dp);
      if (st.size < 16 || st.size > 32 * 1024 * 1024) continue; // 超大原件不塞 dataUrl（模型另有按名加工那条路）
      const buf = fs.readFileSync(dp);
      const du = `data:${rec.mime || 'application/octet-stream'};base64,${buf.toString('base64')}`;
      if (cur && cur.role === 'user') {
        (cur.files = cur.files || []).push({ name: dname, mime: rec.mime, dataUrl: du });
        if (typeof cur.content === 'string' && !cur.content.includes('系统已把此前生成的')) {
          cur.content = `（系统已把此前生成的《${dname}》原件随本轮回挂，正文见附件。）\n${cur.content}`;
        }
        picked += 1;
      }
    } catch { /* 单份读盘失败跳过·绝不因此断对话；模型据提示词规矩如实说读不到并给替代路径 */ }
  }
  if (cur?.files && cur.files.length > 8) cur.files = cur.files.slice(-8); // 与既有 slice(0,8) 同一上限口径
}

/**
 * 生成一条回复。
 * @param workspaceKey 角色工作区键（默认角色＝用户名、其余＝r:<id>）。
 * @param channelId 该通道 id（取多轮历史用）。
 * @param text 当轮用户文本。
 * @param scene 平台场景说明（如「你正在通过钉钉和用户对话」），叠在人设之上。
 * @param deliverLabel 在本通道里建的定时任务，产出去向默认设成该通道名（如「飞书」）——到点跑完投递回本通道（已接入投递的通道才真发，否则进面板）。
 * @returns 引擎产出（正文 text / 文件 / 图片 / 记忆回写 / 错误）。无可用模型时 error 返回友好原因。
 */
async function generateGatewayReplyCoreImpl(
  s: GatewayReplyStores,
  workspaceKey: string,
  channelId: string,
  text: string,
  scene: string,
  onProgress?: (statusText: string) => void,
  deliverLabel?: string,
  feeder?: LiveFeeder,
  attachments?: ChannelAttachments,
  minimal?: boolean,
  skillIds?: string[],
): Promise<EngineChatResult> {
  const mediaAccess = mediaAccessForWorkspace(s.media, workspaceKey);
  const providers = buildProviders(s.modelStore, workspaceKey);
  if (!providers.length) {
    return { text: '', files: [], images: [], error: '该工作区未配置可用模型' };
  }
  const selectedMedia = mediaForTurn(s.modelStore, workspaceKey);
  const { imageGen, videoGen, threedGen, musicGen, speechGen } = selectedMedia.generation();
  // 记忆块（按当轮问题相关度注入，画像始终注入）+ 知识库 RAG（命中则作「资料」追加）。
  // 记忆二·按本角色召回方式（keyword/semantic/hybrid）注入：外部通道与网页端共用同一 renderBlockAuto（keyword 或嵌入未就绪 → 逐字节回落同步关键词·零回归）。
  // P0·知识一（开发文档最高优先级修复点）：知识装配对齐网页端——复用同一条统一知识网关（向量优先·回退关键词·
  //   并入本人订阅的共享标准库），杜绝此前「外部通道走关键词 renderChatBlock、网页端走向量」两套实现漂移。
  //   vectorIndex 缺省（未接索引）→ 自动回退关键词（逐字节零回归）；订阅按本工作区身份取（默认角色＝账号；子角色未订阅→只读自己库，安全降级、不比现状差）。
  // ★2026-08-22 三路并行（与网页端 chat/routes.ts 同法收口）：记忆/知识库/技能判定互相独立（纯读·向量缓存写入幂等），
  //   串行 await 会把三段耗时累加在通道用户的等待里（技能判定走远程 LLM 时最疼）；并行只等最慢一路，结果逐项一致。
  // ★极简模式（2026-08-29·与网页端 chat/routes.ts 同款三件事·用户 2026-08-21）：开着则本轮跳过
  //   技能/记忆/知识库/会话召回/待办自动加注（连判定都不做·极速直答）+ 推理档压底（下方 payload）。能力工具全开不砍。
  // T121·交付口径工作区级记忆：通道里说一句「以后都要成品」同样落进本工作区偏好——挂在下面的装配之前，本轮就带得上。
  //   一处覆盖企微/钉钉/飞书/个人微信/网页网关全部五路；没命中＝纯正则、零 IO；绝不抛（内部已吞异常）。
  await persistDeliveryCalibers(s.memory, workspaceKey, text);
  const skillsShared = sharedSkillsKeyFor(s.skills, workspaceKey);
  // C16：本轮那条链的上下文窗口（链上最小非零值·providers 在本函数开头已算好）。知识条数与总预算据此放开；
  //   取最小是因为回退链上每一家共用同一份 system（知识都在里面），按大窗那家装配的上下文换到小窗那家就是必炸。
  const chanCtxWindow = chainContextWindow(providers, (m) => log2.info(m)); // 认不出的家如实报一行（同名只报一次）
  // ★依据来源（第十三轮）：三路并行顺手带回来源（mem provenance / kb items / skill applied）——与网页端同一次检索、零额外往返。
  let memProv: MemoryProvenance = { items: [], truncated: false };
  let kbPick: { items: Array<{ source: 'kb-own' | 'kb-shared'; ref: string; score: number; entryId?: string }>; truncated: boolean } = { items: [], truncated: false };
  let appliedSkills: Array<{ name: string }> = [];
  let skillsOnDemand: Array<{ name: string; text: string }> | undefined; // MEM-01：本轮只列了名字的技能全文
  // 多轮历史（该通道最近往来）；空则退化为单条当轮消息。
  const rawList0 = s.messages.list(workspaceKey, channelId, 16);
  // ★按发信人归因（2026-08-29·多人不串台）：一个机器人常被多人单聊使用——历史若不分人，B 说「继续」会接上
  //   A 的话题（上下文串台+隐私泄露）。归因规则：in 记录带 fromName（脱敏 id）；out 回复归属它紧随回答的那位
  //   发信人（串行队列保证回复紧跟提问）。取「本轮最后一条 in 的发信人」为当前人，只带该人的往来。
  //   网页端代发（无 fromName 的最新 in）→ 不分人（主人视角看全量，原行为）。
  let lastSender: string | undefined;
  const attributed = rawList0.map((rec) => {
    if (rec.direction === 'in' && rec.fromName) lastSender = rec.fromName;
    else if (rec.direction === 'in' && !rec.fromName) lastSender = undefined; // 网页代发→重置（后续 out 不归因给任何 IM 用户）
    return { rec, sender: rec.direction === 'in' ? rec.fromName : lastSender };
  });
  const curSender = [...attributed].reverse().find((a) => a.rec.direction === 'in')?.rec.fromName;
  const rawList = curSender ? attributed.filter((a) => a.sender === curSender).map((a) => a.rec) : rawList0;
  if (curSender && rawList.length !== rawList0.length) {
    log2.info(`通道历史按发信人归因：${rawList.length}/${rawList0.length} 条属当前发信人（多人共用不串台）`);
  }
  // 过滤即时回执「收到，正在处理…」（安抚语·非对话内容）——个人微信把回执落库（网页端看得到）、须滤出多轮上下文；
  // 官方网关只发不落记录，此过滤对它们是零命中 no-op（T54 微信并入公共核心时随迁）。
  // ★索引对齐（T144 修既有错位）：history 是 rawList **过滤后**的产物，下面几处回挂却拿 rawList[i] 去配 history[i]——
  //   个人微信真会把「收到，正在处理…」落库（sendReceipt→logMessage），一旦滤掉就整体错位、图会挂到别的消息上。
  //   改成配对数组：histSrc[i] 恒等于 history[i] 的来源记录。
  const histSrc = rawList.filter((m) => !(m.direction === 'out' && m.text === '收到，正在处理…'));
  const history = histSrc.map((m) => ({ role: m.direction === 'in' ? ('user' as const) : ('assistant' as const), content: m.text }));
  // ★短句追问（2026-09-25·与网页对话同一把尺）：「总部在哪」「那 PT 呢」这类短追问，带上这位发信人的上一句一起查知识库——
  //   通道里追问比网页还常见，此前只拿当轮这一句去查。只改检索用的查询：模型看到的原话、记忆与技能判定都不变；长句 / 自带主语的新问题原样。
  //   上面挪到这里的取历史只读通道记录，挪到三路并行之前结果逐项一致（当轮那条已先落库，多图卡跟在后面，prevUserTextOf 按原话定位）。
  const previousQuery = prevUserTextOf(history, text);
  const kbQuery = turnKbQuery(text, previousQuery); // 检查系统本身的一轮不预取（与网页对话同一把尺·2026-09-28）
  const memScope = { scopeId: `chan:${channelId}`, sensitive: 'gate' as const, onDemand: [] as Array<{ name: string; text: string; note?: string }> }; // 敏感记忆这一轮用不着就按需给（2026-09-25 自检 F-09）
  const [memoryBlock, kbBlock, skills] = minimal
    ? (['', '', undefined] as const)
    : await Promise.all([
        s.memory.renderBlockAuto(workspaceKey, text, memScope, sources => { memProv = sources; }),
        gatewayAssemble({ knowledge: s.knowledge, vectorIndex: s.vectorIndex }, { account: workspaceKey, workspaceKey, channel: 'channels', ctxWindow: chanCtxWindow }, kbQuery).then((r) => {
          kbPick = { items: (r.items || []).map((i) => ({ source: i.source, ref: i.ref, score: i.score, entryId: i.entryId })), truncated: !!r.truncated };
          return r.block;
        }),
        s.skills
          // T117：外部通道同款首响预算——超预算先按向量/关键词起跑，那次模型判定照旧跑完、结论进缓存供下一轮命中。
          //   本路没有作业壳（不经 chat/jobs、无 steers 文件），故不做当轮补注；能力一分不减，只是这一轮不等它。
          ? s.skills.autoInject(workspaceKey, text, { ...(skillsShared ? { extraKeys: [skillsShared] } : {}), budgetMs: SKILL_TURN_BUDGET_MS, onDemand: true }).then((r) => {
              appliedSkills = (r?.applied || []).map((a) => ({ name: a.name }));
              skillsOnDemand = r?.onDemand;
              return r?.block || undefined;
            })
          : Promise.resolve(undefined),
      ]);
  // 会话自动召回 + 未完成待办（06 篇 §四「会话检索 / 管理待办」）：与网页端 chat/routes.ts **同口径**注入——
  //   外部通道里 AI 也会在用户"回忆过去"时翻出相关旧对话、也时刻替用户记着未完成待办（按 workspaceKey 隔离，与记忆/知识同键）。
  //   会话召回内含高精度闸（普通提问不召回·零回归）；待办无未完成→空块。两者未接 store / 无命中 → 空块，filter(Boolean) 略过，逐字节零回归。
  //   （极简模式同样跳过·极速直答。）
  const convRecallBlock = !minimal && s.conversations ? buildConvRecallBlock(s.conversations.recall(workspaceKey, text, { limit: 2 })) : '';
  // 未完成待办（用户 2026-07-02「代办并入定时任务」）：待办即 JobsStore 手动任务，外部通道也从 jobs.renderTodoBlock 同口径注入（与网页端一致）。
  const todoBlock = !minimal && s.jobs ? s.jobs.renderTodoBlock(workspaceKey) : '';
  // 选中角色人设作 caller_system，叠在平台场景说明之上（场景在前、人设在后）。
  const callerSystem = s.personas.activePrompt(workspaceKey) || undefined;
  const system = callerSystem ? `${scene}\n\n${callerSystem}` : scene;
  // 技能块（模块6）：该用户「已启用」技能渲染成提示块，外部通道里也注入，让 AI 复用用户定义的工作流（无启用技能→空，零影响）。
  // ★召回式注入（FR2 / 用户 2026-06-29「技能匹配方式」）：按本工作区匹配方式（关键词/向量/对话模型）以当轮消息 text 算相关度、相关技能优先进预算；
  //   技能与对话模型同按 workspaceKey 取（providers 也是 buildProviders(modelStore, workspaceKey)），故 autoInject 不必另传 modelKey。keyword/失败 → 回落关键词（零回归）。
  // 模块G·共享技能库（开发文档 §九）：本人订阅且共享技能库非空→把共享技能并入候选，与本函数上方共享**知识**库（sharedKeyFor→kbShared）同构、
  //   与网页对话/定时/个人微信/接口**共用同一处**判定（sharedSkillsKeyFor）——杜绝「标准工作流只在网页端下发、外部通道悄悄漏掉」的口径漂移。
  //   订阅按本工作区身份取（默认角色＝账号·与 kbShared 同一口径）；未订阅/共享库空→undefined→autoInject 走原路径（逐字节零回归）。
  //   （2026-08-22：skillsShared/skills 已上移进上方三路并行 Promise.all——同一次注入、口径不变。）
  // MCP（全通道一致）：该用户「已启用」MCP server 配置下发给引擎，外部通道里 AI 也能用其外部工具（无启用→undefined，零影响）。
  //   ★T101 高危门：通道这层没有请求态 auth，改由 McpStore 的 gateResolver（bootstrap 接线）按 workspaceKey 反解
  //   「该通道所属账号」的 role/terminal 来判定 —— 本地桌面模式主人＝管理员，自定义启动命令的 MCP 在通道里照常可用（零弱化）；
  //   云端普通客户账号只放行白名单命令。绝不在此硬编成「普通用户」，那会把主人自己的通道能力砍掉。
  const mcpServers = s.mcp?.enabledRuntime(workspaceKey);
  const mcp = mcpServers && mcpServers.length ? mcpServers : undefined;
  // ★近图回挂（2026-08-29·连续对话不失明）：通道历史此前只带文字——用户追问「刚才那张图第三行是什么」时
  //   引擎根本看不见那张图（主对话前端历史带图，通道没带＝体验不对等）。把最近 2 张来图随历史重新带给引擎
  //   （只回挂 2 张·防大 base64 重复灌；当轮附件已带的图不重复挂）。读媒体库字节失败静默跳过。
  if (s.media) {
    let reattached = 0;
    for (let i = history.length - 1; i >= 0 && reattached < 2; i--) {
      const rec = histSrc[i];
      const m = history[i] as { role?: string; images?: string[] };
      if (!rec || rec.direction !== 'in' || rec.kind !== 'image' || !rec.url || !m || m.role !== 'user') continue;
      if (i === history.length - 1 && attachments?.images?.length) continue; // 当轮附件已带·不重复
      try {
        const resolved = resolveMediaUrl(s.media, rec.url, mediaAccess);
        if (resolved.kind !== 'ok') continue;
        const buf = fs.readFileSync(resolved.path);
        if (buf.length < 64 || buf.length > 12 * 1024 * 1024) continue;
        (m.images = m.images || []).push(`data:${rec.mime || 'image/png'};base64,${buf.toString('base64')}`);
        reattached += 1;
      } catch { /* 单张读失败跳过·绝不因此断对话 */ }
    }
  }
  // ★AI 产出图回挂（2026-09-01·「改刚生成的那张」）：本轮有改图意图、全程没有用户上传图时，
  //   把通道记录里**最近一张 AI 发出的图**（direction=out·kind=image）回挂到对应 assistant 历史消息——
  //   引擎 edit_image 的源图解析（用户图优先、无用户图回退 AI 图）开箱即得。只挂一张·读盘失败静默跳过。
  const hasUserImg = (attachments?.images?.length ?? 0) > 0 || rawList.some((rec) => rec.direction === 'in' && rec.kind === 'image' && !!rec.url);
  const wantsEdit = /改图|换成|改成|改为|换掉|去掉|去除|抠图|抠掉|换.{0,4}背景|修改.{0,4}(图|图片|照片|海报)/.test(text || '');
  if (s.media && wantsEdit && !hasUserImg) {
    for (let i = histSrc.length - 1; i >= 0; i--) {
      const rec = histSrc[i];
      const m = history[i] as { role?: string; images?: string[] };
      if (!rec || rec.direction !== 'out' || rec.kind !== 'image' || !rec.url || !m || m.role !== 'assistant') continue;
      try {
        const resolved = resolveMediaUrl(s.media, rec.url, mediaAccess);
        if (resolved.kind !== 'ok') break;
        const buf = fs.readFileSync(resolved.path);
        if (buf.length < 64 || buf.length > 12 * 1024 * 1024) break;
        (m.images = m.images || []).push(`data:${rec.mime || 'image/png'};base64,${buf.toString('base64')}`);
      } catch { /* 读盘失败不注入·引擎如实说没有可改的图 */ }
      break; // 只回挂最近一张
    }
  }
  const messages = history.length ? history : [{ role: 'user' as const, content: text }];
  // ★附件挂当轮（2026-08-28·与主对话同款）：replyFromWeb 先落本轮 in 再生成 → history 末条即当轮；
  //   引擎按 m.images / m.files 原生识别（cli_chat/agent 零改动）。只挂这一条·绝不进 history 重放。
  if (attachments && (attachments.images?.length || attachments.files?.length)) {
    const cur = messages[messages.length - 1];
    if (cur && cur.role === 'user') {
      if (attachments.images?.length) (cur as { images?: string[] }).images = attachments.images.slice(0, 8);
      if (attachments.files?.length) (cur as { files?: NonNullable<ChannelAttachments['files']> }).files = attachments.files.slice(0, 8);
    }
  }
  // ★文档回挂（T144·2026-09-05）：见下方 reattachOwnDocProducts（逻辑单源·可离线直测）。
  reattachOwnDocProducts(s.media, histSrc, messages as ReattachMsg[], text, mediaAccess);
  // ★音视频附件转写（2026-08-29·与主对话作业内同一台 preprocessMedia）：mediaUrl 引用转写成 text 后
  //   引擎只见文字——断点续传（整篇转完才持久化删源·中断保留续跑）、进度喂直播表（网页看得见「正在转写…」）、
  //   停止生成联动收手（feeder.aborted）。本机识别兜底（云端优先档为增强·后置）。
  await transcribeMediaRefs(s, workspaceKey, messages, feeder, mediaAccess, selectedMedia);
  // ★手动选用技能（2026-08-29·与网页端 chat/routes.ts 同一注入位+同一 renderSelected）：渲染同款分层块
  //   （指令+知识+模板）拼到最后一条 user 消息内容前。极简模式只跳「自动召回」——手动点名的照带（主对话同款语义）。
  if (skillIds?.length && s.skills) {
    const manualIds = skillIds.filter((x): x is string => typeof x === 'string' && !!x).slice(0, 10);
    if (manualIds.length) {
      const sel = s.skills.renderSelected(workspaceKey, manualIds, text);
      for (const a of sel.applied) if (!appliedSkills.some((x) => x.name === a.name)) appliedSkills.push({ name: a.name }); // 手动点名也进依据来源
      if (sel.block) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i] as { role?: string; content?: string };
          if (m && m.role === 'user' && typeof m.content === 'string') {
            m.content = `${sel.block}\n\n${m.content}`.trim();
            break;
          }
        }
      }
    }
  }
  // allow_scheduling / allow_skill_creation：外部通道也开放"AI 自建定时任务 / 自建技能"工具（用户：所有通道都能控制）。
  // allow_fs_read/allow_fs_write 显式置 false：官方网关同属无人值守·无确认卡的外部通道，篇18 §7.9/§7.10 一律不授予读/写文件（防注入读/删本机文件）。
  // 按对话隔离工作区（与个人微信 #148 同款）：官方网关（钉钉/飞书/企业微信/QQ）这条也会真发文件，
  //   故同样按「工作区+通道」给一个专属私有工作区——产草稿只落自己目录、兜底取稿也只在自己目录里找，杜绝跨对话串档。
  //   口径与本函数取多轮历史一致（history 也按 workspaceKey+channelId 取），即这条对话的天然粒度。
  // ★ P0·预算一（开发文档第六章）：全局上下文预算仲裁（骨架），与网页端 chat/routes.ts **共用同一** arbitrateContextBudget（DRY 收口）。
  //   人设+平台场景 system（恒注入·稳定层）/ 当轮相关技能 skills / 知识 knowledge（阶段2·§10.3 独立中高档）/ 记忆 memory / 附带状态 history 按优先级在总预算内统一取舍。
  //   默认预算宽松 → 逐字节 passthrough（老用户零回归）；极端超长叠加才从低优先级让位、人设恒注入不裁；任何异常原样返回（不成新单点故障）。
  const historyBlock = [convRecallBlock, todoBlock].filter(Boolean).join('\n\n');
  const budgeted = arbitrateContextBudget([
    { tier: 'persona', text: system, pinned: true },
    { tier: 'skills', text: skills || '' },
    { tier: 'knowledge', text: kbBlock || '' },
    memoryCandidate(memoryBlock), // T121：交付口径段进档内恒注入（永不裁），其余记忆照常可裁
    { tier: 'history', text: historyBlock },
  ], contextBudgetFor(chanCtxWindow)); // C16：大窗模型上总预算随之抬高（地板恒为 400000·小窗零回归）
  // 模块E·品牌风格：出海报/设计类出图/出稿自动放本角色标准 LOGO/品牌色（与网页端 chat/routes.ts、定时任务 executor 同口径）。
  //   用户 2026-07-04：外部通道设计海报也必须**和真人在对话窗口直接对话一样**自动带 LOGO；品牌关且无水印→null（零回归、不下发）。
  const brandStyle = resolveBrandStyle(s.memory, s.media, workspaceKey);
  const docFormat = resolveDocFormat(s.memory, s.media, workspaceKey, brandStyle, mediaAccess);
  const pptFormat = resolvePptFormat(s.memory, s.media, workspaceKey, mediaAccess);
  const videoFormat = resolveVideoFormat(s.memory, s.media, workspaceKey, mediaAccess);
  // 专家模式（用户 2026-07-04）：外部通道也照本角色配置的「多模型会诊 / 循环深度思考」更审慎作答（workspaceKey 隔离、与网页/定时同源）。
  //   只多做几次模型调用＋把结论并进系统提示，不引入任何高危工具（与上方 allow_fs_* 一律 false 的红线不冲突）。没设过→null 不下发、零开销。
  const expert = s.modelStore.resolveExpert(workspaceKey);
  // ★联网搜索「和对话窗口一样」（用户 2026-07-12）：官方网关（企业微信/钉钉/飞书/QQ）里也把本角色配的「豆包搜索/专业数据集」套餐开关+密钥同口径下发（下方 payload.harness）——
  //   配了豆包搜索→通道里也能像网页对话联网查天气/资讯（走国内端点、无需 VPN）；没配→undefined→只留本地 web_search 兜底（正是「没配就用本地搜索」）。纯只读联网查询·不碰读写文件红线。
  const harness = buildHarnessContext(s.modelStore, workspaceKey);
  // unattended: true（用户 2026-08-12「API 不稳定任务就失败」）：外部通道没人盯着重发——引擎据此拉长重试耐心，
  //   配合 runEngineChat 的 transient 整轮重试，API 抖动不再直接把回复变成致歉。纯耐心参数·安全红线分毫不变。
  // 快通道（2026-09-18·外部通道接上·与网页对话同一套判据 chat/fastlane.ts）：确定不需要工具的轻问答（闲聊 / 解释 / 翻译 / 写几句）
  //   不带工具指南与工具清单，每轮少喂模型约 3.8 万字——回得更快、更省；带附件、手动点了技能、沾上任何工具信号一律完整功能。
  //   误进快通道时模型以「这条需要完整功能」收尾，引擎作废半截、自动用完整功能重跑（engine-chat.ts 认 turn_reset），对面只收到完整答复。
  const fastLane = classifyChannelFastLane({ text, messages, manualSkills: !!skillIds?.length });
  const r = await (s.runChat || runEngineChat)(
    { providers, expert, messages, imageGen, videoGen, threedGen, musicGen, speechGen, brandStyle, docFormat, pptFormat, videoFormat, animationFormat: resolveAnimationFormat(s.memory, workspaceKey, s.media, mediaAccess), mediaAccess: engineMediaAccess(s.media, mediaAccess), memory: recombineMemoryTiers(budgeted.byTier), kb_grant: s.knowledge ? issueKnowledgeGrant({ account: workspaceKey, workspaceKey, channel: 'channels', ctxWindow: chanCtxWindow }) : undefined, rpa_ws: workspaceKey, skills_on_demand: skillsOnDemand, memory_on_demand: memScope.onDemand.length ? memScope.onDemand : undefined, system: systemWithDocStyle(budgeted.byTier.persona || system, docFormat, text, previousQuery), skills: budgeted.byTier.skills || undefined, mcp, harness, allow_scheduling: true, scheduled_tasks: s.jobs?.briefFor(workspaceKey), allow_skill_creation: true, allow_rpa_status: true, selfcheck_note: 'aside', allow_fs_read: false, allow_fs_write: false, disabled_tools: withUncarried(s.toolSettings?.disabledEngineTools(workspaceKey), CHANNEL_UNCARRIED_TOOLS), tool_overrides: s.toolSettings?.effectiveOverrides(), unattended: true, ...(minimal ? { effort: 'low' } : {}), ...(fastLane ? { fastLane: true } : {}) },
    // ↑ allow_rpa_status（2026-08-18）：外部通道问「流程跑得怎么样」也能答——钉钉/飞书/企微网关白名单即主人；工具纯只读（只汇总运行账）、无任何写能力，不碰 allow_fs_* 一律 false 的红线。
    // ↑ effort 压底（2026-08-29 极简模式·与网页端 chat/routes.ts 同款第三件事）：引擎按厂商关思考/降推理档——极速直答。
    onProgress,
    `gw:${workspaceKey}:${channelId}`,
    feeder,
  );
  // ★用量记账（2026-08-29 第二十轮·与主对话 jobs 同语义）：通道回复也进用量统计（模型/出字量/成败）——
  //   面板看得到通道消耗，不再只有网页对话的账。model 取回退链首位；失败也记（ok=false）。
  if (s.usage) {
    try {
      // T131：账落到**人**头上（分账/月报按客户对账）——此前一律记在工作区键上，角色通道的消耗永远归不到客户名下。
      //   工作区键另存一列，角色维度照样看得出来；反查不到拥有者（角色已删）→ 原样记回该键，绝不丢账。
      const billTo = usernameForWorkspaceKey(workspaceKey, { personas: s.personas });
      // T146：token 列由引擎 usage 事件逐次累加而来（含工具往返、回退换家、瞬时失败重试的每一轮）；
      //   拿不到就一列都不落（报表如实标「估算（字符数）」，绝不用 0 冒充真值让报表对不上账单）。
      //   model 以**真正跑的那家**为准（回退换家后不是 providers[0] 那家了）——要和服务商账单对得上。
      const { model: realModel, ...tok } = r.usage || {};
      s.usage.record(billTo, { model: String(realModel || (providers[0] as { model?: unknown })?.model || ''), outChars: (r.text || '').length, ok: !r.error, workspaceKey, source: 'channel', ...tok });
    } catch { /* 记账失败不影响回复 */ }
  }
  // ★依据来源（第十三轮）：与网页端同一 buildRetrievalProvenance 汇成 mem/kb/skill 三类来源清单，
  //   随 EngineChatResult 带回 → envelopeOf 落库 → 前端「依据来源」折叠面板（凭什么这么说·看得见可核对）。
  //   联网来源（web）：引擎 web_search/web_fetch 命中实时 emit → spawnEngineChat 转发（第十四轮闭环）→ 与本地三类合并。
  try {
    const { sources } = buildRetrievalProvenance(memProv, kbPick, appliedSkills);
    const web = r.sources || []; // 引擎实时 emit 的联网来源（spawnEngineChat 转发·第十四轮闭环）
    const merged = [...sources, ...web];
    if (merged.length) (r as { sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }> }).sources = merged;
  } catch { /* 来源汇总失败不影响回复 */ }
  // 视频产物 → 折叠进 files 作 .mp4 文件交付：各通道既有的"文件直发"路径(sendProducts/replyFromWeb 的 files 循环)
  //   会自动把它发到平台 + 落网页「外部通道记录」，无需改各网关交付代码（复用已验证路径）。
  if (r.videos?.length) {
    for (const v of r.videos) {
      if (v.b64) r.files.push({ name: '视频.mp4', mime: v.mime || 'video/mp4', ext: 'mp4', b64: v.b64 });
    }
  }
  // 据 schedule 事件把定时任务落库到调度器（按工作区键）。诚实——通道侧也真落库，不会谎称已安排。
  if (s.jobs && r.schedules?.length) {
    for (const sc of r.schedules) {
      if (sc.name && sc.prompt) {
        // 本通道里建的任务：产出去向默认设成本通道（deliverLabel），到点投递回这里；未给则沿用 AI 给的自由文本。
        // ★T142 登记查重：同一件事绝不登记两遍。通道里没有 status 行可发 → 把实情直接接在回复正文后，
        //   绝不让"已登记"那句谎话独自送出去（用户在微信里看到的必须是真的）。
        const dj = s.jobs.createDeduped(workspaceKey, { name: sc.name, schedule: sc.schedule || '', prompt: sc.prompt, output: deliverLabel || sc.output });
        if (dj.existing) r.text = (r.text || '') + `

（${duplicateJobNotice(dj.existing)}——要改去向或时间说一声。）`;
      }
    }
  }
  saveSkillWrites(s.skills, workspaceKey, r.skillWrites);
  // 据 mcp_status 回写 MCP server 连接状态到面板（外部通道用 MCP 时也诚实展示连没连上）。
  if (s.mcp && r.mcpStatus?.length) {
    for (const st of r.mcpStatus) {
      if (st.id) {
        const snapshot = mcpServers?.find((server) => server.id === st.id);
        if (!snapshot) continue;
        s.mcp.setStatus(workspaceKey, st.id, st.ok ? 'connected' : 'error', {
          expectedVersion: snapshot.updatedAt,
          toolCount: st.toolCount,
          error: st.ok ? undefined : st.error || '连接失败',
        });
      }
    }
  }
  // ★知识入库（2026-08-29 第十七轮·与主对话 jobs 同语义）：AI 把整理结果存入知识库（用户确认后）——
  //   统一知识网关写入（落库+向量索引同一处·不再自抄）。失败给一句人话进运行阶段（绝不静默）。
  if (r.knowledgeWrites?.length) {
    for (const k of r.knowledgeWrites) {
      const input = { title: k.title, content: k.content, tags: k.tags || [], source: k.source, ...(k.supersedes ? { supersedes: k.supersedes } : {}), ...(k.id ? { id: k.id } : {}) };
      const scope = { account: workspaceKey, workspaceKey, channel: 'channels' as const };
      const result = gatewayCreateEntries({ knowledge: s.knowledge, vectorIndex: s.vectorIndex }, scope, input, {
        batchId: gatewayCreateBatchId(`channels:${workspaceKey}`, input),
      });
      const miss = supersedeMissNote(input, result.entries[0] || null);
      if (miss) feeder?.status(miss);
      if (result.complete) log2.info?.(`外部通道经对话把「${k.title}」完整存入知识库（${result.total} 块）`);
      else feeder?.status(gatewayCreateFailureNote(input, result));
    }
  }
  // ★知识库整理任务（2026-08-29 第十八轮·与主对话 jobs 同语义）：AI 从通道启动「文件夹批量整理→知识库」后台长任务。
  //   云端/公开模式一律婉拒（该链 spawn 引擎读服务器文件夹·越权风险）——与 kbtask 管理路由同口径。
  if (r.kbTaskStarts?.length) {
    for (const k of r.kbTaskStarts) {
      if (isPublicMode()) {
        feeder?.status('云端模式不支持整理服务器上的文件夹——这是本机桌面版功能。');
        continue;
      }
      if (!s.kbTasks) {
        feeder?.status(`整理任务「${k.kbTitle}」没能启动——请到「知识库」面板手动发起。`);
        continue;
      }
      const task = s.kbTasks.start(workspaceKey, workspaceKey, { folder: k.folder, kbTitle: k.kbTitle, focus: k.focus, targetWords: k.targetWords });
      if (task) log2.info?.(`外部通道经对话启动文件夹整理任务「${k.kbTitle}」← ${k.folder}`);
      else feeder?.status(`整理任务「${k.kbTitle}」没能启动（可能已在跑或目录不可读），到「知识库」面板看一下。`);
    }
  }
  // ★中止整理任务（2026-09-18·与主对话同语义）：外部通道是用户自己接的（用户 9/18），在通道里说「别整理了」也真去停——
  //   停这个账号名下在跑 / 暂停中的（与网页对话同一处 cancelActiveKbTasks；已入库的保留、可续跑）。停不了就把实情接在回复后面。
  if (r.kbTaskCancel) {
    const kt = s.kbTasks;
    if (kt?.list && kt.cancel) {
      const owner = usernameForWorkspaceKey(workspaceKey, { personas: s.personas });
      const n = cancelActiveKbTasks({ list: (u) => kt.list!(u), cancel: (u, id) => kt.cancel!(u, id) }, [owner, workspaceKey]);
      log2.info?.(`外部通道经对话中止文件夹整理任务（${n} 个）`);
    } else {
      r.text = (r.text || '') + '\n\n（这里没能替你停下整理任务——麻烦到「文件夹整理成知识库」面板点停止。）';
    }
  }
  // ★大数据调用（第十八轮·与主对话同语义）：真发生的计费调用→记统计；结果缓存→写入（不再绕开那层）。
  if (r.bigdataCalls?.length && s.bigData) {
    for (const c of r.bigdataCalls) {
      try {
        if (c.capability) s.bigData.recordCall(workspaceKey, c.capability);
        if (c.cacheKey) s.bigData.cacheSet(workspaceKey, c.cacheKey, c.cacheType || '', c.cacheLabel || '', c.cacheData);
      } catch { /* 单条失败不连累 */ }
    }
  }
  // 部署本地模型（2026-09-18·与网页对话同语义）：拉取完成的模型登记进本工作区的模型列表（登记同一处 models/local-deploy.ts）。
  //   没登记上就把实情接在回复正文后——绝不让工具那句「正在登记进模型列表」独自发出去。
  const modelMiss = registerLocalModels(s.modelStore, workspaceKey, r.localModels);
  if (modelMiss) r.text = (r.text || '') + modelMiss;
  // ★待办管理（第十七轮·与主对话同语义）：AI 增/完成/删待办 → 定时任务·手动项（全通道一致）。
  if (r.todos?.length && s.jobs) {
    for (const t of r.todos) {
      try {
        if (t.action === 'add') s.jobs.addManualTask(workspaceKey, t.text);
        else if (t.action === 'done') s.jobs.completeManualTask(workspaceKey, t.text);
        else if (t.action === 'remove') s.jobs.removeManualTask(workspaceKey, t.text);
      } catch { /* 单条失败不连累其它 */ }
    }
  }
  // 2026-09-21：引擎这轮要记的记忆盖上「在这条通道里学到的」——四路网关照旧经 persistGatewayMemory 单源落库（签名不动），
  //   一事一议的条目据此只在这条通道里生效；长期条目只是多一条「在哪儿学到的」备注。
  if (r.memories?.length) r.memories = r.memories.map((m) => ({ ...m, scopeId: `chan:${channelId}` }));
  return r;
}

/**
 * 公开入口：**保证绝不抛**——任何上下文装配 / 引擎异常都收成 {error} 返回（契约即上面 generateGatewayReplyCoreImpl 的 @returns）。
 * 各官方网关（企微/钉钉/飞书）与网页端都已靠返回值的 `error` 字段提示用户，故只在此一处兜异常即全通道生效——
 * 改一处先摸全链 / 同一逻辑只留一处：此前仅 replyFromWebGateway 自己 try、三个官方网关裸 await，引擎一抛错就会把
 * 发消息的人永远卡在"正在思考…"（企微流式占位帧收不到 finish；钉钉/飞书则彻底静默）——属"绝不静默"红线漏网，于此根治。
 */
/** ★过程可见（2026-08-27）：从引擎结果取「运行过程包」——深度思考/工具轨迹/运行阶段/技能/MCP。
 *  外部 IM 里仍只发纯文本；富过程随 out 记录落库，OwlAgent 窗口按对话窗口同款渲染。空则 undefined（老行为零变化）。 */
export function envelopeOf(r: { think?: string; toolCalls?: Array<{ name: string; args?: unknown; summary?: string }>; statuses?: string[]; skillWrites?: Array<{ name?: string; prompt?: string; category?: string; description?: string }>; mcpStatus?: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }>; sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>; plans?: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> }; codingPlan?: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> } }): { think?: string; toolCalls?: Array<{ name: string; args?: unknown; summary?: string }>; statuses?: string[]; skills?: Array<{ name?: string; prompt?: string; category?: string; description?: string }>; mcpStatus?: Array<{ id?: string; ok?: boolean; toolCount?: number; error?: string }>; sources?: Array<{ source: string; ref: string; score?: number; title?: string; note?: string }>; plans?: { question?: string; steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }> }; codingPlan?: { kind?: string; steps: Array<{ text: string; status: string; note?: string }> } } | undefined {
  if (!r.think && !r.toolCalls?.length && !r.statuses?.length && !r.skillWrites?.length && !r.mcpStatus?.length && !r.sources?.length && !r.plans?.steps?.length) return undefined;
  const cap = (v: string | undefined, n: number): string | undefined => (v === undefined ? undefined : v.length > n ? v.slice(0, n) : v);
  return {
    think: cap(r.think, 20000),
    // 复审修复：args/summary 截断防撑爆（几百 KB args × 300 条保留会肿破消息文件）
    toolCalls: r.toolCalls?.slice(0, 60).map((t) => ({ name: String(t.name).slice(0, 120), args: t.args === undefined ? undefined : (JSON.stringify(t.args) || '').slice(0, 2000), summary: cap(t.summary, 500) })),
    statuses: r.statuses?.slice(-60),
    skills: r.skillWrites?.slice(0, 30).map((sk) => ({ ...sk, prompt: cap(sk.prompt, 2000), description: cap(sk.description, 500) })),
    mcpStatus: r.mcpStatus?.slice(0, 30),
    // ★依据来源（第十三轮·模块H）：本轮真注入的本地检索来源（记忆/知识库/技能）——ref 截断防撑爆。
    sources: r.sources?.slice(0, 40).map((x) => ({ source: String(x.source).slice(0, 16), ref: String(x.ref || '').slice(0, 200), score: x.score, ...(x.title ? { title: String(x.title).slice(0, 120) } : {}), ...(x.note ? { note: String(x.note).slice(0, 60) } : {}) })), // 联网标题 / 记忆时效小标签随记录走（与普通对话同一份·2026-09-25 补：原先只存来源、引用、分数，小标签从没到过记录页）
    plans: r.plans, // ★方案卡（第十六轮）：spawnEngineChat 已按步/项截断·原样落库
    codingPlan: r.codingPlan, // ★任务计划卡（第二十一轮）：最新快照原样落库（spawn 已截断）
  };
}

/** 据 skill 事件把技能落库到该工作区技能库（之后全通道复用）。诚实——通道侧也真落库。
 *  同名同类、正在用的已有就更新那一份（旧版本进版本时间线）——与网页对话同一个口子（2026-09-26 云端自检：同一技能被存了两三遍）。 */
export function saveSkillWrites(skills: SkillsStore | undefined, workspaceKey: string, writes: EngineChatResult['skillWrites']): void {
  if (!skills || !writes?.length) return;
  for (const sk of writes) {
    if (sk.name && sk.prompt) saveSkillFromChat(skills, workspaceKey, { name: sk.name, prompt: sk.prompt, category: sk.category, description: sk.description });
  }
}

/** ★记忆回写单源（2026-08-30·台账「剩余大件」第二刀）：把引擎本轮要记的长期记忆/用户画像/严格遗忘落库——
 *  企微/飞书/钉钉/个人微信四路原本各写一份逐字同款（只差注释平台名），同一逻辑只留一处。
 *  m 含记忆一分类三段字段透传落库；addAuto 带近义重复写入闸(#436·意思相同换说法不重复记)·auto=true：
 *  AI 在外部通道对话里自动记的，面板标「自动记住」。失败全吞：记忆回写失败不影响回复。 */
export async function persistGatewayMemory(
  memory: MemoryStore,
  workspaceKey: string,
  r: Pick<EngineChatResult, 'memories' | 'profile' | 'forgets'>,
): Promise<void> {
  try {
    for (const m of r.memories || []) await memory.addAuto(workspaceKey, m.kind, m.text, m.important, m);
    if (typeof r.profile === 'string') memory.setProfile(workspaceKey, r.profile);
    for (const q of r.forgets || []) memory.forget(workspaceKey, q); // 记忆六·严格遗忘：外部通道里说"别再记着X"也真删
  } catch {
    /* 记忆回写失败不影响回复 */
  }
}

export async function generateGatewayReply(
  s: GatewayReplyStores,
  workspaceKey: string,
  channelId: string,
  text: string,
  scene: string,
  onProgress?: (statusText: string) => void,
  deliverLabel?: string,
  attachments?: ChannelAttachments,
  minimal?: boolean,
  skillIds?: string[],
): Promise<GatewayReplyResult> {
  const deliveryPlatform = RECALL_PLATFORM[(deliverLabel || '').trim()];
  if (deliveryPlatform) enterDeliveryScope(workspaceKey, deliveryPlatform);
  try {
    // ★T141 补发意图（不进模型·四通道同一处）：用户说「补发 / 全部补发 / 发我原文」→ 直接从归档取原文回给他。
    const recalled = maybeRecall(s, workspaceKey, deliverLabel, text, true);
    if (recalled) return recalled;
    // ★实时流式（2026-08-28）：创建 feeder——引擎每个事件实时喂直播表，前端轮询即可看到流式内容。
    const feeder = createLiveFeeder(workspaceKey, channelId);
    const wrappedProgress = (t: string): void => {
      onProgress?.(t);
      feeder.status(t);
    };
    const r = await generateGatewayReplyCoreImpl(s, workspaceKey, channelId, text, scene, wrappedProgress, deliverLabel, feeder, attachments, minimal, skillIds);
    // ★被用户停止（2026-08-28·与主对话停止键同款）：在这里**单点**把「已停止」标注进正文——
    //   部分内容照常保留、空产出给一句如实说明；下游（网页记录/企微/钉钉/飞书回发）全部统一拿到，
    //   杜绝「停止后 IM 里收到『抱歉没能生成』致歉」或干等。主动停的≠失败，error 恒空。
    if (r.aborted) {
      // ★T147 停止文案分层：谁停的就说谁停的（IM 里用户自己喊停 → 「你这边」；网页端/后台点停 → 「后台」），都附「再发一遍就继续」。
      //   **措辞里必须保住「已停止生成」五个字**——网页记录与界面对照门禁都按它判「这条是停止、不是失败」。
      const who = abortSourceOf(workspaceKey, channelId) === 'im' ? '你这边' : '后台';
      const note = `（${who}已停止生成，再发一遍就继续）`;
      r.text = r.text && r.text.trim() ? `${r.text}\n\n${note}` : `${note.slice(0, -1)}——这条还没产出内容）`;
    }
    return r;
  } catch (e) {
    return { text: '', files: [], images: [], error: '处理出错了：' + (e as Error).message };
  } finally {
    clearLiveSession(workspaceKey, channelId);
  }
}

/**
 * 网页端「外部通道」输入框（企微/飞书/钉钉等**非微信**通道）：网页输入一条 → 引擎生成回复 → 落 in/out 记录，
 * 网页端靠对话记录轮询即时看到回复（与个人微信的 replyFromWeb 行为一致，修用户"非微信通道输入框用不了"）。
 * 生成在后台异步进行（不阻塞 HTTP，长任务也不卡请求）。
 * @param push 平台主动推回调：飞书可随时主动推（传 pushScheduledText）；企微/钉钉受回复窗口限制→传 undefined（仅网页可见，诚实不假装送达外部）。
 */
export function replyFromWebGateway(
  s: GatewayReplyStores,
  media: MediaStore | undefined,
  workspaceKey: string,
  channelId: string,
  text: string,
  scene: string,
  deliverLabel: string,
  push?: (text: string) => Promise<unknown>,
  attachments?: ChannelAttachments,
  minimal?: boolean,
  skillIds?: string[],
): { ok: boolean; error?: string } {
  const body = (text || '').trim();
  if (!body) return { ok: false, error: '消息不能为空' };
  // 1) 先落一条网页输入（fromName 标「网页」以区别外部用户；网页端立即可在「对话记录」看到）。
  //    ★有附件时正文补一句如实标注（外部通道记录只存文本·看图在 OwlAgent 窗口；引擎侧附件照常全量收到）。
  const hasAtt = !!(attachments?.images?.length || attachments?.files?.length);
  // ★手动点名的技能随 in 落一句标注（用户看得见本轮点名了什么·诚实展示）
  const skillNote = skillIds?.length && s.skills
    ? `（技能：${s.skills.list(workspaceKey).skills.filter((sk) => skillIds.includes(sk.id)).map((sk) => sk.name).join('、') || '已失选'}）`
    : '';
  s.messages.append(workspaceKey, channelId, {
    id: randomUUID(),
    direction: 'in',
    text: `${body}${hasAtt ? `\n（附件：${[...(attachments!.images || []).map(() => '图片'), ...(attachments!.files || []).map((f) => f.name || '文档')].join('、')}）` : ''}${skillNote}`,
    ts: Date.now(),
    fromName: '网页',
  });
  // 2) 后台异步生成并落 out 记录（不 await：长任务不卡 HTTP，网页靠轮询取回复）。附件随当轮进引擎。
  bgGenerateAndRecord(s, media, workspaceKey, channelId, body, scene, deliverLabel, push, attachments, minimal, skillIds);
  return { ok: true };
}

/** 网页输入/重跑共用：后台异步生成并落 out 记录（不 await——长任务不卡 HTTP，网页靠轮询取回复）。 */
function bgGenerateAndRecord(
  s: GatewayReplyStores,
  media: MediaStore | undefined,
  workspaceKey: string,
  channelId: string,
  body: string,
  scene: string,
  deliverLabel: string,
  push?: (text: string) => Promise<unknown>,
  attachments?: ChannelAttachments,
  minimal?: boolean,
  skillIds?: string[],
): void {
  void (async () => {
    try {
      const r = await generateGatewayReply(s, workspaceKey, channelId, body, scene, undefined, deliverLabel, attachments, minimal, skillIds);
      if (r.error) {
        // ★错误差异化（2026-08-29 第十三轮·与主对话同精神）：常见可自助修复的错误带 errorKind——
        //   前端给一行直达指引（「去主界面配模型」等），不再只丢一句报错让人干着急。
        // ★T147 错误话术单源：分类/人话/下一步全走 gateway-common.friendlyChannelError（四网关同一把尺）；
        //   原文进 envelope.rawError（网页端「详情」可展开）与日志，绝不再整坨甩给用户。
        const fe = friendlyChannelError(r.error, { scene: deliverLabel });
        s.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: `${fe.text}${fe.next}`, ts: Date.now(), envelope: { errorKind: fe.kind, rawError: fe.raw.slice(0, 2000) } });
        return;
      }
      if (r.text && r.text.trim()) {
        // ★极简角标（与主对话 minimal-badge 同款）：极简态发出的回复落 envelope.minimal——前端据此显 ⚡「极简」角标。
        const env = minimal ? { ...(envelopeOf(r) || {}), minimal: true } : envelopeOf(r);
        s.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: r.text, ts: Date.now(), ...(env ? { envelope: env } : {}) });
        if (push) {
          try {
            await push(markdownToPlain(r.text));
          } catch {
            /* 平台主动推失败不影响网页记录（如飞书超窗/未连） */
          }
        }
      }
      // 生成的图片：落 media → 记 image 消息（网页「外部通道记录」据 kind/url 展示）。
      for (const im of (r.images || []) as Array<{ b64?: string; mime?: string }>) {
        if (media && im.b64) {
          try {
            const url = media.save(workspaceKey, im.b64, im.mime);
            s.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: '[图片]', ts: Date.now(), kind: 'image', url, mime: im.mime });
          } catch {
            /* 落盘失败跳过这张 */
          }
        }
      }
      // 生成的文件（Word/Excel/PPT 等）：落 media → 记 file 卡片。
      // ★T144 收口（改一处先摸全链）：此前这里内联手写了第二处落库，四网关走的却是 gateway-products 公共件——
      //   于是「网页里让它出 Word → 再说做成 PPT」这条路拿不到 extractedText、文档回挂整条落空。
      //   统一走公共件：extractedText / extractedTruncated 只在 recordFileProductToWeb 一处写，绝不两处各写一份。
      for (const f of (r.files || [])) {
        recordFileProductToWeb({ media, messages: s.messages, log: log2, label: '网页' }, workspaceKey, channelId, f);
      }
    } catch (e) {
      s.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: `抱歉，处理出错了（${(e as Error).message}）。`, ts: Date.now() });
    }
  })();
}

/**
 * ★重新生成 / 编辑并重发（2026-08-28·与主对话右键同款·用户「外部通道要和对话窗口一样」）：
 * 重新生成＝从指定 out 消息（缺省＝最后一条）起截断重跑同一条用户输入（不新增 in 记录）；
 * 编辑重发＝从指定 in 消息起截断、落一条改写后的新 in（保留原 fromName 来源标识）、再重跑。
 * 截断后引擎取多轮历史自然只看截断点之前——与主对话「截断重跑」同一口径。生成与落库走 replyFromWeb 同一后台体。
 */
export function rerunFromWebGateway(
  s: GatewayReplyStores,
  media: MediaStore | undefined,
  workspaceKey: string,
  channelId: string,
  scene: string,
  deliverLabel: string,
  push: ((text: string) => Promise<unknown>) | undefined,
  opts: { truncateFrom?: string; newText?: string; fromName?: string },
): { ok: boolean; error?: string } {
  // 1) 截断：给了起点（编辑重发的 in / 重新生成指定的 out）→ 从它起整段截掉；没给 → 截掉末尾的 out（最常见：重新生成最后一条回复）。
  if (opts.truncateFrom) {
    s.messages.truncateFrom(workspaceKey, channelId, opts.truncateFrom);
  } else {
    const arr = s.messages.list(workspaceKey, channelId);
    const last = arr[arr.length - 1];
    if (last && last.direction === 'out') s.messages.truncateFrom(workspaceKey, channelId, last.id);
  }
  // 2) 重跑文本：编辑重发用改写后的新文本（并落新 in·保留来源标识）；重新生成取截断后最后一条用户输入。
  let body: string;
  if (opts.newText !== undefined) {
    body = opts.newText.trim();
    if (!body) return { ok: false, error: '消息不能为空' };
    s.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'in', text: body, ts: Date.now(), ...(opts.fromName ? { fromName: opts.fromName } : {}) });
  } else {
    const lastIn = s.messages.lastIn(workspaceKey, channelId);
    if (!lastIn || !lastIn.text.trim()) return { ok: false, error: '没有可重新生成的输入' };
    body = lastIn.text;
  }
  bgGenerateAndRecord(s, media, workspaceKey, channelId, body, scene, deliverLabel, push);
  return { ok: true };
}
