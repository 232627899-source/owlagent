/**
 * 整机出海还原系统代理的状态表（2026-12-23）：三个系统 × 用户原来的设置 × 停在哪一步 × 用户中途自己改过什么 × 从哪儿接着还原。
 * 每一格应当的结果只由「原来的设置」和「用户中途改过什么」定，和停在哪、从哪儿接着做无关：
 *   没改             → 和原来一样
 *   打开原来的地址   → 开着，原来的地址（用户自己打开的，不许关掉）
 *   换成别的地址     → 开着，他设的地址（不许覆盖）
 *   关掉             → 关着（不替他打开），地址换回原来的，不留我们那个没人听的口
 * Windows 原来还设了自动配置脚本的，多看一项：除非用户自己开了别的代理，脚本的地址一定要写回来；没写回的，地址一定要说出来，而且只说一次。
 * 另外每一格都要求：存档删掉；之后再启动一次，一条设置都不改。
 * 不在表里的一格：正管着的时候被改掉、又点一次开启。那时由值守拉回来、原样不变，见 sysproxy-takeover.test.ts。
 * 全程用假机器，绝不碰真机设置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SystemProxyTakeover } from '../../src/net/sysproxy-takeover.js';
import { catchWarnings } from './fixtures/catch-warnings.js';
import { fakeGnome, fakeMac, fakeWindows, macService, type FakeMachine } from './fixtures/fake-system-proxy.js';

const PORT = 17890;
const OTHER = '127.0.0.1:1080';
const boom = { code: 5, stdout: '', stderr: 'boom', missing: false, timedOut: false };
const silent = { code: 0, stdout: '', stderr: '', missing: false, timedOut: false };

/** 一台假机器，加上「用户在系统设置里改」和「看现在是什么样」。地址写成 主机:端口，空串＝没有地址。 */
interface Box {
  m: FakeMachine;
  /** 打开或关掉；给了 addr 就同时换地址。和常见的代理软件一样，HTTP 和 HTTPS 一起改。 */
  set(on: boolean, addr?: string): void;
  /** Windows 一项；macOS、Linux 是 HTTP 和 HTTPS 两项。 */
  look(): Array<{ on: boolean; addr: string }>;
  /** 自动配置脚本现在的地址。只有「原来设了脚本」的那几张表有。 */
  auto?(): string | undefined;
}
const PAC = 'http://pac.corp.test/proxy.pac';
function split(addr: string): { server: string; port: number } {
  const at = addr.lastIndexOf(':');
  return { server: addr.slice(0, at), port: Number(addr.slice(at + 1)) };
}

function windows(on: boolean, addr: string, auto?: string): Box {
  const m = fakeWindows({ enable: on ? '0x1' : '0x0', ...(addr ? { server: addr } : {}), ...(auto ? { auto } : {}) });
  return {
    m,
    ...(auto ? { auto: () => m.reg.get('AutoConfigURL') } : {}),
    set(nowOn, to) {
      m.reg.set('ProxyEnable', nowOn ? '0x1' : '0x0');
      if (to) m.reg.set('ProxyServer', to);
    },
    look: () => [{ on: m.reg.get('ProxyEnable') === '0x1', addr: m.reg.get('ProxyServer') ?? '' }],
  };
}

function mac(on: boolean, addr: string): Box {
  const entry = () => ({ on, ...(addr ? split(addr) : { server: '', port: 0 }) });
  const s = macService('en0', { web: entry(), secure: entry() });
  return {
    m: fakeMac({ Ethernet: s }),
    set(nowOn, to) {
      s.web = { ...s.web, on: nowOn, ...(to ? split(to) : {}) };
      s.secure = { ...s.secure, on: nowOn, ...(to ? split(to) : {}) };
    },
    look: () => [s.web, s.secure].map((e) => ({ on: e.on, addr: `${e.server}:${e.port}` })),
  };
}

