import { apiGet, apiPost, apiPut, apiDelete } from './client';

/** MCP 服务（Model Context Protocol）：连接外部 MCP server 为 AI 引入工具。 */
export type McpTransport = 'stdio' | 'sse' | 'http';
export type McpStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'error';

export interface McpTransportMeta {
  transport: McpTransport;
  label: string;
  note: string;
}
export interface McpServer {
  id: string;
  name: string;
  description?: string;
  transport: McpTransport;
  command?: string;
  args: string[];
  url?: string;
  envKeys: string[];
  hasEnv: boolean;
  headerKeys: string[];
  hasHeaders: boolean;
  enabled: boolean;
  status: McpStatus;
  toolCount?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  /** 云端普通用户的当前 stdio 配置尚未获管理员逐项批准；配置保留，但不进入执行。 */
  pendingAdmin?: boolean;
  /** 管理员已为这一条背书（一键启用过）。 */
  adminApproved?: boolean;
}
export interface McpList {
  servers: McpServer[];
}
export interface McpInput {
  expectedVersion?: number;
  name?: string;
  description?: string;
  transport?: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export function listMcp() {
  return apiGet<McpList>('/api/mcp');
}
export function listTransports() {
  return apiGet<{ transports: McpTransportMeta[] }>('/api/mcp/transports');
}
export function createMcp(input: McpInput) {
  return apiPost<{ ok: boolean; server: McpServer } & McpList>('/api/mcp', input);
}
export function updateMcp(id: string, patch: McpInput) {
  return apiPut<{ ok: boolean; server: McpServer } & McpList>(`/api/mcp/${encodeURIComponent(id)}`, patch);
}
export function setMcpEnabled(id: string, enabled: boolean) {
  return apiPost<{ ok: boolean; server: McpServer } & McpList>(`/api/mcp/${encodeURIComponent(id)}/enabled`, { enabled });
}
export function testMcp(id: string) {
  return apiPost<{ ok: boolean; updatedAt?: number; error?: string; toolCount?: number; tools?: string[] }>(
    `/api/mcp/${encodeURIComponent(id)}/test`,
    {},
  );
}
export function removeMcp(id: string) {
  return apiDelete<{ ok: boolean } & McpList>(`/api/mcp/${encodeURIComponent(id)}`);
}
/** 本机兼容的 stdio 命令白名单；云端普通用户仍需管理员逐项审批精确配置。 */
export function getMcpAllowlist() {
  return apiGet<{ allowlist: string[]; defaults: string[] }>('/api/mcp/allowlist');
}
export function setMcpAllowlist(allowlist: string[]) {
  return apiPut<{ ok: boolean; allowlist: string[] }>('/api/mcp/allowlist', { allowlist });
}
export interface McpPendingItem {
  workspaceKey: string;
  server: McpServer;
}
export function listMcpPendingAdmin() {
  return apiGet<{ pending: McpPendingItem[] }>('/api/mcp/pending-admin');
}
/** 管理员批准该工作区当前的精确启动配置；后续实质修改会撤销审批。 */
export function adminEnableMcp(id: string, workspaceKey?: string, expectedVersion?: number) {
  return apiPost<{ ok: boolean; server: McpServer } & McpList>(
    `/api/mcp/${encodeURIComponent(id)}/admin-enable`,
    { workspaceKey, expectedVersion },
  );
}
