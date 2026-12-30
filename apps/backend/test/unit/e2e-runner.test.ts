import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { e2eCommand, runE2eProcess, windowsDescendants, windowsProcesses, type E2eProcessResult } from '../_e2e-runner.mjs';
import { runQueue } from '../_e2e-queue.mjs';

const FIXTURE = fileURLToPath(new URL('../fixtures/e2e-tree.mjs', import.meta.url));
type ProcessIdentity = { pid: number; ppid: number; created?: string; reportedAt?: number };
type Report = ProcessIdentity & { port?: number; browserPid?: number; title?: string; userAgent?: string; message?: string; missingExecutable?: boolean };

function readReport(dir: string, name: string): Report | null {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Report;
}

function matchesProcess(original: ProcessIdentity, current: ProcessIdentity) {
  return original.pid === current.pid && original.ppid === current.ppid &&
    (original.created === undefined || original.created === current.created) &&
    (original.reportedAt === undefined || Number(current.created) <= original.reportedAt);
}

function fixtureAlive(original: ProcessIdentity): boolean {
  if (!pidAlive(original.pid)) return false;
  if (process.platform !== 'win32') return true;
  return windowsProcesses().some(row => matchesProcess(original, row));
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForReport(dir: string, name: string, timeoutMs: number): Promise<Report | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const report = readReport(dir, name);
    if (report) return report;
    if (readReport(dir, 'browser-error.json')) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function portState(port: number): Promise<'open' | 'closed' | 'timeout'> {
  return await new Promise((resolve) => {
    let done = false;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (state: 'open' | 'closed' | 'timeout') => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(750, () => finish('timeout'));
    socket.once('connect', () => finish('open'));
    socket.once('error', () => finish('closed'));
  });
}

function processTable(root: ProcessIdentity): ProcessIdentity[] {
  if (process.platform === 'win32') {
    const rows = windowsProcesses();
    const current = rows.find((row) => matchesProcess(root, row));
    assert.ok(current && current.ppid === process.pid, '必须确认测试根进程的归属');
    return [current, ...windowsDescendants(current.pid, rows)];
  }
  const result = spawnSync('ps', ['-eo', 'ppid=,pid='], { encoding: 'utf8', shell: false, timeout: 10_000 });
  assert.equal(result.status, 0, `读取进程树快照失败：${result.stderr || result.error || ''}`);
  return String(result.stdout).split(/\r?\n/).map((line) => {
    const fields = line.trim().split(/\s+/).map(Number);
    return fields.length >= 2 && fields.every(Number.isFinite) ? { ppid: fields[0], pid: fields[1] } : null;
  }).filter((entry): entry is { pid: number; ppid: number } => !!entry);
}

function descendantsOf(rootPid: number, table: Array<{ pid: number; ppid: number }>): number[] {
  const byParent = new Map<number, number[]>();
  for (const { pid, ppid } of table) byParent.set(ppid, [...(byParent.get(ppid) || []), pid]);
  const found: number[] = [];
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const pid of byParent.get(parent) || []) {
      if (pid === rootPid || found.includes(pid)) continue;
      found.push(pid);
      queue.push(pid);
    }
  }
  return found;
}

