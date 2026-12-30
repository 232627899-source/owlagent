/**
 * VPN 连接的来龙去脉（2026-12-23）：粘错配置不断开正在用的连接；管理员手填的代理断开后、重启后都还在；
 * 系统代理改不动时连接照常、原因带给界面；崩溃后启动补还原（配置丢了也要还原）；后端有序退出时还原。
 * 没还原成的，断开时重试并把原因带给界面；不许动系统代理的机器，手动开同样拦住，关和还原从不拦。
 * 系统代理用假机器，节点用本机一个没人听的口（桥只在真有流量时才去连节点），不更改系统设置，不访问外网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectVpn, disconnectVpn, initVpn, setVpnSystemProxy, vpnStatus } from '../../src/net/vpn.js';
import { getUiProxy, initProxyConfig, setUiProxy } from '../../src/core/proxy.js';
import { drainAllScopes } from '../../src/core/runtime-scope.js';
import { Vault, setActiveVault } from '../../src/core/vault.js';
import { fakeGnome, fakeMac, fakeWindows, macService, type FakeMachine } from './fixtures/fake-system-proxy.js';

delete process.env.OWLAGENT_VPN_NO_AUTOSYS; // 下面全走假机器，这道闸要开着才测得到接管
const node = (name: string): string => `vless://00112233-4455-4677-8899-aabbccddeeff@127.0.0.1:1?encryption=none&security=none&type=tcp#${name}`;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

function boot(t: { after(fn: () => void): void }, platform: NodeJS.Platform, runner: FakeMachine, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-vpnlife-'))): string {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setActiveVault(new Vault(dir));
  initProxyConfig(dir);
  initVpn(dir, { platform, runner, env: { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, machine: () => 'm', isPortAlive: async () => false });
  return dir;
}

test('粘贴一条错误配置：如实报错，正在用的连接、系统代理都不受影响', async (t) => {
  const m = fakeWindows({ enable: '0x0' });
  boot(t, 'win32', m);
  await connectVpn(node('good'), true);
  const { loopback } = vpnStatus();
  const n = m.writes.length;
  await assert.rejects(connectVpn('vless://bad'), Error);
  await assert.rejects(connectVpn('ss://abc'), Error);
  assert.equal(vpnStatus().connected, true);
  assert.equal(vpnStatus().loopback, loopback);
  assert.equal(getUiProxy(), loopback);
  assert.equal(m.writes.length, n, '系统代理一下都没动');
  await disconnectVpn();
  assert.equal(m.reg.get('ProxyEnable'), '0x0');
});

test('连点两次连接：只留下一个桥，不会各起各的', async (t) => {
  boot(t, 'win32', fakeWindows());
  await Promise.all([connectVpn(node('a'), true), connectVpn(node('b'), true)]);
  assert.equal(vpnStatus().name, 'b', '后点的那个算数');
  await disconnectVpn();
  assert.equal(vpnStatus().connected, false);
});

test('管理员手填的代理：断开后还给他；崩溃重启后也还在；没连 VPN 时重启更不许清', async (t) => {
  const mine = 'http://user:pw@10.0.0.8:3128';
  const dir = boot(t, 'win32', fakeWindows());
  setUiProxy(mine);
  await connectVpn(node('x'), true);
  assert.equal(getUiProxy(), vpnStatus().loopback);
  assert.ok(!fs.readFileSync(path.join(dir, 'vpn-config.json'), 'utf8').includes('user:pw'), '带口令的代理不许明文落盘');
  await disconnectVpn();
  assert.equal(getUiProxy(), mine);
  boot(t, 'win32', fakeWindows(), dir);
  assert.equal(getUiProxy(), mine, '有存档节点、没连 VPN 时重启：手填的代理原样');

  await connectVpn(node('x'), true);
  const crashed = ['proxy-config.json', 'vpn-config.json'].map((f) => [f, fs.readFileSync(path.join(dir, f))] as const);
  await disconnectVpn();
  for (const [f, b] of crashed) fs.writeFileSync(path.join(dir, f), b); // 盘上回到「连着时被强杀」的样子
  boot(t, 'win32', fakeWindows(), dir);
  assert.equal(getUiProxy(), mine, '连着时被强杀，重启后同样还给他');
});

test('macOS 普通账号改不了系统代理：VPN 照连，原因和手填办法带给界面', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0') });
  m.state.admin = false;
  boot(t, 'darwin', m);
  await connectVpn(node('mac'), true);
  const s = vpnStatus();
  assert.equal(s.connected, true);
  assert.equal(s.sysProxy, false, '没接管成就不许说已开启');
  assert.match(String(s.sysProxyNote), /不是管理员.*127\.0\.0\.1/); // 端口不写死：固定口被别的测试占着时会换一个
  await disconnectVpn();
  assert.equal(vpnStatus().sysProxyNote, undefined);
});

test('上次没来得及还原 → 启动时补上；节点配置丢了、坏了也一样', async (t) => {
  for (const broken of ['', '{坏的', null]) {
    const m = fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' });
    const dir = boot(t, 'win32', m);
    await connectVpn(node('x'), true);
    const record = fs.readFileSync(path.join(dir, 'vpn-sysproxy.json'));
    const at = { ...(m.snapshot() as object) } as { enable: string; server: string };
    await disconnectVpn();
    m.reg.set('ProxyEnable', at.enable); // 回到「连着时断电」的样子
    m.reg.set('ProxyServer', at.server);
    fs.writeFileSync(path.join(dir, 'vpn-sysproxy.json'), record);
    if (broken === null) fs.rmSync(path.join(dir, 'vpn-config.json'));
    else if (broken) fs.writeFileSync(path.join(dir, 'vpn-config.json'), broken);
    boot(t, 'win32', m, dir);
    await settle();
    assert.deepEqual(m.snapshot(), { enable: '0x1', server: '10.0.0.2:8080' }, String(broken));
    assert.equal(vpnStatus().connected, false, '补还原不等于自动连接');
  }
});

test('从没用过 VPN 的机器：启动时一个进程都不起；关掉总闸时有残留也不碰', async (t) => {
  let asked = 0;
  const m = fakeWindows({ enable: '0x1', server: '127.0.0.1:17890' });
  m.before = () => { asked++; return undefined; };
  const dir = boot(t, 'win32', m);
  await settle();
  assert.equal(asked, 0);
  fs.writeFileSync(path.join(dir, 'vpn-config.json'), '{}');
  process.env.OWLAGENT_VPN_NO_AUTOSYS = '1';
  try {
    boot(t, 'win32', m, dir);
    await settle();
    assert.equal(asked, 0);
  } finally {
    delete process.env.OWLAGENT_VPN_NO_AUTOSYS;
  }
});

const boom = { code: 5, stdout: '', stderr: 'boom', missing: false, timedOut: false };
/** 从第 after 条写命令之后开始，这台假机器的系统代理一律改不动。 */
function breakWrites(m: FakeMachine, after = 0): void {
  let n = 0;
  m.before = (_file, args) => (/^(add|set|-set)/.test(args[0]) && ++n > after ? boom : undefined);
}

