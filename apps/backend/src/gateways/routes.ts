import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { ChannelsStore, PublicChannel, ChannelStatus, ChannelPlatform } from '../channels/store.js';

/**
 * 网关管理（05 篇模块 18 / 权限 gateways）：各外部通道的网关运行状态总览。
 *
 * 本架构里微信/企业微信/钉钉/飞书等外部通道是**后端接入、非独立进程**，所以"网关管理"＝把每个已接入
 * 的外部通道映射成一条网关条目，聚合展示其连接状态 + 健康检查。不另起落盘 store（聚合 channels 即可）。
 *
 * ★ 黑盒 OA-20260819-03（状态失真）修复口径：库存里记的 status（connected 等）只是「上次谁写下的记录」，
 *   绝不等于真在线——真在线只认本进程里**正在跑的收发循环/长连接**（live）与心跳。列表口按通道返回能力矩阵：
 *   displayStatus 五档（未配置/已配置待接入/连接中/已连接/已断开）如实区分「库存已连接但无循环」→ 已配置待接入，
 *   绝不挂绿；lastHeartbeat/connectedAt 有就真值、没有就不给；supportsHealth/supportsRestart 按平台能力给布尔，
 *   前端按钮按此开闸。重启＝停旧循环再拉起（复用登录同款 startLoop/stopLoop 钩子，真生效）。按用户隔离。
 */

/** 展示五档（如实）：未配置 / 已配置待接入 / 连接中 / 已连接 / 已断开。 */
export type GatewayDisplayStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'disconnected' | 'degraded';

/** 某通道在本进程里的运行时快照（真在线信号；无运行时平台的通道拿不到它）。 */
export interface GatewayRuntimeState {
  /** 真在线：有运行中的收发循环/长连接（已连上，不是「正在连」）。 */
  live: boolean;
  /** 正在连：循环在跑但尚未连上（握手/重连中）。 */
  attempting: boolean;
  /** 本次连接建立时间戳（仅在连时有真值）。 */
  connectedAt?: number;
  /** 最近心跳时间戳（有就真值，没有就不给）。 */
  lastHeartbeat?: number;
}

/**
 * 平台网关运行时钩子（由 WechatGateway/WecomGateway/DingtalkGateway/FeishuGateway 提供，结构兼容）：
 * start/stop 供重启；isLive/isAttempting/connectedAt/lastHeartbeat 供「库存状态 vs 真在线」如实分层。
 * 抽成接口，便于离线单测注入 mock、也不让本路由耦合各网关类。
 */
export interface GatewayRuntime {
  startLoop(workspaceKey: string, channelId: string): void;
  stopLoop(workspaceKey: string, channelId: string): void;
  isLive(workspaceKey: string, channelId: string): boolean;
  isAttempting?(workspaceKey: string, channelId: string): boolean;
  connectedAt?(workspaceKey: string, channelId: string): number | undefined;
  lastHeartbeat?(workspaceKey: string, channelId: string): number | undefined;
}
/** 平台 → 运行时钩子（没有常驻网关的平台不在表里——这就是「该平台尚无实时能力」的权威判定）。 */
export type GatewayRuntimes = Partial<Record<ChannelPlatform, GatewayRuntime>>;

/** 对外网关条目（能力矩阵：库存状态 + 真在线 + 能力布尔，一眼分清「存了配置」与「真的在线」）。 */
export interface Gateway {
  id: string;
  name: string;
  platform: string;
  platformLabel: string;
  /** 库存状态（通道记录里存的原值，可能是几分钟/几天前的旧记录）。 */
  status: ChannelStatus;
  /** 如实五档：库存 connected 但本进程无循环/无心跳 → configured（已配置待接入），绝不挂绿。 */
  displayStatus: GatewayDisplayStatus;
  /** 真在线（本进程有运行中的收发循环/长连接）。 */
  live: boolean;
  /** 该平台后端有常驻网关（有实时探针/可重启的前提）。 */
  runtime: boolean;
  enabled: boolean;
  lastError?: string;
  connectedAt?: number;
  lastHeartbeat?: number;
  supportsHealth: boolean;
  supportsRestart: boolean;
  /** 不可重启时的诚实原因（前端悬浮说明）。 */
  restartReason?: string;
}

