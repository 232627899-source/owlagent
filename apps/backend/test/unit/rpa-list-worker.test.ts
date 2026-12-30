import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { staticAdminAuth, type AuthInfo } from '../../src/auth/service.js';
import { RpaListWorker } from '../../src/rpa/list-worker.js';
import { finalOf, listReply } from '../../src/rpa/run-finalize.js';
import { trackedEnginePids } from '../../src/runtime/engine-pids.js';
import { inflightBreakdown } from '../../src/runtime/inflight.js';
import { drainAllScopes } from '../../src/core/runtime-scope.js';
import { createRpaRouter } from '../../src/rpa/routes.js';

async function until(ok: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!ok() && Date.now() < deadline) await delay(20);
  assert.ok(ok(), '列表进程没有按时回收');
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-rpa-list-'));
  const before = new Set(trackedEnginePids());
  const pids = () => trackedEnginePids().filter(pid => !before.has(pid));
  const keys = ['OWLAGENT_APP_DATA', 'OWLAGENT_AGENT_DATA', 'OWLAGENT_NO_RPA_LIST_WORKER', 'OWLAGENT_PYTHON', 'OWLAGENT_PUBLIC_MODE'];
  const old = keys.map(k => process.env[k]);
  process.env.OWLAGENT_APP_DATA = root;
  process.env.OWLAGENT_AGENT_DATA = path.join(root, 'agent');
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  delete process.env.OWLAGENT_NO_RPA_LIST_WORKER;
  t.after(async () => {
    try { await until(() => !pids().length); } finally {
      keys.forEach((k, i) => { if (old[i] === undefined) delete process.env[k]; else process.env[k] = old[i]; });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, pids };
}

test('列表的两种启动方式使用同一结果协议，错误和残缺回执都不能算成功', () => {
  const read = (line: string) => listReply(finalOf(line));
  assert.deepEqual(read('{"type":"result","data":[]}'), { ok: true, data: [] });
  for (const type of ['error', 'recoverable_restart']) {
    assert.deepEqual(read(JSON.stringify({ type, error: '目录无法读取' })), { ok: false, error: '目录无法读取' });
  }
  for (const line of ['{"type":"result","data":{}}', '{"type":"result","data":[', '']) {
    const result = read(line);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /读不出来.*重试/);
  }
});

test('列表复用不跨身份或数据根，忙时不共用管道，空闲和异常退出均回收', async (t) => {
  const { root, pids } = fixture(t);
  const auth = staticAdminAuth();
  const w = new RpaListWorker(500);
  try {
    const first = w.list(auth, null, false);
    assert.equal(inflightBreakdown().rpa, 1);
    assert.equal(await w.list(auth, null, false), null);
    assert.deepEqual(await first, { ok: true, data: [] });
    assert.equal(inflightBreakdown().rpa, 0);
    const [pid] = pids();
    assert.ok(pid);
    assert.deepEqual(await w.list(auth, null, true), { ok: true, data: [] });
    assert.deepEqual(pids(), [pid]);
    const second = w.list(auth, null, false);
    assert.equal(await w.list({ ...auth, impersonatedBy: 'tester' }, null, false), null);
    assert.deepEqual(await second, { ok: true, data: [] });
    await until(() => !pids().includes(pid));
    assert.ok((await w.list(auth, null, false))?.ok);
    const [prior] = pids();
    process.env.OWLAGENT_APP_DATA = path.join(root, 'other');
    assert.ok((await w.list(auth, null, false))?.ok);
    await until(() => !pids().includes(prior));
    assert.ok(fs.existsSync(path.join(root, 'other', 'rpa', 'flows')));
    await until(() => !pids().length);
    process.env.OWLAGENT_PYTHON = process.execPath; // 不识别 Python 的 -m，启动即退出
    assert.equal(await w.list(auth, null, false), null);
    assert.equal(inflightBreakdown().rpa, 0);
  } finally { w.close(); }
});

test('GET 列表每次鉴权，工作区及归档筛选生效，外部修改、目录错误和恢复都能看到', async (t) => {
  const { root, pids } = fixture(t);
  const app = express();
  let auth: AuthInfo | undefined;
  app.use((_req, res, next) => { res.locals.auth = auth; next(); });
  app.use('/api/rpa', createRpaRouter());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const get = (query = '') => fetch(`http://127.0.0.1:${addr.port}/api/rpa/flows${query}`);
    const list = async (query = '') => {
      const response = await get(query);
      assert.equal(response.status, 200);
      return await response.json() as { flows: Array<{ name: string }>; error?: string };
    };
    assert.equal((await get()).status, 401);
    const admin = staticAdminAuth();
    const user: AuthInfo = { ...admin, role: 'user', via: 'session', username: 'staff', profileDir: 'staff', workspaceKey: 'r:staff' };
    auth = { ...user, permissions: { ...user.permissions, plugins: false } };
    assert.equal((await get()).status, 403);
    assert.deepEqual(pids(), []);
    const dir = path.join(root, 'rpa', 'workspaces', 'rstaff', 'flows');
    fs.mkdirSync(dir, { recursive: true });
    const write = (id: string, name: string, archived = false) => {
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, name, archived,
        steps: [{ id: 'a', kind: 'wait.timeout', params: { seconds: 1 }, risk: 'low', success_check: { not_empty: true } }] }));
    };
    write('a', '甲');
    write('b', '旧', true);
    auth = user;
    assert.equal((await list('?ws=admin&sub=create')).flows[0].name, '甲');
    const [pid] = pids();
    assert.ok(pid);
    write('a', '乙');
    assert.equal((await list()).flows[0].name, '乙');
    assert.equal((await list('?archived=1')).flows[0].name, '旧');
    assert.deepEqual(pids(), [pid]);
    fs.renameSync(dir, dir + '.saved');
    fs.writeFileSync(dir, '不是目录');
    const failed = await list();
    assert.ok(failed.error);
    assert.deepEqual(failed.flows, []);
    fs.unlinkSync(dir);
    fs.renameSync(dir + '.saved', dir);
    assert.equal((await list()).flows[0].name, '乙');
    auth = admin;
    assert.deepEqual(await list(), { flows: [] });
    await until(() => !pids().includes(pid));
    process.env.OWLAGENT_NO_RPA_LIST_WORKER = '1';
    auth = user;
    assert.equal((await list()).flows[0].name, '乙');
    await until(() => !pids().length);
    delete process.env.OWLAGENT_NO_RPA_LIST_WORKER;
    assert.equal((await list()).flows[0].name, '乙');
    assert.equal(pids().length, 1);
  } finally {
    server.close();
    await drainAllScopes();
  }
});
