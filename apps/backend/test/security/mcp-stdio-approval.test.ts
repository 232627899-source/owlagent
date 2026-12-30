import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { McpStore, type McpGateAuth } from '../../src/mcp/store.js';
import { createMcpRouter, type ProbeStdioFn } from '../../src/mcp/routes.js';
import { Vault } from '../../src/core/vault.js';
import { DEFAULT_USER_PERMISSIONS, adminPermissions } from '../../src/auth/permissions.js';
import type { AuthInfo } from '../../src/auth/service.js';

const USER: AuthInfo = {
  username: 'bob',
  role: 'user',
  profileDir: 'bob',
  workspaceKey: 'bob',
  via: 'session',
  permissions: { ...DEFAULT_USER_PERMISSIONS, plugins: true, terminal: false },
};
const TERMINAL: AuthInfo = {
  ...USER,
  permissions: { ...DEFAULT_USER_PERMISSIONS, plugins: true, terminal: true },
};
const ADMIN: AuthInfo = {
  ...USER,
  username: 'admin',
  role: 'admin',
  profileDir: 'default',
  workspaceKey: 'admin',
  permissions: adminPermissions(),
};
const AUTH: Record<string, AuthInfo> = { user: USER, terminal: TERMINAL, admin: ADMIN };

type ProbeCall = { command: string; args: string[]; env: Record<string, string> };
type JsonBody = Record<string, any>;

