#!/usr/bin/env node
// macOS / Linux 启动链真机验收（对应 Windows 的 test-windows-native.ps1）。
// 真起监督器和后端，数据目录、主目录、端口全部隔离，不碰本机正在用的那一份。
// 用法：node scripts/test-posix-native.mjs [--list] [--only 关键字] [--app <安装包里的 app 目录>]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

function usage(reason) {
  console.error(reason);
  console.error('用法：node scripts/test-posix-native.mjs [--list] [--only 关键字] [--app 安装包里的app目录]');
  process.exit(2);
}
const options = (() => {
  try {
    return parseArgs({ options: { list: { type: 'boolean' }, app: { type: 'string' }, only: { type: 'string' } } }).values;
  } catch (e) { usage(e.message); }
})();
for (const key of ['only', 'app']) if (options[key] !== undefined && !options[key].trim()) usage('--' + key + ' 需要填写内容。');
const ROOT = path.resolve(options.app || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const LAUNCHER = path.join(ROOT, 'scripts', 'posix-launcher.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
async function until(check, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await check(); if (v) return v; }
  assert.fail(`等了 ${ms / 1000} 秒仍未出现：${what}`);
}

// 启动器能收到健康响应时，看护进程有时还在登记。只使用本场景已就位的看护进程。
function waitForNanny(s) {
  return until(() => {
    const pid = readJson(path.join(s.data, 'nanny.lock'))?.pid;
    return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid &&
      pid !== s.guard()?.pid && pid !== s.lock()?.pid && alive(pid) && pid;
  }, 5000, '看护进程上岗');
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

/** 每个场景一套全新的主目录和端口。路径故意带空格、中文和括号。 */
async function sandbox() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'owl 启动 (验收) '));
  const port = await freePort();
  const install = path.join(home, '安装 目录');
  let installed;
  const createInstall = () => {
    fs.mkdirSync(install, { mode: 0o700 });
    installed = fs.lstatSync(install, { bigint: true });
    return install;
  };
  const data = path.join(home, '.owlagent', 'app');
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR || '/tmp', OWLAGENT_PORT: String(port), OWLAGENT_APP_DATA: data, OWLAGENT_AGENT_DATA: path.join(home, '.owlagent', 'agent'), OWL_NANNY_INTERVAL_MS: '1000', OWL_NANNY_RESPAWN_GAP_MS: '1500' };
  const run = (...args) => { const r = spawnSync(process.execPath, [LAUNCHER, ...args], { env, encoding: 'utf8', timeout: 110_000 }); return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() }; };
  let foreground;
  const front = (file, args) => (foreground = spawn(file, args, { env, stdio: 'ignore', detached: true }));
  const guard = () => readJson(path.join(data, 'backend-guard.json'));
  const lock = () => readJson(path.join(data, 'supervisor.lock'));
  // 像正式启动器一样用独立本地连接，避免首次加载 fetch 的开销和旧进程的连接池干扰判断。
  // 单次 1500ms 包括接通、完整收包和解析。只认本端口直接返回的 200 和 OwlAgent 身份。
  const healthy = async () => {
    const start = performance.now();
    try {
      const res = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/health', agent: false,
          signal: AbortSignal.timeout(1500) }, resolve).on('error', reject);
      });
      if (res.statusCode !== 200) { res.destroy(); return false; }
      let json = '', size = 0;
      res.setEncoding('utf8');
      for await (const part of res) {
        if ((size += Buffer.byteLength(part)) > 1_048_576) return false;
        json += part;
      }
      const body = JSON.parse(json);
      return res.complete && body?.product === 'OwlAgent' && body.alive === true && performance.now() - start < 1500;
    } catch { return false; }
  };
  const start = () => { const r = run('start', '--background'); assert.equal(r.code, 0, r.out); return { backend: guard().pid, supervisor: lock().pid }; };
  /** 只看本场景独有目录里的档案。先结束看护，免得它在清理过程中把其余进程又拉起来。 */
  const pids = () => [readJson(path.join(data, 'nanny.lock'))?.pid, lock()?.pid, guard()?.pid]
    .filter((p) => Number.isSafeInteger(p) && p > 1 && p !== process.pid && alive(p));
  const cleanup = async (failed) => {
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'backend.stop'), 'stop');
    // 前台启动或后台重拉时超时，后端可能还没写守卫档案。两种启动都为监督器新建独立进程组。
    // 只用本场景自己拉起的前台进程，或本场景独有目录里的监督器锁；组长已退出时不再按组号发信号。
    if (failed) {
      const group = foreground ? (foreground.exitCode === null && foreground.signalCode === null && foreground.pid) : lock()?.pid;
      if (Number.isSafeInteger(group) && group > 1 && group !== process.pid && alive(group)) {
        try { process.kill(-group, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      }
    }
    // 失败时可能正有进程在路上，尚未写出档案。如果立即删掉停止标记，迟到的看护会重新启动整套后台。
    const quietMs = failed ? 5000 : 500;
    let quietSince = 0;
    await until(() => {
      const live = pids();
      if (live.length) {
        quietSince = 0;
        for (const pid of live) try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      } else quietSince ||= Date.now();
      return quietSince && Date.now() - quietSince >= quietMs;
    }, 20_000, '清理验收进程');
    // 监督器可能已经派生，尚未登记。保留本场景的停止标记，迟到的监督器和看护才能看到它。
    if (failed) {
      console.error(`     已保留失败场景的临时目录和停止标记（${path.basename(home)}）。`);
      // 换版测试会复制整套程序。只清理本次创建的目录，路径已换成链接或其他目录时不动。
      const current = installed && fs.lstatSync(install, { bigint: true, throwIfNoEntry: false });
      if (current?.isDirectory() && current.dev === installed.dev && current.ino === installed.ino && fs.realpathSync(install) === install) {
        fs.rmSync(install, { recursive: true, force: true, maxRetries: 5 });
      }
      return;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  };
  return { home, port, data, env, createInstall, run, front, guard, lock, healthy, start, pids, cleanup, log: () => fs.readFileSync(path.join(data, 'logs', 'supervisor.log'), 'utf8') };
}

test('启动 → 重复启动不重启 → 停止 → 重复停止，结束后没有残留进程', async (s) => {
  const first = s.start();
  assert.ok(await s.healthy());
  const again = s.run('start', '--background');
  assert.equal(again.code, 0);
  assert.equal(s.guard().pid, first.backend, '已在运行就不该换进程');
  const nanny = await waitForNanny(s);
  assert.equal(s.run('stop').code, 0);
  assert.equal(await s.healthy(), false);
  await until(() => ![first.backend, first.supervisor, nanny].some(alive), 8000, '三个进程全部退出');
  const twice = s.run('stop');
  assert.equal(twice.code, 0, twice.out);
  assert.match(twice.out, /没有在运行/);
});

test('后端被强杀 → 监督器留下现场并拉起新的', async (s) => {
  const { backend, supervisor } = s.start();
  process.kill(backend, 'SIGKILL');
  await until(() => s.guard()?.pid && s.guard().pid !== backend && s.healthy(), 20_000, '新后端就绪');
  assert.equal(s.lock().pid, supervisor, '监督器不该换');
  const exit = readJson(path.join(s.data, 'diagnostics', 'last-exit.json'));
  assert.equal(exit.code, 137, '被 SIGKILL 结束要记成 128+9，不能是 null');
  assert.equal(exit.signal, 'SIGKILL');
  const health = await (await fetch(`http://127.0.0.1:${s.port}/api/health`)).json();
  assert.ok(health.lastAbnormalExit, '网页要能提示上次异常退出');
});

test('监督器被强杀 → 看护拉回，新监督器接管原后端，不重复拉起', async (s) => {
  const { backend, supervisor } = s.start();
  await waitForNanny(s);
  process.kill(supervisor, 'SIGKILL');
  const next = await until(() => { const p = s.lock()?.pid; return p && p !== supervisor && alive(p) && p; }, 15_000, '新监督器');
  await until(() => /接管仍在运行的后端/.test(s.log()), 5000, '接管日志');
  assert.equal(s.guard().pid, backend, '后端还是原来那个');
  assert.ok(await s.healthy());
  assert.match(s.log(), /由看护进程拉回/);
  assert.equal(s.run('stop').code, 0);
  await until(() => !alive(backend) && !alive(next), 8000, '接管后的停止同样干净');
  assert.equal(fs.existsSync(path.join(s.data, 'diagnostics', 'last-exit.json')), false, '正常停止不能记成异常退出');
});

test('端口被别的程序占用 → 说清是谁，不结束它，也不启动', async (s) => {
  const other = spawn(process.execPath, ['-e', `require('net').createServer().listen(${s.port},'127.0.0.1',()=>console.log('up'))`], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => other.stdout.once('data', r));
    const r = s.run('start', '--background');
    assert.equal(r.code, 1);
    assert.match(r.out, new RegExp(`占用[\\s\\S]*|进程号 ${other.pid}`));
    assert.match(r.out, new RegExp(String(other.pid)));
    assert.ok(alive(other.pid));
    assert.equal(s.run('stop').code, 0, '自己没在运行时，停止不该因为别人占着端口而报失败');
    assert.ok(alive(other.pid));
  } finally { other.kill('SIGKILL'); }
});