function emergencyClean(dir: string, snapshot: ProcessIdentity[] = []): void {
  const root = readReport(dir, 'root.json');
  const middle = readReport(dir, 'middle.json');
  const http = readReport(dir, 'http.json');
  const browser = readReport(dir, 'browser.json') ?? readReport(dir, 'browser-started.json');
  const browserError = readReport(dir, 'browser-error.json');
  const chainIsMine = !!root && root.ppid === process.pid && !!middle && middle.ppid === root.pid;
  if (chainIsMine && fixtureAlive(root!)) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(root!.pid)], { stdio: 'ignore', shell: false, windowsHide: true });
    } else {
      try { process.kill(-root!.pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  }
  if (!chainIsMine) return;
  const launched = browser?.browserPid
    ? { pid: browser.browserPid, ppid: browser.pid, reportedAt: browser.reportedAt } : null;
  for (const row of [browserError, launched, browser, http, middle, root, ...snapshot]) {
    if (!row || !fixtureAlive(row)) continue;
    try { process.kill(row.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
}

function fixtureCommand(dir: string, leaf: 'http' | 'chromium') {
  return { command: process.execPath, args: [FIXTURE, 'root', dir, leaf] };
}

// 在测试本身的时限内检查全部进程和端口。Windows 可能在进程退出后继续占用
// Chromium 的数据库；只把这类文件的回收放到文件级收尾，最终删不掉仍判失败。
const lockedProfiles = new Set<string>();

after(async () => {
  for (const dir of lockedProfiles) {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (Date.now() >= deadline || !profileLocked(dir, error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
});

function profileLocked(dir: string, error: unknown) {
  if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
  if (!path.basename(dir).startsWith('owlagent-p205-chromium-')) return false;
  const tmp = path.join(dir, 'tmp');
  return fs.existsSync(tmp) && fs.readdirSync(tmp).some(name => name.startsWith('playwright_chromiumdev_profile-'));
}

async function removeTemp(dir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (profileLocked(dir, lastError)) lockedProfiles.add(dir);
  else throw lastError;
}

test('P2-05 Windows 清理补抓首次快照后出现的后代', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows 进程树专用回归');
    return;
  }
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 10, ppid: 1, created: 'root', image: 'C:\\node\\node.exe' };
  const middle = { pid: 20, ppid: 10, created: 'middle', image: 'C:\\node\\node.exe' };
  const late = { pid: 30, ppid: 10, created: 'late', image: 'C:\\node\\node.exe' };
  const snapshots = [[root, middle], [late], [late], []];
  let snapshotIndex = 0;
  const kills: Array<{ pids: number[]; tree: boolean }> = [];
  const result = await _taskkillTreeForTest(10, {
    readProcesses: () => snapshots[Math.min(snapshotIndex++, snapshots.length - 1)],
    killPids: async (pids, tree) => {
      kills.push({ pids, tree });
      return { ok: true, detail: '' };
    },
    cleanupMs: 100,
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(kills, [{ pids: [10], tree: true }, { pids: [30], tree: false }], '首次快照后才出现的后代也必须收掉');
});

test('P2-05 PID 被复用时，不把新进程或它的孩子当作旧任务残留', async () => {
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 4, ppid: 7, created: '121', image: 'node.exe' };
  const child = { pid: 8, ppid: 4, created: '125', image: 'node.exe' };
  const nextRoot = { ...root, ppid: 90, created: '1256' };
  const nextChild = { ...child, pid: 16, created: '1267' };
  const kills: number[][] = [];
  const killPids = async (pids: number[]) => {
    kills.push(pids);
    return { ok: true, detail: '' };
  };
  const stale = await _taskkillTreeForTest(4, { parentPid: 7, readProcesses: () => [nextRoot, nextChild], killPids });
  assert.equal(stale.ok, false);
  assert.deepEqual(kills, []);
  let n = 0;
  const result = await _taskkillTreeForTest(4, {
    parentPid: 7, readProcesses: () => n++ ? [nextRoot, nextChild] : [root, child], killPids,
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(kills, [[4]]);
  const recorded = { pid: 4, ppid: 7, reportedAt: 160 };
  assert.ok(matchesProcess(recorded, root));
  assert.equal(matchesProcess(recorded, { ...root, created: '182' }), false);
  assert.equal(matchesProcess(recorded, { ...root, ppid: 90 }), false);
  assert.equal(matchesProcess(child, { ...child, created: '182' }), false);
});

test('P2-05 隐藏浏览器退出后，补收晚启动的渲染进程，跳过编号复用和旧进程', async () => {
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 10, ppid: 2, created: '200', image: 'node.exe' };
  const shell = { pid: 11, ppid: root.pid, created: '240', image: 'chrome-headless-shell.exe' };
  const late = { pid: 13, ppid: shell.pid, created: '270', image: 'chrome-headless-shell.exe' };
  const older = { ...late, pid: 14, created: '100' };
  const ignored = { ...late, pid: 15, image: 'other.exe' };
  for (const reused of [false, true]) {
    const alarms: number[][] = [];
    const replaced = { ...shell, ppid: 18, created: '250' };
    let reads = 0;
    const result = await _taskkillTreeForTest(root.pid, {
      parentPid: root.ppid,
      readProcesses: () => {
        if (reads++ === 0) return [root, shell, older];
        if (alarms.length > 1) return [older, ignored];
        return reused ? [replaced, late, older, ignored] : [late, older, ignored];
      },
      killPids: async (pids) => { alarms.push(pids); return { ok: true, detail: '' }; },
    });
    assert.equal(result.ok, true, result.detail);
    assert.deepEqual(alarms, reused ? [[root.pid]] : [[root.pid], [late.pid]]);
  }
});

test('P2-05 真实浏览器残留时在清理时限内重试，取进程快照失败不能按未知 PID 杀树', async () => {
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 10, ppid: 1, created: '200', image: 'node.exe' };
  const shell = { pid: 11, ppid: root.pid, created: '240', image: 'headless_shell.exe' };
  const calls: number[][] = [];
  let n = 0;
  const killPids = async (pids: number[]) => { calls.push(pids); return { ok: true, detail: '' }; };
  const fail = await _taskkillTreeForTest(10, { parentPid: 1, readProcesses: () => { throw new Error('快照测试'); }, killPids });
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /快照测试/);
  assert.deepEqual(calls, []);
  const result = await _taskkillTreeForTest(10, {
    parentPid: 1, cleanupMs: 3000, killPids,
    readProcesses: () => n++ === 0 ? [root, shell] : calls.length === 1 ? [shell] : [],
  });
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(calls, [[root.pid], [shell.pid]]);
});

test('P2-05 保留每次快照中短暂出现的浏览器身份，进程退出后不重复终止', async () => {
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 10, ppid: 2, created: '100', image: 'node.exe' };
  const owner = { pid: 12, ppid: 10, created: '120', image: 'node.exe' };
  const shell = { pid: 14, ppid: 12, created: '150', image: 'C:\\playwright\\chrome-headless-shell.exe' };
  const renderer = { ...shell, pid: 16, ppid: 14, created: '180' };
  const old = { ...renderer, pid: 18, created: '110' };
  const snapshots = [[root, owner], [shell], [renderer, old], [old]];
  const kills: number[][] = [];
  const result = await _taskkillTreeForTest(10, {
    parentPid: 2, launchedAt: 104,
    readProcesses: () => snapshots.shift() ?? [],
    pidExited: (pid) => pid === shell.pid,
    killPids: async (pids) => { kills.push(pids); return { ok: true, detail: '' }; },
  });
  // 进程已退出时也必须保留它的身份，末次复核时能找到它启动的渲染进程。
  assert.equal(result.ok, true, result.detail);
  assert.deepEqual(kills, [[root.pid], [renderer.pid]]);
});

test('P2-05 首次终止失败仍要收尾，编号一经复用就不再沿用原父子关系', async () => {
  const { _taskkillTreeForTest } = await import('../_e2e-runner.mjs');
  const root = { pid: 10, ppid: 2, created: '100', image: 'node.exe' };
  const stale = { pid: 12, ppid: 10, created: '120', image: 'node.exe' };
  const reused = { ...stale, ppid: 2, created: '160' };
  const unrelated = { pid: 18, ppid: 12, created: '190', image: 'chrome.exe' };
  const late = { pid: 14, ppid: 10, created: '150', image: 'node.exe' };
  const snapshots = [[root, stale], [reused, late], [unrelated]];
  const kills: number[][] = [];
  const result = await _taskkillTreeForTest(10, {
    parentPid: 2, readProcesses: () => snapshots.shift() ?? [],
    killPids: async (pids, tree) => { kills.push(pids); return { ok: !tree, detail: tree ? '部分终止失败' : '' }; },
  });
  assert.deepEqual(result, { ok: false, detail: '部分终止失败' });
  assert.deepEqual(kills, [[root.pid], [late.pid]]);
  const mismatch = await _taskkillTreeForTest(10, {
    parentPid: 2, launchedAt: 99, readProcesses: () => [root, stale],
    killPids: async () => assert.fail('不能按已复用的根编号终止进程'),
  });
  assert.equal(mismatch.ok, false);
});

test('P2-05 命令形状：当前 Node 直跑 mjs/tsx CLI，无 npx/cmd 外壳', () => {
  const ts = e2eCommand('e2e-videocrawl.test.ts', true);
  assert.equal(ts.command, process.execPath);
  assert.equal(ts.args[0], fileURLToPath(import.meta.resolve('tsx/cli')));
  assert.deepEqual(ts.args.slice(1), ['--test', 'test/e2e-videocrawl.test.ts']);
  const mjs = e2eCommand('e2e-rpa.mjs', true);
  assert.equal(mjs.command, process.execPath);
  assert.deepEqual(mjs.args, ['test/e2e-rpa.mjs']);
  const isolated = e2eCommand('headless-rpa-builder.mjs', false);
  assert.equal(isolated.command, process.execPath);
  assert.deepEqual(isolated.args, ['test/_run-rpa-isolated.mjs', 'headless-rpa-builder.mjs']);
});

test('P2-05 .test.ts 真跑：当前 Node + import.meta.resolve(tsx/cli) 不经 shell 也能执行', async () => {
  let cleanups = 0;
  const command = e2eCommand('fixtures/e2e-command.test.ts', true);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  const result = await runE2eProcess({
    ...command,
    env,
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    timeoutMs: 5_000,
    killTree: async () => { cleanups += 1; return { ok: true, detail: '' }; },
  });
  assert.equal(result.code, 0, result.output);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /P205_TSX_CLI_REAL/);
  assert.equal(cleanups, 0);
});

test('P2-05 正常快速退出：不杀树、原样保留 0 与非零退出码', async () => {
  for (const code of [0, 23]) {
    let cleanups = 0;
    const result = await runE2eProcess({
      command: process.execPath,
      args: ['-e', `process.exit(${code})`],
      timeoutMs: 5_000,
      killTree: async () => { cleanups += 1; return { ok: true, detail: '' }; },
    });
    assert.equal(result.code, code);
    assert.equal(result.timedOut, false);
    assert.equal(result.cleanupError, '');
    assert.equal(cleanups, 0);
  }
});

test('P2-05 清理失败仍失败，并等清理与直接子 close 后才返回', async () => {
  const started = Date.now();
  let cleanups = 0;
  const result = await runE2eProcess({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.exit(0), 250)'],
    timeoutMs: 25,
    killTree: async () => {
      cleanups += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { ok: false, detail: '模拟 taskkill 失败' };
    },
  });
  assert.equal(cleanups, 1);
  assert.ok(Date.now() - started >= 180, '清理失败后也不能越过直接子 close 提前返回');
  assert.equal(result.timedOut, true);
  assert.match(result.cleanupError, /模拟 taskkill 失败/);
  assert.equal(result.code, 0, '原始退出码仍留作诊断；超时/清理失败由独立字段判定');
});

test('P2-05 直接子先 close 也要等清树命令完成，结果只 settle 一次', async () => {
  const started = Date.now();
  let cleanups = 0;
  const result = await runE2eProcess({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => process.exit(0), 40)'],
    timeoutMs: 10,
    killTree: async () => {
      cleanups += 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ok: true, detail: '' };
    },
  });
  assert.equal(cleanups, 1);
  assert.ok(Date.now() - started >= 170, '直接子先 close 时仍须等 taskkill close，不能提前排下一件');
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanupError, '');
  assert.equal(result.code, 0);
});

