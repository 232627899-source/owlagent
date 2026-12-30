/**
 * 整机出海对系统代理的接管与还原（2026-12-23·三个系统同一套）：
 *  ① 开 → 断开：逐项回到原样；② 崩溃 / 强杀后重启：按存档补还原；没有存档只关掉、不猜；
 *  ③ 绝不把自己的桥口当「原样」写回去；④ 改不动时如实报错、已改的部分退回去；⑤ 值守与断开交错不会把死口写回；
 *  ⑥ 进程退出时同步还原；⑦ 还原失败的一直记着，下一次断开、进程退出、下次启动都再试；⑧ 命令报成功不算数，读回来不再指着
 *  我们的口才算还原好、才删存档；⑨ 退出途中的「代理变了」通知要发得出去；⑩ 还原到一半停下（单独一条命令失败、停在任何一条上
 *  退出）的，之后一定接着还完整，不能因为「已经不指着我们的口」就当成还原好了；⑪ 启动补还原没做成的，断开时真的再试。
 *  全程用假机器（fixtures/fake-system-proxy.ts），绝不碰真机设置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as alerts from '../../src/core/alerts.js';
import { SystemProxyTakeover, type TakeoverDeps } from '../../src/net/sysproxy-takeover.js';
import { systemRunner } from '../../src/core/platform/run-tool.js';
import { catchWarnings } from './fixtures/catch-warnings.js';
import { fakeGnome, fakeMac, fakeWindows, macService, type FakeMachine } from './fixtures/fake-system-proxy.js';

const PORT = 17890;
const GNOME_ENV = { XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' };

function setup(t: { after(fn: () => void): void }, platform: NodeJS.Platform, m: FakeMachine, over: Partial<TakeoverDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sysproxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordFile = path.join(dir, 'vpn-sysproxy.json');
  const make = (extra: Partial<TakeoverDeps> = {}): SystemProxyTakeover =>
    new SystemProxyTakeover({ recordFile, defaultPort: PORT, platform, runner: m, env: GNOME_ENV, machine: () => 'machine-a', isPortAlive: async () => false, ...over, ...extra });
  return { recordFile, make, hasRecord: () => fs.existsSync(recordFile) };
}

/** 模拟「进程没了」：只摘掉刚挂上的那个退出钩子（绝不动测试框架自己的），免得测试进程退出时又去还原。 */
function dropExitHook(): void {
  const hook = process.listeners('exit').at(-1);
  if (hook) process.removeListener('exit', hook);
}

const boom = { code: 5, stdout: '', stderr: 'boom', missing: false, timedOut: false };
const late = { code: null, stdout: '', stderr: '', missing: false, timedOut: true };
/** 让这台假机器从第 after 条写命令之后开始，一律改不动。返回「修好它」的开关。 */
function breakWrites(m: FakeMachine, after = 0): () => void {
  let n = 0;
  m.before = (_file, args) => (/^(add|set|-set)/.test(args[0]) && ++n > after ? boom : undefined);
  return () => { m.before = undefined; };
}
const isWrite = (args: string[]): boolean => /^(add|set|-set)/.test(args[0]);
/** 只让第 nth 条写命令失败，其余照常：真机上多半是单独一条超时，不是全坏。 */
function breakNth(m: FakeMachine, nth: number): void {
  let n = 0;
  m.before = (_file, args) => (isWrite(args) && ++n === nth ? boom : undefined);
}
/** 接管期间挂在进程上的退出钩子（没有就返回 undefined）。 */
function exitHookSince(had: number): ((code: number) => void) | undefined {
  const list = process.listeners('exit');
  return list.length > had ? list.at(-1) as (code: number) => void : undefined;
}

/** blank＝没用过代理；used＝开着别的代理；saved＝存着代理地址、但没打开。 */
const MACHINES: Array<{ name: string; platform: NodeJS.Platform; blank: () => FakeMachine; used: () => FakeMachine; saved: () => FakeMachine; on: (m: FakeMachine) => boolean }> = [
  {
    name: 'Windows', platform: 'win32',
    blank: () => fakeWindows({ enable: '0x0' }),
    used: () => fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' }),
    saved: () => fakeWindows({ enable: '0x0', server: '10.0.0.2:8080' }),
    on: (m) => JSON.stringify(m.snapshot()) === JSON.stringify({ enable: '0x1', server: `127.0.0.1:${PORT}` }),
  },
  {
    name: 'macOS', platform: 'darwin',
    blank: () => fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1') }),
    used: () => fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 }, autoOn: true }), 'Wi-Fi': macService('en1') }),
    saved: () => fakeMac({ Ethernet: macService('en0', { web: { on: false, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 }, autoOn: true }), 'Wi-Fi': macService('en1') }),
    on: (m) => {
      const s = (m.snapshot() as Record<string, { web: unknown; secure: unknown; autoOn: boolean }>).Ethernet;
      const want = { on: true, server: '127.0.0.1', port: PORT };
      return JSON.stringify([s.web, s.secure, s.autoOn]) === JSON.stringify([want, want, false]);
    },
  },
  {
    name: 'Linux·GNOME', platform: 'linux',
    blank: () => fakeGnome(),
    used: () => fakeGnome({ 'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy.http host': "'10.0.0.2'", 'org.gnome.system.proxy.http use-authentication': 'true', 'org.gnome.system.proxy.https host': "'10.0.0.3'", 'org.gnome.system.proxy.https port': '8443' }),
    saved: () => fakeGnome({ 'org.gnome.system.proxy.http host': "'10.0.0.2'", 'org.gnome.system.proxy.https host': "'10.0.0.3'", 'org.gnome.system.proxy.https port': '8443' }),
    on: (m) => {
      const s = m.snapshot() as Record<string, string>;
      return s['org.gnome.system.proxy mode'] === "'manual'" && ['http', 'https'].every((k) => s[`org.gnome.system.proxy.${k} host`] === "'127.0.0.1'" && s[`org.gnome.system.proxy.${k} port`] === String(PORT));
    },
  },
];

