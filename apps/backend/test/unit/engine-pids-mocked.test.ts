// T94 · engine-pids 平台回收分支：所有 PID 均为虚构值，外部查询与信号调用全部由 mock 接管。
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  registerEnginePid,
  unregisterEnginePid,
  trackedEnginePids,
  verifyEnginePids,
  reclaimOrphanEngines,
  snapshotOrphanLedger, isEngineCommand, posixOrphanEngines } from '../../src/runtime/engine-pids.js';

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t94-pids-mock-'));
}
type ExecResult = string | Error;
type ExecCall = { cmd: string; args: string[] };
type KillCall = { pid: number; signal: NodeJS.Signals | number | undefined };

async function withMockedProcess(
  opts: {
    platform: 'win32' | 'linux';
    alive: number[];
    sweep: '0' | '1';
    exec: (cmd: string, args: string[]) => ExecResult;
  },
  fn: (state: { execCalls: ExecCall[]; killCalls: KillCall[] }) => void | Promise<void>,
): Promise<void> {
  const realExecFile = cp.execFile;
  const realKill = process.kill;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const prevSweep = process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP;
  const alive = new Set(opts.alive);
  const execCalls: ExecCall[] = [];
  const killCalls: KillCall[] = [];
  Reflect.set(cp, 'execFile', (
    cmd: string,
    args: string[],
    _options: unknown,
    callback: (err: Error | null, stdout: string) => void,
  ) => {
    execCalls.push({ cmd, args });
    const result = opts.exec(cmd, args);
    if (result instanceof Error) callback(result, '');
    else callback(null, result);
  });
  Reflect.set(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    killCalls.push({ pid, signal });
    if ((signal === 0 || signal === undefined) && !alive.has(pid)) {
      const err = new Error(`mock: pid ${pid} 不存在`) as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    }
    return true;
  });
  Object.defineProperty(process, 'platform', { value: opts.platform, configurable: true });
  process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP = opts.sweep;
  syncBuiltinESMExports();
  try {
    await fn({ execCalls, killCalls });
  } finally {
    Reflect.set(cp, 'execFile', realExecFile);
    Reflect.set(process, 'kill', realKill);
    Object.defineProperty(process, 'platform', realPlatform);
    if (prevSweep === undefined) delete process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP;
    else process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP = prevSweep;
    syncBuiltinESMExports();
  }
}

