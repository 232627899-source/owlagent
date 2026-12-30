// macOS / Linux 启动器（scripts/posix-launcher.mjs）的判断：系统服务安装不许另起一套；端口被别人占着不当成自己；磁盘写不进也能停。
// 摆一个假的安装目录：脚本是真的，监督器和后端是几行的替身。只动临时目录，只结束自己起的进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { prepareRuntime, putRuntime, SCRIPTS } from './_posix-launcher-fixture.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { startMark } = await import(new URL('../../../../scripts/process-mark.mjs', import.meta.url).href);
const { readJournal, swapIn } = await import(new URL('../../../../scripts/posix-upgrade.mjs', import.meta.url).href);
const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const posix = { skip: process.platform === 'win32' ? '只用于 macOS / Linux' : false };
test.before(() => prepareRuntime({ service: true, guarded: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('启动链验收只列出选中的场景，参数漏填、写错或没有匹配时要以非零退出', () => {
  const runner = path.join(REPO, 'scripts', 'test-posix-native.mjs');
  // 指向不存在的安装目录，验收脚本即使误跑也触及不到当前安装。
  const run = (...args) => spawnSync(process.execPath, [runner, '--app', path.join(REPO, '__missing_app__'), ...args],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  const selection = run('--list', '--only', '后端被强杀');
  assert.equal(selection.status, 0, selection.stderr);
  assert.match(selection.stdout.trim(), /^后端被强杀[^\n]*$/);
  for (const args of [['--only', '不存在的验收项目'], ['--only'], ['--only', ' '], ['--onyl', '后端被强杀'], ['--app']]) {
    const result = run(...args);
    assert.equal(result.status, 2, JSON.stringify(args) + ' ' + result.stderr);
    assert.doesNotMatch(result.stdout, /通过|PASS/);
    assert.match(result.stderr, /用法|没有匹配/);
  }
});

// 用真实 status 入口和临时锁，模拟 macOS 的 ps 与 lsof 结果。只读状态，不探测端口、不发信号。
test('macOS 的进程命令行里，安装路径中的 node 和空格不能截断映像路径或误认其他进程', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mac-state-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = path.join(home, '中文 安装', 'OwlAgent.app/Contents/Resources/app');
  const scripts = path.join(app, 'scripts');
  const runtime = path.join(app, 'apps/backend/dist/runtime');
  const data = path.join(home, '数据');
  for (const dir of [scripts, runtime, data]) fs.mkdirSync(dir, { recursive: true });
  for (const file of SCRIPTS) fs.copyFileSync(path.join(REPO, 'scripts', file), path.join(scripts, file));
  const launcher = path.join(scripts, 'posix-launcher.mjs');
  const entry = path.join(scripts, 'supervisor.mjs');
  const mock = path.join(home, 'darwin.mjs');
  fs.writeFileSync(mock, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
  fs.writeFileSync(path.join(scripts, 'launcher-state.mjs'), "console.log('STARTING 0 0');\n");
  fs.writeFileSync(path.join(runtime, 'posix-process.js'),
    "export const posixProcessIdentity = (pid) => pid === 45678 ? JSON.parse(process.env.OWL_TEST_IDENTITY) : null;\n");
  const node = '/Applications/node 项目/OwlAgent.app/Contents/Resources/runtime/node/bin/node';
  const alias = node.replace('node 项目', 'nodejs 测试');
  for (const [why, image, command, ok, age = 0] of [
    ['含空格和中文', node, node + ' ' + entry, true],
    ['引号和参数', alias, '"' + alias + '" --require hook.cjs "' + entry + '"', true],
    ['旧心跳', node, node + ' ' + entry, false, 120_000],
    ['别的脚本带了入口参数', node, node + ' other.mjs ' + entry, false],
    ['测试命令', node, node + ' --test ' + entry, false],
    ['其他安装', node, node + ' /other/scripts/supervisor.mjs', false],
    ['映像不是 Node', '/bin/sh', node + ' ' + entry, false],
    ['另一个 Node 映像', '/opt/other/node', node + ' ' + entry, false],
    ['没有映像', '', node + ' ' + entry, false],
  ]) {
    const lock = { pid: 45678, port: 34127, heartbeatAt: Date.now() - age };
    fs.writeFileSync(path.join(data, 'supervisor.lock'), JSON.stringify(lock));
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, launcher, 'status', '--json'], {
      cwd: home, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: {
        HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, PATH: path.dirname(process.execPath),
        OWLAGENT_APP_DATA: data, OWLAGENT_AUTOSTART_DRYRUN: '1', OWLAGENT_WER_DUMPS: '0',
        OWL_TEST_IDENTITY: JSON.stringify({ image, commandLine: command + ' --launcher task' }),
      },
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const status = JSON.parse(result.stdout);
    assert.deepEqual([status.supervisor.alive, status.port], ok ? [true, lock.port] : [false, 8787], why);
  }
});

/** 只在检查子进程是否启动时读它写出的实际环境。文件写坏了不能当作没有启动。 */
function supervisorEnv(scene) {
  const file = path.join(scene.base, 'supervisor-env.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/** supervisor：替身监督器的代码。跑起来先记下收到的环境，再执行这段。 */
function install(t, { supervisor = '', guarded = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-launcher-')));
  const root = path.join(base, '安装 目录');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  // 系统服务单元的位置是写死的，换成临时目录里的，绝不看这台机器的 /etc。
  putRuntime(put, { guarded, unit: path.join(base, 'owlagent.service') });
  put('app/scripts/supervisor.mjs', `import fs from 'node:fs';\nimport { spawn } from 'node:child_process';\nfs.mkdirSync(process.env.OWLAGENT_APP_DATA, { recursive: true });\nfs.writeFileSync(${JSON.stringify(path.join(base, 'supervisor-env.json'))}, JSON.stringify({ ...process.env, pid: process.pid }));\n${supervisor}\n`);
  if (guarded) fs.copyFileSync(path.join(REPO, 'scripts/instance-lock.mjs'), path.join(root, 'app/scripts/instance-lock.mjs'));
  else put('app/apps/backend/dist/runtime/process-guard.js', "export class ProcessGuard { verifyStopTarget() { return { ok: false, reason: 'no-guard-file' }; } }\n");
  put('app/apps/backend/dist/runtime/engine-pids.js', 'export const snapshotOrphanLedger = () => null; export const reclaimOrphanEngines = async () => 0;\n');
  put('app/apps/backend/dist/index.js', '// 由测试里的监督器启动后台替身。\n');
  put('app/apps/frontend/dist/index.html', '<!doctype html><title>OwlAgent</title>');
  fs.mkdirSync(path.join(root, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(root, 'runtime/node/bin/node'));
  const data = path.join(root, 'data/app');
  const kids = [];
  t.after(() => {
    for (const kid of kids) kid.kill('SIGKILL');
    try { fs.chmodSync(data, 0o700); } catch { /* 没建过 */ }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:OWLAGENT_|OWL_|DISPLAY|WAYLAND|container$|KUBERNETES_)/.test(k)));
  const start = (file, args, env = {}) => { const kid = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...args], { env: { ...clean, HOME: base, NODE_OPTIONS: '--disable-warning=ExperimentalWarning', ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); kids.push(kid); return kid; };
  const run = async (args, env) => {
    const kid = start(path.join(root, 'app/scripts/posix-launcher.mjs'), args, env);
    let out = '';
    for (const s of [kid.stdout, kid.stderr]) s.setEncoding('utf8').on('data', (part) => { out += part; });
    const [code] = await once(kid, 'close');
    return { code, out: out.trim() };
  };
  return { base, root, data, run, start };
}

/** 端口上有一份 OwlAgent 在应答（由本测试进程监听）。 */
async function answering(t, health = { product: 'OwlAgent', alive: true, ready: true }) {
  const server = http.createServer((q, r) => r.end(JSON.stringify(health))).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const close = () => { server.closeAllConnections(); server.close(); };
  t.after(close);
  return { port: String(server.address().port), close };
}
/** 现在没有人用的端口。 */
async function freePort() {
  const server = http.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return String(port);
}
/** 替身监督器：起一个会应答的后端。own＝在守卫档案里记下自己，启动器才认它是这一份。 */
const serving = (own) => `spawn(process.execPath, ['-e', ${JSON.stringify(`
    const s = require('http').createServer((q, r) => r.end(JSON.stringify({ product: 'OwlAgent', alive: true })));
    s.listen(Number(process.env.OWLAGENT_PORT), '127.0.0.1', () => { ${own ? "require('fs').writeFileSync(process.env.OWLAGENT_APP_DATA + '/backend-guard.json', JSON.stringify({ pid: process.pid }));" : ''} });
    setTimeout(() => process.exit(0), 20000);`)}], { detached: true, stdio: 'ignore' }).unref();`;

/** Linux 上也核对 macOS 的 ps 格式：路径里有空格，参数没有引号，也没有逐项的 argv。 */
function simulatePs(s) {
  const dir = path.join(s.root, 'app/apps/backend/dist/runtime');
  fs.renameSync(path.join(dir, 'posix-process.js'), path.join(dir, 'real.js'));
  fs.writeFileSync(path.join(dir, 'posix-process.js'), `
    export * from './real.js';
    import { posixProcessIdentity as identify } from './real.js';
    export function posixProcessIdentity(pid) {
      const p = identify(pid);
      if (!p?.argv) return p;
      const commandLine = ['/Applications/Owl Agent/runtime/bin/node', '--require', 'hook.cjs', ...p.argv.slice(1)].join(' ');
      return { ...p, commandLine, argv: undefined };
    }`);
}

for (const [kind, asArg, flat] of [
  ['其他目录下的同名脚本', false, false],
  ['把看护路径作为参数的别的脚本', true, false],
  ['把看护路径作为参数的别的脚本（模拟 macOS 的 ps）', true, true],
]) test(`残留的看护锁指向${kind}时，不报告本安装的看护存活，也不给它们发信号`, posix, async (t) => {
  const s = install(t);
  if (flat) simulatePs(s);
  fs.mkdirSync(s.data, { recursive: true });
  const others = [];
  for (const [name, lock] of [['supervisor.mjs', 'supervisor.lock'], ['nanny-main.js', 'nanny.lock']]) {
    const script = path.join(s.base, name);
    fs.writeFileSync(script, "setInterval(() => {}, 1000); console.log('up');\n");
    const entry = path.join(s.root, name === 'supervisor.mjs' ? 'app/scripts' : 'app/apps/backend/dist/core', name);
    const child = s.start(script, asArg ? [entry] : []);
    await once(child.stdout, 'data');
    fs.writeFileSync(path.join(s.data, lock), JSON.stringify({ pid: child.pid, heartbeatAt: Date.now() }));
    others.push(child);
  }
  const env = { OWLAGENT_PORT: await freePort() };
  const status = JSON.parse((await s.run(['status', '--json'], env)).out);
  const result = await s.run(['stop'], env);
  assert.equal(result.code, 0, result.out);
  for (const child of others) assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
  assert.equal(status.supervisor.alive, false);
});

test('守卫档案缺失且实际端口已经改过，不能误报后台没在运行或向它发信号', posix, async (t) => {
  const s = install(t);
  const entry = path.join(s.root, 'app/apps/backend/dist/index.js');
  fs.writeFileSync(entry, "require('http').createServer((q, r) => r.end('{}')).listen(0, '127.0.0.1', () => console.log('up'));\n");
  const child = s.start(entry, []);
  await once(child.stdout, 'data');
  const r = await s.run(['stop'], { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /没有结束任何进程/);
  assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
  assert.equal(fs.existsSync(path.join(s.data, 'backend.stop')), false);
});

test('云服务器安装：启动、停止、重启、自启、前台运行一律不动手，告诉用户改用 owlagentctl', posix, async (t) => {
  const s = install(t);
  fs.writeFileSync(path.join(s.root, 'owlagent-server-install'), '');
  for (const [args, hint] of [
    [['start'], 'sudo owlagentctl start'], [[], 'sudo owlagentctl start'], [['stop'], 'sudo owlagentctl stop'], [['restart'], 'sudo owlagentctl restart'],
    [['open'], 'owlagentctl status'], [['status'], 'owlagentctl status'], [['logs'], 'owlagentctl logs'], [['run'], 'sudo owlagentctl start'],
    [['autostart', 'on'], 'systemd'], [['autostart', 'off'], 'systemd'],
  ]) {
    const r = await s.run(args);
    assert.equal(r.code, 2, `${args} ${r.out}`);
    assert.ok(r.out.includes(hint), `${args}：${r.out}`);
  }
  assert.equal(supervisorEnv(s), null, '监督器一次都不许起');
  assert.equal(fs.existsSync(path.join(s.root, 'data')), false, '数据目录里一个文件都不许留');
});

test('systemd 拉起、但设置里没有公开模式：以 78 退出，不会变成不用登录的本机模式；有公开模式才放行', posix, async (t) => {
  const s = install(t);
  fs.writeFileSync(path.join(s.root, 'owlagent-server-install'), '');
  for (const mode of [{}, { OWLAGENT_PUBLIC_MODE: '0' }]) {
    const r = await s.run(['run'], { OWLAGENT_LAUNCHER: 'systemd', ...mode });
    assert.equal(r.code, 78, r.out);
    assert.match(r.out, /OWLAGENT_PUBLIC_MODE=1/);
    assert.equal(supervisorEnv(s), null);
  }
  const ok = await s.run(['run'], { OWLAGENT_LAUNCHER: 'systemd', OWLAGENT_PUBLIC_MODE: '1' });
  assert.equal(ok.code, 0, ok.out);
  assert.equal(supervisorEnv(s).OWLAGENT_LAUNCHER, 'systemd');
});

test('前台运行不另起独立的看护进程；明确要求时可以改回去', posix, async (t) => {
  const s = install(t);
  assert.equal((await s.run(['run'])).code, 0);
  assert.equal(supervisorEnv(s).OWLAGENT_NO_NANNY, '1', '否则按 Ctrl+C 之后，看护会在后台把整套又拉起来');
  await s.run(['run'], { OWLAGENT_NO_NANNY: '0' });
  assert.equal(supervisorEnv(s).OWLAGENT_NO_NANNY, '0');
});

test('重启之前检查新入口，文件缺失不通知正在运行的后台退出，也不认工作目录里的首页', posix, async (t) => {
  const s = install(t);
  const env = { OWLAGENT_PORT: await freePort() };
  fs.unlinkSync(path.join(s.root, 'app/apps/frontend/dist/index.html'));
  const flag = path.join(s.data, 'backend.stop');
  for (const part of ['网页入口', '后端入口']) {
    if (part === '后端入口') fs.unlinkSync(path.join(s.root, 'app/apps/backend/dist/index.js'));
    const r = await s.run(['restart', '--background'], env);
    assert.equal(r.code, 3, r.out);
    assert.ok(r.out.includes(part), r.out);
    assert.equal(fs.existsSync(flag), false);
    assert.equal(supervisorEnv(s), null);
  }
});

test('只有 alive 的其他服务即使碰巧重用了旧进程号，也不会被认成 OwlAgent', posix, async (t) => {
  const s = install(t);
  const { port } = await answering(t, { product: 'Other', alive: true, ready: true });
  fs.mkdirSync(s.data, { recursive: true });
  fs.writeFileSync(path.join(s.data, 'backend-guard.json'), JSON.stringify({ pid: process.pid }));
  const r = await s.run(['status', '--json'], { OWLAGENT_PORT: port });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(r.out).state, 'COLD');
  assert.equal(JSON.parse(r.out).ready, false);
});

test('监督器明确因配置错误停止重试后，启动器如实交代并提前返回', posix, async (t) => {
  const s = install(t, {
    supervisor: "fs.writeFileSync(process.env.OWLAGENT_APP_DATA + '/supervisor-hold.json', JSON.stringify({ kind: 'fatal-config', at: Date.now() }));",
  });
  const r = await s.run(['start', '--background'], { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /配置有误.*停止自动重启.*backend-boot\.out/);
});

test('端口上应答的是另一份 OwlAgent：不说已启动，也不打开别人的页面', posix, async (t) => {
  const s = install(t);
  const { port } = await answering(t);
  const other = await s.run(['start', '--no-open'], { OWLAGENT_PORT: port });
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, new RegExp(`端口 ${port} 被另一份正在运行的 OwlAgent（进程号 ${process.pid}）占用`));
  assert.equal(supervisorEnv(s), null, '起了也抢不到端口');
  const status = JSON.parse((await s.run(['status', '--json'], { OWLAGENT_PORT: port })).out);
  assert.equal(status.state, 'COLD');
  assert.match(status.portOwner, /另一份/);
  assert.equal((await s.run(['stop'], { OWLAGENT_PORT: port })).code, 0, '别人占着端口，与自己停没停无关');

  // 守卫档案里记的就是正在监听的进程：这才是自己这一份。
  fs.rmSync(path.join(s.data, 'backend.stop'));
  fs.writeFileSync(path.join(s.data, 'backend-guard.json'), JSON.stringify({ pid: process.pid }));
  const mine = await s.run(['start', '--no-open'], { OWLAGENT_PORT: port });
  assert.deepEqual([mine.code, mine.out], [0, 'OwlAgent 已在运行。']);
});

test('冷启动途中端口被另一份抢走：等到的应答不算自己启动成功', posix, async (t) => {
  const stolen = install(t, { supervisor: serving(false) });
  const r = await stolen.run(['start', '--no-open'], { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /被另一份正在运行的 OwlAgent/);
  const own = install(t, { supervisor: serving(true) });
  const ok = await own.run(['start', '--no-open'], { OWLAGENT_PORT: await freePort() });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /已启动/);
});

for (const flat of [false, true]) test('停止标记写不进去：照样停得下来，并说明自启可能会再拉起' + (flat ? '（模拟 macOS 的 ps）' : ''), { skip: posix.skip || (process.getuid() === 0 && '管理员不受目录权限限制') }, async (t) => {
  const s = install(t);
  if (flat) simulatePs(s);
  fs.mkdirSync(s.data, { recursive: true });
  // 替身放在本安装的真实入口，和上面「另一处同名脚本」的反例区分开来。
  const loop = "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); console.log('up');\n";
  const kids = [];
  for (const [name, lock] of [['app/scripts/supervisor.mjs', 'supervisor.lock'], ['app/apps/backend/dist/core/nanny-main.js', 'nanny.lock']]) {
    const file = path.join(s.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, loop);
    const kid = s.start(file, []);
    await once(kid.stdout, 'data');
    fs.writeFileSync(path.join(s.data, lock), JSON.stringify({ pid: kid.pid }));
    kids.push(kid);
  }
  fs.chmodSync(s.data, 0o500);
  const port = '1'; // 没有人在听
  const r = await s.run(['stop'], { OWLAGENT_PORT: port });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /没能记下停止标记/);
  for (const kid of kids) { if (kid.exitCode === null) await Promise.race([once(kid, 'exit'), sleep(2000)]); assert.equal(kid.exitCode, 0, '没有标记可看，监督器和看护都要直接请它退'); }

  fs.chmodSync(s.data, 0o700);
  const fine = await s.run(['stop'], { OWLAGENT_PORT: port });
  assert.equal(fine.code, 0);
  assert.doesNotMatch(fine.out, /没能记下/);
  assert.equal(fs.existsSync(path.join(s.data, 'backend.stop')), true);
});

test('用户自己写了从 owlagent.sh run 启动的服务单元、没有安装标记：各条命令照常能用，不叫人去用不存在的 owlagentctl', posix, async (t) => {
  const s = install(t);
  fs.writeFileSync(path.join(s.base, 'owlagent.service'), `[Service]\nExecStart=${s.root}/owlagent.sh run\n`);
  for (const args of [['run'], ['stop'], ['status']]) {
    const r = await s.run(args, { OWLAGENT_PORT: '1' });
    assert.equal(r.code, 0, `${args}：${r.out}`);
    assert.doesNotMatch(r.out, /owlagentctl/);
  }
  assert.ok(supervisorEnv(s), 'run 要真的把监督器起起来');
  if (process.getuid() === 0) return;
  const upgrade = await s.run(['upgrade', '/没有/这个包.tar.gz']);
  assert.equal(upgrade.code, 2, '升级要停和启系统服务，得用管理员身份');
  assert.ok(upgrade.out.includes(`sudo "${s.root}/owlagent.sh" upgrade`), upgrade.out);
});

test('自己正在停止时再启动：说清楚在等什么，不说成「另一份」，也不让用户换端口；卡住了的说法不一样', posix, async (t) => {
  const s = install(t);
  const { port } = await answering(t);
  fs.mkdirSync(s.data, { recursive: true });
  fs.writeFileSync(path.join(s.data, 'backend-guard.json'), JSON.stringify({ pid: process.pid }));
  fs.writeFileSync(path.join(s.data, 'backend.stop'), 'stop');
  const r = await s.run(['start', '--no-open'], { OWLAGENT_PORT: port });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /正在停止[\s\S]*owlagent\.sh restart/);
  assert.doesNotMatch(r.out, /另一份|换一个端口|占用/);
  assert.equal(fs.existsSync(path.join(s.data, 'backend.stop')), true, '停止标记被删的话，后台写完任务又会被拉起来');
  assert.equal(supervisorEnv(s), null);
  const status = JSON.parse((await s.run(['status', '--json'], { OWLAGENT_PORT: port })).out);
  assert.deepEqual([status.state, status.stopping, status.portOwner], ['COLD', true, undefined]);
  assert.match((await s.run(['status'], { OWLAGENT_PORT: port })).out, /正在停止/);

  // 没有停止标记、后台却不应答了：是卡住，不是正在停止。
  const stuck = await answering(t, {});
  fs.rmSync(path.join(s.data, 'backend.stop'));
  const hung = await s.run(['start', '--no-open'], { OWLAGENT_PORT: stuck.port });
  assert.equal(hung.code, 1, hung.out);
  assert.match(hung.out, /没有响应[\s\S]*owlagent\.sh restart/);
  assert.doesNotMatch(hung.out, /正在停止|另一份|换一个端口/);
});

/** 上次升级断电留下的样子：做升级的进程早就不在了，记着升级前是什么样。 */
function interrupted(s, record) {
  const work = path.join(s.root, '.owlagent-upgrade');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'pid'), JSON.stringify({ pid: 1, mark: '上次开机的标记', ...record }));
  return work;
}

test('升级停下 OwlAgent 之后断了电：重启后自启收走升级写的停止标记，照常启动；升级前就是人工停止的保持停止', posix, async (t) => {
  const auto = ['start', '--background', '--auto'];
  const flagged = (s) => fs.existsSync(path.join(s.data, 'backend.stop'));
  const stoppedBy = (s) => { fs.mkdirSync(s.data, { recursive: true }); fs.writeFileSync(path.join(s.data, 'backend.stop'), 'stop'); };

  const s = install(t, { supervisor: serving(true) });
  stoppedBy(s);
  const work = interrupted(s, { wasRunning: true, flagged: false });
  const r = await s.run(auto, { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已启动/);
  assert.deepEqual([flagged(s), fs.existsSync(work)], [false, false], '记录用过就收走，以后用户自己停止的不能再被它清掉');

  for (const [title, setup] of [
    ['用户自己停止的，没有升级过', (one) => stoppedBy(one)],
    ['升级前就是人工停止的', (one) => { stoppedBy(one); interrupted(one, { wasRunning: false, flagged: true }); }],
    ['升级前是人工停止的，断在换好以后的试启动里，标记已经被删', (one) => interrupted(one, { wasRunning: false, flagged: true })],
    ['升级正在进行', (one) => { stoppedBy(one); interrupted(one, { pid: process.pid, mark: startMark(process.pid), wasRunning: true, flagged: false }); }],
  ]) {
    const one = install(t, { supervisor: serving(true) });
    setup(one);
    const kept = await one.run(auto, { OWLAGENT_PORT: await freePort() });
    assert.equal(kept.code, 0, `${title}：${kept.out}`);
    assert.match(kept.out, /保持停止/, title);
    assert.deepEqual([flagged(one), supervisorEnv(one)], [true, null], title);
    assert.equal(fs.existsSync(path.join(one.root, '.owlagent-upgrade')), title === '升级正在进行', title);
  }
});

test('升级半路断过电、OwlAgent 又在运行时用户点了停止：以后自启不能拿旧记录把停止撤销掉', posix, async (t) => {
  const s = install(t, { supervisor: serving(true), guarded: true });
  fs.mkdirSync(s.data, { recursive: true });
  // 只能停临时安装里独立启动的子进程。由它自己登记身份、核对关停令牌、退出时释放守卫。
  const entry = path.join(s.root, 'app/apps/backend/dist/index.js');
  fs.writeFileSync(entry, `import http from 'node:http';
    import { ProcessGuard } from './runtime/process-guard.js';
    const port = Number(process.env.OWLAGENT_PORT);
    const guard = new ProcessGuard(process.env.OWLAGENT_APP_DATA, { port });
    if (!guard.acquire()) process.exit(78);
    process.once('exit', () => guard.release());
    setTimeout(() => process.exit(78), 90_000).unref();
    const server = http.createServer((q, r) => {
      if (q.url === '/api/health') return r.end(JSON.stringify({ product: 'OwlAgent', alive: true, ready: true }));
      if (q.url !== '/api/chat/system/shutdown' || q.method !== 'POST' || !guard.verifyToken(q.headers['x-guard-token'])) {
        r.writeHead(403).end();
        return;
      }
      q.resume();
      r.end(JSON.stringify({ ok: true, running: 0 }), () => server.close(() => process.exit(0)));
    });
    server.listen(port, '127.0.0.1', () => console.log('ready'));
  `);
  const env = { OWLAGENT_PORT: await freePort() };
  const backend = s.start(entry, [], { ...env, OWLAGENT_APP_DATA: s.data, OWLAGENT_LOG_LEVEL: 'error' });
  const closed = once(backend, 'close');
  let stderr = '';
  backend.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const banner = await Promise.race([once(backend.stdout, 'data').then(([chunk]) => String(chunk).trim()), closed.then(() => '')]);
  assert.equal(banner, 'ready', stderr);
  const guard = path.join(s.data, 'backend-guard.json');
  assert.ok(fs.existsSync(guard));
  interrupted(s, { wasRunning: true, flagged: false });
  const stopped = await s.run(['stop'], env);
  assert.equal(stopped.code, 0, stopped.out);
  assert.deepEqual(await closed, [0, null], stderr);
  assert.equal(fs.existsSync(guard), false);
  assert.ok(fs.existsSync(path.join(s.data, 'backend.stop')));
  const r = await s.run(['start', '--background', '--auto'], { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /保持停止/);
  assert.ok(fs.existsSync(path.join(s.data, 'backend.stop')));
  assert.equal(supervisorEnv(s), null);
});

test('断在 app 已换、runtime 还没挪：自启直接起启动器也先换回旧版，再由旧版启动，不让新旧混着跑', posix, async (t) => {
  const s = install(t, { supervisor: serving(true) });
  const mixed = () => fs.existsSync(path.join(s.root, 'app/只有新版才有'));
  const work = interrupted(s, { wasRunning: true, flagged: false });
  const fresh = path.join(work, 'new');
  for (const name of ['app', 'runtime']) fs.cpSync(path.join(s.root, name), path.join(fresh, name), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(fresh, 'app/只有新版才有'), '');
  const { renameSync } = fs;
  const dead = () => { throw new Error('断电'); };
  try {
    assert.throws(() => swapIn(s.root, fresh, { rename: (from, to) => { if (from === path.join(s.root, 'runtime')) { fs.renameSync = dead; dead(); } renameSync(from, to); } }));
  } finally { fs.renameSync = renameSync; }
  assert.deepEqual([mixed(), readJournal(s.root).phase], [true, 'swapping'], '两边的文件都在，只看缺不缺是看不出来的');
  fs.mkdirSync(s.data, { recursive: true });
  fs.writeFileSync(path.join(s.data, 'backend.stop'), 'stop');

  const r = await s.run(['start', '--background', '--auto'], { OWLAGENT_PORT: await freePort() });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已经恢复成升级前的程序[\s\S]*已启动/);
  assert.equal(mixed(), false);
  assert.deepEqual(fs.readdirSync(s.root).sort(), ['app', 'data', 'runtime']);
});

test('容器里用管理员身份运行、数据目录归别的账号：照旧能启动，只提醒一句；不在容器里仍然拒绝', { skip: posix.skip || (process.getuid() === 0 && '要摆出「数据归别的账号」，得用普通账号跑') }, async (t) => {
  const s = install(t);
  const asRoot = path.join(s.base, 'as-root.mjs');
  fs.writeFileSync(asRoot, 'process.getuid = () => 0;\n');
  const run = (env, args = ['run']) => { fs.rmSync(path.join(s.base, 'supervisor-env.json'), { force: true }); return s.run(args, { NODE_OPTIONS: `--disable-warning=ExperimentalWarning --import ${pathToFileURL(asRoot).href}`, ...env }); };
  const marked = ['/.dockerenv', '/run/.containerenv'].some((file) => fs.existsSync(file));
  if (!marked) { // 测试自己就跑在容器里时，摆不出「不在容器里」
    const refused = await run({});
    assert.equal(refused.code, 78, refused.out);
    assert.match(refused.out, /属于另一个账号[\s\S]*OWLAGENT_ALLOW_ROOT=1/);
    assert.equal(supervisorEnv(s), null);
  }
  for (const env of [{ container: 'podman' }, { KUBERNETES_SERVICE_HOST: '10.0.0.1' }]) {
    const ok = await run(env);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /提醒：正在容器里用管理员身份运行/);
    assert.ok(supervisorEnv(s));
  }
  const told = await run({ OWLAGENT_ALLOW_ROOT: '1' });
  assert.equal(told.code, 0, told.out);
  assert.doesNotMatch(told.out, /提醒/);
  fs.writeFileSync(path.join(s.root, 'owlagent-server-install'), '');
  const server = await run({ container: 'podman', OWLAGENT_ALLOW_ROOT: '1', OWLAGENT_LAUNCHER: 'systemd', OWLAGENT_PUBLIC_MODE: '1' });
  assert.equal(server.code, 78, '云服务器安装这一档，容器和开关都放不开');
  assert.equal(supervisorEnv(s), null);
});
