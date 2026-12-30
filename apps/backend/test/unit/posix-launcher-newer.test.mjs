// 没退出 OwlAgent 就把程序文件换成新版（Mac 上直接拖进去替换）：再打开时要换到新版，不能一直跑旧的。
// 启动器和它用到的脚本原样复制进假的安装目录，后端是几行的替身。前几条连监督器和身份核对也用替身，最后一条用真的。
// 只动临时目录，只结束自己起的进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { prepareRuntime, putRuntime, SCRIPTS } from './_posix-launcher-fixture.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const posix = { skip: process.platform === 'win32' ? '只用于 macOS / Linux' : false };
test.before(() => prepareRuntime({ guarded: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** 新版的后端：起来就应答，并在守卫档案里记下自己，启动器才认它是这一份。20 秒后自己退。 */
const NEW_BACKEND = `const s = require('http').createServer((q, r) => r.end(JSON.stringify({ product: 'OwlAgent', alive: true })));
  s.listen(Number(process.env.OWLAGENT_PORT), '127.0.0.1', () => require('fs').writeFileSync(process.env.OWLAGENT_APP_DATA + '/backend-guard.json', JSON.stringify({ pid: process.pid })));
  setTimeout(() => process.exit(0), 20000);`;

function install(t, options) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-newer-')));
  const root = path.join(base, '安装 目录');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  fs.mkdirSync(path.join(root, 'app/scripts'), { recursive: true });
  for (const name of SCRIPTS) fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(root, 'app/scripts', name));
  put('app/scripts/supervisor.mjs', `import fs from 'node:fs';\nimport { spawn } from 'node:child_process';\nfs.writeFileSync(${JSON.stringify(path.join(base, 'started'))}, '');\nspawn(process.execPath, ['-e', ${JSON.stringify(NEW_BACKEND)}], { detached: true, stdio: 'ignore' }).unref();\n`);
  putRuntime(put, options);
  put('app/apps/backend/dist/runtime/engine-pids.js', 'export const snapshotOrphanLedger = () => null; export const reclaimOrphanEngines = async () => 0;\n');
  put('app/apps/backend/dist/index.js', '// 由测试里的监督器启动后台替身。\n');
  put('app/apps/frontend/dist/index.html', '<!doctype html><title>OwlAgent</title>');
  fs.mkdirSync(path.join(root, 'runtime/node/bin'), { recursive: true });
  fs.symlinkSync(process.execPath, path.join(root, 'runtime/node/bin/node'));
  const kids = [];
  t.after(() => { for (const kid of kids) kid.kill('SIGKILL'); fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }); });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:OWLAGENT_|OWL_|DISPLAY|WAYLAND|container$|KUBERNETES_)/.test(k)));
  const start = (file, args, env = {}, node = process.execPath) => { const kid = spawn(node, ['--disable-warning=ExperimentalWarning', file, ...args], { env: { ...clean, HOME: base, NODE_OPTIONS: '--disable-warning=ExperimentalWarning', ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); kids.push(kid); return kid; };
  /** 跑一条启动器命令。给了 cutAt，看到这段输出就发 SIGINT（等于按了 Ctrl+C）；一直没看到，12 秒后也发。 */
  const run = async (args, env, cutAt) => {
    const kid = start(path.join(root, 'app/scripts/posix-launcher.mjs'), args, env, path.join(root, 'runtime/node/bin/node'));
    let out = '';
    const late = cutAt && setTimeout(() => kid.kill('SIGINT'), 12_000);
    for (const s of [kid.stdout, kid.stderr]) s.setEncoding('utf8').on('data', (part) => { out += part; if (cutAt?.test(out)) kid.kill('SIGINT'); });
    const [code] = await once(kid, 'close');
    clearTimeout(late);
    return { code, out: out.trim() };
  };
  return { base, root, data: path.join(root, 'data/app'), kids, put, run, start, restarted: () => fs.existsSync(path.join(base, 'started')) };
}

async function freePort() {
  const server = http.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return String(port);
}

/** 几行的旧版后台：health 里报什么由测试给，在守卫档案里记下自己，请它关停就退。reason 是身份核对不过时的说法，不给就是核对通过。 */
function standIn(t) {
  const s = install(t);
  const old = path.join(s.base, 'old.cjs');
  fs.writeFileSync(old, `const [, , port, data, health, mounting] = process.argv; const fs = require('fs');
    let probes = 0;
    require('http').createServer((q, r) => {
      if (q.method === 'POST' && JSON.parse(health).refuseStop) { r.writeHead(403).end(); return; }
      if (q.method === 'POST') { setTimeout(() => process.exit(0), 50); return r.end(JSON.stringify({ ok: true })); }
      const state = JSON.parse(health);
      if (mounting === 'yes') {
        if (q.url === '/checks') return r.end(String(probes));
        if (q.url === '/api/health') state.routes_ready = ++probes > 1;
        if (state.newWorkspace) state.ready = probes >= 3;
      }
      r.end(q.url === '/api/version' ? '{"buildAt":"A"}' : JSON.stringify({ product: 'OwlAgent', alive: true, ...state }));
    })
      .listen(Number(port), '127.0.0.1', () => { fs.mkdirSync(data, { recursive: true }); fs.writeFileSync(data + '/backend-guard.json', JSON.stringify({ pid: process.pid })); console.log('up'); });`);
  const guard = (reason) => s.put('app/apps/backend/dist/runtime/process-guard.js',
    `import { createRequire } from 'node:module';\nexport class ProcessGuard { constructor(data) { this.data = data; } verifyStopTarget() { return ${reason ? JSON.stringify({ ok: false, reason }) : "{ ok: true, pid: createRequire(import.meta.url)(this.data + '/backend-guard.json').pid, token: 't' }"}; } }\n`);
  const built = (at) => s.put('app/apps/backend/dist/build-info.json', JSON.stringify({ builtAt: at }));
  const running = async (health, mounting = false) => { const port = await freePort(); const kid = s.start(old, [port, s.data, JSON.stringify(health), mounting ? 'yes' : 'no']); await once(kid.stdout, 'data'); return { kid, env: { OWLAGENT_PORT: port } }; };
  const flagged = () => fs.existsSync(path.join(s.data, 'backend.stop'));
  const status = async (env) => JSON.parse((await s.run(['status', '--json'], env)).out);
  guard(); built('B');
  return { ...s, guard, built, running, flagged, status };
}
const same = [0, 'OwlAgent 已在运行。'];

test('手动静默启动等路由装好即可，自启不等，不因 ready 为假而重启', posix, async (t) => {
  const s = standIn(t);
  s.built('A');
  for (const [state, auto] of [['STARTING', true], ['STARTING', false], ['HOT', false]]) {
    s.put('app/scripts/launcher-state.mjs', "console.log('" + state + " 0 0');");
    const old = await s.running({ ready: false, busy: 0, background: 0 }, true);
    const flags = auto ? ['--background', '--auto'] : ['--no-open'];
    const r = await s.run(['start', ...flags], old.env);
    assert.equal(r.code, 0, r.out);
    const checks = await fetch('http://127.0.0.1:' + old.env.OWLAGENT_PORT + '/checks');
    assert.equal(await checks.json(), auto ? 1 : 2);
    assert.deepEqual([old.kid.exitCode, old.kid.signalCode, s.restarted(), s.flagged()], [null, null, false, false]);
    old.kid.kill('SIGTERM');
    await once(old.kid, 'exit');
  }
});

test('手动静默冷启动给首次资料写入留时间，后台已就绪就立即返回', posix, async (t) => {
  const s = standIn(t);
  s.put('app/scripts/launcher-state.mjs', "console.log('COLD 0 0');");
  // 独立服务替身直接接收探测，监督器替身只负责确认启动命令已发出。
  s.put('app/scripts/supervisor.mjs', "console.log('started');");
  const service = await s.running({ newWorkspace: true }, true);
  const result = await s.run(['start', '--background'], service.env);
  assert.equal(result.code, 0, result.out);
  const count = await fetch('http://127.0.0.1:' + service.env.OWLAGENT_PORT + '/checks');
  assert.equal(await count.json(), 3);
  assert.deepEqual([service.kid.exitCode, service.kid.signalCode, s.flagged()], [null, null, false]);
});

test('先判为启动中：旧版就绪后再核对，自动启动和任务进行中都不打断，空闲时手动打开才换新版', posix, async (t) => {
  const s = standIn(t);
  // 只固定第一次判断，后续端口归属、健康、版本、停止和再启动都走启动器本身。
  const run = (env, ...flags) => {
    s.put('app/scripts/launcher-state.mjs', `import fs from 'node:fs';
      fs.copyFileSync(${JSON.stringify(path.join(REPO, 'scripts/launcher-state.mjs'))}, new URL(import.meta.url));
      console.log('STARTING 0 0');`);
    return s.run(['start', '--no-open', ...flags], env);
  };
  const busy = await s.running({ busy: 0, background: 1 });
  const later = await run(busy.env);
  assert.equal(later.code, 0, later.out);
  assert.match(later.out, /还有任务在做/);
  assert.deepEqual([busy.kid.exitCode, busy.kid.signalCode, s.restarted(), s.flagged()], [null, null, false, false]);
  busy.kid.kill('SIGKILL');
  const idle = await s.running({ busy: 0, background: 0 });
  const automatic = await run(idle.env, '--auto');
  assert.equal(automatic.code, 0, automatic.out);
  assert.deepEqual([idle.kid.exitCode, idle.kid.signalCode, s.restarted(), s.flagged()], [null, null, false, false]);
  const manual = await run(idle.env);
  assert.equal(manual.code, 0, manual.out);
  assert.match(manual.out, /程序已经换成新版[\s\S]*已启动/);
  assert.deepEqual([idle.kid.exitCode, idle.kid.signalCode, s.restarted(), s.flagged()], [0, null, true, false]);
});

test('再次打开时没指定端口，状态和启动命令沿用本安装正在运行的监督器端口', posix, async (t) => {
  const s = standIn(t);
  s.built('A');
  const old = await s.running({ busy: 0, background: 0, ready: true });
  s.put('app/scripts/supervisor.mjs', "setInterval(() => {}, 1000); console.log('up');\n");
  const watch = s.start(path.join(s.root, 'app/scripts/supervisor.mjs'), []);
  await once(watch.stdout, 'data');
  const port = Number(old.env.OWLAGENT_PORT);
  fs.writeFileSync(path.join(s.data, 'supervisor.lock'), JSON.stringify({ pid: watch.pid, port, heartbeatAt: Date.now() }));
  const status = await s.status({});
  assert.deepEqual([status.state, status.port, status.url, status.ready], ['HOT', port, `http://127.0.0.1:${port}/`, true]);
  const again = await s.run(['start', '--no-open'], {});
  assert.deepEqual([again.code, again.out], same);
  assert.equal(old.kid.exitCode, null);
  const requested = Number(await freePort());
  assert.equal((await s.status({ OWLAGENT_PORT: String(requested) })).port, requested, '用户明确指定的端口仍然优先');
});

test('停止时端口已改，仍请已核验的旧后台收尾，不向占用配置端口的别的程序发关停请求', posix, async (t) => {
  const s = standIn(t);
  const old = await s.running({ busy: 0, background: 0 });
  const hits = [];
  const other = http.createServer((req, res) => {
    hits.push(req.method);
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => { other.closeAllConnections(); other.close(); });
  const r = await s.run(['stop'], { OWLAGENT_PORT: String(other.address().port) });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(hits, [], '别的进程不该收到任何请求');
  assert.deepEqual([old.kid.exitCode, old.kid.signalCode], [0, null], '旧后台应自行退出，不用发信号');
  assert.equal(s.flagged(), true);
});

test('后台明确拒绝停止或守卫档案损坏，不能改用强停，也不能报告已经停下', posix, async (t) => {
  const s = standIn(t);
  const old = await s.running({ refuseStop: true });
  for (const broken of [false, true]) {
    if (broken) {
      s.guard('no-guard-file'); // 读不到和格式错误时，守卫都会这样答
      fs.writeFileSync(path.join(s.data, 'backend-guard.json'), '{broken');
    }
    const r = await s.run(['stop'], old.env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /没有结束任何进程/);
    assert.deepEqual([old.kid.exitCode, old.kid.signalCode, s.flagged()], [null, null, false]);
  }
});

test('没退出就换了程序文件：再打开时重启到新版；有任务在做、开机自启、不是从这里启动的，都不动它', posix, async (t) => {
  const s = standIn(t);
  for (const [health, why, hint] of [
    [{ busy: 2, background: 0 }, /新版已经装好[\s\S]*还有任务[\s\S]*已在运行/, /还有任务.*做完后/],
    [{ busy: 0, background: 1 }, /新版已经装好[\s\S]*还有任务[\s\S]*已在运行/, /还有任务.*做完后/], // 知识库整理、视频成片这些不算在 busy 里
    [{ busy: 0 }, /新版已经装好[\s\S]*不能确定手上有没有任务[\s\S]*已在运行/, /不能确定.*空闲时/], // 旧版后台不报 background
  ]) {
    const one = await s.running(health);
    const wait = await s.run(['start', '--no-open'], one.env);
    assert.equal(wait.code, 0, wait.out);
    assert.match(wait.out, why, JSON.stringify(health));
    assert.deepEqual([one.kid.exitCode, one.kid.signalCode, s.restarted(), s.flagged()], [null, null, false, false], `${JSON.stringify(health)}：不能打断`);
    assert.match((await s.status(one.env)).outdatedHint, hint, '菜单只看这个字段：不能让用户照着点就把任务打断');
    one.kid.kill('SIGKILL');
  }

  const idle = await s.running({ busy: 0, background: 0 });
  assert.deepEqual((({ outdated, outdatedHint }) => [outdated, outdatedHint])(await s.status(idle.env)), [true, '重新启动后生效']);
  const auto = await s.run(['start', '--no-open', '--auto'], idle.env);
  assert.deepEqual([auto.code, auto.out], same, '定时检查不替用户重启');
  s.guard('entry-mismatch');
  const elsewhere = await s.run(['start', '--no-open'], idle.env);
  assert.deepEqual([elsewhere.code, elsewhere.out], same, '另一处安装启动的，照旧只打开页面');
  s.guard(); s.built('A');
  const current = await s.run(['start', '--no-open'], idle.env);
  assert.deepEqual([current.code, current.out], same, '版本一样就不重启');
  assert.equal((await s.status(idle.env)).outdated, undefined);
  assert.equal(idle.kid.exitCode, null);
  assert.equal(s.restarted(), false, '到这里都不该另起一套');

  s.built('B');
  const r = await s.run(['start', '--no-open'], idle.env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /程序已经换成新版[\s\S]*已启动/);
  assert.ok(idle.kid.exitCode !== null || idle.kid.signalCode, '旧的要退出');
  assert.ok(s.restarted(), '新的要起来');
  assert.equal(s.flagged(), false, '不能留下停止标记，否则自启不再拉起');
});

test('用户自己的服务或容器用 run 在前台运行：start 不停它、不另起一套，告诉用户在那边重启', posix, async (t) => {
  const s = standIn(t);
  const idle = await s.running({ busy: 0, background: 0 });
  // 命令行和真的一样：启动器认的是锁文件里的进程号和它的命令行。
  const front = path.join(s.base, '自己 写的服务/posix-launcher.mjs');
  fs.mkdirSync(path.dirname(front));
  fs.writeFileSync(front, "setInterval(() => {}, 1000); console.log('up');\n");
  const service = s.start(front, ['run']);
  await once(service.stdout, 'data');
  fs.writeFileSync(path.join(s.data, 'supervisor.lock'), JSON.stringify({ pid: service.pid }));
  for (const reason of ['', 'image-mismatch（程序目录被挪走过）']) {
    s.guard(reason);
    const r = await s.run(['start', '--no-open'], idle.env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /新版已经装好[\s\S]*在前台运行[\s\S]*在那边重启[\s\S]*已在运行/);
    assert.deepEqual([idle.kid, service].map((kid) => [kid.exitCode, kid.signalCode]), [[null, null], [null, null]], '一个都不能停');
    assert.deepEqual([s.restarted(), s.flagged()], [false, false]);
  }
  assert.match((await s.status(idle.env)).outdatedHint, /在那边重启/, '不能再写「重新启动后生效」');
});

test('核对不过、监督器也不在：说清原因和进程号，一个进程都不停；自己写的停止标记收回，用户原来点的停止留着', posix, async (t) => {
  const s = standIn(t);
  s.guard('image-mismatch（和守卫档案对不上）');
  const idle = await s.running({ busy: 0, background: 0 });
  const r = await s.run(['start', '--no-open'], idle.env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`认不出正在运行的旧版[\\s\\S]*进程号 ${idle.kid.pid}[\\s\\S]*image-mismatch[\\s\\S]*已在运行`));
  assert.match((await s.status(idle.env)).outdatedHint, new RegExp(`认不出[\\s\\S]*${idle.kid.pid}`));
  for (const before of [false, true]) {
    if (before) fs.writeFileSync(path.join(s.data, 'backend.stop'), 'stop');
    for (const command of ['stop', 'restart']) {
      const refused = await s.run([command, '--no-open'], idle.env);
      assert.equal(refused.code, 1, refused.out);
      assert.match(refused.out, /没能确认后台进程的身份（image-mismatch[\s\S]*没有结束任何进程/);
      assert.equal(s.flagged(), before, `${command}：停止标记要和原来一样`);
    }
  }
  assert.deepEqual([idle.kid.exitCode, idle.kid.signalCode, s.restarted()], [null, null, false]);
});

/** 后端替身，守卫档案、令牌和身份核对都用真的。busy 文件在就算有一个任务在做。90 秒后以 78 退出，监督器见到它不再拉起。 */
const GUARDED_BACKEND = `import fs from 'node:fs';
import http from 'node:http';
import { ProcessGuard } from './runtime/process-guard.js';
const { OWLAGENT_APP_DATA: data, OWLAGENT_PORT: port } = process.env;
const guard = new ProcessGuard(data, { port: Number(port) });
if (!guard.acquire()) process.exit(0);
process.on('exit', () => guard.release());
process.on('SIGTERM', () => process.exit(0));
setTimeout(() => process.exit(78), 90_000);
const { builtAt: buildAt } = JSON.parse(fs.readFileSync(new URL('./build-info.json', import.meta.url), 'utf8'));
const busy = () => Number(fs.existsSync(data + '/busy'));
http.createServer((q, r) => {
  if (q.url !== '/api/chat/system/shutdown') return r.end(JSON.stringify({ product: 'OwlAgent', alive: true, busy: busy(), background: 0, buildAt }));
  r.statusCode = guard.verifyToken(q.headers['x-guard-token']) ? 200 : 403;
  r.end(JSON.stringify({ ok: r.statusCode === 200, running: busy(), waitMs: 600_000 }));
  if (r.statusCode === 200) setInterval(() => { if (!busy()) process.exit(0); }, 100);
}).listen(Number(port), '127.0.0.1');
`;

// 监督器和它起的后端不归测试直接持有。只记本夹具的映像和入口，收尾前再查同一代，不能拿旧 PID 补杀。
function fixtureOwners(s, identity) {
  const node = path.join(s.root, 'runtime/node/bin/node');
  const images = new Set([node]);
  const seen = new Map();
  const entry = {
    supervisor: [node, path.join(s.root, 'app/scripts/supervisor.mjs')],
    backend: [node, '--max-old-space-size=4096', '--report-on-fatalerror', '--report-directory=' + path.join(s.data, 'logs'),
      path.join(s.root, 'app/apps/backend/dist/index.js')],
  };
  function mark(pid, role) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return null;
    const p = identity(pid); // 已退出、僵尸或无法核对都返回 null
    if (!p || !images.has(p.image)) return null;
    const args = entry[role];
    if (p.argv ? p.argv.length !== args.length || args.some((arg, i) => arg !== p.argv[i]) : p.commandLine !== args.join(' ')) return null;
    return p.startMark || (Number.isFinite(p.createdAt) && p.createdAt > 0 ? p.createdAt : null);
  }
  return {
    moved(away) { images.add(path.join(away, 'runtime/node/bin/node')); },
    remember(pid, role) {
      const birth = mark(pid, role);
      if (birth) seen.set(pid, { role, birth });
    },
    take(pid, role) {
      const old = seen.get(pid);
      if (!old || old.role !== role) return false;
      seen.delete(pid);
      return mark(pid, role) === old.birth;
    },
    pending: () => seen.entries(),
  };
}

