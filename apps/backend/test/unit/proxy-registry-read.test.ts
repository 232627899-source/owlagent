/**
 * 读 Windows 系统代理这条路（2026-11-22 改成「首次同步直调、之后后台刷新」）的行为钉：
 *  ① 首次读：直接调 reg（程序名 + 数组参数，不经外壳），按注册表输出解析出代理；各种写法都认对；
 *  ② 15 秒内再读走缓存、不再起进程；到期后再读**立刻返回旧值**（不卡住调用方），后台只起一个进程去刷新，
 *     刷新回来新值才生效；「原先没有、现在有了」照样通知一次；
 *  ③ 后台刷新还没回来时配了更高优先级的来源（环境变量）→ 不管后台那次带回什么，对外读到的始终是显式配置；
 *  ④ 读注册表失败（同步抛错 / 异步报错）→ 当成没有代理，绝不抛给调用方。
 * 全程不碰本机真实的代理设置：起进程那两个调用换成桩，注册表输出由用例给。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const ENV_KEYS = ['OWLAGENT_APP_DATA', 'OWLAGENT_PUBLIC_MODE', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
const ONLY_WINDOWS = { skip: process.platform === 'win32' ? false : '只有 Windows 读注册表里的系统代理' };

type Callback = (err: Error | null, stdout: string) => void;
interface Call { file: string; args: string[]; opts: Record<string, unknown> }
interface ProxyModule {
  getSystemProxy(): string | null;
  rereadSystemProxy(): string | null;
  proxyStatus(): { effective: string | null; unsupported?: string };
  setProxyChangedHook(cb: ((proxy: string | null) => void) | null): void;
}

/** 注册表查询的输出（照 reg.exe 的真实排版）。 */
function regOut(enable: 0 | 1, server?: string): string {
  const lines = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    `    ProxyEnable    REG_DWORD    0x${enable}`,
  ];
  if (server !== undefined) lines.push(`    ProxyServer    REG_SZ    ${server}`);
  lines.push('    MigrateProxy    REG_DWORD    0x1', '');
  return lines.join('\r\n');
}

/**
 * 一套干净环境：临时数据根、清掉四个代理环境变量与公开模式、换一份新的模块实例，
 * 并把「同步起进程 / 异步起进程」换成桩（syncNext 给同步那次的输出或错误；异步那次的回调留在 pending 里由用例决定何时回来）。
 */