// 等实例自己写过一拍，再用和心跳相同的锁发布冲突档案，避免覆盖正在提交的心跳。
// 只在构造现场时持锁。实际停止和之后的健康检查均已解锁，后台照常工作。
async function injectGuardConflict(s, file, record, change) {
  const { tryInstanceLock } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'instance-lock.mjs')).href);
  const beat = s.guard()?.heartbeatAt;
  assert.ok(Number.isFinite(beat), '未读到后台心跳');
  await until(() => s.guard()?.heartbeatAt > beat, 20_000, '同一后台更新守卫心跳');
  return until(() => {
    const unlock = tryInstanceLock(file);
    if (!unlock) return false;
    try {
      const next = s.guard();
      assert.ok(next?.pid === record.pid && next.token === record.token && next.startedAt === record.startedAt
        && next.heartbeatAt > beat && alive(record.pid), '注入前后台身份或心跳改变');
      change(next);
      const content = JSON.stringify(next);
      const tmp = file + '.test-' + process.pid;
      fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
      try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
      return content;
    } finally { unlock(); }
  }, 5000, '取得守卫写锁');
}

for (const [what, change] of [
  ['映像', (g) => { g.image = '/usr/bin/false'; }],
  ['入口', (g) => { g.entry = '/tmp/other/index.js'; }],
  ['创建时间', (g) => { g.processCreatedAt -= 3_600_000; if (g.startMark) g.startMark = `${g.startMark}0`; }],
  ['令牌', (g) => { g.token = 'bad'; }],
]) test(`守卫档案的${what}对不上 → 停止必须拒绝，后端照常运行`, async (s) => {
  const { backend, supervisor } = s.start();
  const nanny = await waitForNanny(s);
  const file = path.join(s.data, 'backend-guard.json');
  const record = s.guard();
  // 让监督器先走，免得它按停止旗标正常收尾，测不出「核验不过就不动手」。
  assert.equal(record?.pid, backend, '守卫必须仍属于本次启动的后台');
  assert.equal(s.lock()?.pid, supervisor, '监督器必须仍是本次启动的进程');
  process.kill(nanny, 'SIGKILL');
  await until(() => !alive(nanny), 5000, '看护进程已经退出');
  assert.equal(s.lock()?.pid, supervisor, '看护退出期间监督器不能换人');
  process.kill(supervisor, 'SIGKILL');
  await until(() => !alive(supervisor), 5000, '监督器已经退出');
  const unassisted = () => ![s.lock()?.pid, readJson(path.join(s.data, 'nanny.lock'))?.pid]
    .some((p) => Number.isSafeInteger(p) && p > 1 && alive(p));
  const written = await injectGuardConflict(s, file, record, change);
  const intact = () => fs.readFileSync(file, 'utf8') === written;
  assert.ok(unassisted() && intact(), '停止前要保持无监督器、无看护、守卫冲突仍在');
  const r = s.run('stop');
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /没有结束任何进程/);
  assert.ok(alive(backend), '核验不过，绝不能结束它');
  assert.equal(fs.existsSync(path.join(s.data, 'backend.stop')), false, '没停成就不能留下停止标记，否则开机自启不再管它');
  const expected = { 映像: /image-mismatch/, 入口: /entry-mismatch/, 创建时间: /process-start-mismatch/, 令牌: /token-invalid/ };
  assert.match(r.out, expected[what]);
  assert.ok(unassisted() && intact(), '停止核验期间不能重建看护或改写冲突档案');
  assert.ok(await s.healthy(), '原后端仍应答健康检查');
  assert.ok(alive(backend) && s.guard()?.pid === backend && intact(), '应答后仍是原后端与原冲突档案');
  process.kill(backend, 'SIGKILL');
});

