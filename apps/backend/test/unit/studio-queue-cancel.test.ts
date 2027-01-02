import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { setImmediate as turn } from 'node:timers/promises';
import { creativeGate, sharedEngineGate } from '../../src/core/fair-gate.js';
import { backgroundWorkCount } from '../../src/runtime/inflight.js';
import { StudioJobsManager, StudioJobsStore, studioJobView } from '../../src/studio/jobs.js';

test('后台成片在创作和引擎两层排队时都能停止，跨账号与角色无权停止或读取，轮询不写盘', { timeout: 10_000 }, async (t) => {
  process.env.OWLAGENT_VIDEO_CONCURRENCY = '1';
  process.env.OWLAGENT_ENGINE_MAX_CONC = '1';
  process.env.OWLAGENT_PYTHON = 'owlagent-no-such-python-for-test';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-studio-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gate = sharedEngineGate();
  const video = creativeGate('video');
  const release = await gate.acquire('other').granted;
  t.after(release);
  const store = new StudioJobsStore(dir);
  const mgr = new StudioJobsManager(store, { resolveRole: () => null } as never, {} as never);
  const writes = t.mock.method(fs, 'renameSync');
  const count = () => writes.mock.calls.filter(({ arguments: args }) => args[1] === path.join(dir, 'studio-jobs.json')).length;

  const ids = Array.from({ length: 12 }, (_, n) => {
    const j = mgr.startTextVideo('u' + n, 'w', 'profile', { text: '测试稿' + n });
    assert.ok('id' in j);
    return j.id;
  });
  await turn();
  assert.equal(count(), 12);
  assert.equal(video.waitingCount, 11);
  assert.equal(gate.waitingCount, 1);
  assert.equal(mgr.runningCount(), 12);
  assert.equal(backgroundWorkCount(), 12);
  assert.equal(mgr.cancel('u1', ids[0], 'w'), undefined);
  assert.equal(mgr.cancel('u0', ids[0], 'x'), undefined);
  for (let i = 0; i < 12; i++) {
    const job = mgr.get('u' + i, ids[i], 'w')!;
    assert.equal(job.status, 'running');
    assert.match(String(job.stage), /排队/);
    const view = studioJobView(job);
    for (const key of ['profileDir', 'srcPaths', 'alignment', 'text', 'workspaceKey', 'username']) assert.ok(!(key in view));
    assert.equal(mgr.get('u' + i, ids[i], 'x'), undefined);
  }
  assert.equal(count(), 12);
  for (const i of [11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    mgr.cancel('u' + i, ids[i], 'w');
    mgr.cancel('u' + i, ids[i], 'w');
    await turn();
    const result = mgr.get('u' + i, ids[i], 'w');
    assert.equal(result?.status, 'cancelled');
    assert.equal(result?.url, undefined);
    assert.equal(mgr.hasRunningOf('u' + i), false);
  }
  assert.equal(gate.waitingCount, 0);
  assert.equal(video.waitingCount, 0);
  assert.equal(video.activeCount, 0);
  assert.equal(mgr.runningCount(), 0);
  assert.equal(backgroundWorkCount(), 0);
  assert.equal(count(), 24);
  release();
  assert.equal(gate.activeCount, 0);
  const after = new StudioJobsStore(dir);
  for (let i = 0; i < 12; i++) assert.equal(after.get('u' + i, ids[i])?.status, 'cancelled');
});

test('接单回执丢失后按请求号复用同一任务，内容或账号不同不会串单，停止后重放不重新排队', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-studio-receipt-'));
  const release = await creativeGate('video').acquire('busy').granted;
  const mgr = new StudioJobsManager(new StudioJobsStore(root), { resolveRole: () => null } as never, {} as never);
  const requestId = 'req-adb6543f-8411-4852-b60a-669497d46daa';
  const payload = { requestId, text: '一次回执', title: '库存校对' };
  function replay(who = 'u', workspace = 'w', m = mgr) {
    const result = m.startTextVideo(who, workspace, 'profile', payload);
    assert.ok('id' in result);
    return result;
  }
  const original = replay();
  t.after(async () => {
    for (const [user, role] of [['u', 'w'], ['u', 'x'], ['v', 'w']]) {
      for (const job of mgr.list(user, role)) mgr.cancel(user, job.id, role);
    }
    await turn();
    release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 35; i++) assert.equal(replay().id, original.id);
  assert.equal(studioJobView(original).requestId, requestId);
  assert.equal(mgr.list('u', 'w').length, 1);
  assert.equal(mgr.runningCount(), 1);
  const changed = mgr.startTextVideo('u', 'w', 'profile', { ...payload, title: '另一稿' });
  assert.ok(!('id' in changed));
  assert.notEqual(replay('u', 'x').id, original.id);
  assert.notEqual(replay('v', 'w').id, original.id);
  assert.equal(mgr.runningCount(), 3);
  for (const [user, role] of [['u', 'w'], ['u', 'x'], ['v', 'w']]) {
    for (const job of mgr.list(user, role)) mgr.cancel(user, job.id, role);
  }
  await turn();
  assert.equal(replay().status, 'cancelled');
  const reopened = new StudioJobsManager(new StudioJobsStore(root), {} as never, {} as never);
  assert.equal(replay('u', 'w', reopened).id, original.id);
  assert.equal(reopened.runningCount(), 0);
});
