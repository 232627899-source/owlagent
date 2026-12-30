import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { isPublicMode } from '../config/paths.js';
import type { Vault } from '../core/vault.js';

/**
 * MCP 服务（Model Context Protocol）：连接外部 MCP server，为 AI 引入额外的**工具/资源**
 * （06 篇工具集把 MCP 列为一类工具来源；归 plugins 权限，与"插件＝能力提供方"同类）。
 *
 * 本 store 是**管理层**：按用户隔离地保存"配了哪些 MCP server、用什么传输方式（stdio/sse/http）、
 * 启动命令或地址、环境变量与请求头、启停与连接状态"。其中 env 与 headers 的**值**可能含密钥，
 * 一律经保险库 AES-256-GCM 加密落盘，对外只暴露**键名**（hasEnv/envKeys），绝不回显值
 * （对齐文档"不泄露明文凭据"）。真实的连接握手与工具发现由引擎 MCP 客户端完成（06 篇）。
 */

/** MCP 协议版本（initialize 握手报·http/stdio 两客户端必须同值·漂移即与服务端握手失败）。 */
export const MCP_PROTOCOL_VERSION = '2024-11-05';

export type McpTransport = 'stdio' | 'sse' | 'http';
export const MCP_TRANSPORTS: { transport: McpTransport; label: string; note: string }[] = [
  { transport: 'stdio', label: '本地进程（stdio）', note: '以子进程方式启动 MCP server，填写启动命令与参数（如 npx -y @modelcontextprotocol/server-filesystem）。' },
  { transport: 'sse', label: '远程（SSE）', note: '连接远程 MCP server 的 SSE 端点，填写 URL 与可选请求头。' },
  { transport: 'http', label: '远程（Streamable HTTP）', note: '连接远程 MCP server 的 HTTP 端点，填写 URL 与可选请求头。' },
];
const TRANSPORT_SET = new Set<McpTransport>(['stdio', 'sse', 'http']);

/**
 * 本机/旧调用兼容用的 stdio 命令白名单。公开模式的普通用户不能仅凭 basename 起进程：
 * node/python/npx/uvx 等名字本身就能承载任意代码，必须另获当前精确配置的管理员审批。
 */
export const DEFAULT_STDIO_ALLOWLIST = ['npx', 'node', 'python', 'uvx'];
const MAX_ALLOWLIST = 40;
const MAX_ALLOW_ITEM = 60;
const MCP_APPROVAL_VERSION = 1;

interface McpApprovalBinding {
  version: number;
  digestEncrypted: string;
}

/**
 * ★T101 环境变量注入键·硬拒清单（大小写不敏感）：这些键的唯一作用就是
 * 「让解释器/加载器在启动进程的那一瞬间先去执行别的代码」，没有任何正当的 MCP 配置用途 ——
 * 拒掉零能力损失，是纯加固。
 */
export const REJECT_ENV_KEYS = [
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'LD_AUDIT',
  'BASH_ENV',
  'ZDOTDIR',
  'PATHEXT',
  'COMSPEC',
  'JAVA_TOOL_OPTIONS',
  'PERL5OPT',
  'RUBYOPT',
];
/**
 * ★T101 PATH / PYTHONPATH **不拒**：「给 MCP 服务补一段查找路径」是正当且常见的配置能力，
 * 一刀拒掉＝把本来能配起来的服务变成配不起来＋一句提示（弱化能力）。
 * 改为「进程自身的值在前、用户填的值在后」的追加合并（见 stdio-client.ts / mcp_client.py）：
 * 扩展查找路径的能力原样保住，劫持标准命令（把 node 指到恶意二进制）被堵死。
 */
export const MERGE_ENV_KEYS = ['PATH', 'PYTHONPATH'];
const REJECT_SET = new Set(REJECT_ENV_KEYS.map((k) => k.toLowerCase()));

/** 一段路径 → basename → 去 .cmd/.exe/.bat/.ps1/.com 后缀 → 小写。 */
function baseOf(raw: string): string {
  const base = raw.split(/[\\/]/).pop() || '';
  return base.replace(/\.(cmd|exe|bat|ps1|com)$/i, '').toLowerCase();
}
/**
 * 一条启动命令的**全部**可比较基名（按可信度排序，判定时取并集）：
 *  ① 首个空白前的词取 basename ——「node server.js」这种把参数写进命令栏的写法认得出；
 *  ② 整串当可执行路径取 basename ——「C:\Program Files\nodejs\node.exe」这种**路径本身带空格**的真实写法才认得出。
 * 两种写法都是用户真会填的，只认一种就会把「本来配得起来的服务」判成配不起来（弱化能力），故一并认。
 */