for (const os1 of MACHINES) {
  test(`${os1.name}：原来开着别的代理 → 接管 → 断开，逐项回到原样，存档删掉`, async (t) => {
    const m = os1.used();
    const { make, hasRecord } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const tk = make();
    await tk.enable(PORT);
    assert.ok(os1.on(m), `接管后系统代理要指着桥口：${JSON.stringify(m.snapshot())}`);
    assert.ok(hasRecord(), '接管期间盘上要有还原存档');
    await tk.enable(PORT); // 重复开不能把「我们自己」记成原样
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before, '断开后必须和接管前一模一样');
    assert.equal(hasRecord(), false, '还原成功后存档要删掉');
    assert.equal(tk.active, false);
  });

  test(`${os1.name}：原来没有代理 → 接管 → 断开，代理是关着的`, async (t) => {
    const m = os1.blank();
    const { make } = setup(t, os1.platform, m);
    const tk = make();
    await tk.enable(PORT);
    assert.ok(os1.on(m));
    await tk.disable();
    assert.ok(!os1.on(m), '断开后不能还指着桥口');
    const s = JSON.stringify(m.snapshot());
    assert.ok(/"enable":"0x0"|"on":false.*"on":false|mode":"'none'/.test(s), `代理要是关着的：${s}`);
  });

  test(`${os1.name}：接管中进程没了（崩溃、断电）→ 下次启动按存档还原`, async (t) => {
    const m = os1.used();
    const { make, hasRecord } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    await make().enable(PORT); // 这个实例就此丢下不管＝进程没了
    dropExitHook();
    assert.equal(await make().restoreLeftover(), 'restored');
    assert.equal(JSON.stringify(m.snapshot()), before, '启动后必须回到最初的设置');
    assert.equal(hasRecord(), false);
    const n = m.writes.length;
    assert.equal(await make().restoreLeftover(), 'clean', '第二次启动没有残留');
    assert.equal(m.writes.length, n, '没有残留就一条设置都不改');
  });

  test(`${os1.name}：没有存档 / 存档来自别的机器 → 只关掉死口，绝不把别处的设置写进来`, async (t) => {
    for (const kind of ['没有存档', '别的机器的存档'] as const) {
      const m = os1.used();
      const { make, recordFile } = setup(t, os1.platform, m);
      await make().enable(PORT);
      dropExitHook();
      if (kind === '没有存档') fs.rmSync(recordFile);
      const r = await make(kind === '没有存档' ? {} : { machine: () => 'machine-b' }).restoreLeftover();
      assert.equal(r, 'closed', kind);
      assert.ok(!os1.on(m), `${kind}：死口必须关掉`);
      assert.ok(!JSON.stringify(m.writes.slice(-3)).includes('10.0.0.2'), `${kind}：不许凭空写入别的代理地址`);
    }
  });

  test(`${os1.name}：桥口还有程序在用（同机另一份 OwlAgent）→ 启动时不动它`, async (t) => {
    const m = os1.used();
    const { make } = setup(t, os1.platform, m);
    await make().enable(PORT);
    dropExitHook();
    const n = m.writes.length;
    assert.equal(await make({ isPortAlive: async () => true }).restoreLeftover(), 'busy');
    assert.equal(m.writes.length, n);
    assert.ok(os1.on(m));
  });

  test(`${os1.name}：上次留下的死口就是「现状」时，再接管记的原样仍是存档里那份`, async (t) => {
    const m = os1.used();
    const { make } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    await make().enable(PORT);
    dropExitHook();
    const tk = make(); // 没走启动补还原，直接又连上了
    await tk.enable(PORT);
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before);
  });

  test(`${os1.name}：值守刚读完现状、用户就断开了 → 不会把死口写回去`, async (t) => {
    const m = os1.used();
    const { make } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const tk = make();
    await tk.enable(PORT);
    let raced = false;
    m.before = async (_file, args) => {
      if (raced || /^(add|set|-set)/.test(args[0])) return undefined;
      raced = true;
      m.before = undefined;
      await tk.disable(); // 值守的第一条读命令还在路上，断开已经做完
      return undefined;
    };
    await tk.check();
    assert.ok(raced, '前提：确实交错了');
    assert.equal(JSON.stringify(m.snapshot()), before, '断开之后系统代理必须保持还原后的样子');
  });

  test(`${os1.name}：进程退出（未捕获异常、连按两次 Ctrl+C）→ 退出钩子里同步还原`, async (t) => {
    const m = os1.used();
    const { make, hasRecord } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const had = process.listeners('exit').length;
    await make().enable(PORT);
    const hook = process.listeners('exit').at(-1) as unknown as (code: number) => void;
    assert.equal(process.listeners('exit').length, had + 1, '接管期间要挂着退出钩子');
    hook(0);
    assert.equal(JSON.stringify(m.snapshot()), before);
    assert.equal(hasRecord(), false);
  });

  test(`${os1.name}：还原失败一次 → 原样一直留着，再断开时重试成功；没还原好之前不算接管，值守也不许把死口写回`, async (t) => {
    const m = os1.used();
    const { make, hasRecord } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const had = process.listeners('exit').length;
    const tk = make();
    await tk.enable(PORT);
    const repair = breakWrites(m);
    await assert.rejects(tk.disable(), /boom/);
    assert.deepEqual([tk.active, tk.needsRestore, hasRecord()], [false, true, true]);
    assert.match(tk.stuckReason, /boom/);
    assert.ok(exitHookSince(had), '没还原好就不能摘退出钩子');
    repair();
    const n = m.writes.length;
    assert.equal(await tk.check(), null);
    assert.equal(m.writes.length, n, '值守一条命令都不许发');
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before, '第二次断开必须真的还原');
    assert.deepEqual([tk.needsRestore, tk.stuckReason, hasRecord()], [false, '', false]);
    assert.equal(exitHookSince(had), undefined, '还原好了钩子要摘掉');
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before, '再点断开也不会乱动');
  });

  test(`${os1.name}：还原失败后进程退出 → 退出钩子里再试一次`, async (t) => {
    const m = os1.used();
    const { make, hasRecord } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const had = process.listeners('exit').length;
    const tk = make();
    await tk.enable(PORT);
    const repair = breakWrites(m);
    await assert.rejects(tk.disable(), /boom/);
    repair();
    exitHookSince(had)?.(0);
    dropExitHook();
    assert.equal(JSON.stringify(m.snapshot()), before);
    assert.equal(hasRecord(), false);
  });

  test(`${os1.name}：还原失败后又连上 VPN（换了一个口）→ 记的仍是最初的原样，不会把上次的死口当原样写回`, async (t) => {
    const m = os1.used();
    const { make } = setup(t, os1.platform, m);
    const before = JSON.stringify(m.snapshot());
    const tk = make();
    await tk.enable(51234); // 固定口被占时会用随机口
    const repair = breakWrites(m);
    await assert.rejects(tk.disable(), /boom/);
    repair();
    await tk.enable(PORT);
    assert.ok(os1.on(m));
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before);
  });

  test(`${os1.name}：接管改了一半、退也退不回去 → 错误里说清楚；之后断开重试、或下次启动，都能回到原样`, async (t) => {
    for (const later of ['断开重试', '下次启动'] as const) {
      const m = os1.used();
      const { make, hasRecord } = setup(t, os1.platform, m);
      const before = JSON.stringify(m.snapshot());
      const tk = make();
      const repair = breakWrites(m, 1); // 第一条改成了，后面全失败
      await assert.rejects(tk.enable(PORT), (e: Error) => /boom/.test(e.message) && /可能还指着 127\.0\.0\.1:17890/.test(e.message));
      assert.notEqual(JSON.stringify(m.snapshot()), before, '前提：确实停在改了一半的样子');
      assert.deepEqual([tk.active, tk.needsRestore, hasRecord()], [false, true, true], later);
      repair();
      if (later === '断开重试') await tk.disable();
      else {
        dropExitHook();
        assert.equal(await make().restoreLeftover(), 'restored');
      }
      assert.equal(JSON.stringify(m.snapshot()), before, later);
      assert.equal(hasRecord(), false, later);
    }
  });

  for (const [kind, fresh] of [['原来开着别的代理', os1.used], ['原来存着代理地址、没打开', os1.saved]] as const) {
    /** 从接管状态还原一共要发几条写命令：下面逐条试。 */
    const countSteps = async (t: { after(fn: () => void): void }): Promise<number> => {
      const m = fresh();
      const tk = setup(t, os1.platform, m).make();
      await tk.enable(PORT);
      const n = m.writes.length;
      await tk.disable();
      const steps = m.writes.slice(n).filter((w) => isWrite(w.slice(1))).length;
      assert.ok(steps >= 2, '前提：还原要好几条命令');
      return steps;
    };

    test(`${os1.name}·${kind}：还原时单独一条命令失败 → 不管是哪一条，再断开、退出、下次启动都要接着还完整`, async (t) => {
      const steps = await countSteps(t);
      for (const later of ['再断开', '进程退出', '下次启动'] as const) {
        for (let k = 1; k <= steps; k += 1) {
          const at = `第 ${k} 条失败，${later}`;
          const m = fresh();
          const { make, hasRecord } = setup(t, os1.platform, m);
          const before = JSON.stringify(m.snapshot());
          const had = process.listeners('exit').length;
          const tk = make();
          await tk.enable(PORT);
          breakNth(m, k);
          await assert.rejects(tk.disable(), /boom/, at);
          assert.deepEqual([tk.needsRestore, hasRecord()], [true, true], at);
          m.before = undefined;
          if (later === '再断开') await tk.disable();
          else if (later === '进程退出') {
            exitHookSince(had)?.(0);
            dropExitHook();
          } else {
            dropExitHook();
            await make().restoreLeftover();
          }
          assert.equal(JSON.stringify(m.snapshot()), before, at);
          assert.equal(hasRecord(), false, `${at}：还原好了存档才删`);
        }
      }
    });

    test(`${os1.name}·${kind}：还原途中进程没了 → 停在哪一条上，退出钩子、下次启动都要把剩下的还完整`, async (t) => {
      const steps = await countSteps(t);
      for (const how of ['退出钩子', '强杀后重启'] as const) {
        for (let k = 1; k <= steps; k += 1) {
          const at = `停在第 ${k} 条，${how}`;
          const m = fresh();
          const { make, hasRecord } = setup(t, os1.platform, m);
          const before = JSON.stringify(m.snapshot());
          const had = process.listeners('exit').length;
          const tk = make();
          await tk.enable(PORT);
          const hook = exitHookSince(had);
          assert.ok(hook, '前提：接管期间挂着退出钩子');
          await new Promise<void>((resolve) => {
            let n = 0;
            m.before = (_file, args) => {
              if (!isWrite(args) || ++n !== k) return undefined;
              if (how === '退出钩子') hook(0);
              resolve();
              return new Promise<undefined>(() => undefined); // 进程就停在这里：这一条和后面的都不会再执行
            };
            void tk.disable();
          });
          m.before = undefined;
          dropExitHook();
          if (how === '强杀后重启') await make().restoreLeftover();
          assert.equal(JSON.stringify(m.snapshot()), before, at);
          assert.equal(hasRecord(), false, at);
        }
      }
    });
  }

  test(`${os1.name}：启动补还原没做成（改不动、现状读不出）→ 存档留着、记着这件事，之后断开时真的再试`, async (t) => {
    for (const [how, breakIt, why] of [
      ['改不动', (m: FakeMachine) => { breakWrites(m); }, /boom/],
      ['现状读不出', (m: FakeMachine) => { m.before = (_file, args) => (isWrite(args) ? undefined : late); }, /超时/],
    ] as const) {
      const m = os1.used();
      const { make, hasRecord } = setup(t, os1.platform, m);
      const before = JSON.stringify(m.snapshot());
      await make().enable(PORT);
      dropExitHook();
      const tk = make();
      breakIt(m);
      await assert.rejects(tk.restoreLeftover(), why, how);
      assert.deepEqual([tk.active, tk.needsRestore, hasRecord()], [false, true, true], how);
      assert.match(tk.stuckReason, why);
      await assert.rejects(tk.disable(), why, `${how}：还是不行就照样报错，不能悄悄算了`);
      assert.deepEqual([tk.needsRestore, hasRecord()], [true, true], how);
      m.before = undefined;
      await tk.disable();
      assert.equal(JSON.stringify(m.snapshot()), before, how);
      assert.deepEqual([tk.needsRestore, tk.stuckReason, hasRecord()], [false, '', false], how);
      const n = m.writes.length;
      await tk.disable();
      assert.equal(m.writes.length, n, `${how}：还原好了再断开就什么都不做`);
    }
  });

  test(`${os1.name}：启动补还原没做成，再试时 → 没有存档的只关掉；那个口已经有别的程序在用的不动它；又连上 VPN 的由新的接管负责`, async (t) => {
    const start = async (over: { noRecord?: boolean } = {}) => {
      const m = os1.used();
      const { make, recordFile } = setup(t, os1.platform, m);
      const before = JSON.stringify(m.snapshot());
      await make().enable(PORT);
      dropExitHook();
      if (over.noRecord) fs.rmSync(recordFile);
      const port = { alive: false };
      const tk = make({ isPortAlive: async () => port.alive });
      const repair = breakWrites(m);
      await assert.rejects(tk.restoreLeftover(), /boom/);
      repair();
      return { m, tk, port, before };
    };
    const a = await start({ noRecord: true });
    await a.tk.disable();
    assert.ok(!os1.on(a.m), '死口要关掉');
    assert.ok(!JSON.stringify(a.m.writes.slice(-3)).includes('10.0.0.2'), '没有存档就不猜原样');
    assert.equal(a.tk.needsRestore, false);

    const b = await start();
    b.port.alive = true;
    const n = b.m.writes.length;
    await b.tk.disable();
    assert.equal(b.m.writes.length, n);
    assert.ok(os1.on(b.m));

    const c = await start();
    await c.tk.enable(PORT);
    assert.deepEqual([c.tk.active, c.tk.stuckReason], [true, '']);
    await c.tk.disable();
    assert.equal(JSON.stringify(c.m.snapshot()), c.before, '记的仍是最初的原样');
    assert.equal(c.tk.needsRestore, false);
  });
}

