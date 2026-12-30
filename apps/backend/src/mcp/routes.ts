import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { type McpStore, DEFAULT_STDIO_ALLOWLIST, findRejectedEnvKeys, REJECT_ENV_KEYS } from './store.js';
import { probeStdioMcp } from './stdio-client.js';
import { probeHttpMcp, probeSseMcp } from './http-client.js';
import { outboundPolicyFor } from '../core/outbound.js';

/**
 * MCP 服务管理（Model Context Protocol）：增删改查 + 启停 + 传输目录 + 测试连通。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色一套独立 MCP 服务；默认角色＝既有数据。
 * 权限归 plugins（MCP＝外部能力提供方，与插件同类）。env/headers 值加密、对外只回键名。
 *
 * 测试连通：三种传输均已接入**真实连接**——stdio 以子进程启动、sse/http 以 fetch + 手动 SSE 解析
 * 走 JSON-RPC 握手（initialize→initialized→tools/list）并列出工具，回写 connected(toolCount)/error。
 *
 * stdio 开启 / 测试连通与 enabledRuntime 共用 store 的完整条目授权结论。公开普通用户必须获得
 * 当前精确配置的管理员审批；拒绝发生在 probeStdio 之前，确保一次都不 spawn。条目与 enabled 均保留。
 */
/** 测试可注入的 stdio 探针（默认＝真 probeStdioMcp），用于拒绝时零调用计数与获批正向握手。 */
export type ProbeStdioFn = (
  command: string,
  args: string[],
  env: Record<string, string>,
) => Promise<{ ok: boolean; toolCount?: number; tools?: string[]; error?: string }>;

/** env 注入键被拒时的人话（同一段文案两处复用：新建与修改）。 */
function rejectedEnvMessage(keys: string[]): string {
  return `环境变量 ${keys.join('、')} 会在程序启动那一瞬间被拿去执行别的代码，不能配在 MCP 服务里（共 ${REJECT_ENV_KEYS.length} 个同类键一律不收）。要给它补查找路径请用 PATH / PYTHONPATH——系统路径在前、你填的追加在后，照样生效。`;
}

function stdioApprovalMessage(command?: string): string {
  return `「${command || ''}」不能仅凭可启动命令白名单或旧审批运行，需管理员批准当前精确启动配置；命令、参数、传输或环境变化后需重新批准。`;
}