test('守卫档案的映像对不上、监督器还在 → 由监督器来停，重启照样成功', async (s) => {
  const old = s.start();
  const record = s.guard();
  assert.equal(record?.pid, old.backend);
  const file = path.join(s.data, 'backend-guard.json');
  const written = await injectGuardConflict(s, file, record, (g) => { g.image = '/usr/bin/false'; });
  assert.equal(fs.readFileSync(file, 'utf8'), written);
  assert.ok(alive(old.supervisor) && s.lock()?.pid === old.supervisor, '重启前监督器仍在');
  const r = s.run('restart', '--background');
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([alive(old.backend), alive(old.supervisor)], [false, false]);
  assert.ok(await s.healthy());
});

test('监督器收到 SIGTERM（关机、服务停止）→ 后端先收尾再退，不留孤儿', async (s) => {
  const { backend, supervisor } = s.start();
  process.kill(supervisor, 'SIGTERM');
  await until(() => !alive(backend) && !alive(supervisor), 15_000, '两个都退出');
});

test('冷启动头几百毫秒就停止 → 没有残留', async (s) => {
  fs.mkdirSync(s.data, { recursive: true });
  spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'supervisor.mjs')], { env: { ...s.env, OWLAGENT_LAUNCHER: 'script' }, stdio: 'ignore' });
  await until(() => s.lock()?.pid, 5000, '监督器上岗');
  const supervisor = s.lock().pid;
  const r = s.run('stop');
  assert.equal(r.code, 0, r.out);
  await sleep(500);
  assert.equal(alive(supervisor), false);
  assert.equal(await s.healthy(), false);
});

