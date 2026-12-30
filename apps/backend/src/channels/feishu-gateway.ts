/**
 * 飞书官方网关（飞书开放平台「长连接」事件订阅，依官方 Node SDK @larksuiteoapi/node-sdk 接入）：
 * 为每个「已配置且启用」的飞书通道用 App ID/Secret 建一条官方长连接（WSClient），
 * 收到机器人消息(im.message.receive_v1) → 复用共享引擎核心(gateway-reply：人设+记忆+知识库+多轮历史，
 * 与网页端/个人微信/企业微信一致) → 经 client.im.message 回发文本；产物(图片/文件)双端交付——既落网页
 * 「外部通道记录」(MediaStore)，又上传飞书发到对话（与个人微信/企微完全一致）。按角色工作区隔离。
 *
 * 选型说明（守净室红线＝不看旧版/只依官方公开资料）：飞书机器人是「企业自建应用」模型，
 * 官方长连接走 protobuf 私有协议、无公开帧规范，裸实现成本极高且不可靠——故采用**飞书官方 Node SDK**
 * （官方公开资料，非旧版代码，符合红线）；且 SDK 仅在飞书通道真正启用时按需 import（懒加载），
 * 不拖慢启动、不污染其它通道。App Secret 只用于建连/换 token，绝不落日志。
 *
 * 真机联调：用户在飞书开放平台建「企业自建应用」→ 开启机器人能力 + 事件订阅(长连接模式) +
 * im:message 读写权限 → 把 App ID / App Secret 填进「外部通道」即自动连。
 *
 * ⚠️ 关于「扫码连接」：个人微信(iLink)、企业微信(ai/qc 快连)有官方「免应用扫码快连」端点、可由本服务端直接驱动；
 * 飞书没有等价的服务端可驱动端点——open.feishu.cn 的扫码页是「飞书开放平台」浏览器 SPA（需登录飞书会话 +
 * 合作方 ISV 模板自动建应用），服务端无法代为扫码。故飞书与钉钉一致：走「建应用→填凭据→长连接」，
 * 一次性配置后即永久免扫码自动连。
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Client as LarkClient, WSClient as LarkWSClient } from '@larksuiteoapi/node-sdk';
import { createLogger } from '../core/logger.js';
import { sdkLogger } from './sdk-logger.js';
import { DEDUP_TTL_MS, type ChannelsStore } from './store.js'; // 网关节奏件归一（2026-08-25）
import type { MediaStore } from '../media/store.js';
import { preprocessMedia } from '../media/media-preprocess.js';
import { ffmpegPath } from '../media/local-multimodal.js';
import { deliveryHashOf, envelopeOf, generateGatewayReply, persistGatewayMemory, replyFromWebGateway, rerunFromWebGateway, type GatewayProductDeliveryResult, type GatewayReplyStores, type ChannelAttachments } from './gateway-reply.js'; // envelopeOf：★过程可见；persistGatewayMemory：记忆回写单源
import { markdownToPlain, chunkText } from './wechat-gateway.js';
import { gateInbound, GATE_NOTICE, type GatewayAccessStore } from './gateway-access.js';
import { MessageBatcher, hasAttachmentCue, mergeFeishuBatch } from './message-batcher.js'; // 图文/文+附件配对合并（2026-08-31·与企微/钉钉同款）
// 定时任务 → 主动推送 文本 + 产物（海报/文档/音视频…）的统一形状（与各网关交互式交付同形·同一逻辑只留一处）。
import { type ChannelProducts, hasChannelProducts, fileNameWithExt, sniffIncomingFile, sniffImageMime } from './channel-products.js';
import { drainPendingDeliveries, composePendingItemWithHint } from './gateway-drain.js';
import { recordImageProductToWeb, recordFileProductToWeb, productSendFailReason, productSendFailRaw } from './gateway-products.js';
import { sendChunkedMarkdownReply } from './gateway-send.js';
import { captureInbound } from './sample-capture.js'; // C25 真样本采集口（默认关·与现有字段名校准日志并存不替换）
import { appendInboundRecord, appendInboundImageCards } from './gateway-inbound.js';
import type { PendingDeliveryStore } from '../jobs/pending-delivery.js'; // 定时产出推送失败「排队+下次说话补发」（2026-08-31·对齐企微/钉钉/个人微信）
import { isDuplicateMessage, gatewayConnKey, createSerialQueue, tryStopCommand, createProgressNotifier, friendlyChannelError, bumpGatewayFailure, clearGatewayFailure, failStreakNote, recoveredNote, OfficialWsGateway, type GatewayConnCtx } from './gateway-common.js';

/** ★飞书文本消息轻量探测（IM 喊停用·只 text 类型）：{ text, chatId }；非 text/坏结构返回 null。纯函数。 */
function feishuPeekTextChat(data: unknown): { text: string; chatId: string } | null {
  try {
    const m = (data as { event?: { message?: { message_type?: string; content?: string; chat_id?: string } } }).event?.message;
    if (!m || m.message_type !== 'text' || !m.chat_id) return null;
    const t = String((JSON.parse(m.content || '{}') as { text?: string }).text || '');
    return t ? { text: t, chatId: m.chat_id } : null;
  } catch {
    return null;
  }
}

const log = createLogger('feishu-gw');
/** 飞书官方组件自带的日志改走统一日志器（一行、带时间、同样的报错 10 分钟只记一次·2026-09-27 本机自检 F-22）。 */
const sdkLog = sdkLogger('feishu-sdk');

/** 飞书单条文本分段上限（远小于平台硬限，纯保险，绝不压缩内容、只分段）。 */
const MAX_CHUNK = 4000;
/** 进度反馈最小间隔（与钉钉/企微对齐，避免刷屏）。 */
const PROGRESS_MIN_INTERVAL_MS = 90_000;
/** 飞书文件上传官方硬限 30MB（超限诚实告知去网页端下载，绝非阉割——文件已全量落网页交付物）。 */
const FEISHU_FILE_MAX = 30 * 1024 * 1024;
/** 连接失败时附给用户的可操作排查清单（首次接入最常漏这几步；体验第一：出错要讲清怎么修，别让用户对着报错发懵）。 */
const FEISHU_CONNECT_HINT =
  '。请依次检查：①飞书开放平台里该应用「事件订阅」接收方式是否选了「长连接」；②「权限管理」是否添加了 im:message；③应用是否已创建版本并发布；④App ID / App Secret 是否填写正确。';
/** 飞书场景说明（叠在角色人设之上，让 AI 知道身处飞书、只回纯文本）。 */
const FEISHU_SCENE =
  '【当前场景】你正在通过飞书和用户对话，用户会收到你回复的文字。请用简洁清晰的纯文本作答（飞书消息按纯文本展示，不要输出 Markdown 记号，也不要输出表格/代码块这类需排版的内容，直接用自然语言）。用户要画图/要图片时，请直接生成真实图片（系统会把图片发进对话给用户），绝不要用文字符号、ASCII、emoji 拼图代替；要文档/PPT/表格时直接生成真实文件交付。';

interface ConnCtx extends GatewayConnCtx {
  ws?: LarkWSClient;
  client?: LarkClient;
  starting: boolean;
  /** 真在线标记（网关管理「库存状态 vs 真在线」如实分层用·OA-20260819-03）：onReady/onReconnected 置真、onReconnecting/onError 置假。 */
  connected?: boolean;
}

/** ★飞书方案选择卡的 interactive content（纯函数·可测）：markdown 问题 + 按钮组（推荐项 primary）+ 文字兜底注记。
 *  按钮 value 带 {plan_task, idx}，点击回调（card.action.trigger）按它找回待决卡。 */
export function buildFeishuPlanCard(
  taskId: string,
  question: string,
  items: Array<{ title: string }>,
  recommended?: number,
): Record<string, unknown> {
  return {
    elements: [
      { tag: 'markdown', content: `**${question}**` },
      {
        tag: 'action',
        actions: items.slice(0, 6).map((it, i) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: (it.title || `方案 ${i + 1}`).slice(0, 20) },
          type: i === recommended ? 'primary' : 'default',
          value: { plan_task: taskId, idx: i },
        })),
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '点按钮选择；按钮没反应就直接回复方案名，一样算数' }] },
    ],
  };
}

/**
 * ★入站事件的「纯」那一截（C25·2026-09-06）：把 im.message.receive_v1 里**无副作用**的字段取值与文本预处理
 * 抽成同文件内的导出纯函数，好让契约测试能对着真样本逐字段断言——此前这几行内联在 handleMessage 的大方法里，
 * 与网络下载交织，一条行为断言都写不了（飞书那 24 处测试引用清一色是源码文本闸，不是行为断言）。
 * **刻意不搬出本文件**：全仓 24 处测试直接 readFileSync('feishu-gateway.ts') 做源码闸，一搬就是 24 处假红。
 * 网络动作（transcribeVoice / fetchImageMessage / fetchPostMessage…）原地不动，行为零变化。
 */
