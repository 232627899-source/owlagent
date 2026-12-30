// ★通道网关公共工具（2026-08-28 体检收口：三网关 5 个逐字相同方法抽单源·零行为变化）
// isDuplicate/key/stopLoop/stop/scheduleReconnect —— 此前钉钉/飞书/企微各抄一份·改一处漏两处。
// 2026-08-30 第二刀（台账「剩余大件」）：三官方长连接网关（企微/飞书/钉钉）的**连接生命周期族**
// syncAll/startLoop/stopLoop/stopByKey/stop + isLive/isAttempting/connectedAt/lastHeartbeat
// 原本三份逐字重复（只差平台名/ctx 工厂/就绪谓词）→ 抽成 OfficialWsGateway 基类，同一逻辑只留一处。
// 个人微信网关是另一机制（AbortController 轮询循环·status=connected 过滤），不属此族、不并入。

import { randomUUID } from 'node:crypto';
import type { ChannelsStore, ChannelStatus, PublicChannel } from './store.js';
import type { createLogger } from '../core/logger.js';
import { getLiveSession, abortLiveSession } from './progress.js';
import type { MediaStore } from '../media/store.js';
import type { ChannelMessagesStore } from './messages-store.js';
import type { PendingDeliveryStore } from '../jobs/pending-delivery.js';
import { contentHash, type ChannelProducts, type PendingProductRef } from './channel-products.js';
import { recordProductsToWeb } from './gateway-products.js';

/** 官方长连接网关的连接上下文公共面：ws 只要求「能 close」（各家自持具体类型：RawWS/LarkClient/ws）。 */
export interface GatewayConnCtx {
  workspaceKey: string;
  channelId: string;
  stopped: boolean;
  ws?: { close(): void };
  /** 真在线时间戳（就绪谓词为真时才有意义；各家在订阅成功/连接就绪时记）。 */
  connectedAt?: number;
  /** 最近心跳（收到服务端帧/事件时更新）。 */
  lastHeartbeat?: number;
  /** 连续失败次数（**只管日志降噪**，与退避用的 failures 各算各的）：连上即清零，见 bumpGatewayFailure。 */
  failStreak?: number;
}

/** 连续失败时每隔多少次记一条（首条之外）。与个人微信收消息循环同一口径。 */
export const GATEWAY_FAIL_LOG_EVERY = 20;

/**
 * 断线日志降噪（2026-09-19·真机：代理软件把企微连接拦坏的那 5 个小时，日志写了 1300 行同一句话——
 * 每失败一次两行、两个通道每分钟 4 行；断线本身界面上早有「连接异常」红标与收件箱提醒，日志再刷一遍只是噪声，
 * 还把真正该看的东西淹了）。口径与个人微信那条（2026-09-18）一致：
 *   首条必记（带真原因＝排障入口）→ 之后每 GATEWAY_FAIL_LOG_EVERY 次记一条（带累计数）→ 连上记一句「此前连续失败 N 次后自愈」。
 * **计数挂在连接上下文上、跨重连累计**（个人微信踩过的坑：计数写在每轮里面＝条条「第 1 次」、「已恢复」从没记上）。
 */
export function bumpGatewayFailure(ctx: GatewayConnCtx, every = GATEWAY_FAIL_LOG_EVERY): { log: boolean; streak: number } {
  const n = Math.max(1, Math.round(every));
  const streak = (ctx.failStreak || 0) + 1;
  ctx.failStreak = streak;
  return { log: streak === 1 || streak % n === 0, streak };
}

/** 连上了：把连续失败清零，返回此前连续失败了多少次（0＝本来就好好的，调用方就别多记一句）。 */
export function clearGatewayFailure(ctx: GatewayConnCtx): number {
  const streak = ctx.failStreak || 0;
  ctx.failStreak = 0;
  return streak;
}

/** 失败日志的统一尾注：第 2 条起说清「还在继续失败、记录已收敛」，免得用户以为只断过这两次。 */
export function failStreakNote(streak: number, every = GATEWAY_FAIL_LOG_EVERY): string {
  return streak > 1
    ? `（持续失败中·已连续 ${streak} 次；每 ${Math.max(1, Math.round(every))} 次记一条，连上后会记一句「已恢复」）`
    : '';
}