const GNOME = 'org.gnome.system.proxy';
function gnome(on: boolean, addr: string): Box {
  const m = fakeGnome();
  const box: Box = {
    m,
    set(nowOn, to) {
      m.kv.set(`${GNOME} mode`, nowOn ? "'manual'" : "'none'");
      if (!to) return;
      for (const k of ['http', 'https']) {
        m.kv.set(`${GNOME}.${k} host`, `'${split(to).server}'`);
        m.kv.set(`${GNOME}.${k} port`, String(split(to).port));
      }
    },
    look: () => ['http', 'https'].map((k) => ({
      on: m.kv.get(`${GNOME} mode`) !== "'none'",
      addr: `${String(m.kv.get(`${GNOME}.${k} host`)).replaceAll("'", '')}:${m.kv.get(`${GNOME}.${k} port`)}`,
    })),
  };
  box.set(on, addr);
  return box;
}

const isWrite = (args: string[]): boolean => /^(add|delete|set|-set)/.test(args[0]);
const countWrites = (m: FakeMachine): number => m.writes.filter((w) => isWrite(w.slice(1))).length;
/** 从第 from 条写命令起，连着 count 条失败。 */
function failWrites(m: FakeMachine, from: number, count = Infinity): void {
  let n = 0;
  m.before = (_file, args) => (isWrite(args) && ++n >= from && n < from + count ? boom : undefined);
}
/** 进程就停在第 k 条写命令上：这一条和后面的都没有执行。 */
async function killAt(m: FakeMachine, k: number, start: () => Promise<unknown>): Promise<void> {
  await new Promise<void>((resolve) => {
    let n = 0;
    m.before = (_file, args) => {
      if (!isWrite(args) || ++n !== k) return undefined;
      resolve();
      return new Promise<undefined>(() => undefined);
    };
    void start();
  });
  m.before = undefined;
}

/** 测试框架自己也挂着退出钩子，而且是第一条用例开始时才挂上：每条用例开头重新数一遍（见 setup），只认、只摘之后多出来的。 */
let had = Infinity;
const runExitHook = (): void => { (process.listeners('exit')[had] as ((code: number) => void) | undefined)?.(0); };
function dropExitHooks(): void {
  for (const l of process.listeners('exit').slice(had)) process.removeListener('exit', l);
}