export function mcpCommandBases(command?: string): string[] {
  const raw = (command || '').trim();
  if (!raw) return [];
  const out: string[] = [];
  for (const c of [baseOf(raw.split(/\s+/)[0] || ''), baseOf(raw)]) if (c && !out.includes(c)) out.push(c);
  return out;
}
/** 取启动命令的「主可比较基名」（＝首个空白前那个词的 basename）。白名单条目归一用它。 */
export function mcpCommandBase(command?: string): string {
  return mcpCommandBases(command)[0] || '';
}

/** 挑出 env 里命中硬拒清单的键（原样返回用户写的键名，供 400 回人话）。非对象 → 空数组。 */
export function findRejectedEnvKeys(env: unknown): string[] {
  if (!env || typeof env !== 'object') return [];
  return Object.keys(env as Record<string, unknown>).filter((k) => REJECT_SET.has(k.trim().toLowerCase()));
}

/** MCP stdio 起进程的判定主体（只取需要的两个字段，避免把整个 AuthInfo 耦合进 store）。 */
export interface McpGateAuth {
  role?: 'admin' | 'user';
  permissions?: { terminal?: boolean };
}

/** unconfigured 待完善 → configured 配置完整 → connecting → connected(含 toolCount) → error */
export type McpStatus = 'unconfigured' | 'configured' | 'connecting' | 'connected' | 'error';

interface McpServer {
  id: string;
  name: string;
  description?: string;
  transport: McpTransport;
  /** stdio：启动命令与参数。 */
  command?: string;
  args: string[];
  /** sse/http：服务地址。 */
  url?: string;
  /** 环境变量（值可能含密钥）→ JSON 加密；对外只给键名。 */
  envEncrypted?: string;
  envKeys: string[];
  /** 请求头（值可能含密钥）→ JSON 加密；对外只给键名。 */
  headersEncrypted?: string;
  headerKeys: string[];
  enabled: boolean;
  status: McpStatus;
  toolCount?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
  /** 兼容旧面板/旧数据；公开模式只有同时存在当前精确绑定时才有效。 */
  adminApproved?: boolean;
  /** 版本化 SHA-256 摘要再经 Vault 加密，防止离线字典反查低熵 env；不回前端。 */
  adminApprovalBinding?: McpApprovalBinding;
}

/** 对外脱敏结构：env/headers 只给键名，绝不回显值。 */
export interface PublicMcpServer {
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
  /** ★T101 该条目是 stdio 且当前查看者不足以启动它 → 面板标「待管理员启用」（条目照旧保存，只是暂不连接）。 */
  pendingAdmin?: boolean;
  /** ★T101 管理员已为这一条背书（一键启用过）——非密钥、可安全外露，供面板隐藏「一键启用」按钮。 */
  adminApproved?: boolean;
}

/** 引擎运行时结构：含解密的 env/headers，仅在服务端进程内流向引擎，绝不出网/不回前端。 */
export interface McpRuntimeServer {
  id: string;
  updatedAt: number;
  name: string;
  transport: McpTransport;
  command?: string;
  args: string[];
  url?: string;
  env: Record<string, string>;
  headers: Record<string, string>;
  /** ★T101 引擎双闸：只有后端放行的 stdio 条目才带 true；引擎侧 set_mcp_servers 再验一次才起进程。 */
  stdio_permitted?: boolean;
}

interface UserMcp {
  list: McpServer[];
}
interface McpFile {
  users: Record<string, UserMcp>;
  /** ★T101 全局段（与按用户隔离的 users 并列）：stdio 白名单 + 迁移已告警计数。旧文件无此段 → 走默认值，零迁移。 */
  global?: { stdioAllowlist?: string[]; pendingNotified?: number };
}

const MAX_SERVERS = 50;
const MAX_NAME = 60;
const MAX_DESC = 300;
const MAX_CMD = 500;
const MAX_URL = 500;
const MAX_ARGS = 50;
const MAX_ARG = 300;
const MAX_KV = 4000;
const MAX_KEYS = 50;