async function fresh(syncNext: () => string) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-proxyreg-'));
  process.env.OWLAGENT_APP_DATA = dataRoot;
  for (const k of ENV_KEYS.slice(1)) delete process.env[k];

  const syncCalls: Call[] = [];
  const asyncCalls: Call[] = [];
  const pending: Callback[] = [];
  const realSync = cp.execFileSync;
  const realAsync = cp.execFile;
  Reflect.set(cp, 'execFileSync', (file: string, args: string[], opts: Record<string, unknown>) => {
    syncCalls.push({ file, args, opts });
    return syncNext();
  });
  Reflect.set(cp, 'execFile', (file: string, args: string[], opts: Record<string, unknown>, cb: Callback) => {
    asyncCalls.push({ file, args, opts });
    pending.push(cb);
    return {};
  });
  syncBuiltinESMExports();

  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;

  const mod = (await import(`../../src/core/proxy.js?reg=${Math.random()}`)) as ProxyModule;
  return {
    mod, syncCalls, asyncCalls, pending,
    /** 把钟往后拨（毫秒）。 */
    advance: (ms: number) => { skew += ms; },
    cleanup: () => {
      Date.now = realNow;
      Reflect.set(cp, 'execFileSync', realSync);
      Reflect.set(cp, 'execFile', realAsync);
      syncBuiltinESMExports();
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('首次读系统代理：直接调 reg（数组参数、不经外壳），注册表里各种写法都解析对', ONLY_WINDOWS, async () => {
  const cases: Array<[string, string, string | null]> = [
    ['开着·只写地址端口', regOut(1, '127.0.0.1:7897'), 'http://127.0.0.1:7897'],
    ['开着·自带协议头', regOut(1, 'http://10.0.0.2:8080'), 'http://10.0.0.2:8080'],
    ['开着·按协议分开写', regOut(1, 'http=10.0.0.3:80;https=10.0.0.4:443;ftp=10.0.0.5:21'), 'http://10.0.0.3:80'],
    ['开着·只给了别的协议', regOut(1, 'ftp=10.0.0.5:21'), null],
    ['开着·却没写服务器', regOut(1), null],
    ['关着·服务器还留着', regOut(0, '127.0.0.1:7897'), null],
    ['输出是空的', '', null],
  ];
  for (const [name, out, want] of cases) {
    const env = await fresh(() => out);
    try {
      assert.equal(env.mod.getSystemProxy(), want, name);
      assert.equal(env.syncCalls.length, 1, `${name}：首次读只起一次进程`);
      const call = env.syncCalls[0];
      assert.equal(call.file, 'reg', `${name}：直接调 reg，不套外壳`);
      assert.deepEqual(call.args.slice(0, 1), ['query'], `${name}：参数按数组给`);
      assert.match(call.args[1], /^HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings$/, `${name}：只读这一个键`);
      assert.equal(call.args.length, 2, `${name}：没有多余参数`);
      assert.notEqual(call.opts.shell, true, `${name}：绝不开 shell`);
      assert.equal(env.asyncCalls.length, 0, `${name}：首次读不走后台刷新`);
    } finally {
      env.cleanup();
    }
  }
});

test('缓存与后台刷新：15 秒内不再起进程；到期后立刻返回旧值、后台只起一个进程，回来才换新值并通知一次', ONLY_WINDOWS, async () => {
  const env = await fresh(() => regOut(0));
  try {
    const found: Array<string | null> = [];
    env.mod.setProxyChangedHook((p) => { found.push(p); });

    assert.equal(env.mod.getSystemProxy(), null, '前提：开机时代理软件还没起来');
    env.advance(14_000);
    assert.equal(env.mod.getSystemProxy(), null);
    assert.equal(env.syncCalls.length + env.asyncCalls.length, 1, '15 秒内再读走缓存，不再起进程');

    env.advance(2_000); // 过了 15 秒
    assert.equal(env.mod.getSystemProxy(), null, '到期后再读：立刻返回旧值，不等后台那次查询');
    assert.equal(env.syncCalls.length, 1, '到期后不再同步起进程（不卡住正在回话的请求）');
    assert.equal(env.asyncCalls.length, 1, '后台起一次查询');
    assert.equal(env.asyncCalls[0].file, 'reg');
    assert.deepEqual(env.asyncCalls[0].args, env.syncCalls[0].args, '后台查询与首次读是同一条命令');
    assert.notEqual(env.asyncCalls[0].opts.shell, true, '后台查询同样不开 shell');

    env.advance(16_000); // 后台那次还没回来，又到期了
    env.mod.getSystemProxy();
    env.mod.rereadSystemProxy();
    assert.equal(env.asyncCalls.length, 1, '上一次后台查询没回来之前，不叠着再起');

    env.pending[0](null, regOut(1, '127.0.0.1:7897')); // 代理软件这时起来了
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:7897', '后台查询回来，新值生效');
    assert.deepEqual(found, ['http://127.0.0.1:7897'], '「原先没有、现在有了」通知一次');

    env.advance(16_000);
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:7897', '再到期：先给旧值');
    assert.equal(env.asyncCalls.length, 2, '上一次回来之后，到期才再起下一次');
    env.pending[1](null, regOut(0, '127.0.0.1:7897')); // 代理软件关了
    assert.equal(env.mod.getSystemProxy(), null, '代理关掉后跟着变回没有');
    assert.equal(found.length, 1, '关掉不算「现在有了」，不再通知');
  } finally {
    env.cleanup();
  }
});

test('开着的是 SOCKS 或自动配置脚本：状态里要带出来，供设置页提示手填；换成能用的就收回', async () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const env = await fresh(() => regOut(1, 'socks=127.0.0.1:1080'));
  try {
    const status = () => { const { effective, unsupported } = env.mod.proxyStatus(); return [effective, unsupported]; };
    assert.deepEqual(status(), [null, 'socks'], '首次读');
    const refresh = (out: string): void => {
      env.advance(16_000);
      env.mod.getSystemProxy();
      env.pending.at(-1)?.(null, out);
    };
    refresh(`${regOut(0)}    AutoConfigURL    REG_SZ    http://pac.test/p.pac\r\n`);
    assert.deepEqual(status(), [null, 'pac'], '后台刷新');
    refresh(regOut(1, '127.0.0.1:7897'));
    assert.deepEqual(status(), ['http://127.0.0.1:7897', undefined]);
  } finally {
    env.cleanup();
    Object.defineProperty(process, 'platform', realPlatform);
  }
});

test('后台刷新没回来时配了更高优先级的来源：对外读到的始终是显式配置', ONLY_WINDOWS, async () => {
  const env = await fresh(() => regOut(0));
  try {
    assert.equal(env.mod.getSystemProxy(), null);
    env.advance(16_000);
    env.mod.getSystemProxy();
    assert.equal(env.asyncCalls.length, 1, '前提：后台查询在路上');

    process.env.HTTPS_PROXY = 'http://127.0.0.1:18080'; // 这时显式设了环境变量
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:18080', '环境变量立刻生效');
    env.pending[0](null, regOut(1, '127.0.0.1:7897'));
    assert.equal(env.mod.getSystemProxy(), 'http://127.0.0.1:18080', '后台查询带回注册表值之后，读到的仍是显式配置');
    env.advance(1_000);
    assert.equal(env.mod.rereadSystemProxy(), 'http://127.0.0.1:18080', '马上重读也一样');
    assert.equal(env.asyncCalls.length, 1, '有显式配置时不再去查注册表');
  } finally {
    env.cleanup();
  }
});

test('读注册表失败：同步抛错、后台报错都当成没有代理，不抛给调用方', ONLY_WINDOWS, async () => {
  const env = await fresh(() => { throw new Error('reg 不在 / 超时'); });
  try {
    assert.equal(env.mod.getSystemProxy(), null, '首次读失败 → 没有代理');
    env.advance(16_000);
    assert.equal(env.mod.getSystemProxy(), null);
    assert.equal(env.asyncCalls.length, 1);
    assert.doesNotThrow(() => env.pending[0](new Error('超时'), ''), '后台报错不许炸');
    assert.equal(env.mod.getSystemProxy(), null, '后台失败 → 仍是没有代理');
  } finally {
    env.cleanup();
  }
});

test('云端（公开模式）不读系统代理：一个进程都不起', async () => {
  const env = await fresh(() => regOut(1, '127.0.0.1:7897'));
  try {
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(env.mod.getSystemProxy(), null, '公开模式绝不自动套用这台机器的系统代理');
    env.advance(16_000);
    assert.equal(env.mod.rereadSystemProxy(), null);
    assert.equal(env.syncCalls.length + env.asyncCalls.length, 0, '公开模式下不去查注册表');
  } finally {
    env.cleanup();
  }
});
