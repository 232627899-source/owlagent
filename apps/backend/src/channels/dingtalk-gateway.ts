/**
 * 钉钉官方网关（净室裸实现·零第三方 SDK）：为每个「已配置且启用」的钉钉通道维持一条官方 Stream 长连接，
 * 收到机器人消息 → 复用共享引擎核心(gateway-reply，与网页端/个人微信一致：人设+记忆+知识库+多轮历史) 生成回复 →
 * 经 sessionWebhook 回发。按角色工作区隔离；连接掉线自动退避重连；收帧即时 ACK（引擎慢任务不阻塞 ACK）。
 *
 * v1：文字收发（钉钉里只回纯文本——markdownToPlain 去记号）。文件/图片交付与记忆回写留 v1.1。
 * 真机：用户在钉钉开放后台建企业内部应用+Stream 机器人、把 ClientId/ClientSecret 填进「外部通道」即可联调。
 * 安全：ClientSecret 只用于建连、绝不落日志；对话记录只存文本（ChannelMessagesStore 已保证）。
 */
import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'undici';
import { undici } from '../core/undici.js';
import { createLogger } from '../core/logger.js';
import { DEDUP_TTL_MS, RECONNECT_BASE_MS, RECONNECT_MAX_MS, type ChannelsStore } from './store.js'; // 网关节奏件归一（2026-08-25）
import type { MediaStore } from '../media/store.js';
import type { PendingDeliveryStore } from '../jobs/pending-delivery.js';
// 补发排队的定时任务**产物**（钉钉不支持到点主动推·超窗排队的海报/文档/音视频…）：URL 引用反解回字节，复用 pushProducts 真发。
import { fileNameWithExt } from './channel-products.js';
import { drainPendingDeliveries, composePendingItem } from './gateway-drain.js';
import { recordProductsToWeb, productSendFailReason, zipSingleFile } from './gateway-products.js';
import { sendChunkedMarkdownReply } from './gateway-send.js';
import { appendInboundRecord } from './gateway-inbound.js';
import { deliveryHashOf, envelopeOf, generateGatewayReply, persistGatewayMemory, replyFromWebGateway, rerunFromWebGateway, type GatewayProductDeliveryResult, type GatewayReplyStores, type ChannelAttachments } from './gateway-reply.js'; // envelopeOf：★过程可见；persistGatewayMemory：记忆回写单源
import { gateInbound, GATE_NOTICE, type GatewayAccessStore } from './gateway-access.js';
import { MessageBatcher, hasAttachmentCue, mergeDingtalkBatch } from './message-batcher.js'; // 图文/文+附件配对合并（2026-08-31·与企微同款）
import { markdownToPlain, chunkText } from './wechat-gateway.js';
import {
  openDingtalkStream,
  streamWsUrl,
  parseFrame,
  isPing,
  isDisconnect,
  isRobotMessage,
  parseBotMessage,
  botMessageText,
  isAudioMessage,
  buildAck,
  buildPong,
  replyToSession,
  replyMarkdownToSession,
  type DingtalkBotMessage,
} from './dingtalk-stream.js';
import { pushImage, pushFile, fetchRobotImageAsDataUrl, fetchRobotFileAsDataUrl, type DingtalkTarget } from './dingtalk-rich.js';
import { netErrorDetail, isDuplicateMessage, scheduleGatewayReconnect, gatewayConnKey, bumpGatewayFailure, clearGatewayFailure, failStreakNote, recoveredNote, createSerialQueue, tryStopCommand, createProgressNotifier, friendlyChannelError, OfficialWsGateway, type GatewayConnCtx } from './gateway-common.js';

const log = createLogger('dingtalk-gw');

/** 钉钉单条文本上限（过长分段发）。 */
const MAX_CHUNK = 1800;
/** 钉钉场景说明（叠在角色人设之上，让 AI 知道身处钉钉、只回纯文本）。 */
const DINGTALK_SCENE =
  '【当前场景】你正在通过钉钉和用户对话，用户会收到你回复的文字。请用简洁清晰的纯文本作答（钉钉不渲染 Markdown 记号，也不要输出表格/代码块这类需排版的内容，直接用自然语言）。用户要画图/要图片时，请直接生成真实图片（系统会把图片发进对话给用户），绝不要用文字符号、ASCII、emoji 拼图代替；要文档/PPT/表格时直接生成真实文件交付。';
/** 连接失败时附给用户的可操作排查清单（首次接入最常填错凭据类型；体验第一：出错要讲清怎么修）。 */
const DINGTALK_CONNECT_HINT =
  '。请确认：①填的是应用「凭证与基础信息」里的 ClientId(AppKey) 与 ClientSecret(AppSecret)，不是开发者后台首页的 CorpId / API Token；②应用已开启「机器人」且消息接收模式选「Stream 模式」；③应用已发布上线。';