/** 连上时的「自愈」尾注（此前没连续失败过就是空串，连接日志一个字不变）。 */
export function recoveredNote(streak: number): string {
  return streak > 0 ? `（此前连续失败 ${streak} 次后自愈）` : '';
}

/**
 * ★官方长连接网关生命周期基类（企微/飞书/钉钉共用·2026-08-30 收口）：
 * 持 conns 表与进程级 stopped 旗标，统一「扫库存对账（syncAll）—拉起/停止单连接—真在线分层探针—进程级停止」。
 * 平台差异全在四个钩子：makeCtx（ctx 工厂）/ connect（建连主流程·含重连退避）/
 * connReady（就绪谓词：企微=订阅成功 / 飞书/钉钉=长连接就绪）/ onConnStop（停连接时的平台特有清理，默认无）。
 * 日志器由子类注入（保持各网关日志出处不变），平台名/中文名仅用于过滤与日志文案——行为与原三份逐字等价。
 */
export abstract class OfficialWsGateway<Ctx extends GatewayConnCtx> {
  protected conns = new Map<string, Ctx>();
  protected stopped = false;
  /** 连续失败时每隔多少次记一条日志（测试可调小，好在秒级窗口里把「第 N 条才记」验真）。 */
  protected failLogEvery = GATEWAY_FAIL_LOG_EVERY;

  constructor(
    protected readonly store: ChannelsStore,
    private readonly platform: string,
    private readonly label: string,
    protected readonly log: ReturnType<typeof createLogger>,
  ) {}

  /** 平台差异①：造各自的连接上下文（各家的 failures/starting/subscribed 等专有字段）。 */
  protected abstract makeCtx(workspaceKey: string, channelId: string): Ctx;
  /** 平台差异②：建连主流程（含断线重连退避；照常读写 this.conns / this.stopped）。 */
  protected abstract connect(ctx: Ctx): Promise<void>;
  /** 平台差异③：就绪谓词——ctx 已真正连上（企微=订阅成功 / 飞书/钉钉=长连接就绪）。 */
  protected abstract connReady(c: Ctx): boolean;
  /** 平台差异④（可选覆写）：停单连接时的额外清理（如企微清 ping 定时器）。 */
  protected onConnStop(_ctx: Ctx): void {}

  /** 扫描各工作区「已配置&启用」的本平台通道，连尚未连的、停不再需要的（供周期对账 + 启动时拉起）。 */
  syncAll(workspaceKeys: string[]): void {
    if (this.stopped) return;
    const wanted = new Set<string>();
    for (const wk of workspaceKeys) {
      let channels;
      try {
        channels = this.store.list(wk).channels;
      } catch {
        continue;
      }
      for (const c of channels) {
        if (c.platform === this.platform && c.enabled && c.hasCredentials) {
          wanted.add(gatewayConnKey(wk, c.id));
          this.startLoop(wk, c.id);
        }
      }
    }
    for (const k of [...this.conns.keys()]) {
      if (!wanted.has(k)) this.stopByKey(k);
    }
  }

  /** 启动单通道连接（已在连则忽略）。供凭据保存/启用后即时拉起。 */
  startLoop(workspaceKey: string, channelId: string): void {
    if (this.stopped) return;
    const k = gatewayConnKey(workspaceKey, channelId);
    if (this.conns.has(k)) return;
    const ctx = this.makeCtx(workspaceKey, channelId);
    this.conns.set(k, ctx);
    this.log.info(`${this.label}通道连接启动：${workspaceKey}/${channelId.slice(0, 8)}…`);
    void this.connect(ctx);
  }

  /** 停止单通道连接（停用/删除时调）。 */
  stopLoop(workspaceKey: string, channelId: string): void {
    this.stopByKey(gatewayConnKey(workspaceKey, channelId));
  }

