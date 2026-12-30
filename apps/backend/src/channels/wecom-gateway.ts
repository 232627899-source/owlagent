/**
 * 企业微信官方网关（净室裸实现·零第三方 SDK）：为每个「已配置且启用」的企业微信通道维持一条官方
 * 智能机器人长连接(wss://openws.work.weixin.qq.com)，订阅 bot_id/secret → 收用户消息(aibot_msg_callback) →
 * 复用共享引擎核心(gateway-reply：人设+记忆+知识库+多轮历史) 生成回复 → 经同一连接 aibot_respond_msg 回发。
 * 按角色工作区隔离；30s 心跳保活；掉线退避重连；订阅失败(多为凭据错)标错不空转。
 *
 * 已实现：文字收发（企微只回纯文本——markdownToPlain 去记号）、图片/文件交付（分片上传企微临时素材）、流式回复
 *   （占位帧 finish:false → 最终帧 finish:true 全量替换）、扫码快连（官方 AI快连 work.weixin.qq.com/ai/qc 取码 →
 *   扫码确认后自动取得 bot_id/secret，见 wecom-qc.ts；凭据字段已 2026-06-13 真机校准）。
 * 接入：authMethod=scan——前端「外部通道 → 企业微信」显示「扫码登录」（用企业微信 App 扫），无需手填凭据；扫码成功
 *   自动落 bot 凭据并起本网关。注：openws 消息回调/回发的部分字段名属逆向，内置首帧自校准日志，首条真机消息即可一击校准。
 * 安全：secret 只用于订阅、绝不落日志；对话记录只存文本。
 * 注：回复帧用收到回调的 req_id 关联（官方文档摘要未明示关联字段，按 req_id 关联为最可能解，真机校验后如需再补 chatid）。
 */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../core/logger.js';
import { ffmpegPath } from '../media/local-multimodal.js';
import { DEDUP_TTL_MS, RECONNECT_BASE_MS, RECONNECT_MAX_MS, type ChannelsStore } from './store.js'; // 网关节奏件归一（2026-08-25）
import type { PendingDeliveryStore } from '../jobs/pending-delivery.js';
// 补发排队的定时任务**产物**（企微不支持到点主动推·超窗排队的海报/文档/音视频…）：共享结算后复用 deliverProducts 真发。
import { fileNameWithExt, sniffIncomingFile, sniffImageMime, contentHash } from './channel-products.js';
import { drainPendingDeliveries, composePendingItemWithHint, type PendingDrainResult } from './gateway-drain.js';
import { settlePendingProductBatches } from './pending-product-delivery.js';
import { recordImageProductToWeb, recordFileProductToWeb, productSendFailReason, productSendFailRaw } from './gateway-products.js';
import { appendInboundRecord, appendInboundImageCards } from './gateway-inbound.js';
import { deliveryHashOf, envelopeOf, generateGatewayReply, persistGatewayMemory, replyFromWebGateway, rerunFromWebGateway, type GatewayProductDeliveryResult, type GatewayReplyStores, type ChannelAttachments } from './gateway-reply.js'; // envelopeOf：★过程可见；persistGatewayMemory：记忆回写单源
import { markdownToPlain, chunkText } from './wechat-gateway.js';
import { gateInbound, GATE_NOTICE, type GatewayAccessStore } from './gateway-access.js';
import { MessageBatcher, hasAttachmentCue, mergeWecomBatch } from './message-batcher.js'; // 图文/文+附件配对合并（2026-08-31 用户真机痛点）
import {
  WECOM_WS_URL,
  buildSubscribe,
  buildPing,
  buildRespondText,
  parseFrame,
  isSubscribeOk,
  isMsgCallback,
  isEventCallback,
  parseBotEvent,
  extractFeedbackEvent,
  buildRespondPlanCard,
  buildRespondUpdateCard,
  extractCardEvent,
  buildRespondWelcome,
  parseBotMessage,
  botMessageText,
  isVoiceMessage,
  isGroupChat,
  buildUploadInit,
  buildUploadChunk,
  buildUploadFinish,
  buildRespondFile,
  buildRespondImage,
  buildRespondVideo,
  buildRespondVoice,
  buildSendMarkdown,
  pickUploadId,
  pickMediaId,
  genReqId,
  type WecomBotMessage,
  type WecomFrame,
} from './wecom-stream.js';
import { captureInbound } from './sample-capture.js'; // C25 真样本采集口（默认关·与现有字段名校准日志并存不替换）
import { RawWebSocket } from './raw-ws.js';
import { createHash, createDecipheriv } from 'node:crypto';
import type { MediaStore } from '../media/store.js';
import { isDuplicateMessage, scheduleGatewayReconnect, gatewayConnKey, createSerialQueue, tryStopCommand, createProgressNotifier, friendlyChannelError, salvageUndeliveredReply, bumpGatewayFailure, clearGatewayFailure, failStreakNote, recoveredNote, OfficialWsGateway, type GatewayConnCtx } from './gateway-common.js';

const log = createLogger('wecom-gw');
// 浏览器式 UA + Origin：企微 openws 握手用净室裸 WS（绕开 undici WebSocket 被该服务器拒的问题，实测握手必 101）。
const WS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const PING_MS = 30_000;
const WECOM_SCENE =
  '【当前场景】你正在通过企业微信和用户对话，用户会收到你回复的文字。请用简洁清晰的纯文本作答（企业微信里不渲染 Markdown 记号，也别输出表格/代码块这类需排版的内容，直接用自然语言）。用户要画图/要图片时，请直接生成真实图片（系统会把图片发进对话给用户），绝不要用文字符号、ASCII、emoji 拼图代替；要文档/PPT/表格时直接生成真实文件交付。';

interface ConnCtx extends GatewayConnCtx {
  ws?: RawWebSocket;
  pingTimer?: ReturnType<typeof setInterval>;
  failures: number;
  stableSince?: number;
  subscribed: boolean;
}

export class WecomGateway extends OfficialWsGateway<ConnCtx> {
  private seen = new Map<string, number>();
  private seenResend = new Map<string, number>(); // 短窗同文重发合并（T33）——独立 Map 独立 5 分钟窗，不与 msgid 去重互扰
  /** ★同通道消息串行队列（连发排队·对齐主对话）：见 gateway-common.createSerialQueue。 */
  private queue = createSerialQueue();
  /** ★最近会话（主动推送用·官方 aibot_send_msg 需用户先发过消息）：workspaceKey → {chatid(用户 userid), connKey, at}。
   *  内存态：后端重启后丢失 → 主动推退回排队路径（用户再发一条即恢复），绝不假装已推。 */
  private lastChat = new Map<string, { chatid: string; connKey: string; at: number }>();
  /** ★待决方案卡（2026-08-30·模板卡片方案点选）：taskId → 卡片上下文。内存态：重启后旧卡点不动
   *  （事件来查不到→记日志不回应，用户打字照样选）。24h TTL 防膨胀（与回复 24h 窗口同口径）。 */
  private pendingCards = new Map<string, { workspaceKey: string; channelId: string; connKey: string; question: string; items: Array<{ title: string }>; at: number }>();
  /** ★图文配对聚合器（2026-08-31 用户真机痛点「图+怎么改分批到·文字先抢答没收到图」）：
   *  指代感知合并——文字带附件指代就等附件 20s、附件到也等文字 4s，凑齐 mergeWecomBatch 合成一轮进队列。 */
  private readonly batcher = new MessageBatcher<{ ctx: ConnCtx; msg: WecomBotMessage; reqId?: string }>((key, items) => {
    const { ctx, msg, reqId } = mergeWecomBatch(items);
    if (items.length > 1) log.info(`企微图文配对合并：${items.length} 条并一轮（${msg.msgtype}）`);
    void this.queue.run(key, () => this.handleMessage(ctx, msg, reqId))
      .catch((e) => log.warn(`企微处理消息失败：${(e as Error).message}`));
  });
  /** 上传等命令的「请求→响应」关联：按 req_id 等服务端回帧（分片上传 init/chunk/finish 用）。 */
  private pending = new Map<string, (f: WecomFrame) => void>();

  constructor(
    store: ChannelsStore,
    private readonly reply: GatewayReplyStores,
    /** 媒体库：把产物(图片/文件)落盘成 /api/media URL，供网页端「外部通道记录」展示（与个人微信一致）。可选——缺则只发手机、不记网页产物。 */
    private readonly media?: MediaStore,
    private readonly pendingDelivery?: PendingDeliveryStore,
    private readonly access?: GatewayAccessStore,
  ) {
    super(store, 'wecom', '企微', log);
  }

  // key 已收口至 gateway-common.ts gatewayConnKey（2026-08-28）；连接生命周期族（syncAll/startLoop/stopLoop/
  // stopByKey/stop/isLive/isAttempting/connectedAt/lastHeartbeat）2026-08-30 起收口在基类 OfficialWsGateway。

