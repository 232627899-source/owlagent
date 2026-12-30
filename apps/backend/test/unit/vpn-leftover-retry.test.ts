/**
 * 上次崩溃留下的死口，这次启动补还原又没做成（开机正忙，命令超时）：提示里写着「断开 VPN、停止时都会再试一次」，就得真的再试。
 *  ① 没连 VPN 时点「重试还原」（就是断开那个接口）会再试，试成了提示和按钮才消失；② 接着连上了 VPN、系统代理没接管成的，断开时
 *  自己的桥还开着，不能当成「有别的程序在用那个口」而不还原；③ 有序关停时也会再试。
 * 全程用假机器和本机一个没人听的节点，不更改系统设置，不访问外网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VPN_BRIDGE_PORT, connectVpn, disconnectVpn, initVpn, vpnStatus } from '../../src/net/vpn.js';
import { SYSPROXY_RECORD, SystemProxyTakeover, type TakeoverDeps } from '../../src/net/sysproxy-takeover.js';
import { initProxyConfig } from '../../src/core/proxy.js';
import { drainAllScopes } from '../../src/core/runtime-scope.js';
import { Vault, setActiveVault } from '../../src/core/vault.js';
import { fakeGnome, fakeMac, fakeWindows, macService, type FakeMachine } from './fixtures/fake-system-proxy.js';

delete process.env.OWLAGENT_VPN_NO_AUTOSYS; // 下面全走假机器，这道闸要开着才测得到
const GNOME_ENV = { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' };
const boom = { code: 5, stdout: '', stderr: 'boom', missing: false, timedOut: false };
const late = { code: null, stdout: '', stderr: '', missing: false, timedOut: true };
const isWrite = (args: string[]): boolean => /^(add|set|-set)/.test(args[0]);

/** 造出「开着整机出海时断电」的机器：系统代理指着没人听的口，盘上留着还原存档。返回数据目录。 */
async function crashed(t: { after(fn: () => void): void }, platform: NodeJS.Platform, m: FakeMachine): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-vpnleft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const had = process.listeners('exit').length;
  await new SystemProxyTakeover({ recordFile: path.join(dir, SYSPROXY_RECORD), defaultPort: VPN_BRIDGE_PORT, platform, runner: m, env: GNOME_ENV, machine: () => 'm' }).enable(VPN_BRIDGE_PORT);
  assert.equal(process.listeners('exit').length, had + 1);
  process.removeListener('exit', process.listeners('exit')[had]); // 断电：退出钩子没机会跑
  return dir;
}

function boot(dir: string, platform: NodeJS.Platform, m: FakeMachine, over: Partial<TakeoverDeps> = {}): void {
  setActiveVault(new Vault(dir));
  initProxyConfig(dir);
  initVpn(dir, { platform, runner: m, env: GNOME_ENV, machine: () => 'm', ...over });
}

async function waitStuck(): Promise<void> {
  for (let i = 0; !vpnStatus().sysProxyStuck; i += 1) {
    if (i > 300) assert.fail('等不到：启动补还原没做成');
    await new Promise((r) => setTimeout(r, 10));
  }
}

for (const [name, platform, make] of [
  ['Windows', 'win32', () => fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' })],
  ['macOS', 'darwin', () => fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 } }) })],
  ['Linux', 'linux', () => fakeGnome({ 'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy.http host': "'10.0.0.2'" })],
] as const) {
  test(`${name}：启动补还原没做成 → 界面拿得到「还等着还原」；没连 VPN 时点断开真的再试，试成了才不再提示`, async (t) => {
    for (const [how, breakIt] of [
      ['改不动', (_file: string, args: string[]) => (isWrite(args) ? boom : undefined)],
      ['现状读不出', (_file: string, args: string[]) => (isWrite(args) ? undefined : late)],
    ] as const) {
      const m = make();
      const before = JSON.stringify(m.snapshot());
      const dir = await crashed(t, platform, m);
      m.before = breakIt;
      boot(dir, platform, m, { isPortAlive: async () => false });
      await waitStuck();
      assert.match(String(vpnStatus().lastError), /系统代理没能还原.*(boom|超时).*断开 VPN、停止/, how);

      await disconnectVpn(); // 还是不行：照旧提示，存档照旧留着
      assert.equal(vpnStatus().sysProxyStuck, true, how);
      assert.ok(fs.existsSync(path.join(dir, SYSPROXY_RECORD)), how);

      m.before = undefined;
      await disconnectVpn();
      assert.equal(JSON.stringify(m.snapshot()), before, how);
      assert.deepEqual([vpnStatus().sysProxyStuck, vpnStatus().lastError], [undefined, undefined], how);
      assert.equal(fs.existsSync(path.join(dir, SYSPROXY_RECORD)), false, how);
    }
  });
}

test('启动补还原没做成，接着连上了 VPN、系统代理没接管成 → 断开时自己的桥还开着，照样要还原', async (t) => {
  const m = fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' });
  const dir = await crashed(t, 'win32', m);
  m.before = (_file, args) => (args[0] === 'query' ? late : undefined);
  boot(dir, 'win32', m); // 不给假的端口探测：要测的就是产品自己怎么认「那个口上有没有别的程序」
  await waitStuck();
  await connectVpn('vless://00112233-4455-4677-8899-aabbccddeeff@127.0.0.1:1?encryption=none&security=none&type=tcp#x', true);
  const s = vpnStatus();
  assert.deepEqual([s.connected, s.sysProxy], [true, false], '前提：连上了，系统代理没接管成');
  // 固定口被同时在跑的别的测试占着时桥会换一个口：让系统代理和存档都指着这条桥实际的口
  const port = Number(new URL(String(s.loopback)).port);
  const record = path.join(dir, SYSPROXY_RECORD);
  m.reg.set('ProxyServer', `127.0.0.1:${port}`);
  fs.writeFileSync(record, JSON.stringify({ ...(JSON.parse(fs.readFileSync(record, 'utf8')) as object), port }));
  m.before = undefined;
  await disconnectVpn();
  assert.deepEqual(m.snapshot(), { enable: '0x1', server: '10.0.0.2:8080' });
  assert.equal(vpnStatus().connected, false);
  assert.deepEqual([vpnStatus().sysProxyStuck, vpnStatus().lastError], [undefined, undefined]);
});

// 放在最后：排空作用域之后这个进程里就不能再登记资源了。
test('启动补还原没做成 → 后端有序退出时再试一次', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 }, autoOn: true }) });
  const before = JSON.stringify(m.snapshot());
  const dir = await crashed(t, 'darwin', m);
  m.before = (_file, args) => (isWrite(args) ? boom : undefined);
  boot(dir, 'darwin', m, { isPortAlive: async () => false });
  await waitStuck();
  m.before = undefined;
  await drainAllScopes();
  assert.equal(JSON.stringify(m.snapshot()), before);
  assert.equal(fs.existsSync(path.join(dir, SYSPROXY_RECORD)), false);
});