  // —— 网关管理「库存状态 vs 真在线」实时探针（OA-20260819-03）：只报本进程真实在跑/在连的，绝不拿库存记录冒充。 ——
  /** 真在线：连接 ctx 在且已就绪（connReady：订阅成功/长连接就绪）、未停。 */
  isLive(workspaceKey: string, channelId: string): boolean {
    const c = this.conns.get(gatewayConnKey(workspaceKey, channelId));
    return !!c && !c.stopped && this.connReady(c);
  }
  /** 正在连：ctx 在但尚未就绪（握手/重连中）。 */
  isAttempting(workspaceKey: string, channelId: string): boolean {
    const c = this.conns.get(gatewayConnKey(workspaceKey, channelId));
    return !!c && !c.stopped && !this.connReady(c);
  }
  /** 本次连接建立时间（仅在连时有真值，没有就不给）。 */
  connectedAt(workspaceKey: string, channelId: string): number | undefined {
    const c = this.conns.get(gatewayConnKey(workspaceKey, channelId));
    return c && !c.stopped && this.connReady(c) ? c.connectedAt : undefined;
  }
  /** 最近心跳（仅在连时有真值）。 */
  lastHeartbeat(workspaceKey: string, channelId: string): number | undefined {
    const c = this.conns.get(gatewayConnKey(workspaceKey, channelId));
    return c && !c.stopped && this.connReady(c) ? c.lastHeartbeat : undefined;
  }

  /**
   * ★T93（升级方案 2026-09-04）：写「通道状态」绝不顶垮长连接。
   * channels.json 写盘可能撞杀软/同步盘占用（EPERM/EBUSY）；此前三网关全是裸 `this.store.setStatus(...)`——
   * 一旦抛错就沿事件回调冒泡成未捕获异常，轻则本条连接被拆、重则整个进程退出。
   * 这里包一层：失败只记 WARN（带通道定位与目标状态、原始错因）并返回 null，**连接本身照常跑**；
   * 绝不写成空 catch——「本来能感知的失败」不许变成静默。
   * 返回值语义与 store.setStatus 完全一致（成功＝PublicChannel，通道不存在＝null），仅多一种「写盘失败＝null」。
   */
  protected safeSetStatus(
    workspaceKey: string,
    channelId: string,
    status: ChannelStatus,
    error?: string,
  ): PublicChannel | null {
    try {
      return this.store.setStatus(workspaceKey, channelId, status, error);
    } catch (e) {
      this.log.warn(
        `${this.label}通道状态写盘失败（连接不受影响）：${workspaceKey}/${channelId.slice(0, 8)}… → ${status}：${(e as Error).message}`,
      );
      return null;
    }
  }

  protected stopByKey(k: string): void {
    const ctx = this.conns.get(k);
    if (!ctx) return;
    ctx.stopped = true;
    this.onConnStop(ctx);
    try {
      ctx.ws?.close();
    } catch {
      /* 忽略关闭异常 */
    }
    this.conns.delete(k);
    this.log.info(`${this.label}通道连接停止：${k.split('::')[0]}/${ctx.channelId.slice(0, 8)}…`);
  }

  /** 进程级停止（停后端时调）：停所有连接、不再重连。 */
  stop(): void {
    this.stopped = true;
    for (const k of [...this.conns.keys()]) this.stopByKey(k);
  }
}

/** 消息去重：同一 seen 集合 + TTL 内视为重复（防平台重推）。 */
export function isDuplicateMessage(seen: Map<string, number>, key: string, ttlMs: number): boolean {
  const now = Date.now();
  for (const [k, ts] of seen) if (now - ts > ttlMs) seen.delete(k);
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

/** 工作区+通道 的连接键（Map 键格式统一）。 */
/**
 * 联网失败的「真原因」（2026-09-18）：fetch 只报一句笼统的「fetch failed」、连接出错事件往往没有正文——
 * 真正的错误码（证书 / 加密握手 / 断网 / 超时…）藏在 cause / error 里。顺着链取出来拼成一行，给日志排障用。
 * 例：「fetch failed ← ERR_SSL_PACKET_LENGTH_TOO_LONG：…packet length too long…」。取不到就回空串。绝不抛。
 */
export function netErrorDetail(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
    const o = cur as { code?: unknown; message?: unknown; cause?: unknown; error?: unknown };
    const piece = [typeof o.code === 'string' ? o.code : '', typeof o.message === 'string' ? o.message.trim() : '']
      .filter(Boolean)
      .join('：');
    if (piece && !parts.includes(piece)) parts.push(piece);
    cur = o.cause ?? o.error;
  }
  return parts.join(' ← ').slice(0, 240);
}