export function createMcpRouter(store: McpStore, deps?: { probeStdio?: ProbeStdioFn }): Router {
  const r = Router();
  const perm = requirePermission('plugins');
  const probeStdio: ProbeStdioFn = deps?.probeStdio ?? ((c, a, e) => probeStdioMcp(c, a, e));
  // 白名单与管理员工具保留全局仅管理员设置；公开普通用户执行仍须精确审批，不能靠改名单绕过。
  const adminOnly = <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    if (getAuth(res)?.role === 'admin') {
      next();
      return;
    }
    res.status(403).json({ error: '仅管理员可编辑 MCP 可启动命令白名单' });
  };

  // 传输目录（stdio/sse/http）+ 说明，供前端渲染"添加 MCP 服务"表单。
  r.get('/transports', requireAuth, perm, (_req, res) => {
    res.json({ transports: store.transports() });
  });

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.workspaceKey, a));
  });

  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // ★T101 第一道 env 闸：注入类键当场 400 说人话（PATH / PYTHONPATH 不在此列——那是正当配置能力，走追加合并）。
    const badEnv = findRejectedEnvKeys((req.body as { env?: unknown })?.env);
    if (badEnv.length) {
      res.status(400).json({ error: rejectedEnvMessage(badEnv) });
      return;
    }
    const s = store.create(a.workspaceKey, (req.body ?? {}) as Record<string, unknown>, a);
    if (!s) {
      res.status(400).json({ error: '缺少服务名称（或 MCP 服务数已达上限）' });
      return;
    }
    res.json({ ok: true, server: s, ...store.list(a.workspaceKey, a) });
  });

  // —— ★T101 stdio 可启动命令白名单（全局·仅管理员）——
  //   必须注册在 /:id 之前：否则 GET/PUT /allowlist 会被 /:id 那条当成 id='allowlist' 吞掉。
  r.get('/allowlist', requireAuth, adminOnly, (_req, res) => {
    res.json({ allowlist: store.stdioAllowlist(), defaults: DEFAULT_STDIO_ALLOWLIST });
  });
  r.put('/allowlist', requireAuth, adminOnly, (req, res) => {
    const allowlist = store.setStdioAllowlist((req.body as { allowlist?: unknown })?.allowlist);
    res.json({ ok: true, allowlist });
  });
  r.get('/pending-admin', requireAuth, adminOnly, (_req, res) => {
    res.json({ pending: store.pendingAdminList() });
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const badEnv = findRejectedEnvKeys((req.body as { env?: unknown })?.env);
    if (badEnv.length) {
      res.status(400).json({ error: rejectedEnvMessage(badEnv) });
      return;
    }
    const expected = req.body?.expectedVersion;
    if (expected !== undefined && expected !== store.get(a.workspaceKey, req.params.id, a)?.updatedAt) {
      res.status(409).json({ error: '服务配置已更新，请重新核对后再保存。' });
      return;
    }
    const s = store.update(a.workspaceKey, req.params.id, (req.body ?? {}) as Record<string, unknown>, a);
    if (!s) {
      res.status(404).json({ error: 'MCP 服务不存在' });
      return;
    }
    res.json({ ok: true, server: s, ...store.list(a.workspaceKey, a) });
  });

  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    if (enabled) {
      const cur = store.get(a.workspaceKey, req.params.id, a);
      if (cur?.pendingAdmin) {
        res.status(403).json({ error: stdioApprovalMessage(cur.command) });
        return;
      }
    }
    const s = store.setEnabled(a.workspaceKey, req.params.id, enabled, a);
    if (!s) {
      res.status(404).json({ error: 'MCP 服务不存在' });
      return;
    }
    res.json({ ok: true, server: s, ...store.list(a.workspaceKey, a) });
  });

  r.get('/:id/status', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const s = store.get(a.workspaceKey, req.params.id, a);
    if (!s) {
      res.status(404).json({ error: 'MCP 服务不存在' });
      return;
    }
    res.json({ status: s.status, enabled: s.enabled, toolCount: s.toolCount, lastError: s.lastError, pendingAdmin: s.pendingAdmin });
  });

  // 测试连通：三种传输均走真实握手并列工具，回写 connected(toolCount)/error。
  r.post('/:id/test', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const s = store.get(a.workspaceKey, req.params.id, a);
    if (!s) {
      res.status(404).json({ error: 'MCP 服务不存在' });
      return;
    }
    const local = s.transport === 'stdio';
    if (local ? !s.command : !s.url) {
      res.json({ ok: false, error: local ? '尚未填写启动命令' : '尚未填写服务地址' });
      return;
    }
    if (local && s.pendingAdmin) {
      res.status(403).json({ error: stdioApprovalMessage(s.command) });
      return;
    }
    const stale = () => res.status(409).json({ error: '服务已更新或有新的检测，旧结果已忽略。请刷新列表。' });
    const attempt = store.setStatus(a.workspaceKey, s.id, 'connecting', { expectedVersion: s.updatedAt });
    if (!attempt) { stale(); return; }
    let probe: Awaited<ReturnType<ProbeStdioFn>>;
    try {
      const secrets = store.getSecrets(a.workspaceKey, s.id);
      const remote = s.transport === 'sse' ? probeSseMcp : probeHttpMcp;
      probe = local
        ? await probeStdio(s.command!, s.args, secrets?.env ?? {})
        : await remote(s.url!, secrets?.headers ?? {}, 10000, outboundPolicyFor(a.role));
    } catch {
      probe = { ok: false, error: '连接测试中断，请检查服务配置后重试。' };
    }
    const result = store.setStatus(a.workspaceKey, s.id, probe.ok ? 'connected' : 'error', {
      expectedVersion: attempt.updatedAt, toolCount: probe.toolCount, error: probe.error,
    });
    if (!result) { stale(); return; }
    res.json({ updatedAt: result.updatedAt, ...(probe.ok ? { ok: true, toolCount: probe.toolCount, tools: probe.tools } : { ok: false, error: result.lastError }) });
  });

  /** 管理员一键批准（可跨账号）当前精确启动配置；body.workspaceKey 指定目标工作区。 */
  r.post('/:id/admin-enable', requireAuth, adminOnly, (req, res) => {
    const a = getAuth(res)!;
    const ws = (req.body as { workspaceKey?: unknown })?.workspaceKey;
    const key = typeof ws === 'string' && ws ? ws : a.workspaceKey;
    const expected = req.body?.expectedVersion;
    if (expected !== undefined && expected !== store.get(key, req.params.id, a)?.updatedAt) {
      res.status(409).json({ error: '服务配置已更新，请重新核对后再批准。' });
      return;
    }
    let s;
    try {
      s = store.adminApprove(key, req.params.id, a);
    } catch {
      res.status(409).json({ error: '无法核对该服务的环境变量，未保存审批；请重新填写环境变量后再批准。' });
      return;
    }
    if (!s) {
      res.status(404).json({ error: 'MCP 服务不存在' });
      return;
    }
    res.json({ ok: true, server: s, ...store.list(key, a) });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.workspaceKey, a) });
  });

  return r;
}