export interface FeishuInbound {
  /** 会话 id（缺它这条事件没法回，直接丢）。 */
  chatId: string;
  /** 消息 id（去重与下载资源都要它；群里偶有缺失，缺了就按正文去重）。 */
  messageId: string;
  /** text / image / audio / file / post / media / … */
  msgType: string;
  /**
   * text 类型＝剥掉群里 @机器人 占位符（@_user_1 / @_all）并把连续空白归一成单空格后的正文；
   * 非 text 类型＝content.text 的预解析（图文配对合并会把指令文字塞在这），两者都已 trim。
   */
  text: string;
}

/** 解析一条飞书入站消息的纯字段（坏 JSON / 缺 chat_id 一律 null，绝不抛）。 */
export function parseFeishuInbound(message: Record<string, unknown> | null | undefined): FeishuInbound | null {
  const m = (message || {}) as Record<string, unknown>;
  const chatId = typeof m.chat_id === 'string' ? m.chat_id : '';
  if (!chatId) return null;
  const messageId = typeof m.message_id === 'string' ? m.message_id : '';
  const msgType = typeof m.message_type === 'string' ? m.message_type : '';
  let text = '';
  try {
    const parsed = JSON.parse(typeof m.content === 'string' ? m.content : '{}') as { text?: unknown };
    text = typeof parsed.text === 'string' ? parsed.text : '';
  } catch {
    text = '';
  }
  // 群里 @机器人 会在正文里留下 @_user_1 / @_all 这类占位符——不剥掉，模型看到的就是一串没有意义的记号。
  text = msgType === 'text'
    ? text.replace(/@_user_\d+/g, '').replace(/@_all/g, '').replace(/\s+/g, ' ').trim()
    : text.trim();
  return { chatId, messageId, msgType, text };
}

/** 富文本（post）的**纯**解析：标题 + 各文字段拼成正文、按序收全部图片 key（下载留在 fetchPostMessage 里，这里一个网络调用都不发）。 */
export function pickFeishuPostSegments(content: unknown): { text: string; imageKeys: string[] } {
  let post: { title?: unknown; content?: unknown } = {};
  try {
    post = JSON.parse(typeof content === 'string' ? content : '{}') as { title?: unknown; content?: unknown };
  } catch {
    post = {};
  }
  const title = typeof post.title === 'string' ? post.title.trim() : '';
  const texts: string[] = title ? [title] : [];
  const imageKeys: string[] = [];
  if (Array.isArray(post.content)) {
    for (const para of post.content as unknown[]) {
      if (!Array.isArray(para)) continue;
      for (const seg of para as unknown[]) {
        if (!seg || typeof seg !== 'object') continue;
        const s = seg as { tag?: unknown; text?: unknown; image_key?: unknown };
        if (s.tag === 'text' && typeof s.text === 'string' && s.text.trim()) texts.push(s.text.trim());
        else if (s.tag === 'img' && typeof s.image_key === 'string' && s.image_key) imageKeys.push(s.image_key);
      }
    }
  }
  // 去群里 @机器人 占位符（与 text 消息同口径）
  const text = texts.join('\n').replace(/@_user_\d+/g, '').replace(/@_all/g, '').replace(/[ \t]+/g, ' ').trim();
  return { text, imageKeys };
}

/** 文件/语音消息的**纯**元信息解析：file_key 与 file_name（坏 JSON → 两者皆空串，绝不抛）。 */
export function pickFeishuFileMeta(content: unknown): { fileKey: string; fileName: string } {
  try {
    const c = JSON.parse(typeof content === 'string' ? content : '{}') as { file_key?: unknown; file_name?: unknown };
    return {
      fileKey: typeof c.file_key === 'string' ? c.file_key : '',
      fileName: typeof c.file_name === 'string' ? c.file_name : '',
    };
  } catch {
    return { fileKey: '', fileName: '' };
  }
}

export class FeishuGateway extends OfficialWsGateway<ConnCtx> {
  /** ★同通道消息串行队列（连发排队·对齐主对话）：见 gateway-common.createSerialQueue。 */
  private queue = createSerialQueue();
  /** ★图文配对聚合器（2026-08-31·与企微/钉钉同款）：文字带附件指代等附件 20s、附件到等文字 4s，凑齐合并一轮。 */
  private readonly batcher = new MessageBatcher<{ ctx: ConnCtx; data: unknown }>((key, items) => {
    const { ctx, data } = mergeFeishuBatch(items);
    if (items.length > 1) log.info(`飞书图文配对合并：${items.length} 条并一轮`);
    void this.queue.run(key, () => this.handleMessage(ctx, data))
      .catch((e) => log.warn(`飞书处理消息失败：${(e as Error).message}`));
  });
  /** 去重：dedup key → 首见时间戳（超 TTL 清理）。 */
  private seen = new Map<string, number>();
  /** 每工作区「最近聊天会话」：workspaceKey → {chatId, at}——供定时任务产出主动推回飞书（飞书可随时主动推、无微信那种窗口限制）。 */
  private lastChat = new Map<string, { chatId: string; at: number }>();
  /** ★待决方案卡（2026-08-31·方案选择卡片化·对齐企微模板卡片）：planTaskId → 卡片上下文。内存态：
   *  重启后旧卡按钮点了没反应——卡片上已带文字兜底（「直接回复方案名」），流程不死。24h TTL 防膨胀。 */
  private pendingCards = new Map<string, { chatId: string; question: string; items: Array<{ title: string }>; at: number }>();

  constructor(
    store: ChannelsStore,
    private readonly reply: GatewayReplyStores,
    private readonly media?: MediaStore,
    private readonly access?: GatewayAccessStore,
    private readonly pending?: PendingDeliveryStore,
  ) {
    super(store, 'feishu', '飞书', log);
  }

  // key 已收口至 gateway-common.ts gatewayConnKey（2026-08-28）；连接生命周期族（syncAll/startLoop/stopLoop/
  // stopByKey/stop/isLive/isAttempting/connectedAt/lastHeartbeat）2026-08-30 起收口在基类 OfficialWsGateway。

  /** 平台差异①（基类钩子）：飞书 ctx——starting 标记（SDK 建连中）。 */
  protected makeCtx(workspaceKey: string, channelId: string): ConnCtx {
    return { workspaceKey, channelId, stopped: false, starting: false };
  }
  /** 平台差异③（基类钩子）：飞书就绪＝官方长连接已就绪（onReady/onReconnected 过）。 */
  protected connReady(c: ConnCtx): boolean {
    return c.connected === true;
  }

  /** 网页端「外部通道」输入框：网页发一条 → 生成回复落 in/out 记录（飞书可随时主动推→同步推回飞书会话）。 */
  replyFromWeb(workspaceKey: string, channelId: string, text: string, attachments?: ChannelAttachments, minimal?: boolean, skillIds?: string[]): { ok: boolean; error?: string } {
    return replyFromWebGateway(this.reply, this.media, workspaceKey, channelId, text, FEISHU_SCENE, '飞书', (t) =>
      this.pushScheduledText(workspaceKey, t), attachments, minimal, skillIds);
  }

  /** ★重新生成/编辑重发（2026-08-28·与主对话右键同款）：截断重跑（飞书可主动推→同步推回会话）。 */
  rerunFromWeb(workspaceKey: string, channelId: string, opts: { truncateFrom?: string; newText?: string; fromName?: string }): { ok: boolean; error?: string } {
    return rerunFromWebGateway(this.reply, this.media, workspaceKey, channelId, FEISHU_SCENE, '飞书', (t) =>
      this.pushScheduledText(workspaceKey, t), opts);
  }

  /**
   * 定时任务产出 → 主动推送到该工作区飞书的「最近会话」（供调度器把"产出去向=飞书"的任务结果发回飞书）。
   * 飞书可随时主动推（无个人微信那种 ~70min 窗口限制），最适合每日早报这类定时投递。文本过长分段发。返回 {ok, error?}（error 友好可读，供调度器记进运行摘要）。
   */
  async pushScheduledText(workspaceKey: string, text: string): Promise<{ ok: boolean; error?: string }> {
    // 纯文本＝无产物的主动推：与「文本 + 产物」同一条通路（同一逻辑只留一处），避免会话解析/发送重复两份。
    return this.pushScheduledProducts(workspaceKey, text);
  }