function empty(): UserMcp {
  return { list: [] };
}
/** ★T101 白名单规整：逐项走 mcpCommandBase（用户填 `Node.exe` 也归一成 `node`）、去空去重、限量。 */
function normAllowlist(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    const b = mcpCommandBase(clampStr(x, MAX_ALLOW_ITEM));
    if (b && !out.includes(b) && out.length < MAX_ALLOWLIST) out.push(b);
  }
  return out;
}
function normArgs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => clampStr(x, MAX_ARG))
    .filter((s) => s.length > 0)
    .slice(0, MAX_ARGS);
}
/** 规整一个"键→值"映射：去空、夹紧、限量。 */
function normMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object') return out;
  let n = 0;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = clampStr(k, 100);
    const value = clampStr(val, MAX_KV);
    if (key && value && n < MAX_KEYS) {
      out[key] = value;
      n++;
    }
  }
  return out;
}
/**
 * ★T101 env 专用归一：在 normMap 之上再剥一层「硬拒清单」（第一道闸；spawn 前与引擎侧各还有一道，共三道）。
 * headers **绝不**走这里——请求头里出现同名键是完全正当的，在那儿过滤就是误伤。
 */
function normEnv(v: unknown): Record<string, string> {
  const m = normMap(v);
  for (const k of Object.keys(m)) if (REJECT_SET.has(k.trim().toLowerCase())) delete m[k];
  return m;
}

export interface McpInput {
  name?: unknown;
  description?: unknown;
  transport?: unknown;
  command?: unknown;
  args?: unknown;
  url?: unknown;
  env?: unknown;
  headers?: unknown;
  enabled?: unknown;
}

export class McpStore {
  private readonly file: string;
  private readonly vault: Vault;
  constructor(appDataRoot: string, vault: Vault) {
    this.file = path.join(appDataRoot, 'mcp.json');
    this.vault = vault;
  }
  private load(): McpFile {
    return readJsonSafe<McpFile>(this.file, { users: {} });
  }
  private save(d: McpFile): void {
    writeJsonAtomic(this.file, d, { secret: true });
  }

