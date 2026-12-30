import { apiGet, apiPost } from './client';
import type { ChannelStatus } from './channels';

/**
 * 网关管理（05 篇模块 18 / 权限 gateways）：各外部通道的网关运行状态总览 + 健康检查。
 * 网关条目由后端聚合外部通道而来（能力矩阵·OA-20260819-03）：status＝库存记录（可溯源），
 * displayStatus＝如实五档（库存 connected 但无循环/无心跳 → 已配置待接入，绝不挂绿），
 * live/connectedAt/lastHeartbeat 是本进程真在线信号（有就真值），supportsHealth/supportsRestart
 * 是能力布尔（按钮按此开闸）。重启＝对可重启通道停→起其后端收发循环（真生效）。
 */
export type GatewayDisplayStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'disconnected' | 'degraded'; // degraded＝Y-06① 假绿降档（与后端同型）
export interface Gateway {
  id: string;
  name: string;
  platform: string;
  platformLabel: string;
  /** 库存状态（通道记录里存的原值，可能是旧记录）。 */
  status: ChannelStatus;
  /** 如实五档徽标：未配置/已配置待接入/连接中/已连接/已断开。 */
  displayStatus: GatewayDisplayStatus;
  /** 真在线（本进程有运行中的收发循环/长连接）。 */
  live: boolean;
  /** 该平台后端有常驻网关。 */
  runtime: boolean;
  enabled: boolean;
  lastError?: string;
  connectedAt?: number;
  lastHeartbeat?: number;
  supportsHealth: boolean;
  supportsRestart: boolean;
  restartReason?: string;
}
export interface GatewayList {
  gateways: Gateway[];
}
export interface GatewayHealth {
  id: string;
  name: string;
  status: ChannelStatus;
  displayStatus: GatewayDisplayStatus;
  live: boolean;
  enabled: boolean;
  healthy: boolean;
  /** 结果来源：live＝实时探针（本进程循环/心跳） / stored＝库存状态（非实时探针）。 */
  probe: 'live' | 'stored';
  /** 中文说明（来源 + 含义），前端原样展示。 */
  note?: string;
  stale?: boolean;
  stateAt?: number;
  connectedAt?: number;
  lastHeartbeat?: number;
  lastError?: string;
  checkedAt: number;
}
/** 重启返回：可重启的通道 → { ok:true, restarted:N }（已停→起其收发循环）；否则 { ok:false, reason }。 */
export interface RestartResult {
  ok: boolean;
  restarted?: number;
  reason?: string;
}

export function listGateways() {
  return apiGet<GatewayList>('/api/gateways');
}
export function checkGatewayHealth(id: string) {
  return apiGet<GatewayHealth>(`/api/gateways/${encodeURIComponent(id)}/health`);
}
export function restartGateway(id: string) {
  return apiPost<RestartResult>(`/api/gateways/${encodeURIComponent(id)}/restart`);
}
export function restartAllGateways() {
  return apiPost<RestartResult>('/api/gateways/restart-all');
}