  /**
   * 定时任务产出 → 主动推送 **文本 + 产物**（海报/文档/音视频…）到该工作区飞书「最近会话」（与个人微信/企微对齐·同一逻辑只留一处）。
   * 先发文本、再逐个交付产物（deliverProducts：双端落网页「外部通道记录」+ 上传飞书发到对话）；无产物时即纯文本推送。
   * 飞书可随时主动推（无个人微信 ~70min 窗口限制）。返回 {ok, error?}（error 友好可读，供调度器记进运行摘要）。
   */
  async pushScheduledProducts(
    workspaceKey: string,
    text: string,
    products?: ChannelProducts,
  ): Promise<{ ok: boolean; error?: string }> {
    const body = (text || '').trim();
    const hasProd = hasChannelProducts(products);
    if (!body && !hasProd) return { ok: false, error: '无内容可发送' };
    const t = this.resolvePushTarget(workspaceKey);
    if ('error' in t) return { ok: false, error: t.error };
    const { ctx, chatId, client } = t;
    try {
      if (body) {
        for (const chunk of chunkText(body, MAX_CHUNK)) {
          await this.sendText(client, chatId, chunk);
        }
        try {
          this.reply.messages.append(workspaceKey, ctx.channelId, {
            id: randomUUID(),
            direction: 'out',
            text: body,
            ts: Date.now(),
          });
        } catch {
          /* 落记录失败不影响投递 */
        }
      }
      // 产物：逐个交付（每份独立 try/catch，任一失败不连累其它产物与已发文本）。
      if (hasProd && products) {
        await this.deliverProducts(ctx, chatId, products.images || [], products.files || []);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: '飞书推送失败：' + (e as Error).message + '。结果已存「定时任务」面板。' };
    }
  }

  /**
   * 解析该工作区一条在连的飞书会话 + 目标 chatId（定时主动推 / 产物补发共用·同一逻辑只留一处）。
   * 目标会话：内存优先（本次运行内最新）、否则取持久化的最近会话（跨重启不丢）。未连接 / 无会话 → 返回友好 error。
   */
  private resolvePushTarget(
    workspaceKey: string,
  ): { ctx: ConnCtx; chatId: string; client: LarkClient } | { error: string } {
    for (const c of this.conns.values()) {
      if (c.workspaceKey === workspaceKey && c.client && !c.stopped) {
        const chatId = this.lastChat.get(workspaceKey)?.chatId || this.store.getLastPeer(workspaceKey, c.channelId);
        if (!chatId) {
          return { error: '飞书还没建立会话——先在飞书里给机器人发条消息，之后定时产出就会自动推来。结果也在「定时任务」面板。' };
        }
        return { ctx: c, chatId, client: c.client };
      }
    }
    return { error: '飞书通道未连接（请确认飞书通道已启用并连接）。结果已存「定时任务」面板。' };
  }