test('还原到一半失败，用户自己改成了别的代理 → 再断开不去覆盖，存档也用不着了', async (t) => {
  const mac = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: true, server: '10.0.0.3', port: 8443 } }) });
  const gnome = fakeGnome({ 'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy.http host': "'10.0.0.2'" });
  for (const [platform, m, change] of [
    ['darwin', mac, () => {
      mac.state.services.Ethernet.web = { on: true, server: '10.9.9.9', port: 1080 };
      mac.state.services.Ethernet.secure = { on: true, server: '10.9.9.9', port: 1080 };
    }],
    ['linux', gnome, () => {
      for (const k of ['http', 'https']) {
        gnome.kv.set(`org.gnome.system.proxy.${k} host`, "'10.9.9.9'");
        gnome.kv.set(`org.gnome.system.proxy.${k} port`, '1080');
      }
    }],
  ] as const) {
    const { make, hasRecord } = setup(t, platform, m);
    const tk = make();
    await tk.enable(PORT);
    breakNth(m, 2);
    await assert.rejects(tk.disable(), /boom/, platform);
    m.before = undefined;
    change();
    const mine = JSON.stringify(m.snapshot());
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), mine, platform);
    assert.deepEqual([tk.needsRestore, hasRecord()], [false, false], platform);
  }
});