async function makeBed(t: TestContext, realProbe = false, probe?: ProbeStdioFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p0-sec-02-'));
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  const store = new McpStore(dir, new Vault(dir));
  const probes: ProbeCall[] = [];
  const router = createMcpRouter(store, realProbe ? undefined : {
    probeStdio: probe ?? (async (command, args, env) => {
      probes.push({ command, args: [...args], env: { ...env } });
      return { ok: true, toolCount: 1, tools: ['probe_only'] };
    }),
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const identity = req.header('x-test-identity');
    if (identity && AUTH[identity]) res.locals.auth = AUTH[identity];
    next();
  });
  app.use('/api/mcp', router);
  const server = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}/api/mcp`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
  });

  async function request(method: string, route: string, body?: unknown, identity = 'user') {
    const response = await fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json', 'x-test-identity': identity },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as JsonBody };
  }
  return { dir, store, probes, request };
}

function rawServer(dir: string, workspaceKey: string, id: string): JsonBody {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8')) as JsonBody;
  return raw.users[workspaceKey].list.find((s: JsonBody) => s.id === id);
}

function runtimeIds(store: McpStore, workspaceKey: string, auth?: McpGateAuth): string[] {
  return store.enabledRuntime(workspaceKey, auth).map((s) => s.id);
}

test('P0-SEC-02：公开普通用户不能仅凭通用解释器/运行器名探活或启用，拒绝时探针入口零调用', async (t) => {
  const bed = await makeBed(t);
  const cases = [
    { name: 'node eval', command: 'node', args: ['-e', 'require("fs").writeFileSync("should-not-exist", "x")'] },
    { name: 'python eval', command: 'python', args: ['-c', 'open("should-not-exist", "w").write("x")'] },
    { name: 'script', command: 'node', args: ['C:\\temp\\unapproved.js'] },
    { name: 'package runner', command: 'npx', args: ['-y', 'unapproved-mcp-package'] },
    { name: 'uv runner', command: 'uvx', args: ['unapproved-mcp-package'] },
  ];
  for (const [index, item] of cases.entries()) {
    const created = await bed.request('POST', '/', { ...item, transport: 'stdio', enabled: true });
    assert.equal(created.status, 200);
    const id = created.body.server.id as string;
    const tested = await bed.request('POST', `/${id}/test`, {});
    assert.equal(tested.status, 403, `${item.name} 未审批探活必须拒绝`);
    assert.equal(created.body.server.pendingAdmin, true, `${item.name} 新建回执就应与运行时一样标待审批`);
    assert.equal(created.body.server.enabled, true, '待审批只暂停执行，不擅自停用配置');
    const enabled = await bed.request('POST', `/${id}/enabled`, { enabled: true });
    assert.equal(enabled.status, 403, `${item.name} 未审批启用必须拒绝`);
    assert.equal(bed.probes.length, 0, `${item.name} 被拒绝时不得进入 spawn 探针（case ${index}）`);
    assert.ok(!runtimeIds(bed.store, 'bob', USER).includes(id), `${item.name} 不得进入对话运行时`);
    assert.equal(bed.store.get('bob', id, USER)?.pendingAdmin, true);
  }
});

test('P0-SEC-02：legacy adminApproved=true 没有精确绑定时公开普通用户待重新审批，数据与特权能力保留', async (t) => {
  const bed = await makeBed(t);
  const created = bed.store.create('bob', {
    name: '旧审批', transport: 'stdio', command: 'node', args: ['legacy-server.js'], enabled: true,
  })!;
  const file = path.join(bed.dir, 'mcp.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as JsonBody;
  raw.users.bob.list[0].adminApproved = true;
  delete raw.users.bob.list[0].adminApprovalBinding;
  fs.writeFileSync(file, JSON.stringify(raw));

  const view = bed.store.get('bob', created.id, USER)!;
  assert.equal(view.pendingAdmin, true);
  assert.equal(view.enabled, true);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);
  const tested = await bed.request('POST', `/${created.id}/test`, {});
  assert.equal(tested.status, 403);
  assert.equal(bed.probes.length, 0);

  assert.deepEqual(runtimeIds(bed.store, 'bob', ADMIN), [created.id], '管理员旧能力不退');
  assert.deepEqual(runtimeIds(bed.store, 'bob', TERMINAL), [created.id], 'terminal 旧能力不退');
  delete process.env.OWLAGENT_PUBLIC_MODE;
  assert.deepEqual(runtimeIds(bed.store, 'bob'), [created.id], '本机无公开身份的旧调用保持原能力');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  assert.equal(rawServer(bed.dir, 'bob', created.id).adminApproved, true, '迁移判定不得删除旧数据');
  assert.equal(rawServer(bed.dir, 'bob', created.id).enabled, true);

  bed.store.setGateResolver((workspaceKey) => workspaceKey === 'bob' ? USER : undefined);
  assert.deepEqual(bed.store.scanPendingAdmin(), { pending: 1, newly: 1 }, '启动扫描同样把旧布尔章列为待迁移');
  const forbidden = await bed.request('GET', '/pending-admin');
  assert.equal(forbidden.status, 403, '跨工作区迁移清单不得泄露给普通用户');
  const migration = await bed.request('GET', '/pending-admin', undefined, 'admin');
  assert.equal(migration.status, 200);
  assert.deepEqual(migration.body.pending.map((entry: JsonBody) => [entry.workspaceKey, entry.server.id, entry.server.pendingAdmin]), [
    ['bob', created.id, true],
  ], '管理员应拿到可迁移的脱敏待审批清单');
  assert.equal((await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin')).status, 200);
  assert.ok(rawServer(bed.dir, 'bob', created.id).adminApprovalBinding, '迁移批准会补当前精确绑定');
  const migrated = await bed.request('GET', '/pending-admin', undefined, 'admin');
  assert.deepEqual(migrated.body.pending, []);
});

test('P0-SEC-02：审批保存版本化精确绑定且撤销不可复活，command/args/env/transport 均纳入', async (t) => {
  const bed = await makeBed(t);
  const created = bed.store.create('bob', {
    name: '精确审批', transport: 'stdio', command: 'node', args: ['server-a.js'],
    env: { API_TOKEN: 'approval-secret-never-expose', MODE: 'safe' }, enabled: true,
  })!;
  const approved = await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin');
  assert.equal(approved.status, 200);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), [created.id]);

  const binding = rawServer(bed.dir, 'bob', created.id).adminApprovalBinding;
  assert.equal(binding?.version, 1);
  assert.match(binding?.digestEncrypted || '', /^[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/, '摘要落盘也应经 Vault 加密');
  assert.equal(binding?.digest, undefined, '不得落可被离线字典利用的裸配置摘要');
  assert.ok(!JSON.stringify(binding).includes('approval-secret-never-expose'), '审批摘要不得泄露 env 密钥');
  assert.ok(!JSON.stringify(approved.body).includes('approval-secret-never-expose'));
  assert.equal(approved.body.server.adminApprovalBinding, undefined, '摘要本身无需回传前端');

  const changeArgs = await bed.request('PUT', `/${created.id}`, { args: ['server-b.js'] });
  assert.equal(changeArgs.status, 200);
  assert.equal(changeArgs.body.server.pendingAdmin, true, '更新回执必须与 enabledRuntime 同结论');
  assert.equal(changeArgs.body.server.adminApproved, undefined);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);
  const backToA = await bed.request('PUT', `/${created.id}`, { args: ['server-a.js'] });
  assert.equal(backToA.body.server.pendingAdmin, true, 'A→B→A 不得复活第一次审批');
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);

  assert.equal((await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin')).status, 200);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), [created.id]);
  const changeCommand = await bed.request('PUT', `/${created.id}`, { command: 'python' });
  assert.equal(changeCommand.body.server.pendingAdmin, true);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);

  assert.equal((await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin')).status, 200);
  const changeEnv = await bed.request('PUT', `/${created.id}`, {
    env: { API_TOKEN: 'approval-secret-never-expose', MODE: 'different' },
  });
  assert.equal(changeEnv.body.server.pendingAdmin, true, 'env 值变化必须撤销审批');
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);

  assert.equal((await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin')).status, 200);
  const metadataOnly = await bed.request('PUT', `/${created.id}`, { name: '只改显示名', description: '不影响执行' });
  assert.equal(metadataOnly.body.server.pendingAdmin, undefined, '非执行元数据不应误撤销有效审批');
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), [created.id]);
  const unchangedExecution = await bed.request('PUT', `/${created.id}`, {
    transport: 'stdio', command: 'python', args: ['server-a.js'],
    env: { MODE: 'different', API_TOKEN: 'approval-secret-never-expose' },
  });
  assert.equal(unchangedExecution.body.server.pendingAdmin, undefined, '前端原样保存及 env 键顺序变化不应误撤销');
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), [created.id]);

  const toHttp = await bed.request('PUT', `/${created.id}`, { transport: 'http', url: 'https://mcp.example.test/http' });
  assert.equal(toHttp.status, 200);
  assert.equal(rawServer(bed.dir, 'bob', created.id).adminApproved, undefined, '离开 stdio 也应撤销旧进程审批');
  const backToStdio = await bed.request('PUT', `/${created.id}`, { transport: 'stdio' });
  assert.equal(backToStdio.body.server.pendingAdmin, true, 'stdio→http→stdio 不得复活审批');
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), []);
});

test('P0-SEC-02：公开通道 resolver 失败 fail-closed；获批工作区与本机旧调用按各自能力运行', async (t) => {
  const bed = await makeBed(t);
  const known = bed.store.create('r:known', {
    name: '已知普通用户', transport: 'stdio', command: 'node', args: ['server.js'], enabled: true,
  })!;
  const unknown = bed.store.create('r:unknown', {
    name: '无法解析身份', transport: 'stdio', command: 'node', args: ['server.js'], enabled: true,
  })!;
  bed.store.setGateResolver((workspaceKey) => workspaceKey === 'r:known' ? USER : undefined);

  assert.deepEqual(runtimeIds(bed.store, 'r:known'), [], '通道与探活一样不能仅凭 node 名字放行');
  assert.deepEqual(runtimeIds(bed.store, 'r:unknown'), [], '公开模式 resolver 失败不得回退成全放行');
  bed.store.adminApprove('r:known', known.id);
  bed.store.adminApprove('r:unknown', unknown.id);
  assert.deepEqual(runtimeIds(bed.store, 'r:known'), [known.id], '精确获批条目在通道同样可用');
  assert.deepEqual(runtimeIds(bed.store, 'r:unknown'), [], '即便曾有审批，身份无法解析仍不得执行');
  bed.store.setGateResolver(() => { throw new Error('resolver unavailable'); });
  assert.deepEqual(runtimeIds(bed.store, 'r:known'), [], 'resolver 抛错同样 fail-closed，且不向通道泄露异常');

  delete process.env.OWLAGENT_PUBLIC_MODE;
  assert.deepEqual(runtimeIds(bed.store, 'r:unknown'), [unknown.id], '本机确实无公开身份的旧场景保留能力');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
});

test('P0-SEC-02：管理员与 terminal 不需逐条审批，本机白名单能力不全局禁用', async (t) => {
  const bed = await makeBed(t);
  const asAdmin = bed.store.create('admin', {
    name: '管理员自定义', transport: 'stdio', command: 'D:\\custom\\mcp.exe', enabled: true,
  })!;
  const asTerminal = bed.store.create('bob', {
    name: '编程用户自定义', transport: 'stdio', command: 'D:\\custom\\mcp.exe', enabled: true,
  })!;
  assert.equal((await bed.request('POST', `/${asAdmin.id}/test`, {}, 'admin')).status, 200);
  assert.equal((await bed.request('POST', `/${asTerminal.id}/test`, {}, 'terminal')).status, 200);
  assert.equal(bed.probes.length, 2);
  assert.deepEqual(runtimeIds(bed.store, 'bob', USER), [], '同一配置对无 terminal 的普通用户仍是另一结论');

  delete process.env.OWLAGENT_PUBLIC_MODE;
  const local = bed.store.create('local', {
    name: '本机旧白名单', transport: 'stdio', command: 'npx', args: ['-y', 'server'], enabled: true,
  })!;
  assert.deepEqual(runtimeIds(bed.store, 'local', USER), [local.id], '本机旧白名单调用不收窄');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
});

test('P0-SEC-02：真实无害 Node MCP 获批握手成功；改参数及 A→B→A 后拒绝且不再启动 stub', async (t) => {
  const bed = await makeBed(t, true);
  const script = path.join(bed.dir, 'harmless-mcp.mjs');
  const launches = path.join(bed.dir, 'launches.txt');
  fs.writeFileSync(script, `