test('点过停止后，自启和看护都不许把它拉回来；用户再启动才恢复', async (s) => {
  s.start();
  assert.equal(s.run('stop').code, 0);
  const r = s.run('start', '--background', '--auto');
  assert.equal(r.code, 0);
  assert.match(r.out, /保持停止/);
  assert.equal(await s.healthy(), false);
  s.start();
  assert.ok(await s.healthy());
});

test('前台运行时按 Ctrl+C → 全部退出，过了看护周期也没有自己又起来', async (s) => {
  const child = s.front(process.execPath, [LAUNCHER, 'run']);
  await until(() => s.healthy(), 30_000, '前台运行就绪');
  const backend = s.guard().pid;
  process.kill(-child.pid, 'SIGINT'); // 终端把 Ctrl+C 发给整个前台进程组
  await until(() => !alive(backend) && (child.exitCode !== null || child.signalCode), 30_000, '监督器和后端都退出');
  await sleep(4_000); // 这里的看护周期是 1 秒
  assert.equal(await s.healthy(), false);
  assert.deepEqual(s.pids(), []);
  assert.equal(fs.existsSync(path.join(s.data, 'nanny.lock')), false, '前台运行不该留下独立的看护进程');
});

test('同一个端口上已经有另一份 OwlAgent → 说清楚，不当成自己启动成功，也不影响那一份', async (s) => {
  const { backend } = s.start();
  const data = path.join(s.home, '第二份', 'app');
  const env = { ...s.env, OWLAGENT_APP_DATA: data, OWLAGENT_AGENT_DATA: path.join(s.home, '第二份', 'agent') };
  const second = (...args) => { const r = spawnSync(process.execPath, [LAUNCHER, ...args], { env, encoding: 'utf8', timeout: 110_000 }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
  const r = second('start', '--background');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, new RegExp(`另一份正在运行的 OwlAgent（进程号 ${backend}）`));
  assert.equal(fs.existsSync(path.join(data, 'supervisor.lock')), false);
  assert.ok(alive(backend) && await s.healthy());
});

test('重启后换了新进程，且不记成异常', async (s) => {
  const { backend } = s.start();
  const r = s.run('restart', '--background');
  assert.equal(r.code, 0, r.out);
  assert.notEqual(s.guard().pid, backend);
  assert.equal(readJson(path.join(s.data, 'diagnostics', 'last-exit.json')), null);
});

// —— 没停就换了程序文件 ——
const PROGRAM = ['app', 'runtime'];
/** 摆一份安装目录：脚本、编译产物和 node 是实实在在的副本，其余的不会改，用链接。 */
function lay(root, builtAt) {
  const app = path.join(root, 'app');
  for (const rel of ['scripts', 'apps/backend/dist']) fs.cpSync(path.join(ROOT, rel), path.join(app, rel), { recursive: true });
  for (const dir of ['', 'apps', 'apps/backend']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) if (!fs.existsSync(path.join(app, dir, name))) fs.symlinkSync(path.join(ROOT, dir, name), path.join(app, dir, name));
  }
  fs.mkdirSync(path.join(root, 'runtime/node/bin'), { recursive: true });
  fs.copyFileSync(process.execPath, path.join(root, 'runtime/node/bin/node'), fs.constants.COPYFILE_FICLONE);
  fs.writeFileSync(path.join(app, 'apps/backend/dist/build-info.json'), JSON.stringify({ commit: 'test', builtAt }));
}
/** 旧版放在主目录里跑起来，front 为真就在前台运行。replace(clear) 换上新版，clear 决定旧文件怎么处理。 */
async function oldVersion(s, front = false) {
  const root = s.createInstall();
  const command = (...args) => [path.join(root, 'runtime/node/bin/node'), [path.join(root, 'app/scripts/posix-launcher.mjs'), ...args]];
  const run = (...args) => { const r = spawnSync(...command(...args), { env: s.env, encoding: 'utf8', timeout: 110_000 }); return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() }; };
  lay(root, '2026-01-01T00:00:00.000Z');
  const child = front ? s.front(...command('run')) : null;
  if (!child) { const r = run('start', '--background'); assert.equal(r.code, 0, r.out); }
  await until(() => s.healthy(), 30_000, '旧版就绪');
  // 每次新开连接：fetch 会留着连接下次用，换新版之后那一头已经不在了。
  const version = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/api/version', agent: false }, async (res) => resolve(JSON.parse((await res.toArray()).join('')).buildAt)).on('error', reject);
  });
  assert.equal(await version(), '2026-01-01T00:00:00.000Z');
  return { root, run, version, child, replace: (clear) => { for (const name of PROGRAM) clear(path.join(root, name)); lay(root, '2026-02-02T00:00:00.000Z'); } };
}