function setup(t: { after(fn: () => void): void }, platform: NodeJS.Platform) {
  dropExitHooks();
  had = process.listeners('exit').length;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-proxytable-'));
  t.after(() => {
    dropExitHooks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const recordFile = path.join(dir, 'vpn-sysproxy.json');
  /** 每调一次就是一个新进程。 */
  const boot = (m: FakeMachine): SystemProxyTakeover => new SystemProxyTakeover({
    recordFile, defaultPort: PORT, platform, runner: m, env: { XDG_CURRENT_DESKTOP: 'GNOME' }, machine: () => 'm', isPortAlive: async () => false,
  });
  return { recordFile, boot };
}

const SYSTEMS: Array<[string, NodeJS.Platform, (on: boolean, addr: string) => Box]> = [
  ['Windows', 'win32', windows],
  ['Windows·还设了自动配置脚本', 'win32', (on, addr) => windows(on, addr, PAC)],
  ['macOS', 'darwin', mac],
  ['Linux·GNOME', 'linux', gnome],
];
const STARTS: Array<[string, boolean, string]> = [
  ['没用过代理', false, ''],
  ['开着本机的代理', true, '127.0.0.1:7890'],
  ['存着本机的代理地址、没打开', false, '127.0.0.1:7890'],
  // 地址和端口分开写的系统上，主机名也不同时，停在半路的样子更多
  ['开着别处的代理', true, '10.0.0.2:8080'],
  ['存着别处的代理地址、没打开', false, '10.0.0.2:8080'],
];

/** 停在哪一步。alive＝进程还在，可以接着用同一个进程还原。 */
interface Stop { at: string; alive: boolean; run(m: FakeMachine, tk: SystemProxyTakeover): Promise<void> }
/** 用户中途自己改了什么，以及这一格最后应当是什么样（addr 空串＝原来没有地址，只要求关着）。 */
interface Change { what: string; act(b: Box): void; on: boolean; addr: string }
/** 从哪儿接着还原。same＝同一个进程。 */
interface Entry { by: string; same: boolean; go(tk: SystemProxyTakeover): Promise<unknown> | void }

const ENTRIES: Entry[] = [
  { by: '断开', same: true, go: (tk) => tk.disable() },
  { by: '正常退出', same: true, go: (tk) => tk.disable(1_000) },
  { by: '没走正常退出的那几种退出', same: true, go: runExitHook },
  { by: '再次接管再断开', same: true, go: (tk) => tk.enable(PORT).then(() => tk.disable()) },
  { by: '下次启动', same: false, go: (tk) => tk.restoreLeftover() },
  { by: '重启后直接再次接管再断开', same: false, go: (tk) => tk.enable(PORT).then(() => tk.disable()) },
];

function stopsOf(applySteps: number, undoSteps: number, recordFile: string): Stop[] {
  const stops: Stop[] = [
    { at: '接管完', alive: true, run: (_m, tk) => tk.enable(PORT) },
    { at: '还原完', alive: false, run: (_m, tk) => tk.enable(PORT).then(() => tk.disable()) },
    {
      at: '还原完、存档还没来得及删', alive: false,
      async run(m, tk) {
        await tk.enable(PORT);
        const spare = `${recordFile}.spare`;
        m.before = (_file, args) => {
          if (isWrite(args)) fs.copyFileSync(recordFile, spare); // 动手还原时存档一定还在，不在就直接报错
          return undefined;
        };
        await tk.disable();
        m.before = undefined;
        fs.renameSync(spare, recordFile);
      },
    },
  ];
  for (let k = 1; k <= applySteps; k += 1) {
    stops.push({ at: `接管停在第 ${k} 条`, alive: false, run: (m, tk) => killAt(m, k, () => tk.enable(PORT)) });
    stops.push({
      at: `接管从第 ${k} 条起都失败、退也退不回去`, alive: true,
      async run(m, tk) {
        failWrites(m, k);
        await assert.rejects(tk.enable(PORT), /boom/);
        m.before = undefined;
      },
    });
  }
  const failing = (from: number, count?: number) => async (m: FakeMachine, tk: SystemProxyTakeover): Promise<void> => {
    await tk.enable(PORT);
    failWrites(m, from, count);
    await assert.rejects(tk.disable(), /boom/);
    m.before = undefined;
  };
  for (let k = 1; k <= undoSteps; k += 1) {
    stops.push({ at: `还原停在第 ${k} 条`, alive: false, run: (m, tk) => tk.enable(PORT).then(() => killAt(m, k, () => tk.disable())) });
    stops.push({ at: `还原时第 ${k} 条失败`, alive: true, run: failing(k, 1) });
    stops.push({ at: `还原从第 ${k} 条起都失败`, alive: true, run: failing(k) });
  }
  return stops;
}

for (const [name, platform, make] of SYSTEMS) {
  for (const [start, startOn, startAddr] of STARTS) {
    if (platform !== 'linux' && startAddr.startsWith('10.')) continue; // 地址是整个写进去的，主机名换了没有区别
    test(`${name}·原来${start}：停在哪一步、用户中途怎么改、从哪儿接着还原，结果都对`, async (t) => {
      const { recordFile, boot } = setup(t, platform);
      const probe = make(startOn, startAddr);
      const tk0 = boot(probe.m);
      await tk0.enable(PORT);
      const applySteps = countWrites(probe.m);
      await tk0.disable();
      const undoSteps = countWrites(probe.m) - applySteps;
      assert.ok(applySteps >= 2 && undoSteps >= 1, '前提：接管和还原都真的发了命令');

      const changes: Change[] = [
        { what: '没改', act: () => undefined, on: startOn, addr: startAddr },
        ...(startAddr ? [{ what: '打开原来的地址', act: (b: Box) => b.set(true, startAddr), on: true, addr: startAddr }] : []),
        { what: '换成别的地址', act: (b) => b.set(true, OTHER), on: true, addr: OTHER },
        { what: '关掉', act: (b) => b.set(false), on: false, addr: startAddr },
      ];
      let cells = 0;
      for (const stop of stopsOf(applySteps, undoSteps, recordFile)) {
        for (const change of changes) {
          for (const entry of ENTRIES) {
            if (entry.same && !stop.alive) continue; // 进程已经没了
            if (stop.at === '接管完' && entry.by === '再次接管再断开') continue; // 见文件头
            if (entry.by === '正常退出' && stop.at !== '接管完') continue; // 和「断开」是同一段代码，多跑没有意义
            const cell = `${stop.at} → ${change.what} → ${entry.by}`;
            fs.rmSync(recordFile, { force: true });
            const box = make(startOn, startAddr);
            const tk = boot(box.m);
            await stop.run(box.m, tk);
            change.act(box);
            const autoThen = box.auto?.();
            if (!entry.same) dropExitHooks();
            const said = await catchWarnings(async () => { await entry.go(entry.same ? tk : boot(box.m)); });
            dropExitHooks();
            const end = box.look();
            for (const item of end) {
              assert.equal(item.on, change.on, `${cell}：${JSON.stringify(end)}`);
              if (change.addr) assert.equal(item.addr, change.addr, `${cell}：${JSON.stringify(end)}`);
            }
            if (box.auto) {
              // 用户自己开了别的代理：脚本当时在就留着、不在就不写回，写了浏览器就不听他设的了。其余情形一律要回来
              const theirs = change.on && !(startOn && change.addr === startAddr);
              assert.equal(box.auto(), theirs ? autoThen : PAC, `${cell}：自动配置脚本`);
              const told = said.filter((l) => l.includes('(vpn)') && l.includes('没有写回') && l.includes(PAC)).length;
              assert.equal(told, box.auto() === PAC ? 0 : 1, `${cell}：没写回的地址`);
            }
            assert.equal(fs.existsSync(recordFile), false, `${cell}：存档要删掉`);
            const n = box.m.writes.length;
            assert.equal(await boot(box.m).restoreLeftover(), 'clean', cell);
            assert.equal(box.m.writes.length, n, `${cell}：之后再启动，一条设置都不许改`);
            cells += 1;
          }
        }
      }
      assert.ok(cells >= 40, `前提：整张表真的跑了（${cells} 格）`);
    });
  }
}

const macEntry = (on: boolean, server: string, port: number) => ({ on, server, port });

test('用户只改了 HTTP 一项、HTTPS 还指着我们的口 → 他改的那项不动，另一项不留死口', async (t) => {
  for (const [server, port] of [['10.9.9.9', 1080], ['10.0.0.2', 8080]] as const) { // 后一个就是原来存着的地址
    for (const how of ['断开', '没走正常退出', '下次启动'] as const) {
      const at = `${server}，${how}`;
      const { recordFile, boot } = setup(t, 'darwin');
      const m = fakeMac({ Ethernet: macService('en0', { web: macEntry(false, '10.0.0.2', 8080) }) });
      const tk = boot(m);
      await tk.enable(PORT);
      m.state.services.Ethernet.web = macEntry(true, server, port);
      if (how === '断开') await tk.disable();
      else if (how === '没走正常退出') runExitHook();
      else {
        dropExitHooks();
        await boot(m).restoreLeftover();
      }
      dropExitHooks();
      assert.deepEqual(m.state.services.Ethernet.web, macEntry(true, server, port), at);
      assert.equal(m.state.services.Ethernet.secure.on, false, at);
      assert.equal(fs.existsSync(recordFile), false, at);
    }
    for (const [mode, https] of [["'none'", "''"], ["'manual'", "'10.0.0.3'"]]) { // 原来没打开的地址，不能跟着用户这一项一起生效
      const { recordFile, boot } = setup(t, 'linux');
      const m = fakeGnome({ [`${GNOME} mode`]: mode, [`${GNOME}.http host`]: "'10.0.0.2'", [`${GNOME}.https host`]: "'10.0.0.3'", [`${GNOME}.https port`]: '8443' });
      const tk = boot(m);
      await tk.enable(PORT);
      m.kv.set(`${GNOME}.http host`, `'${server}'`);
      m.kv.set(`${GNOME}.http port`, String(port));
      await tk.disable();
      const got = ['mode', '.http host', '.http port', '.https host'].map((k) => m.kv.get(k === 'mode' ? `${GNOME} mode` : `${GNOME}${k}`));
      assert.deepEqual(got, ["'manual'", `'${server}'`, String(port), https], `原来 ${mode}，改成 ${server}`);
      assert.equal(fs.existsSync(recordFile), false);
    }
  }
});

test('macOS：接管时关掉了自动配置脚本，用户自己打开了原来的代理 → 不替他重开脚本，开了浏览器就不听他设的了', async (t) => {
  const { boot } = setup(t, 'darwin');
  const m = fakeMac({ Ethernet: macService('en0', { web: macEntry(false, '10.0.0.2', 8080), secure: macEntry(false, '10.0.0.3', 8443), autoOn: true }) });
  const tk = boot(m);
  await tk.enable(PORT);
  m.state.services.Ethernet.web = macEntry(true, '10.0.0.2', 8080);
  m.state.services.Ethernet.secure = macEntry(true, '10.0.0.3', 8443);
  const mine = JSON.stringify(m.snapshot());
  await tk.disable();
  assert.equal(JSON.stringify(m.snapshot()), mine);
});

test('macOS：地址写回去了，「关掉」那条没报错也没生效 → 不能当成还原好了，存档留着，下次启动接着关', async (t) => {
  const { recordFile, boot } = setup(t, 'darwin');
  const m = fakeMac({ Ethernet: macService('en0', { web: macEntry(false, '10.0.0.2', 8080), secure: macEntry(false, '10.0.0.2', 8080) }) });
  const before = JSON.stringify(m.snapshot());
  const tk = boot(m);
  await tk.enable(PORT);
  m.before = (_file, args) => (args[0] === '-setwebproxystate' ? silent : undefined);
  await assert.rejects(tk.disable(), /还没有回到原来的设置/);
  assert.ok(fs.existsSync(recordFile));
  m.before = undefined;
  dropExitHooks();
  assert.equal(await boot(m).restoreLeftover(), 'restored');
  assert.equal(JSON.stringify(m.snapshot()), before);
});

test('Windows：读注册表报错 → 断开时照原样整份写回；启动时读不出就把存档留着。都不能当成没配过代理', async (t) => {
  const { recordFile, boot } = setup(t, 'win32');
  const m = fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' });
  const before = JSON.stringify(m.snapshot());
  const noRead = (_file: string, args: string[]) => (args[0] === 'query' ? { ...boom, code: 1 } : undefined);
  const tk = boot(m);
  await tk.enable(PORT);
  m.before = noRead;
  await tk.disable();
  assert.equal(JSON.stringify(m.snapshot()), before);
  m.before = undefined;
  await tk.enable(PORT);
  dropExitHooks();
  m.before = noRead;
  await assert.rejects(boot(m).restoreLeftover(), /读不出系统代理设置/);
  assert.ok(fs.existsSync(recordFile));
});

test('用户换了别的代理、值守一条命令都没改动成 → 断开时不覆盖他设的', async (t) => {
  for (const [name, platform, make] of SYSTEMS) {
    const { recordFile, boot } = setup(t, platform);
    const box = make(true, '10.0.0.2:8080');
    const tk = boot(box.m);
    await tk.enable(PORT);
    box.set(true, OTHER);
    failWrites(box.m, 1);
    await assert.rejects(tk.check(), /boom/, name);
    box.m.before = undefined;
    await tk.disable();
    assert.ok(box.look().every((e) => e.on && e.addr === OTHER), `${name}：${JSON.stringify(box.look())}`);
    assert.equal(fs.existsSync(recordFile), false, name);
  }
});

test('还原途中存档写不进去 → 只记一句日志，还原照样做完', async (t) => {
  for (const [name, platform, make] of SYSTEMS) {
    const { recordFile, boot } = setup(t, platform);
    const box = make(false, '10.0.0.2:8080');
    const before = JSON.stringify(box.m.snapshot());
    const tk = boot(box.m);
    await tk.enable(PORT);
    fs.rmSync(recordFile);
    fs.mkdirSync(path.join(recordFile, 'x'), { recursive: true }); // 存档的位置被一个目录占着
    await tk.disable();
    assert.equal(JSON.stringify(box.m.snapshot()), before, name);
    assert.equal(tk.needsRestore, false, name);
  }
});