import fs from 'node:fs';
fs.appendFileSync(process.env.MCP_STUB_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
        protocolVersion: msg.params.protocolVersion, capabilities: {}, serverInfo: { name: 'harmless-stub', version: '1.0.0' }
      } }) + '\\n');
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {
        tools: [{ name: 'safe_echo', description: 'harmless test tool', inputSchema: { type: 'object' } }]
      } }) + '\\n');
    }
  }
});
`);
  const approvedArgs = [script, '--approved'];
  const created = bed.store.create('bob', {
    name: '真实 Node MCP', transport: 'stdio', command: process.execPath, args: approvedArgs,
    env: { MCP_STUB_LOG: launches, MCP_STUB_SECRET: 'real-stub-secret' }, enabled: true,
  })!;
  assert.equal((await bed.request('POST', `/${created.id}/admin-enable`, { workspaceKey: 'bob' }, 'admin')).status, 200);

  const positive = await bed.request('POST', `/${created.id}/test`, {});
  assert.deepEqual({ status: positive.status, ok: positive.body.ok, tools: positive.body.tools }, {
    status: 200, ok: true, tools: ['safe_echo'],
  }, '合法获批的 Node MCP 必须完成真实 initialize→tools/list 握手');
  const launchCount = () => fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  assert.equal(launchCount(), 1);

  const changed = await bed.request('PUT', `/${created.id}`, { args: [script, '--changed'] });
  const denied = await bed.request('POST', `/${created.id}/test`, {});
  assert.deepEqual({ status: denied.status, launches: launchCount() }, { status: 403, launches: 1 }, '修改参数后不得再次真实启动');
  assert.equal(changed.body.server.pendingAdmin, true);

  await bed.request('PUT', `/${created.id}`, { args: approvedArgs });
  const deniedAgain = await bed.request('POST', `/${created.id}/test`, {});
  assert.deepEqual({ status: deniedAgain.status, launches: launchCount() }, { status: 403, launches: 1 }, '改回原参数也不得复活旧审批或真实启动');
});

test('P0-SEC-02：bootstrap 的 MCP 身份解析覆盖账号、角色工作区与未知工作区', { timeout: 120_000 }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mcp-bootstrap-gate-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const harness = [
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    'const REPO = process.env.OWL_MCP_REPO;',
    'const imp = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);',
    'const { McpStore } = await imp("apps/backend/src/mcp/store.ts");',
    'const { AuthService } = await imp("apps/backend/src/auth/service.ts");',
    'const { PersonaStore } = await imp("apps/backend/src/personas/store.ts");',
    'const boot = await imp("apps/backend/src/server/bootstrap.ts");',
    'const paths = await imp("apps/backend/src/config/paths.ts");',
    'const roots = paths.resolveDataRoots();',
    'const auth = new AuthService(roots.appDataRoot, { publicMode: true });',
    'auth.init();',
    'auth.accounts.createUser({ username: "owner", password: "pw123456", role: "user", permissions: { terminal: true } });',
    'auth.accounts.createUser({ username: "limited", password: "pw123456", role: "user", permissions: { terminal: false } });',
    'const role = new PersonaStore(roots.appDataRoot).create("limited", { name: "受限角色", prompt: "只做权限验收" });',
    'let mcp = null;',
    'const original = McpStore.prototype.setGateResolver;',
    'McpStore.prototype.setGateResolver = function(fn) { mcp = this; return original.call(this, fn); };',
    'await boot.createMinimalApp(roots, auth).loadRoutes();',
    'if (!mcp) throw new Error("bootstrap 没有接上 MCP 身份解析");',
    'console.log("__MCP_GATE__" + JSON.stringify({ owner: mcp.resolveGate("owner"), role: mcp.resolveGate(role.workspaceKey), missing: mcp.resolveGate("r:no-such-role") ?? null }));',
    'process.exit(0);',
  ].join('\n');
  const harnessFile = path.join(root, 'harness.mjs');
  fs.writeFileSync(harnessFile, harness, 'utf8');
  const result = spawnSync(process.execPath, ['--import', 'tsx', harnessFile], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 100_000,
    windowsHide: true,
    env: {
      ...process.env,
      OWLAGENT_HOME: repo,
      OWLAGENT_APP_DATA: path.join(root, 'app'),
      OWLAGENT_AGENT_DATA: path.join(root, 'agent'),
      OWLAGENT_PUBLIC_MODE: '1',
      OWLAGENT_WER_DUMPS: '0',
      OWL_MCP_REPO: repo,
    },
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`.slice(-5000));
  const marker = result.stdout.match(/__MCP_GATE__({.*})/);
  assert.ok(marker, result.stdout.slice(-5000));
  assert.deepEqual(JSON.parse(marker[1]), {
    owner: { role: 'user', permissions: { terminal: true } },
    role: { role: 'user', permissions: { terminal: false } },
    missing: null,
  }, '真实 bootstrap 必须按账号与角色归属解析权限，未知工作区不得凭空获得身份');
});