test('macOS：两张网卡，一张还原到一半、另一张用户自己改过 → 前一张接着还完整，后一张不动', async (t) => {
  const m = fakeMac({
    Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 }, secure: { on: false, server: '10.0.0.3', port: 8443 }, autoOn: true }),
    'Wi-Fi': macService('en1'),
  });
  const { make } = setup(t, 'darwin', m);
  const ethernet = JSON.stringify((m.snapshot() as Record<string, unknown>).Ethernet);
  const tk = make();
  await tk.enable(PORT);
  m.state.iface = 'en1';
  assert.ok(await tk.check(), '前提：换了网卡，值守跟过去');
  m.before = (_file, args) => (args[0] === '-setautoproxystate' ? boom : undefined); // 只有自动配置脚本没打开回来
  await assert.rejects(tk.disable(), /boom/);
  m.before = undefined;
  const mine = { on: true, server: '10.9.9.9', port: 1080 };
  m.state.services['Wi-Fi'].web = { ...mine };
  m.state.services['Wi-Fi'].secure = { ...mine };
  await tk.disable();
  const end = m.snapshot() as Record<string, { web: unknown }>;
  assert.equal(JSON.stringify(end.Ethernet), ethernet, '自动配置脚本要重新打开');
  assert.deepEqual(end['Wi-Fi'].web, mine);
});

test('Linux：还原到一半之后 gsettings 变成「什么都没改却返回成功」→ 不许当成还原好了，存档留着', async (t) => {
  const m = fakeGnome({ 'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy.http host': "'10.0.0.2'" });
  const { make, hasRecord } = setup(t, 'linux', m);
  const before = JSON.stringify(m.snapshot());
  const tk = make();
  await tk.enable(PORT);
  breakNth(m, 2); // 地址写回去了、端口没有：已经不指着 127.0.0.1，可也不是原样
  await assert.rejects(tk.disable(), /boom/);
  m.before = undefined;
  m.state.dropWrites = true;
  await assert.rejects(tk.disable(), /还没有回到原来的设置/);
  assert.ok(hasRecord() && tk.needsRestore);
  dropExitHook();
  await assert.rejects(make().restoreLeftover(), /还没有回到原来的设置/);
  assert.ok(hasRecord());
  m.state.dropWrites = false;
  assert.equal(await make().restoreLeftover(), 'restored');
  assert.equal(JSON.stringify(m.snapshot()), before);
});

test('外部把系统代理改掉 → 值守拉回；再断开仍回到最初的原样', async (t) => {
  const m = fakeWindows({ enable: '0x1', server: '10.0.0.2:8080' });
  const { make } = setup(t, 'win32', m);
  const tk = make();
  await tk.enable(PORT);
  m.reg.set('ProxyServer', '127.0.0.1:9999');
  assert.match(String(await tk.check()), /9999/, '要说出被改成了什么');
  assert.equal(m.reg.get('ProxyServer'), `127.0.0.1:${PORT}`);
  assert.equal(await tk.check(), null, '没被改就什么都不做');
  await tk.disable();
  assert.deepEqual(m.snapshot(), { enable: '0x1', server: '10.0.0.2:8080' });
});