export function gatewayConnKey(workspaceKey: string, channelId: string): string {
  return `${workspaceKey}::${channelId}`;
}

/** 断线重连：延迟 ms 后重连（stopped 为真则不重连）。返回 timer 供清除。 */
export function scheduleGatewayReconnect(
  ctx: { stopped: boolean; failures: number },
  globalStopped: boolean,
  baseMs: number,
  maxMs: number,
  reconnect: () => void,
): void {
  if (ctx.stopped || globalStopped) return;
  ctx.failures += 1;
  const delay = Math.min(maxMs, baseMs * Math.min(ctx.failures, 20));
  setTimeout(() => {
    if (!ctx.stopped && !globalStopped) reconnect();
  }, delay);
}

/** ★按「工作区+通道」串行处理外部通道消息（2026-08-29·对齐主对话排队）：主对话连发多条会排队，
 *  而企微/飞书/钉钉此前 fire-and-forget——连发几条会并发跑多个引擎（回复乱序+资源浪费+撞平台限流）。
 *  同 key 严格按到达顺序一个跑完再跑下一个；前一条异常不连累后续；队尾跑完自动清理（Map 不膨胀）。
 *  个人微信轮询循环本就 await 串行，无需包。纯逻辑件·零 IO。 */
export function createSerialQueue(): {
  run: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
} {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = tails.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(fn);
      const marker = next.then(() => undefined, () => undefined); // 永不 reject 的"哨"（作 Map 值·身份比较用）
      tails.set(key, marker);
      void marker.then(() => {
        if (tails.get(key) === marker) tails.delete(key); // 跑完仍是队尾 → 清理；被新任务顶替则不动
      });
      return next;
    },
  };
}

/** ★IM 端喊停判定（2026-08-29·对齐主对话停止键）：生成中发「停止 / 停 / stop」（精确匹配·整条消息只有这个词，
 *  「停止内耗怎么办」这类正常对话不误伤）→ 各平台**分发口**即时拦截（绕过串行队列——排在长任务后面就失去意义），
 *  调 abortLiveSession 中止当前生成；收尾文案由被中止那条自己发「（已停止生成）」。纯函数。 */
export function isStopCommand(t: string | undefined): boolean {
  return !!t && /^(停止|停|stop)$/i.test(t.trim());
}

/** ★IM 喊停整块（T54·2026-09-03 四网关收口）：此前「判停→中止→日志→应答」四份逐字抄（只差平台名/应答原语）。
 *  返回 true＝这条是喊停且已处置（调用方 return/continue，不再往下走）；false＝不是喊停（正常往下走）。
 *  ack 可选：给平台的即时应答（'✋ 收到，正在停止…'）——个人微信无此形态（收尾由被停那条自己发）则不传。 */
export function tryStopCommand(o: {
  text: string | undefined;
  workspaceKey: string;
  channelId: string;
  label: string;
  log: ReturnType<typeof createLogger>;
  ack?: () => void;
}): boolean {
  if (!isStopCommand(o.text)) return false;
  if (!getLiveSession(o.workspaceKey, o.channelId).generating) return false;
  const okStop = abortLiveSession(o.workspaceKey, o.channelId, 'im'); // ★T147：IM 用户自己喊的停 → 收尾文案说「你这边」
  o.log.info(`${o.label} IM 喊停：${okStop ? '已中止当前生成' : '（无在跑生成）'}`);
  o.ack?.();
  return true;
}

/** ★长任务进度节流器（T54·2026-09-03 四网关收口）：引擎 status 事件 → 节流后发一条「⏳ 阶段名（已 N 分钟）」，
 *  让用户知道在干活、别干等。此前节流钟+文案折叠+分钟数四份小改抄（节流间隔 3.5s/90s/90s/180s 各平台限流口径不同）。
 *  纯逻辑件：buildLine 组文案（s＝已折叠空白并截 40 字的阶段名·缺省「处理中」；mins＝已跑分钟数·向下取整）、send 发送。 */