/** 没有常驻网关的平台，重启/实时探针类能力对其返回的诚实说明（绝不伪造）。 */
export const RESTART_PLACEHOLDER_REASON =
  '该平台的网关进程编排由引擎层接入，当前为状态总览（库存状态）；真实重启与实时探针待引擎网关常驻进程接入';

/** 纯函数：取某通道的运行时快照（无运行时/查询出错 → undefined，绝不编）。 */
export function runtimeStateOf(
  rt: GatewayRuntime | undefined,
  workspaceKey: string,
  channelId: string,
): GatewayRuntimeState | undefined {
  if (!rt) return undefined;
  let live = false;
  let attempting = false;
  let connectedAt: number | undefined;
  let lastHeartbeat: number | undefined;
  try {
    live = rt.isLive(workspaceKey, channelId) === true;
  } catch {
    live = false;
  }
  try {
    attempting = rt.isAttempting?.(workspaceKey, channelId) === true;
  } catch {
    attempting = false;
  }
  if (live || attempting) {
    try {
      connectedAt = rt.connectedAt?.(workspaceKey, channelId) || undefined;
    } catch {
      connectedAt = undefined;
    }
    try {
      lastHeartbeat = rt.lastHeartbeat?.(workspaceKey, channelId) || undefined;
    } catch {
      lastHeartbeat = undefined;
    }
  }
  return { live, attempting, connectedAt, lastHeartbeat };
}

/**
 * 纯函数：库存状态 × 运行时快照 → 如实六档（含 Y-06① 的「连接异常」降档：live 还在但动静久不刷新的假绿）。
 * 关键口径：库存 connected/connecting 但本进程**没有**在跑的循环（live/attempting 皆假）→ 「已配置待接入」，
 * 绝不挂绿——库存记录只是历史，不是在线证明。
 */
export function gatewayDisplayStatus(
  // platform 可选（零回归：老调用只传 status 照编）；给了才评 Y-06① 的「假绿降档」（只对轮询平台微信生效）。
  c: Pick<PublicChannel, 'status'> & { platform?: string },
  st: GatewayRuntimeState | undefined,
  now: number = Date.now(),
): GatewayDisplayStatus {
  switch (c.status) {
    case 'unconfigured':
      return 'unconfigured';
    case 'configured':
      return st?.attempting ? 'connecting' : 'configured';
    case 'connecting':
      return st?.live ? 'connected' : st?.attempting ? 'connecting' : 'configured';
    case 'connected': {
      // ★Y-06①（2026-09-12）：微信是**轮询**平台——活着就该每 ~35s 一跳。循环对象还在（live）但
      //   最近动静超过 10 分钟没刷新＝「假绿」（轮询早卡死/鉴权早失效），降档「连接异常」如实显示。
      //   只卡微信：钉钉/飞书/企微是长连接，静默期心跳按设计不刷（Y-02 口径已在面板说破），绝不误伤。
      if (
        st?.live &&
        c.platform === 'wechat' &&
        st.lastHeartbeat &&
        now - st.lastHeartbeat > 10 * 60 * 1000
      ) {
        return 'degraded';
      }
      return st?.live ? 'connected' : st?.attempting ? 'connecting' : 'configured';
    }
    case 'error':
      return 'disconnected';
    default:
      return 'configured';
  }
}

/** 纯判定：该平台有常驻网关且通道启用、且有循环可停可拉（在跑/在连/库存已连接可拉起复活）才可重启。 */
export function canRestartGateway(
  c: Pick<PublicChannel, 'enabled' | 'status'>,
  hasRuntime: boolean,
  st: GatewayRuntimeState | undefined,
): boolean {
  if (!hasRuntime || !c.enabled) return false;
  return !!st && (st.live || st.attempting || c.status === 'connected' || c.status === 'connecting');
}

