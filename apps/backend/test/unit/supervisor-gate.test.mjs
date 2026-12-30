// 监督器（scripts/supervisor.mjs）启动前的两道关：安装不对就不往下走；停拉记号还作数就让开，并在日志里留一行。
// 摆一个假的程序目录真起监督器，后端是空文件；带着停止标记，过了关也会马上自己退出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const posix = { skip: process.platform === 'win32' && '只用于 macOS / Linux' };
const { startMark } = await import(new URL('../../../../scripts/process-mark.mjs', import.meta.url).href);
const { swapIn } = await import(new URL('../../../../scripts/posix-upgrade.mjs', import.meta.url).href);

function supervisorLog(data) {
  try { return fs.readFileSync(path.join(data, 'logs/supervisor.log'), 'utf8'); } catch { return ''; }
}

function scene(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sup-gate-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true }); fs.writeFileSync(path.join(base, rel), text); };
  fs.mkdirSync(path.join(base, 'app/scripts'), { recursive: true });
  for (const name of ['supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) {
    fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(base, 'app/scripts', name));
  }
  put('app/apps/backend/dist/index.js', '// 测试用后端入口。\n');
  // 只用 node 自带模块，直接用源码，不必先编译。
  put('app/apps/backend/dist/runtime/install-guard.js', `export * from ${JSON.stringify(new URL('../../src/runtime/install-guard.ts', import.meta.url).href)};\n`);
  const data = path.join(base, 'data');
  const hold = path.join(data, 'supervisor-hold.json');
  const run = (launcher, env = {}) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:OWLAGENT_|OWL_|container$|KUBERNETES_)/.test(k)));
    const r = spawnSync(process.execPath, [path.join(base, 'app/scripts/supervisor.mjs'), '--launcher', launcher], {
      encoding: 'utf8', timeout: 30_000, windowsHide: true,
      env: { ...clean, HOME: base, USERPROFILE: base, NODE_OPTIONS: '--disable-warning=ExperimentalWarning', OWLAGENT_APP_DATA: data, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_WER_DUMPS: '0', ...env },
    });
    return { code: r.status, err: r.stderr };
  };
  return { base, data, hold, run, put };
}

test('没有编译入口时直接报错，停止标记、停拉记录和日志不被重启循环改写', (t) => {
  for (const packaged of [false, true]) {
    const s = scene(t);
    if (packaged) s.put(process.platform === 'win32' ? 'runtime/node/node.exe' : 'runtime/node/bin/node', 'node');
    fs.unlinkSync(path.join(s.base, 'app/apps/backend/dist/index.js'));
    s.put('data/supervisor-hold.json', '{"kind":"fatal-config","at":1}');
    const stamp = () => {
      const { ino, size, mtimeNs } = fs.statSync(s.hold, { bigint: true });
      return { ino, size, mtimeNs };
    };
    const before = stamp();
    const r = s.run('script');
    assert.equal(r.code, 78, r.err);
    assert.match(r.err, packaged ? /重新安装/ : /npm (?:run )?build/);
    assert.deepEqual(stamp(), before);
    for (const file of ['supervisor.lock', 'logs/backend-boot.out', 'diagnostics']) {
      assert.equal(fs.existsSync(path.join(s.data, file)), false, file);
    }
  }
});

test('云服务器安装没有公开模式：监督器以 78 退出，数据目录里什么都不写', { skip: process.platform === 'win32' && '只用于 macOS / Linux' }, (t) => {
  const s = scene(t);
  s.put('owlagent-server-install', '');
  const r = s.run('task');
  assert.equal(r.code, 78, r.err);
  assert.match(r.err, /公开模式/);
  assert.equal(fs.existsSync(s.data), false, '这时写下的日志归错了账号，服务账号以后会写不进去');
});

test('连崩留下的记号：半小时内自动拉起要让开并记一行日志，过了半小时放行', (t) => {
  const s = scene(t);
  const mark = (ageMs) => { s.put('data/backend.stop', ''); fs.writeFileSync(s.hold, JSON.stringify({ kind: 'fail-fast', code: 3221226505, at: Date.now() - ageMs })); };
  mark(1000);
  assert.equal(s.run('task').code, 0);
  assert.match(supervisorLog(s.data), /由计划任务拉起，被停拉记号拦下（fail-fast，写于 \d{4}-/, '只退出不留字，事后查不出为什么没启动');
  assert.doesNotMatch(supervisorLog(s.data), /supervisor start/);
  assert.equal(fs.existsSync(s.hold), true, '自动拉起不能把记号清掉');

  mark(31 * 60_000);
  assert.equal(s.run('task').code, 0);
  assert.match(supervisorLog(s.data), /supervisor start/, '不能因为一次短暂的连崩就一直停着');
  assert.equal(fs.existsSync(s.hold), false);
});