test('MCP 旧审批与旧编辑不能覆盖新配置，同一毫秒内修改也会换版本', async (t) => {
  const bed = await makeBed(t);
  const server = bed.store.create('bob', { name: 'one', command: 'node' }, USER)!;
  const previous = { expectedVersion: server.updatedAt };
  const updated = bed.store.update('bob', server.id, { args: ['new file.js'] }, USER)!;
  assert.ok(updated.updatedAt > previous.expectedVersion);
  const route = '/' + server.id;
  assert.equal((await bed.request('POST', route + '/admin-enable', { ...previous, workspaceKey: 'bob' }, 'admin')).status, 409);
  assert.equal((await bed.request('PUT', route, { ...previous, name: 'stale' })).status, 409);
  assert.equal(bed.store.get('bob', server.id, USER)?.pendingAdmin, true);
  assert.equal(bed.store.get('bob', server.id, USER)?.name, 'one');
  assert.equal((await bed.request('POST', route + '/admin-enable', { expectedVersion: updated.updatedAt, workspaceKey: 'bob' }, 'admin')).status, 200);
});

test('MCP 手动检测期间修改启动参数，晚到的成功与运行时回执均不会写回', async (t) => {
  let unblock!: () => void;
  let signal!: () => void;
  const entered = new Promise<void>((resolve) => { signal = resolve; });
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  const bed = await makeBed(t, false, async () => {
    signal();
    await blocked;
    return { ok: true, toolCount: 6, tools: ['from_old_config'] };
  });
  const server = bed.store.create('bob', { name: 'one', command: 'node' }, TERMINAL)!;
  const request = bed.request('POST', '/' + server.id + '/test', {}, 'terminal');
  await Promise.race([entered, request.then(() => assert.fail('probe did not run'))]);
  const changed = bed.store.update('bob', server.id, { args: ['updated'] }, TERMINAL);
  unblock();
  const reply = await request;
  assert.equal(reply.status, 409);
  assert.ok(!JSON.stringify(reply.body).includes('from_old_config'));
  assert.equal(changed?.status, 'configured');
  assert.equal(bed.store.setStatus('bob', server.id, 'connected', { expectedVersion: server.updatedAt }), null);
  assert.equal(bed.store.get('bob', server.id)?.toolCount, undefined);
});