/**
 * 客户端心跳间隔（2026-09-19·真机：本机代理软件开着虚拟网卡模式的那些天，钉钉每条连接都在连上后 60 秒左右被掐断——
 * 一天重连几百次，断开的空档里收不到消息。连接上一直没有动静，中间的代理 / 路由器就当它闲置掐掉了）。
 * 每 20 秒主动发一个协议层 ping 帧（服务端按标准自动回 pong）：线路上始终有动静；对面真没了，发送失败也会更早暴露、触发重连。
 * 官方开发包也带这种客户端心跳。只发协议层 ping，不碰业务帧。
 */
const KEEPALIVE_MS = 20_000;

interface ConnCtx extends GatewayConnCtx {
  ws?: WebSocket;
  failures: number;
  stableSince?: number;
  /** 是否已记过首个心跳（只记一次，证明 Stream 订阅真活跃；避免每跳刷屏）。 */
  pingSeen?: boolean;
  /** 真在线标记（网关管理「库存状态 vs 真在线」如实分层用·OA-20260819-03）：open 置真、close 置假。 */
  connected?: boolean;
  /** 客户端心跳定时器（连上起、断开 / 停连接 / 换新连接时清并置空）。 */
  pingTimer?: ReturnType<typeof setInterval>;
}

export class DingtalkGateway extends OfficialWsGateway<ConnCtx> {
  /** ★同通道消息串行队列（连发排队·对齐主对话）：见 gateway-common.createSerialQueue。 */
  private queue = createSerialQueue();
  /** ★图文配对聚合器（2026-08-31·与企微同款）：文字带附件指代等附件 20s、附件到等文字 4s，凑齐合并一轮。 */
  private readonly batcher = new MessageBatcher<{ ctx: ConnCtx; msg: DingtalkBotMessage }>((key, items) => {
    const { ctx, msg } = mergeDingtalkBatch(items);
    if (items.length > 1) log.info(`钉钉图文配对合并：${items.length} 条并一轮（${msg.msgtype}）`);
    void this.queue.run(key, () => this.handleMessage(ctx, msg))
      .catch((e) => log.warn(`钉钉处理消息失败：${(e as Error).message}`));
  });
  /** 去重：dedup key → 首见时间戳（超 TTL 清理）。 */
  private seen = new Map<string, number>();
  /** 客户端心跳间隔（见 KEEPALIVE_MS；测试里可调短）。 */
  protected keepaliveMs = KEEPALIVE_MS;

  constructor(
    store: ChannelsStore,
    private readonly reply: GatewayReplyStores,
    private readonly media?: MediaStore,
    private readonly pending?: PendingDeliveryStore,
    private readonly access?: GatewayAccessStore,
  ) {
    super(store, 'dingtalk', '钉钉', log);
  }

  // key 已收口至 gateway-common.ts gatewayConnKey（2026-08-28）；连接生命周期族（syncAll/startLoop/stopLoop/
  // stopByKey/stop/isLive/isAttempting/connectedAt/lastHeartbeat）2026-08-30 起收口在基类 OfficialWsGateway。

