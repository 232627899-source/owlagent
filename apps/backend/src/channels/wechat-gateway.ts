import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { alsoAvailableHint } from '../config/paths.js';
import { createLogger } from '../core/logger.js';
import { deliveryHashOf, envelopeOf, generateGatewayReply, persistGatewayMemory, type ChannelAttachments, type GatewayProductDeliveryResult, type GatewayReplyResult, type GatewayReplyStores } from './gateway-reply.js';
import type { KbTaskCanceller } from '../kbtask/cancel-active.js'; // 「别整理了」在通道里也真去停（2026-09-18） // T54：回复生成并入公共核心
import { clearLiveSession } from './progress.js'; // ★过程可见：直播会话收尾（feeder 由公共核心自建）
import * as alerts from '../core/alerts.js'; // ★Y-06③：token 疑似失效接系统告警总线（原先只写日志，用户收不到任何提醒）
import { gatewayConnKey, createSerialQueue, tryStopCommand, netErrorDetail } from './gateway-common.js';
import { MessageBatcher, hasAttachmentCue, mergeWechatBatch } from './message-batcher.js'; // 图文/文+附件配对合并（2026-08-31·与企微/钉钉/飞书同款）

// 微信文本/回复装配族已拆到 ./wechat-text.ts（2026-08-23·纯函数）；这里再导出（消费方 import 路径不变）+ 本地引类要用的。
import {
  wechatEngineFailureReply, ilinkHeaders, baseInfo, markdownToPlain, chunkText, extractText, hasVoice, hasImage, extractImageUrl, hasFile, hasVideo, extractVideoUrl,
  type IlinkMsg, type GetUpdatesResp, type LoopCtx,
} from './wechat-text.js';
export { wechatEngineFailureReply, ilinkHeaders, baseInfo, ILINK_BASE, markdownToPlain, chunkText, CHANNEL_VERSION, BOT_AGENT } from './wechat-text.js';
// buildHarnessContext：联网搜索·套餐 Harness（用户 2026-07-12「外部通道也要和对话窗口一样联网搜索」）——
//   与网页对话共用同一处，配了豆包搜索就把 doubao_search 暴露给模型（国内直连）、没配就只留本地 web_search 兜底。
import { buildProviders } from '../core/engine-run.js'; // 回退链归一（2026-08-25·无模型早退检查用；harness 下发在公共核心）
export { buildProviders }; // 原样再导出（gateway-reply 等消费方面不变）
import type { ChannelsStore, PublicChannel } from './store.js';
import type { ModelStore } from '../models/store.js';
import type { ChannelMessage, ChannelMessagesStore } from './messages-store.js';
import type { MediaStore } from '../media/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { JobsStore } from '../jobs/store.js';
import type { PendingDeliveryStore } from '../jobs/pending-delivery.js';
// 定时任务 → 主动推送 文本 + 产物（海报/文档/音视频…）的统一形状（与各网关交互式交付同形·同一逻辑只留一处）。
import { type ChannelProducts, hasChannelProducts, sniffIncomingFile, sniffImageMime } from './channel-products.js';
import { drainPendingDeliveries, composePendingItem } from './gateway-drain.js';
import { recordImageProductToWeb, recordFileProductToWeb, productSendFailReason, productSendFailRaw } from './gateway-products.js';
import type { SkillsStore } from '../skills/store.js';
import type { McpStore } from '../mcp/store.js';
import type { PersonaStore } from '../personas/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
// P0·知识一（开发文档最高优先级）：个人微信知识装配复用网页端**同一条统一知识网关**（向量优先·回退关键词·并入共享库）。
// P0·预算一（开发文档第六章）：全局上下文预算仲裁（骨架），与网页端/官方网关共用同一处（DRY 收口）。
// 06 篇 §四「会话检索 / 管理待办」：与网页端 chat/routes.ts、官方网关 gateway-reply.ts 同口径，让个人微信 AI 也会"回忆过去"翻旧对话、也替用户记着未完成待办。
import type { ConversationStore } from '../chat/conversations.js';
// 模块E·品牌风格（用户 2026-07-04）：个人微信出海报/出稿也要**和真人在对话窗口一样**自动放 LOGO/品牌色——与网页端、官方网关、
//   定时任务共用同一份 resolveBrandStyle（同一逻辑只留一处·DRY 收口）。品牌关且无水印→返回 null（零回归、不下发）。
import { gateInbound, GATE_NOTICE, type GatewayAccessStore } from './gateway-access.js';
// 工具/插件纳管（用户 2026-07-04·#437）：个人微信引擎回复也套用本角色「关掉哪些能力单元」的减法名单（与网页端/官方网关/定时任务同口径·只减不增）。
import type { ToolSettingsStore } from '../tools/store.js';
import {
  uploadAndBuildImageItem,
  uploadAndBuildFileItem,
  type MediaItem,
} from './wechat-media.js';

/**
 * 微信收发网关（净室实现，纯标准库 fetch）：对每个"已连接"的个人微信通道起一个长轮询循环——
 *   getUpdates(带游标) → 对每条**非自己发出**的文本/语音(自带转写)消息：取发送者 + 文本 → 调引擎生成回复 → sendMessage 发回该发送者。
 *
 * 协议事实（已对 ilinkai.weixin.qq.com 真机实测，2026-06）：
 *  - 收 POST /ilink/bot/getupdates，body `{ get_updates_buf, base_info }`；响应 `{ msgs:[], sync_buf, get_updates_buf }`，
 *    成功时**无顶层 ret**（出错才带 ret/errcode）。长轮询最多 ~35s，超时属正常→当空结果继续。
 *  - 每条 msg 真实字段：from_user_id（发送者，人类以 `@im.wechat` 结尾）、to_user_id（机器人自身，`@im.bot` 结尾）、
 *    context_token（回复需回带）、message_id（去重）；item_list[].type：1=文本(text_item.text)、3=语音(voice_item.text，
 *    微信服务端内置语音转文字、silk 语音附带)；图片/文件/视频(2/4/5) v1 暂不取正文。
 *  - 发 POST /ilink/bot/sendmessage，body `{ msg:{ from_user_id:"", to_user_id, client_id, message_type:2, message_state:2,
 *    item_list:[{type:1,text_item:{text}}], context_token? }, base_info }`。
 *  - 防回环：机器人自己发出的消息 from_user_id 即 to_user_id（`@im.bot`）；据此跳过 self 消息。
 *
 * 铁律：token 绝不明文落日志；按用户隔离；轮询错误不崩、退避重试；通道停用/删除时停循环。
 */

const log = createLogger('wechat-gw');

// ILINK_BASE 2026-08-30 挪到 wechat-text.ts（协议常量归协议族·消除与 wechat-media 的互引）——此处随族再导出。
// 调接口一律按账号取地址（ilinkBaseFor）：扫码登录时平台给过这个账号的业务服务地址就用它，否则默认地址（2026-09-26）。
import { ilinkBaseFor, rememberIlinkBase, ILINK_BASE } from './wechat-text.js';
const LONG_POLL_MS = 35_000;
const SEND_TIMEOUT_MS = 15_000;
/** 连续失败到该阈值后改用长退避，避免对端异常时高频打点。 */
const MAX_FAILURES = 3;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
/** 机器人账号（`@im.bot`）结尾标记：from 以此结尾＝自己发的，跳过防回环。 */
const BOT_SUFFIX = '@im.bot';
/** 回复体积上限：微信端单条过长会被截，分段发送。 */
const MAX_CHUNK = 1800;
/** 微信场景说明：让 AI 知道自己在微信里对话、产物会自动发到当前对话、「发我微信」＝发到此处（无需也无法登录用户微信）。 */
const WECHAT_SCENE =
  '【当前场景】你正在通过微信和用户对话。用户能在微信里直接收到你回复的文字，以及你生成的图片/文档/PPT 等文件——系统会自动把这些产物发到当前微信对话。当用户说「发我微信」「发给我」时，就是把文件交付到这个对话，你正常生成并交付即可，无需也无法登录用户的微信。';
/** 「重发上次文件」意图识别：命中则不调引擎、直接把对话记录里最近的产物再发一遍（用户 2026-06：不重跑直接重发）。 */
export const RESEND_RE =
  /再发一(遍|次|下)|重新发(送|一(遍|次))?|重发(一(遍|次))?|再(发|传)给我|再发过来|把(上次|上回|刚才|刚刚|之前|那个|刚做)(的)?\s*(文件|图片|图|ppt|文档|word|excel|表格|附件)/i;
import {
  productSendFailText, wechatSendFailKind, wechatPushFailText, sleepAbortable,
  type WechatSendFail,
} from './wechat-delivery.js';
export {
  productSendFailText, wechatSendFailKind, wechatPushFailText, sleepAbortable,
  type WechatSendFail,
} from './wechat-delivery.js';

// ——————————————————— 引擎对话驱动族（2026-08-30 拆到 ./engine-chat.ts·消除与 gateway-reply 的循环互引）———————————————————
// 本地照用 + 原样再导出（既有消费方 import 路径零变化）：build*Gen 五类生成模型连接、EngineFile/EngineChatResult
// 引擎产出形状、runEngineChat（公平并发闸+瞬时失败自动整轮重试）。
import { type EngineFile } from './engine-chat.js';
export {
  runEngineChat,
  type EngineFile, type EngineChatResult,
} from './engine-chat.js';