test('P2-05 spawn error 也只产生一个终态，不触发超时清树', async () => {
  let cleanups = 0;
  const missing = path.join(os.tmpdir(), `owlagent-p205-missing-${process.pid}-${Date.now()}`);
  const result = await runE2eProcess({
    command: missing,
    args: [],
    timeoutMs: 1_000,
    killTree: async () => { cleanups += 1; return { ok: true, detail: '' }; },
  });
  assert.match(String(result.error?.message), /ENOENT/);
  assert.equal(result.timedOut, false);
  assert.equal(cleanups, 0);
});

test('P2-05 真 Node→Node→HTTP 树：超时返回即全死/端口关，第二件开始前已收净', { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p205-http-'));
  try {
    let firstResult: E2eProcessResult | undefined;
    const queued = runQueue({
      parallel: [{ file: 'first' }, { file: 'second' }],
      concurrency: 1,
      runItem: async (item: { file: string }) => {
        if (item.file === 'first') {
          firstResult = await runE2eProcess({ ...fixtureCommand(dir, 'http'), timeoutMs: 2_500 });
          return firstResult;
        }
        const root = readReport(dir, 'root.json');
        const middle = readReport(dir, 'middle.json');
        const http = readReport(dir, 'http.json');
        assert.ok(root && middle && http, '第二件开始前必须已有完整三层树证据');
        assert.deepEqual([root.ppid, middle.ppid, http.ppid], [process.pid, root.pid, middle.pid], 'HTTP 服务必须属于本轮测试启动的完整进程链');
        for (const report of [root, middle, http]) assert.equal(fixtureAlive(report!), false, `第二件开始前 pid ${report!.pid} 必须已死`);
        assert.equal(await portState(http!.port!), 'closed', '第二件开始前 HTTP 端口必须已关闭');
        return { secondStartedClean: true };
      },
    });
    const http = await waitForReport(dir, 'http.json', 1_800);
    assert.ok(http?.port, '真实 HTTP 服务必须在超时前监听回环端口');
    assert.equal(await portState(http.port), 'open', '清理前 HTTP 服务必须真的可连接');
    const results = await queued;
    assert.ok(firstResult);
    assert.equal(firstResult.timedOut, true);
    assert.equal(firstResult.cleanupError, '', firstResult.output);
    assert.deepEqual(results[1], { secondStartedClean: true });
  } finally {
    emergencyClean(dir);
    await removeTemp(dir);
  }
});