  /** 平台差异①（基类钩子）：钉钉 ctx——failures 计数。 */
  protected makeCtx(workspaceKey: string, channelId: string): ConnCtx {
    return { workspaceKey, channelId, stopped: false, failures: 0 };
  }
  /** 平台差异③（基类钩子）：钉钉就绪＝Stream WebSocket 已 open（未断开、未停）。 */
  protected connReady(c: ConnCtx): boolean {
    return c.connected === true;
  }
  /** 平台差异④（基类钩子）：停连接时清心跳定时器并置空（与企微同款——不清就对着已关的连接空转）。 */
  protected onConnStop(ctx: ConnCtx): void {
    if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; }
  }

  /** 网页端「外部通道」输入框：网页发一条 → 生成回复落 in/out 记录（钉钉 sessionWebhook 时效短，不强行推、仅网页可见，诚实不假装送达）。 */
  replyFromWeb(workspaceKey: string, channelId: string, text: string, attachments?: ChannelAttachments, minimal?: boolean, skillIds?: string[]): { ok: boolean; error?: string } {
    return replyFromWebGateway(this.reply, this.media, workspaceKey, channelId, text, DINGTALK_SCENE, '钉钉', undefined, attachments, minimal, skillIds);
  }

  /** ★重新生成/编辑重发（2026-08-28·与主对话右键同款）：截断重跑（同 replyFromWeb·仅网页可见，诚实不假装送达钉钉）。 */
  rerunFromWeb(workspaceKey: string, channelId: string, opts: { truncateFrom?: string; newText?: string; fromName?: string }): { ok: boolean; error?: string } {
    return rerunFromWebGateway(this.reply, this.media, workspaceKey, channelId, DINGTALK_SCENE, '钉钉', undefined, opts);
  }

  protected async connect(ctx: ConnCtx): Promise<void> {
    if (ctx.stopped || this.stopped) return;
    const creds = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
    const clientId = creds?.clientId;
    const clientSecret = creds?.clientSecret;
    if (!clientId || !clientSecret) {
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '缺少 ClientId / ClientSecret，请在「外部通道」填写');
      this.conns.delete(gatewayConnKey(ctx.workspaceKey, ctx.channelId));
      return;
    }
    let wsUrl: string;
    try {
      const conn = await openDingtalkStream(clientId, clientSecret);
      wsUrl = streamWsUrl(conn);
    } catch (e) {
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', (e as Error).message + DINGTALK_CONNECT_HINT);
      // 取长连接地址失败原先只写进状态、日志里一声不吭（断网整夜也查不出是卡在这一步）：同一套降噪记一条
      const f = bumpGatewayFailure(ctx, this.failLogEvery);
      if (f.log) log.warn(`钉钉取长连接地址失败：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}… ${(e as Error).message}${failStreakNote(f.streak, this.failLogEvery)}`);
      scheduleGatewayReconnect(ctx, this.stopped, RECONNECT_BASE_MS, RECONNECT_MAX_MS, () => void this.connect(ctx));
      return;
    }
    let ws: WebSocket;
    try {
      // ★X-02 取证收口（2026-09-13·与企微同款）：重连进来时旧 socket 还挂着就先干净关掉再换新——
      //   直接覆盖等于旧 socket 的监听器永挂（句柄开合竞态正是 0xC0000409 高发面）。
      if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; } // 旧连接的心跳随旧连接一起收
      if (ctx.ws) {
        try { ctx.ws.close(); } catch { /* 已关 */ }
        ctx.ws = undefined;
      }
      const { WebSocket } = undici();
      ws = new WebSocket(wsUrl);
    } catch (e) {
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '建立 WebSocket 失败：' + (e as Error).message);
      const f = bumpGatewayFailure(ctx, this.failLogEvery);
      if (f.log) log.warn(`钉钉建立 WebSocket 失败：${(e as Error).message}${failStreakNote(f.streak, this.failLogEvery)}`);
      scheduleGatewayReconnect(ctx, this.stopped, RECONNECT_BASE_MS, RECONNECT_MAX_MS, () => void this.connect(ctx));
      return;
    }
    ctx.ws = ws;
    // 出错时把接入点带上：Node 内置 WebSocket 在「连不上」这类失败里 error 事件是空的（实测 message 空、error 也空），
    //   只写一句「连接出错」等于什么都没说。至少说清是哪台接入服务器、以及没连上还是连上后被断开。
    const epHost = ((): string => { try { return new URL(wsUrl).host; } catch { return '(地址解析不出)'; } })();
    ws.addEventListener('open', () => {
      // ★ 与企微同款收口（黑盒报告 1006 秒断真账）：连接打开≠稳定——稳定在线 60 秒才清零失败数，
      //   秒断场景失败数持续累积、退避真生效（原先 open 即清零＝永远 3s 快重连空转）。
      ctx.stableSince = Date.now();
      ctx.connected = true;
      ctx.connectedAt = Date.now();
      ctx.lastHeartbeat = ctx.connectedAt; // 建连成功即第一声"活着"
      setTimeout(() => {
        if (ctx.stableSince && !ctx.stopped && Date.now() - ctx.stableSince >= 60_000) ctx.failures = 0;
      }, 60_500).unref(); // 只是清零失败计数的小定时器，不该单独吊着进程
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connected');
      log.info(`钉钉通道已连接：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…${recoveredNote(clearGatewayFailure(ctx))}`);
      // 客户端心跳（见 KEEPALIVE_MS）：只给「还是当前」的这条连接起，起之前先清旧的（重叠建连不留两把定时器）
      if (ctx.ws === ws) {
        if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; }
        ctx.pingTimer = setInterval(() => {
          try {
            undici().ping(ws); // 内置 WebSocket 没有主动发送协议层 ping 帧的接口
          } catch {
            /* 连接已不在：close 会清掉这把定时器并重连 */
          }
        }, this.keepaliveMs);
      }
    });
    ws.addEventListener('message', (ev) => {
      const data = typeof ev.data === 'string' ? ev.data : String(ev.data);
      this.onFrame(ctx, ws, data);
    });
    ws.addEventListener('close', () => {
      ctx.stableSince = undefined;
      ctx.connected = false;
      // ★X-02：只摘「还是当前」的 socket 引用（重连若已换新，迟到的旧 close 绝不误摘新的）
      if (ctx.ws === ws) ctx.ws = undefined;
      if (!ctx.ws && ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; } // 当前连接没了，心跳随之停
      if (!ctx.stopped) scheduleGatewayReconnect(ctx, this.stopped, RECONNECT_BASE_MS, RECONNECT_MAX_MS, () => void this.connect(ctx));
    });
    ws.addEventListener('error', (ev: Event) => {
      /* error 后 close 会触发重连；这里只记一次——把真原因（证书 / 加密握手 / 断网…）一并记下（2026-09-18）。
         2026-09-19 起走共用降噪：首条必记、之后每 20 次记一条（断一整夜不再刷几百行同一句话）。 */
      const detail = netErrorDetail(ev)
        || `${ctx.connected ? '连上后被断开' : '没连上'}（系统层没给原因，多为断网 / 代理软件拦截 / 证书问题）`;
      const f = bumpGatewayFailure(ctx, this.failLogEvery);
      if (f.log) log.warn(`钉钉通道连接出错：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}… 接入点=${epHost} 详情=${detail}${failStreakNote(f.streak, this.failLogEvery)}`);
    });
  }

  // scheduleReconnect 已收口至 gateway-common.ts（2026-08-28·显式传依赖）

  private onFrame(ctx: ConnCtx, ws: WebSocket, raw: string): void {
    const frame = parseFrame(raw);
    if (!frame) return;
    ctx.lastHeartbeat = Date.now(); // Y-02：任何一帧都是「服务端刚来过话」的证据——ping/断开/事件都照刷（钉钉 Stream 静的时候心跳不靠 ping 也能靠它）
    if (isPing(frame)) {
      // 首个心跳记一次：证明 WebSocket 端到端活跃、Stream 订阅已生效（之后静默，不刷屏）。
      // 这是排查「连上了却收不到@消息」的关键信号：有心跳=连接没问题，问题在钉钉侧路由/机器人未入群。
      if (!ctx.pingSeen) {
        ctx.pingSeen = true;
        log.info(`钉钉心跳正常，连接活跃（Stream 订阅已生效）：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…`);
      }
      try {
        ws.send(buildPong(frame));
      } catch {
        /* 忽略 */
      }
      return;
    }
    if (isDisconnect(frame)) {
      // 服务端要求断开 → 主动关闭，close 事件触发重连。
      log.info(`钉钉服务端要求断开，将重连：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…`);
      try {
        ws.close();
      } catch {
        /* 忽略 */
      }
      return;
    }
    // 既非心跳/断开、也非机器人消息的帧：记下 type+topic（不含正文，安全），便于发现 EVENT 订阅或消息走了别的 topic。
    if (!isRobotMessage(frame)) {
      log.info(`钉钉收到非机器人帧 type=${frame.type || '?'} topic=${frame.headers?.topic || '?'}`);
    }
    // 任何业务帧都先即时 ACK（避免服务端重投；引擎慢任务不能拖 ACK）。
    try {
      ws.send(buildAck(frame.headers?.messageId));
    } catch {
      /* 忽略 */
    }
    if (isRobotMessage(frame)) {
      const msg = parseBotMessage(frame);
      if (msg) {
        // ★IM 喊停（生成中发「停止/停/stop」→ 分发口即时中止·绕过排队）——收尾由被中止那条自己发。
        //   T54：整块收口 gateway-common.tryStopCommand（四网关同源）。
        if (tryStopCommand({ text: botMessageText(msg), workspaceKey: ctx.workspaceKey, channelId: ctx.channelId, label: '钉钉', log,
          ack: () => { void replyToSession(msg.sessionWebhook || '', '✋ 收到，正在停止…').catch(() => { /* */ }); },
        })) return;
        // ★串行排队（2026-08-29·对齐主对话）：同通道连发按到达顺序逐条处理（不再并发跑多个引擎·回复不乱序）。
        // ★图文配对（2026-08-31）：文字带附件指代→等附件；附件→等文字；凑齐合并一轮。无指代纯文字零延迟照旧。
        {
          const cueText = botMessageText(msg);
          const isAttachmentMsg = msg.msgtype === 'picture' || msg.msgtype === 'file' || msg.msgtype === 'audio';
          const batchKey = gatewayConnKey(ctx.workspaceKey, ctx.channelId);
          if (!isAttachmentMsg && !hasAttachmentCue(cueText)) {
            void this.queue.run(batchKey, () => this.handleMessage(ctx, msg))
              .catch((e) => log.warn(`钉钉处理消息失败：${(e as Error).message}`));
          } else if (isAttachmentMsg) {
            this.batcher.ingestAttachment(batchKey, { ctx, msg });
          } else {
            this.batcher.ingestText(batchKey, { ctx, msg });
            // ★等待回执（2026-08-31·同上）
            if (msg.sessionWebhook) void replyToSession(msg.sessionWebhook, '🖼 收到，正在等您的图片/文件传过来…').catch(() => { /* 回执失败不影响等待 */ });
          }
        }
      }
    }
  }

  // isDuplicate 已收口至 gateway-common.ts（2026-08-28·共享版逐字对齐）

  private async handleMessage(ctx: ConnCtx, msg: DingtalkBotMessage): Promise<void> {
    const webhook = msg.sessionWebhook;
    // 先按 msgId 去重（钉钉可能重投）——放最前，避免重复回复/重复兜底。
    if (msg.msgId && isDuplicateMessage(this.seen, `mid:${ctx.channelId}:${msg.msgId}`, DEDUP_TTL_MS)) return;
    // text 类型→text.content；audio 语音→钉钉自带识别的 content.recognition（"用钉钉接口自带的"）。
    // 2026-08-31 图文配对：合并批次把指令文字也塞在 text.content（附件形态不变）——非 text 类型同样取它。
    let text = botMessageText(msg) || (msg.text?.content || '').trim();
    // ★来图识别（2026-08-29·官方公开 robots/messageFiles API·与主对话上传图片同款）：
    //   picture 消息 → downloadCode 换下载地址 → 字节 → dataUrl 随附件进引擎识图；图落媒体库进网页记录。
    let inboundImage = '';
    let inboundFile: { name: string; mime: string; dataUrl: string } | null = null; // ★来文件（2026-08-29 第十一轮）
    if (msg.msgtype === 'picture' && webhook) {
      const m = msg as unknown as { content?: { downloadCode?: string }; conversationId?: string; robotCode?: string };
      const downloadCode = m.content?.downloadCode;
      const conversationId = m.conversationId || '';
      const robotCode = m.robotCode || '';
      if (!downloadCode) {
        // 真机校准保险：万一图片字段不叫 content.downloadCode——记一次字段名（不含正文），真机发一条即一击校准。
        log.info(`钉钉图片未取到 downloadCode（字段校准）：topKeys=[${Object.keys(msg as unknown as Record<string, unknown>).join(',')}] contentKeys=[${m.content && typeof m.content === 'object' ? Object.keys(m.content).join(',') : '(无)'}]`);
      }
      const credsNow = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
      const img = credsNow?.clientId && credsNow?.clientSecret && downloadCode
        ? await fetchRobotImageAsDataUrl(credsNow.clientId, credsNow.clientSecret, robotCode || credsNow.clientId, downloadCode, conversationId)
        : '';
      if (!img) {
        void replyToSession(webhook, '这张图我没能取到，麻烦重新发一次～').catch(() => {});
        return;
      }
      inboundImage = img;
      // 附加式（图文配对合并批次：指令文字不丢·2026-08-31；单图时与原行为一致）
      text = text ? text + '\n（另发来一张图片，请看图后回应）' : '（我发来一张图片，请看图后回应）';
      void replyToSession(webhook, '🖼 收到图片，正在看…').catch(() => {});
    } else if (msg.msgtype === 'file' && webhook) {
      // ★来文件（2026-08-29 第十一轮·与图片同一 messageFiles API）：下载 → dataUrl 随附件进引擎
      //   （引擎 enrich 就地抽字·PDF/Word/Excel 全支持）；文件落媒体库进网页记录。
      const m2 = msg as unknown as { content?: { downloadCode?: string; fileName?: string }, conversationId?: string; robotCode?: string };
      const dl = m2.content?.downloadCode;
      const fname = m2.content?.fileName || '文件';
      const credsF = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
      const robotCodeF = m2.robotCode || credsF?.clientId || '';
      const fdataUrl = credsF?.clientId && credsF?.clientSecret && dl
        ? await fetchRobotFileAsDataUrl(credsF.clientId, credsF.clientSecret, robotCodeF || credsF.clientId, dl, m2.conversationId || '', fname)
        : '';
      if (!fdataUrl) {
        if (!dl) log.info(`钉钉文件未取到 downloadCode（字段校准）：topKeys=[${Object.keys(msg as unknown as Record<string, unknown>).join(',')}] contentKeys=[${m2.content && typeof m2.content === 'object' ? Object.keys(m2.content).join(',') : '(无)'}]`);
        void replyToSession(webhook, '这份文件我没能取到，麻烦重新发一次～').catch(() => {});
        return;
      }
      inboundFile = { name: fname, mime: fdataUrl.slice(5, fdataUrl.indexOf(';')) || 'application/octet-stream', dataUrl: fdataUrl };
      // 附加式（图文配对合并批次：指令文字不丢·2026-08-31）
      text = text ? text + `\n（另发来一份文件「${fname}」，请读后回应）` : `（我发来一份文件「${fname}」，请读后回应）`;
      void replyToSession(webhook, '📄 收到文件，正在读…').catch(() => {});
    }
    if (!text) {
      // 没正文 → 友好兜底，绝不静默（对齐个人微信/企微；这正是用户"发了没反应"的根因）。
      if (webhook) {
        if (isAudioMessage(msg)) {
          // 真机校准：钉钉语音没解析出识别文字（万一识别字段不叫 content.recognition）——记一次结构(字段名，不含正文)，
          //   便于用户真机发一条钉钉语音即一击校准。同企微那套做法。
          const m = msg as unknown as Record<string, unknown>;
          const c = m.content && typeof m.content === 'object' ? Object.keys(m.content as object).join(',') : '(无 content)';
          log.info(`钉钉语音未解析出识别文字（字段校准）：topKeys=[${Object.keys(m).join(',')}] content{${c}}`);
          void replyToSession(webhook, '这条语音我没听清，麻烦您再说一遍，或直接打字发我～').catch(() => {});
        } else if (msg.msgtype && msg.msgtype !== 'text') {
          void replyToSession(webhook, '我暂时能处理文字、语音、图片和文件消息～文件请发 PDF/Word/Excel 等常见格式。').catch(() => {});
        }
      }
      return;
    }
    if (!webhook) {
      log.warn('钉钉消息缺 sessionWebhook，无法回复');
      return;
    }
    // 无 msgId 时退化用「发送者+文本」去重。
    if (!msg.msgId && isDuplicateMessage(this.seen, `txt:${ctx.channelId}:${msg.senderStaffId ?? ''}:${text}`, DEDUP_TTL_MS)) return;

    // —— 访问闸（§五 配对/审批·安全先行）：未授权发信人**不驱动引擎、不触发补发**（防白嫖额度、防把主人产出漏发给陌生人）。
    //    默认全放行、零回归；仅当拥有者把此「角色+钉钉」切到 allowlist 才生效。仅在此人第一次被拦时回一句礼貌提示、之后沉默。
    const senderId = msg.senderStaffId || ctx.channelId;
    const gate = gateInbound(this.access, ctx.workspaceKey, 'dingtalk', senderId, { name: msg.senderNick, textPreview: text });
    if (!gate.allowed) {
      log.info(`钉钉拦下未授权发信人（访问闸 allowlist）：${ctx.workspaceKey}/${String(senderId).slice(0, 6)}…`);
      if (gate.notifyStranger && webhook) void replyToSession(webhook, GATE_NOTICE).catch(() => {});
      return;
    }

    log.info(`钉钉收到消息 from=${(msg.senderStaffId ?? '').slice(0, 6)}… 类型=${msg.msgtype || '?'} 文本长度=${text.length}${inboundImage ? '（含图）' : ''}`);
    // ★来图：落媒体库 → in 记录带图片卡（网页端「外部通道记录」直接看到对方发的图）。
    let inboundImageUrl: string | undefined;
    if (inboundImage && this.media) {
      try {
        inboundImageUrl = this.media.save(ctx.workspaceKey, inboundImage.split(',')[1] || '', 'image/png');
      } catch {
        /* 落盘失败不影响引擎识图（base64 已在手）·只是网页记录看不到这张图 */
      }
    }
    // 落收到的消息（语音存识别后的文字）。
    let inboundFileUrl: string | undefined;
    if (inboundFile && this.media) {
      try {
        const ext = (inboundFile.name.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
        inboundFileUrl = this.media.saveFileB64(ctx.workspaceKey, inboundFile.dataUrl.split(',')[1] || '', ext, inboundFile.mime, inboundFile.name);
      } catch {
        /* 落盘失败不影响引擎读文件（dataUrl 已在手） */
      }
    }
    // 落收到的消息（语音存识别后的文字）。T54：in 记录装配收口 gateway-inbound（三网关同源）。
    appendInboundRecord(this.reply.messages, ctx.workspaceKey, ctx.channelId, {
      text,
      fromName: msg.senderNick || (msg.senderStaffId ? msg.senderStaffId.slice(0, 6) + '…' : '钉钉用户'),
      ...(inboundImageUrl ? { image: { url: inboundImageUrl, mime: 'image/png' } } : {}),
      ...(inboundFile && inboundFileUrl ? { file: { url: inboundFileUrl, name: inboundFile.name, mime: inboundFile.mime } } : {}),
    });
    // 即时回执（对齐个人微信"收到，正在处理…"）：先安抚一句让用户知道在干活；仅发送、不落记录，避免污染多轮历史。
    void replyToSession(webhook, '收到，正在处理…').catch(() => {});

    // 补发（对齐个人微信）：钉钉不支持到点主动推，定时任务产出到点会排进补发队列；用户一来消息→用这条会话补发（必达，防御式，绝不连累正常回复）。
    // T54：消费骨架收口 gateway-drain.drainPendingDeliveries（四网关同源），本网关只给发送原语/落记录/直推三个钩子。
    if (this.pending && this.pending.has(ctx.workspaceKey, 'dingtalk')) {
      try {
        await drainPendingDeliveries(this.pending, ctx.workspaceKey, 'dingtalk', '钉钉', log, {
          media: this.media,
          chunkMax: MAX_CHUNK,
          compose: composePendingItem,
          sendChunk: (chunk) => replyToSession(webhook, chunk),
          recordOut: (it) => {
            try {
              this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: randomUUID(), direction: 'out', text: it.text, ts: Date.now() });
            } catch { /* 落记录失败不影响 */ }
          },
          pushProducts: async (qp) => {
            await this.pushProducts(ctx, msg, qp.images, qp.files);
          },
          // T141：旧份被折叠/过期归档时，往来源任务补记一条运行笔记（不计运行次数），面板上看得见它去哪了。
          noteJobRun: (it, note) => {
            if (!it.jobId) return;
            try { this.reply.jobs?.noteRun(ctx.workspaceKey, it.jobId, { at: Date.now(), status: 'ok', summary: note }); } catch { /* 补记失败不影响补发 */ }
          },
        });
      } catch { /* 补发整体失败不连累正常回复 */ }
    }

    // 长任务进度（对齐个人微信/企微）：引擎 status 事件→节流(每≥90s)发一条进度到钉钉，让用户知道在干活、别干等。
    //   T54：节流骨架收口 gateway-common.createProgressNotifier。
    const onProgress = createProgressNotifier({
      minIntervalMs: 90_000,
      startedAt: Date.now(),
      buildLine: (s, mins) => `⏳ ${s}（已 ${Math.max(1, mins)} 分钟）`,
      send: (line) => { void replyToSession(webhook, line).catch(() => {}); },
    });
    // 复用共享引擎核心生成回复（人设+记忆+知识库+多轮历史，与网页端一致）。
    // 来图随附件进引擎识图（与主对话上传图片同款·只挂当轮）。
    const r = await generateGatewayReply(this.reply, ctx.workspaceKey, ctx.channelId, text, DINGTALK_SCENE, onProgress, '钉钉', {
      ...(inboundImage ? { images: [inboundImage] } : {}),
      ...(inboundFile ? { files: [{ name: inboundFile.name, mime: inboundFile.mime, dataUrl: inboundFile.dataUrl }] } : {}),
    });
    // 自我进化（对齐企微/个人微信/飞书/网页端）：把引擎本轮要记的长期记忆/用户画像落库——否则钉钉里聊再多也"不长记性"（单源在 gateway-reply.persistGatewayMemory）。
    await persistGatewayMemory(this.reply.memory, ctx.workspaceKey, r);
    if (r.error && !r.text) {
      log.warn(`钉钉引擎回复出错：${r.error}`);
      // ★T147 错误话术单源：人话 + 下一步走 friendlyChannelError（四网关同一把尺）；原文只进日志与网页记录「详情」。
      const fe = friendlyChannelError(r.error, { scene: '钉钉' });
      try {
        await replyToSession(webhook, `${fe.text}${fe.next}`);
      } catch {
        /* 回复失败只记日志 */
      }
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
    // 1) 先发文字正文——★markdown 卡片优先（2026-08-29：钉钉手机端原生渲染标题/加粗/列表/代码块，
    //    比拍平的纯文本可读性高；markdown 发送失败自动退回纯文本，绝不丢回复）；分段发防超限。
    //    T54：骨架收口 gateway-send.sendChunkedMarkdownReply（与飞书同源）。
    if (plain.trim()) {
      let markdownSent = 0;
      let plainSent = 0;
      await sendChunkedMarkdownReply({
        raw,
        plain,
        markdownMax: 3500,
        plainMax: MAX_CHUNK,
        sendMarkdown: async (chunk) => { await replyMarkdownToSession(webhook, chunk); markdownSent += 1; },
        sendPlain: async (chunk) => { await replyToSession(webhook, chunk); plainSent += 1; },
        label: '钉钉',
        markdownLabel: 'markdown',
        log,
      });
      textConfirmed = (!!raw && markdownSent === chunkText(raw, 3500).length)
        || plainSent === chunkText(plain, MAX_CHUNK).length;
      if (textConfirmed) r.markRecalledTextDelivered?.();
      this.reply.messages.append(ctx.workspaceKey, ctx.channelId, {
        id: randomUUID(),
        direction: 'out',
        text: plain,
        ts: Date.now(),
        envelope: envelopeOf(r), // ★过程可见
      });
    }
    // 2) 富内容（图片/文件）**直接显示在钉钉对话里**（对齐飞书/个人微信/企微）：应用机器人媒体上传→互动消息发回本会话；
    //    直推失败/类型不支持时回退「网页端取」提示。产物始终落网页面板（历史/下载）。
    let products: GatewayProductDeliveryResult = { ok: true, confirmed: true, deliveredHashes: [] };
    if (r.images?.length || r.files?.length) {
      products = await this.pushProducts(ctx, msg, r.images || [], r.files || []);
    }
    r.markRecalledProductsDelivered?.(products.deliveredHashes);
    if (textConfirmed && products.confirmed) r.confirmRecalledDelivery?.();
  }

  /**
   * 把引擎产物**直推到钉钉对话**：图片(sampleImageMsg)/文件(sampleFile)经媒体上传发回本会话；并始终落网页面板。
   * 逐个独立容错，任何一个直推失败只回退「去网页端取」、不影响其余与文字回复。
   */
  private async pushProducts(
    ctx: ConnCtx,
    msg: DingtalkBotMessage,
    images: Array<{ b64?: string; mime?: string; url?: string }>,
    files: Array<{ name?: string; mime?: string; ext?: string; b64?: string }>,
  ): Promise<GatewayProductDeliveryResult> {
    // 始终落网页面板（外部通道记录/交付物——历史与下载入口，全通道一致）。
    this.recordProductsToWeb(ctx, images, files);
    const deliveredHashes: string[] = [];
    let confirmed = true;
    const creds = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
    const appKey = creds?.clientId;
    const appSecret = creds?.clientSecret;
    const webhook = msg.sessionWebhook;
    const target: DingtalkTarget = {
      conversationType: msg.conversationType,
      conversationId: msg.conversationId,
      senderStaffId: msg.senderStaffId,
      robotCode: msg.robotCode,
    };
    const fallbacks: string[] = [];
    const why: string[] = []; // 每份没直推的卡在哪一步（2026-09-26：只挂在网页端这条提示上给主人看，绝不发去钉钉）
    if (appKey && appSecret) {
      for (const im of images) {
        if (!im?.b64) { confirmed = false; continue; }
        try {
          const buf = Buffer.from(im.b64, 'base64');
          if (!buf.length) throw new Error('图片内容为空');
          await pushImage(appKey, appSecret, target, buf, im.mime);
          const hash = deliveryHashOf(im);
          if (hash) deliveredHashes.push(hash);
          log.info('钉钉图片已直推到对话');
        } catch (e) {
          confirmed = false;
          log.warn(`钉钉图片直推失败，回退网页端：${(e as Error).message}`);
          fallbacks.push('图片');
          why.push(`图片没发进钉钉：${productSendFailReason((e as Error).message)}`);
        }
      }
      for (const f of files) {
        if (!f?.b64) { confirmed = false; continue; }
        const name = fileNameWithExt(f);
        try {
          const buf = Buffer.from(f.b64, 'base64');
          if (!buf.length) throw new Error('文件内容为空');
          const ok = await pushFile(appKey, appSecret, target, buf, name, f.ext, f.mime);
          if (ok) {
            const hash = deliveryHashOf(f);
            if (hash) deliveredHashes.push(hash);
            log.info(`钉钉文件已直推到对话：${name}`);
          // 钉钉机器人只直接发 Word / Excel / PPT / PDF / 压缩包——别的类型（文本、表格数据、图片文件、视频…）装进同名压缩包再发
          //   （2026-09-26：外部通道收不到文件）；对方解开即得原文件，一个字节不变。
          } else if (await pushFile(appKey, appSecret, target, await zipSingleFile(buf, name), `${name}.zip`, 'zip', 'application/zip')) {
            const hash = deliveryHashOf(f);
            if (hash) deliveredHashes.push(hash);
            log.info(`钉钉文件已装进压缩包直推到对话：${name}.zip`);
          } else {
            confirmed = false;
            fallbacks.push(`文件「${name}」`);
            why.push(`文件「${name}」没发进钉钉：钉钉机器人只能直接发 Word / Excel / PPT / PDF / 压缩包这几类文件`);
          }
        } catch (e) {
          confirmed = false;
          log.warn(`钉钉文件直推失败，回退网页端：${(e as Error).message}`);
          fallbacks.push(`文件「${name}」`);
          why.push(`文件「${name}」没发进钉钉：${productSendFailReason((e as Error).message)}`);
        }
      }
    } else {
      if (images.length || files.length) confirmed = false;
      if (images.length) fallbacks.push('图片');
      if (files.length) fallbacks.push('文件');
      if (images.length || files.length) why.push('没发进钉钉：这个钉钉通道没填应用的 AppKey / AppSecret——机器人只能回文字、发不了图片和文件；到「外部通道」把它们补上就能直接发');
    }
    // 有直推失败/不支持的，统一发一句去网页端取（诚实兜底，绝不静默丢产出）。
    if (fallbacks.length && webhook) {
      const note = `（${[...new Set(fallbacks)].join('、')}已存到网页端「外部通道记录 / 交付物」，可在那里查看下载。）`;
      let sent = true;
      try {
        await replyToSession(webhook, note);
      } catch {
        sent = false;
      }
      try {
        this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: randomUUID(), direction: 'out', text: note, ts: Date.now(),
          envelope: { statuses: sent ? why : [...why, '这句提示也没能发到钉钉——对面什么都没收到'] } });
      } catch { /* 记录失败不影响 */ }
    }
    return { ok: confirmed, confirmed, deliveredHashes };
  }

  /** 把引擎产物(图片/文件)落 MediaStore → 网页「外部通道记录」(kind=image/file)；T54 收口 gateway-products（四网关同源）。 */
  private recordProductsToWeb(
    ctx: ConnCtx,
    images: Array<{ b64?: string; mime?: string; url?: string }>,
    files: Array<{ name?: string; mime?: string; ext?: string; b64?: string }>,
  ): void {
    recordProductsToWeb({ media: this.media, messages: this.reply.messages, log, label: '钉钉' }, ctx.workspaceKey, ctx.channelId, images, files);
  }

  /** 引擎文件名补扩展名（去非法字符；中文友好、可双击即读）。 */
  // fileNameWithExt 已收口至 channel-products（2026-08-28 体检·三份逐字同）
}