test('Windows：改完要广播，运行中的浏览器才会重读', async (t) => {
  const m = fakeWindows({ enable: '0x0' });
  const { make } = setup(t, 'win32', m);
  const tk = make();
  await tk.enable(PORT);
  await tk.disable();
  const casts = m.writes.filter((w) => w[0] === 'powershell');
  assert.equal(casts.length, 2, '开、关各广播一次');
  assert.match(casts[0].join(' '), /InternetSetOption/);
});

const PAC = 'http://pac.corp.test/proxy.pac';

test('Windows：电脑设了自动配置脚本 → 接管时先存档再删掉它，断开时最先写回；没设过的电脑，发出的命令一条不变', async (t) => {
  const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const run = async (auto?: string): Promise<string[]> => {
    const m = fakeWindows({ enable: '0x0', server: '10.0.0.2:8080', ...(auto ? { auto } : {}) });
    const { recordFile, make } = setup(t, 'win32', m);
    const before = JSON.stringify(m.snapshot());
    m.before = (_file, args) => {
      if (args[0] === 'delete') assert.ok(fs.readFileSync(recordFile, 'utf8').includes(PAC), '删之前原来的地址必须已经落盘');
      return undefined;
    };
    const tk = make();
    await tk.enable(PORT);
    assert.deepEqual(m.snapshot(), { enable: '0x1', server: `127.0.0.1:${PORT}` }, '脚本还在的话，浏览器听它的，等于没接管');
    assert.equal(await tk.check(), null);
    await tk.disable();
    assert.equal(JSON.stringify(m.snapshot()), before);
    return m.writes.filter((w) => w[0] === 'reg').map((w) => w.slice(1).join(' '));
  };
  const plain = [
    `add ${KEY} /v ProxyServer /t REG_SZ /d 127.0.0.1:${PORT} /f`,
    `add ${KEY} /v ProxyEnable /t REG_DWORD /d 1 /f`,
    `add ${KEY} /v ProxyEnable /t REG_DWORD /d 0 /f`,
    `add ${KEY} /v ProxyServer /t REG_SZ /d 10.0.0.2:8080 /f`,
  ];
  assert.deepEqual(await run(), plain);
  assert.deepEqual(await run(PAC), [
    ...plain.slice(0, 2), `delete ${KEY} /v AutoConfigURL /f`,
    `add ${KEY} /v AutoConfigURL /t REG_SZ /d ${PAC} /f`, ...plain.slice(2),
  ]);
});

test('Windows：连着的时候又冒出一个自动配置脚本 → 值守删掉它、记下它的地址，断开时写回；刚要删它就没了，不算失败', async (t) => {
  const m = fakeWindows({ enable: '0x0', auto: 'http://old.test/a.pac' });
  const { make } = setup(t, 'win32', m);
  const tk = make();
  await tk.enable(PORT);
  m.reg.set('AutoConfigURL', PAC);
  assert.match(String(await tk.check()), /pac\.corp\.test/);
  assert.equal(m.reg.has('AutoConfigURL'), false);
  m.reg.set('AutoConfigURL', PAC);
  m.before = (_file, args) => { if (args[0] === 'delete') m.reg.delete('AutoConfigURL'); return undefined; };
  await tk.check();
  m.before = undefined;
  assert.equal(await tk.check(), null);
  await tk.disable();
  assert.equal(m.reg.get('AutoConfigURL'), PAC, '地址丢了，公司内网就打不开了');
  assert.equal(m.reg.get('ProxyEnable'), '0x0');
});

test('Windows：连着的时候别的代理软件临时设了本机的脚本 → 不能把原来的挤掉，断开时写回原来的；原来没有的才记它', async (t) => {
  for (const local of ['http://127.0.0.1:33331/commands/pac', 'http://LOCALHOST:33331/pac', 'http://[::1]:33331/pac']) {
    for (const [auto, back] of [[PAC, PAC], ['http://127.0.0.1:1/old.pac', local], [undefined, local]] as const) {
      const m = fakeWindows({ enable: '0x0', ...(auto ? { auto } : {}) });
      const { make } = setup(t, 'win32', m);
      const tk = make();
      await tk.enable(PORT);
      m.reg.set('AutoConfigURL', local);
      assert.ok(String(await tk.check()).includes(local), '日志里要看得到被删掉的是哪个');
      assert.equal(m.reg.has('AutoConfigURL'), false, '脚本还在的话，浏览器听它的，等于没接管');
      await tk.disable();
      assert.equal(m.reg.get('AutoConfigURL'), back, `原来 ${auto}，后来 ${local}`);
    }
  }
});

test('Windows：自动配置脚本换成了另一个 → 写回新的，换下来的地址留在日志里（口令除外）；存档没写成时不算换过', async (t) => {
  for (const how of ['值守', '再点一次开启'] as const) {
    const m = fakeWindows({ enable: '0x0', auto: 'http://amy:p4ss@old.test/a.pac' });
    const { recordFile, make } = setup(t, 'win32', m);
    const tk = make();
    await tk.enable(PORT);
    m.reg.set('AutoConfigURL', PAC);
    const step = (): Promise<unknown> => (how === '值守' ? tk.check() : tk.enable(PORT));
    fs.rmSync(recordFile);
    fs.mkdirSync(path.join(recordFile, 'x'), { recursive: true }); // 占住存档的位置，写不进去
    const early = await catchWarnings(() => assert.rejects(step()));
    assert.ok(!early.some((l) => l.includes('换下来的地址')), `${how}：${early.join('')}`);
    fs.rmSync(recordFile, { recursive: true });
    const said = (await catchWarnings(step)).filter((l) => l.includes('换下来的地址'));
    assert.equal(said.length, 1, how);
    assert.match(said[0], /old\.test\/a\.pac/, how);
    assert.doesNotMatch(said[0], /p4ss/, how);
    await tk.disable();
    assert.equal(m.reg.get('AutoConfigURL'), PAC, how);
  }
});