/** 不可重启时的诚实说明：按「平台无网关 / 已停用 / 未连接」分别给可执行提示。 */
export function restartUnavailableReason(
  c: Pick<PublicChannel, 'platform' | 'enabled' | 'status'>,
  hasRuntime: boolean,
): string {
  if (!hasRuntime) return RESTART_PLACEHOLDER_REASON;
  if (!c.enabled) return '该通道已停用，启用并连接后才能重启其收发循环。';
  if (c.platform === 'wechat')
    return '该通道尚未连接，请先到「外部通道」扫码登录，连接后即可重启其收发循环。';
  return '该通道尚未连接（请确认凭据已填对、等它自动连上），连接后即可重启其收发循环。';
}

/** 纯函数：把一个外部通道脱敏结构 + 运行时快照映射成网关条目（能力矩阵；可单测、无副作用）。 */
export function toGateway(
  c: PublicChannel,
  runtimes: GatewayRuntimes,
  workspaceKey: string,
): Gateway {
  const rt = runtimes[c.platform];
  const st = runtimeStateOf(rt, workspaceKey, c.id);
  const supportsRestart = canRestartGateway(c, !!rt, st);
  return {
    id: c.id,
    name: c.name,
    platform: c.platform,
    platformLabel: c.platformLabel,
    status: c.status,
    displayStatus: gatewayDisplayStatus(c, st),
    live: st?.live === true,
    runtime: !!rt,
    enabled: c.enabled,
    lastError: c.lastError,
    // 时间戳有真值才给（仅在连时），绝不拿库存 updatedAt 冒充。
    connectedAt: st?.connectedAt,
    lastHeartbeat: st?.lastHeartbeat,
    supportsHealth: !!rt,
    supportsRestart,
    restartReason: supportsRestart ? undefined : restartUnavailableReason(c, !!rt),
  };
}

/** 纯函数：把某用户的外部通道列表映射成网关条目列表。 */
export function mapChannelsToGateways(
  channels: PublicChannel[],
  runtimes: GatewayRuntimes,
  workspaceKey: string,
): Gateway[] {
  return channels.map((c) => toGateway(c, runtimes, workspaceKey));
}

/** 真重启单个网关循环：可重启则 stop→start（复用登录同款钩子），否则回诚实说明。restarted 统一用计数。 */
export function restartOneGateway(
  runtimes: GatewayRuntimes,
  workspaceKey: string,
  c: PublicChannel,
): { ok: boolean; restarted?: number; reason?: string } {
  const rt = runtimes[c.platform];
  const st = runtimeStateOf(rt, workspaceKey, c.id);
  if (rt && canRestartGateway(c, true, st)) {
    rt.stopLoop(workspaceKey, c.id);
    rt.startLoop(workspaceKey, c.id);
    return { ok: true, restarted: 1 };
  }
  return { ok: false, reason: restartUnavailableReason(c, !!rt) };
}

/** 真重启全部：对该用户所有"可重启"通道逐个 stop→start，回重启计数；一个都没有则诚实说明。 */
export function restartAllGatewayLoops(
  runtimes: GatewayRuntimes,
  workspaceKey: string,
  channels: PublicChannel[],
): { ok: boolean; restarted: number; reason?: string } {
  let restarted = 0;
  for (const c of channels) {
    const rt = runtimes[c.platform];
    const st = runtimeStateOf(rt, workspaceKey, c.id);
    if (rt && canRestartGateway(c, true, st)) {
      rt.stopLoop(workspaceKey, c.id);
      rt.startLoop(workspaceKey, c.id);
      restarted++;
    }
  }
  if (restarted > 0) return { ok: true, restarted };
  return {
    ok: false,
    restarted: 0,
    reason:
      '当前没有已连接且启用的通道可重启（有常驻网关的平台：微信/企业微信/钉钉/飞书；其余平台的进程编排待引擎接入）。',
  };
}

