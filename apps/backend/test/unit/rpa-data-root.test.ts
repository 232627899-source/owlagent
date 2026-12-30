/**
 * 录制的停止旗要落在引擎看的那个目录（2026-12-23）：便携模式直接启动后端（程序根有 portable.flag、没经启动器设环境变量）时，
 * 后端把旗写到程序目录的 data/app，引擎只看 OWLAGENT_APP_DATA 或主目录下的 .owlagent/app——等满 5 秒被强行结束，最后一段打字没存下来。
 * ① 两边算出来的目录逐项相等（真起引擎的 Python 问它）；② 便携模式下真走一遍停止接口，看旗落在哪。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import express from 'express';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};
const enginePython = enginePythonExe(repoRoot); // 先问好：下面要把程序根换成一个假的

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rparoot-')));
const program = path.join(tmp, 'program');
const home = path.join(tmp, 'home');
fs.mkdirSync(program);
fs.mkdirSync(home);
fs.writeFileSync(path.join(program, 'portable.flag'), '');
const saved = Object.fromEntries(['OWLAGENT_HOME', 'OWLAGENT_APP_DATA', 'HOME', 'USERPROFILE'].map((k) => [k, process.env[k]]));
after(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(tmp, { recursive: true, force: true });
});
Object.assign(process.env, { OWLAGENT_HOME: program, HOME: home, USERPROFILE: home });
delete process.env.OWLAGENT_APP_DATA;
// 程序根在模块加载那一刻就定下来，所以要在改完环境变量之后再加载
const { resolveAppDataRoot } = await import('../../src/config/paths.js');
const { rpaDataRoot } = await import('../../src/rpa/data-root.js');
const { createRpaRecordingRouter } = await import('../../src/rpa/routes-recording.js');

test('后端和引擎算出来的 RPA 数据目录相同：设了环境变量、没设、设成空串', (t) => {
  try {
    for (const value of [undefined, '', path.join(tmp, '别处')]) {
      if (value === undefined) delete process.env.OWLAGENT_APP_DATA;
      else process.env.OWLAGENT_APP_DATA = value;
      const r = spawnSync(enginePython, ['-c', 'import json\nfrom owlagent_engine.cli_parser import _rpa_root\nprint(json.dumps(_rpa_root()))'], {
        cwd: path.join(repoRoot, 'engine'), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (r.error) { t.skip('未找到可用 Python：' + r.error.message); return; }
      assert.equal(r.status, 0, r.stderr);
      assert.equal(rpaDataRoot(), JSON.parse(r.stdout.trim().split('\n').at(-1) ?? 'null'), `OWLAGENT_APP_DATA=${String(value)}`);
    }
  } finally {
    delete process.env.OWLAGENT_APP_DATA;
  }
});

test('便携模式直接启动后端：点停止录制，旗落在引擎看的目录，不落到程序目录里', async (t) => {
  assert.equal(resolveAppDataRoot(), path.join(program, 'data', 'app'), '前提：便携模式下后端自己的数据根在程序目录里');
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => { res.locals.auth = { username: 'qa', workspaceKey: 'qa', role: 'admin' }; next(); });
  app.use(createRpaRecordingRouter({
    perm: (_req, _res, next) => next(),
    run: async () => ({ ok: true }),
    buildCapabilityPayload: () => ({}),
    resolveBigdata: () => undefined,
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((r) => { server.close(() => r()); }));
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/recording/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '录制' }) });
  assert.equal(res.status, 200, await res.text());
  const flag = path.join(home, '.owlagent', 'app', 'rpa', 'recording', 'STOP');
  assert.ok(fs.existsSync(flag), '引擎看的是主目录下这一个');
  assert.equal((JSON.parse(fs.readFileSync(flag, 'utf8')) as { title?: string }).title, '录制');
  assert.equal(fs.existsSync(path.join(program, 'data', 'app', 'rpa')), false);
});

// 这个夹具只接收测试事件。无论产品分支是否正确，测试都不应启动真实录制器。
test('检查桌面权限期间点停止，旧请求不能在稍后启动录制或顶掉下一次录制', async (t) => {
  const cp = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const children: Array<InstanceType<typeof EventEmitter>> = [];
  const original = cp.spawn;
  cp.spawn = new Proxy(original, { apply(_spawn, _receiver, [, argv]) {
    assert.ok(argv.includes('record-loop'));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), unref() {}, exitCode: 0, signalCode: null, pid: undefined,
    });
    children.push(child);
    return child;
  } });
  syncBuiltinESMExports();
  t.after(() => {
    for (const child of children) child.emit('close', 0);
    cp.spawn = original;
    syncBuiltinESMExports();
  });
  assert.equal((await import('node:child_process')).spawn, cp.spawn);
  let begin!: () => void;
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => { begin = resolve; });
  const pending = new Promise<void>((resolve) => { resume = resolve; });
  let checks = 0;
  const app = express();
  app.use((_req, res, next) => { res.locals.auth = { username: 'qa', workspaceKey: 'qa', role: 'admin' }; next(); });
  app.use(createRpaRecordingRouter({
    perm: (_req, _res, next) => next(),
    run: async (_res, cmd) => {
      if (cmd === 'desktop-status') {
        if (++checks === 1) { begin(); await pending; }
        if (checks === 2) return { ok: false, error: '模拟权限检查失败' };
        return { ok: true, data: { ready: { record: { ok: true } } } };
      }
      return { ok: true };
    },
    buildCapabilityPayload: () => ({}),
    resolveBigdata: () => undefined,
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { resume(); server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', () => resolve(undefined)));
  const { port } = server.address() as AddressInfo;
  const call = async (name: string) => {
    const response = await fetch('http://127.0.0.1:' + port + '/recording/' + name, {
      method: name === 'status' ? 'GET' : 'POST', signal: AbortSignal.timeout(8000),
    });
    return { status: response.status, data: await response.json() as { ok?: boolean; recording?: boolean } };
  };
  const first = call('start');
  await Promise.race([waiting, first.then(() => assert.fail('检查结束前不应完成启动'))]);
  assert.equal((await call('stop')).status, 200);
  resume();
  const canceled = await first;
  assert.equal(children.length, 0, '停止后不应启动新的录制进程');
  assert.equal(canceled.status, 409);
  assert.equal((await call('start')).status, 400);
  assert.equal(children.length, 0, '检查失败时不启动');
  assert.equal((await call('start')).status, 200);
  assert.equal((await call('start')).status, 409);
  assert.equal(children.length, 1);
  assert.equal((await call('stop')).status, 200);
  assert.equal((await call('start')).status, 200);
  children[0].emit('close', 0);
  assert.equal((await call('status')).data.recording, true, '上一进程迟到的 close 不能清掉下一进程');
  assert.equal((await call('stop')).status, 200);
  assert.equal((await call('status')).data.recording, false);
});