  protected async connect(ctx: ConnCtx): Promise<void> {
    if (ctx.stopped || this.stopped || ctx.starting) return;
    ctx.starting = true;
    try {
      const creds = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
      const appId = creds?.appId;
      const appSecret = creds?.appSecret;
      if (!appId || !appSecret) {
        this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '缺少 App ID / App Secret，请在「外部通道」填写');
        this.conns.delete(gatewayConnKey(ctx.workspaceKey, ctx.channelId));
        return;
      }
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connecting');
      // 懒加载官方 SDK：仅当飞书通道真正启用时才加载，不拖慢启动、不污染其它通道。
      let Lark: any;
      try {
        const sdk = await import('@larksuiteoapi/node-sdk');
        Lark = (sdk as { default?: unknown }).default ?? sdk;
      } catch (e) {
        this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '加载飞书 SDK 失败：' + (e as Error).message);
        this.conns.delete(gatewayConnKey(ctx.workspaceKey, ctx.channelId));
        return;
      }
      const client: LarkClient = new Lark.Client({ appId, appSecret, logger: sdkLog });
      const ws: LarkWSClient = new Lark.WSClient({
        appId,
        appSecret,
        loggerLevel: Lark.LoggerLevel?.error,
        logger: sdkLog,
        autoReconnect: true,
        onReady: () => {
          if (ctx.stopped) return;
          ctx.connected = true;
          ctx.connectedAt = Date.now();
          ctx.lastHeartbeat = ctx.connectedAt; // 长连接就绪即第一声"活着"
          this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connected');
          log.info(`飞书通道已连接：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…${recoveredNote(clearGatewayFailure(ctx))}`);
        },
        onReconnecting: () => {
          ctx.connected = false;
          if (!ctx.stopped) this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connecting');
        },
        onReconnected: () => {
          if (ctx.stopped) return;
          ctx.connected = true;
          ctx.connectedAt = Date.now();
          ctx.lastHeartbeat = ctx.connectedAt;
          this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connected');
          const back = clearGatewayFailure(ctx);
          if (back > 0) log.info(`飞书通道已重连${recoveredNote(back)}：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…`);
        },
        onError: (err: Error) => {
          ctx.connected = false;
          if (!ctx.stopped) {
            this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', (err?.message || '飞书连接出错') + FEISHU_CONNECT_HINT);
          }
          // 降噪（2026-09-19·三家同一口径）：首条必记、之后每 20 次记一条；连上时记一句「此前连续失败 N 次后自愈」
          const f = bumpGatewayFailure(ctx, this.failLogEvery);
          if (f.log) log.warn(`飞书通道连接出错：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}… ${err?.message || ''}${failStreakNote(f.streak, this.failLogEvery)}`);
        },
      });
      // X-02：重连进来时旧 socket 还挂着就先干净关掉再换新——直接覆盖等于旧 socket 的监听器永挂
      // （句柄开合竞态正是 0xC0000409 高发面；飞书 SDK 虽自管重连，但本函数被重调时仍会整个换新）。
      if (ctx.ws) { try { ctx.ws.close(); } catch { /* 已关 */ } ctx.ws = undefined; }
      ctx.client = client;
      ctx.ws = ws;
      const eventDispatcher = new Lark.EventDispatcher({ logger: sdkLog }).register({
        // 收用户消息：不阻塞 WS 事件泵——引擎慢任务后台跑（与钉钉「即时应答、异步处理」同理）。
        'im.message.receive_v1': (data: unknown) => {
          // C25 真样本采集口：**默认关**（没设 OWLAGENT_CHANNEL_SAMPLE_DIR 就一个字节都不写）。
          // ★挂在分发口最前面（2026-09-06 返工）：原先挂在 handleMessage 里，喊停消息（下面就 return 了）
          //   与图文配对合并前的原帧都采不到；这里采到的是**未经任何加工的那条 message**，与 fixtures 里的形态逐字同构。
          captureInbound('feishu', (data as { message?: unknown } | null)?.message ?? data, 'message');
          // ★IM 喊停（生成中发「停止/停/stop」→ 分发口即时中止·绕过排队）：飞书文本消息 content 是 JSON——
          //   轻量探文本与 chat_id（只 text 类型·不碰其它类型的重活）。T54：整块收口 gateway-common.tryStopCommand。
          const stopPeek = feishuPeekTextChat(data);
          if (stopPeek && tryStopCommand({ text: stopPeek.text, workspaceKey: ctx.workspaceKey, channelId: ctx.channelId, label: '飞书', log,
            ack: () => { if (ctx.client) void this.sendText(ctx.client, stopPeek.chatId, '✋ 收到，正在停止…').catch(() => { /* */ }); },
          })) return;
          // ★串行排队（2026-08-29·对齐主对话）：同通道连发按到达顺序逐条处理（不再并发跑多个引擎·回复不乱序）。
          // ★图文配对（2026-08-31）：文字带附件指代→等附件；附件→等文字；凑齐合并一轮。无指代纯文字零延迟照旧。
          {
            const m = (data || {}) as { message?: { message_type?: string; content?: unknown } };
            const msgType = m.message?.message_type || '';
            let cueText = '';
            if (msgType === 'text') {
              try { cueText = String((JSON.parse(typeof m.message?.content === 'string' ? m.message.content : '{}') as { text?: unknown }).text || ''); } catch { cueText = ''; }
            }
            const isAttachmentMsg = ['image', 'file', 'audio', 'post', 'media'].includes(msgType);
            const batchKey = gatewayConnKey(ctx.workspaceKey, ctx.channelId);
            if (!isAttachmentMsg && !hasAttachmentCue(cueText)) {
              void this.queue.run(batchKey, () => this.handleMessage(ctx, data))
                .catch((e) => log.warn(`飞书处理消息失败：${(e as Error).message}`));
            } else if (isAttachmentMsg) {
              this.batcher.ingestAttachment(batchKey, { ctx, data });
            } else {
              this.batcher.ingestText(batchKey, { ctx, data });
              // ★等待回执（2026-08-31·同上）
              const chatId = typeof (m.message as { chat_id?: unknown } | undefined)?.chat_id === 'string' ? (m.message as { chat_id: string }).chat_id : '';
              if (ctx.client && chatId) void this.sendText(ctx.client, chatId, '🖼 收到，正在等您的图片/文件传过来…').catch(() => { /* 回执失败不影响等待 */ });
            }
          }
          return undefined;
        },
        // ★方案卡按钮回调（2026-08-31·card.action.trigger）：需开发者后台「事件订阅」加订该事件类型才收得到——
        //   没订阅时按钮点了静默，但卡片上带文字兜底（直接回复方案名照样选），流程绝不死。
        'card.action.trigger': (data: unknown) => {
          // C25 真样本采集口（同上·默认关）：方案卡点击是本卡最看重的两条闭环之一，
          // 此前这条路径一条样本都采不到——用户按验收单点完卡片会得到「点了但没样本」。
          captureInbound('feishu', data, 'card');
          void this.onCardAction(ctx, data).catch((e) => log.warn(`飞书卡片回调处理失败：${(e as Error).message}`));
          return undefined;
        },
      });
      await ws.start({ eventDispatcher });
    } catch (e) {
      if (!ctx.stopped) {
        this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '建立飞书长连接失败：' + (e as Error).message + FEISHU_CONNECT_HINT);
      }
      const f = bumpGatewayFailure(ctx, this.failLogEvery);
      if (f.log) log.warn(`飞书建连失败：${(e as Error).message}${failStreakNote(f.streak, this.failLogEvery)}`);
    } finally {
      ctx.starting = false;
    }
  }

  // isDuplicate 已收口至 gateway-common.ts（2026-08-28·共享版逐字对齐）

  private async handleMessage(ctx: ConnCtx, data: unknown): Promise<void> {
    if (ctx.stopped) return;
    ctx.lastHeartbeat = Date.now(); // 收到事件＝长连接活着的证据
    const ev = (data || {}) as { message?: Record<string, unknown> };
    const message = ev.message;
    const client = ctx.client;
    if (!message || !client) return;
    // （采样口已上移到事件分发口——同一逻辑只留一处真源，这里不再重复采，否则合并批次会落两条半重复样本）
    // 纯字段取值 + 文本预处理收口到同文件的 parseFeishuInbound（可离线逐字段断言）；网络动作仍在本方法里。
    // ★图文配对预解析（2026-08-31）：合并批次把指令文字塞在 content.text（附件形态不变）——非 text 类型先取它，
    //   后续图片/文件/语音分支一律**附加**在其后（指令在前·附件说明在后，单附件时与原行为一致）。
    const inb = parseFeishuInbound(message);
    if (!inb) return; // 缺 chat_id：这条事件没法回，丢
    const { chatId, messageId, msgType } = inb;
    // 记最近会话（供定时任务产出主动推回飞书）：内存 + 持久化（跨重启不丢，保证 8 点定时投递不因半夜重启而失效）。
    this.lastChat.set(ctx.workspaceKey, { chatId, at: Date.now() });
    try {
      this.store.setLastPeer(ctx.workspaceKey, ctx.channelId, chatId);
    } catch {
      /* 持久化失败不影响收发 */
    }
    // 先按 message_id 去重（飞书事件可能重投）——放在转写等昂贵处理之前，避免重复转写/重复回复。
    if (messageId && isDuplicateMessage(this.seen, `mid:${ctx.channelId}:${messageId}`, DEDUP_TTL_MS)) return;

    let text = msgType === 'text' ? '' : inb.text;
    let viaVoice = false;
    let inboundImage = ''; // ★来图识别（2026-08-29）：飞书用户发的图（dataUrl·随附件进引擎识图+落媒体库）
    let extraImages: string[] = []; // ★多图（富文本 post 可含多张·2026-08-29 第十三轮）：第 2 张起在这里
    let inboundFile: { name: string; mime: string; dataUrl: string } | null = null; // ★来文件（2026-08-29 第十一轮）：随附件进引擎（引擎 enrich 自动抽字）+落媒体库
    if (msgType === 'text') {
      // 正文已由 parseFeishuInbound 解析并剥掉群里 @机器人 的占位符（@_user_1 / @_all）、空白归一。
      text = inb.text;
      if (!text) return;
      if (!messageId && isDuplicateMessage(this.seen, `txt:${ctx.channelId}:${chatId}:${text}`, DEDUP_TTL_MS)) return;
    } else if (msgType === 'audio') {
      // 语音消息（对齐个人微信/企微的语音体验）：先即时回执「收到语音，正在转文字…」，再下载语音 → 本地 ASR 转写。
      viaVoice = true;
      void this.sendText(client, chatId, '🎧 收到语音，正在转文字…').catch(() => {});
      const tr = await this.transcribeVoice(client, messageId, message.content);
      if (!tr) {
        // 转写失败/没听清 → 友好兜底，绝不静默（体验第一，与微信"没识别出文字"提示一致）。
        await this.sendText(client, chatId, '这条语音我没能听清，麻烦您再说一遍，或直接打字发我～').catch(() => {});
        return;
      }
      text = text ? `${text}\n${tr}` : tr; // 附加式（合并批次：指令在前·转写在后·2026-08-31）
      log.info(`飞书语音转写成功 chat=${chatId.slice(0, 8)}… 文本长度=${text.length}`);
    } else if (msgType === 'image') {
      // ★来图识别（2026-08-29·与主对话上传图片同款）：下载图片 → base64 随附件进引擎识图；
      //   图落媒体库进网页记录（对方发什么图，网页端「外部通道记录」也看得见）。取不到如实回、绝不静默。
      const img = await this.fetchImageMessage(client, messageId, message.content);
      if (!img) {
        await this.sendText(client, chatId, '这张图我没能取到，麻烦重新发一次～').catch(() => {});
        return;
      }
      inboundImage = img;
      text = text ? text + '\n（另发来一张图片，请看图后回应）' : '（我发来一张图片，请看图后回应）'; // 附加式（2026-08-31）
      void this.sendText(client, chatId, '🖼 收到图片，正在看…').catch(() => {});
    } else if (msgType === 'file') {
      // ★来文件（2026-08-29 第十一轮·与主对话上传文档同款）：下载（file_key·type=file）→ dataUrl 随附件进引擎
      //   （引擎 enrich_attachments_in_messages 进主循环前就地抽字——PDF/Word/Excel 等全支持）；文件落媒体库进网页记录。
      const f = await this.fetchFileMessage(client, messageId, message.content);
      if (!f) {
        await this.sendText(client, chatId, '这份文件我没能取到，麻烦重新发一次～').catch(() => {});
        return;
      }
      inboundFile = f;
      text = text ? text + `\n（另发来一份文件「${f.name}」，请读后回应）` : `（我发来一份文件「${f.name}」，请读后回应）`; // 附加式（2026-08-31）
      void this.sendText(client, chatId, '📄 收到文件，正在读…').catch(() => {});
    } else if (msgType === 'post') {
      // ★富文本（post·图文混排·2026-08-29 第十三轮·对齐企微 mixed）：文字段进正文、**全部**图片段逐张下载识图。
      //   解析不出（空富文本/坏 JSON）→ 如实回，绝不静默。
      const p = await this.fetchPostMessage(client, messageId, message.content);
      if (!p) {
        await this.sendText(client, chatId, '这条富文本我没能解析出来，麻烦用纯文字+图片分开发我～').catch(() => {});
        return;
      }
      if (p.images.length) {
        inboundImage = p.images[0];
        extraImages = p.images.slice(1);
        const note = p.text
          ? p.text + `\n（另发来${p.images.length > 1 ? p.images.length + ' 张图片' : '一张图片'}，请看图后回应）`
          : `（我发来${p.images.length > 1 ? p.images.length + ' 张图片' : '一张图片'}，请看图后回应）`;
        text = text ? `${text}\n${note}` : note; // 附加式（合并批次指令在前·2026-08-31）
        void this.sendText(client, chatId, '🖼 收到图片，正在看…').catch(() => {});
      } else {
        text = text ? `${text}\n${p.text}` : p.text; // 附加式（2026-08-31）
      }
      if (!text) return; // 纯图已在上面设 text；这里到不了
    } else if (msgType === 'media') {
      // ★富媒体视频（media·2026-08-29 第十三轮·对齐企微 video）：content{file_key,image_key} → 下载视频字节 →
      //   按真实字节嗅探格式（mp4）→ dataUrl 进引擎（引擎本地 ASR 抽音轨转写·真能「听懂」）+落媒体库。
      const v = await this.fetchMediaFile(client, messageId, message.content);
      if (!v) {
        await this.sendText(client, chatId, '这段视频我没能取到，麻烦重新发一次～').catch(() => {});
        return;
      }
      inboundFile = v;
      text = text ? text + '\n（另发来一段视频，请读后回应）' : '（我发来一段视频，请读后回应）'; // 附加式（2026-08-31）
      void this.sendText(client, chatId, '🎬 收到视频，正在读…').catch(() => {});
    } else {
      // 其它类型暂不解析 → 友好告知能处理什么，绝不静默丢弃（这正是用户反馈的"发了没反应"）。
      await this.sendText(
        client,
        chatId,
        '我暂时能处理文字、语音、图片、文件、富文本和视频消息～文件请发 PDF/Word/Excel 等常见格式。',
      ).catch(() => {});
      return;
    }

    // 访问闸（§五 配对/审批·安全先行）：未授权发信人**不驱动引擎、不落记录、不回执**（防白嫖额度）。
    // 默认全放行、零回归；仅当拥有者把此「角色+飞书」切到 allowlist 才生效。飞书发信人身份取 open_id（拿不到退回会话 id）。
    const sender = (ev as { sender?: { sender_id?: { open_id?: string; union_id?: string; user_id?: string } } }).sender;
    const senderId = sender?.sender_id?.open_id || sender?.sender_id?.union_id || sender?.sender_id?.user_id || chatId;
    const gate = gateInbound(this.access, ctx.workspaceKey, 'feishu', senderId, { textPreview: text });
    if (!gate.allowed) {
      log.info(`飞书拦下未授权发信人（访问闸 allowlist）：${ctx.workspaceKey}/${String(senderId).slice(0, 6)}…`);
      if (gate.notifyStranger) void this.sendText(client, chatId, GATE_NOTICE).catch(() => {});
      return;
    }

    log.info(`飞书收到消息 chat=${chatId.slice(0, 8)}… 类型=${msgType} 文本长度=${text.length}${inboundImage ? '（含图）' : ''}`);
    // ★来图：落媒体库 → in 记录带图片卡（网页端「外部通道记录」直接看到对方发的图）。
    let inboundImageUrl: string | undefined;
    if (inboundImage && this.media) {
      try {
        inboundImageUrl = this.media.save(ctx.workspaceKey, inboundImage.split(',')[1] || '', 'image/png');
      } catch {
        /* 落盘失败不影响引擎识图（base64 已在手）·只是网页记录看不到这张图 */
      }
    }
    // ★来文件：落媒体库 → in 记录带文件卡（网页端可看可下载）。
    let inboundFileUrl: string | undefined;
    if (inboundFile && this.media) {
      try {
        const ext = (inboundFile.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
        inboundFileUrl = this.media.saveFileB64(ctx.workspaceKey, inboundFile.dataUrl.split(',')[1] || '', ext, inboundFile.mime, inboundFile.name);
      } catch {
        /* 落盘失败不影响引擎读文件（dataUrl 已在手）·只是网页记录少了这张卡 */
      }
    }
    // in 记录装配（主记录 + 多图各一张卡）。T54：收口 gateway-inbound（三网关同源）。
    appendInboundRecord(this.reply.messages, ctx.workspaceKey, ctx.channelId, {
      text,
      fromName: '飞书用户',
      ...(inboundImageUrl ? { image: { url: inboundImageUrl, mime: 'image/png' } } : {}),
      ...(inboundFile && inboundFileUrl ? { file: { url: inboundFileUrl, name: inboundFile.name, mime: inboundFile.mime } } : {}),
    });
    // ★多图（富文本 post）：第 2 张起各落一张 in 图片卡（记录层一条一图·网页端逐张可见）。
    appendInboundImageCards(this.reply.messages, this.media, ctx.workspaceKey, ctx.channelId, '飞书用户', extraImages);
    // 即时回执（对齐个人微信"收到，正在处理…"）：文字消息也先安抚一句，让用户知道在干活（语音已先回执过，不再重复）。
    //   仅发送、不落消息记录，避免污染多轮历史（与微信"过滤回执"同效，做法更干净）。
    if (!viaVoice) void this.sendText(client, chatId, '收到，正在处理…').catch(() => {});

    // ★补发（2026-08-31·对齐企微/钉钉/个人微信）：飞书虽可到点主动推，但推送失败（还没会话/网关未连/上传失败）时
    //   定时产出会排进补发队列；用户一来消息 → 借这条会话补发（必达，防御式，绝不连累正常回复）。
    //   内容哈希去重与企微同款：同一份产物 48h 内绝不二次投递；「再发我一遍」走直发不受影响。
    //   T54：消费骨架收口 gateway-drain.drainPendingDeliveries；飞书口径＝展示文本（含文件来历说明）落 out 记录 + 段间判停。
    if (this.pending && this.pending.has(ctx.workspaceKey, 'feishu')) {
      try {
        await drainPendingDeliveries(this.pending, ctx.workspaceKey, 'feishu', '飞书', log, {
          media: this.media,
          chunkMax: MAX_CHUNK,
          compose: composePendingItemWithHint,
          sendChunk: (chunk) => this.sendText(client, chatId, chunk),
          recordOut: (_it, display) => {
            try {
              this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: randomUUID(), direction: 'out', text: display, ts: Date.now() });
            } catch { /* 落记录失败不影响 */ }
          },
          stopped: () => ctx.stopped,
          pushProducts: async (qp) => {
            await this.deliverProducts(ctx, chatId, qp.images, qp.files);
          },
          // T141：旧份被折叠/过期归档时，往来源任务补记一条运行笔记（不计运行次数），面板上看得见它去哪了。
          noteJobRun: (it, note) => {
            if (!it.jobId) return;
            try { this.reply.jobs?.noteRun(ctx.workspaceKey, it.jobId, { at: Date.now(), status: 'ok', summary: note }); } catch { /* 补记失败不影响补发 */ }
          },
          logTail: '待发产出',
        });
      } catch { /* 补发整体失败不连累正常回复 */ }
    }

    // 长任务进度（对齐个人微信/企微/钉钉）：引擎 status 事件 → 节流(每≥90s)发一条进度，让用户知道在干活、别干等。
    //   T54：节流骨架收口 gateway-common.createProgressNotifier。
    const onProgress = createProgressNotifier({
      minIntervalMs: PROGRESS_MIN_INTERVAL_MS,
      startedAt: Date.now(),
      blocked: () => ctx.stopped,
      buildLine: (s, mins) => `⏳ ${s}（已 ${Math.max(1, mins)} 分钟）`,
      send: (line) => { void this.sendText(client, chatId, line).catch(() => {}); },
    });

    // 复用共享引擎核心生成回复（人设+记忆+知识库+多轮历史，与网页端一致）。来图随附件进引擎识图（只挂当轮）。
    const r = await generateGatewayReply(this.reply, ctx.workspaceKey, ctx.channelId, text, FEISHU_SCENE, onProgress, '飞书', {
      ...((inboundImage || extraImages.length) ? { images: [inboundImage, ...extraImages].filter(Boolean) } : {}),
      ...(inboundFile ? { files: [{ name: inboundFile.name, mime: inboundFile.mime, dataUrl: inboundFile.dataUrl }] } : {}),
    });
    // 自我进化（对齐企微/个人微信/钉钉/网页端）：把引擎本轮要记的长期记忆/用户画像落库——否则飞书里聊再多也"不长记性"（单源在 gateway-reply.persistGatewayMemory）。
    await persistGatewayMemory(this.reply.memory, ctx.workspaceKey, r);
    if (r.error && !r.text) {
      log.warn(`飞书引擎回复出错：${r.error}`);
      // ★T147 错误话术单源：人话 + 下一步走 friendlyChannelError（四网关同一把尺）；原文只进日志与网页记录「详情」。
      const fe = friendlyChannelError(r.error, { scene: '飞书' });
      await this.sendText(client, chatId, `${fe.text}${fe.next}`).catch(() => {});
      try {
        this.reply.messages.append(ctx.workspaceKey, ctx.channelId, {
          id: randomUUID(), direction: 'out', text: `${fe.text}${fe.next}`, ts: Date.now(),
          envelope: { errorKind: fe.kind, rawError: fe.raw.slice(0, 2000) },
        });
      } catch {
        /* 落记录失败不影响已发出的说明 */
      }
      return;
    }
    const plain = markdownToPlain(r.text || '');
    const raw = (r.text || '').trim();
    let textConfirmed = !plain.trim();
    if (plain.trim()) {
      let markdownSent = 0;
      let plainSent = 0;
      // ★markdown 互动卡片优先（2026-08-29：飞书原生渲染标题/加粗/列表/代码块——比拍平纯文本可读性高·
      //   对齐钉钉 markdown 卡片）；发送失败自动退回纯文本，绝不丢回复。
      //   T54：骨架收口 gateway-send.sendChunkedMarkdownReply（与钉钉同源·飞书带段间判停）。
      await sendChunkedMarkdownReply({
        raw,
        plain,
        markdownMax: 3500,
        plainMax: MAX_CHUNK,
        sendMarkdown: async (chunk) => { await this.sendMarkdownCard(client, chatId, chunk); markdownSent += 1; },
        sendPlain: async (chunk) => { await this.sendText(client, chatId, chunk); plainSent += 1; },
        stopped: () => ctx.stopped,
        label: '飞书',
        markdownLabel: 'markdown卡片',
        log,
      });
      textConfirmed = (!!raw && markdownSent === chunkText(raw, 3500).length)
        || plainSent === chunkText(plain, MAX_CHUNK).length;
      if (textConfirmed) r.markRecalledTextDelivered?.();
      // 落回复记录。
      this.reply.messages.append(ctx.workspaceKey, ctx.channelId, {
        id: randomUUID(),
        direction: 'out',
        text: plain,
        ts: Date.now(),
        envelope: envelopeOf(r), // ★过程可见
      });
    }
    // 交付产物（图片/文件）到飞书两端。
    const products = await this.deliverProducts(ctx, chatId, r.images || [], r.files || []);
    r.markRecalledProductsDelivered?.(products.deliveredHashes);
    if (textConfirmed && products.confirmed) r.confirmRecalledDelivery?.();
    // ★方案选择卡（2026-08-31·对齐企微模板卡片）：回复带 plans → 按钮卡片；按钮回调依赖后台事件订阅
    //   （card.action.trigger），没订阅时卡片上的文字兜底（「直接回复方案名」）让选择照走。
    const plans = r.plans;
    const step = plans?.steps?.[0];
    if (step?.items?.length) {
      const taskId = 'plan_' + randomUUID().replace(/-/g, '');
      const question = (plans?.question || step.question || '请选择一个方案').slice(0, 80);
      this.pendingCards.set(taskId, { chatId, question, items: step.items.slice(0, 6), at: Date.now() });
      if (this.pendingCards.size > 200) {
        for (const [k, v] of this.pendingCards) if (Date.now() - v.at > 24 * 3600_000) this.pendingCards.delete(k);
      }
      try {
        await this.sendPlanCard(client, chatId, taskId, question, step.items.slice(0, 6), step.recommended);
        log.info(`飞书方案卡已发：${step.items.length} 个选项（${question.slice(0, 20)}…）`);
      } catch (e) {
        log.warn(`飞书方案卡发送失败：${(e as Error).message}——文字回复已在，选择不受影响`);
      }
    }
  }

  /** ★方案选择互动卡片（按钮组·推荐项 primary 高亮·卡片尾部带文字兜底提示）。 */
  private async sendPlanCard(
    client: LarkClient,
    chatId: string,
    taskId: string,
    question: string,
    items: Array<{ title: string }>,
    recommended?: number,
  ): Promise<void> {
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(buildFeishuPlanCard(taskId, question, items, recommended)),
      },
    });
  }

  /** ★卡片按钮回调（card.action.trigger）：找待决卡 → 一卡一选消费 → 确认回执 + 选择合成用户输入走正常流水线。 */
  private async onCardAction(ctx: ConnCtx, data: unknown): Promise<void> {
    const d = (data || {}) as { action?: { value?: { plan_task?: string; idx?: number } } };
    const v = d.action?.value;
    const taskId = typeof v?.plan_task === 'string' ? v.plan_task : '';
    const idx = typeof v?.idx === 'number' ? v.idx : -1;
    if (!taskId) return;
    const card = this.pendingCards.get(taskId);
    if (!card || !card.items[idx]) {
      log.info(`飞书卡片回调：待决卡不存在或已消费/越界（${taskId.slice(0, 12)}… idx=${idx}）——文字兜底仍在，用户回复方案名即可`);
      return;
    }
    this.pendingCards.delete(taskId); // 一卡一选
    const chosen = card.items[idx].title;
    log.info(`飞书方案卡点选：「${chosen}」→ 走正常对话流水线`);
    if (ctx.client) await this.sendText(ctx.client, card.chatId, `✅ 已选：${chosen}，按它继续…`).catch(() => {});
    const synth = {
      message: {
        chat_id: card.chatId,
        message_id: 'card-' + randomUUID(),
        message_type: 'text',
        content: JSON.stringify({ text: `我选择：${chosen}` }),
      },
    };
    void this.queue.run(gatewayConnKey(ctx.workspaceKey, ctx.channelId), () => this.handleMessage(ctx, synth))
      .catch((e) => log.warn(`飞书卡片点选处理失败：${(e as Error).message}`));
  }

  /**
   * 飞书语音 → 文字（用户："用飞书接口自带的"）：下载语音(opus) → **优先飞书自带语音识别 `speech_to_text.fileRecognize`**
   * （需应用加 `speech_to_text:speech` 权限）；飞书识别没授权/失败时，**自动回退本机 ASR**（离线、用得上 GPU），保证总能转出。
   * 两路都没转出则返回 ''（上层友好兜底，绝不静默）。临时文件用完即清。
   */
  /**
   * ★飞书图片消息 → dataUrl（2026-08-29·与语音下载同一台 im.messageResource.get，type=image）。
   * 取不到（无 image_key/下载失败/空文件）返回 ''，上层如实回绝不静默。临时文件用完即清。
   */
  private async fetchImageMessage(client: LarkClient, messageId: string, content: unknown): Promise<string> {
    let imageKey = '';
    try {
      const c = JSON.parse(typeof content === 'string' ? content : '{}') as { image_key?: unknown };
      imageKey = typeof c.image_key === 'string' ? c.image_key : '';
    } catch {
      imageKey = '';
    }
    if (!imageKey || !messageId) return '';
    return this.fetchImageByKey(client, messageId, imageKey);
  }

  /** ★按 image_key 下载一张图（富文本 post 内嵌图同用这台 API：GET messages/:id/resources/:key?type=image）。取不到返回 ''。 */
  private async fetchImageByKey(client: LarkClient, messageId: string, imageKey: string): Promise<string> {
    if (!imageKey || !messageId) return '';
    const scratch = path.join(os.tmpdir(), 'owlagent-feishu-img', randomUUID());
    const imgPath = path.join(scratch, 'image.bin');
    try {
      fs.mkdirSync(scratch, { recursive: true });
      const res = (await (
        client as unknown as {
          im: { messageResource: { get: (a: unknown) => Promise<unknown> } };
        }
      ).im.messageResource.get({
        path: { message_id: messageId, file_key: imageKey },
        params: { type: 'image' },
      })) as unknown;
      await this.saveLarkFile(res, imgPath);
      if (!fs.existsSync(imgPath) || fs.statSync(imgPath).size < 64) return '';
      const buf = fs.readFileSync(imgPath);
      // 按魔数认 MIME（飞书图片多为 png/jpg/webp；认不出按 png 兜底——引擎识图兼容）。魔数表＝channel-products 一处真源。
      const mime = sniffImageMime(buf) || 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (e) {
      log.warn(`飞书图片下载失败（key=${String(imageKey).slice(0, 12)}…）：${(e as Error).message}`);
      return '';
    } finally {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响 */
      }
    }
  }

  /**
   * ★飞书富媒体（media·视频）→ {name,mime,dataUrl}（2026-08-29 第十三轮）：content{file_key,image_key} →
   * 下载视频字节（与文件同一台 messageResource.get type=file）→ 按真实字节嗅探格式给名（mp4→引擎 ASR 抽音轨转写）。
   * 取不到返回 null、上层如实回。临时文件用完即清。
   */
  private async fetchMediaFile(client: LarkClient, messageId: string, content: unknown): Promise<{ name: string; mime: string; dataUrl: string } | null> {
    let fileKey = '';
    try {
      const c = JSON.parse(typeof content === 'string' ? content : '{}') as { file_key?: unknown };
      fileKey = typeof c.file_key === 'string' ? c.file_key : '';
    } catch {
      fileKey = '';
    }
    if (!fileKey || !messageId) return null;
    const scratch = path.join(os.tmpdir(), 'owlagent-feishu-media', randomUUID());
    const p = path.join(scratch, 'media.bin');
    try {
      fs.mkdirSync(scratch, { recursive: true });
      const res = (await (
        client as unknown as {
          im: { messageResource: { get: (a: unknown) => Promise<unknown> } };
        }
      ).im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: 'file' },
      })) as unknown;
      await this.saveLarkFile(res, p);
      if (!fs.existsSync(p) || fs.statSync(p).size < 16) return null;
      const buf = fs.readFileSync(p);
      if (buf.length > 100 * 1024 * 1024) return null; // 100MB 与企微视频口径一致（飞书侧无明确上限·防异常大对象）
      const sniffed = sniffIncomingFile(buf); // 按真实字节认格式（mp4/图片/其它·绝不硬猜）
      log.info(`飞书来视频嗅探：${sniffed.name}（${buf.length} bytes）`);
      return { name: sniffed.name, mime: sniffed.mime, dataUrl: `data:${sniffed.mime};base64,${buf.toString('base64')}` };
    } catch (e) {
      log.warn(`飞书视频下载失败：${(e as Error).message}`);
      return null;
    } finally {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响 */
      }
    }
  }

  /**
   * ★飞书富文本（post·图文混排）→ {text, images}（2026-08-29 第十三轮·对齐企微 mixed）：
   * content.content 为二维段数组——text 段取文字、img 段取 image_key 逐张下载（官方可多图·全收 ≤8 张）。
   * 文字段空且一张图都没有 → null（上层走兜底）；部分图下载失败不连累其余。
   */
  private async fetchPostMessage(client: LarkClient, messageId: string, content: unknown): Promise<{ text: string; images: string[] } | null> {
    // 段解析是纯的（同文件 pickFeishuPostSegments·可离线逐字段断言）；这里只管把 image_key 逐张下载回来。
    const { text: joined, imageKeys } = pickFeishuPostSegments(content);
    const images: string[] = [];
    for (const k of imageKeys.slice(0, 8)) {
      const du = await this.fetchImageByKey(client, messageId, k);
      if (du) images.push(du);
    }
    if (!joined && !images.length) return null;
    return { text: joined, images };
  }

  /**
   * ★飞书文件消息 → {name, mime, dataUrl}（2026-08-29 第十一轮·与文件下载同一台 messageResource.get，type=file）。
   * 引擎侧 enrich_attachments_in_messages 进主循环前就地抽字（PDF/Word/Excel 等），这里只管取字节。取不到返回 null、上层如实回。
   */
  private async fetchFileMessage(client: LarkClient, messageId: string, content: unknown): Promise<{ name: string; mime: string; dataUrl: string } | null> {
    // 元信息解析是纯的（同文件 pickFeishuFileMeta）；这里只管取字节。
    const { fileKey, fileName } = pickFeishuFileMeta(content);
    if (!fileKey || !messageId) return null;
    const scratch = path.join(os.tmpdir(), 'owlagent-feishu-file', randomUUID());
    const filePath = path.join(scratch, fileName ? fileName.replace(/[\/:*?"<>|]/g, '_') : 'file.bin');
    try {
      fs.mkdirSync(scratch, { recursive: true });
      const res = (await (
        client as unknown as {
          im: { messageResource: { get: (a: unknown) => Promise<unknown> } };
        }
      ).im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: 'file' },
      })) as unknown;
      await this.saveLarkFile(res, filePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 16) return null;
      const buf = fs.readFileSync(filePath);
      // MIME 按扩展名认（引擎抽字按扩展名路由·文件名一并带给引擎）；上限 60MB 与主对话附件口径一致（前端 MAX_FILE_MB·铁律0 不弱化）。
      if (buf.length > 60 * 1024 * 1024) {
        await this.sendText(client, messageId, '').catch(() => {});
        return null;
      }
      const ext = (fileName.split('.').pop() || '').toLowerCase();
      const mime = ext === 'pdf' ? 'application/pdf'
        : ext === 'docx' || ext === 'doc' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : ext === 'xlsx' || ext === 'xls' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : ext === 'pptx' || ext === 'ppt' ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        : ext === 'txt' || ext === 'md' || ext === 'csv' ? 'text/plain'
        : 'application/octet-stream';
      return { name: fileName || '文件', mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
    } catch (e) {
      log.warn(`飞书文件下载失败：${(e as Error).message}`);
      return null;
    } finally {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响 */
      }
    }
  }

  private async transcribeVoice(client: LarkClient, messageId: string, content: unknown): Promise<string> {
    const { fileKey } = pickFeishuFileMeta(content); // 与文件消息同一处纯解析（file_key 取法一模一样，绝不各写一份）
    if (!fileKey || !messageId) return '';
    const scratch = path.join(os.tmpdir(), 'owlagent-feishu-voice', randomUUID());
    const audioPath = path.join(scratch, 'voice.opus');
    try {
      fs.mkdirSync(scratch, { recursive: true });
      // 飞书：下载消息里的资源（语音/文件）——im.messageResource.get（type=file）。
      const res = (await (
        client as unknown as {
          im: { messageResource: { get: (a: unknown) => Promise<unknown> } };
        }
      ).im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey },
        params: { type: 'file' },
      })) as unknown;
      await this.saveLarkFile(res, audioPath);
      if (!fs.existsSync(audioPath) || fs.statSync(audioPath).size === 0) return '';
      // ① 优先飞书自带语音识别（飞书云端，免本机依赖、最接近"像微信一样平台自带"）。
      const viaFeishu = await this.feishuStt(client, audioPath, scratch);
      if (viaFeishu) {
        log.info('飞书语音：用飞书自带识别成功');
        return viaFeishu;
      }
      // ② 兜底：本机 ASR（飞书未授 speech_to_text 权限/识别失败时仍可用；ffmpeg 切 16k WAV + 本地 ASR）。
      const r = await preprocessMedia(audioPath, 'audio/opus', scratch);
      const t = (r.subtitle || '').trim();
      if (t) log.info('飞书语音：飞书识别未用上，已用本机 ASR 转写');
      return t;
    } catch (e) {
      log.warn(`飞书语音转写失败：${(e as Error).message}`);
      return '';
    } finally {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* 清理失败忽略 */
      }
    }
  }

  /**
   * 飞书自带语音识别（`speech_to_text.speech.fileRecognize`）：把语音转 16k 单声道裸 PCM → 飞书云端识别。
   * 需应用授「speech_to_text:speech」权限；没授权/失败/无结果返回 ''（上层回退本机 ASR）。飞书短语音识别 ≤60s。
   */
  private async feishuStt(client: LarkClient, audioPath: string, scratch: string): Promise<string> {
    try {
      const pcmPath = path.join(scratch, 'voice.pcm');
      await this.toPcm16k(audioPath, pcmPath);
      const b64 = fs.readFileSync(pcmPath).toString('base64');
      const res = (await (
        client as unknown as {
          speech_to_text: { speech: { fileRecognize: (a: unknown) => Promise<unknown> } };
        }
      ).speech_to_text.speech.fileRecognize({
        data: {
          speech: { speech: b64 },
          config: { file_id: randomUUID(), format: 'pcm', engine_type: '16k_auto' },
        },
      })) as { recognition_text?: string; data?: { recognition_text?: string } };
      return (res.data?.recognition_text ?? res.recognition_text ?? '').trim();
    } catch (e) {
      log.warn(`飞书自带语音识别未用上（回退本机 ASR）：${(e as Error).message}`);
      return '';
    }
  }

  /** ffmpeg：任意音频 → 16kHz 单声道 16bit 裸 PCM（飞书 STT 标准输入）。 */
  private toPcm16k(src: string, dest: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(
        ffmpegPath(),
        ['-y', '-i', src, '-vn', '-ar', '16000', '-ac', '1', '-f', 's16le', dest],
        { timeout: 60_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  /** ★音频产物 → OPUS（2026-08-31·飞书原生语音消息仅收 opus）：ffmpeg 转 16kHz 单声道 libopus（随包 ffmpeg 自带）。
   *  临时文件用完即清；失败返回 null（调用方退回文件形态，绝不丢产物）。与企微 toAmr 同范式。 */
  private async toOpus(buf: Buffer, name: string): Promise<Buffer | null> {
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || 'mp3').replace(/[^a-z0-9]/gi, '') || 'mp3';
    const tmpIn = path.join(os.tmpdir(), `oa-fs-voice-${process.pid}-${Date.now()}.${ext}`);
    const tmpOut = tmpIn.replace(/\.[^.]+$/, '') + '.opus';
    try {
      fs.writeFileSync(tmpIn, buf);
      await new Promise<void>((resolve, reject) => {
        execFile(
          ffmpegPath(),
          ['-y', '-i', tmpIn, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'libopus', tmpOut],
          { timeout: 60_000 },
          (err) => (err ? reject(err) : resolve()),
        );
      });
      if (!fs.existsSync(tmpOut)) return null;
      const out = fs.readFileSync(tmpOut);
      return out.length ? out : null;
    } catch {
      return null;
    } finally {
      for (const t of [tmpIn, tmpOut]) { try { fs.unlinkSync(t); } catch { /* 忽略 */ } }
    }
  }

  /** 把飞书 SDK 的文件下载响应落盘（兼容 writeFile / 可读流 / Buffer 几种返回形态）。 */
  private async saveLarkFile(res: unknown, dest: string): Promise<void> {
    if (!res) throw new Error('飞书资源响应为空');
    const r = res as {
      writeFile?: (p: string) => Promise<void> | void;
      getReadableStream?: () => NodeJS.ReadableStream;
      data?: unknown;
    };
    if (typeof r.writeFile === 'function') {
      await r.writeFile(dest);
      return;
    }
    if (typeof r.getReadableStream === 'function') {
      const stream = r.getReadableStream();
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(dest);
        stream.pipe(ws);
        ws.on('finish', () => resolve());
        ws.on('error', reject);
        stream.on('error', reject);
      });
      return;
    }
    if (Buffer.isBuffer(res)) {
      fs.writeFileSync(dest, res);
      return;
    }
    if (r.data && Buffer.isBuffer(r.data)) {
      fs.writeFileSync(dest, r.data);
      return;
    }
    throw new Error('未知的飞书文件响应类型');
  }

  /** 发一条飞书文本到指定会话。 */
  private async sendText(client: LarkClient, chatId: string, text: string): Promise<void> {
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }) },
    });
  }

  /**
   * ★发一条 markdown 互动卡片（2026-08-29·AI 主回复带格式）：飞书互动卡片原生渲染 markdown（标题/加粗/
   * 列表/代码块/表格），比拍平的纯文本可读性高（对齐钉钉 markdown 卡片）。失败抛错——上层退回 sendText，绝不丢回复。
   * content 上限约 30KB（卡片 markdown 组件）——超长由上层分段。
   */
  private async sendMarkdownCard(client: LarkClient, chatId: string, markdown: string): Promise<void> {
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify({
          config: { wide_screen_mode: true },
          elements: [{ tag: 'markdown', content: markdown }],
        }),
      },
    });
  }

  /**
   * 交付产物到飞书两端（对齐个人微信/企微）：每个图片/文件 → ① 存 MediaStore 落网页「外部通道记录」(kind=image/file)；
   * ② 上传飞书拿 image_key/file_key → 发图片/文件消息到飞书对话。逐个独立 try/catch，任一失败不影响其它产物与已发文本。
   */
  private async deliverProducts(
    ctx: ConnCtx,
    chatId: string,
    images: Array<{ b64?: string; mime?: string; url?: string }>,
    files: Array<{ name?: string; mime?: string; ext?: string; b64?: string }>,
  ): Promise<GatewayProductDeliveryResult> {
    const deliveredHashes: string[] = [];
    let confirmed = true;
    const client = ctx.client;
    if (!client) {
      confirmed = images.length + files.length === 0;
      return { ok: confirmed, confirmed, deliveredHashes };
    }
    const delivered = (product: object): void => {
      const hash = deliveryHashOf(product);
      if (hash) deliveredHashes.push(hash);
    };
    // 没发进飞书（2026-09-26）：过去只记后台日志、对面什么都收不到——现在告诉对面去网页端取（绝不静默），
    //   卡在哪一步只挂在网页端这条提示上给主人看（envelope·绝不发去飞书）。
    const failed = async (text: string, raw: string): Promise<void> => {
      if (ctx.stopped) return;
      await this.sendText(client, chatId, text).catch(() => {});
      try {
        this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: randomUUID(), direction: 'out', text, ts: Date.now(),
          envelope: { statuses: [`没发进飞书：${productSendFailReason(raw)}`], rawError: productSendFailRaw(raw) } });
      } catch { /* 记录失败不影响 */ }
    };
    // —— 图片 ——（引擎产图为 b64；http url 图暂不处理）
    for (const im of images) {
      if (ctx.stopped) { confirmed = false; break; }
      if (!im || !im.b64) { confirmed = false; continue; }
      let buf: Buffer;
      try {
        buf = Buffer.from(im.b64, 'base64');
      } catch {
        confirmed = false;
        continue;
      }
      if (!buf.length) { confirmed = false; continue; }
      // 网页记录：存 media + 记 image 消息（前端「外部通道记录」据 kind/url 展示图）。T54 收口 gateway-products。
      recordImageProductToWeb({ media: this.media, messages: this.reply.messages, log, label: '飞书' }, ctx.workspaceKey, ctx.channelId, im);
      // 飞书对话：上传图片 → image_key → 图片消息。
      try {
        const res = (await client.im.image.create({ data: { image_type: 'message', image: buf } })) as { image_key?: string; data?: { image_key?: string } } | null;
        const imageKey = res?.image_key ?? res?.data?.image_key;
        if (imageKey && !ctx.stopped) {
          await client.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: chatId, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }) },
          });
          delivered(im);
          log.info(`飞书已发图片（${buf.length} 字节）`);
        } else {
          confirmed = false;
          if (!imageKey) {
            log.warn('飞书发图片：上传后没拿到 image_key');
            await failed('图片已生成，但这次没能直接发到飞书，可在网页端「外部通道·对话记录」查看。', '上传图片后飞书没给 image_key');
          }
        }
      } catch (e) {
        confirmed = false;
        log.warn(`飞书发图片失败：${(e as Error).message}`);
        await failed('图片已生成，但这次没能直接发到飞书，可在网页端「外部通道·对话记录」查看。', (e as Error).message);
      }
    }
    // —— 文件（Word/Excel/PPT/PDF 等）——
    for (const f of files) {
      if (ctx.stopped) { confirmed = false; break; }
      if (!f || !f.b64) { confirmed = false; continue; }
      let buf: Buffer;
      try {
        buf = Buffer.from(f.b64, 'base64');
      } catch {
        confirmed = false;
        continue;
      }
      if (!buf.length) { confirmed = false; continue; }
      const name = fileNameWithExt(f);
      // 网页记录：存 media + 记 file 卡片。T54 收口 gateway-products。
      recordFileProductToWeb({ media: this.media, messages: this.reply.messages, log, label: '飞书' }, ctx.workspaceKey, ctx.channelId, f);
      // 飞书对话：≤30MB → 上传(file) → file_key → 文件消息；超限诚实告知去网页端下载（文件已全量落网页交付物）。
      if (buf.length > FEISHU_FILE_MAX) {
        confirmed = false;
        if (!ctx.stopped) await this.sendText(client, chatId, `文件《${name}》超过 30MB，飞书无法直接发送，可在网页端「交付物」查看下载。`).catch(() => {});
        continue;
      }
      // ★语音条（2026-08-31·对齐企微）：音频产物（语音合成/克隆音色…）优先发飞书**原生语音消息**（msg_type=audio·
      //   点开即播，比文件卡片体验好）；转码/上传/发送失败一律退回下方文件形态，绝不丢产物。
      const isAudio = (f.mime || '').startsWith('audio/') || /^(mp3|wav|m4a|ogg|flac|aac)$/i.test(f.ext || '');
      if (isAudio) {
        try {
          const opus = await this.toOpus(buf, name);
          if (opus && opus.length && !ctx.stopped) {
            const res = (await client.im.file.create({
              data: { file_type: 'opus', file_name: name.replace(/\.[^.]+$/, '') + '.opus', file: opus },
            })) as { file_key?: string; data?: { file_key?: string } } | null;
            const fileKey = res?.file_key ?? res?.data?.file_key;
            if (fileKey && !ctx.stopped) {
              await client.im.message.create({
                params: { receive_id_type: 'chat_id' },
                data: { receive_id: chatId, msg_type: 'audio', content: JSON.stringify({ file_key: fileKey }) },
              });
              delivered(f);
              log.info(`飞书已发语音条《${name}》（opus ${opus.length} 字节·原生可播）`);
              continue;
            }
          }
          log.warn(`飞书语音条《${name}》转码或上传为空（退回文件形态）`);
        } catch (e) {
          log.warn(`飞书语音条《${name}》发送失败（退回文件形态）：${(e as Error).message}`);
        }
      }
      try {
        const fileType = this.feishuFileType(f.ext, name);
        const res = (await client.im.file.create({ data: { file_type: fileType, file_name: name, file: buf } })) as { file_key?: string; data?: { file_key?: string } } | null;
        const fileKey = res?.file_key ?? res?.data?.file_key;
        if (fileKey && !ctx.stopped) {
          await client.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: fileKey }) },
          });
          delivered(f);
          log.info(`飞书已发文件《${name}》（${buf.length} 字节）`);
        } else {
          confirmed = false;
          if (!fileKey) {
            log.warn(`飞书发文件《${name}》：上传后没拿到 file_key`);
            await failed(`文件《${name}》已生成，但这次没能直接发到飞书，可在网页端「外部通道·对话记录」下载。`, '上传文件后飞书没给 file_key');
          }
        }
      } catch (e) {
        confirmed = false;
        log.warn(`飞书发文件《${name}》失败：${(e as Error).message}`);
        await failed(`文件《${name}》已生成，但这次没能直接发到飞书，可在网页端「外部通道·对话记录」下载。`, (e as Error).message);
      }
    }
    return { ok: confirmed, confirmed, deliveredHashes };
  }

  /** 引擎文件名补扩展名（去非法字符；中文友好、可双击即读）。 */
  // fileNameWithExt 已收口至 channel-products（2026-08-28 体检·三份逐字同）

  /** 由扩展名映射飞书文件类型（pdf/doc/xls/ppt/mp4/opus，其余 stream）。 */
  private feishuFileType(ext: string | undefined, name: string): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
    const e = (ext || name.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (e === 'pdf') return 'pdf';
    if (e === 'doc' || e === 'docx') return 'doc';
    if (e === 'xls' || e === 'xlsx') return 'xls';
    if (e === 'ppt' || e === 'pptx') return 'ppt';
    if (e === 'mp4') return 'mp4';
    if (e === 'opus') return 'opus';
    return 'stream';
  }
}