test('用户自己启动：不管有没有记号都放行', (t) => {
  const s = scene(t);
  s.put('data/backend.stop', '');
  fs.writeFileSync(s.hold, JSON.stringify({ kind: 'fatal-config', code: 78, at: Date.now() }));
  assert.equal(s.run('script').code, 0);
  assert.match(supervisorLog(s.data), /supervisor start/);
});

/** 摆成安装版的样子：后端跑起来就留下字条，再自己写下停止标记，监督器随后退出。 */
function installed(t) {
  const s = scene(t);
  for (const name of ['posix-upgrade.mjs', 'process-mark.mjs', 'package-manifest.mjs', 'launcher-state.mjs']) s.put(`app/scripts/${name}`, fs.readFileSync(path.join(REPO, 'scripts', name)));
  s.put('app/apps/backend/dist/runtime/posix-process.js', `export * from ${JSON.stringify(new URL('../../src/runtime/posix-process.ts', import.meta.url).href)};\n`);
  s.put('app/apps/backend/dist/index.js', "const fs = require('node:fs'); const data = process.env.OWLAGENT_APP_DATA; fs.writeFileSync(data + '/跑过', ''); fs.writeFileSync(data + '/backend.stop', '');\n");
  fs.mkdirSync(path.join(s.base, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(s.base, 'runtime/node/bin/node'));
  const work = path.join(s.base, '.owlagent-upgrade');
  const interrupted = (record) => s.put('.owlagent-upgrade/pid', JSON.stringify({ pid: 1, mark: '上次开机的标记', wasRunning: true, flagged: false, ...record }));
  return { ...s, work, interrupted, ran: () => fs.existsSync(path.join(s.data, '跑过')) };
}

test('用户服务直接起监督器：升级留下的停止标记收走再启动；用户自己停止的、升级还在进行的都不动', posix, (t) => {
  const s = installed(t);
  s.put('data/backend.stop', '');
  assert.equal(s.run('task', { OWLAGENT_PORT: '1' }).code, 0);
  assert.equal(s.ran(), false, '用户自己停止的，保持停止');

  s.interrupted({ pid: process.pid, mark: startMark(process.pid) });
  assert.equal(s.run('task', { OWLAGENT_PORT: '1' }).code, 0);
  assert.deepEqual([s.ran(), fs.existsSync(s.work)], [false, true], '升级正在进行，不能抢着启动');

  s.interrupted({});
  assert.equal(s.run('task', { OWLAGENT_PORT: '1' }).code, 0);
  assert.deepEqual([s.ran(), fs.existsSync(s.work)], [true, false]);
});

test('用户服务直接起监督器：程序没换完就先换回旧版并退出，由系统服务用旧版重新拉起，绝不混着跑', posix, (t) => {
  const s = installed(t);
  s.interrupted({});
  const fresh = path.join(s.work, 'new');
  for (const name of ['app', 'runtime']) fs.cpSync(path.join(s.base, name), path.join(fresh, name), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(fresh, 'app/只有新版才有'), '');
  const mixed = () => fs.existsSync(path.join(s.base, 'app/只有新版才有'));
  const { renameSync } = fs;
  const dead = () => { throw new Error('断电'); };
  try {
    assert.throws(() => swapIn(s.base, fresh, { rename: (from, to) => { if (from === path.join(s.base, 'runtime')) { fs.renameSync = dead; dead(); } renameSync(from, to); } }));
  } finally { fs.renameSync = renameSync; }
  assert.equal(mixed(), true, '两边的文件都在，但 app 是新的、runtime 是旧的');
  s.put('data/backend.stop', '');

  assert.equal(s.run('task', { OWLAGENT_PORT: '1' }).code, 1, '失败退出，Restart=on-failure 才会再拉起');
  assert.equal(s.ran(), false, '这时手里的监督器还是新版');
  assert.equal(mixed(), false);
  assert.equal(s.run('task', { OWLAGENT_PORT: '1' }).code, 0);
  assert.equal(s.ran(), true);
});

test('监督器和启动器对容器的结论一样：容器里管理员身份放行，不在容器里以 78 退出', { skip: posix.skip || (process.getuid() === 0 && '要摆出「数据归别的账号」，得用普通账号跑') }, (t) => {
  const s = scene(t);
  s.put('as-root.mjs', 'process.getuid = () => 0;\n');
  s.put('data/backend.stop', '');
  const env = { NODE_OPTIONS: `--disable-warning=ExperimentalWarning --import ${pathToFileURL(path.join(s.base, 'as-root.mjs')).href}` };
  if (!['/.dockerenv', '/run/.containerenv'].some((file) => fs.existsSync(file))) assert.equal(s.run('script', env).code, 78);
  assert.equal(s.run('script', { ...env, container: 'podman' }).code, 0);
  assert.match(supervisorLog(s.data), /supervisor start/);
});
