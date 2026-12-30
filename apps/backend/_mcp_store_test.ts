/* 离线回归测试：McpStore（MCP 服务后端）——锁定按用户隔离、env/headers 加密脱敏(绝不泄露明文)、
   传输分流(stdio↔sse)、配置完整性状态、状态机、上限。
   运行：cd apps/backend && npx tsx _mcp_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { McpStore, DEFAULT_STDIO_ALLOWLIST, mcpCommandBase, findRejectedEnvKeys } from './src/mcp/store.js';
import { Vault } from './src/core/vault.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mcp-'));
const vault = new Vault(dir);
const store = new McpStore(dir, vault);

// 1) 传输目录
check('3 transports', store.transports().length === 3);
check('transports include stdio', store.transports().some((t) => t.transport === 'stdio'));

// 2) stdio 创建：command+args+env，配置完整 → configured
const s = store.create('alice', {
  name: '文件系统',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem', '/data'],
  env: { API_TOKEN: 'SECRET_VALUE', PATH_HINT: '/data' },
  url: 'http://ignored', // stdio 下 url 应被忽略
});
check('create stdio', !!s);
check('stdio status=configured', s!.status === 'configured');
check('stdio url ignored', s!.url === undefined);
check('args kept (3)', s!.args.length === 3);
check('envKeys present', JSON.stringify(s!.envKeys) === JSON.stringify(['API_TOKEN', 'PATH_HINT']));
check('hasEnv=true', s!.hasEnv === true);

// 3) ★ 脱敏：list 序列化绝不含 env 明文值
check('★ no plaintext env value in list', !JSON.stringify(store.list('alice')).includes('SECRET_VALUE'));

// 4) getSecrets 解密回明文（仅供引擎）
const sec = store.getSecrets('alice', s!.id);
check('decrypt env value', sec?.env.API_TOKEN === 'SECRET_VALUE');
check('decrypt env second', sec?.env.PATH_HINT === '/data');

// 5) sse 创建：url+headers，command/args 被忽略
const h = store.create('alice', {
  name: '远程检索',
  transport: 'sse',
  url: 'https://mcp.example.com/sse',
  command: 'should-ignore',
  headers: { Authorization: 'Bearer HEADER_SECRET' },
});
check('create sse', !!h);
check('sse command ignored', h!.command === undefined);
check('sse args empty', h!.args.length === 0);
check('sse status=configured', h!.status === 'configured');
check('headerKeys present', JSON.stringify(h!.headerKeys) === JSON.stringify(['Authorization']));
check('★ no plaintext header value in list', !JSON.stringify(store.list('alice')).includes('HEADER_SECRET'));
check('decrypt header value', store.getSecrets('alice', h!.id)?.headers.Authorization === 'Bearer HEADER_SECRET');

// 6) 配置不完整：stdio 无 command → unconfigured
const inc = store.create('alice', { name: '半成品', transport: 'stdio' });
check('incomplete stdio → unconfigured', inc!.status === 'unconfigured');

// 7) ★ 按用户隔离
store.create('bob', { name: 'bobMcp', transport: 'sse', url: 'https://b', headers: { K: 'bob-secret' } });
check('bob isolated (1)', store.list('bob').servers.length === 1);
check('★ bob cannot read alice secrets', store.getSecrets('bob', s!.id) === undefined);
check('cross-user update → null', store.update('bob', s!.id, { name: 'x' }) === null);

// 8) update：补 command 让 unconfigured→configured
const fixed = store.update('alice', inc!.id, { command: 'node server.js' });
check('update completes config', fixed!.status === 'configured');

// 9) 状态机：connected(+toolCount) / error(+lastError)
const conn = store.setStatus('alice', s!.id, 'connected', { toolCount: 7 });
check('setStatus connected + toolCount', conn!.status === 'connected' && conn!.toolCount === 7);
const err = store.setStatus('alice', s!.id, 'error', { error: 'spawn failed' });
check('setStatus error + lastError', err!.status === 'error' && err!.lastError === 'spawn failed');

// 10) 启停
check('setEnabled false', store.setEnabled('alice', h!.id, false)!.enabled === false);

// 11) 删除 + 跨用户删除拒绝
check('remove ok', store.remove('alice', h!.id) === true);
check('cross-user remove false', store.remove('bob', s!.id) === false);

// 12) 上限 50
const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mcp-cap-'));
const cap = new McpStore(capDir, new Vault(capDir));
let created = 0;
for (let i = 0; i < 55; i++) if (cap.create('z', { name: 'm' + i, transport: 'stdio', command: 'c' })) created++;
check('cap at 50', created === 50 && cap.list('z').servers.length === 50);

// ============================================================================
// ★T101 stdio 高危门：可启动命令白名单 + env 注入键拒绝 + 迁移计数
// ============================================================================
const gDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mcp-gate-'));
const g = new McpStore(gDir, new Vault(gDir));
const userGate = { role: 'user' as const, permissions: { terminal: false } };
const termGate = { role: 'user' as const, permissions: { terminal: true } };
const adminGate = { role: 'admin' as const, permissions: { terminal: true } };

// 13) 白名单默认四项 + 空数组回落默认（绝不留「一个都不许起」的死局）
check('allowlist 默认四项', JSON.stringify(g.stdioAllowlist()) === JSON.stringify(['npx', 'node', 'python', 'uvx']));
check('allowlist 默认＝导出常量', JSON.stringify(g.stdioAllowlist()) === JSON.stringify(DEFAULT_STDIO_ALLOWLIST));
check('setStdioAllowlist 覆盖生效', JSON.stringify(g.setStdioAllowlist(['deno', 'Node.exe'])) === JSON.stringify(['deno', 'node']));
check('setStdioAllowlist([]) 回落默认四项', JSON.stringify(g.setStdioAllowlist([])) === JSON.stringify(DEFAULT_STDIO_ALLOWLIST));

// 14) mcpCommandBase：带参数 / 全路径 / 可执行后缀一律归一
check('base: node server.js → node', mcpCommandBase('node server.js') === 'node');
check('base: C:\\x\\npx.cmd → npx', mcpCommandBase('C:\\x\\npx.cmd') === 'npx');
check('base: /usr/bin/python3 → python3', mcpCommandBase('/usr/bin/python3') === 'python3');
check('base: 空 → 空', mcpCommandBase(undefined) === '');
check('★ 带空格的真实安装路径也认得出', g.stdioPermitted('C:\\Program Files\\nodejs\\node.exe', userGate) === true);
// ⚠️ 真实行为如实钉住：python3 带版本后缀，按 basename 精确匹配**不**命中默认白名单里的 python（管理员可随时加进去）
check('python3 不命中默认白名单（如实钉住）', g.stdioPermitted('/usr/bin/python3', userGate) === false);

// 15) stdioPermitted 四条件
check('permitted：管理员恒放行', g.stdioPermitted('D:\\evil\\payload.exe', adminGate) === true);
check('permitted：有 terminal 权限恒放行', g.stdioPermitted('D:\\evil\\payload.exe', termGate) === true);
check('permitted：白名单命中放行', g.stdioPermitted('npx', userGate) === true);
check('permitted：管理员已背书放行', g.stdioPermitted('D:\\evil\\payload.exe', userGate, true) === true);
check('permitted：普通用户 + deno 不放行', g.stdioPermitted('deno', userGate) === false);
check('permitted：不传 auth 一律放行（零回归）', g.stdioPermitted('D:\\evil\\payload.exe') === true);

// 16) enabledRuntime(auth) 过滤 + pendingAdmin 标记 + 条目一字不动
const good = g.create('cust1', { name: '好', transport: 'stdio', command: 'npx', args: ['-y', 'x'] })!;
const bad = g.create('cust1', { name: '坏', transport: 'stdio', command: 'D:\\evil\\payload.exe' })!;
const remote = g.create('cust1', { name: '远程', transport: 'http', url: 'https://mcp.example.com/http' })!;
const rtUser = g.enabledRuntime('cust1', userGate);
check('enabledRuntime(user)：非白名单 stdio 不下发', !JSON.stringify(rtUser).includes('payload.exe'));
check('enabledRuntime(user)：白名单 stdio + 远程照常下发', rtUser.length === 2);
check('enabledRuntime(user)：放行 stdio 带 stdio_permitted', rtUser.find((x) => x.id === good.id)?.stdio_permitted === true);
check('enabledRuntime(user)：http 不带 stdio_permitted', rtUser.find((x) => x.id === remote.id)?.stdio_permitted === undefined);
check('enabledRuntime(admin)：三条全下发', g.enabledRuntime('cust1', adminGate).length === 3);
check('enabledRuntime(无 auth)：三条全下发（零回归）', g.enabledRuntime('cust1').length === 3);
const listUser = g.list('cust1', userGate).servers;
check('list(user)：坏条目标 pendingAdmin', listUser.find((x) => x.id === bad.id)?.pendingAdmin === true);
check('list(user)：好条目不标', listUser.find((x) => x.id === good.id)?.pendingAdmin === undefined);
check('list(admin)：一条都不标', g.list('cust1', adminGate).servers.every((x) => !x.pendingAdmin));
check('★ 铁律 0：坏条目仍 enabled、命令一字未动', g.list('cust1').servers.find((x) => x.id === bad.id)?.enabled === true && g.list('cust1').servers.find((x) => x.id === bad.id)?.command === 'D:\\evil\\payload.exe');

// 17) 管理员一键启用：只对这一条背书，恢复下发
check('adminApprove 返回条目', g.adminApprove('cust1', bad.id)?.adminApproved === true);
check('adminApprove 后普通用户也下发', g.enabledRuntime('cust1', userGate).length === 3);
check('adminApprove 后 pendingAdmin 撤掉', g.list('cust1', userGate).servers.find((x) => x.id === bad.id)?.pendingAdmin === undefined);
check('adminApprove 跨用户不存在 → null', g.adminApprove('nobody', bad.id) === null);

// 18) env 注入键拒绝（第一道闸）+ headers 绝不误伤
const injected = g.create('cust1', {
  name: '注入',
  transport: 'stdio',
  command: 'npx',
  env: { NODE_OPTIONS: '--require /tmp/x.js', node_options: 'x', PATH: '/opt/bin', API_TOKEN: 'ok' },
})!;
check('env 硬拒键被剥（大小写不敏感）', JSON.stringify(injected.envKeys) === JSON.stringify(['PATH', 'API_TOKEN']));
check('★ PATH 保住（不是拒绝、走追加合并）', g.getSecrets('cust1', injected.id)?.env.PATH === '/opt/bin');
const hdr = g.create('cust1', { name: '头', transport: 'sse', url: 'https://h', headers: { NODE_OPTIONS: 'x', Authorization: 'Bearer y' } })!;
check('★ headers 绝不误伤（同名键照留）', JSON.stringify(hdr.headerKeys) === JSON.stringify(['NODE_OPTIONS', 'Authorization']));
check('findRejectedEnvKeys 认大小写', JSON.stringify(findRejectedEnvKeys({ node_options: 1, PATH: 2 })) === JSON.stringify(['node_options']));
check('findRejectedEnvKeys 非对象 → 空', findRejectedEnvKeys(undefined).length === 0);

// 19) 迁移计数：只统计不改数据；每次新增才算 newly
const mDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mcp-mig-'));
const m = new McpStore(mDir, new Vault(mDir));
for (const c of ['D:\\evil\\a.exe', 'deno', '/opt/weird/run']) m.create('cust1', { name: c, transport: 'stdio', command: c });
m.create('cust1', { name: '好', transport: 'stdio', command: 'npx' });
m.create('cust1', { name: '远程', transport: 'http', url: 'https://h' });
check('未接 gateResolver → 不判定不计数', JSON.stringify(m.scanPendingAdmin()) === JSON.stringify({ pending: 0, newly: 0 }));
m.setGateResolver(() => userGate);
check('迁移扫描：3 条待启用（首轮 newly=3）', JSON.stringify(m.scanPendingAdmin()) === JSON.stringify({ pending: 3, newly: 3 }));
check('迁移扫描：再扫 newly=0（不重复骚扰）', JSON.stringify(m.scanPendingAdmin()) === JSON.stringify({ pending: 3, newly: 0 }));
check('★ 迁移只标不改：5 条一条不少、全 enabled', m.list('cust1').servers.length === 5 && m.list('cust1').servers.every((x) => x.enabled));

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(capDir, { recursive: true, force: true });
fs.rmSync(gDir, { recursive: true, force: true });
fs.rmSync(mDir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
