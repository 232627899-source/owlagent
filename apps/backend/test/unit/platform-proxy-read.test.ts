/**
 * 读系统代理（2026-12-23）：各系统的真实输出样本 → 解析；macOS / Linux 的缓存、后台刷新、优先级、失败与 Windows 同一套规矩。
 * 起进程的两个调用换成桩，输出由用例给，不碰本机真实的代理设置；最后一条在 macOS 上真起一次 scutil（只读）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { parseGsettingsProxy, parseKioslaverc, parseRegProxy, parseScutilProxy, readPosixSystemProxySync } from '../../src/core/platform/system-proxy.js';

const scutil = (lines: string[]): string => `<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n  FTPPassive : 1\n${lines.map((l) => `  ${l}\n`).join('')}}\n`;
const http = ['HTTPEnable : 1', 'HTTPPort : 7890', 'HTTPProxy : 127.0.0.1'];

test('scutil --proxy：HTTPS 优先、退到 HTTP；只开 SOCKS / 自动配置脚本要说出来，不当成没有代理', () => {
  assert.deepEqual(parseScutilProxy(scutil(['HTTPSEnable : 1', 'HTTPSPort : 7891', 'HTTPSProxy : 127.0.0.1', ...http])), { proxy: 'http://127.0.0.1:7891' });
  assert.deepEqual(parseScutilProxy(scutil(['HTTPSEnable : 0', ...http])), { proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(parseScutilProxy(scutil(['HTTPEnable : 0', 'HTTPPort : 7890', 'HTTPProxy : 127.0.0.1'])), { proxy: null }, '地址还留着但关了');
  assert.deepEqual(parseScutilProxy(scutil(['SOCKSEnable : 1', 'SOCKSPort : 1080', 'SOCKSProxy : 127.0.0.1'])), { proxy: null, unsupported: 'socks' });
  assert.deepEqual(parseScutilProxy(scutil(['ProxyAutoConfigEnable : 1', 'ProxyAutoConfigURLString : http://pac.test/p.pac'])), { proxy: null, unsupported: 'pac' });
  assert.deepEqual(parseScutilProxy(scutil(['SOCKSEnable : 1', ...http])), { proxy: 'http://127.0.0.1:7890' }, '有能用的就用能用的');
  assert.deepEqual(parseScutilProxy(scutil(['HTTPEnable : 1', 'HTTPPort : 3128', 'HTTPProxy : fd00::1'])), { proxy: 'http://[fd00::1]:3128' });
  assert.deepEqual(parseScutilProxy(scutil(['HTTPEnable : 1'])), { proxy: null }, '开着却没写地址');
  assert.deepEqual(parseScutilProxy(''), { proxy: null });
});

test('Windows 注册表：有能用的 HTTP 代理就用；只开了 SOCKS、只设了自动配置脚本要说出来；空的那一项不许取到下一行', () => {
  const read = (...rows: string[]) => parseRegProxy(['', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', ...rows.map((r) => `    ${r}`), ''].join('\r\n'));
  const [on, off, pac] = ['ProxyEnable    REG_DWORD    0x1', 'ProxyEnable    REG_DWORD    0x0', 'AutoConfigURL    REG_SZ    http://pac.test/p.pac'];
  const server = (v: string): string => `ProxyServer    REG_SZ    ${v}`;
  assert.deepEqual(read(on, server('127.0.0.1:7897')), { proxy: 'http://127.0.0.1:7897' });
  assert.deepEqual(read(on, server('http=10.0.0.3:80;socks=10.0.0.5:1080'), pac), { proxy: 'http://10.0.0.3:80' }, '有能用的就用能用的');
  assert.deepEqual(read(on, server('socks.corp.test:8080')), { proxy: 'http://socks.corp.test:8080' }, '主机名里有 socks 的仍是 HTTP 代理');
  for (const s of ['socks=127.0.0.1:1080', 'ftp=10.0.0.5:21;socks=127.0.0.1:1080', 'socks5://127.0.0.1:1080']) assert.deepEqual(read(on, server(s)), { proxy: null, unsupported: 'socks' }, s);
  assert.deepEqual(read(off, server('socks=127.0.0.1:1080')), { proxy: null }, '地址还留着但关了');
  assert.deepEqual(read(off, pac), { proxy: null, unsupported: 'pac' });
  assert.deepEqual(read(pac), { proxy: null, unsupported: 'pac' });
  assert.deepEqual(read(on, server(''), 'ProxyOverride    REG_SZ    <local>', 'AutoConfigURL    REG_SZ    ', 'MigrateProxy    REG_DWORD    0x1'), { proxy: null });
  assert.deepEqual(parseRegProxy(''), { proxy: null });
});

const gs = (kv: Record<string, string>): string => Object.entries(kv).map(([k, v]) => `org.gnome.system.proxy${k} ${v}`).join('\n');

test('gsettings：manual 取 https 再取 http；none / auto / 只有 socks', () => {
  assert.deepEqual(parseGsettingsProxy(gs({ ' mode': "'manual'", '.http host': "'10.0.0.2'", '.http port': '8080', '.https host': "'10.0.0.3'", '.https port': '8443' })), { proxy: 'http://10.0.0.3:8443' });
  assert.deepEqual(parseGsettingsProxy(gs({ ' mode': "'manual'", '.http host': "'10.0.0.2'", '.http port': '8080', '.https host': "''", '.https port': '0' })), { proxy: 'http://10.0.0.2:8080' });
  assert.deepEqual(parseGsettingsProxy(gs({ ' mode': "'none'", '.http host': "'10.0.0.2'", '.http port': '8080' })), { proxy: null });
  assert.deepEqual(parseGsettingsProxy(gs({ ' mode': "'auto'", ' autoconfig-url': "'http://pac.test'" })), { proxy: null, unsupported: 'pac' });
  assert.deepEqual(parseGsettingsProxy(gs({ ' mode': "'manual'", '.socks host': "'127.0.0.1'", '.socks port': '1080' })), { proxy: null, unsupported: 'socks' });
  assert.deepEqual(parseGsettingsProxy('No such schema “org.gnome.system.proxy”'), { proxy: null });
});

test('kioslaverc：空格写法与冒号写法都认；别的段、别的类型不认', () => {
  const k = (body: string): string => `[Other]\nProxyType=1\nhttpProxy=http://9.9.9.9 1\n\n[Proxy Settings]\n${body}\n`;
  assert.deepEqual(parseKioslaverc(k('ProxyType=1\nhttpProxy=http://10.0.0.2 8080\nhttpsProxy=http://10.0.0.3 8443')), { proxy: 'http://10.0.0.3:8443' });
  assert.deepEqual(parseKioslaverc(k('ProxyType=1\nhttpProxy=http://10.0.0.2:8080/')), { proxy: 'http://10.0.0.2:8080' });
  assert.deepEqual(parseKioslaverc(k('ProxyType=0\nhttpProxy=http://10.0.0.2 8080')), { proxy: null });
  assert.deepEqual(parseKioslaverc(k('ProxyType=2')), { proxy: null, unsupported: 'pac' });
  assert.deepEqual(parseKioslaverc(k('ProxyType=1\nsocksProxy=socks://127.0.0.1 1080')), { proxy: null, unsupported: 'socks' });
});

test('Linux 两份设置都在时，正在用的那个桌面说了算；KDE 下不去问 gsettings', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kio-'));
  try {
    fs.mkdirSync(path.join(home, '.config'));
    fs.writeFileSync(path.join(home, '.config', 'kioslaverc'), '[Proxy Settings]\nProxyType=1\nhttpProxy=http://10.0.0.2 8080\n');
    let asked = 0;
    const runner = {
      run: async () => { throw new Error('不该走异步'); },
      runSync: () => { asked++; return { code: 0, stdout: gs({ ' mode': "'manual'", '.http host': "'10.0.0.9'", '.http port': '99' }), stderr: '', missing: false, timedOut: false }; },
    };
    const read = (env: NodeJS.ProcessEnv): string | null => readPosixSystemProxySync({ platform: 'linux', env: { HOME: home, ...env }, runner }).proxy;
    assert.equal(read({ XDG_CURRENT_DESKTOP: 'KDE' }), 'http://10.0.0.2:8080');
    assert.equal(asked, 0);
    assert.equal(read({ XDG_CURRENT_DESKTOP: 'GNOME' }), 'http://10.0.0.9:99', 'GNOME 桌面上那份 KDE 旧配置不作数');
    assert.equal(read({}), 'http://10.0.0.2:8080', '看不出桌面时，真开着代理的那份作数');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── core/proxy.ts 里的缓存与刷新（与 proxy-registry-read.test.ts 的 Windows 用例同一套断言）──

const POSIX_ONLY = { skip: process.platform === 'win32' ? '注册表那条路见 proxy-registry-read.test.ts' : false };
const ENV_KEYS = ['OWLAGENT_APP_DATA', 'OWLAGENT_PUBLIC_MODE', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'XDG_CURRENT_DESKTOP', 'XDG_CONFIG_HOME'] as const;
type Callback = (err: Error | null, stdout: Buffer, stderr: Buffer) => void;
interface ProxyModule {
  getSystemProxy(): string | null;
  rereadSystemProxy(): string | null;
  proxyStatus(): { effective: string | null; source: string; unsupported?: string };
  setProxyChangedHook(cb: ((proxy: string | null) => void) | null): void;
}
const output = (host: string | null, extra: string[] = []): string =>
  process.platform === 'darwin'
    ? scutil([...(host ? ['HTTPEnable : 1', 'HTTPPort : 7897', `HTTPProxy : ${host}`] : ['HTTPEnable : 0']), ...extra])
    : gs(host ? { ' mode': "'manual'", '.http host': `'${host}'`, '.http port': '7897' } : { ' mode': extra.length ? "'auto'" : "'none'" });

async function fresh(syncOut: () => string) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-posixproxy-'));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.OWLAGENT_APP_DATA = dataRoot;
  process.env.XDG_CURRENT_DESKTOP = 'GNOME';
  const calls = { sync: [] as string[], async: [] as string[] };
  const pending: Callback[] = [];
  const real = { execFileSync: cp.execFileSync, execFile: cp.execFile, now: Date.now };
  Reflect.set(cp, 'execFileSync', (file: string) => { calls.sync.push(file); return Buffer.from(syncOut()); });
  Reflect.set(cp, 'execFile', (file: string, _a: string[], _o: unknown, cb: Callback) => { calls.async.push(file); pending.push(cb); return {}; });
  syncBuiltinESMExports();
  let skew = 0;
  Date.now = () => real.now() + skew;
  const mod = (await import(`../../src/core/proxy.js?posix=${Math.random()}`)) as ProxyModule;
  return {
    mod, calls,
    advance: (ms: number) => { skew += ms; },
    /** 让后台那次查询带着这份输出回来（失败传 null）。 */
    answer: async (out: string | null) => {
      pending.shift()?.(out === null ? new Error('失败') : null, Buffer.from(out ?? ''), Buffer.alloc(0));
      await new Promise((r) => setImmediate(r));
    },
    cleanup: () => {
      Date.now = real.now;
      Reflect.set(cp, 'execFileSync', real.execFileSync);
      Reflect.set(cp, 'execFile', real.execFile);
      syncBuiltinESMExports();
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('缓存与后台刷新：15 秒内不再起进程；到期先给旧值、后台只起一个，回来才换新值并通知一次', POSIX_ONLY, async () => {
  const env = await fresh(() => output(null));
  try {
    const found: Array<string | null> = [];
    env.mod.setProxyChangedHook((p) => { found.push(p); });
    assert.equal(env.mod.getSystemProxy(), null);
    env.advance(14_000);
    env.mod.getSystemProxy();
    assert.equal(env.calls.sync.length + env.calls.async.length, 1);
    env.advance(2_000);
    assert.equal(env.mod.getSystemProxy(), null, '到期后立刻返回旧值，不等后台');
    env.advance(16_000);
    env.mod.getSystemProxy();
    assert.equal(env.calls.async.length, 1, '上一次没回来之前不叠着再起');
    await env.answer(output('127.0.0.1'));
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:7897');
    assert.deepEqual(found, ['http://127.0.0.1:7897'], '「原先没有、现在有了」通知一次');
    env.advance(16_000);
    env.mod.getSystemProxy();
    await env.answer(null);
    assert.equal(env.mod.getSystemProxy(), null, '查询失败＝没有代理，不抛');
  } finally {
    env.cleanup();
  }
});

test('后台刷新期间设了环境变量：读到的始终是显式配置；公开模式一个进程都不起', POSIX_ONLY, async () => {
  const env = await fresh(() => output(null));
  try {
    env.mod.getSystemProxy();
    env.advance(16_000);
    env.mod.getSystemProxy();
    process.env.HTTPS_PROXY = 'http://127.0.0.1:18080';
    await env.answer(output('10.0.0.1'));
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:18080');
  } finally {
    env.cleanup();
  }
  const cloud = await fresh(() => output('127.0.0.1'));
  try {
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(cloud.mod.getSystemProxy(), null);
    cloud.advance(16_000);
    cloud.mod.rereadSystemProxy();
    assert.equal(cloud.calls.sync.length + cloud.calls.async.length, 0);
  } finally {
    cloud.cleanup();
  }
});

test('开着的是自动配置脚本：状态里要带出来，供设置页提示手填', POSIX_ONLY, async () => {
  const env = await fresh(() => output(null, ['ProxyAutoConfigEnable : 1']));
  try {
    const s = env.mod.proxyStatus();
    assert.deepEqual([s.effective, s.source, s.unsupported], [null, 'none', 'pac']);
  } finally {
    env.cleanup();
  }
});

test('macOS 真机：scutil 真起一次，读得出、解析不炸', { skip: process.platform === 'darwin' ? false : '只有 macOS 有 scutil' }, () => {
  const out = cp.execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8' });
  assert.match(out, /<dictionary>/);
  assert.deepEqual(readPosixSystemProxySync(), parseScutilProxy(out));
});