  private decryptMap(enc?: string): Record<string, string> | undefined {
    if (!enc) return {};
    try {
      const parsed = JSON.parse(this.vault.decrypt(enc)) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      const out: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== 'string') return undefined;
        out[key] = value;
      }
      return out;
    } catch {
      return undefined;
    }
  }

  /** 绑定实际用于启动的规范化配置；env 先单独散列，摘要与公开响应都不含密钥明文。 */
  private approvalDigest(s: McpServer): string | undefined {
    const env = this.decryptMap(s.envEncrypted);
    if (!env) return undefined;
    const envEntries = Object.entries(env).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const envDigest = createHash('sha256').update(JSON.stringify(envEntries)).digest('hex');
    const normalized = JSON.stringify({
      version: MCP_APPROVAL_VERSION,
      transport: s.transport,
      command: clampStr(s.command, MAX_CMD),
      args: normArgs(s.args),
      envDigest,
    });
    return createHash('sha256').update(normalized).digest('hex');
  }

  private hasCurrentApproval(s: McpServer): boolean {
    const binding = s.adminApprovalBinding;
    if (s.adminApproved !== true || binding?.version !== MCP_APPROVAL_VERSION || !binding.digestEncrypted) return false;
    const current = this.approvalDigest(s);
    if (!current) return false;
    try {
      return this.vault.decrypt(binding.digestEncrypted) === current;
    } catch {
      return false;
    }
  }

  /** 完整条目授权真源：公开普通用户只认当前精确审批，不能拿布尔旧章或 basename 代替。 */
  private stdioServerPermitted(s: McpServer, auth?: McpGateAuth, approvalValid?: boolean): boolean {
    if (auth?.role === 'admin' || auth?.permissions?.terminal) return true;
    if (isPublicMode()) return !!auth && (approvalValid ?? this.hasCurrentApproval(s));
    return this.stdioPermitted(s.command, auth, s.adminApproved);
  }

  transports(): typeof MCP_TRANSPORTS {
    return MCP_TRANSPORTS;
  }

  /** 当前 stdio 白名单（管理员没设过 → 默认四项）。 */
  stdioAllowlist(): string[] {
    const g = this.load().global?.stdioAllowlist;
    return Array.isArray(g) && g.length ? g : [...DEFAULT_STDIO_ALLOWLIST];
  }

  /** 覆盖设置白名单（仅管理员路由可达）。传空数组＝恢复默认四项。 */
  setStdioAllowlist(v: unknown): string[] {
    const list = normAllowlist(v);
    const d = this.load();
    d.global = { ...(d.global || {}), stdioAllowlist: list.length ? list : [...DEFAULT_STDIO_ALLOWLIST] };
    this.save(d);
    return this.stdioAllowlist();
  }

  /**
   * 旧调用/本机白名单判定。公开模式下此签名拿不到完整条目，不能验证精确审批，故普通用户 fail-closed；
   * 生产探活与运行时一律改走 stdioServerPermitted，不得仅凭这个布尔值放行。
   */
  stdioPermitted(command: string | undefined, auth?: McpGateAuth, adminApproved?: boolean): boolean {
    if (auth?.role === 'admin' || auth?.permissions?.terminal) return true;
    if (isPublicMode()) return false;
    if (!auth) return true;
    if (adminApproved) return true;
    const list = this.stdioAllowlist();
    return mcpCommandBases(command).some((b) => list.includes(b));
  }

  /** 通道按工作区反解身份；公开模式解析失败会拒绝 stdio，本机无身份旧调用保持原能力。 */
  private gateResolver?: (workspaceKey: string) => McpGateAuth | undefined;
  setGateResolver(fn: (workspaceKey: string) => McpGateAuth | undefined): void {
    this.gateResolver = fn;
  }
  private resolveGate(workspaceKey: string, auth?: McpGateAuth): McpGateAuth | undefined {
    if (auth) return auth;
    try {
      return this.gateResolver?.(workspaceKey);
    } catch {
      return undefined;
    }
  }

  /** 管理员一键批准当前精确 command/args/transport/env；后续任何实质变化都会使摘要不匹配。 */
  adminApprove(username: string, id: string, auth?: McpGateAuth): PublicMcpServer | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    const digest = this.approvalDigest(s);
    if (!digest) throw new Error('MCP_APPROVAL_ENV_UNAVAILABLE');
    if (s.status === 'connecting') this.resetConnection(s);
    s.adminApproved = true;
    s.adminApprovalBinding = { version: MCP_APPROVAL_VERSION, digestEncrypted: this.vault.encrypt(digest) };
    s.updatedAt = Math.max(Date.now(), s.updatedAt + 1);
    this.save(d);
    return this.toPublic(s, auth);
  }

  /** 管理员迁移清单：只返回脱敏配置与目标工作区，便于逐项批准当前精确绑定。 */
  pendingAdminList(): Array<{ workspaceKey: string; server: PublicMcpServer }> {
    const d = this.load();
    const publicMode = isPublicMode();
    const out: Array<{ workspaceKey: string; server: PublicMcpServer }> = [];
    for (const [ws, u] of Object.entries(d.users || {})) {
      const gate = this.resolveGate(ws);
      if (!gate && !publicMode) continue;
      for (const s of u.list || []) {
        if (s.transport !== 'stdio' || !s.enabled || this.stdioServerPermitted(s, gate)) continue;
        out.push({ workspaceKey: ws, server: this.toPublic(s, gate) });
      }
    }
    return out;
  }

  /** 启动扫描只统计并告警，不修改启用状态、配置或旧审批数据。 */
  scanPendingAdmin(): { pending: number; newly: number } {
    const d = this.load();
    const publicMode = isPublicMode();
    let pending = 0;
    for (const [ws, u] of Object.entries(d.users || {})) {
      const gate = this.resolveGate(ws);
      if (!gate && !publicMode) continue;
      for (const s of u.list || []) {
        if (s.transport !== 'stdio' || !s.enabled) continue;
        if (!this.stdioServerPermitted(s, gate)) pending++;
      }
    }
    const before = d.global?.pendingNotified ?? 0;
    const newly = Math.max(0, pending - before);
    if (pending !== before) {
      d.global = { ...(d.global || {}), pendingNotified: pending };
      this.save(d);
    }
    return { pending, newly };
  }

  private toPublic(s: McpServer, auth?: McpGateAuth): PublicMcpServer {
    const exactApproval = s.transport === 'stdio' && this.hasCurrentApproval(s);
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      transport: s.transport,
      command: s.transport === 'stdio' ? clampStr(s.command, MAX_CMD) || undefined : undefined,
      args: s.transport === 'stdio' ? normArgs(s.args) : [],
      url: s.url,
      envKeys: s.envKeys,
      hasEnv: !!s.envEncrypted,
      headerKeys: s.headerKeys,
      hasHeaders: !!s.headersEncrypted,
      enabled: s.enabled,
      status: s.status,
      toolCount: s.toolCount,
      lastError: s.lastError,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      pendingAdmin: s.transport === 'stdio' && !this.stdioServerPermitted(s, auth, exactApproval) ? true : undefined,
      adminApproved: exactApproval || (!isPublicMode() && s.adminApproved) ? true : undefined,
    };
  }

  /** 只要启动配置有变化，就不能继续展示上次检测的工具数或错误。 */
  private resetConnection(s: McpServer): void {
    s.status = this.isConfigured(s) ? 'configured' : 'unconfigured';
    delete s.toolCount;
    delete s.lastError;
  }

  /** 是否配置完整（stdio 需 command；sse/http 需 url）。 */
  private isConfigured(s: { transport: McpTransport; command?: string; url?: string }): boolean {
    return s.transport === 'stdio' ? !!clampStr(s.command, MAX_CMD) : !!s.url;
  }

  list(username: string, auth?: McpGateAuth): { servers: PublicMcpServer[] } {
    const u = this.load().users[username] || empty();
    return { servers: u.list.map((s) => this.toPublic(s, auth)) };
  }

  get(username: string, id: string, auth?: McpGateAuth): PublicMcpServer | undefined {
    const s = this.load().users[username]?.list.find((x) => x.id === id);
    return s ? this.toPublic(s, auth) : undefined;
  }

  create(username: string, input: McpInput, auth?: McpGateAuth): PublicMcpServer | null {
    if (!username) return null;
    const name = clampStr(input.name, MAX_NAME);
    if (!name) return null;
    const tRaw = clampStr(input.transport, 16) as McpTransport;
    const transport: McpTransport = TRANSPORT_SET.has(tRaw) ? tRaw : 'stdio';
    const d = this.load();
    const u = (d.users[username] ||= empty());
    if (u.list.length >= MAX_SERVERS) return null;
    const env = normEnv(input.env);
    const headers = normMap(input.headers);
    const now = Date.now();
    const command = transport === 'stdio' ? clampStr(input.command, MAX_CMD) || undefined : undefined;
    const url = transport !== 'stdio' ? clampStr(input.url, MAX_URL) || undefined : undefined;
    const s: McpServer = {
      id: randomUUID(),
      name,
      description: clampStr(input.description, MAX_DESC) || undefined,
      transport,
      command,
      args: transport === 'stdio' ? normArgs(input.args) : [],
      url,
      envEncrypted: Object.keys(env).length ? this.vault.encrypt(JSON.stringify(env)) : undefined,
      envKeys: Object.keys(env),
      headersEncrypted: Object.keys(headers).length ? this.vault.encrypt(JSON.stringify(headers)) : undefined,
      headerKeys: Object.keys(headers),
      enabled: input.enabled === undefined ? true : !!input.enabled,
      status: this.isConfigured({ transport, command, url }) ? 'configured' : 'unconfigured',
      createdAt: now,
      updatedAt: now,
    };
    u.list.unshift(s);
    this.save(d);
    return this.toPublic(s, auth);
  }

  update(username: string, id: string, patch: McpInput, auth?: McpGateAuth): PublicMcpServer | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    const beforeDigest = this.approvalDigest(s);
    const previousUrl = s.url;
    const wasEnabled = s.enabled;
    const executionPatch = patch.transport !== undefined || patch.command !== undefined || patch.args !== undefined || patch.env !== undefined;
    if (patch.name !== undefined) {
      const n = clampStr(patch.name, MAX_NAME);
      if (n) s.name = n;
    }
    if (patch.description !== undefined) s.description = clampStr(patch.description, MAX_DESC) || undefined;
    if (patch.transport !== undefined) {
      const t = clampStr(patch.transport, 16) as McpTransport;
      if (TRANSPORT_SET.has(t)) s.transport = t;
    }
    if (patch.command !== undefined) s.command = clampStr(patch.command, MAX_CMD) || undefined;
    if (patch.url !== undefined) s.url = clampStr(patch.url, MAX_URL) || undefined;
    if (patch.args !== undefined) s.args = normArgs(patch.args);
    if (patch.env !== undefined) {
      const env = normEnv(patch.env);
      s.envEncrypted = Object.keys(env).length ? this.vault.encrypt(JSON.stringify(env)) : undefined;
      s.envKeys = Object.keys(env);
    }
    if (patch.headers !== undefined) {
      const headers = normMap(patch.headers);
      s.headersEncrypted = Object.keys(headers).length ? this.vault.encrypt(JSON.stringify(headers)) : undefined;
      s.headerKeys = Object.keys(headers);
    }
    if (patch.enabled !== undefined) s.enabled = !!patch.enabled;
    const afterDigest = this.approvalDigest(s);
    const launchChanged = beforeDigest !== afterDigest || (executionPatch && (!beforeDigest || !afterDigest));
    if (launchChanged) {
      delete s.adminApproved;
      delete s.adminApprovalBinding;
    }
    if (launchChanged || previousUrl !== s.url || patch.headers !== undefined ||
        wasEnabled !== s.enabled || s.status === 'connecting') this.resetConnection(s);
    s.updatedAt = Math.max(Date.now(), s.updatedAt + 1);
    this.save(d);
    return this.toPublic(s, auth);
  }

  setEnabled(username: string, id: string, enabled: boolean, auth?: McpGateAuth): PublicMcpServer | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    if (s.enabled === enabled) return this.toPublic(s, auth);
    s.enabled = enabled;
    this.resetConnection(s);
    s.updatedAt = Math.max(Date.now(), s.updatedAt + 1);
    this.save(d);
    return this.toPublic(s, auth);
  }

  /** 引擎 MCP 客户端连接后回写状态与发现的工具数。 */
  setStatus(username: string, id: string, status: McpStatus, info?: { toolCount?: number; error?: string; expectedVersion?: number }): PublicMcpServer | null {
    const d = this.load();
    const s = d.users[username]?.list.find((x) => x.id === id);
    if (!s) return null;
    // 版本由服务端发出。同一毫秒内多次修改、重测、停用后到达的旧回执也不能覆盖新状态。
    if (info?.expectedVersion !== undefined && info.expectedVersion !== s.updatedAt) return null;
    s.status = status;
    s.toolCount = status === 'connected' ? info?.toolCount : undefined;
    s.lastError = status === 'error' ? clampStr(info?.error, 500) || '连接出错' : undefined;
    s.updatedAt = Math.max(Date.now(), s.updatedAt + 1);
    this.save(d);
    return this.toPublic(s);
  }

  remove(username: string, id: string): boolean {
    const d = this.load();
    const u = d.users[username];
    if (!u) return false;
    const i = u.list.findIndex((s) => s.id === id);
    if (i < 0) return false;
    u.list.splice(i, 1);
    this.save(d);
    return true;
  }

  /**
   * 引擎用：列出该用户「已启用且配置完整」的 MCP server，**含解密的 env/headers**（绝不返回前端）。
   * 供 chat payload 下发给引擎——引擎 MCP 客户端据此连接、发现工具、暴露给模型。无启用项→空数组（零影响）。
   */
  enabledRuntime(username: string, auth?: McpGateAuth): McpRuntimeServer[] {
    const u = this.load().users[username];
    if (!u) return [];
    // 通道未显式传 auth 时反解工作区身份；公开模式拿不到身份会由统一闸拒绝，本机保留旧兼容。
    const gate = this.resolveGate(username, auth);
    const dec = (enc?: string): Record<string, string> => this.decryptMap(enc) ?? {};
    const out: McpRuntimeServer[] = [];
    for (const s of u.list) {
      if (!s.enabled || !this.isConfigured(s)) continue;
      if (s.transport === 'stdio' && !this.stdioServerPermitted(s, gate)) continue;
      out.push({
        id: s.id,
        updatedAt: s.updatedAt,
        name: s.name,
        transport: s.transport,
        command: s.transport === 'stdio' ? clampStr(s.command, MAX_CMD) || undefined : undefined,
        args: s.transport === 'stdio' ? normArgs(s.args) : [],
        url: s.url,
        env: dec(s.envEncrypted),
        headers: dec(s.headersEncrypted),
        ...(s.transport === 'stdio' ? { stdio_permitted: true } : {}),
      });
    }
    return out;
  }

  /** 解密取出 env + headers 明文（仅供引擎 MCP 客户端调用，绝不返回前端）。 */
  getSecrets(username: string, id: string): { env: Record<string, string>; headers: Record<string, string> } | undefined {
    const s = this.load().users[username]?.list.find((x) => x.id === id);
    if (!s) return undefined;
    return { env: this.decryptMap(s.envEncrypted) ?? {}, headers: this.decryptMap(s.headersEncrypted) ?? {} };
  }
}