test('Windows：断电后用户先开了别的代理软件 → 启动时不写回脚本，但地址要留在日志和界面提醒里；填回去再开整机出海，提醒撤掉', async (t) => {
  const m = fakeWindows({ enable: '0x0', auto: 'http://amy:p4ss@pac.corp.test/proxy.pac' });
  const { recordFile, make, hasRecord } = setup(t, 'win32', m);
  alerts.initAlerts(path.dirname(recordFile));
  t.after(() => alerts._resetAlertsForTest());
  await make().enable(PORT);
  dropExitHook();
  m.reg.set('ProxyServer', '127.0.0.1:7890');
  const said = await catchWarnings(async () => assert.equal(await make().restoreLeftover(), 'clean'));
  assert.equal(m.reg.has('AutoConfigURL'), false, '写回去浏览器就不听用户刚设的代理了');
  assert.equal(hasRecord(), false);
  assert.equal(said.filter((l) => /原来的自动配置脚本没有写回.*pac\.corp\.test\/proxy\.pac/.test(l)).length, 1, said.join(''));
  const [issue, ...more] = alerts.issues();
  assert.deepEqual([issue?.level, more.length], ['warn', 0]);
  assert.match(issue.text, /原来的自动配置脚本没有写回.*pac\.corp\.test\/proxy\.pac/);
  assert.doesNotMatch(said.join('') + JSON.stringify(alerts.issues()), /p4ss/, '口令不许进日志和提醒');

  m.reg.set('AutoConfigURL', 'http://amy:p4ss@pac.corp.test/proxy.pac');
  const tk = make();
  await tk.enable(PORT);
  assert.deepEqual(alerts.issues(), []);
  await tk.disable();
  assert.deepEqual(alerts.issues(), [], '这次写回了，不许再说没写回');
});

test('Windows：刚换了脚本就断开，值守还没来得及看 → 新的留着；还原一次没做成，存档已经改成新的，旧地址在那之前就要说出来，而且只说一次', async (t) => {
  const m = fakeWindows({ enable: '0x0', server: '10.0.0.2:8080', auto: PAC });
  const { recordFile, make, hasRecord } = setup(t, 'win32', m);
  const tk = make();
  await tk.enable(PORT);
  m.reg.set('AutoConfigURL', 'http://new.test/b.pac');
  const told = (lines: string[]): number => lines.filter((l) => l.includes('(vpn)') && l.includes('没有写回') && l.includes(PAC)).length;
  breakNth(m, 2);
  assert.equal(told(await catchWarnings(() => assert.rejects(tk.disable(), /boom/))), 1);
  assert.ok(!fs.readFileSync(recordFile, 'utf8').includes(PAC), '前提：这时候存档里已经没有旧地址了');
  m.before = undefined;
  assert.equal(told(await catchWarnings(() => tk.disable())), 0);
  assert.deepEqual(m.snapshot(), { enable: '0x0', server: '10.0.0.2:8080', auto: 'http://new.test/b.pac' });
  assert.equal(hasRecord(), false);
});

test('Windows：上次的口还有另一份 OwlAgent 在用 → 存档没动，不说脚本没写回', async (t) => {
  const m = fakeWindows({ enable: '0x0', auto: PAC });
  const { make, hasRecord } = setup(t, 'win32', m);
  await make().enable(PORT);
  dropExitHook();
  m.reg.set('AutoConfigURL', 'http://new.test/b.pac');
  const said = await catchWarnings(async () => assert.equal(await make({ isPortAlive: async () => true }).restoreLeftover(), 'busy'));
  assert.ok(hasRecord());
  assert.ok(!said.some((l) => l.includes('没有写回')), said.join(''));
});

test('Windows：上一版留下的存档里没有自动配置脚本这一项 → 照样能还原', async (t) => {
  const m = fakeWindows({ enable: '0x1', server: `127.0.0.1:${PORT}` });
  const { recordFile, make } = setup(t, 'win32', m);
  fs.writeFileSync(recordFile, JSON.stringify({ v: 1, platform: 'win32', machine: 'machine-a', port: PORT, prev: { enable: '0x1', server: '10.0.0.2:8080' }, at: 1 }));
  assert.equal(await make().restoreLeftover(), 'restored');
  assert.deepEqual(m.snapshot(), { enable: '0x1', server: '10.0.0.2:8080' });
});

test('Windows：代理地址那一项在、但是空的 → 不能把下一行的名字当成地址写回去', async (t) => {
  const m = fakeWindows({ enable: '0x0', server: '' });
  m.reg.set('ProxyOverride', '<local>');
  const { make } = setup(t, 'win32', m);
  const tk = make();
  await tk.enable(PORT);
  await tk.disable();
  assert.equal(m.reg.get('ProxyEnable'), '0x0');
  assert.ok(!m.writes.some((w) => w.includes('ProxyOverride')), JSON.stringify(m.writes));
});

test('macOS：连着时从有线换到无线 → 值守跟过去；断开时两张网卡都回到原样', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1', { web: { on: true, server: '10.1.1.1', port: 3128 }, secure: { on: true, server: '10.1.1.1', port: 3128 } }) });
  const { make } = setup(t, 'darwin', m);
  const wifi = JSON.stringify((m.snapshot() as Record<string, unknown>)['Wi-Fi']);
  const tk = make();
  await tk.enable(PORT);
  m.state.iface = 'en1';
  await tk.check();
  const now = m.snapshot() as Record<string, { web: { server: string; port: number } }>;
  assert.deepEqual([now['Wi-Fi'].web.server, now['Wi-Fi'].web.port], ['127.0.0.1', PORT], '新网卡要指过来');
  await tk.disable();
  const end = m.snapshot() as Record<string, { web: { on: boolean } }>;
  assert.equal(JSON.stringify(end['Wi-Fi']), wifi, '无线网卡回到它自己的原样');
  assert.equal(end.Ethernet.web.on, false, '先前那张也不能留着死口');
});

test('macOS：期间用户自己把代理改成了别的 → 断开时不去覆盖', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0') });
  const { make } = setup(t, 'darwin', m);
  const tk = make();
  await tk.enable(PORT);
  const mine = { on: true, server: '10.9.9.9', port: 1080 };
  m.state.services.Ethernet.web = { ...mine };
  m.state.services.Ethernet.secure = { ...mine };
  await tk.disable();
  assert.deepEqual((m.snapshot() as Record<string, { web: unknown }>).Ethernet.web, mine);
});