  /** 平台差异①（基类钩子）：企微 ctx——failures 计数 + 订阅标记。 */
  protected makeCtx(workspaceKey: string, channelId: string): ConnCtx {
    return { workspaceKey, channelId, stopped: false, failures: 0, subscribed: false };
  }
  /** 平台差异③（基类钩子）：企微就绪＝openws 订阅 errcode:0 过（光握手 open 不算真连上）。 */
  protected connReady(c: ConnCtx): boolean {
    return c.subscribed === true;
  }
  /** 平台差异④（基类钩子）：停连接时清 ping 定时器（不清会漏拍心跳）。
   *  ★X-02 取证收口（2026-09-12 崩溃专项）：清完**置空**——不置空的话定时器槽一直是" truthy 旧值"，
   *    重叠建连/停连时新旧两把定时器没人分得清（句柄开合竞态正是 0xC0000409 高发面）。 */
  protected onConnStop(ctx: ConnCtx): void {
    if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; }
  }

  /** 网页端「外部通道」输入框：网页发一条 → 生成回复落 in/out 记录（企微主动回复受 24h 窗口限制，不强行推手机、仅网页可见，诚实不假装送达）。 */
  replyFromWeb(workspaceKey: string, channelId: string, text: string, attachments?: ChannelAttachments, minimal?: boolean, skillIds?: string[]): { ok: boolean; error?: string } {
    return replyFromWebGateway(this.reply, this.media, workspaceKey, channelId, text, WECOM_SCENE, '企业微信', undefined, attachments, minimal, skillIds);
  }

  /**
   * ★定时任务产出到点主动推送到企微（官方 101463「主动推送消息」aibot_send_msg·markdown）：
   * 前提＝用户在该机器人会话里发过消息（lastChat 记录·20h 内视为窗口有效）；无记录/连接已断/超窗/发送失败 → {ok:false}
   * 由调用方退回"下次说话补发"队列（绝不丢产出、绝不假装已推）。图片/文件产物主动推不支持——调用方自行排队补发。
   */
  /**
   * ★T147 推送目标解析（对齐飞书同名方法）：内存 lastChat 优先；重启后内存空 → 从盘上的 lastPeer/lastPeerAt
   * 找该工作区在连的企微通道、现补一条 lastChat 再用（此前后端一重启就是「还没有人说过话」，断线攒下的产出
   * 只能干等用户开口）。窗口/连接判据与改前逐字同义，仍是 20h + 连接必须在。
   */
  private resolvePushTarget(username: string):
    | { rec: { chatid: string; connKey: string; at: number }; ctx: ConnCtx; ws: RawWebSocket }
    | { error: string } {
    let rec = this.lastChat.get(username);
    if (!rec || !rec.chatid) {
      for (const c of this.conns.values()) {
        if (c.workspaceKey !== username || c.stopped || !c.ws) continue;
        let peer: string | undefined;
        let at: number | undefined;
        try {
          peer = this.store.getLastPeer(username, c.channelId);
          at = this.store.getLastPeerAt(username, c.channelId);
        } catch {
          continue; // 读盘失败就当这条没有会话记录，接着看下一条
        }
        if (!peer || !at) continue;
        rec = { chatid: peer, connKey: gatewayConnKey(c.workspaceKey, c.channelId), at };
        this.lastChat.set(username, rec); // 回填内存（后续推送不再每次读盘）
        break;
      }
    }
    if (!rec || !rec.chatid) return { error: '还没有用户在企微里跟机器人说过话（主动推送需先有会话）' };
    if (Date.now() - rec.at > 20 * 3600_000) return { error: '距用户上次在企微说话已超 20 小时（推送窗口可能已关）' };
    const ctx = this.conns.get(rec.connKey);
    if (!ctx || ctx.stopped || !ctx.ws) return { error: '企微连接当前不在（重连后自动恢复）' };
    return { rec, ctx, ws: ctx.ws };
  }

  async pushScheduled(username: string, text: string): Promise<{ ok: boolean; error?: string }> {
    const body = (text || '').trim();
    if (!body) return { ok: false, error: '没有可推送的正文' };
    const t = this.resolvePushTarget(username);
    if ('error' in t) return { ok: false, error: t.error };
    const { rec, ctx, ws: pushWs } = t;
    try {
      const reqId = genReqId();
      // markdown content 官方上限 20480 字节：超长分段逐条推（各起新 req_id·间隔 2.2s 防撞 30 条/分钟红线）
      const parts = chunkText(body, 6000);
      const outId = randomUUID(); // feedback.id＝本条 out 记录 id：推送也能被赞/踩（2026-08-30·官方 markdown.feedback.id）
      for (let i = 0; i < parts.length; i++) {
        const resp = await this.sendAndWait(pushWs, buildSendMarkdown(rec.chatid, parts[i], reqId + '_' + i, outId), reqId + '_' + i, 20_000);
        if (typeof resp.errcode === 'number' && resp.errcode !== 0) {
          return { ok: false, error: `企微返回 errcode=${resp.errcode} ${resp.errmsg || ''}` };
        }
        if (i < parts.length - 1 && !ctx.stopped) await new Promise((r) => setTimeout(r, 2200));
      }
      this.reply.messages.append(username, this.channelIdOf(rec.connKey), { id: outId, direction: 'out', text: body, ts: Date.now() });
      log.info(`企微主动推送成功：to=${rec.chatid.slice(0, 6)}… ${body.length} 字`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  /** 连接键 → 通道 id（推送落记录用）。 */
  private channelIdOf(connKey: string): string {
    return connKey.split('::')[1] || connKey;
  }
  /** ★重新生成/编辑重发（与主对话右键同款）：截断重跑（企微无主动推·产出入记录）。 */
  rerunFromWeb(workspaceKey: string, channelId: string, opts: { truncateFrom?: string; newText?: string; fromName?: string }): { ok: boolean; error?: string } {
    return rerunFromWebGateway(this.reply, this.media, workspaceKey, channelId, WECOM_SCENE, '企业微信', undefined, opts);
  }

  protected async connect(ctx: ConnCtx): Promise<void> {
    if (ctx.stopped || this.stopped) return;
    const creds = this.store.getCredentials(ctx.workspaceKey, ctx.channelId);
    const botId = creds?.botId;
    const secret = creds?.secret;
    if (!botId || !secret) {
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '缺少 bot_id / secret，请在「外部通道」填写');
      this.conns.delete(gatewayConnKey(ctx.workspaceKey, ctx.channelId));
      return;
    }
    let ws: RawWebSocket;
    try {
      // ★X-02：重连进来时若旧 socket 还挂着（error 后 close 迟到/压根没来），先把它干净关掉再换新——
      //   直接覆盖等于旧 socket 的监听器与 ping 闭包永挂（句柄开合竞态的温床）。close 是幂等的（raw-ws 有 closed 闸）。
      if (ctx.ws) {
        try { ctx.ws.close(); } catch { /* 已关 */ }
        ctx.ws = undefined;
        if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; }
      }
      // 净室裸 WS（带浏览器式 Origin/UA）——绕开 Node 内置 WebSocket(undici) 被企微 openws 服务器拒(1006)的问题。
      ws = new RawWebSocket(WECOM_WS_URL, { headers: { Origin: 'https://work.weixin.qq.com', 'User-Agent': WS_UA } });
    } catch (e) {
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', '建立连接失败：' + (e as Error).message);
      const f = bumpGatewayFailure(ctx, this.failLogEvery); // 建连就抛（少见）也走同一套降噪，绝不一声不吭
      if (f.log) log.warn(`企微建立连接失败：${(e as Error).message}${failStreakNote(f.streak, this.failLogEvery)}`);
      scheduleGatewayReconnect(ctx, this.stopped, RECONNECT_BASE_MS, RECONNECT_MAX_MS, () => void this.connect(ctx));
      return;
    }
    ctx.ws = ws;
    ctx.subscribed = false;
    let lastErr = '';
    const tag = `${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…`;
    // ★X-02 取证收口（2026-09-12）：连接拆除幂等化——一条连接的 teardown 只走一遍、走干净：
    //   关事件里清 ping 定时器**并置空**、ctx.ws 只在本 socket 仍是「当前 socket」时摘引用
    //   （重连已经把 ctx.ws 换成新 socket 时绝不去摘——不然新连接刚挂上就被旧连接的迟到 close 摘没了）。
    const teardownIfCurrent = () => {
      if (ctx.pingTimer) { clearInterval(ctx.pingTimer); ctx.pingTimer = undefined; }
      if (ctx.ws === ws) ctx.ws = undefined;
      ctx.subscribed = false;
    };
    ws.addEventListener('open', () => {
      // 连上即订阅（用 bot_id/secret 鉴权）；订阅成功(errcode:0)后才算"已连接"并起心跳。
      log.info(`企微 WS 握手成功(open)，发送订阅：${tag} → ${WECOM_WS_URL}`);
      try {
        ws.send(buildSubscribe(botId, secret));
      } catch {
        /* 发送失败 → close 触发重连 */
      }
      this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connecting');
    });
    ws.addEventListener('message', (ev) => {
      const data = String((ev as { data?: string }).data ?? '');
      this.onFrame(ctx, ws, data);
    });
    ws.addEventListener('close', (ev) => {
      const ce = ev as { code?: number; reason?: string };
      const wasSubscribed = ctx.subscribed; // 诊断要先存：teardown 会把 subscribed 清掉
      // ★X-02：拆除走幂等同一份（清+置空定时器、只摘「还是当前」的 socket 引用），再谈重连。
      teardownIfCurrent();
      // ★ 真机诊断：close code/reason 是判断「握手被拒 vs 凭据被拒 vs 网络」的关键。
      // ★ 降噪（2026-09-19）：连不上时首条必记、之后每 20 次记一条（见 bumpGatewayFailure）——
      //   这一条已经把 error 那边的真原因（lastErr）一并带上，所以 error 事件不再单记一行。
      const f = bumpGatewayFailure(ctx, this.failLogEvery);
      if (f.log) {
        log.warn(`企微 WS 关闭：code=${ce.code ?? '?'} reason=${ce.reason || '(空)'} subscribed=${wasSubscribed} err=${lastErr || '(无)'} ${tag}${failStreakNote(f.streak, this.failLogEvery)}`);
      }
      ctx.stableSince = undefined;
      if (!ctx.stopped) scheduleGatewayReconnect(ctx, this.stopped, RECONNECT_BASE_MS, RECONNECT_MAX_MS, () => void this.connect(ctx));
    });
    ws.addEventListener('error', (ev) => {
      const e = ev as { message?: string };
      lastErr = e.message || '';
      // 原因存下来交给紧随其后的 close 一并记（raw-ws 的 fail() 必定 emitClose）——同一次失败不再记两行。
    });
  }

  // scheduleReconnect 已收口至 gateway-common.ts（2026-08-28·显式传依赖）

  private onFrame(ctx: ConnCtx, ws: RawWebSocket, raw: string): void {
    const frame = parseFrame(raw);
    if (!frame) return;
    // 上传等命令的响应：按 req_id 关联到等待中的请求（sendAndWait）→ 交给它、不再走下面的订阅/消息分支。
    const rid = frame.headers?.req_id;
    if (rid && this.pending.has(rid)) {
      const cb = this.pending.get(rid)!;
      this.pending.delete(rid);
      cb(frame);
      return;
    }
    // 订阅响应：errcode===0 成功 → 标连接 + 起心跳；errcode!==0（多为 bot_id/secret 错）→ 标错、不空转重连。
    if (!ctx.subscribed) {
      if (isSubscribeOk(frame)) {
        ctx.subscribed = true;
        ctx.connectedAt = Date.now();
        ctx.lastHeartbeat = ctx.connectedAt; // 订阅成功即第一声"活着"
        // ★ 黑盒报告（企微 1006 短连 670 次真账）：订阅成功就清零失败数 → 秒断场景永远 3s 快重连、
        //   退避被削弱到不存在。改为「稳定在线 60 秒才清零」——秒断则失败数持续累积、退避真生效（封顶 60s）。
        ctx.stableSince = Date.now();
        setTimeout(() => {
          if (ctx.subscribed && !ctx.stopped && ctx.stableSince && Date.now() - ctx.stableSince >= 60_000) ctx.failures = 0;
        }, 60_500);
        this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'connected');
        log.info(`企微通道已连接：${ctx.workspaceKey}/${ctx.channelId.slice(0, 8)}…${recoveredNote(clearGatewayFailure(ctx))}`);
        void this.drainOnReconnect(ctx); // ★T147：重连即补推（断线期间攒下的回复别干等用户开口）
        ctx.pingTimer = setInterval(() => {
          try {
            ws.send(buildPing());
          } catch {
            /* 忽略，close 会重连 */
          }
        }, PING_MS);
        return;
      }
      if (typeof frame.errcode === 'number' && frame.errcode !== 0 && !frame.cmd) {
        this.safeSetStatus(ctx.workspaceKey, ctx.channelId, 'error', `订阅失败：${frame.errmsg || frame.errcode}（请检查 bot_id/secret）`);
        this.stopByKey(gatewayConnKey(ctx.workspaceKey, ctx.channelId)); // 凭据错不空转；改凭据后由 update 路由重连
        return;
      }
      // 订阅前的其它帧忽略
      return;
    }
    // 订阅成功后收到的任何帧（pong/消息/回执）都是"活着"的证据——刷新最近心跳。
    ctx.lastHeartbeat = Date.now();
    // C25 真样本采集口：**默认关**（没设 OWLAGENT_CHANNEL_SAMPLE_DIR 就一个字节都不写）；开了才保形脱敏后落 JSONL。
    // ★挂在消息/事件分叉**之前**（2026-09-06 返工）：原先只挂在消息分支里，赞踩（feedback_event）与
    //   方案卡点击（template_card_event）——恰恰是最想拿到真机形态的两条闭环——一条也采不到。
    //   放在这里连「还没认出来的新形态」也一并采得到，那正是采样口存在的理由。
    captureInbound('wecom', frame, isMsgCallback(frame) ? 'message' : isEventCallback(frame) ? 'event' : 'other');
    if (isMsgCallback(frame)) {
      const msg = parseBotMessage(frame);
      const reqId = frame.headers?.req_id;
      if (msg) {
        // 真机校准：若回调解析不出文本（逆向的字段名可能与真机不符），记一次**结构**(字段名，不含正文/隐私)，便于一击校准。
        //   语音消息额外记下 voice/audio 子对象的字段名——企微若自带语音转文字，识别字段就在其中，一看即知怎么接。
        if (!botMessageText(msg)) {
          const body = (frame.body || {}) as Record<string, unknown>;
          // 列出 body 下所有"对象型"字段的**内层键名**（仅键名、绝不含正文/隐私值）：text{content}、from{userid}、voice{...} 等。
          // 这样首条真机消息一次就能看清真实嵌套结构——若内层键名与逆向假设不符（如 content/userid 实际另叫别名），一眼可见、真正"一击校准"。
          const subKeys = Object.keys(body)
            .map((k) => {
              const v = body[k];
              return v && typeof v === 'object' && !Array.isArray(v)
                ? `${k}{${Object.keys(v as Record<string, unknown>).join(',')}}`
                : '';
            })
            .filter(Boolean)
            .join(' ');
          log.info(
            `企微消息回调未解析出文本（字段名校准）：bodyKeys=[${Object.keys(body).join(',')}] msgtype=${msg.msgtype || '?'}${subKeys ? ' ' + subKeys : ''}`,
          );
        }
        // ★IM 喊停（2026-08-29·对齐主对话停止键）：生成中发「停止/停/stop」→ 分发口即时拦截（绕过串行队列——
        //   排在长任务后面就失去意义），中止当前生成；「（已停止生成）」收尾由被中止那条自己发。
        //   T54：整块收口 gateway-common.tryStopCommand（四网关同源），本网关只给企微流式应答原语。
        if (tryStopCommand({ text: botMessageText(msg), workspaceKey: ctx.workspaceKey, channelId: ctx.channelId, label: '企微', log,
          ack: () => {
            if (ctx.ws && !ctx.stopped && reqId) {
              try { ctx.ws.send(buildRespondText('✋ 收到，正在停止…', reqId, 'owlagent_' + randomUUID().replace(/-/g, ''), true)); } catch { /* */ }
            }
          },
        })) return;
        // ★串行排队（2026-08-29·对齐主对话）：同通道连发多条按到达顺序一个跑完再跑下一个——
        //   不再并发跑多个引擎（回复乱序/资源浪费/撞企微 30 条限流）。个人微信轮询本就串行。
        // ★图文配对（2026-08-31）：文字带附件指代→进聚合器等附件；附件→进聚合器等文字；凑齐合并一轮。
        //   无指代纯文字→零延迟照旧直接进队列（零回归）。
        {
          const cueText = botMessageText(msg);
          const isAttachmentMsg = msg.msgtype === 'image' || msg.msgtype === 'file' || msg.msgtype === 'video' || msg.msgtype === 'mixed' || isVoiceMessage(msg);
          const batchKey = gatewayConnKey(ctx.workspaceKey, ctx.channelId);
          if (!isAttachmentMsg && !hasAttachmentCue(cueText)) {
            void this.queue.run(batchKey, () => this.handleMessage(ctx, msg, reqId))
              .catch((e) => log.warn(`企微处理消息失败：${(e as Error).message}`));
          } else if (isAttachmentMsg) {
            // ★秒级回执（T31·2026-09-03 用户真机痛点「我发来一张图片请看图后回应」当天连发 6 次）：
            //   附件一到位立刻应一声——下载/解密/识图可能要几十秒，绝不让人对着无声通道干等。
            if (ctx.ws && !ctx.stopped && reqId) {
              try { ctx.ws.send(buildRespondText('📎 已收到您的图片/文件，正在处理，稍等…', reqId, 'owlagent_' + randomUUID().replace(/-/g, ''), true)); } catch { /* 回执失败不影响处理 */ }
            }
            this.batcher.ingestAttachment(batchKey, { ctx, msg, reqId });
          } else {
            this.batcher.ingestText(batchKey, { ctx, msg, reqId });
            // ★等待回执（2026-08-31）：附件还在上传途中，先让用户知道「我在等图」，不再面对无声等待
            if (ctx.ws && !ctx.stopped && reqId) {
              try { ctx.ws.send(buildRespondText('🖼 收到，正在等您的图片/文件传过来…', reqId, 'owlagent_' + randomUUID().replace(/-/g, ''), true)); } catch { /* 回执失败不影响等待 */ }
            }
          }
        }
      }
    } else if (isEventCallback(frame)) {
      // ★事件回调（官方 101463：enter_chat 进会话 / feedback_event 用户反馈 / disconnected_event 被踢线 / 卡片）。
      const ev = parseBotEvent(frame);
      const reqId = frame.headers?.req_id;
      if (ev?.eventtype === 'enter_chat') {
        // 进会话欢迎语：官方限 enter_chat 后 5 秒内用专用 aibot_respond_welcome_msg 回（非 stream·透传 req_id）。
        // 与主对话「体验第一」同基调：一句话说清能收什么（六类消息刚配齐·让用户知道发啥都行），绝不冷场。
        log.info(`企微用户进入会话：from=${(ev.fromUserId || '').slice(0, 6)}… → 回欢迎语`);
        if (ctx.ws && !ctx.stopped && reqId) {
          try {
            ctx.ws.send(buildRespondWelcome(
              '您好呀，我是您的 AI 助手～直接发消息就能用：打字、语音、图片（截图照片都能看懂）、文件（Word/PPT/Excel/PDF/txt/markdown 都能读）、视频都支持，也能引用某条消息接着聊。有什么可以帮您？',
              reqId,
            ));
          } catch { /* 欢迎语失败不影响后续消息 */ }
        }
      } else if (ev?.eventtype === 'feedback_event') {
        // 用户对机器人回复点了「有用/没用」：写回通道消息记录的 feedback 字段（网页端拉记录带回 → 用户分析质量块）。
        // 事件字段官方未详列——宽松解析已见形态 + 全量记日志校准（真机第一条到了就有真字段名）。
        const fb = extractFeedbackEvent(frame);
        if (fb && fb.id) {
          const ok = this.reply.messages.update(ctx.workspaceKey, ctx.channelId, fb.id, {
            feedback: { rating: fb.rating, at: Date.now() },
          });
          log.info(`企微反馈落库：id=${fb.id.slice(0, 8)}… rating=${fb.rating} ${ok ? '已写回记录' : '（没找到对应消息·可能已超留存窗口）'}`);
        } else {
          log.info(`企微反馈事件（字段校准）：bodyKeys=[${Object.keys(frame.body || {}).join(',')}] body=${JSON.stringify(frame.body || {}).slice(0, 300)}`);
        }
      } else if (ev?.eventtype === 'disconnected_event') {
        log.info('企微连接被新连接顶替（disconnected_event）——重连机制自会处理');
      } else if (ev?.eventtype === 'template_card_event') {
        // ★方案卡点选（2026-08-30·官方 101463）：卡片按钮点击 → 找到待决卡 → 5 秒内原地更新卡片 →
        //   把选择当用户一句话走正常对话流水线（记录/记忆/回复全链复用，绝不另造一套）。
        const card = extractCardEvent(frame);
        const pendingCard = card ? this.pendingCards.get(card.taskId) : undefined;
        if (card && pendingCard) {
          this.pendingCards.delete(card.taskId); // 一卡一选：取出即消费，防重复点
          const idx = parseInt(card.key, 10);
          const chosen = pendingCard.items[idx]?.title;
          if (chosen) {
            // ① 5 秒窗口内原地更新卡片（按钮收成「已选：xxx」）
            if (ctx.ws && !ctx.stopped && reqId) {
              try { ctx.ws.send(buildRespondUpdateCard(reqId, card.taskId, pendingCard.question, chosen)); } catch { /* 卡片更新失败不连累选择本身 */ }
            }
            // ② 选择作为用户输入走正常流水线（合成 text 消息·msgid 唯一·过串行队列）
            const synthMsg: WecomBotMessage = {
              msgid: 'card-' + randomUUID(),
              msgtype: 'text',
              text: `我选择：${chosen}`,
              fromUserId: ev.fromUserId,
              chattype: 'single',
            };
            log.info(`企微方案卡点选：「${chosen}」→ 走正常对话流水线`);
            void this.queue.run(pendingCard.connKey, () => this.handleMessage(ctx, synthMsg, reqId));
          } else {
            log.info(`企微方案卡事件：key=${card.key} 超选项范围（${pendingCard.items.length} 项），忽略`);
          }
        } else {
          log.info(`企微卡片事件（字段校准/过期卡）：body=${JSON.stringify(frame.body || {}).slice(0, 300)}`);
        }
      } else {
        log.info(`企微事件回调（未处理类型）：eventtype=${ev?.eventtype || '?'}`);
      }
    } else if (frame.cmd && !/ping|pong/i.test(frame.cmd)) {
      // 订阅后收到的**未识别** cmd 帧：记 cmd + 顶层/ body 字段名（不含正文），供首次真机校准
      // （万一真机 msg_callback 的 cmd 名或外层结构与逆向不符——同 bot_info 那次校准做法）。
      log.info(
        `企微未识别帧（校准）：cmd=${frame.cmd} keys=[${Object.keys(frame).join(',')}] bodyKeys=[${Object.keys(frame.body || {}).join(',')}]`,
      );
    }
    // ping 响应 → 忽略
  }

  // isDuplicate 已收口至 gateway-common.ts（2026-08-28·共享版逐字对齐）

  /** 发一条带 req_id 的命令并等服务端回帧（按 req_id 关联；超时拒绝）。供分片上传 init/chunk/finish 用。 */
  private sendAndWait(ws: RawWebSocket, frameJson: string, reqId: string, timeoutMs = 15_000): Promise<WecomFrame> {
    return new Promise<WecomFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error('企微命令响应超时'));
      }, timeoutMs);
      this.pending.set(reqId, (f) => {
        clearTimeout(timer);
        this.pending.delete(reqId);
        resolve(f);
      });
      try {
        ws.send(frameJson);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(e as Error);
      }
    });
  }

  /**
   * 分片上传一个文件到企微临时素材，返回 media_id（官方 aibot_upload_media_init/chunk/finish）。
   * 256KB/片、≤100 片、≤20MB；用 bot 长连接鉴权（扫码 bot 可用）。上传响应字段名多字段兜底 + 原始入日志（真机校准）。
   * 任一步失败抛错，由上层回退为「网页交付物」文字提示，绝不影响已发出的文本回复。
   */
  private async uploadFile(ws: RawWebSocket, buf: Buffer, filename: string, type = 'file'): Promise<string> {
    const CHUNK = 256 * 1024;
    const totalChunks = Math.max(1, Math.ceil(buf.length / CHUNK));
    const md5 = createHash('md5').update(buf).digest('hex');
    const initReq = genReqId();
    const initResp = await this.sendAndWait(ws, buildUploadInit(initReq, type, filename, buf.length, totalChunks, md5), initReq);
    if (typeof initResp.errcode === 'number' && initResp.errcode !== 0)
      throw new Error(`init errcode=${initResp.errcode} ${initResp.errmsg || ''}`);
    const uploadId = pickUploadId(initResp);
    log.info(`企微上传init(校准)：uploadId=${uploadId ? '有' : '无'} 原始=${JSON.stringify(initResp).slice(0, 180)}`);
    if (!uploadId) throw new Error('未取得 upload_id');
    for (let i = 0; i < totalChunks; i++) {
      const slice = buf.subarray(i * CHUNK, Math.min((i + 1) * CHUNK, buf.length));
      const cReq = genReqId();
      const cResp = await this.sendAndWait(ws, buildUploadChunk(cReq, uploadId, i, slice.toString('base64')), cReq);
      if (typeof cResp.errcode === 'number' && cResp.errcode !== 0)
        throw new Error(`分片${i} errcode=${cResp.errcode} ${cResp.errmsg || ''}`);
    }
    const finReq = genReqId();
    const finResp = await this.sendAndWait(ws, buildUploadFinish(finReq, uploadId), finReq);
    const mediaId = pickMediaId(finResp);
    log.info(`企微上传finish(校准)：mediaId=${mediaId ? '有' : '无'} 原始=${JSON.stringify(finResp).slice(0, 180)}`);
    if (!mediaId) throw new Error('未取得 media_id');
    return mediaId;
  }

  /** 完整文件名（带磁盘真实扩展名，企微据此判类型；Word/Excel/PPT/PDF 等均可）。 */
  // fileNameWithExt 已收口至 channel-products（2026-08-28 体检·三份逐字同）

  /** ★企微 CDN 媒体 AES 解密（官方文档 developer.work.weixin.qq.com/document/path/101463「多媒体资源解密」原文规格：
   *   AES-256-CBC · 数据采用 PKCS#7 填充至 32 字节的倍数 · IV 初始向量 16 字节取 aeskey 前 16 字节 · 每个 URL 的 aeskey 唯一）。
   * ★2026-08-29 官方文档对齐后定位此前 16 方案全败的真因：企微 PKCS#7 按**块 32** 填充（微信系官方 SDK PKCS7Encoder block_size=32 惯例），
   *   pad 值可达 32；而 Node decipher 默认 autoPadding 只认 1..16 → final() 必抛 BAD_DECRYPT → 全被 tryAES 吞成 null。
   *   ⇒ setAutoPadding(false) 关自动剥填充、手动剥（1..32），密钥候选×模式照旧逐一试；成功判据：图片魔数 / 已知文件魔数 / 合法填充。 */
  private static decryptMedia(buf: Buffer, aeskey: string, kind: 'image' | 'file'): Buffer | null {
    const isImage = (d: Buffer): boolean => !!sniffImageMime(d); // 五格式魔数一处真源（channel-products·含 <12 字节拒判，口径与原内联版一致）
    // 已知文件魔数（文件分支的成功判据·错钥乱码碰巧过填充校验的概率≈0.4%·再过魔数即近乎为零）
    const isKnownFile = (d: Buffer): boolean => {
      if (d.length < 8) return false;
      const a = d.toString('ascii', 0, 4);
      const h = d.subarray(0, 8).toString('hex');
      return a.startsWith('%PDF') || a.startsWith('PK') // zip 系：docx/xlsx/pptx/zip
        || h.startsWith('d0cf11e0a1b11ae1') // OLE 系：doc/xls/ppt 旧格式
        || h.startsWith('377abcaf271c') // 7z
        || h.startsWith('526172211e07') || h.startsWith('52617272211a') // rar4/rar5
        || a.startsWith('RIFF') // wav/avi
        || a.startsWith('OggS') || a.startsWith('fLaC') || a.startsWith('ID3') || h.startsWith('fffb') || h.startsWith('fff3') // 音频
        || h.startsWith('1a45dfa3'); // mkv/webm
    };
    // ★手动剥 PKCS#7（块 32：pad ∈ 1..32·末 pad 字节全等 pad 才算合法）
    const stripPad = (out: Buffer): Buffer | null => {
      if (!out.length) return null;
      const pad = out[out.length - 1];
      if (pad < 1 || pad > 32) return null;
      for (let i = out.length - pad; i < out.length; i++) if (out[i] !== pad) return null;
      return out.subarray(0, out.length - pad);
    };
    const dec = (key: Buffer, iv: Buffer | null, data: Buffer): Buffer | null => {
      try {
        const d = iv !== null
          ? createDecipheriv('aes-256-cbc', key, iv)
          : createDecipheriv('aes-256-ecb', key, null as unknown as Buffer);
        d.setAutoPadding(false); // ★官方规格填充块=32·Node 默认只剥 ≤16 会误抛 BAD_DECRYPT——必须关自动手动剥
        return Buffer.concat([d.update(data), d.final()]);
      } catch { return null; }
    };
    const accept = (out: Buffer | null, label: string): Buffer | null => {
      if (!out) return null;
      const stripped = stripPad(out);
      const cands: Buffer[] = [];
      if (stripped) {
        cands.push(stripped);
        // 回调消息格式变体一并兼容：16B 随机前缀 + 4B 大端长度 + 内容（EncodingAESKey 模式惯例）
        if (stripped.length > 20) {
          const n = stripped.readUInt32BE(16);
          if (n > 0 && n <= stripped.length - 20) cands.push(stripped.subarray(20, 20 + n));
        }
      }
      for (const c of cands) {
        if (isImage(c) || isKnownFile(c)) { log.info(`企微AES解密成功：${label}（${c.length} bytes·魔数校验通过）`); return c; }
      }
      // 文件形态：aibot 只有 url+aeskey 无文件名/魔数可校 → 填充合法即按解密成功交付（乱码误判概率≈0.4%·引擎读不出会如实说）
      if (kind === 'file' && stripped) { log.info(`企微AES解密成功：${label}（${stripped.length} bytes·PKCS#7 填充合法·按内容交付）`); return stripped; }
      return null;
    };
    // 密钥候选（按可能性排序；只记格式不落密钥本体——安全红线）
    const keys: Array<{ label: string; key: Buffer }> = [];
    if (aeskey.length === 43) { try { const k = Buffer.from(aeskey + '=', 'base64'); if (k.length === 32) keys.push({ label: '标准43字符', key: k }); } catch { /* */ } }
    try { const k = Buffer.from(aeskey, 'base64'); if (k.length >= 16) keys.push({ label: 'base64解码', key: k }); } catch { /* */ }
    if (/^[0-9a-fA-F]{64}$/.test(aeskey)) keys.push({ label: 'hex解码', key: Buffer.from(aeskey, 'hex') });
    keys.push({ label: 'utf8原文', key: Buffer.from(aeskey, 'utf8').subarray(0, 32) });
    keys.push({ label: 'sha256派生', key: createHash('sha256').update(aeskey).digest() });
    const charsetOf = (s: string): string => (/^[0-9a-fA-F]+$/.test(s) ? 'hex样式' : /^[A-Za-z0-9+/=_-]+$/.test(s) ? 'base64样式' : '其他');
    if (buf.length < 16 || buf.length % 16 !== 0) {
      log.info(`企微AES解密：密文长度非 16 倍数（${buf.length}B）·密钥格式=${aeskey.length}字符/${charsetOf(aeskey)}`);
      return null;
    }
    for (const { label, key } of keys) {
      const k = key.length >= 32 ? key.subarray(0, 32) : Buffer.concat([key, Buffer.alloc(32 - key.length)]);
      const got =
        accept(dec(k, k.subarray(0, 16), buf), `${label}+CBC(IV=key前16·官方规格)`) ||
        accept(dec(k, Buffer.alloc(16), buf), `${label}+CBC(零IV)`) ||
        accept(dec(k, k.subarray(k.length - 16), buf), `${label}+CBC(IV=key后16)`) ||
        (buf.length > 16 ? accept(dec(k, buf.subarray(0, 16), buf.subarray(16)), `${label}+CBC(IV=密文前16)`) : null) ||
        accept(dec(k, null, buf), `${label}+ECB`);
      if (got) return got;
    }
    log.warn(`企微AES解密：所有密钥候选(${keys.length}种)×模式仍未通过校验（密钥格式=${aeskey.length}字符/${charsetOf(aeskey)}·密文=${buf.length}B）`);
    return null;
  }

  private async handleMessage(ctx: ConnCtx, msg: WecomBotMessage, reqId: string | undefined): Promise<void> {
    // 先按 msgid 去重（企微可能重投）——放最前，避免重复回复/重复兜底。
    if (msg.msgid && isDuplicateMessage(this.seen, `mid:${ctx.channelId}:${msg.msgid}`, DEDUP_TTL_MS)) return;
    // 排除群聊（用户 2026-06-23 明确要求「只回一对一好友、排除群信息」）：企微回调 chattype='single'|'group'，
    //   group 一律不自动回——AI 在群里乱回既打扰又招风控；single / 未知（私聊）才往下走。日后要群内回复再加通道开关。
    if (isGroupChat(msg.chattype)) {
      log.info(`企微群消息已跳过（排除群信息）：chattype=${msg.chattype} from=${(msg.fromUserId || '').slice(0, 6)}…`);
      return;
    }
    // text 类型→正文；voice/audio→企微自带识别的文字（pickVoiceText 探取，企微开了语音转文字才有）。
    let text = botMessageText(msg);
    // ★来图识别预接（2026-08-29·aibot 协议无官方字段文档→多字段兜底探直链）：探到直链→拉字节→识图+落记录；
    //   探不到（media_id 形态等）→ 打字段校准日志（真机发一张即校准）+ 如实回，绝不硬猜。
    let inboundImage = '';
    let detectedMime = ''; // 图片实际 MIME（保存/记录用·不再硬编码 PNG）
    let extraImages: string[] = []; // ★多图（官方 mixed.msg_item 可含多张·2026-08-29 补齐）：第 2 张起在这里（第 1 张走 inboundImage 兼容单图路径）
    let inboundFile: { name: string; mime: string; dataUrl: string } | null = null;
    let inboundFileUrl: string | undefined;
    let inboundImageUrl: string | undefined; // 提前声明（文件格式图片路径也用）
    if ((msg.msgtype === 'image' || (msg.msgtype === 'mixed' && (msg.imageUrls?.length || msg.imageUrl))) && !inboundImage) {
      const sid0 = 'owlagent_' + randomUUID().replace(/-/g, '');
      const isMixed = msg.msgtype === 'mixed'; // ★图文混排：文本段已进正文·图片段同样下载+解密+识图（官方 path/100719 mixed.msg_item）
      // ★单图与混排多图归一成一条环线（≤8 张·与引擎附件口径一致）；一张失败不连累其余。
      const targets = (msg.imageUrls?.length ? msg.imageUrls : (msg.imageUrl ? [{ url: msg.imageUrl, aesKey: msg.imageAesKey }] : [])).slice(0, 8);
      for (let gi = 0; gi < targets.length; gi++) {
        const g = targets[gi];
        try {
          const resp = await fetch(g.url, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死串行队列
          const contentType = (resp.headers.get('content-type') || '').toLowerCase();
          if (!resp.ok) { log.info(`企微图片下载[${gi + 1}/${targets.length}]：status=${resp.status}，跳过这张`); continue; }
          let buf: Buffer = Buffer.from(await resp.arrayBuffer());
          log.info(`企微图片下载[${gi + 1}/${targets.length}]：content-type=${contentType} bytes=${buf.length} aeskey=${g.aesKey ? '有' : '无'} 前32字节=[${buf.subarray(0, 32).toString('hex')}]`);
          // ★AES 解密（2026-08-29 真机根因：企微 CDN 图片是 AES-256-CBC 加密的·image{url,aeskey} 的 aeskey 是密钥）
          if (g.aesKey) {
            const decrypted = WecomGateway.decryptMedia(buf, g.aesKey, 'image');
            if (decrypted) {
              log.info(`企微图片[${gi + 1}] AES 解密成功：${buf.length} → ${decrypted.length} bytes，前16字节=[${decrypted.subarray(0, 16).toString('hex')}]`);
              buf = Buffer.from(decrypted);
            } else {
              log.warn(`企微图片[${gi + 1}] AES 解密失败（密钥格式=${g.aesKey.length}字符），用原始数据尝试`);
            }
          }
          // ★Content-Type 校验：image/* 直接过；application/octet-stream + 有 aeskey 也过（企微 CDN 加密图就是 octet-stream）
          const ctOk = contentType.includes('image/') || (contentType.includes('octet-stream') && !!g.aesKey);
          if (!ctOk) {
            log.info(`企微图片[${gi + 1}] Content-Type 不是 image/* 且无 aeskey（${contentType}），不进引擎`);
            continue;
          }
          if (buf.length >= 64 && buf.length < 12 * 1024 * 1024) {
            // ★严格魔数校验（2026-08-29 真机修复：企微 CDN 可能返回错误页/加密数据→此前默认当 WEBP 发引擎→模型 API 400）
            let mime = sniffImageMime(buf);
            // ★JPEG 完整性：必须以 FFD9 结尾（截断/加密的 JPEG 模型会 400）
            if (mime === 'image/jpeg' && !(buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9)) {
              log.info(`企微来图[${gi + 1}] JPEG 不完整（末2字节=[${buf.subarray(buf.length - 2).toString('hex')}]，应为 ffd9），不进引擎`);
              mime = ''; // 清空→不走识图
            }
            if (mime) {
              // ★超大图不再拒收（2026-08-29·铁律0 对齐主对话）：主对话前端上传前已把图压到 1568px，
              //   外部通道来图是平台原图——引擎入口 enrich 已统一按同口径等比压（attachops.normalize_chat_images），
              //   这里只管交给引擎，绝不再让用户「发小一点的」。
              const du = `data:${mime};base64,${buf.toString('base64')}`;
              if (!inboundImage) { inboundImage = du; detectedMime = mime; } else extraImages.push(du);
              log.info(`企微来图[${gi + 1}]通过校验：MIME=${mime}, ${buf.length} bytes, 魔数=[${buf.subarray(0, 4).toString('hex')}]${buf.length > 4 * 1024 * 1024 ? '（大图·引擎入口将等比压到 1568px）' : ''}`);
            } else {
              log.info(`企微图片[${gi + 1}]下载后魔数校验失败（不是有效图片）：前12字节=[${buf.subarray(0, 12).toString('hex')}] 长度=${buf.length}——可能是错误页或加密数据`);
            }
          }
        } catch (e) {
          log.warn(`企微图片直链拉取失败[${gi + 1}/${targets.length}]：${(e as Error).message}`);
        }
      }
      if (inboundImage) {
        text = isMixed
          ? (text ? text + `\n（另发来${extraImages.length ? (extraImages.length + 1) + ' 张图片' : '一张图片'}，请看图后回应）` : `（我发来${extraImages.length ? (extraImages.length + 1) + ' 张图片' : '一张图片'}，请看图后回应）`)
          : '（我发来一张图片，请看图后回应）';
        if (ctx.ws && !ctx.stopped && reqId) {
          try { ctx.ws.send(buildRespondText('🖼 收到图片，正在看…', reqId, sid0, true)); } catch { /* 回执失败不影响 */ }
        }
      }
      if (!inboundImage && !isMixed) {
        // 字段校准（只记字段名·不含正文/链接），真机发一张图即可对准字段后补接 media_id 形态。
        log.info(`企微图片未探到直链（字段校准）：image{${msg.imageKeys || '?'}}`);
        if (ctx.ws && !ctx.stopped && reqId) {
          try { ctx.ws.send(buildRespondText('这张图我这边还没适配好——先打个字描述一下，或到 OwlAgent 网页端发给我～', reqId, sid0, true)); } catch { /* 忽略 */ }
        }
        return;
      }
    }
    // ★来文件（2026-08-29·msgtype='file'）：aibot 协议无官方文档→探取 file 字段 URL/直链；
    //   探到→下载→dataUrl 进引擎读内容（引擎 enrich 就地抽字·PDF/Word/Excel 全支持）；探不到→校准日志+如实回。
    //   2026-08-31 图文配对：mixed 形态带 fileUrl（文字+文件合并批次）也进本分支，文本改附加式（指令不丢）。
    if (msg.msgtype === 'file' || (msg.msgtype === 'mixed' && msg.fileUrl)) {
      const sid0 = 'owlagent_' + randomUUID().replace(/-/g, '');
      // ★用 parseBotMessage 已提取的 fileUrl/fileAesKey（不再读 raw.file——接口没这字段·此前恒 undefined 导致无反应）
      const fileUrl = msg.fileUrl || undefined;
      const fileAesKey = msg.fileAesKey || undefined;
      log.info(`企微来文件：fileUrl=${fileUrl ? fileUrl.slice(0, 60) + '…' : '(无)'} aeskey=${fileAesKey ? '有' : '无'}`);
      if (typeof fileUrl === 'string' && fileUrl) {
        try {
          const resp = await fetch(fileUrl, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死串行队列
          if (resp.ok) {
            let buf: Buffer = Buffer.from(await resp.arrayBuffer());
            log.info(`企微来文件下载：${resp.status} ${buf.length} bytes content-type=${(resp.headers.get('content-type') || '').slice(0, 50)}`);
            // ★AES 解密（同图片·企微 CDN 文件也是加密的）
            if (fileAesKey) {
              const decrypted = WecomGateway.decryptMedia(buf, fileAesKey, 'file');
              if (decrypted) {
                log.info(`企微来文件 AES 解密成功：${buf.length} → ${decrypted.length} bytes，前16字节=[${decrypted.subarray(0, 16).toString('hex')}]`);
                buf = Buffer.from(decrypted);
              } else {
                log.warn(`企微来文件 AES 解密失败（密钥格式=${fileAesKey.length}字符·密文=${buf.length}B）`);
              }
            }
            if (buf.length >= 16 && buf.length < 60 * 1024 * 1024) { // 60MB＝与主对话附件上限一致（前端 MAX_FILE_MB·铁律0 不弱化）
              // ★按解密后真实字节嗅探格式给文件名+MIME（2026-08-29 真机修复：企微 aibot file 消息只有 {url,aeskey}
              //   **没有文件名**，而引擎按文件名扩展名选解析器——此前恒「文件/octet-stream」→ 引擎认不出
              //   docx/pptx、抽不出文字（用户真机：发 PPT/Word 只识别出内嵌图片、文字全丢）。）
              const sniffed = sniffIncomingFile(buf);
              const fileName = sniffed.name;
              const ext = sniffed.ext;
              const mime = sniffed.mime;
              log.info(`企微来文件嗅探：${fileName}（${ext}）`);
              // ★文件格式的图片（.png/.jpg/.gif/.webp）→ 走识图路径（images）而不是读文档（files）
              const imgExts = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
              if (imgExts.includes(ext)) {
                log.info(`企微来文件（图片格式 ${ext}）：下载成功 ${buf.length} bytes，走识图路径`);
                // 严格魔数校验
                const imgMime = sniffImageMime(buf);
                if (imgMime) {
                  inboundImage = `data:${imgMime};base64,${buf.toString('base64')}`;
                  // 附加式（图文配对合并批次：指令文字不丢·2026-08-31）
                  text = text ? text + '\n（另发来一张图片，请看图后回应）' : '（我发来一张图片，请看图后回应）';
                  // 落媒体库图片卡
                  if (this.media) {
                    try {
                      const fUrl = this.media.save(ctx.workspaceKey, buf.toString('base64'), imgMime);
                      inboundImageUrl = fUrl;
                    } catch { /* 落盘失败不影响识图 */ }
                  }
                  if (ctx.ws && !ctx.stopped && reqId) {
                    try { ctx.ws.send(buildRespondText('🖼 收到图片，正在看…', reqId, sid0, true)); } catch { /* */ }
                  }
                  // 跳过文件处理（已走图片路径）
                  inboundFile = null;
                } else {
                  log.info(`企微来文件（图片格式 ${ext}）魔数校验失败：[${buf.subarray(0, 12).toString('hex')}]`);
                }
              } else {
                log.info(`企微来文件：下载成功 ${buf.length} bytes (${fileName})，进引擎读取`);
                // 附加式（图文配对合并批次：指令文字不丢·2026-08-31；单文件时与原行为逐字节一致）
                text = text ? text + `\n（另发来一份文件「${fileName}」，请读后回应）` : `（我发来一份文件「${fileName}」，请读后回应）`;
                inboundFile = { name: fileName, mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
              }
              // 落媒体库 → in 文件卡
              if (this.media) {
                try {
                  const fUrl = this.media.saveFileB64(ctx.workspaceKey, buf.toString('base64'), ext.replace(/[^a-z0-9]/g, '') || 'bin', mime, fileName);
                  inboundFileUrl = fUrl;
                } catch { /* 落盘失败不影响引擎读 */ }
              }
              if (ctx.ws && !ctx.stopped && reqId) {
                try { ctx.ws.send(buildRespondText('📄 收到文件，正在读…', reqId, sid0, true)); } catch { /* 回执失败不影响 */ }
              }
            }
          }
        } catch (e) {
          log.warn(`企微文件下载失败：${(e as Error).message}`);
        }
      }
      if (!inboundFile) {
        if (!text) {
          const fileKeys = 'url,aeskey'; // 企微 aibot file 消息固定这两个字段（真机日志确认）
          log.info(`企微来文件未探到直链（字段校准）：file{${fileKeys}} topKeys=[${Object.keys(msg as unknown as Record<string, unknown>).join(',')}]`);
          if (ctx.ws && !ctx.stopped && reqId) {
            try { ctx.ws.send(buildRespondText('收到您的文件～我这边读文件的能力还在升级中，先打字告诉我文件里的关键内容～', reqId, sid0, true)); } catch { /* 忽略 */ }
          }
          return;
        }
        // 合并批次里附件没拿到：指令文字照走（2026-08-31·引擎照实说没收到附件，绝不连文字一起吞）
      }
    }
    // ★来视频（2026-08-29·官方 path/100719：video{url[,aeskey]}·100MB 内·仅单聊）：下载+AES 解密 →
    //   落媒体库文件卡 + dataUrl 进引擎（引擎能读就读·读不了会如实说·绝不静默）；探不到直链→校准日志+如实回。
    if (msg.msgtype === 'video' || (msg.msgtype === 'mixed' && msg.videoUrl)) {
      const sid0 = 'owlagent_' + randomUUID().replace(/-/g, '');
      const videoUrl = msg.videoUrl || undefined;
      log.info(`企微来视频：videoUrl=${videoUrl ? videoUrl.slice(0, 60) + '…' : '(无)'} aeskey=${msg.videoAesKey ? '有' : '无'}`);
      if (videoUrl) {
        try {
          const resp = await fetch(videoUrl, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死串行队列
          if (resp.ok) {
            let buf: Buffer = Buffer.from(await resp.arrayBuffer());
            log.info(`企微来视频下载：${resp.status} ${buf.length} bytes content-type=${(resp.headers.get('content-type') || '').slice(0, 50)}`);
            if (msg.videoAesKey) {
              const decrypted = WecomGateway.decryptMedia(buf, msg.videoAesKey, 'file');
              if (decrypted) {
                log.info(`企微来视频 AES 解密成功：${buf.length} → ${decrypted.length} bytes，前16字节=[${decrypted.subarray(0, 16).toString('hex')}]`);
                buf = Buffer.from(decrypted);
              } else {
                log.warn(`企微来视频 AES 解密失败（密钥格式=${msg.videoAesKey.length}字符·密文=${buf.length}B）`);
              }
            }
            if (buf.length >= 16 && buf.length < 100 * 1024 * 1024) { // 官方上限 100MB
              const mime = 'video/mp4';
              // 附加式（图文配对合并批次：指令文字不丢·2026-08-31）
              text = text ? text + '\n（另发来一段视频，请读后回应）' : '（我发来一段视频，请读后回应）';
              inboundFile = { name: '视频.mp4', mime, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
              if (this.media) {
                try { inboundFileUrl = this.media.saveFileB64(ctx.workspaceKey, buf.toString('base64'), 'mp4', mime, '视频.mp4'); } catch { /* 落盘失败不影响 */ }
              }
              if (ctx.ws && !ctx.stopped && reqId) {
                try { ctx.ws.send(buildRespondText('🎬 收到视频，正在读…', reqId, sid0, true)); } catch { /* 回执失败不影响 */ }
              }
            }
          }
        } catch (e) {
          log.warn(`企微视频下载失败：${(e as Error).message}`);
        }
      }
      if (!inboundFile) {
        if (!text) {
          log.info(`企微来视频未探到直链（字段校准）：msgtype=video`);
          if (ctx.ws && !ctx.stopped && reqId) {
            try { ctx.ws.send(buildRespondText('收到您的视频～我这边读视频的能力还在升级中，先用文字告诉我视频里的关键内容～', reqId, sid0, true)); } catch { /* 忽略 */ }
          }
          return;
        }
        // 合并批次里附件没拿到：指令文字照走（2026-08-31·同上，绝不连文字一起吞）
      }
    }
    // ★引用消息（官方 path/100799/100719：quote{msgtype,...}——用户引用某条消息再回复）：摘要拼进上下文，
    //   AI 才知道用户在针对哪条说话（与主对话「引用回复」同体验·绝不丢上下文）。
    if (msg.quoteText) {
      text = (text ? text + '\n' : '') + `（我引用了这条消息：${msg.quoteText}）`;
    }
    // ★引用的是图片 → 下载+解密后随附件进引擎（「引用这张图追问」时 AI 真看得见那张图·2026-08-29 第十四轮）。
    if (msg.quoteImage) {
      try {
        const resp = await fetch(msg.quoteImage.url, { signal: AbortSignal.timeout(240_000) }); // ★4 分钟超时（慢网大文件也要能下完·用户 2026-08-29）；挂起绝不堵死串行队列
        const ctQ = (resp.headers.get('content-type') || '').toLowerCase();
        if (resp.ok) {
          let qbuf = Buffer.from(await resp.arrayBuffer());
          log.info(`企微引用图下载：${ctQ} ${qbuf.length} bytes aeskey=${msg.quoteImage.aesKey ? '有' : '无'}`);
          if (msg.quoteImage.aesKey) {
            const qdec = WecomGateway.decryptMedia(qbuf, msg.quoteImage.aesKey, 'image');
            if (qdec) { qbuf = Buffer.from(qdec); } else { log.warn(`企微引用图 AES 解密失败（密钥格式=${msg.quoteImage.aesKey.length}字符）`); }
          }
          const qmime = sniffImageMime(qbuf);
          if (qmime && qbuf.length >= 64 && qbuf.length < 12 * 1024 * 1024) {
            extraImages.push(`data:${qmime};base64,${qbuf.toString('base64')}`);
            log.info(`企微引用图通过校验：MIME=${qmime}, ${qbuf.length} bytes（随附件进引擎）`);
          }
        }
      } catch (e) { log.warn(`企微引用图下载失败：${(e as Error).message}`); }
    }
    if (!text) {
      // 没正文 → 友好兜底，绝不静默（对齐个人微信/钉钉；这正是用户"发了没反应"的根因）。
      if (ctx.ws && !ctx.stopped && reqId) {
        const sid = 'owlagent_' + randomUUID().replace(/-/g, '');
        const tip = isVoiceMessage(msg)
          ? '这条语音我这边没拿到文字——麻烦您打字发我，或在企微里把语音转成文字后再发一遍～'
          : '这条消息我暂时没读到内容～麻烦重发一遍，或打字告诉我您想问什么～';
        try {
          ctx.ws.send(buildRespondText(tip, reqId, sid, true));
        } catch {
          /* 兜底发送失败只忽略 */
        }
      }
      return;
    }
    if (!msg.msgid && isDuplicateMessage(this.seen, `txt:${ctx.channelId}:${msg.fromUserId ?? ''}:${text}`, DEDUP_TTL_MS)) return;
    // ★短窗同文重发合并（T33·2026-09-03）：通道没秒回时用户会连发同文（真机 10 分钟 14 次）——
    //   有 msgid 的重发是**新消息 id**，msgid 去重拦不住；这里按「同人同文 5 分钟窗」合并：首条已在串行队列里跑，
    //   重复条静默丢弃（日志留痕），绝不重复驱动引擎/重复回答。窗口外再发＝新指令，正常受理。
    if (text && isDuplicateMessage(this.seenResend, `rtxt:${ctx.channelId}:${msg.fromUserId ?? ''}:${text}`, 300_000)) {
      log.info(`企微短窗重复消息已合并（同人同文 5 分钟内）：from=${(msg.fromUserId ?? '').slice(0, 6)}… 文本长度=${text.length}`);
      return;
    }

    // 访问闸（§五 配对/审批·安全先行）：未授权发信人**不驱动引擎、不落记录、不触发补发**（防白嫖额度、防把主人产出漏发给陌生人）。
    // 默认全放行、零回归；仅当拥有者把此「角色+企微」切到 allowlist 才生效。企微发信人身份取 fromUserId。
    const senderId = msg.fromUserId || ctx.channelId;
    const gate = gateInbound(this.access, ctx.workspaceKey, 'wecom', senderId, { textPreview: text });
    if (!gate.allowed) {
      log.info(`企微拦下未授权发信人（访问闸 allowlist）：${ctx.workspaceKey}/${String(senderId).slice(0, 6)}…`);
      if (gate.notifyStranger && ctx.ws && !ctx.stopped && reqId) {
        const sid = 'owlagent_' + randomUUID().replace(/-/g, '');
        try { ctx.ws.send(buildRespondText(GATE_NOTICE, reqId, sid, true)); } catch { /* 一次性提示发送失败忽略 */ }
      }
      return;
    }

    log.info(`企微收到消息 from=${(msg.fromUserId ?? '').slice(0, 6)}… chattype=${msg.chattype} 类型=${msg.msgtype || '?'} 文本长度=${text.length}${inboundImage ? '（含图）' : ''}`);
    // ★记最近会话（主动推送 aibot_send_msg 需用户先发过消息·官方单聊 chatid=userid）：每次单聊来消息刷新。
    if (msg.fromUserId && !isGroupChat(msg.chattype)) {
      this.lastChat.set(ctx.workspaceKey, { chatid: msg.fromUserId, connKey: gatewayConnKey(ctx.workspaceKey, ctx.channelId), at: Date.now() });
      // ★T147：同一份会话对端也落盘（与飞书同款）——后端重启/更新后仍能算 20h 推送窗口，断线攒下的回复重连即可推出去。
      try { this.store.setLastPeer(ctx.workspaceKey, ctx.channelId, msg.fromUserId, Date.now()); } catch { /* 写盘失败不影响收发 */ }
    }
    // ★来图：落媒体库 → in 记录带图片卡（网页端「外部通道记录」直接看到对方发的图）。
    if (inboundImage && this.media) {
      try {
        inboundImageUrl = this.media.save(ctx.workspaceKey, inboundImage.split(',')[1] || '', detectedMime || 'image/png');
      } catch {
        /* 落盘失败不影响引擎识图（base64 已在手）·只是网页记录看不到这张图 */
      }
    }
    // in 记录装配（主记录 + 多图各一张卡）。T54：收口 gateway-inbound（三网关同源）。
    const wecomFromName = msg.fromUserId ? msg.fromUserId.slice(0, 6) + '…' : '企微用户';
    appendInboundRecord(this.reply.messages, ctx.workspaceKey, ctx.channelId, {
      text,
      fromName: wecomFromName,
      ...(inboundImageUrl ? { image: { url: inboundImageUrl, mime: detectedMime || 'image/png' } } : {}),
      ...(inboundFile && inboundFileUrl ? { file: { url: inboundFileUrl, name: inboundFile.name, mime: inboundFile.mime } } : {}),
    });
    // ★多图（mixed 官方可含多张）：第 2 张起各落一张 in 图片卡（记录层一条一图·网页端逐张可见）。
    appendInboundImageCards(this.reply.messages, this.media, ctx.workspaceKey, ctx.channelId, wecomFromName, extraImages,
      (du) => du.slice(5, du.indexOf(';')) || 'image/png');

    // 企微回复用 stream 流式：占位帧(finish:false)立即应答 + 最终帧(finish:true, 全量替换)。同一 streamId 关联、req_id 用回调的。
    // ⚠️ 维护不变量（"绝不静默"红线·#313 同源）：一旦下面发出占位帧(finish:false)，自此往下【每一条返回路径都必须最终发出一帧 finish:true】，
    //    否则好友会永久卡在"正在思考…"（生产环境还看不出来——像机器人没搭理人）。现有各路径都已满足：generateGatewayReply 已保证绝不抛、
    //    记忆回写已 try、出错/无内容/有正文/仅产物四个分支都各发了 finish:true、markdownToPlain 是纯字符串 replace 不会抛。
    //    v1.1 接「文件/图片、流式 stream」时若在"占位→收尾"之间新增可能抛错的代码，务必自行 try/catch 或在抛错路径补发 finish:true，别让这道红线漏回去。
    const streamId = 'owlagent_' + randomUUID().replace(/-/g, '');
    // 立即发占位帧——企微长连接需尽快应答；引擎生成耗时，先占位、生成完用同 stream 全量替换（同参考实现，避免迟到被丢）。
    if (ctx.ws && !ctx.stopped) {
      try {
        ctx.ws.send(buildRespondText('正在思考，请稍候…', reqId, streamId, false));
      } catch {
        /* 占位失败不影响：下面最终帧仍会发 */
      }
    }
    // 体验优化（对齐个人微信「长任务进度提醒」）：引擎 status 阶段事件→节流更新同一条 stream（finish:false），
    //   让用户看到"在干活"而非静止占位。stream 全量替换、不刷屏。T54：节流骨架收口 gateway-common.createProgressNotifier。
    const onProgress = createProgressNotifier({
      minIntervalMs: 3500, // ★3.5s 节流（≈17条/分钟）：企微单会话 30 条/分钟红线（回复+推送合计），给产物直发留足余量
      startedAt: Date.now(),
      blocked: () => ctx.stopped || !ctx.ws,
      buildLine: (s, mins) => `正在处理：${s}…${mins >= 1 ? `（已 ${mins} 分钟）` : ''}`,
      send: (line) => {
        try {
          ctx.ws!.send(buildRespondText(line, reqId, streamId, false));
        } catch {
          /* 进度更新失败不影响最终帧 */
        }
      },
    });
    // 引擎回复（generateGatewayReply 已保证绝不抛、异常一律收成 {error} 返回——见 gateway-reply 公开入口的兜底）；
    //   故这里裸 await 安全，下方 `r.error && !r.text` 分支即把占位 stream finish 掉、绝不让好友卡在"正在思考…"。
    // ★来图随附件进引擎识图、来文件/来视频随附件进引擎读内容（与主对话上传同款·只挂当轮）。
    //   2026-08-29 修复：此前只传 images——文件下载解密后从没进引擎（用户真机「发 word 没翻译」的另一半根因）。
    const r = await generateGatewayReply(this.reply, ctx.workspaceKey, ctx.channelId, text, WECOM_SCENE, onProgress, '企业微信', {
      ...((inboundImage || extraImages.length) ? { images: [inboundImage, ...extraImages].filter(Boolean) } : {}),
      ...(inboundFile ? { files: [{ name: inboundFile.name, mime: inboundFile.mime, dataUrl: inboundFile.dataUrl }] } : {}),
    });
    // 自我进化（对齐个人微信/网页端）：把引擎本轮要记的长期记忆/用户画像落库——否则企微里聊再多也"不长记性"（单源在 gateway-reply.persistGatewayMemory）。
    await persistGatewayMemory(this.reply.memory, ctx.workspaceKey, r);
    const ws = ctx.ws;
    if (!ws || ctx.stopped) {
      // ★T147 断线不丢回复：连接已断/已停，手机端这条发不出去了——但**绝不能丢**（此前是一句 return，回复原地蒸发）。
      //   正文 + 产物落网页记录（OwlAgent 窗口立刻可见）+ 排进补发队列（用户下次在企微说句话即由既有 drain 补发·
      //   或本通道重连时由 drainOnReconnect 直接推出去）。主动停的/纯错误无产出的只落记录不入队，绝不几小时后刷屏。
      const fe = r.error ? friendlyChannelError(r.error, { scene: '企业微信' }) : undefined;
      const res = salvageUndeliveredReply(
        { messages: this.reply.messages, media: this.media, pending: this.pendingDelivery, log, label: '企微', platform: 'wecom' },
        ctx.workspaceKey, ctx.channelId, r,
        { plainText: markdownToPlain(r.text || ''), errorText: fe && `${fe.text}${fe.next}`, errorKind: fe?.kind, rawError: fe?.raw },
      );
      log.warn(`企微连接已断/已停，本轮回复改走兜底：记录=${res.recorded} 入队=${res.queued}（${res.reason}）`);
      return;
    }
    if (r.error && !r.text) {
      log.warn(`企微引擎回复出错：${r.error}`);
      // ★T147 错误话术单源：人话 + 下一步走 friendlyChannelError（四网关同一把尺）；原文只进日志与网页记录「详情」。
      const fe = friendlyChannelError(r.error, { scene: '企业微信' });
      try {
        ws.send(buildRespondText(`${fe.text}${fe.next}`, reqId, streamId, true));
      } catch {
        /* 忽略 */
      }
      // 顺带补齐既有缺口：企微出错时此前网页记录里什么都没有（只有手机端那一句），排障没处看。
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
    let plain = markdownToPlain(r.text || '');
    // 补发（企微不支持到点主动推；其回复是"一条流式消息全量替换、不能另发独立消息"）：把待发的定时任务产出（文本 + 产物）拼进本次回复带出来（必达，防御式）。
    //   文本前置到回复里；产物引用（同源 URL）按 item 攒批，下面共享 helper 详细反解后随 deliverProducts 真发。
    //   T54：消费骨架收口 gateway-drain.drainPendingDeliveries；企微形态特殊（不能另发独立消息）——sendChunk 传「收集器」
    //   把段攒进本次回复、不传 pushProducts（完整批次带回，发送与记送达/出队都由同一结算 helper 判定）。
    // ★T141「先发后删」：产物由下方与公共 drain 相同的结算 helper 逐 item 决定 ack/fail。
    let pendingDrain: PendingDrainResult | null = null;
    if (this.pendingDelivery && this.pendingDelivery.has(ctx.workspaceKey, 'wecom')) {
      try {
        const parts: string[] = [];
        const dr = await drainPendingDeliveries(this.pendingDelivery, ctx.workspaceKey, 'wecom', '企业微信', log, {
          chunkMax: Number.MAX_SAFE_INTEGER, // 攒进本次回复而非逐段直发——这里不切段（切段口径随回复主体的 3000 段走）
          compose: (it) => {
            const t = (it.name ? `【${it.name}】\n` : '') + (it.text || '').trim();
            if (t.trim()) return t;
            // ★没留正文的补发件（只有文件）：给一句交代（用户 2026-08-31 真机「让做一张图，为什么又做了个 Word」——
            //   旧任务的文件被静默补发、用户完全不知道它从哪来的）。有文件才补说明；没文本也没文件的项跳过。
            if (it.files?.length) return `（早前任务的补发文件${it.name ? `「${it.name}」` : ''}——当时没能送达，这次一并给您）`;
            return '';
          },
          sendChunk: (c) => { parts.push(c); },
          skipEmpty: true,
          // T141：旧份被折叠/过期归档时，往来源任务补记一条运行笔记（不计运行次数），面板上看得见它去哪了。
          noteJobRun: (it, note) => {
            if (!it.jobId) return;
            try { this.reply.jobs?.noteRun(ctx.workspaceKey, it.jobId, { at: Date.now(), status: 'ok', summary: note }); } catch { /* 补记失败不影响补发 */ }
          },
        });
        pendingDrain = dr;
        if (parts.length) {
          const pre = parts.join('\n\n———\n\n');
          plain = plain.trim() ? pre + '\n\n———\n\n' + plain : pre;
        }
      } catch { /* 补发失败不连累正常回复 */ }
    }
    const hasProducts = (r.images?.length || 0) > 0 || (r.files?.length || 0) > 0 || (pendingDrain?.productBatches.length || 0) > 0;
    if (!plain.trim() && !hasProducts) {
      if (r.confirmRecalledDelivery) {
        r.confirmRecalledDelivery();
        try { ws.send(buildRespondText('早前补发内容已全部送达。', reqId, streamId, true)); } catch { /* 忽略 */ }
        return;
      }
      // 没正文也没产物 → 也要 finish 掉占位流，否则用户端一直"思考中"。
      // ★2026-08-31 用户真机「（这次没有可回复的内容）是怎么回事」：空回复必须留诊断——是引擎空答（模型返回空文本）
      //   还是有错被吞，日志里要能分辨（r.error/r.text/r.images 快照，不含正文）。
      log.warn(`企微引擎空回复（将发「没有可回复的内容」占位）：error=${r.error ? String(r.error).slice(0, 80) : '无'} textLen=${(r.text || '').length} images=${(r.images || []).length} files=${(r.files || []).length}`);
      try { ws.send(buildRespondText('（这次没有可回复的内容）', reqId, streamId, true)); } catch { /* 忽略 */ }
      return;
    }
    let textConfirmed = !plain.trim();
    // ① 先发文本（stream finish:true，已验证可用）+ 落网页记录'out'；产物失败绝不连累文本。
    if (plain.trim()) {
      log.info(`企微回发(stream)：streamId=${streamId.slice(0, 14)}… reqId=${reqId || '?'} 文本长度=${plain.length} 图${r.images?.length || 0} 文件${r.files?.length || 0}`);
      // ★超长分段（2026-08-29·对齐微信/钉钉/飞书）：企微 stream 未文档化长度上限，长文单帧有被截/被拒风险。
      //   首段用原 streamId（替换掉进度占位）、余段各起新 streamId 依次发，段间 ≥2.2s 防撞 30 条/分钟红线。
      const parts = chunkText(plain, 3000);
      // ★feedback.id＝本条 out 记录的 id（先于发送生成）：挂上后企微端这条回复带「有用/没用」入口，
      //   用户评价经 feedback_event 回调按同 id 写回该记录（2026-08-30·官方 101463·通道质量信号进用户分析）。
      const outId = randomUUID();
      let sentCount = 0;
      for (let pi = 0; pi < parts.length; pi++) {
        const sid = pi === 0 ? streamId : 'owlagent_' + randomUUID().replace(/-/g, '');
        const current = ctx.ws;
        if (!current || ctx.stopped) break;
        try {
          current.send(buildRespondText(parts[pi] + (pi < parts.length - 1 ? '\n（续…）' : ''), reqId, sid, true, undefined, outId));
          if (ctx.ws !== current || ctx.stopped) break;
          sentCount += 1;
        } catch (e) { log.warn(`企微回复发送失败（第${pi + 1}段）：${(e as Error).message}`); }
        if (pi < parts.length - 1 && !ctx.stopped) await new Promise((rs) => setTimeout(rs, 2200));
      }
      textConfirmed = parts.length > 0 && sentCount === parts.length;
      if (textConfirmed) r.markRecalledTextDelivered?.();
      this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: outId, direction: 'out', text: plain, ts: Date.now(), envelope: envelopeOf(r) }); // ★过程可见
    } else {
      // 只有产物没正文：finish 占位流（避免一直"思考中"），产物在下面单独发。
      try { ws.send(buildRespondText('已生成，请查收。', reqId, streamId, true)); } catch { /* 忽略 */ }
    }
    // ② 产物（图片/文件）：与个人微信一致——既落网页记录(media URL 供网页端显示)、又上传企微发到手机端。
    const products = await this.deliverProducts(ctx, reqId, r.images || [], r.files || []);
    r.markRecalledProductsDelivered?.(products.deliveredHashes);
    // ③ 补发排队的定时任务产物：与公共 drain 共用逐 item 结算，再复用 deliverProducts 真发到手机端。
    if (pendingDrain?.productBatches.length && this.pendingDelivery) {
      const phonePace = { phoneSentAt: 0 };
      try {
        const settled = await settlePendingProductBatches({
          pending: this.pendingDelivery,
          workspaceKey: ctx.workspaceKey,
          platform: 'wecom',
          media: this.media,
          batches: pendingDrain.productBatches,
          deliver: async (qp) => this.deliverProducts(ctx, reqId, qp.images, qp.files, phonePace),
        });
        for (const failure of settled.failed) {
          log.warn(`企微补发产物未送达（${failure.ownerId}·留队列重试）：${failure.error}`);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        pendingDrain.failProducts(message); // 引用留在队列，下次说话重来（绝不谎称已发）
        log.warn(`企微补发产物失败（引用留在队列下次重来）：${message}`);
      }
    }
    if (textConfirmed && products.confirmed) r.confirmRecalledDelivery?.();
    // ④ 方案选择卡（2026-08-30·官方模板卡片 button_interaction）：回复带 plans 时在企微里发可点选的卡片，
    //    替代「文字列表+回数字」——点按钮即按该方案继续（事件回调 template_card_event 驱动，见事件处理分支）。
    const plans = (r as { plans?: { question?: string; steps?: Array<{ question?: string; items?: Array<{ title: string }>; recommended?: number }> } }).plans;
    const step = plans?.steps?.[0];
    if (step?.items?.length && ctx.ws && !ctx.stopped && reqId) {
      const taskId = 'plan_' + randomUUID().replace(/-/g, '');
      const question = (plans?.question || step.question || '请选择一个方案').slice(0, 60);
      const items = step.items.map((it, i) => ({ title: it.title, recommended: step.recommended === i }));
      this.pendingCards.set(taskId, { workspaceKey: ctx.workspaceKey, channelId: ctx.channelId, connKey: gatewayConnKey(ctx.workspaceKey, ctx.channelId), question, items, at: Date.now() });
      // TTL 清扫（24h·与回复窗口同口径）：满 200 张或抽查到过期就清。
      if (this.pendingCards.size > 200) {
        for (const [k, v] of this.pendingCards) if (Date.now() - v.at > 24 * 3600_000) this.pendingCards.delete(k);
      }
      try {
        ctx.ws.send(buildRespondPlanCard(reqId, taskId, question, items));
        log.info(`企微方案卡已发：${items.length} 个选项（${question.slice(0, 20)}…）`);
      } catch (e) {
        log.warn(`企微方案卡发送失败：${(e as Error).message}——文字列表已在回复里，不影响选择`);
      }
    }
  }

  /**
   * 交付产物到企微两端（对齐个人微信）：每个图片/文件 → ① 存 MediaStore 落网页「外部通道记录」(kind=image/file，前端展示/下载)；
   * ② 经 aibot 分片上传拿 media_id → 发图片/文件消息到手机端。逐个独立 try/catch，任一失败不影响其它产物与已发文本。
   */
  private async deliverProducts(
    ctx: ConnCtx,
    reqId: string | undefined,
    images: Array<{ b64?: string; mime?: string; url?: string }>,
    files: Array<{ name?: string; mime?: string; ext?: string; b64?: string }>,
    pace?: { phoneSentAt: number },
  ): Promise<GatewayProductDeliveryResult> {
    // ok 保留旧 drain 口径；confirmed 是 recall 的严格逐项送达口径。
    let allOk = true;
    let confirmed = true;
    const deliveredHashes: string[] = [];
    const delivered = (product: object, buf: Buffer): void => {
      const hash = deliveryHashOf(product);
      if (hash) deliveredHashes.push(hash);
      this.pendingDelivery?.markDelivered(contentHash(buf));
    };
    // —— 图片 ——（引擎产图为 b64；http url 图暂不处理）
    // ★企微官方限流：单会话 30 条/分钟（回复+推送合计）、上传 30 次/分钟——多产物连发必撞。
    //   节奏：手机端每发一条隔 ≥2.2s（与进度流 3.5s 节流错开·留足余量）；网页记录不受限照常落。
    let phoneSentAt = pace?.phoneSentAt || 0;
    const markPhoneSent = (): void => {
      phoneSentAt = Date.now();
      if (pace) pace.phoneSentAt = phoneSentAt;
    };
    const pacePhone = async (): Promise<void> => {
      const gap = Date.now() - phoneSentAt;
      if (phoneSentAt && gap < 2200) await new Promise((r) => setTimeout(r, 2200 - gap));
    };
    const sendFrame = (frame: string): boolean => {
      const current = ctx.ws;
      if (!current || ctx.stopped) return false;
      current.send(frame);
      if (ctx.ws !== current || ctx.stopped) return false;
      markPhoneSent();
      return true;
    };
    for (const im of images) {
      if (ctx.stopped) { allOk = false; confirmed = false; break; }
      if (!im || !im.b64) { confirmed = false; continue; }
      let buf: Buffer;
      try { buf = Buffer.from(im.b64, 'base64'); } catch { confirmed = false; continue; }
      if (!buf.length) { confirmed = false; continue; }
      // 网页记录：存 media + 记 image 消息（前端「外部通道记录」据 kind/url 展示图）。T54 收口 gateway-products。
      recordImageProductToWeb({ media: this.media, messages: this.reply.messages, log, label: '企微' }, ctx.workspaceKey, ctx.channelId, im);
      // 手机端：分片上传(type=image) → media_id → 图片消息。
      if (ctx.ws && !ctx.stopped) {
        try {
          await pacePhone();
          const ext = /jpe?g/i.test(im.mime || '') ? 'jpg' : 'png';
          const mediaId = await this.uploadFile(ctx.ws, buf, `image_${Date.now()}.${ext}`, 'image');
          if (!sendFrame(buildRespondImage(reqId || genReqId(), mediaId))) throw new Error('企微图片消息未确认发出');
          delivered(im, buf);
          log.info(`企微已发图片到手机（${buf.length} 字节）`);
        } catch (e) { allOk = false; confirmed = false; log.warn(`企微发图片到手机失败：${(e as Error).message}`); }
      } else {
        allOk = false;
        confirmed = false;
      }
    }
    // —— 文件（Word/Excel/PPT/PDF 等）——
    for (const f of files) {
      if (ctx.stopped) { allOk = false; confirmed = false; break; }
      if (!f || !f.b64) { confirmed = false; continue; }
      let buf: Buffer;
      try { buf = Buffer.from(f.b64, 'base64'); } catch { confirmed = false; continue; }
      if (!buf.length) { confirmed = false; continue; }
      const name = fileNameWithExt(f);
      // 网页记录：存 media + 记 file 卡片。T54 收口 gateway-products。
      recordFileProductToWeb({ media: this.media, messages: this.reply.messages, log, label: '企微' }, ctx.workspaceKey, ctx.channelId, f);
      // 手机端：≤20MB → 分片上传(type=file) → media_id → 文件消息。
      if (ctx.ws && !ctx.stopped) {
        // ★音频（语音合成/克隆音色产物·mp3/wav/m4a 等 ≤2MB）→ 转 amr 走 voice 消息（官方 voice 仅收 amr）：
        //   手机端显示为语音条、点开即播（比文件形态体验好）；转码/上传失败一律退回文件形态，绝不丢产物。
        const isAudio = (f.mime || '').startsWith('audio/') || /^(mp3|wav|m4a|ogg|flac|aac)$/i.test(f.ext || '');
        if (isAudio && buf.length <= 20 * 1024 * 1024) {
          try {
            await pacePhone();
            const amr = await this.toAmr(buf, name);
            if (amr && amr.length <= 2 * 1024 * 1024) {
              const mediaId = await this.uploadFile(ctx.ws, amr, name.replace(/\.[^.]+$/, '') + '.amr', 'voice');
              if (!sendFrame(buildRespondVoice(reqId || genReqId(), mediaId))) throw new Error('企微语音消息未确认发出');
              delivered(f, buf);
              log.info(`企微已发语音条到手机《${name}》（amr ${amr.length} 字节·原生可播）`);
              continue;
            }
            log.warn(`企微语音条《${name}》转码后超限或为空（${amr ? amr.length : 0} 字节），退回文件形态`);
          } catch (e) {
            log.warn(`企微语音条《${name}》转码/上传失败（退回文件形态）：${(e as Error).message}`);
          }
        }
        // ★视频（mp4 ≤10MB·官方上限）→ 专用 video 消息：手机端点开即播（比文件形态体验好）；>10MB 或非 mp4 仍走文件。
        if ((f.ext || '').toLowerCase() === 'mp4' && buf.length <= 10 * 1024 * 1024) {
          try {
            await pacePhone();
            const mediaId = await this.uploadFile(ctx.ws, buf, name, 'video');
            if (!sendFrame(buildRespondVideo(reqId || genReqId(), mediaId, name.replace(/\.mp4$/i, '')))) throw new Error('企微视频消息未确认发出');
            delivered(f, buf);
            log.info(`企微已发视频消息到手机《${name}》（${buf.length} 字节·原生可播）`);
            continue;
          } catch (e) {
            log.warn(`企微发视频消息到手机《${name}》失败（退回文件形态）：${(e as Error).message}`);
          }
        }
        if (buf.length > 20 * 1024 * 1024) {
          confirmed = false;
          try { sendFrame(buildRespondText(`文件《${name}》超过 20MB，企业微信无法直接发送，可在网页端「交付物」下载。`, reqId, 'owlagent_' + randomUUID().replace(/-/g, ''), true)); } catch { /* 忽略 */ }
          continue;
        }
        try {
          await pacePhone();
          const mediaId = await this.uploadFile(ctx.ws, buf, name, 'file');
          if (!sendFrame(buildRespondFile(reqId || genReqId(), mediaId))) throw new Error('企微文件消息未确认发出');
          delivered(f, buf);
          log.info(`企微已发文件到手机《${name}》（${buf.length} 字节）`);
        } catch (e) {
          allOk = false;
          confirmed = false;
          log.warn(`企微发文件到手机《${name}》失败：${(e as Error).message}`);
          const note = `文件《${name}》已生成，可在网页端「交付物」下载（企微直发暂未成功）。`;
          try { sendFrame(buildRespondText(note, reqId, 'owlagent_' + randomUUID().replace(/-/g, ''), true)); } catch { /* 忽略 */ }
          try { // 卡在哪一步只挂在网页端这条提示上给主人看（2026-09-26·绝不发去企微）
            this.reply.messages.append(ctx.workspaceKey, ctx.channelId, { id: randomUUID(), direction: 'out', text: note, ts: Date.now(),
              envelope: { statuses: [`文件《${name}》没发进企业微信：${productSendFailReason((e as Error).message)}`], rawError: productSendFailRaw((e as Error).message) } });
          } catch { /* 记录失败不影响 */ }
        }
      } else {
        allOk = false;
        confirmed = false;
      }
    }
    return { ok: allOk, confirmed, deliveredHashes };
  }

  /** ★音频产物 → AMR（企微 voice 仅收 amr）：ffmpeg 转 8kHz 单声道 AMR-NB（语音条标准编码·随包 ffmpeg 自带
   *  libopencore_amrnb 已实测在列）。临时文件用完即清；失败抛错（调用方退回文件形态）。 */
  private async toAmr(buf: Buffer, name: string): Promise<Buffer | null> {
    const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || 'mp3').replace(/[^a-z0-9]/gi, '') || 'mp3';
    const tmpIn = path.join(os.tmpdir(), `oa-voice-${process.pid}-${Date.now()}.${ext}`);
    const tmpOut = tmpIn.replace(/\.[^.]+$/, '') + '.amr';
    try {
      fs.writeFileSync(tmpIn, buf);
      await new Promise<void>((resolve, reject) => {
        const p = spawn(ffmpegPath(), ['-y', '-i', tmpIn, '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', tmpOut], { stdio: 'ignore', windowsHide: true });
        p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit=${code}`))));
        p.on('error', reject);
        setTimeout(() => { try { p.kill(); } catch { /* 忽略 */ } reject(new Error('ffmpeg 转码超时')); }, 60_000).unref();
      });
      if (!fs.existsSync(tmpOut)) return null;
      return fs.readFileSync(tmpOut);
    } finally {
      for (const t of [tmpIn, tmpOut]) { try { fs.unlinkSync(t); } catch { /* 忽略 */ } }
    }
  }

  /**
   * ★T147 重连补推：断线期间兜底入队的回复，一连上就用官方主动推（aibot_send_msg）送出去，不必干等用户开口。
   * **只推「没有产物引用」的件**——企微产物直发原语要真实 req_id，重连时没有；伪造 req_id 等于谎称已发
   * （还会 markDelivered 把产物永久标成已送达＝真丢产物）。带产物的件整条不碰（正文也不推），留给「用户下次说话」
   * 的既有 drain 一次性发全——今天就是这个行为，零回归、零重复、零假交付。
   */
  private async drainOnReconnect(ctx: ConnCtx): Promise<void> {
    if (!this.pendingDelivery?.has(ctx.workspaceKey, 'wecom')) return;
    const t = this.resolvePushTarget(ctx.workspaceKey);
    if ('error' in t) return; // 无会话 / 超 20h 窗口 / 连接不在 → 老实等用户开口，绝不假装已推
    try {
      const dr = await drainPendingDeliveries(this.pendingDelivery, ctx.workspaceKey, 'wecom', '企业微信', log, {
        chunkMax: 6000, // 与 pushScheduled 同口径（官方 markdown content 20480 字节）
        pick: (it) => !it.files?.length, // ★只碰纯文本件（见方法头注释：绝不伪造 req_id 发产物）
        compose: composePendingItemWithHint,
        sendChunk: async (c) => {
          const r = await this.pushScheduled(ctx.workspaceKey, c);
          if (!r.ok) throw new Error(r.error || '推送失败'); // 抛错＝这段没发出去，公共件据此 fail（原位保留下次重来）
        },
        skipEmpty: true,
        stopped: () => ctx.stopped || !ctx.ws,
        logTail: '重连补推',
        // 不传 recordOut：pushScheduled 自己已落 out 记录，再落一条就重了。
      });
      if (dr.keptCount) log.info(`企微重连补推 ${dr.keptCount} 条断线期间攒下的回复：${ctx.workspaceKey}`);
    } catch (e) {
      log.warn(`企微重连补推失败（件留在队列·下次说话重来）：${(e as Error).message}`);
    }
  }
}