/** 装好一份「甲」版：监督器和身份核对用真的，后端是上面那个替身。 */
async function genuine(t) {
  const s = install(t, { guarded: true });
  const { posixProcessIdentity } = await import(pathToFileURL(path.join(s.root, 'app/apps/backend/dist/runtime/posix-process.js')).href);
  const ours = fixtureOwners(s, posixProcessIdentity);
  const program = path.join(s.base, '新版');
  fs.cpSync(s.root, program, { recursive: true, verbatimSymlinks: true });
  for (const name of ['supervisor.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs']) fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(program, 'app/scripts', name));
  fs.writeFileSync(path.join(program, 'app/apps/backend/dist/index.js'), GUARDED_BACKEND);
  // 身份核对要比程序文件的真实位置，node 得是安装目录里实实在在的一份，不能是链接。
  fs.rmSync(path.join(program, 'runtime/node/bin/node'));
  fs.copyFileSync(process.execPath, path.join(program, 'runtime/node/bin/node'), fs.constants.COPYFILE_FICLONE);
  const parts = ['app', 'runtime'];
  const lay = (version) => {
    for (const name of parts) fs.cpSync(path.join(program, name), path.join(s.root, name), { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    s.put('app/apps/backend/dist/build-info.json', JSON.stringify({ builtAt: version }));
  };
  const moveAway = () => { const away = fs.mkdtempSync(path.join(s.base, '挪走的-')); for (const name of parts) fs.renameSync(path.join(s.root, name), path.join(away, name)); ours.moved(away); };
  const env = { OWLAGENT_PORT: await freePort(), OWLAGENT_NO_NANNY: '1' };
  const now = async () => {
    const current = await s.run(['status', '--json'], env);
    assert.equal(current.code, 0, current.out);
    const { pid, supervisor, outdatedHint, state, stoppedByUser } = JSON.parse(current.out);
    ours.remember(supervisor.pid, 'supervisor');
    ours.remember(pid, 'backend');
    return { backend: pid, supervisor: supervisor.pid, outdatedHint, state, stoppedByUser };
  };
  const version = async () => { try { return (await (await fetch(`http://127.0.0.1:${env.OWLAGENT_PORT}/api/version`)).json()).buildAt; } catch { return null; } };
  const flagged = () => fs.existsSync(path.join(s.data, 'backend.stop'));
  s.kids.push({ kill(signal) {
    for (const [pid, { role }] of ours.pending()) {
      if (!ours.take(pid, role)) continue;
      try { process.kill(pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  } });
  for (const name of parts) fs.rmSync(path.join(s.root, name), { recursive: true });
  lay('甲');
  return { ...s, ours, parts, lay, moveAway, env, now, version, flagged, busy: path.join(s.data, 'busy') };
}

test('重启等任务写完时按 Ctrl+C：说清楚在等什么，任务照常做完，做完后自己重新启动；停止时按，照旧停下', posix, async (t) => {
  const s = await genuine(t);
  const first = await s.run(['start', '--no-open'], s.env);
  assert.equal(first.code, 0, first.out);
  const old = await s.now();
  fs.writeFileSync(s.busy, '');
  const cut = await s.run(['restart', '--no-open'], s.env, /正在等 1 个任务写完/);
  assert.match(cut.out, /正在等 1 个任务写完[\s\S]*已取消重启[\s\S]*做完后会自己重新启动/);
  assert.deepEqual([cut.code, s.flagged(), alive(old.backend)], [130, false, true], '标记留着的话，任务做完就停在那里，也不再自启');
  fs.rmSync(s.busy);
  let next = old;
  for (const end = Date.now() + 20_000; (!next.backend || next.backend === old.backend || !await s.version()) && Date.now() < end; await sleep(200)) next = await s.now();
  assert.notEqual(next.backend, old.backend);
  assert.deepEqual([await s.version(), alive(next.backend), next.supervisor], ['甲', true, old.supervisor], '监督器要把它再拉起来');

  fs.writeFileSync(s.busy, '');
  await s.run(['stop'], s.env, /正在等 1 个任务写完/);
  assert.equal(s.flagged(), true, '用户要的就是停下');
  fs.rmSync(s.busy);
  for (const end = Date.now() + 10_000; (alive(next.backend) || alive(next.supervisor)) && Date.now() < end;) await sleep(100);
  assert.deepEqual([alive(next.backend), alive(next.supervisor)], [false, false]);
});

test('重启时后台已经停下、新的还没起来就按 Ctrl+C：说清楚现在是停着的、怎么打开，不留停止标记', posix, async (t) => {
  const s = standIn(t);
  s.put('app/apps/backend/dist/runtime/engine-pids.js', "export const snapshotOrphanLedger = () => null; export const reclaimOrphanEngines = () => { console.log('收引擎'); return new Promise((r) => setTimeout(r, 20_000)); };\n");
  const idle = await s.running({ busy: 0, background: 0 });
  const r = await s.run(['restart', '--no-open'], idle.env, /收引擎/);
  assert.match(r.out, /已经停下，还没有重新启动[\s\S]*owlagent\.sh start/);
  assert.deepEqual([r.code, s.flagged(), s.restarted(), idle.kid.exitCode], [130, false, false, 0]);
});

test('用真的监督器和身份核对：原地换掉、先挪走再放新的，再打开都能换到新版；监督器也不在时才停下来说明', posix, async (t) => {
  const s = await genuine(t);
  const { parts, lay, moveAway, env, now, version, flagged, busy } = s;
  /** 再打开一次，应该换到 version，旧的两个都退出。 */
  const renewed = async (want) => {
    const old = await now();
    assert.equal(old.outdatedHint, '重新启动后生效', `换到${want}前应显示重启提示，实际状态 ${JSON.stringify(old)}`);
    const r = await s.run(['start', '--no-open'], env);
    await now();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /程序已经换成新版[\s\S]*已启动/);
    assert.deepEqual([await version(), alive(old.backend), alive(old.supervisor), flagged()], [want, false, false, false]);
  };

  const first = await s.run(['start', '--no-open'], env);
  await now();
  assert.equal(first.code, 0, first.out);
  assert.equal(await version(), '甲');

  for (const name of parts) fs.rmSync(path.join(s.root, name), { recursive: true });
  lay('乙');
  await renewed('乙');

  moveAway(); lay('丙');
  await renewed('丙');

  // 用户自己点停止：核对不过也等监督器让后端写完再退，任务没做完不许退。
  moveAway(); lay('丁');
  fs.writeFileSync(busy, '');
  const old = await now();
  let ended = false;
  const stopping = s.run(['stop'], env).then((r) => { ended = true; return r; });
  await sleep(8_000); // 监督器每 5 秒看一次标记
  assert.deepEqual([ended, alive(old.backend)], [false, true], '任务还没做完');
  fs.rmSync(busy);
  const stopped = await stopping;
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /正在等 1 个任务写完[\s\S]*OwlAgent 已停止/);
  assert.deepEqual([alive(old.backend), alive(old.supervisor), flagged()], [false, false, true]);

  // 监督器也不在了：谁都认不出它，只能说清楚。
  assert.equal((await s.run(['start', '--no-open'], env)).code, 0);
  const last = await now();
  assert.ok(s.ours.take(last.supervisor, 'supervisor'), '只允许结束刚核对过的这一个监督器');
  process.kill(last.supervisor, 'SIGKILL');
  moveAway(); lay('戊');
  const left = await s.run(['start', '--no-open'], env);
  assert.equal(left.code, 0, left.out);
  assert.match(left.out, new RegExp(`认不出正在运行的旧版[\\s\\S]*进程号 ${last.backend}[\\s\\S]*image-mismatch[\\s\\S]*已在运行`));
  assert.deepEqual([await version(), alive(last.backend), flagged()], ['丁', true, false]);
});

test('夹具收尾：只认本安装的同一代监督器，挪动安装目录后仍能认出，登记仅用一次', () => {
  const s = { root: '安装 目录', data: '临时数据' };
  const node = path.join(s.root, 'runtime/node/bin/node');
  const argv = [node, path.join(s.root, 'app/scripts/supervisor.mjs')];
  const proc = { image: node, argv, startMark: 'boot:10', createdAt: 5 };
  const ids = fixtureOwners(s, () => proc);
  const pid = process.pid + 1;
  ids.remember(pid, 'supervisor');
  ids.moved('挪走的位置');
  proc.image = path.join('挪走的位置', 'runtime/node/bin/node');
  assert.equal(ids.take(pid, 'backend'), false);
  assert.equal(ids.take(pid, 'supervisor'), true);
  assert.equal(ids.take(pid, 'supervisor'), false);
  assert.deepEqual([...ids.pending()], []);
  const line = [node, '--max-old-space-size=4096', '--report-on-fatalerror', '--report-directory=' + path.join(s.data, 'logs'),
    path.join(s.root, 'app/apps/backend/dist/index.js')].join(' ');
  const flat = { image: node, commandLine: line, createdAt: 15 };
  const backend = fixtureOwners(s, () => flat);
  backend.remember(pid, 'backend');
  assert.equal(backend.take(pid, 'backend'), true);
  backend.remember(pid, 'backend');
  flat.createdAt = 16;
  assert.equal(backend.take(pid, 'backend'), false);
});

test('夹具收尾：已退出、进程号复用、映像或入口改变，以及冒充入口的参数都不放行', () => {
  const s = { root: '安装 目录', data: '临时数据' };
  const node = path.join(s.root, 'runtime/node/bin/node');
  const argv = [node, path.join(s.root, 'app/scripts/supervisor.mjs')];
  const good = { image: node, argv, startMark: 'boot:10', createdAt: 5 };
  const pid = process.pid + 1;
  for (const changed of [null, { ...good, startMark: 'boot:11' }, { ...good, image: '别的目录/node' },
    { ...good, argv: [node, '别的入口', argv[1]] }, { ...good, argv: [node, '其他入口'] }]) {
    let live = good;
    const ids = fixtureOwners(s, () => live);
    ids.remember(pid, 'supervisor');
    live = changed;
    assert.equal(ids.take(pid, 'supervisor'), false);
    assert.deepEqual([...ids.pending()], []);
  }
  const missing = fixtureOwners(s, () => ({ ...good, startMark: '', createdAt: 0 }));
  missing.remember(pid, 'supervisor');
  assert.deepEqual([...missing.pending()], []);
  const unsafe = fixtureOwners(s, () => assert.fail('不能查询无效或自身进程'));
  for (const bad of [null, -1, 0, 1, process.pid]) unsafe.remember(bad, 'supervisor');
  assert.deepEqual([...unsafe.pending()], []);
});