/**
 * 个人微信·引擎出错且无任何产出时，回给好友的**温和致歉收尾**（绝不静默——对齐钉钉/飞书/企微三官方网关 + #313「绝不静默」红线）。
 *
 * 与官方网关的关键差异（**刻意不外泄引擎内部错误原文**）：官方网关是「机器人账号」，对面知道在跟机器人说话，回「抱歉，这条没能生成回复（原因）」无妨；
 * 而这里是用户**本人的个人微信**、对面是真实好友/客户，把"模型额度不足/引擎出错/连接失败"这类内部原因原样甩给客户，既不专业、也泄露内情。
 * 故这里只发一句非技术、人话的致歉，**与产出发送失败时既有的 fallbackText 温和口径一致**；真实错误原因仍留在服务端日志供排查（与改前一致）。
 *
 * 纯函数（不依赖 error 内容→天然不可能把内部原文带出去，这条"绝不泄露"的不变量由下方门禁钉死：日后谁想把原因拼进这句话，测试会当场变红）。
 */export class WechatGateway {
  private readonly store: ChannelsStore;
  /** 图文配对前的串行队列（2026-08-31·与企微/钉钉/飞书同款：直发与合并批次同一队·回复不乱序）。 */
  private queue = createSerialQueue();
  /** ★图文配对聚合器（2026-08-31·同款）：文字带附件指代等附件 20s、附件到等文字 4s，凑齐拼成「指令+附件」一条。 */
  private readonly batcher = new MessageBatcher<{ username: string; channelId: string; token: string; msg: IlinkMsg }>((key, items) => {
    const { username, channelId, token, msg } = mergeWechatBatch(items);
    if (items.length > 1) log.info(`微信图文配对合并：${items.length} 条并一轮`);
    void this.queue.run(key, () => this.handleMessage(username, channelId, token, msg))
      .catch((e) => log.warn(`微信处理消息失败：${(e as Error).message}`));
  });
  private readonly modelStore: ModelStore;
  /** 对话记录存储（任务A）：收发文本落盘供前端查看；绝不存 token/凭据。 */
  private readonly messages: ChannelMessagesStore;
  /** 媒体存储：把图片/文档产物落本机硬盘并以同源 URL 记入对话记录，供网页端看图/下载。 */
  private readonly media: MediaStore;
  /** 长期记忆：每轮把该用户记忆块注入引擎（与网页端一致，让微信 AI 也记长期记忆）。 */
  private readonly memory: MemoryStore;
  /** 角色/人设：选中角色作 caller_system 注入（与网页端一致，让微信 AI 也按角色走）。 */
  private readonly personas: PersonaStore;
  /** 知识库：每轮按当前问题检索用户知识库、作"资料"注入（与网页端一致，让微信 AI 也用知识库作答）。 */
  private readonly knowledge: KnowledgeStore;
  /** 知识库向量索引（P0·知识一）：让个人微信知识装配与网页端对齐——向量优先、回退关键词。缺省→关键词兜底（零回归）。 */
  private readonly knowledgeVec?: KnowledgeVectorIndex;
  private readonly jobs?: JobsStore;
  private readonly pending?: PendingDeliveryStore;
  /** 技能：每轮把该用户「已启用」技能注入系统提示（与网页端一致，让微信 AI 也复用用户定义的工作流）。 */
  private readonly skills?: SkillsStore;
  /** MCP：每轮把该用户「已启用」MCP server 下发给引擎（与网页端一致，让微信 AI 也能用其外部工具）。 */
  private readonly mcp?: McpStore;
  /** 会话（06 篇 §四「会话检索」）：用户"回忆过去"时自动召回相关既往对话（与网页端一致；高精度闸、普通提问不召回）。 */
  private readonly conversations?: ConversationStore;
  /** 访问闸（06 篇 §五「配对/审批」）：仅拥有者授权的发信人可驱动机器人（防白嫖额度）。缺省→全放行、零回归。 */
  private readonly access?: GatewayAccessStore;
  /** 工具/插件纳管（#437）：按本角色（username＝工作区键）把用户在插件页关掉的能力单元换算成引擎工具减法名单下发。缺省→不减、零回归。 */
  private readonly toolSettings?: ToolSettingsStore;
  /** ★知识库整理/大数据（第十八轮·可选）：AI 从个人微信启动整理任务、大数据调用记统计——与官方网关同语义。 */
  private readonly kbTasks?: { start(username: string, workspaceKey: string, input: { folder?: unknown; kbTitle?: unknown; focus?: unknown; targetWords?: unknown }): { id?: string } | null } & Partial<KbTaskCanceller>;
  private readonly bigData?: { recordCall(username: string, capability: string): unknown; cacheSet(username: string, key: string, type: string, label: string, data: unknown): void };
  /** ★用量记账（第二十轮·可选）：个人微信回复也进用量统计。 */
  private readonly usage?: { record(username: string, ev: { model: string; outChars: number; ok: boolean }): void };
  /** key = `${username}::${channelId}` → 运行中的循环上下文。 */
  /** T54：把微信的全家库组成公共回复核心的 GatewayReplyStores（与官方网关同一形状——generateGatewayReply 直用）。 */
  private replyStores(): GatewayReplyStores {
    return {
      modelStore: this.modelStore, memory: this.memory, media: this.media,
      knowledge: this.knowledge, vectorIndex: this.knowledgeVec,
      personas: this.personas, messages: this.messages,
      jobs: this.jobs, skills: this.skills, mcp: this.mcp, conversations: this.conversations,
      toolSettings: this.toolSettings, kbTasks: this.kbTasks, bigData: this.bigData, usage: this.usage,
      pending: this.pending, // ★T141：用户说「补发/发我原文」→ 从归档直接取原文回推（不进模型·四通道同一处）
    };
  }

  private readonly loops = new Map<string, LoopCtx>();
  /** 进程内消息去重（message_id），防同一条被重复处理（含内容指纹兜底）。 */
  private readonly seen = new Map<string, number>();
  /** 每通道「最近聊天对象」：channelId → {from(用户微信 id), ctxToken, at}——供网页端「发到微信」主动推送用。 */
  private readonly lastPeer = new Map<string, { from: string; ctxToken: string; at: number }>();
  private stopped = false;

  constructor(
    store: ChannelsStore,
    modelStore: ModelStore,
    messages: ChannelMessagesStore,
    media: MediaStore,
    memory: MemoryStore,
    personas: PersonaStore,
    knowledge: KnowledgeStore,
    jobs?: JobsStore,
    pending?: PendingDeliveryStore,
    skills?: SkillsStore,
    mcp?: McpStore,
    knowledgeVec?: KnowledgeVectorIndex, // P0·知识一：知识库向量索引（可选·末位追加不改既有位参顺序；缺省→关键词兜底）
    conversations?: ConversationStore, // 06 篇 §四「会话检索」（可选·末位追加；缺省→空块兜底、逐字节零回归）
    access?: GatewayAccessStore, // 06 篇 §五「配对/审批」（可选·末位追加；缺省→全放行、逐字节零回归）
    toolSettings?: ToolSettingsStore, // 工具/插件纳管（#437·可选·末位追加；缺省→不减、逐字节零回归）
    kbTasks?: { start(username: string, workspaceKey: string, input: { folder?: unknown; kbTitle?: unknown; focus?: unknown; targetWords?: unknown }): { id?: string } | null } & Partial<KbTaskCanceller>, // ★知识库整理（第十八轮·可选末位）
    bigData?: { recordCall(username: string, capability: string): unknown; cacheSet(username: string, key: string, type: string, label: string, data: unknown): void }, // ★大数据统计/缓存（第十八轮·可选末位）
    usage?: { record(username: string, ev: { model: string; outChars: number; ok: boolean }): void }, // ★用量记账（第二十轮·可选末位）
  ) {
    this.store = store;
    this.modelStore = modelStore;
    this.messages = messages;
    this.media = media;
    this.memory = memory;
    this.personas = personas;
    this.knowledge = knowledge;
    this.knowledgeVec = knowledgeVec;
    this.jobs = jobs;
    this.pending = pending;
    this.skills = skills;
    this.mcp = mcp;
    this.conversations = conversations;
    this.access = access;
    this.toolSettings = toolSettings;
    this.kbTasks = kbTasks;
    this.bigData = bigData;
    this.usage = usage;
  }

  private key(username: string, channelId: string): string {
    return `${username}::${channelId}`;
  }

  /** 已说过「用平台给的服务地址」的通道（每个通道只说一次，免得每轮收消息都刷一行）。 */
  private readonly baseNoted = new Set<string>();

  /**
   * 取登录会话，并顺手登记这个账号的业务服务地址（扫码时平台给的 baseurl·2026-09-26）——之后调接口按口令找地址，调用处不必层层传。
   * 没记下过地址的老登录照旧用默认地址；想用上平台给的地址，重新扫码登录一次即可。
   */
  private liveSession(username: string, channelId: string): Record<string, string> | undefined {
    const s = this.store.getSession(username, channelId);
    if (!s?.token) return s;
    rememberIlinkBase(s.token, s.baseUrl, s.baseChecked === '1');
    const base = ilinkBaseFor(s.token);
    if (base !== ILINK_BASE && !this.baseNoted.has(channelId)) {
      this.baseNoted.add(channelId);
      log.info(`微信通道用平台给这个账号的服务地址：${new URL(base).host}（${channelId.slice(0, 8)}…）`);
    }
    return s;
  }

  /**
   * 记住该通道「最近聊天对象」（供「发我微信」/网页输入框主动推送）。除内存外**持久化到加密会话**——
   * 用户 2026-06-12 报：后端一重启，内存里的目标就没了，「发我微信」回「还没确定发给谁」。
   * ctxToken 属凭据，只存进 Vault 加密的 session（绝不落明文 channel-messages）。仅在 from/ctxToken 变化时落盘，省写。
   */
  private rememberPeer(username: string, channelId: string, from: string, ctxToken: string): void {
    const cur = this.lastPeer.get(channelId);
    this.lastPeer.set(channelId, { from, ctxToken, at: Date.now() });
    if (cur && cur.from === from && cur.ctxToken === ctxToken) return; // 未变 → 不重复落盘
    try {
      const s = this.store.getSession(username, channelId);
      if (s) this.store.setSession(username, channelId, { ...s, lastPeerFrom: from, lastPeerCtx: ctxToken });
    } catch {
      /* 落盘失败不影响收发，下条消息再试 */
    }
  }

  /** 取该通道最近聊天对象：先内存，内存空（如刚重启）则从加密会话恢复并回填内存。 */
  private recallPeer(username: string, channelId: string): { from: string; ctxToken: string; at: number } | undefined {
    const m = this.lastPeer.get(channelId);
    if (m?.from) return m;
    try {
      const s = this.store.getSession(username, channelId);
      if (s?.lastPeerFrom) {
        const peer = { from: s.lastPeerFrom, ctxToken: s.lastPeerCtx || '', at: 0 };
        this.lastPeer.set(channelId, peer); // 回填内存，后续不必再解密
        return peer;
      }
    } catch {
      /* 读会话失败 → 当作没有 */
    }
    return undefined;
  }

  /**
   * 网页端「发到微信」：把一份产物（图片/文件字节）通过该用户已连接的微信通道，主动推送到「最近和机器人聊天的对象」。
   * ⚠️ 真机不确定点：主动推送复用最近一次的 context_token，微信是否接受 bot 凭历史上下文主动推、待真机验证。
   * 返回 {ok, error?}（error 是给用户看的友好原因）。
   */
  async sendProductToWechat(
    username: string,
    kind: 'image' | 'file',
    buf: Buffer,
    fileName: string,
  ): Promise<{ ok: boolean; error?: string }> {
    let channels: PublicChannel[];
    try {
      channels = this.store.list(username).channels;
    } catch {
      return { ok: false, error: '读取通道失败' };
    }
    const ch = channels.find((c) => c.platform === 'wechat' && c.status === 'connected' && c.enabled);
    if (!ch) return { ok: false, error: '你还没有已连接的微信通道（请先在「外部通道」扫码登录微信）' };
    const session = this.liveSession(username, ch.id);
    if (!session?.token) return { ok: false, error: '微信通道登录已失效，请重新扫码' };
    // 「发我微信」从网页端主动推送到微信：发给「最近聊天对端」(=和机器人聊过的本人/客户，已持久化)。
    //  ⚠️ 根因已定（2026-06-12 日志精测 + photon-hq/wechat-ilink-client、openclaw 等多方逆向证实）：
    //     iLink 主动媒体推送有一个**会话窗口**——自"用户最后一次**在微信**给机器人发消息"起算、**约 72 分钟**内可发；
    //     超窗则 context_token 在服务端失效、sendmessage 一律回 ret=-2(errmsg 空)，带/不带 token 都拒。实测两批均极锐利：
    //     ①收到消息 08:25:50 → 媒体发送 09:36(+70min)仍成、09:52(+87min)起失败；②收到 10:45:13 → 11:57(+72min)仍成、
    //     11:58(+73min)起失败；一收到新消息(12:03)立刻又能发。注意：网页端"外部通道"回复**不刷新**此窗口，只有用户在微信
    //     App 里发消息才刷新。协议层**无保活/无主动刷新 token 接口**(已查证)，代码绕不过——这是微信防打扰设计。
    //     窗口内(日常边用边聊几乎总成立)即时直发；超窗则 sendMediaItem 立即失败、上层给诚实提示+即时解法。
    //     filehelper 指向机器人账号自己的助手、用户(另一账号)看不到且 getuploadurl ret=-1，已去掉(没用还污染报错)。
    const peer = this.recallPeer(username, ch.id);
    if (!peer?.from) {
      return {
        ok: false,
        error:
          `微信还没建立会话——发我微信前，请先在微信里给机器人发条消息（发个「在」即可）。文件已存到${alsoAvailableHint()}，也可手动发送。`,
      };
    }
    try {
      const item =
        kind === 'image'
          ? await uploadAndBuildImageItem(session.token, peer.from, buf)
          : await uploadAndBuildFileItem(session.token, peer.from, buf, fileName);
      const ok = await this.sendMediaItem(session.token, peer.from, item, peer.ctxToken || '');
      if (ok) {
        log.info('网页端产物已发到微信（最近聊天对象）');
        return { ok: true };
      }
    } catch (e) {
      log.warn(`网页端发微信异常：${(e as Error).message}`);
    }
    // 实测+多方逆向证实：这里没发成几乎只剩一种因——ret=-2，即微信"主动推送窗口"已关
    //   （约 72 分钟没在微信跟机器人说过话起算；超窗 iLink 一律拒收主动媒体推送）。这是微信防打扰机制、
    //   非登录失效、非文件问题、协议层绕不过。如实说明 + 给即时解法（回一句即重开窗口），不再含糊"正在排查"。
    return {
      ok: false,
      error:
        '这份文件这会儿没发到微信——多半是你近 1 小时没在微信里跟机器人说过话，微信的"防打扰"会暂时挡住主动推送' +
        '（不是登录失效、也不是文件问题）。你在微信随手回一句「在」，我立刻就能把它补发过去。' +
        `文件也已存到${alsoAvailableHint()}，可直接取用。`,
    };
  }

  /**
   * 定时任务产出 → 主动推送到该用户微信的「最近聊天对象」（供调度器把"在微信里建的定时任务"产出发回微信）。
   * ⚠️ 与 sendProductToWechat 同一**会话窗口限制**：仅当用户近 ~70 分钟内在微信里跟机器人说过话才放行
   * （微信防打扰、协议层绕不过）；超窗 sendMessage 回 ret=-2 失败。文本过长分段发。返回 {ok, error?}（error 友好可读，供调度器记进运行摘要）。
   */
  /** 最近一次发文本失败的原因（主动推送失败时按它说实话·2026-09-27）。 */
  private lastSendFail: WechatSendFail = '';

  async pushScheduledText(username: string, text: string): Promise<{ ok: boolean; error?: string }> {
    // 纯文本＝无产物的主动推：与「文本 + 产物」同一条通路（同一逻辑只留一处），避免通道解析/发送/超窗判定重复两份。
    return this.pushScheduledProducts(username, text);
  }

  /**
   * 定时任务产出 → 主动推送 **文本 + 产物**（海报/文档/音视频…）到该用户微信「最近聊天对象」（与飞书/企微对齐·同一逻辑只留一处）。
   * ⚠️ 与 sendProductToWechat 同一**会话窗口限制**：仅当用户近 ~70 分钟内在微信里跟机器人说过话才放行（微信防打扰、协议层绕不过）。
   * 先发文本（同时探"主动推送窗口"是否还开着）——发不出去即窗口已关，**不再尝试产物**、直接返回失败让调度器把文本+产物一起排队补发；
   * 文本发成了（窗口开）才交付产物。返回 {ok, error?}（error 友好可读，供调度器记进运行摘要）。
   */
  async pushScheduledProducts(
    username: string,
    text: string,
    products?: ChannelProducts,
  ): Promise<{ ok: boolean; error?: string }> {
    const body = (text || '').trim();
    const hasProd = hasChannelProducts(products);
    if (!body && !hasProd) return { ok: false, error: '无内容可发送' };
    const t = this.resolveWechatPush(username);
    if ('error' in t) return { ok: false, error: t.error };
    const { channelId, token, from, ctxToken } = t;
    try {
      if (body) {
        for (const chunk of chunkText(body, 1800)) {
          const ok = await this.sendMessage(token, from, chunk, ctxToken);
          if (!ok) return { ok: false, error: wechatPushFailText(this.lastSendFail) }; // 按这次真实的失败原因说（原先一律说成防打扰窗口）
        }
        try {
          this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'out', text: body, ts: Date.now() });
        } catch {
          /* 落记录失败不影响投递 */
        }
      }
      // 窗口已开（文本发成了 / 或本就只发产物）→ 交付产物（sendProducts 内部逐个独立容错 + 双端落网页记录）。
      if (hasProd && products) {
        await this.sendProducts(username, channelId, token, from, ctxToken, products.files || [], products.images || []);
      }
      log.info(`定时任务产出已推送到微信：${username}`);
      return { ok: true };
    } catch (e) {
      log.warn(`定时任务发微信异常：${(e as Error).message}`);
      return { ok: false, error: '推送微信时出错：' + (e as Error).message };
    }
  }

  /**
   * 解析该用户一条「已连接·已启用」的个人微信通道 + 登录 token + 最近会话对象（定时主动推 / 产物补发共用·同一逻辑只留一处）。
   * 未连接 / 未登录 / 无会话 → 返回友好 error（供调度器如实记进运行摘要，绝不假装已发）。
   */
  private resolveWechatPush(
    username: string,
  ): { channelId: string; token: string; from: string; ctxToken: string } | { error: string } {
    let channels: PublicChannel[];
    try {
      channels = this.store.list(username).channels;
    } catch {
      return { error: '读取通道失败' };
    }
    const ch = channels.find((c) => c.platform === 'wechat' && c.status === 'connected' && c.enabled);
    if (!ch) return { error: '没有已连接的个人微信通道' };
    const session = this.liveSession(username, ch.id);
    if (!session?.token) return { error: '微信通道登录已失效，请重新扫码' };
    const peer = this.recallPeer(username, ch.id);
    if (!peer?.from) return { error: '微信还没建立会话（需先在微信里给机器人发条消息）' };
    return { channelId: ch.id, token: session.token, from: peer.from, ctxToken: peer.ctxToken || '' };
  }

  /**
   * 网页端「外部通道」输入框（用户）：在网页上对某通道输入一条 → 记一条网页输入(direction 'in'、fromName「网页」) →
   * 后台跑引擎生成回复 → 回复同步发到「最近聊天的微信用户」+ 落 'out' 记录（网页端靠实时刷新即时看到），
   * 即「网页端 + 微信端同步输出」。校验后即返回；引擎生成在后台异步进行、不阻塞 HTTP（长任务也不卡请求）。
   */
  async replyFromWeb(
    username: string,
    channelId: string,
    text: string,
    attachments?: ChannelAttachments,
    minimal?: boolean,
    skillIds?: string[],
  ): Promise<{ ok: boolean; error?: string }> {
    const body = (text || '').trim();
    if (!body) return { ok: false, error: '消息不能为空' };
    const ch = this.store.get(username, channelId);
    if (!ch || ch.platform !== 'wechat') return { ok: false, error: '通道不存在' };
    const session = this.liveSession(username, channelId);
    if (!session?.token) return { ok: false, error: '微信通道未登录或登录已失效，请重新扫码' };
    const peer = this.recallPeer(username, channelId);
    if (!peer?.from) {
      return { ok: false, error: '还没有微信用户和机器人聊过——先让对方在微信里发条消息，我才能把回复同步到微信' };
    }
    const providers = buildProviders(this.modelStore, username);
    if (!providers.length) return { ok: false, error: '还没配置可用模型，请先在「模型」里配置' };
    // 先落一条网页输入（立即可在「对话记录」看到；fromName 标「网页」以区别于微信用户）。
    //   ★有附件时正文补一句如实标注（微信端只收文字·看图在 OwlAgent 窗口；引擎侧附件照常全量收到）。
    const hasAtt = !!(attachments?.images?.length || attachments?.files?.length);
    this.logMessage(username, channelId, 'in', hasAtt
      ? `${body}\n（附件：${[...(attachments!.images || []).map(() => '图片'), ...(attachments!.files || []).map((f) => f.name || '文档')].join('、')}）`
      : body, '网页');
    // 后台异步生成并交付（先把提问回显到微信 → 发回复到微信 + 落 'out' 记录）；不 await，网页端靠实时刷新看回复。
    //   echoInput=true：网页端来源，先把这条提问也发到微信，让微信用户「先看到问题、再看到回复」。
    void this.generateAndReply(
      username,
      channelId,
      session.token,
      peer.from,
      peer.ctxToken,
      body,
      true,
      attachments,
      minimal,
      skillIds,
    ).catch((e) => log.warn(`网页端外部通道发送处理失败：${(e as Error).message}`));
    return { ok: true };
  }

  /** ★重新生成 / 编辑并重发（2026-08-28·与主对话右键同款·口径同官方网关 rerunFromWebGateway）：
   *  重新生成＝从指定 out（缺省＝最后一条）起截断、取截断后最后一条用户输入重跑；
   *  编辑重发＝从指定 in 起截断、落改写后的新 in（保留来源标识）、再重跑。
   *  echoInput=false：问题已在记录/微信里见过，重跑不再重发一遍问题。 */
  async rerunFromWeb(
    username: string,
    channelId: string,
    opts: { truncateFrom?: string; newText?: string; fromName?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    const ch = this.store.get(username, channelId);
    if (!ch || ch.platform !== 'wechat') return { ok: false, error: '通道不存在' };
    const session = this.liveSession(username, channelId);
    if (!session?.token) return { ok: false, error: '微信通道未登录或登录已失效，请重新扫码' };
    const peer = this.recallPeer(username, channelId);
    if (!peer?.from) return { ok: false, error: '还没有微信用户和机器人聊过——先让对方在微信里发条消息，我才能把回复同步到微信' };
    const providers = buildProviders(this.modelStore, username);
    if (!providers.length) return { ok: false, error: '还没配置可用模型，请先在「模型」里配置' };
    // 1) 截断（给了起点从它起整段截；没给→截掉末尾 out＝重新生成最后一条回复）。
    if (opts.truncateFrom) {
      this.messages.truncateFrom(username, channelId, opts.truncateFrom);
    } else {
      const arr = this.messages.list(username, channelId);
      const last = arr[arr.length - 1];
      if (last && last.direction === 'out') this.messages.truncateFrom(username, channelId, last.id);
    }
    // 2) 重跑文本：编辑重发落新 in（保留来源标识）；重新生成取最后一条用户输入。
    let body: string;
    if (opts.newText !== undefined) {
      body = opts.newText.trim();
      if (!body) return { ok: false, error: '消息不能为空' };
      this.logMessage(username, channelId, 'in', body, opts.fromName);
    } else {
      const lastIn = this.messages.lastIn(username, channelId);
      if (!lastIn || !lastIn.text.trim()) return { ok: false, error: '没有可重新生成的输入' };
      body = lastIn.text;
    }
    // 3) 后台重跑（不 await：网页靠实时刷新看回复）。
    void this.generateAndReply(username, channelId, session.token, peer.from, peer.ctxToken, body, false)
      .catch((e) => log.warn(`网页端外部通道重跑处理失败：${(e as Error).message}`));
    return { ok: true };
  }

  /**
   * 扫描所有已连接的 wechat 通道，启动尚未运行的循环；停掉已不满足条件的循环。
   * T131：入参是**工作区键**（默认角色＝账号名、其余＝r:<id>），与三家官方网关同口径由 channelsStore.allKeys() 给全——
   * 此前只喂账号名，非默认角色下扫码登录的微信通道不在 wanted 集合里，下一轮就被当成「不再需要」掐掉（登录不到一分钟掉线）。
   * 本类其余方法形参仍叫 username 属命名遗留：查的一直是 channels 库的 users 键（＝工作区键），语义一致。
   */
  syncAll(workspaceKeys: string[]): void {
    if (this.stopped) return;
    const wanted = new Set<string>();
    for (const username of workspaceKeys) {
      let channels: PublicChannel[];
      try {
        channels = this.store.list(username).channels;
      } catch {
        continue;
      }
      for (const c of channels) {
        if (c.platform === 'wechat' && c.status === 'connected' && c.enabled) {
          wanted.add(this.key(username, c.id));
          this.startLoop(username, c.id);
        }
      }
    }
    // 停掉不再需要的循环（通道被停用/删除/断连）。
    for (const k of [...this.loops.keys()]) {
      if (!wanted.has(k)) {
        const ctx = this.loops.get(k);
        ctx?.controller.abort();
        this.loops.delete(k);
        log.info(`微信通道循环已停止：${k.split('::')[0]}/${ctx?.channelId.slice(0, 8)}…`);
      }
    }
  }

  /** 启动单个通道的轮询循环（已在跑则忽略）。供登录成功后即时拉起。 */
  startLoop(username: string, channelId: string): void {
    if (this.stopped) return;
    const k = this.key(username, channelId);
    if (this.loops.has(k)) return;
    const controller = new AbortController();
    const ctx: LoopCtx = { username, channelId, controller, connectedAt: Date.now() };
    this.loops.set(k, ctx);
    log.info(`微信通道循环已启动：${username}/${channelId.slice(0, 8)}…`);
    void this.runLoop(ctx);
  }

  /** 停止单个通道循环（通道停用/删除时调）。 */
  stopLoop(username: string, channelId: string): void {
    const k = this.key(username, channelId);
    const ctx = this.loops.get(k);
    if (!ctx) return;
    ctx.controller.abort();
    this.loops.delete(k);
    log.info(`微信通道循环已停止：${username}/${channelId.slice(0, 8)}…`);
  }

  // —— 网关管理「库存状态 vs 真在线」实时探针（OA-20260819-03）：只报本进程真实在跑的轮询循环，绝不拿库存记录冒充。 ——
  /** 真在线：该通道的收发轮询循环就在本进程跑着。 */
  isLive(username: string, channelId: string): boolean {
    return this.loops.has(this.key(username, channelId));
  }
  /** 正在连：轮询循环刚拉起、还没有任何一轮成功轮询回来。 */
  isAttempting(username: string, channelId: string): boolean {
    const c = this.loops.get(this.key(username, channelId));
    return !!c && !c.lastHeartbeat;
  }
  /** 循环拉起时间（仅在跑时有真值，没有就不给）。 */
  connectedAt(username: string, channelId: string): number | undefined {
    return this.loops.get(this.key(username, channelId))?.connectedAt;
  }
  /** 最近一轮成功轮询的时间（仅在跑且有成功轮询时有真值）。 */
  lastHeartbeat(username: string, channelId: string): number | undefined {
    return this.loops.get(this.key(username, channelId))?.lastHeartbeat;
  }

  /** 全部停止（关停时调）。 */
  stop(): void {
    this.stopped = true;
    for (const ctx of this.loops.values()) ctx.controller.abort();
    this.loops.clear();
  }

  private aborted(ctx: LoopCtx): boolean {
    return ctx.controller.signal.aborted || this.stopped;
  }

  private async sleep(ms: number, ctx: LoopCtx): Promise<void> {
    await sleepAbortable(ms, ctx.controller.signal);
  }

  /** 是否已处理过（message_id 或内容指纹），并登记。5 分钟内有效。 */
  private isDuplicate(keyStr: string): boolean {
    const now = Date.now();
    // 顺手清理过期项，避免无界增长。
    if (this.seen.size > 2000) {
      for (const [k, ts] of this.seen) if (now - ts > 300_000) this.seen.delete(k);
    }
    const prev = this.seen.get(keyStr);
    if (prev && now - prev < 300_000) return true;
    this.seen.set(keyStr, now);
    return false;
  }

  private async runLoop(ctx: LoopCtx): Promise<void> {
    const { username, channelId } = ctx;
    let cursor = '';
    let failures = 0;
    // ★Y-06③：token 疑似失效已告警的总线钥匙（跨轮记）——恢复时把告警收掉；不持久=每轮重复告警全靠 fp 去重兜着。
    let tokenAlertKey: string | null = null;
    // ★持续失败降噪（2026-08-30 真机日志审计：代理未开/断网时段每 ~2s 一条、历史累计 1416 条同质 WARN）：
    //   首条必记（排障入口），之后每 20 条记 1 条（带累计数），恢复成功时再记一条「已恢复」——
    //   信息不丢、日志不再被刷屏；重试/退避行为一字不变（绝不为降噪弱化韧性）。
    //   2026-09-18：这两个计数原先声明在循环**里面**、每一轮都被清零——「每 20 条记一条」从没生效（一夜刷了 2700 行·
    //   条条「累计1次」）、「已恢复」也从没记上过。挪到循环外面，跨轮累计。
    let loggedFailures = 0;
    let hadFailures = false;

    while (!this.aborted(ctx)) {
      // 每轮重新取 session：通道可能被重登/删除。
      const session = this.liveSession(username, channelId);
      const token = session?.token;
      if (!token) {
        // 没 token 说明未登录/已被清，结束本循环（由 syncAll 兜底重启）。
        log.warn(`微信通道无可用 token，循环退出：${username}/${channelId.slice(0, 8)}…`);
        this.loops.delete(this.key(username, channelId));
        return;
      }

      let resp: GetUpdatesResp | undefined;
      try {
        resp = await this.getUpdates(token, cursor, ctx);
      } catch (e) {
        if (this.aborted(ctx)) break;
        failures++;
        loggedFailures++;
        // 不打印 token；只记错误信息。
        if (loggedFailures === 1 || loggedFailures % 20 === 0) {
          // 真原因（证书 / 加密握手 / 断网 / 超时…）藏在 cause 里——一并记下，不再只有一句「fetch failed」
          log.warn(`getUpdates 出错(${failures}/${MAX_FAILURES}·累计${loggedFailures}次)：${netErrorDetail(e) || (e as Error).message}${loggedFailures > 1 ? '（持续失败中·每20次记一条；多为代理未开/断网，恢复后自动继续）' : ''}`);
        }
        hadFailures = true;
        await this.sleep(failures >= MAX_FAILURES ? BACKOFF_DELAY_MS : RETRY_DELAY_MS, ctx);
        if (failures >= MAX_FAILURES) failures = 0;
        continue;
      }
      failures = 0;
      if (hadFailures) {
        log.info(`getUpdates 已恢复（此前累计失败 ${loggedFailures} 次后自愈）`);
        hadFailures = false;
        loggedFailures = 0;
      }
      if (this.aborted(ctx)) break;

      // 出错码（鉴权失效等）：退避后重试；token 失效会一直空轮询，由用户重新扫码恢复。
      if (resp && typeof resp.ret === 'number' && resp.ret !== 0) {
        // 鉴权类错误码额外给出「需重新扫码」的明确提示，便于排障。
        const authLike = this.looksLikeAuthError(resp.ret, resp.errcode, resp.errmsg);
        if (authLike) {
          log.warn(
            `微信 token 疑似失效（getUpdates ret=${resp.ret} errcode=${resp.errcode ?? '-'} errmsg=${resp.errmsg || ''}）` +
              `——需到「外部通道」重新扫码登录：${username}/${channelId.slice(0, 8)}…`,
          );
          // ★Y-06③（2026-09-12）：接系统告警总线——原先只写日志，通道死透期间面板绿着、没人告诉您。
          //   fp 去重（总线同一指纹不重复推）；恢复（ret=0）时由下方清掉。
          const key = `wechat:token:${username}:${channelId.slice(0, 8)}`;
          alerts.raise(
            key,
            'warn',
            `⚠️ 微信通道疑似登录失效（${username}）：消息拉取一直被服务端拒绝，消息收不到。请到「外部通道」重新扫码登录，扫完自动恢复。`,
            { fp: 'token-dead' },
          );
          tokenAlertKey = key;
        } else {
          log.warn(`getUpdates 返回 ret=${resp.ret} errmsg=${resp.errmsg || ''}，退避重试`);
        }
        await this.sleep(BACKOFF_DELAY_MS, ctx);
        continue;
      }

      // ★Y-06②（2026-09-12）：心跳挪到「返回码真成功」之后——原先在 ret 检查**之前**就刷，
      //   鉴权死掉的空轮询也把心跳刷得锃亮，面板看着「已连接」其实通道早死了（假绿根因之一）。
      ctx.lastHeartbeat = Date.now(); // 一轮**真成功**（ret=0）的轮询＝收发循环的"心跳"（网关管理真在线探针用）
      if (tokenAlertKey) {
        alerts.clear(tokenAlertKey); // 真成功了一轮＝登录态恢复，把「疑似失效」告警收掉
        tokenAlertKey = null;
      }

      // 透传游标。
      if (typeof resp?.get_updates_buf === 'string' && resp.get_updates_buf) {
        cursor = resp.get_updates_buf;
      }

      const msgs = resp?.msgs || [];
      // 只在「本轮确有消息」时打点，避免空闲长轮询每 ~35s 刷一条「0 条」灌满日志。
      if (msgs.length > 0) {
        log.info(`微信本轮收到 ${msgs.length} 条消息：${username}/${channelId.slice(0, 8)}…`);
      }
      for (const msg of msgs) {
        if (this.aborted(ctx)) break;
        // ★IM 喊停（2026-08-29·对齐主对话停止键）：生成中发「停止/停/stop」→ 轮询口即时中止当前生成
        //   （不进 handleMessage——否则要等当前生成跑完才轮到）；收尾由被中止那条自己发「（已停止生成）」。
        //   T54：整块收口 gateway-common.tryStopCommand（四网关同源·个人微信无即时应答形态）。
        const stopTxt = extractText(msg).trim();
        if (tryStopCommand({ text: stopTxt, workspaceKey: username, channelId, label: '微信', log })) continue;
        // ★图文配对（2026-08-31·与企微/钉钉/飞书同款）：文字带附件指代→等附件 20s、附件到→等文字 4s，
        //   凑齐 mergeWechatBatch 拼成「指令+附件」一条进引擎；无指代纯文字零延迟照旧直接进队列。
        {
          const cueText = extractText(msg).trim();
          const hasAtt = (msg.item_list || []).some((it) => it.image_item || it.file_item || it.video_item || it.voice_item);
          const batchKey = gatewayConnKey(username, channelId);
          if (!hasAtt && !hasAttachmentCue(cueText)) {
            void this.queue.run(batchKey, () => this.handleMessage(username, channelId, token, msg))
              .catch((e) => log.warn(`微信处理消息失败：${(e as Error).message}`));
          } else if (hasAtt) {
            this.batcher.ingestAttachment(batchKey, { username, channelId, token, msg });
          } else {
            this.batcher.ingestText(batchKey, { username, channelId, token, msg });
            // ★等待回执（2026-08-31·同上）：附件上传途中先让用户知道在等，不再无声
            const fromUser = String(msg.from_user_id || '').trim();
            if (fromUser) {
              void this.sendMessage(token, fromUser, '🖼 收到，正在等您的图片/文件传过来…', String(msg.context_token || ''))
                .catch(() => { /* 回执失败不影响等待 */ });
            }
          }
        }
      }
    }
  }

  private async getUpdates(token: string, cursor: string, ctx: LoopCtx): Promise<GetUpdatesResp> {
    // 用通道自身 AbortController + 35s 超时双保险；超时属正常→当空结果。
    const timeout = AbortSignal.timeout(LONG_POLL_MS);
    const signal = AbortSignal.any([ctx.controller.signal, timeout]);
    try {
      const res = await fetch(`${ilinkBaseFor(token)}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: ilinkHeaders(token),
        body: JSON.stringify({ get_updates_buf: cursor, base_info: baseInfo() }),
        signal,
      });
      if (!res.ok) {
        // HTTP 401/403 ＝ token 被服务端直接拒绝：明确提示需重新扫码（仍按错误抛出，交由上层退避重试）。
        if (res.status === 401 || res.status === 403) {
          log.warn(
            `微信 token 已失效（getUpdates HTTP ${res.status}）——需到「外部通道」重新扫码登录：` +
              `${ctx.username}/${ctx.channelId.slice(0, 8)}…`,
          );
        }
        throw new Error(`HTTP ${res.status}`);
      }
      return (await res.json()) as GetUpdatesResp;
    } catch (e) {
      // 长轮询超时（TimeoutError）属正常：返回空结果、保持原游标继续。
      if (timeout.aborted) return { msgs: [], get_updates_buf: cursor };
      throw e;
    }
  }

  private async handleMessage(username: string, channelId: string, token: string, msg: IlinkMsg): Promise<void> {
    const from = String(msg.from_user_id || '').trim();
    const to = String(msg.to_user_id || '').trim();
    if (!from) return;

    // —— 防回环：机器人自己发出的消息 from===to（均为 `@im.bot`），或 from 以 @im.bot 结尾，一律跳过。 ——
    if (from === to || from.endsWith(BOT_SUFFIX)) return;

    // 文本项(text_item) + 语音项(voice_item.text，微信内置语音转文字)合并取正文；图片/文件等其它类型 v1 暂不处理。
    const text = extractText(msg);
    const mid = String(msg.message_id || '').trim();
    const ctxToken = String(msg.context_token || '').trim();

    // 访问闸（§五 配对/审批·安全先行）：未授权发信人**不驱动引擎、不记为最近聊天对象、不触发补发、不落记录**。
    //   ——必须放在 rememberPeer 与「补发 drain」之前：否则会把主人的定时早报/网页「发到微信」漏发给陌生人（把陌生人误记成推送对象），
    //   这正是「防白嫖额度」外更要命的「防泄露主人产出」。默认全放行、零回归；仅当拥有者把此「角色+微信」切到 allowlist 才生效。
    const gate = gateInbound(this.access, username, 'wechat', from, { textPreview: text });
    if (!gate.allowed) {
      log.info(`微信拦下未授权发信人（访问闸 allowlist）：${username}/${this.safeId(from)}`);
      if (gate.notifyStranger) {
        try {
          await this.sendMessage(token, from, GATE_NOTICE, ctxToken);
        } catch {
          /* 一次性礼貌提示发送失败忽略 */
        }
      }
      return;
    }

    // 记录该通道「最近聊天对象」——供网页端「发到微信」主动推送时用作 to_user_id + 回带 context_token。
    if (ctxToken) this.rememberPeer(username, channelId, from, ctxToken);

    // 补发（用户每日早报稳投）：用户一来消息→微信"主动推送窗口"随之打开→把之前因超窗排队的定时任务产出，
    //   **用这条新消息的会话凭据补发**（必达）。drain 取出即清空，重复消息不会重发。
    //   T54：消费骨架收口 gateway-drain.drainPendingDeliveries；微信口径＝it.text 原样落 out 记录（id 用短十六进制）+ 补发产物直推记送达。
    if (this.pending && this.pending.has(username, 'wechat')) {
      await drainPendingDeliveries(this.pending, username, 'wechat', '微信', log, {
        media: this.media,
        chunkMax: 1800,
        compose: composePendingItem,
        sendChunk: async (chunk) => {
          await this.sendMessage(token, from, chunk, ctxToken);
        },
        recordOut: (it) => {
          try {
            this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'out', text: it.text, ts: Date.now() });
          } catch {
            /* 落记录失败不影响 */
          }
        },
        pushProducts: async (qp) => {
          await this.sendProducts(username, channelId, token, from, ctxToken, qp.files, qp.images);
          log.info(`微信补发产物到手机：${qp.images.length} 图 ${qp.files.length} 文件`);
        },
        // T141：旧份被折叠/过期归档时，往来源任务补记一条运行笔记（不计运行次数），面板上看得见它去哪了。
        noteJobRun: (it, note) => {
          if (!it.jobId) return;
          try { this.jobs?.noteRun(username, it.jobId, { at: Date.now(), status: 'ok', summary: note }); } catch { /* 补记失败不影响补发 */ }
        },
      });
    }

    if (!text) {
      // ★来图识别（2026-08-29·type=2 图片消息→字段探取→下载→base64 进引擎识图）：
      //   ilink 协议无官方文档→探取 url/thumb_url/任意 http 值；探到直链→fetch 下载→识图回应。
      //   探不到→字段校准日志（真机发一张即校准）+ 如实回复不装懂。
      if (hasImage(msg) && !(mid && this.isDuplicate(`mid:${channelId}:${mid}`))) {
        const imgUrl = extractImageUrl(msg);
        const rawItem = (msg.item_list || []).find((it) => it.type === 2 || it.image_item);
        const keys = rawItem?.image_item ? Object.keys(rawItem.image_item).join(',') : '(无 image_item)';
        if (imgUrl) {
          try {
            const resp = await fetch(imgUrl, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死轮询循环
            if (resp.ok) {
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length >= 64 && buf.length < 12 * 1024 * 1024) {
                // ★严格魔数校验（同企微·不认的格式不进引擎）
                const mime = sniffImageMime(buf);
                if (!mime) {
                  log.info(`微信图片下载后魔数校验失败：前12字节=[${buf.subarray(0, 12).toString('hex')}] 长度=${buf.length}`);
                }
                log.info(`微信来图：下载成功 ${buf.length} bytes (${mime})，进引擎识图`);
                const text2 = '（我发来一张图片，请看图后回应）';
                const image = `data:${mime};base64,${buf.toString('base64')}`;
                // 落 in 记录（含图片卡·网页端看得到对方发了什么图）
                let imgUrl2: string | undefined;
                try { imgUrl2 = this.media?.save(username, buf.toString('base64'), mime || 'image/png'); } catch { /* 落盘失败不影响识图 */ }
                this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'in', text: text2, ts: Date.now(), ...(imgUrl2 ? { kind: 'image' as const, url: imgUrl2, mime } : {}) });
                // 调引擎生成（带附件）
                await this.generateAndReply(username, channelId, token, from, ctxToken, text2, false, { images: [image] });
                return;
              }
            }
          } catch (e) {
            log.warn(`微信来图下载失败：${(e as Error).message}`);
          }
        }
        log.info(`微信来图未探到直链（字段校准）：imageKeys=[${keys}] topKeys=[${(msg.item_list || []).map((it) => Object.keys(it).join('/')).join(' ')}]`);
        await this.sendMessage(token, from, '收到您的图片～我这边看图的能力还在升级中，麻烦先打字描述一下您想问的，我看到文字马上处理～', ctxToken);
        return;
      }
      // ★来文件（type=4·文件消息→字段探取→下载→引擎读·2026-08-29）
      if (hasFile(msg) && !(mid && this.isDuplicate(`mid:${channelId}:${mid}`))) {
        const rawItem = (msg.item_list || []).find((it) => it.type === 4 || it.file_item);
        const f = rawItem?.file_item || {};
        const fUrl: string | undefined = ([f.url, f.thumb_url].find((v) => typeof v === 'string' && v.startsWith('http'))
          || Object.values(f).find((v) => typeof v === 'string' && v.startsWith('http') && (v.includes('file') || v.includes('download')))) as string | undefined;
        const fName = typeof f.file_name === 'string' ? f.file_name : typeof f.name === 'string' ? f.name : '文件';
        if (fUrl) {
          try {
            const resp = await fetch(fUrl, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死轮询循环
            if (resp.ok) {
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length >= 16 && buf.length < 60 * 1024 * 1024) { // 60MB＝与主对话附件上限一致（前端 MAX_FILE_MB·铁律0 不弱化）
                const ext = (fName.split('.').pop() || 'bin').toLowerCase();
                const mime = ext === 'pdf' ? 'application/pdf' : ext === 'docx' || ext === 'doc' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : ext === 'xlsx' || ext === 'xls' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/octet-stream';
                // ★文件格式的图片→走识图路径
                const imgExts2 = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
                if (imgExts2.includes(ext)) {
                  const imgMime2 = sniffImageMime(buf);
                  if (imgMime2) {
                    log.info(`微信来文件（图片格式 ${ext}）：${buf.length} bytes，走识图路径`);
                    const textImg = '（我发来一张图片，请看图后回应）';
                    let imgUrl3: string | undefined;
                    try { imgUrl3 = this.media?.save(username, buf.toString('base64'), imgMime2); } catch { /* */ }
                    this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'in', text: textImg, ts: Date.now(), ...(imgUrl3 ? { kind: 'image' as const, url: imgUrl3, mime: imgMime2 } : {}) });
                    await this.generateAndReply(username, channelId, token, from, ctxToken, textImg, false, { images: [`data:${imgMime2};base64,${buf.toString('base64')}`] });
                    return;
                  }
                }
                log.info(`微信来文件：下载成功 ${buf.length} bytes (${fName})，进引擎读取`);
                const text3 = `（我发来一份文件「${fName}」，请读后回应）`;
                let fUrl2: string | undefined;
                try { fUrl2 = this.media?.saveFileB64(username, buf.toString('base64'), ext.replace(/[^a-z0-9]/g, '') || 'bin', mime, fName); } catch { /* 落盘失败不影响 */ }
                this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'in', text: text3, ts: Date.now(), ...(fUrl2 ? { kind: 'file' as const, url: fUrl2, fileName: fName, mime } : {}) });
                await this.generateAndReply(username, channelId, token, from, ctxToken, text3, false, { files: [{ name: fName, mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }] });
                return;
              }
            }
          } catch (e) {
            log.warn(`微信文件下载失败：${(e as Error).message}`);
          }
        }
        const keys = rawItem?.file_item ? Object.keys(rawItem.file_item).join(',') : '(无 file_item)';
        log.info(`微信来文件未探到直链（字段校准）：fileKeys=[${keys}] topKeys=[${(msg.item_list || []).map((it) => Object.keys(it).join('/')).join(' ')}]`);
        await this.sendMessage(token, from, '收到您的文件～我这边读文件的能力还在升级中，麻烦先打字告诉我文件里的关键内容，我来帮您分析处理～', ctxToken);
        return;
      }
      // ★来视频（type=5·2026-08-29 第十三轮·对齐企微六类）：探直链→下载→按真实字节嗅探格式→
      //   dataUrl 进引擎（引擎本地 ASR 抽音轨转写·真能「听懂」）+落媒体库；探不到→校准日志+如实回。
      if (hasVideo(msg) && !(mid && this.isDuplicate(`mid:${channelId}:${mid}`))) {
        const vUrl = extractVideoUrl(msg);
        const rawV = (msg.item_list || []).find((it) => it.type === 5 || it.video_item);
        const vKeys = rawV?.video_item ? Object.keys(rawV.video_item).join(',') : '(无 video_item)';
        if (vUrl) {
          try {
            const resp = await fetch(vUrl, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死轮询循环
            if (resp.ok) {
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length >= 16 && buf.length < 100 * 1024 * 1024) { // 100MB 与企微视频口径一致
                const sniffed = sniffIncomingFile(buf); // 按真实字节认格式（mp4 等·绝不硬猜）
                log.info(`微信来视频嗅探：${sniffed.name}（${buf.length} bytes），进引擎读取`);
                const textV = '（我发来一段视频，请读后回应）';
                let vUrl2: string | undefined;
                try { vUrl2 = this.media?.saveFileB64(username, buf.toString('base64'), sniffed.ext, sniffed.mime, sniffed.name); } catch { /* 落盘失败不影响 */ }
                this.messages.append(username, channelId, { id: randomBytes(8).toString('hex'), direction: 'in', text: textV, ts: Date.now(), ...(vUrl2 ? { kind: 'file' as const, url: vUrl2, fileName: sniffed.name, mime: sniffed.mime } : {}) });
                await this.generateAndReply(username, channelId, token, from, ctxToken, textV, false, { files: [{ name: sniffed.name, mime: sniffed.mime, dataUrl: `data:${sniffed.mime};base64,${buf.toString('base64')}` }] });
                return;
              }
            }
          } catch (e) {
            log.warn(`微信视频下载失败：${(e as Error).message}`);
          }
        }
        log.info(`微信来视频未探到直链（字段校准）：videoKeys=[${vKeys}] topKeys=[${(msg.item_list || []).map((it) => Object.keys(it).join('/')).join(' ')}]`);
        await this.sendMessage(token, from, '收到您的视频～我这边读视频的能力还在升级中，麻烦先打字告诉我视频里的关键内容，我来帮您处理～', ctxToken);
        return;
      }
      // 语音但微信未转出文字：友好提示而非静默跳过（体验第一）。mid 去重避免重复提示。
      if (hasVoice(msg) && !(mid && this.isDuplicate(`mid:${channelId}:${mid}`))) {
        log.info(`微信收到语音但无转写文本 from=${this.safeId(from)}，回提示改用文字`);
        await this.sendMessage(
          token,
          from,
          '这条语音没识别出文字，麻烦您打字发我，或长按语音选「转文字」后再发一遍～',
          ctxToken,
        );
      }
      return;
    }

    // 去重：message_id 优先，内容指纹兜底。
    if (mid && this.isDuplicate(`mid:${channelId}:${mid}`)) return;
    if (this.isDuplicate(`txt:${channelId}:${from}:${text}`)) return;

    log.info(
      `微信收到消息 from=${this.safeId(from)} 文本长度=${text.length} 内容前${20}字「${this.preview(text)}」`,
    );

    // —— 任务A：落盘这条收到的消息（只存文本，绝不存 token/上下文）——
    this.logMessage(username, channelId, 'in', text, this.safeId(from));

    // —— 重发上次产物（用户：不重跑、直接把上次那个文件再发一遍）——命中重发意图就从对话记录取最近产物直接重发、不调引擎。
    if (RESEND_RE.test(text) && (await this.tryResendLastProduct(username, channelId, token, from, ctxToken))) {
      return;
    }

    // —— 调引擎生成回复 ——
    const providers = buildProviders(this.modelStore, username);
    if (!providers.length) {
      log.warn(`用户 ${username} 未配置可用模型，无法回复微信消息`);
      return;
    }

    // —— 任务B：即时回执——确认要调引擎前先发一句「收到」，让慢任务用户立刻知道在处理。
    //     回执失败只 log、不阻断主流程（体验第一，但不让回执故障拖垮收发）。
    await this.sendReceipt(username, channelId, token, from, ctxToken);

    // 生成回复并交付（与网页端「外部通道」输入框 replyFromWeb 共用同一核心，保证两端行为完全一致）。
    await this.generateAndReply(username, channelId, token, from, ctxToken, text);
  }

  /**
   * 生成回复并交付（两条入口共用，保证行为一致）：
   *  ① 微信收到用户消息（handleMessage）；② 网页端「外部通道」输入框（replyFromWeb）。
   * 打字指示 → 注入(角色/记忆/多轮上下文/imageGen/微信场景说明) → 调引擎(含长任务分阶段进度提醒、绝不超时杀) →
   * 发正文(markdownToPlain 去记号纯文本、按需分段)+ 落 Markdown 原文记录 → 发产物(图片/文件)。
   */
  private async generateAndReply(
    username: string,
    channelId: string,
    token: string,
    from: string,
    ctxToken: string,
    text: string,
    echoInput = false,
    attachments?: ChannelAttachments,
    minimal?: boolean,
    skillIds?: string[],
  ): Promise<void> {
    // 网页端「外部通道」输入框来源（echoInput）：把这条提问作为「引用」并进 AI 回复的**同一条**消息
    //   （见下方发正文处，带「你的提问」前缀）。**不再单独发一条提问气泡**——否则机器人连发两条、在微信端
    //   看着像「自问自答」（用户反馈）。注：微信按发送者身份决定左右，机器人发出的内容只能落在对端左侧，
    //   无法显示在用户右侧（那需用户本人微信账号发送），故采用「引用并入回复」这一可行最优解。
    // —— 任务C：调引擎前打「正在输入…」指示（全程容错，失败只 warn 跳过、不影响收发）。
    await this.setTyping(token, from, ctxToken, 1);

    log.info(`微信→引擎：开始为 from=${this.safeId(from)} 生成回复`);
    // —— 长任务进度提醒（用户：复杂任务跑一两小时也别掐，分阶段发微信、让我知道在干活）——
    //   引擎 status 阶段事件 → 节流发微信(每≥3 分钟一条、含已用分钟)；太久无 status → 每~4 分钟发一条「还在处理…」心跳。
    //   绝不超时杀任务（只要引擎在产出/进程没挂，就一直等它干完）。进度提醒只发微信、不落对话记录（不污染记录）。
    const startedAt = Date.now();
    let lastProgressAt = startedAt; // 头 180s 不发（即时回执刚发过）
    const pushProgress = (body: string): void => {
      const mins = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
      void this.sendMessage(token, from, `⏳ ${body}（已 ${mins} 分钟）`, ctxToken).catch(() => {});
    };
    const onProgress = (statusText: string): void => {
      if (Date.now() - lastProgressAt < 180_000) return; // 节流：3 分钟最多一条阶段进度（降低长任务累积、避免触发微信连发限流）
      lastProgressAt = Date.now();
      pushProgress(statusText.replace(/\s+/g, ' ').trim().slice(0, 40));
    };
    const heartbeat = setInterval(() => {
      if (Date.now() - lastProgressAt < 240_000) return; // 最近发过进度就不重复刷
      lastProgressAt = Date.now();
      pushProgress('还在处理中，请稍候');
    }, 240_000);

    // ★T54（2026-09-03）：上下文装配/引擎调用/事件回写族全部并入公共核心 gateway-reply.generateGatewayReply——
    //   消除与官方网关（企微/钉钉/飞书）的整条平行旧实现（此前能力各漂各的、改一处漏一处）。微信随迁移**补齐**
    //   公共核心已进化出的能力：三路并行提速（记忆/知识/技能判定）、依据来源（mem/kb/skill 来源随 envelope 落库、
    //   网页端「凭什么这么说」看得见）、极简模式跳过自动加注、近图回挂（追问「刚才那张图第三行」看得见）、
    //   AI 产出图回挂（「改刚生成的那张」开箱即得）、网页输入附件音视频转写、通道用量记账。
    //   微信特有口径全部保留：无人值守耐心档、在本通道建的定时任务产出去向「个人微信」、温和致歉（不外泄错误
    //   原文）、「正在输入」指示、上面这套微信节奏的进度提醒、按发信人归因的多好友不串台（公共核心同款）。
    let r: GatewayReplyResult;
    try {
      r = await generateGatewayReply(this.replyStores(), username, channelId, text, WECHAT_SCENE, onProgress, '个人微信', attachments, minimal, skillIds);
    } finally {
      clearInterval(heartbeat); // 引擎返回（成功/失败）即停心跳
      clearLiveSession(username, channelId); // 公共核心自建 feeder——成败都把直播会话收掉（防悬挂）
    }
    // 自我进化（与网页端一致）：把引擎本轮要记的长期记忆/用户画像落库（单源在 gateway-reply.persistGatewayMemory）。
    await persistGatewayMemory(this.memory, username, { memories: r.memories, profile: r.profile, forgets: r.forgets });

    const reply = r.text || '';
    const error = r.error;
    const files = r.files; // 视频产物已由公共核心折叠成 .mp4 文件（与官方网关同款口径）
    const images = r.images || [];
    const replyEnvelope = envelopeOf(r); // ★过程可见：随主回复落库

    // —— 任务C：引擎已返回，取消「正在输入」指示（再发正文）。
    await this.setTyping(token, from, ctxToken, 2);

    const out = (reply || '').trim();
    const hasProducts = files.length > 0 || images.length > 0;
    if (!out && !hasProducts) {
      if (r.confirmRecalledDelivery) {
        r.confirmRecalledDelivery();
        return;
      }
      // 绝不静默（对齐钉钉/飞书/企微三官方网关 + #313「绝不静默」红线）：引擎出错且没产出任何正文/产物时，之前只 log.warn 就 return——
      //   好友（尤其在上面收到过「⏳ 还在处理中，请稍候」心跳后）会永久卡着等一个永不到来的回复，与那句"请稍候"的承诺自相矛盾。
      // 但这是用户**本人的个人微信**、对面是真实好友/客户：只发一句温和、非技术的致歉收尾（wechatEngineFailureReply 刻意不带错误原文），
      //   与既有产物发送失败时的 fallbackText 温和口径一致，把对话闭环、不让人干等；真实错误原因仍留服务端日志供排查（与改前一致）。
      //   fallbackText 内部会把这句致歉同时落进网页「对话记录」，用户本人也看得到"这条没答上"。
      log.warn(`引擎未产出回复（error=${error || '空'}），改发温和致歉收尾（不外泄错误原文）`);
      await this.fallbackText(username, channelId, token, from, ctxToken, wechatEngineFailureReply(error));
      return;
    }

    let textConfirmed = !out;
    // —— 先发正文（按需分段）。正文必须先成功发出，产物发送绝不影响它。 ——
    if (out) {
      log.info(
        `引擎已回复 from=${this.safeId(from)} 回复长度=${out.length} 前${20}字「${this.preview(out)}」` +
          `（耗时 ${Date.now() - startedAt}ms，文件 ${files.length} 张图 ${images.length}）`,
      );
      // 微信端发去 Markdown 记号的纯文本（像真人聊天、复制不带井号/星号/反引号/竖线等）；
      // 对话记录另落 Markdown 原文，供网页端像主对话一样渲染展示。
      // 网页端来源（echoInput）：把这条提问作为「你的提问」引用前缀并进同一条回复，让微信端看到「问了什么」，
      //   又不产生「机器人连发两条＝自问自答」的观感（用户反馈）。问题过长则截断。
      const quotedPrefix = echoInput ? `你的提问：${this.briefQuestion(text)}\n\n` : '';
      const plain = quotedPrefix + markdownToPlain(out);
      const chunks = chunkText(plain, MAX_CHUNK);
      let sentCount = 0;
      for (const chunk of chunks) {
        const ok = await this.sendMessage(token, from, chunk, ctxToken);
        if (!ok) break; // 发送失败就别继续刷后续段，避免乱序/刷屏
        sentCount += 1;
      }
      textConfirmed = chunks.length > 0 && sentCount === chunks.length;
      if (textConfirmed) r.markRecalledTextDelivered?.();
      // 任务A：落盘一条 Markdown 原文（网页端「对话记录」据此渲染，像平时对话）。
      if (sentCount > 0) this.logMessage(username, channelId, 'out', out, undefined, replyEnvelope); // ★过程可见
    }

    // —— 再发产物：先图片、后文件，逐个上传 CDN + 发送。全程容错，任一失败回退文字提示。 ——
    let products: GatewayProductDeliveryResult = { ok: true, confirmed: true, deliveredHashes: [] };
    if (hasProducts) {
      products = await this.sendProducts(username, channelId, token, from, ctxToken, files, images);
    }
    r.markRecalledProductsDelivered?.(products.deliveredHashes);
    if (textConfirmed && products.confirmed) r.confirmRecalledDelivery?.();
  }

  /**
   * 把引擎产物（图片/文件）逐个上传微信 CDN 并发回。
   *
   * 健壮性（CDN 链路真机未验证，重中之重）：
   *  - 每个产物独立 try/catch：任一步失败只 `log.warn` 并回退发一条文字提示，绝不崩溃、绝不影响已发出的正文。
   *  - http url 图片无法走 CDN 上传（需先下载字节，且要过代理、增失败点）——v1 直接回退文字给链接提示。
   *  - 超大文件（>25MB）跳过发送、回退文字。
   *  - token / b64 字节 绝不落日志。
   */
  private async sendProducts(
    username: string,
    channelId: string,
    token: string,
    from: string,
    ctxToken: string,
    files: EngineFile[],
    images: Array<{ b64?: string; mime?: string; url?: string }>,
  ): Promise<GatewayProductDeliveryResult> {
    const deliveredHashes: string[] = [];
    let confirmed = true;
    const delivered = (product: object): void => {
      const hash = deliveryHashOf(product);
      if (hash) deliveredHashes.push(hash);
    };
    // —— 图片 ——
    for (const img of images) {
      // 无论微信发送成败，只要拿到 b64 字节就先落 MediaStore + 记一条带 url 的图片记录，
      // 这样即便微信端显示失败，网页端「对话记录」也能直接看图。T54 收口 gateway-products（四网关同源）。
      recordImageProductToWeb({ media: this.media, messages: this.messages, log, label: '微信' }, username, channelId, img);
      try {
        if (!img.b64) {
          confirmed = false;
          // 生图返回的是 http url（dall-e 的 url 模式）：无字节可上传，回退文字给链接。
          if (img.url) {
            await this.fallbackText(username, channelId, token, from, ctxToken, `图片已生成，链接：${img.url}`);
          }
          continue;
        }
        const buf = this.decodeB64(img.b64);
        if (!buf) {
          confirmed = false;
          await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('image'), this.sendFailEnvelope('图片', '图片内容解不开（不是有效的 base64）'));
          continue;
        }
        const item = await uploadAndBuildImageItem(token, from, buf);
        const fail: { reason?: string } = {};
        const ok = await this.sendMediaItem(token, from, item, ctxToken, fail);
        if (ok) delivered(img);
        else {
          confirmed = false;
          await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('image'), this.sendFailEnvelope('图片', fail.reason || '发送没成功'));
        }
      } catch (e) {
        confirmed = false;
        log.warn(`微信发图失败（已回退文字，不影响正文）：${(e as Error).message}`);
        await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('image'), this.sendFailEnvelope('图片', (e as Error).message));
      }
    }
    // —— 文件 ——
    for (const f of files) {
      const fileName = this.buildFileName(f);
      // 同图片：拿到 b64 就先存盘 + 记一条带 url 的文件记录（网页端可查看/下载）。T54 收口 gateway-products
      // （文件名走公共 fileNameWithExt——非法字符清洗，顺带根治含冒号等字符的文件名在 Windows 存盘必败的暗病）。
      recordFileProductToWeb({ media: this.media, messages: this.messages, log, label: '微信' }, username, channelId, f);
      try {
        if (!f.b64) { confirmed = false; continue; }
        const buf = this.decodeB64(f.b64);
        if (!buf) {
          confirmed = false;
          await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('file', fileName), this.sendFailEnvelope('文件', '文件内容解不开（不是有效的 base64）'));
          continue;
        }
        const item = await uploadAndBuildFileItem(token, from, buf, fileName);
        const fail: { reason?: string } = {};
        const ok = await this.sendMediaItem(token, from, item, ctxToken, fail);
        if (ok) delivered(f);
        else {
          confirmed = false;
          await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('file', fileName), this.sendFailEnvelope('文件', fail.reason || '发送没成功'));
        }
      } catch (e) {
        confirmed = false;
        log.warn(`微信发文件失败（已回退文字，不影响正文）：${(e as Error).message}`);
        await this.fallbackText(username, channelId, token, from, ctxToken, productSendFailText('file', fileName), this.sendFailEnvelope('文件', (e as Error).message));
      }
    }
    return { ok: confirmed, confirmed, deliveredHashes };
  }

  // 产物「落网页记录」半边（存 MediaStore + out 卡片）已收口 gateway-products.ts（recordImageProductToWeb /
  // recordFileProductToWeb·T54 2026-09-03 四网关同源）；本网关只保留发送半边（uploadAndBuild*Item + sendMediaItem）。

  /** 产物发送失败时的统一文字回退：发一条提示并落盘（发不出去也只 warn，不抛）。 */
  private async fallbackText(
    username: string,
    channelId: string,
    token: string,
    from: string,
    ctxToken: string,
    text: string,
    envelope?: ChannelMessage['envelope'], // 卡在哪一步（只挂在网页端这条记录上给主人看，绝不发去微信）
  ): Promise<void> {
    // 若此前产物发送已因 ret=-2（会话窗口关/context_token 过期，见 sendMediaItem 注释）失败，文本回退多半同样发不出
    //   （同一过期 token 几秒内不会复活）；但文本发送很轻、也可能只是瞬时网络抖动，故仍温和重试两次（1.5s 间隔）尽量把
    //   「文件已落盘、请到网页端下载」等关键提示送达（宁可多试，也别让用户一脸懵、以为白做）。
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const ok = await this.sendMessage(token, from, text, ctxToken);
        if (ok) {
          this.logMessage(username, channelId, 'out', text, undefined, envelope);
          return;
        }
      } catch (e) {
        log.warn(`产物回退文字发送异常（第${attempt}次）：${(e as Error).message}`);
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500)); // 仅救瞬时故障；若是会话窗口已关，三次都不会成、随后放弃
    }
    log.warn('产物回退文字三次仍未送达（会话窗口关 或 瞬时故障），已放弃——产物已落盘、可在网页端对话记录下载');
    // 连这句提示也没发出去：网页端照样记下，并写明对面什么都没收到（主人看记录时不会以为对方已经知道了）
    this.logMessage(username, channelId, 'out', text, undefined,
      { ...(envelope || {}), statuses: [...(envelope?.statuses || []), '这句提示也没能发到微信——对面什么都没收到'] });
  }

  /** 产物没发进微信时挂在网页端那条提示上的「卡在哪一步」（只给主人看）。 */
  private sendFailEnvelope(what: string, raw: string): ChannelMessage['envelope'] {
    return { statuses: [`这份${what}没发进微信：${productSendFailReason(raw)}`], rawError: productSendFailRaw(raw) };
  }

  /**
   * 重发上次产物（用户：不重跑、直接把上次那个文件再发一遍）：从对话记录倒序找最近的图片/文件产物，
   * 按其 URL 从 MediaStore 读回字节、重新上传微信 CDN 发送——不重新生成。返回 true 表示已处理（不再调引擎）。
   */
  private async tryResendLastProduct(
    username: string,
    channelId: string,
    token: string,
    from: string,
    ctxToken: string,
  ): Promise<boolean> {
    const all = this.messages.list(username, channelId, 300);
    const last = [...all].reverse().find((m) => (m.kind === 'image' || m.kind === 'file') && !!m.url);
    if (!last || !last.url) {
      await this.sendMessage(token, from, '我没找到最近生成的文件，您说一下要重发哪个、或重新说下需求就好。', ctxToken);
      return true;
    }
    const buf = this.readMediaByUrl(last.url);
    if (!buf) {
      await this.sendMessage(
        token,
        from,
        `上次的${last.kind === 'image' ? '图片' : '文件'}「${last.fileName || ''}」在服务器上没找到了（可能已被清理），需要的话我可以重新生成。`,
        ctxToken,
      );
      return true;
    }
    try {
      const item =
        last.kind === 'image'
          ? await uploadAndBuildImageItem(token, from, buf)
          : await uploadAndBuildFileItem(token, from, buf, last.fileName || '文件');
      const ok = await this.sendMediaItem(token, from, item, ctxToken);
      if (ok) {
        const tip =
          last.kind === 'image' ? '已把上次的图片重新发给您～' : `已把上次的文件「${last.fileName || ''}」重新发给您～`;
        await this.sendMessage(token, from, tip, ctxToken);
        this.logMessage(username, channelId, 'out', tip);
      } else {
        await this.fallbackText(username, channelId, token, from, ctxToken, '上次的文件找到了，但通过微信重发失败，您可以到网页端「外部通道·对话记录」下载。');
      }
    } catch (e) {
      log.warn(`重发上次产物失败：${(e as Error).message}`);
      await this.fallbackText(username, channelId, token, from, ctxToken, '上次的文件重发失败，您可以到网页端「外部通道·对话记录」下载。');
    }
    return true;
  }

  /** 把产物 URL（/api/media/{user}/{cat}/{id}.{ext}）映射回 MediaStore 磁盘文件读出；带防穿越校验，越界/不存在返回 undefined。 */
  private readMediaByUrl(url: string): Buffer | undefined {
    const m = /^\/api\/media\/(.+)$/.exec(url);
    if (!m) return undefined;
    const root = path.resolve(this.media.directory);
    const abs = path.resolve(root, m[1]);
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (!abs.startsWith(rootPrefix)) return undefined; // 防路径穿越
    try {
      const buf = fs.readFileSync(abs);
      return buf.length ? buf : undefined;
    } catch {
      return undefined;
    }
  }

  /** 安全 base64 解码：非法内容返回 undefined（不抛）。 */
  private decodeB64(b64: string): Buffer | undefined {
    try {
      const buf = Buffer.from(b64, 'base64');
      return buf.length > 0 ? buf : undefined;
    } catch {
      return undefined;
    }
  }

  /** 由 file 事件构造微信里显示的附件名：优先 name，缺扩展名时按 ext 补全。 */
  private buildFileName(f: EngineFile): string {
    let name = (f.name || '').trim() || '文件';
    const ext = (f.ext || '').trim().replace(/^\./, '');
    if (ext && !name.toLowerCase().endsWith('.' + ext.toLowerCase())) {
      name = `${name}.${ext}`;
    }
    return name;
  }

  /**
   * 发一条媒体消息（image_item / file_item）；返回是否成功。
   * 与 sendMessage 同构，但 item_list 放媒体项而非 text_item。token/上下文不落日志。
   */
  /** fail：调用方给个空对象就把「没发出去时微信回了什么」写进去（每次调用各一份·并发互不串；只进网页端记录、绝不发给对面）。 */
  private async sendMediaItem(token: string, to: string, item: MediaItem, contextToken: string, fail?: { reason?: string }): Promise<boolean> {
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: `owlagent-wechat-${randomBytes(12).toString('hex')}`,
        message_type: 2,
        message_state: 2,
        item_list: [item],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      base_info: baseInfo(),
    };
    // 重试策略（按已证实的根因定，不再凭"限流"臆测——用户已排除限流）：
    //  • ret=-2 ＝ context_token 过期 / 主动推送会话窗口已关（实测窗口约 72 分钟，自"用户最后一次在微信给机器人发消息"起算；
    //    超窗后 iLink 一律拒收主动媒体推送，errmsg 为空。已由 photon-hq/wechat-ilink-client、openclaw 等多处逆向证实）。
    //    这是**确定性**失败：同一过期 token 几秒内不会复活，重试纯属白等——立即失败、把诚实提示尽快还给用户。
    //  • HTTP 5xx / 网络异常 ＝ **瞬时**故障：温和重试最多 3 次、间隔 1.2s（这类才值得重试）。
    // 诊断：失败时记 to_user_id/ctxToken 长度/完整响应（绝不记 token/ctxToken 值），便于复盘窗口边界。
    const MAX = 3;
    const RETRY_MS = 1200;
    for (let attempt = 1; attempt <= MAX; attempt++) {
      try {
        const res = await fetch(`${ilinkBaseFor(token)}/ilink/bot/sendmessage`, {
          method: 'POST',
          headers: ilinkHeaders(token),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!res.ok) {
          log.warn(`sendMediaItem HTTP ${res.status}（第${attempt}/${MAX}次）`);
          if (fail) fail.reason = `sendmessage HTTP ${res.status}`;
          if (attempt < MAX) {
            await new Promise((r) => setTimeout(r, RETRY_MS));
            continue;
          }
          return false;
        }
        const data = (await res.json()) as Record<string, unknown>;
        const ret = data.ret as number | undefined;
        const errcode = data.errcode as number | undefined;
        if ((ret != null && ret !== 0) || (errcode != null && errcode !== 0)) {
          log.warn(
            `sendMediaItem 失败 type=${item.type} to=${this.safeId(to)} ctxLen=${contextToken.length} ret=${ret} errcode=${errcode} errmsg=${(data.errmsg as string) || ''} resp=${JSON.stringify(data).slice(0, 200)}（第${attempt}/${MAX}次）`,
          );
          if (fail) fail.reason = `ret=${ret} errcode=${errcode} errmsg=${(data.errmsg as string) || ''}`;
          // ret=-2 ＝会话窗口已关/上下文过期：确定性失败，**不重试**（重试只会白等 10 秒还是失败），立即返回让上层给诚实提示。
          if (ret === -2) return false;
          if (attempt < MAX) {
            await new Promise((r) => setTimeout(r, RETRY_MS));
            continue;
          }
          return false;
        }
        log.info(`微信已发送媒体消息 to=${this.safeId(to)} type=${item.type} ctxLen=${contextToken.length}（第${attempt}次成）`);
        return true;
      } catch (e) {
        log.warn(`sendMediaItem 异常（第${attempt}/${MAX}次）：${(e as Error).message}`);
        if (fail) fail.reason = (e as Error).message;
        if (attempt < MAX) {
          await new Promise((r) => setTimeout(r, RETRY_MS));
          continue;
        }
        return false;
      }
    }
    return false;
  }

  /** 任务B：即时回执——发「收到，正在处理…」并落盘；失败只 log、绝不抛出阻断主流程。 */
  private async sendReceipt(
    username: string,
    channelId: string,
    token: string,
    from: string,
    ctxToken: string,
  ): Promise<void> {
    const receipt = '收到，正在处理…';
    try {
      const ok = await this.sendMessage(token, from, receipt, ctxToken);
      if (ok) this.logMessage(username, channelId, 'out', receipt);
    } catch (e) {
      // sendMessage 内部已自吞异常返回 false，这里再兜一层防御，确保回执故障绝不阻断后续引擎调用。
      log.warn(`微信即时回执发送异常（已忽略，不影响主流程）：${(e as Error).message}`);
    }
  }

  /** 任务A：把一条收/发文本写入对话记录存储；落盘失败只 warn，绝不影响收发。 */
  private logMessage(
    username: string,
    channelId: string,
    direction: 'in' | 'out',
    text: string,
    fromName?: string,
    envelope?: ChannelMessage['envelope'], // ★过程可见：out 方向带运行过程包（思考/工具/阶段/技能）
  ): void {
    try {
      this.messages.append(username, channelId, {
        id: randomBytes(8).toString('hex'),
        direction,
        text,
        ts: Date.now(),
        ...(fromName ? { fromName } : {}),
        ...(envelope ? { envelope } : {}),
      });
    } catch (e) {
      log.warn(`对话记录落盘失败（已忽略）：${(e as Error).message}`);
    }
  }

  /** 发一条文本回复；返回是否成功。token/上下文不落日志。 */
  private async sendMessage(token: string, to: string, text: string, contextToken: string): Promise<boolean> {
    this.lastSendFail = '';
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: `owlagent-wechat-${randomBytes(12).toString('hex')}`,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      base_info: baseInfo(),
    };
    try {
      const res = await fetch(`${ilinkBaseFor(token)}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: ilinkHeaders(token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          this.lastSendFail = 'auth';
          log.warn(`微信发送失败：token 已失效（sendMessage HTTP ${res.status}）——需重新扫码登录`);
        } else {
          this.lastSendFail = 'other';
          log.warn(`sendMessage HTTP ${res.status}`);
        }
        return false;
      }
      const data = (await res.json()) as { ret?: number; errcode?: number; errmsg?: string };
      const ret = data.ret;
      const errcode = data.errcode;
      if ((ret != null && ret !== 0) || (errcode != null && errcode !== 0)) {
        this.lastSendFail = wechatSendFailKind(ret, errcode, this.looksLikeAuthError(ret, errcode, data.errmsg));
        if (this.looksLikeAuthError(ret, errcode, data.errmsg)) {
          log.warn(
            `微信发送失败：token 疑似失效（ret=${ret} errcode=${errcode} errmsg=${data.errmsg || ''}）——需重新扫码登录`,
          );
        } else {
          log.warn(`sendMessage 失败 to=${this.safeId(to)} ctxLen=${contextToken.length} ret=${ret} errcode=${errcode} errmsg=${data.errmsg || ''}`);
        }
        return false;
      }
      log.info(`微信已回复 to=${this.safeId(to)} 文本长度=${text.length} ctxLen=${contextToken.length} 前${20}字「${this.preview(text)}」`);
      return true;
    } catch (e) {
      this.lastSendFail = 'network';
      log.warn(`sendMessage 异常：${(e as Error).message}`);
      return false;
    }
  }

  /**
   * 任务C：设置「正在输入…」指示（iLink 两步：getConfig 取 typing_ticket → sendTyping）。
   * status：1=正在输入、2=取消。
   *
   * 全程容错：getConfig / sendTyping 任一失败都只 `log.warn` 跳过，绝不影响收发主流程
   * （typing 仅锦上添花，真机效果待验证）。typing_ticket / token 绝不落日志。
   */
  private async setTyping(token: string, from: string, ctxToken: string, status: 1 | 2): Promise<void> {
    try {
      const ticket = await this.getTypingTicket(token, from, ctxToken);
      if (!ticket) return; // 取不到 ticket 就安静跳过（已在内部 warn）。
      const body = {
        ilink_user_id: from,
        typing_ticket: ticket,
        status,
        base_info: baseInfo(),
      };
      const res = await fetch(`${ilinkBaseFor(token)}/ilink/bot/sendtyping`, {
        method: 'POST',
        headers: ilinkHeaders(token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        log.warn(`sendTyping HTTP ${res.status}（已忽略，不影响收发）`);
        return;
      }
      const data = (await res.json()) as { ret?: number; errmsg?: string };
      if (data.ret != null && data.ret !== 0) {
        log.warn(`sendTyping 返回 ret=${data.ret} errmsg=${data.errmsg || ''}（已忽略）`);
      }
    } catch (e) {
      // typing 是锦上添花：任何异常（超时/网络/解析）都安静跳过，绝不影响收发主流程。
      log.warn(`sendTyping 异常（已忽略，不影响收发）：${(e as Error).message}`);
    }
  }

  /** 任务C 第一步：getConfig 取 typing_ticket（base64 字符串）。失败返回 undefined（容错）。 */
  private async getTypingTicket(token: string, from: string, ctxToken: string): Promise<string | undefined> {
    try {
      const body = {
        ilink_user_id: from,
        context_token: ctxToken,
        base_info: baseInfo(),
      };
      const res = await fetch(`${ilinkBaseFor(token)}/ilink/bot/getconfig`, {
        method: 'POST',
        headers: ilinkHeaders(token),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        log.warn(`getConfig HTTP ${res.status}（typing 已跳过，不影响收发）`);
        return undefined;
      }
      const data = (await res.json()) as { ret?: number; errmsg?: string; typing_ticket?: string };
      if (data.ret != null && data.ret !== 0) {
        log.warn(`getConfig 返回 ret=${data.ret} errmsg=${data.errmsg || ''}（typing 已跳过）`);
        return undefined;
      }
      const ticket = data.typing_ticket;
      // ticket 绝不落日志，只回布尔判断。
      return typeof ticket === 'string' && ticket ? ticket : undefined;
    } catch (e) {
      log.warn(`getConfig 异常（typing 已跳过，不影响收发）：${(e as Error).message}`);
      return undefined;
    }
  }

  /** 用户 id 脱敏（只留首尾，日志不暴露完整微信 id）。 */
  private safeId(id: string): string {
    if (id.length <= 10) return id.slice(0, 2) + '***';
    return id.slice(0, 6) + '…' + id.slice(-6);
  }

  /** 文本预览：截前 n 字、压平换行，供日志看清「收发了啥」而不灌全文。 */
  private preview(text: string, n = 20): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= n ? flat : flat.slice(0, n) + '…';
  }

  /** 网页端提问引用前缀用：折叠空白、截断到 60 字，避免冗长提问喧宾夺主。 */
  private briefQuestion(text: string, n = 60): string {
    const flat = (text || '').replace(/\s+/g, ' ').trim();
    return flat.length <= n ? flat : flat.slice(0, n) + '…';
  }

  /** 粗判一个 ret/errcode/errmsg 是否像「鉴权/登录失效」，用于给出「需重新扫码」的提示。 */
  private looksLikeAuthError(ret?: number, errcode?: number, errmsg?: string): boolean {
    const m = (errmsg || '').toLowerCase();
    // 常见鉴权错误码（401/403/-1xxx 系）+ 文案关键词；宁可多提示一句，也不漏掉「该重扫码」的信号。
    if (ret === 401 || ret === 403 || errcode === 401 || errcode === 403) return true;
    return (
      m.includes('token') ||
      m.includes('auth') ||
      m.includes('login') ||
      m.includes('expire') ||
      m.includes('unauthor') ||
      m.includes('登录') ||
      m.includes('鉴权') ||
      m.includes('失效') ||
      m.includes('过期')
    );
  }
}