test('P2-05 真 Node→Node→Chromium 多层树：真实页面启动后超时，返回即浏览器与后代全死', { timeout: 40_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p205-chromium-'));
  const browserTmp = path.join(dir, 'tmp');
  fs.mkdirSync(browserTmp, { recursive: true });
  const env = { ...process.env, TEMP: browserTmp, TMP: browserTmp, TMPDIR: browserTmp };
  let treeSnapshot: ProcessIdentity[] = [];
  let originalError: unknown;
  try {
    const pending = runE2eProcess({ ...fixtureCommand(dir, 'chromium'), env, timeoutMs: 12_000 });
    const browser = await waitForReport(dir, 'browser.json', 8_000);
    const root = readReport(dir, 'root.json');
    const middle = readReport(dir, 'middle.json');
    if (browser?.browserPid) {
      assert.ok(root && middle);
      const table = processTable(root);
      const descendants = new Set(descendantsOf(root!.pid, table));
      treeSnapshot = table.filter(row => descendants.has(row.pid));
      assert.ok(descendantsOf(browser!.browserPid!, table).length > 0, '真实页面必须产生 Chromium 自己的后代进程，不能只验一个空壳 pid');
      for (const pid of [middle!.pid, browser!.pid, browser!.browserPid!]) assert.ok(descendants.has(pid), `进程树快照必须覆盖 pid ${pid}`);
    }
    const result = await pending;
    const unavailable = readReport(dir, 'browser-error.json');
    if (!browser && unavailable?.missingExecutable && !process.env.OWLAGENT_TEST_CHROME?.trim()) {
      t.skip(`真实 Chromium 未实测（不是以 sleeper 代替）：${unavailable.message}`);
      return;
    }
    assert.ok(browser?.browserPid, `真实 Chromium 必须在超时前启动并写回浏览器 pid：${unavailable?.message || result.output}`);
    assert.equal(browser!.title, 'P2-05 real Chromium', '必须操作真实 Chromium 页面，不能用 sleeper 冒充');
    assert.match(browser!.userAgent || '', /Chrome|Chromium|Edg\//);
    assert.ok(root && middle);
    assert.deepEqual([root.ppid, middle.ppid, browser.ppid], [process.pid, root.pid, middle.pid], '浏览器驱动必须属于本轮测试启动的完整进程链');
    assert.equal(result.timedOut, true);
    assert.equal(result.cleanupError, '', result.output);
    for (const row of [root!, ...treeSnapshot]) {
      assert.equal(fixtureAlive(row), false, '原测试进程必须退出，PID ' + row.pid);
    }
    assert.equal(await portState(browser!.port!), 'closed', '返回后 Chromium DevTools/WebSocket 端口必须关闭');
  } catch (error) {
    originalError = error;
    throw error;
  } finally {
    try {
      emergencyClean(dir, treeSnapshot);
      await removeTemp(dir);
    } catch (error) {
      if (originalError) throw new AggregateError([originalError, error], '浏览器测试与收尾均失败');
      throw error;
    }
  }
});