test('macOS：账号不是管理员 → 如实说明并给出手填办法，设置一处没变，不算已接管', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0') });
  m.state.admin = false;
  const { make, hasRecord } = setup(t, 'darwin', m);
  const before = JSON.stringify(m.snapshot());
  const tk = make();
  await assert.rejects(tk.enable(PORT), (e: Error) => /不是管理员/.test(e.message) && /127\.0\.0\.1/.test(e.message) && /17890/.test(e.message));
  assert.equal(tk.active, false);
  assert.equal(JSON.stringify(m.snapshot()), before);
  assert.equal(hasRecord(), false);
});

test('macOS：只改成了一半（第二条被拒）→ 前一半退回去', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 } }) });
  const { make } = setup(t, 'darwin', m);
  const before = JSON.stringify(m.snapshot());
  m.before = (_f, args) => (args[0] === '-setsecurewebproxy' ? { code: 5, stdout: '** Error: boom', stderr: '', missing: false, timedOut: false } : undefined);
  await assert.rejects(make().enable(PORT), /boom/);
  assert.equal(JSON.stringify(m.snapshot()), before);
});

test('macOS：原来的代理带账号口令 → 不接管（口令读不出来，改了还原不了）', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080, auth: true } }) });
  const { make } = setup(t, 'darwin', m);
  await assert.rejects(make().enable(PORT), /账号口令/);
  assert.deepEqual(m.writes, []);
});

test('Linux：没有桌面会话时 gsettings 改不动却照样返回成功 → 不谎报已开', async (t) => {
  const m = fakeGnome();
  m.state.dropWrites = true;
  const { make } = setup(t, 'linux', m);
  const tk = make();
  await assert.rejects(tk.enable(PORT), /没有改成/);
  assert.equal(tk.active, false);
});

test('Linux：KDE、无桌面、Xfce → 一条命令都不发，直接说明要手填', async (t) => {
  for (const [env, why] of [[{ XDG_CURRENT_DESKTOP: 'KDE' }, /KDE/], [{}, /没有检测到图形桌面/], [{ XDG_CURRENT_DESKTOP: 'XFCE', DISPLAY: ':0' }, /没有程序能改/]] as const) {
    const m = fakeGnome();
    const { make } = setup(t, 'linux', m, { env });
    await assert.rejects(make().enable(PORT), (e: Error) => why.test(e.message) && /17890/.test(e.message));
    assert.deepEqual(m.writes, []);
  }
});

test('还原时失败 → 抛出来让人知道，存档留着，下次启动再试一次就成', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0') });
  const { make, hasRecord } = setup(t, 'darwin', m);
  const tk = make();
  await tk.enable(PORT);
  m.state.admin = false;
  await assert.rejects(tk.disable(), /不是管理员/);
  assert.ok(hasRecord(), '没还原成，存档必须留着');
  m.state.admin = true;
  assert.equal(await make().restoreLeftover(), 'restored');
  assert.equal((m.snapshot() as Record<string, { web: { on: boolean } }>).Ethernet.web.on, false);
});

test('Linux：没有桌面会话时 gsettings 什么都没改却返回成功 → 断开、启动补还原、退出钩子都不许当成还原好了，存档留着', async (t) => {
  const m = fakeGnome();
  const { make, hasRecord } = setup(t, 'linux', m);
  const before = JSON.stringify(m.snapshot());
  const had = process.listeners('exit').length;
  const tk = make();
  await tk.enable(PORT);
  m.state.dropWrites = true;
  await assert.rejects(tk.disable(), /还指着 127\.0\.0\.1:17890/);
  assert.ok(hasRecord() && tk.needsRestore, '断开');
  exitHookSince(had)?.(0);
  dropExitHook();
  assert.ok(hasRecord(), '退出钩子');
  await assert.rejects(make().restoreLeftover(), /还指着 127\.0\.0\.1:17890/);
  assert.ok(hasRecord(), '启动补还原');
  m.state.dropWrites = false;
  assert.equal(await make().restoreLeftover(), 'restored', '回到桌面会话里再启动，照存档还原');
  assert.equal(JSON.stringify(m.snapshot()), before);
  assert.equal(hasRecord(), false);
});

test('Linux：不在桌面会话里启动，读到的设置看着没残留 → 不动设置，也不删唯一的存档', async (t) => {
  const m = fakeGnome();
  const { make, hasRecord } = setup(t, 'linux', m);
  await make().enable(PORT);
  dropExitHook();
  const other = fakeGnome(); // 远程登录、换了用户时读到的是另一份设置
  assert.equal(await make({ runner: other, env: {} }).restoreLeftover(), 'clean');
  assert.deepEqual(other.writes, []);
  assert.ok(hasRecord());
  assert.equal(await make().restoreLeftover(), 'restored');
});

test('没还原好、用户照提示自己改成了别的代理 → 退出钩子不去覆盖', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0', { web: { on: true, server: '10.0.0.2', port: 8080 } }) });
  const { make, hasRecord } = setup(t, 'darwin', m);
  const had = process.listeners('exit').length;
  const tk = make();
  await tk.enable(PORT);
  const repair = breakWrites(m);
  await assert.rejects(tk.disable(), /boom/);
  repair();
  const mine = { on: true, server: '10.9.9.9', port: 1080 };
  m.state.services.Ethernet.web = { ...mine };
  m.state.services.Ethernet.secure = { ...mine };
  exitHookSince(had)?.(0);
  dropExitHook();
  assert.deepEqual((m.snapshot() as Record<string, { web: unknown }>).Ethernet.web, mine);
  assert.equal(hasRecord(), false, '已经不指着我们的口了，存档没用了');
});

const wifiMine = () => ({ web: { on: true, server: '10.1.1.1', port: 3128 }, secure: { on: true, server: '10.1.1.1', port: 3128 } });
type MacShot = Record<string, { web: { on: boolean; server: string; port: number } }>;
const macShot = (m: FakeMachine): MacShot => m.snapshot() as MacShot;