/** 展示档 → 中文文案（健康检查回执/单测共用，与前端徽标同一口径）。 */
export const DISPLAY_STATUS_TEXT: Record<GatewayDisplayStatus, string> = {
  unconfigured: '未配置',
  configured: '已配置待接入',
  connecting: '连接中',
  connected: '已连接',
  disconnected: '已断开',
  degraded: '连接异常', // Y-06①：循环还在跑但动静久不刷新（假绿）——如实降档，不再混进「已连接」
};

/** 库存状态原值 → 中文文案（健康检查里如实引用「库存记录写的是什么」用）。 */
export const STORED_STATUS_TEXT: Record<ChannelStatus, string> = {
  unconfigured: '未配置',
  configured: '已配置',
  connecting: '连接中',
  connected: '已连接',
  error: '连接出错',
};

export function createGatewaysRouter(store: ChannelsStore, runtimes: GatewayRuntimes = {}): Router {
  const r = Router();
  const perm = requirePermission('gateways');

  // 网关总览：把当前用户的每个外部通道映射成网关条目（能力矩阵：库存状态 + 真在线 + 能力布尔）。
  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ gateways: mapChannelsToGateways(store.list(a.workspaceKey).channels, runtimes, a.workspaceKey) });
  });

  // 健康检查：有常驻网关的平台＝实时探针（认真在线 live/心跳）；没有的＝如实标注「库存状态（非实时探针）」。
  // ★ 黑盒 BUG-09 + OA-20260819-03：库存里几天前的 connected 绝不打包票——结果必须注明来源（实时探针/库存状态）。
  r.get('/:id/health', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '网关不存在' });
      return;
    }
    const rt = runtimes[c.platform];
    const st = runtimeStateOf(rt, a.workspaceKey, c.id);
    const display = gatewayDisplayStatus(c, st);
    const stateAt = Number.isFinite(c.updatedAt) && c.updatedAt > 0 ? c.updatedAt : undefined;
    const staleMs = stateAt === undefined ? undefined : Date.now() - stateAt;
    const stale = staleMs === undefined || staleMs > 30 * 60_000;
    const live = st?.live === true;
    const note = rt
      ? live
        ? `实时探针：该通道的收发循环就在本后端运行中，当前真在线${
            st?.lastHeartbeat ? `，最近心跳 ${new Date(st.lastHeartbeat).toLocaleString('zh-CN', { hour12: false })}` : ''
          }。`
        : `实时探针：本后端没有该通道在跑的收发循环——当前「${DISPLAY_STATUS_TEXT[display]}」（库存记录为「${
            STORED_STATUS_TEXT[c.status] || c.status
          }」，仅供参考）。`
      : staleMs === undefined
        ? '库存状态（非实时探针）：这条记录没有更新时间，无法判断通道是否在线。'
        : stale
          ? `库存状态（非实时探针）：这是 ${Math.round(staleMs / 60000)} 分钟前的记录，该平台暂无常驻网关可实时探测。`
          : '库存状态（非实时探针）：该平台暂无常驻网关，以下只是配置记录，不代表真在线。';
    res.json({
      id: c.id,
      name: c.name,
      status: c.status,
      displayStatus: display,
      live,
      enabled: c.enabled,
      healthy: live,
      probe: rt ? 'live' : 'stored',
      note,
      stale: rt ? undefined : stale,
      stateAt,
      connectedAt: st?.connectedAt,
      lastHeartbeat: st?.lastHeartbeat,
      lastError: c.lastError,
      checkedAt: Date.now(),
    });
  });

  // 重启全部：对"可重启"（有常驻网关 + 启用 + 有循环可停可拉）的通道逐个停→起其收发循环；没有则诚实说明（不伪造）。
  r.post('/restart-all', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(restartAllGatewayLoops(runtimes, a.workspaceKey, store.list(a.workspaceKey).channels));
  });

  // 重启单个：可重启则停→起其循环，否则回诚实说明。先校验通道存在。
  r.post('/:id/restart', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const c = store.get(a.workspaceKey, req.params.id);
    if (!c) {
      res.status(404).json({ error: '网关不存在' });
      return;
    }
    res.json(restartOneGateway(runtimes, a.workspaceKey, c));
  });

  return r;
}