for (const [name, platform, make] of [
  ['Windows', 'win32', () => fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' })],
  ['macOS', 'darwin', () => fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 } }) })],
  ['Linux', 'linux', () => fakeGnome({ 'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy.http host': "'10.0.0.2'" })],
] as const) {
  test(`${name}：断开时系统代理没还原成 → 断开照做，但把原因留给界面；再点一次断开就重试，还原好了提示才消失`, async (t) => {
    const m = make();
    const before = JSON.stringify(m.snapshot());
    boot(t, platform, m);
    await connectVpn(node('x'), true);
    assert.equal(vpnStatus().sysProxy, true, '前提：已接管');
    breakWrites(m);
    await disconnectVpn();
    const s = vpnStatus();
    assert.equal(s.connected, false);
    assert.match(String(s.lastError), /系统代理没能还原.*boom.*手动关掉/, '不能让人以为断开得干干净净');
    m.before = undefined;
    await disconnectVpn();
    assert.equal(JSON.stringify(m.snapshot()), before, '第二次断开要真的还原');
    assert.equal(vpnStatus().lastError, undefined);
  });

  test(`${name}：连接时系统代理改了一半、退也退不回去 → 界面说清楚；断开时再试，回到原样`, async (t) => {
    const m = make();
    const before = JSON.stringify(m.snapshot());
    boot(t, platform, m);
    breakWrites(m, 1);
    await connectVpn(node('x'), true);
    assert.equal(vpnStatus().connected, true);
    assert.equal(vpnStatus().sysProxy, false);
    assert.match(String(vpnStatus().sysProxyNote), /可能还指着 127\.0\.0\.1/);
    m.before = undefined;
    await disconnectVpn();
    assert.equal(JSON.stringify(m.snapshot()), before);
    assert.equal(vpnStatus().lastError, undefined);
  });

  test(`${name}：不许动系统代理的机器（总闸、公开模式）→ 手动开也拦住，一条命令都不发；已经开着的仍然关得掉`, async (t) => {
    for (const [key, why] of [['OWLAGENT_VPN_NO_AUTOSYS', /不改系统代理/], ['OWLAGENT_PUBLIC_MODE', /公开模式/]] as const) {
      const m = make();
      const before = JSON.stringify(m.snapshot());
      boot(t, platform, m);
      const old = process.env[key];
      try {
        process.env[key] = '1';
        await connectVpn(node('x'), true);
        await assert.rejects(setVpnSystemProxy(true), why);
        assert.deepEqual(m.writes, [], key);
        await disconnectVpn();
        delete process.env[key];

        await connectVpn(node('x'), true);
        assert.equal(vpnStatus().sysProxy, true, '前提：放开之后接管上了');
        process.env[key] = '1'; // 开着的时候才改成不许动
        await setVpnSystemProxy(false);
        assert.equal(JSON.stringify(m.snapshot()), before, `${key}：关必须关得掉`);
        await disconnectVpn();
      } finally {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    }
  });
}

test('公开模式：这台机器自己留有还原存档 → 启动时照样补还原；没有存档、或存档是别的机器的 → 一条命令都不发', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 } }) });
  const before = JSON.stringify(m.snapshot());
  const dir = boot(t, 'darwin', m);
  await connectVpn(node('x'), true);
  const record = path.join(dir, 'vpn-sysproxy.json');
  const crashed = { record: fs.readFileSync(record), web: { ...m.state.services.Ethernet.web }, secure: { ...m.state.services.Ethernet.secure } };
  await disconnectVpn();
  const crash = (): void => { // 回到「开着的时候断电」的样子
    Object.assign(m.state.services.Ethernet, { web: { ...crashed.web }, secure: { ...crashed.secure } });
    fs.writeFileSync(record, crashed.record);
  };
  const old = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  try {
    crash();
    fs.writeFileSync(record, JSON.stringify({ ...(JSON.parse(crashed.record.toString('utf8')) as object), machine: '别的机器' }));
    let asked = 0;
    m.before = () => { asked++; return undefined; };
    boot(t, 'darwin', m, dir);
    await settle();
    fs.rmSync(record);
    boot(t, 'darwin', m, dir);
    await settle();
    assert.equal(asked, 0, '不是自己改的，公开模式下不碰服务器的设置');

    m.before = undefined;
    crash();
    boot(t, 'darwin', m, dir);
    await settle();
    assert.equal(JSON.stringify(m.snapshot()), before);
    assert.equal(fs.existsSync(record), false);
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = old;
  }
});

// 放在最后：排空作用域之后这个进程里就不能再登记资源了。
test('后端有序退出：系统代理还原、通知发完才算完、桥收掉；存档节点原样留着', async (t) => {
  const m = fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' });
  const dir = boot(t, 'win32', m);
  await connectVpn(node('keep'), true);
  const cfg = fs.readFileSync(path.join(dir, 'vpn-config.json'), 'utf8');
  let told = false;
  m.before = async (file) => {
    if (file !== 'powershell') return undefined;
    await new Promise((r) => setTimeout(r, 200));
    told = true;
    return undefined;
  };
  await drainAllScopes();
  assert.equal(told, true, '后端一退出，没发完的通知会跟着被结束，开着的浏览器就一直走死口');
  assert.deepEqual(m.snapshot(), { enable: '0x1', server: '10.0.0.2:8080' });
  assert.equal(vpnStatus().connected, false);
  assert.equal(vpnStatus().savedName, 'keep');
  assert.equal(fs.readFileSync(path.join(dir, 'vpn-config.json'), 'utf8'), cfg);
  assert.equal(fs.existsSync(path.join(dir, 'vpn-sysproxy.json')), false);
});