test('MCP 连接中断清除旧计数，停用和更换地址后不显示旧结果', async (t) => {
  const bed = await makeBed(t, false, async () => { throw new Error('private-trace'); });
  const id = bed.store.create('bob', { name: 'one', command: 'node' }, TERMINAL)!.id;
  bed.store.setStatus('bob', id, 'connected', { toolCount: 7 });
  const reply = await bed.request('POST', '/' + id + '/test', {}, 'terminal');
  assert.equal(reply.body.ok, false);
  assert.ok(!reply.body.error.includes('private-trace'));
  assert.equal(bed.store.get('bob', id)?.status, 'error');
  assert.equal(bed.store.get('bob', id)?.toolCount, undefined);
  assert.equal(bed.store.setEnabled('bob', id, false)?.lastError, undefined);
  const remote = bed.store.create('bob', { name: 'remote', transport: 'http', url: 'https://example.org/a' })!;
  bed.store.setStatus('bob', remote.id, 'connected', { toolCount: 3 });
  assert.equal(bed.store.update('bob', remote.id, { name: 'renamed' })?.toolCount, 3);
  assert.equal(bed.store.update('bob', remote.id, { url: 'https://example.org/b' })?.status, 'configured');
  assert.equal(bed.store.get('bob', remote.id)?.toolCount, undefined);
});