export function createProgressNotifier(o: {
  minIntervalMs: number;
  startedAt: number;
  buildLine: (s: string, mins: number) => string;
  send: (line: string) => void;
  /** 连接已断/进程停 → 本条不发（节流钟照走）。 */
  blocked?: () => boolean;
}): (statusText: string) => void {
  let lastAt = o.startedAt;
  return (statusText: string): void => {
    if (o.blocked?.()) return;
    if (Date.now() - lastAt < o.minIntervalMs) return;
    lastAt = Date.now();
    const mins = Math.round((Date.now() - o.startedAt) / 60_000);
    const s = String(statusText || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '处理中';
    o.send(o.buildLine(s, mins));
  };
}

// —— ★T147 通道错误话术单源翻译（四网关同一把尺）——

/** 通道错误类别（**单源**）：网页记录 envelope.errorKind 与前端指引行共用同一套取值。 */
export type ChannelErrorKind = 'no-model' | 'relogin' | 'vision-reject' | 'network' | 'engine-crash' | 'other';

/** 每类的「人话 / 下一步 / 中文类别名」。人话只在原文是机器串时才用（原文已是人话则原样透出·见 friendlyChannelError）。 */
const ERROR_SAY: Record<ChannelErrorKind, { text: string; next: (scene: string) => string; label: string }> = {
  'no-model': {
    text: '还没配好可用的模型，我这边没法生成回复。',
    next: () => '让管理员在 OwlAgent 的「模型」里配一个，配好你再发一遍就行。',
    label: '未配置可用模型',
  },
  relogin: {
    text: '这个通道的登录失效了，暂时收发不了。',
    next: (s) => `管理员正在处理——回 OwlAgent 的「外部通道」把${s || '这个通道'}重新连一下，之后再发一遍。`,
    label: '通道登录失效',
  },
  'vision-reject': {
    text: '这条线路收不了图片，图发过去被直接拒了（跟你的用量、套餐都没关系）。',
    next: () => '换一个能看图的模型，或者不带图片再问一遍。',
    label: '模型不支持识图',
  },
  network: {
    text: '这次没能接上模型那边（网络或对方服务不稳）。',
    next: () => '稍等一下再发一遍就继续，已经写出来的都还在。',
    label: '网络或模型通道不稳',
  },
  'engine-crash': {
    text: '这条没能正常跑完（本机处理程序中途退出了）。',
    next: () => '把刚才的要求再发一遍；老是这样就让管理员看一眼日志。',
    label: '本机处理程序异常',
  },
  other: {
    text: '这条我没能生成回复。',
    next: () => '换个说法再发一遍试试；完整原因已记在 OwlAgent 窗口这条记录里。',
    label: '其它',
  },
};

/** 分类阶梯（顺序即语义·命中即止）：小写化后按关键词判。 */
function classifyChannelError(low: string): ChannelErrorKind {
  const hit = (...ks: string[]): boolean => ks.some((k) => low.includes(k));
  if (hit('未配置可用模型', '还没配置可用模型')) return 'no-model';
  if (hit('登录已失效', '重新扫码', '登录已过期')) return 'relogin';
  if (hit('不支持识图', 'image_url', 'content.type', 'does not support image', 'not support vision', 'unsupported content type')) return 'vision-reject';
  if (hit('timeout', 'timed out', 'timedout', '超时', 'econn', 'enotfound', 'fetch failed', '网络', '429', '限流', '502', '503', '504', 'overloaded')) return 'network';
  if (hit('引擎启动失败', '中途退出', 'spawn', 'enoent', 'winerror', 'exit code')) return 'engine-crash';
  return 'other';
}

/**
 * ★T147 通道错误话术单源翻译：把一段引擎/网关原始错误翻成「给用户看的一句人话 + 一句下一步」。
 *
 * 铁律 0 两条纪律（改这段前先读）：
 *  ① **绝不覆盖已经是人话的错误**。引擎那边已经写好了一批极准的中文错误（识图拒收那句刻意避开「额度」这个
 *     前端会劫持的触发词、余额不足那句刻意写明「等它不会自己好」）。原文是中文人话就**原样透出**，只在后面
 *     补一句「下一步」；只有当原文是机器串（英文栈/JSON/WinError/内部字段）时才换成本函数写的人话。
 *  ② **原文一个字不丢**：全文照旧进日志与网页记录 envelope.rawError（前端「详情」可展开）；IM 端补一句
 *     「错误类别 + 去哪看全文」，排障线索不比改前少（改前 IM 里只有一句原文、网页端反而什么都没有）。
 *
 * 纯函数·零 IO·无副作用。消费方拼 `${text}${next}` 发给用户，`raw` 只进日志与网页记录。
 */
export function friendlyChannelError(
  raw: string | undefined,
  o?: { scene?: string },
): { kind: ChannelErrorKind; text: string; next: string; raw: string } {
  const full = String(raw ?? '');
  const kind = classifyChannelError(full.toLowerCase());
  const say = ERROR_SAY[kind];
  // 原文已是中文人话（含中文 且 不含内部字段特征）→ 原样透出；否则换成本函数的人话（绝不外泄内部字段）。
  //   机器串特征：调用栈 / stack / WinError / JSON 错误体 / 内部字段名 / Python traceback / 密钥样 /
  //   errno 家族（ENOENT、ETIMEDOUT、EACCES…统一按 E+四个以上大写字母认）/ spawn 与退出码。
  //   刻意**不**按「有大写词就算机器串」判——那会把「（HTTP 402）」这类写得很好的中文提示误伤成机器串。
  const machineish = /(^|\n)\s{2,}at\s|\bat\s+\w+\s*\(|stack|winerror|\{"error"|messages\.content\.type|traceback|sk-[a-z0-9]{8}|\bspawn\s|exit\s*code/i.test(full)
    || /\bE[A-Z]{4,}\b/.test(full); // errno 家族按**区分大小写**判（放进 /i 里会把 error/engine 这类普通词全误伤）
  const humanish = /[一-鿿]/.test(full) && !machineish;
  const text = humanish ? full.trim() : say.text;
  const tail = `（错误类别：${say.label}；完整原因见 OwlAgent 窗口这条记录的「详情」）`;
  return { kind, text, next: say.next(o?.scene || '') + tail, raw: full };
}

// —— ★T147 断线不丢回复 ——

/** ★产物字节 → 补发队列可存的同源 URL 引用（T147 收口：此前只在 bootstrap.channelDeliver 里当局部闭包，
 *  企微断线兜底也要用同一段——同一逻辑只留一处）。单份存盘失败只跳过、绝不连累其它产物。
 *  media / profileDir / products 任一缺省 → 空数组（与旧闭包 `if (!products || !profileDir) return refs` 同义）。 */
export function productsToQueueRefs(
  media: MediaStore | undefined,
  profileDir: string | undefined,
  products?: ChannelProducts | null,
): PendingProductRef[] {
  const refs: PendingProductRef[] = [];
  if (!media || !products || !profileDir) return refs;
  for (const im of products.images || []) {
    if (!im?.b64) continue;
    try {
      const url = media.save(profileDir, im.b64, im.mime);
      refs.push({ kind: 'image', url, mime: im.mime, hash: contentHash(Buffer.from(im.b64, 'base64')) }); // hash 供补发去重（2026-08-31）
    } catch {
      /* 单份存盘失败（空图/损坏）跳过，不连累其它产物 */
    }
  }
  for (const f of products.files || []) {
    if (!f?.b64) continue;
    try {
      const url = media.saveFileB64(profileDir, f.b64, f.ext || 'bin', f.mime, f.name);
      refs.push({ kind: 'file', url, name: f.name, mime: f.mime, ext: f.ext, hash: contentHash(Buffer.from(f.b64, 'base64')) }); // 同上
    } catch {
      /* 单份存盘失败跳过 */
    }
  }
  return refs;
}

export interface SalvageDeps {
  messages: ChannelMessagesStore;
  /** 媒体库（产物落盘）；缺省＝产物这一路跳过，正文照旧不丢。 */
  media?: MediaStore;
  /** 补发队列；缺省＝只落网页记录不入队（仍然不丢——网页端看得到）。 */
  pending?: PendingDeliveryStore;
  log: ReturnType<typeof createLogger>;
  /** 平台中文名（日志前缀，如「企微」）。 */
  label: string;
  /** 队列平台键（'wecom' / 'dingtalk' / 'feishu'）。 */
  platform: string;
}

export interface SalvageResult { recorded: boolean; queued: boolean; reason: string }

/**
 * ★断线兜底（T147）：连接已断/已停 → 这轮回复既发不到手机端、又**绝不能丢**。
 *  ① 正文落网页 out 记录（用户在 OwlAgent 窗口立刻看得到）；② 产物落媒体库 + 网页卡片（recordProductsToWeb 同源）；
 *  ③ 正文 + 产物引用排进补发队列（用户下次在该通道说一句话即由既有 drain 补发·先发后删，绝不另造一条投递路径）。
 *
 * 三条**不入队**的判据（绝不刷屏——几小时后蹦一句陈年致歉/停止通知比丢了还糟）：
 *  · 用户主动停的（r.aborted）；· 纯错误且无产出的；· 正文与产物都空的。这三类**照旧落网页记录**，只是不再补发。
 * 全程各段独立 try/catch：兜底本身绝不把主流程带崩。
 */
export function salvageUndeliveredReply(
  d: SalvageDeps,
  workspaceKey: string,
  channelId: string,
  r: {
    text?: string;
    error?: string;
    aborted?: boolean;
    images?: Array<{ b64?: string; mime?: string; url?: string }>;
    files?: Array<{ name?: string; mime?: string; ext?: string; b64?: string; textPreview?: string; textTruncated?: boolean }>;
  },
  o: { plainText: string; errorText?: string; errorKind?: ChannelErrorKind; rawError?: string },
): SalvageResult {
  let recorded = false;
  const plain = (o.plainText || '').trim();
  const hasProducts = !!(r.images?.length || r.files?.length);
  try {
    if (plain) {
      d.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: o.plainText, ts: Date.now() });
      recorded = true;
    } else if (o.errorText) {
      // 纯错误没正文：网页记录也要有（此前企微出错时网页端什么都没有），带类别与原文全文供排障。
      d.messages.append(workspaceKey, channelId, {
        id: randomUUID(), direction: 'out', text: o.errorText, ts: Date.now(),
        envelope: { ...(o.errorKind ? { errorKind: o.errorKind } : {}), ...(o.rawError ? { rawError: o.rawError.slice(0, 2000) } : {}) },
      });
      recorded = true;
    }
  } catch (e) {
    d.log.warn(`${d.label}断线兜底落网页记录失败：${(e as Error).message}`);
  }
  if (hasProducts) {
    try {
      recordProductsToWeb({ media: d.media, messages: d.messages, log: d.log, label: d.label }, workspaceKey, channelId, r.images || [], r.files || []);
      recorded = true;
    } catch (e) {
      d.log.warn(`${d.label}断线兜底落产物记录失败：${(e as Error).message}`);
    }
  }
  if (r.aborted) return { recorded, queued: false, reason: 'aborted' }; // 主动停的不该几小时后再送一次
  if (!plain && !hasProducts) return { recorded, queued: false, reason: 'empty' }; // 纯错误/空产出不排队刷屏
  if (!d.pending) return { recorded, queued: false, reason: 'no-queue' };
  try {
    const before = d.pending.peek(workspaceKey, d.platform).length;
    d.pending.enqueue(workspaceKey, d.platform, {
      text: o.plainText,
      files: productsToQueueRefs(d.media, workspaceKey, { images: r.images || [], files: r.files || [] }),
      name: '断线未送达的回复',
      kind: 'text', // TTL 168h：够用户几天内回来说一句「在」
      dedupKey: contentHash(Buffer.from(o.plainText || '', 'utf8')),
    });
    const after = d.pending.peek(workspaceKey, d.platform).length;
    return { recorded, queued: after > before, reason: after > before ? 'queued' : 'duplicate' };
  } catch (e) {
    d.log.warn(`${d.label}断线兜底入队失败（网页记录已落·不丢内容）：${(e as Error).message}`);
    return { recorded, queued: false, reason: 'enqueue-failed' };
  }
}