for (const [how, clear] of [
  ['删掉再放新的', (file) => fs.rmSync(file, { recursive: true })],
  ['挪走再放新的', (file) => fs.renameSync(file, `${file}.old`)],
]) test(`后台在跑时把程序目录${how} → 再打开就换到新版，旧的全部退出`, async (s) => {
  const old = await oldVersion(s);
  const pids = s.pids();
  old.replace(clear);
  const r = old.run('start', '--background');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /程序已经换成新版[\s\S]*已启动/);
  assert.equal(await old.version(), '2026-02-02T00:00:00.000Z');
  assert.deepEqual(pids.filter(alive), [], '旧的后端、监督器和看护都要退出');
});

test('前台运行时换了程序 → start 只提示，前台那一份照常运行', async (s) => {
  const old = await oldVersion(s, true);
  const { pid } = s.guard();
  try {
    old.replace((file) => fs.rmSync(file, { recursive: true }));
    const r = old.run('start', '--background');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /在前台运行[\s\S]*在那边重启/);
    await sleep(6_000); // 监督器每 5 秒看一次停止标记
    assert.deepEqual([old.child.exitCode, s.guard().pid, await s.healthy()], [null, pid, true]);
  } finally {
    process.kill(-old.child.pid, 'SIGINT');
    await until(() => !s.pids().length, 30_000, '前台那一份退出');
  }
});

const selected = options.only ? cases.filter(({ name }) => name.includes(options.only)) : cases;
if (!selected.length) usage(`没有匹配的场景：${options.only}。可用 --list 查看场景名。`);
if (options.list) { console.log(selected.map(({ name }) => name).join('\n')); process.exit(0); }
if (process.platform === 'win32') { console.log('SKIP 这是 macOS / Linux 的验收，Windows 请跑 npm run test:windows-native'); process.exit(0); }
if (!fs.existsSync(LAUNCHER)) usage('找不到启动器：' + LAUNCHER);
let failed = 0;
for (const { name, fn } of selected) {
  const s = await sandbox();
  const t0 = Date.now();
  let complete = false;
  try {
    await fn(s);
    complete = true;
    await s.cleanup(false);
    console.log(`PASS ${name}（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(err?.message || err).split('\n').join('\n     ')}`);
    try { console.log(s.log().split('\n').slice(-12).map((l) => `     | ${l}`).join('\n')); } catch { /* 还没有日志 */ }
  } finally {
    if (!complete) await s.cleanup(true);
  }
}
const scope = options.only ? '选中的场景' : '启动链真机验收';
console.log(failed ? `\n✖ ${scope}有 ${failed}/${selected.length} 项未通过` : `\n✓ ${scope}全部通过（${selected.length} 项）`);
process.exit(failed ? 1 : 0);