describe('T94·engine-pids 全 mock 平台分支', { concurrency: 1 }, () => {
  test('POSIX：命令行认引擎——解释器与模块名都对才算，带空格的安装目录照认', () => {
    for (const yes of [
      '/usr/bin/python3 -m owlagent_engine.cli chat',
      '/Applications/My Apps/OwlAgent.app/Contents/Resources/runtime/python/bin/python3 -X utf8 -m owlagent_engine.cli',
      'python3.14 -m owlagent_engine',
    ]) assert.equal(isEngineCommand(yes), true, yes);
    for (const no of [
      '/usr/bin/node /tmp/owlagent_engine',
      '/usr/bin/python3 -m unrelated',
      'grep owlagent_engine',
      'tail -f /home/a/python-notes/owlagent_engine.log',
      '',
    ]) assert.equal(isEngineCommand(no), false, no || '（空命令行）');
  });

  test('POSIX：孤儿只认父进程是 1 号或用户级 systemd 的引擎，在跑的一个都不碰', () => {
    const engine = '/opt/owl/runtime/python/bin/python3 -m owlagent_engine.cli chat-serve';
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, command: '/usr/lib/systemd/systemd --user' },
      { pid: 10, ppid: 1, pgid: 10, command: engine },
      { pid: 11, ppid: 900, pgid: 11, command: engine },
      { pid: 12, ppid: 500, pgid: 12, command: engine },
      { pid: 13, ppid: 1, pgid: 13, command: '/usr/bin/python3 -m http.server' },
      { pid: 14, ppid: 1, pgid: 14, command: engine },
    ];
    assert.deepEqual(posixOrphanEngines(rows, new Set([14]), 500), [10, 11], '父进程还在的 12、不是引擎的 13、登记在跑的 14 都不许动');
    assert.deepEqual(posixOrphanEngines(rows, new Set(), 1), [11], '后端自己就是 1 号进程（容器里）时，挂在它名下的是正在跑的活儿');
  });

  test('POSIX：查不到进程表时一个都不认，核对阶段不发杀伤信号', async () => {
    await withMockedProcess(
      { platform: 'linux', alive: [], sweep: '0', exec: () => new Error('不该起外部命令') },
      async ({ execCalls, killCalls }) => {
        assert.deepEqual(await verifyEnginePids([0, -2, 99_999_991, process.pid]), []);
        assert.equal(execCalls.length, 0);
        assert.ok(killCalls.every((c) => c.signal === 0), '核对阶段只许探测存活，不许发杀伤信号');
        assert.ok(!killCalls.some((c) => c.pid === process.pid || c.pid <= 0), '自己和非法进程号绝不进入系统探测');
      },
    );
  });

  test('Windows：坏 JSON 不动手，有效引擎按 taskkill 成败计数并清账', async () => {
    const dir = tmpRoot();
    let queryResult: ExecResult = '{坏 JSON';
    try {
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [5201, 5202, 5203],
          sweep: '0',
          exec: (cmd, args) => {
            if (cmd === 'powershell') return queryResult;
            if (cmd === 'taskkill') return args[3] === '5202' ? new Error('mock: taskkill 拒绝') : 'OK';
            throw new Error(`mock: 意外外部命令 ${cmd}`);
          },
        },
        async ({ execCalls, killCalls }) => {
          assert.deepEqual(await verifyEnginePids([5201]), [], '进程查询 JSON 坏了就一个都不认');
          assert.equal(execCalls.filter((c) => c.cmd === 'taskkill').length, 0, '坏 JSON 后绝不能尝试杀进程');

          queryResult = JSON.stringify([
            { ProcessId: 5201, Name: 'python.exe', CommandLine: 'python -m owlagent_engine' },
            { ProcessId: 5202, Name: 'python3.exe', CommandLine: 'python -m owlagent_engine' },
            { ProcessId: 5203, Name: 'node.exe', CommandLine: 'node owlagent_engine' },
          ]);
          fs.writeFileSync(
            path.join(dir, 'engine-pids.json'),
            JSON.stringify({ pids: [5201, 5202, 5203], at: Date.now() }),
            'utf8',
          );
          assert.equal(await reclaimOrphanEngines(dir), 1, '两个有效引擎里只有 taskkill 成功的那个计数');

          const psCalls = execCalls.filter((c) => c.cmd === 'powershell');
          assert.equal(psCalls.length, 2);
          assert.match(psCalls[1]!.args[3]!, /ProcessId=5201 or ProcessId=5202 or ProcessId=5203/);
          assert.deepEqual(
            execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args),
            [['/T', '/F', '/PID', '5201'], ['/T', '/F', '/PID', '5202']],
            '只杀核对通过的两个引擎，非 Python 进程不碰',
          );
          assert.deepEqual(
            {
              reclaimed: await reclaimOrphanEngines(dir),
              taskkillCalls: execCalls.filter((c) => c.cmd === 'taskkill').length,
            },
            { reclaimed: 0, taskkillCalls: 2 },
            '回收结束即使个别 taskkill 失败也必须清掉旧台账，再次回收不得重复动手',
          );
          assert.ok(killCalls.every((c) => c.signal === 0), 'Windows 回收只走 mock taskkill，不直发 SIGKILL');
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Windows 孤儿扫描：活父跳过、父死孤儿回收，坏 JSON/查询异常均不动手', async () => {
    const dir = tmpRoot();
    let scanResult: ExecResult = JSON.stringify([
      { ProcessId: 6301, ParentProcessId: 9001, Name: 'python.exe', CommandLine: 'python -m owlagent_engine' },
      { ProcessId: 6302, ParentProcessId: 6402, Name: 'python.exe', CommandLine: 'python -m owlagent_engine' },
      { ProcessId: 6303, ParentProcessId: 9003, Name: 'node.exe', CommandLine: 'node owlagent_engine' },
      { ProcessId: 6304, ParentProcessId: 9004, Name: 'python.exe', CommandLine: 'python -m unrelated' },
      { ProcessId: process.pid, ParentProcessId: 9005, Name: 'python.exe', CommandLine: 'python -m owlagent_engine' },
    ]);
    try {
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [6402],
          sweep: '1',
          exec: (cmd) => {
            if (cmd === 'powershell') return scanResult;
            if (cmd === 'taskkill') return 'OK';
            throw new Error(`mock: 意外外部命令 ${cmd}`);
          },
        },
        async ({ execCalls, killCalls }) => {
          assert.equal(await reclaimOrphanEngines(dir), 1, '只回收父进程已不存在的有效引擎孤儿');
          assert.deepEqual(
            execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args[3]),
            ['6301'],
            '活父引擎、非引擎、非 Python 和自己都不能进 taskkill',
          );
          assert.match(execCalls[0]!.args[3]!, /CommandLine LIKE.*owlagent_engine/);
          assert.deepEqual(killCalls.map((c) => [c.pid, c.signal]), [[9001, 0], [6402, 0]], '只探测相关父进程是否活着');

          scanResult = '{坏 JSON';
          assert.equal(await reclaimOrphanEngines(dir), 0, '孤儿扫描结果坏了就跳过本轮');
          scanResult = new Error('mock: CIM 查询失败');
          assert.equal(await reclaimOrphanEngines(dir), 0, '孤儿扫描查询失败也不能影响启动');
          assert.deepEqual(
            execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args[3]),
            ['6301'],
            '后续异常轮次没有多发任何 taskkill',
          );
          scanResult = '[]';
          assert.deepEqual(
            {
              reclaimed: await reclaimOrphanEngines(dir),
              taskkills: execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args[3]),
            },
            { reclaimed: 0, taskkills: ['6301'] },
            '异常轮次也保持台账干净，干净扫描不得从旧台账再多杀一个进程',
          );
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('回收最外层异常兜底：核对与扫描都不能把异常抛给启动链', async () => {
    const dir = tmpRoot();
    try {
      fs.writeFileSync(
        path.join(dir, 'engine-pids.json'),
        JSON.stringify({ pids: [7101], at: Date.now() }),
        'utf8',
      );
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [7101],
          sweep: '1',
          exec: (cmd) => { throw new Error(`不应执行外部命令 ${cmd}`); },
        },
        async ({ execCalls, killCalls }) => {
          const win32Platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
          let killed = -1;
          try {
            Object.defineProperty(process, 'platform', {
              configurable: true,
              get: () => { throw new Error('mock: 平台探测异常'); },
            });
            killed = await reclaimOrphanEngines(dir);
          } finally {
            Object.defineProperty(process, 'platform', win32Platform);
          }
          assert.equal(killed, 0, '核对和兜底扫描都异常时仍正常返回');
          assert.equal(execCalls.length, 0, '平台探测已经异常，不应再落到任何外部命令');
          assert.deepEqual(killCalls, [{ pid: 7101, signal: 0 }]);
          process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP = '0';
          assert.deepEqual(
            { reclaimed: await reclaimOrphanEngines(dir), execCalls: execCalls.length },
            { reclaimed: 0, execCalls: 0 },
            '核对异常之后仍执行清账，再次回收不得查询或 kill 旧 pid',
          );
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('坏台账 JSON：原样留证后按无记录清账，绝不据此查杀', async () => {
    const dir = tmpRoot();
    const broken = '{"pids":[7101,';
    const ledger = path.join(dir, 'engine-pids.json');
    const copyCalls: Array<{ source: string; destination: string }> = [];
    const realCopyFile = fs.copyFileSync;
    Reflect.set(fs, 'copyFileSync', (source: string, destination: string) => {
      copyCalls.push({ source, destination });
      return realCopyFile(source, destination);
    });
    try {
      fs.writeFileSync(ledger, broken, 'utf8');
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [7101],
          sweep: '0',
          exec: (cmd) => { throw new Error(`坏账后不应执行外部命令 ${cmd}`); },
        },
        async ({ execCalls, killCalls }) => {
          assert.equal(await reclaimOrphanEngines(dir), 0);
          assert.deepEqual(execCalls, [], '坏台账不能触发 ps/PowerShell/taskkill');
          assert.deepEqual(killCalls, [], '坏台账里的 pid 连存活探测都不能做');
          assert.deepEqual(
            { reclaimed: await reclaimOrphanEngines(dir), execCalls: execCalls.length, killCalls: killCalls.length },
            { reclaimed: 0, execCalls: 0, killCalls: 0 },
            '坏台账留证后写成干净的当前台账，再次回收不得重读旧 pid',
          );
          const backups = fs.readdirSync(dir).filter((name) => name.startsWith('engine-pids.json.corrupt-'));
          assert.equal(backups.length, 1, '损坏原文必须留证，不能无声覆盖');
          assert.deepEqual(
            copyCalls,
            [{ source: ledger, destination: path.join(dir, backups[0]!) }],
            '留证必须真实调用逐字节复制，来源是损坏原件、去向是唯一的 .corrupt 备份',
          );
        },
      );
    } finally {
      Reflect.set(fs, 'copyFileSync', realCopyFile);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('数据根解析抛错：登记/注销仍维护内存台账且绝不抛给调用方', () => {
    const pid = 810123;
    const prev = process.env.OWLAGENT_APP_DATA;
    const realResolve = path.resolve;
    process.env.OWLAGENT_APP_DATA = 'mock-data-root';
    Reflect.set(path, 'resolve', () => { throw new Error('mock: 数据根解析失败'); });
    syncBuiltinESMExports();
    try {
      assert.doesNotThrow(() => registerEnginePid(pid));
      assert.ok(trackedEnginePids().includes(pid), '落盘路径算不出时内存真值仍登记');
      assert.doesNotThrow(() => unregisterEnginePid(pid));
      assert.ok(!trackedEnginePids().includes(pid), '同一路径失败下也能注销内存真值');
    } finally {
      try { unregisterEnginePid(pid); } finally {
        Reflect.set(path, 'resolve', realResolve);
        syncBuiltinESMExports();
        if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
        else process.env.OWLAGENT_APP_DATA = prev;
      }
    }
  });

  // 2026-11-24 端到端门禁实录：回收从「一启动就做」挪到「10 秒后做」之后，启动后 10 秒内发起的那一轮对话，
  // 引擎被自己的后端当成「上次遗留」杀掉（台账与本进程在跑的子进程是同一份文件，一登记新子进程就被改写）。
  test('延后回收：启动时先读下的旧台账照收，本进程自己在跑的子进程一个不碰（含号被自己占用的）', async () => {
    const dir = tmpRoot();
    const prev = process.env.OWLAGENT_APP_DATA;
    process.env.OWLAGENT_APP_DATA = dir;
    const ledger = path.join(dir, 'engine-pids.json');
    const mine = [8301, 8202];
    // 「下一条命启动时读台账会读到什么」：换一份全新的模块实例去读（它的「自己在跑的」是空的），走的就是启动时那条路。
    const nextBootSees = async (): Promise<number[]> => {
      const fresh = (await import(`../../src/runtime/engine-pids.js?boot=${Math.random()}`)) as { snapshotOrphanLedger(root?: string): number[] };
      return fresh.snapshotOrphanLedger(dir).sort((x, y) => x - y);
    };
    try {
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [8201, 8202, 8301],
          sweep: '0',
          exec: (cmd) => {
            if (cmd === 'powershell') {
              return JSON.stringify([8201, 8202, 8301].map((pid) => ({ ProcessId: pid, Name: 'python.exe', CommandLine: 'python -m owlagent_engine.cli chat' })));
            }
            return 'OK';
          },
        },
        async ({ execCalls }) => {
          // 上一条命留下两个引擎
          fs.writeFileSync(ledger, JSON.stringify({ pids: [8201, 8202], at: Date.now() }), 'utf8');
          const atBoot = snapshotOrphanLedger(dir);
          assert.deepEqual(atBoot, [8201, 8202], '启动那一刻读到的是上一条命的台账');
          // 这 10 秒里用户已经发起对话：本进程起了自己的引擎（其中一个恰好拿到了旧台账里的号）
          for (const pid of mine) registerEnginePid(pid);
          assert.deepEqual(await nextBootSees(), [8202, 8301], '台账此刻已被改写成本进程在跑的——这时才去读台账，读到的就是自己的子进程');

          assert.equal(await reclaimOrphanEngines(dir, atBoot), 1, '只回收真正遗留的那一个');
          assert.deepEqual(
            execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args[3]),
            ['8201'],
            '自己在跑的子进程（含占了旧号的 8202）绝不许杀',
          );
          assert.deepEqual(await nextBootSees(), [8202, 8301], '回收完台账里仍是本进程在跑的那几个（万一这条命也被强杀，下一条命才收得到它们）');

          // 没给启动快照（现读台账）也一样：读到的全是自己的，一个不碰
          const before = execCalls.filter((c) => c.cmd === 'taskkill').length;
          assert.equal(await reclaimOrphanEngines(dir), 0);
          assert.equal(execCalls.filter((c) => c.cmd === 'taskkill').length, before, '现读到自己的子进程也不许动手');
        },
      );
    } finally {
      for (const pid of mine) unregisterEnginePid(pid);
      if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
      else process.env.OWLAGENT_APP_DATA = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('延后回收：等核对的那一会儿，号被本进程新起的子进程占了 → 核对回来也不杀', async () => {
    const dir = tmpRoot();
    const prev = process.env.OWLAGENT_APP_DATA;
    process.env.OWLAGENT_APP_DATA = dir;
    try {
      await withMockedProcess(
        {
          platform: 'win32',
          alive: [8401, 8402],
          sweep: '0',
          exec: (cmd) => {
            if (cmd === 'powershell') {
              registerEnginePid(8402); // 核对在跑的这一会儿，本进程起了新引擎，系统把 8402 这个号给了它
              return JSON.stringify([8401, 8402].map((pid) => ({ ProcessId: pid, Name: 'python.exe', CommandLine: 'python -m owlagent_engine.cli chat' })));
            }
            return 'OK';
          },
        },
        async ({ execCalls }) => {
          assert.equal(await reclaimOrphanEngines(dir, [8401, 8402]), 1);
          assert.deepEqual(execCalls.filter((c) => c.cmd === 'taskkill').map((c) => c.args[3]), ['8401'], '核对回来再筛一遍：8402 已是自己的，不碰');
        },
      );
    } finally {
      unregisterEnginePid(8402);
      if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
      else process.env.OWLAGENT_APP_DATA = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
