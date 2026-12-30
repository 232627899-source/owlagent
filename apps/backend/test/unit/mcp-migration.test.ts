// ★T101 MCP stdio 高危门·存量迁移（升级方案 W10·2026-09-04）：
//   云端公开模式下，「本地进程（stdio）MCP」＝在服务器上真起一个进程。上线这道门之前配好的存量条目
//   不能一刀停用（那是弱化能力、也是丢用户数据），只能**只标不改**：扫出「已启用但启动命令不在白名单」的条数，
//   把管理员喊过来一键启用。这条门禁钉死的正是这份纪律：
//     ① 只统计不改数据——enabled / command / env 一字不动，条目一条不少；
//     ② 只在「比上次多出来」时才算 newly（每次启动都推一遍＝骚扰管理员）；
//     ③ 一键启用（adminApprove）后，被挡的条目立刻恢复下发，pending 归零；
//     ④ 白名单设空＝回落默认四项，绝不留「一个都不许起」的死局；
//     ⑤ 没接 gateResolver（本地桌面模式 / 旧调用方）→ 不判定、全放行，零回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpStore, DEFAULT_STDIO_ALLOWLIST } from '../../src/mcp/store.js';
import { Vault } from '../../src/core/vault.js';

const CUSTOMER = { role: 'user' as const, permissions: { terminal: false } };

/** 造一个带临时目录的 store（跑完自清）。 */
function makeStore(): { store: McpStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mcp-mig-'));
  return { store: new McpStore(dir, new Vault(dir)), dir };
}
/** 桩：3 条非白名单 stdio + 1 条 npx（白名单内·不该计）+ 1 条远程 http（不该计）。 */
function seed(store: McpStore): string[] {
  const bad = ['D:\\evil\\payload.exe', 'deno', '/opt/weird/run'].map(
    (c) => store.create('cust1', { name: c, transport: 'stdio', command: c })!.id,
  );
  store.create('cust1', { name: '正规', transport: 'stdio', command: 'npx', args: ['-y', 'server'] });
  store.create('cust1', { name: '远程', transport: 'http', url: 'https://mcp.example.com/http' });
  return bad;
}

test('T101 迁移扫描：3 条非白名单 stdio → pending=3、newly 只在新增时非零，数据一字不动', () => {
  const { store, dir } = makeStore();
  try {
    const bad = seed(store);
    store.setGateResolver(() => CUSTOMER);

    // ① 首轮：3 条待启用，全是新发作
    assert.deepEqual(store.scanPendingAdmin(), { pending: 3, newly: 3 }, '3 条非白名单 stdio 应全部计入；npx 与 http 不计');
    // ② 再扫：条数没变 → newly=0（每次启动都推一遍就是骚扰管理员）
    assert.deepEqual(store.scanPendingAdmin(), { pending: 3, newly: 0 }, '没有新增就不该再喊一遍');

    // ③ ★铁律 0：只标不改——5 条一条不少、全部仍 enabled、命令与传输原样
    const all = store.list('cust1').servers;
    assert.equal(all.length, 5, '迁移绝不删条目');
    assert.ok(all.every((s) => s.enabled), '迁移绝不悄悄停用任何条目');
    assert.equal(all.find((s) => s.id === bad[0])!.command, 'D:\\evil\\payload.exe', '启动命令一字不动');

    // ④ 普通客户视角：3 条标「待管理员启用」、不下发；npx 与 http 照常
    const view = store.list('cust1', CUSTOMER).servers;
    assert.equal(view.filter((s) => s.pendingAdmin).length, 3, '被挡的 3 条要在面板上如实标出来');
    const rt = store.enabledRuntime('cust1', CUSTOMER);
    assert.equal(rt.length, 2, '不放行的 stdio 条目不下发给引擎（npx + http 照常）');
    assert.ok(!JSON.stringify(rt).includes('payload.exe'), '对话 payload 里绝不能出现被挡的服务');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T101 一键启用：adminApprove 三条后 enabledRuntime 恢复 3/3、pending 归零（白名单一字未改）', () => {
  const { store, dir } = makeStore();
  try {
    const bad = seed(store);
    store.setGateResolver(() => CUSTOMER);
    assert.equal(store.scanPendingAdmin().pending, 3);

    for (const id of bad) assert.equal(store.adminApprove('cust1', id)?.adminApproved, true, '一键启用要真盖上背书章');

    const rt = store.enabledRuntime('cust1', CUSTOMER);
    assert.equal(rt.length, 5, '三条恢复 + npx + http ＝ 全部下发');
    assert.equal(rt.filter((s) => s.transport === 'stdio' && s.stdio_permitted).length, 4, '放行的 stdio 都要带 stdio_permitted 供引擎二次核验');
    assert.deepEqual(store.scanPendingAdmin(), { pending: 0, newly: 0 }, '全启用后不该再有待办');
    assert.deepEqual(store.stdioAllowlist(), DEFAULT_STDIO_ALLOWLIST, '一键启用只对这一条背书，绝不动全局白名单');
    assert.ok(store.list('cust1', CUSTOMER).servers.every((s) => !s.pendingAdmin), '徽章要跟着撤掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T101 白名单：管理员改名单即时生效；设空回落默认四项，绝不留「一个都不许起」的死局', () => {
  const { store, dir } = makeStore();
  try {
    const id = store.create('cust1', { name: 'deno 服务', transport: 'stdio', command: 'deno run x.ts' })!.id;
    store.setGateResolver(() => CUSTOMER);
    assert.equal(store.enabledRuntime('cust1', CUSTOMER).length, 0, '默认四项里没有 deno → 不下发');

    assert.deepEqual(store.setStdioAllowlist(['npx', 'Node.EXE', 'deno', 'deno']), ['npx', 'node', 'deno'], '规整：去后缀、转小写、去重');
    assert.equal(store.enabledRuntime('cust1', CUSTOMER).length, 1, '加进白名单后立刻可用（同一条目，无需重建）');
    assert.equal(store.list('cust1', CUSTOMER).servers.find((s) => s.id === id)!.pendingAdmin, undefined);

    assert.deepEqual(store.setStdioAllowlist([]), DEFAULT_STDIO_ALLOWLIST, '设空＝恢复默认四项');
    assert.deepEqual(store.setStdioAllowlist('乱填'), DEFAULT_STDIO_ALLOWLIST, '非数组＝恢复默认四项');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T101 零回归：没接 gateResolver（本地桌面模式/旧调用方）→ 不判定、全放行、不计数', () => {
  const { store, dir } = makeStore();
  try {
    seed(store);
    // 没接解析器：扫不出主体 → 一条都不判定
    assert.deepEqual(store.scanPendingAdmin(), { pending: 0, newly: 0 }, '反解不出所属账号就不该乱判');
    // 单参调用（旧调用方 / 未接闸）→ 全部启用项照常下发
    assert.equal(store.enabledRuntime('cust1').length, 5, '不传 auth 一律放行——绝不因为没传参数就砍掉既有能力');
    assert.ok(store.list('cust1').servers.every((s) => !s.pendingAdmin), '不传 auth 时不该标任何徽章');

    // 接上解析器但主体是管理员（本地桌面模式主人）→ 同样全放行
    store.setGateResolver(() => ({ role: 'admin' as const, permissions: { terminal: true } }));
    assert.equal(store.enabledRuntime('cust1').length, 5, '本地桌面模式（单人即管理员）零影响');
    assert.deepEqual(store.scanPendingAdmin(), { pending: 0, newly: 0 }, '管理员名下不该有待启用条目');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