test('macOS：接管中换了网卡、值守还没轮到就又开一次 → 新网卡的原样也记进存档，断开和补还原都回得去', async (t) => {
  for (const later of ['断开', '下次启动'] as const) {
    const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1', wifiMine()) });
    const { make, recordFile } = setup(t, 'darwin', m);
    const before = JSON.stringify(m.snapshot());
    const tk = make();
    await tk.enable(PORT);
    m.state.iface = 'en1';
    await tk.enable(PORT);
    assert.equal(macShot(m)['Wi-Fi'].web.port, PORT, '新网卡也要指过来');
    assert.match(fs.readFileSync(recordFile, 'utf8'), /10\.1\.1\.1/, '动它之前要先存下它的原样');
    if (later === '断开') await tk.disable();
    else {
      dropExitHook();
      assert.equal(await make().restoreLeftover(), 'restored');
    }
    const end = macShot(m);
    assert.equal(JSON.stringify(end['Wi-Fi']), JSON.stringify((JSON.parse(before) as Record<string, unknown>)['Wi-Fi']), later);
    assert.equal(end.Ethernet.web.on, false, `${later}：先前那张网卡不能留着死口`);
  }
});

test('macOS：接管中再开一次，新网卡的代理带账号口令 → 说明原因、不动那张网卡，原来那张照旧管着', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1', { web: { on: true, server: '10.1.1.1', port: 3128, auth: true } }) });
  const { make } = setup(t, 'darwin', m);
  const tk = make();
  await tk.enable(PORT);
  m.state.iface = 'en1';
  const n = m.writes.length;
  await assert.rejects(tk.enable(PORT), /账号口令/);
  assert.equal(m.writes.length, n);
  assert.equal(tk.active, true);
  await tk.disable();
  assert.equal(macShot(m).Ethernet.web.on, false);
});

test('macOS：值守换网卡时存档写不进去 → 每一拍都不许改设置，写得进去了再跟过去', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1', wifiMine()) });
  const { make, recordFile } = setup(t, 'darwin', m);
  const tk = make();
  await tk.enable(PORT);
  m.state.iface = 'en1';
  const saved = fs.readFileSync(recordFile);
  fs.rmSync(recordFile);
  fs.mkdirSync(path.join(recordFile, 'x'), { recursive: true }); // 存档的位置被一个目录占着
  for (const nth of [1, 2]) {
    await assert.rejects(tk.check());
    assert.equal(macShot(m)['Wi-Fi'].web.port, 3128, `第 ${nth} 拍：没存下原样就不许动`);
  }
  fs.rmSync(recordFile, { recursive: true });
  fs.writeFileSync(recordFile, saved);
  assert.ok(await tk.check());
  assert.equal(macShot(m)['Wi-Fi'].web.port, PORT);
  await tk.disable();
  assert.equal(macShot(m)['Wi-Fi'].web.server, '10.1.1.1');
});

test('macOS：有网卡指着我们的口、存档里却没有它的原样（旧版本留下的）→ 断开时把它关掉，不留死口', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1') });
  const { make } = setup(t, 'darwin', m);
  const tk = make();
  await tk.enable(PORT);
  m.state.iface = 'en1';
  m.state.services['Wi-Fi'].web = { on: true, server: '127.0.0.1', port: PORT };
  await tk.disable();
  assert.equal(macShot(m)['Wi-Fi'].web.on, false);
  assert.equal(macShot(m).Ethernet.web.on, false);
});

test('macOS：上次崩溃时用的是另一张网卡 → 没走补还原就又连上，两张网卡最后都回到原样', async (t) => {
  const m = fakeMac({ Ethernet: macService('en0'), 'Wi-Fi': macService('en1', wifiMine()) }, 'en1');
  const { make } = setup(t, 'darwin', m);
  const before = JSON.stringify(m.snapshot());
  await make().enable(PORT);
  dropExitHook();
  m.state.iface = 'en0';
  const tk = make();
  await tk.enable(PORT);
  await tk.disable();
  assert.equal(macShot(m)['Wi-Fi'].web.server, '10.1.1.1', '换了网卡也不能把那张忘了');
  assert.equal(JSON.stringify(macShot(m)['Wi-Fi']), JSON.stringify((JSON.parse(before) as Record<string, unknown>)['Wi-Fi']));
  assert.equal(macShot(m).Ethernet.web.on, false);
});

test('Windows：后端退出时等「代理变了」的通知发完；到点还没发完就另起一个不随后端结束的；平时断开不等', async (t) => {
  const start = async (cast: () => Promise<undefined>) => {
    const m = fakeWindows({ enable: '0x0' });
    const { make } = setup(t, 'win32', m);
    const tk = make();
    await tk.enable(PORT);
    m.before = (file) => (file === 'powershell' ? cast() : undefined);
    return { m, tk };
  };
  let sent = false;
  const slow = (): Promise<undefined> => new Promise((r) => setTimeout(() => { sent = true; r(undefined); }, 150));
  const a = await start(slow);
  await a.tk.disable(3_000);
  assert.equal(sent, true, '退出前要等它发完，否则它会随后端一起被结束');
  assert.deepEqual(a.m.detached, []);

  sent = false;
  const b = await start(slow);
  await b.tk.disable();
  assert.equal(sent, false, '平时断开不等');

  const c = await start(() => new Promise<undefined>(() => undefined)); // 一直发不完
  const t0 = Date.now();
  await c.tk.disable(200);
  assert.ok(Date.now() - t0 < 2_000, '有上限，不能把后面的会话落盘挤掉');
  assert.equal(c.m.detached.length, 1);
  assert.match(c.m.detached[0].join(' '), /InternetSetOption/);
});

test('Windows：退出钩子里的通知用不随后端结束的方式发', async (t) => {
  const m = fakeWindows({ enable: '0x0' });
  const { make } = setup(t, 'win32', m);
  const had = process.listeners('exit').length;
  await make().enable(PORT);
  exitHookSince(had)?.(0);
  dropExitHook();
  assert.equal(m.reg.get('ProxyEnable'), '0x0');
  assert.equal(m.detached.length, 1);
  assert.match(m.detached[0].join(' '), /InternetSetOption/);
});

test('发出去就不管的那种命令：真的会跑；命令不存在也不抛错、不留下没人接的异常', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-detached-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mark = path.join(dir, 'ran');
  systemRunner.runDetached?.(path.join(dir, 'no-such-command'), []);
  systemRunner.runDetached?.(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, 'x')`]);
  for (const end = Date.now() + 10_000; !fs.existsSync(mark) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(mark));
});
