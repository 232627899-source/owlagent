import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createStudioTracker } from '../src/utils/studioTracker.js';
import type { StudioJob } from '../src/api/studio.js';

const sample: StudioJob = { kind: 'text-video', id: 'j', status: 'running', createdAt: 1 };
const finished: StudioJob = { ...sample, status: 'done', url: '/api/media/done.mp4' };
type ReadJob = (id: string, signal: AbortSignal) => Promise<StudioJob>;
const flush = () => new Promise<void>((r) => setImmediate(r));

function tracker(t: TestContext, read: ReadJob, cancel: ReadJob = async () => assert.fail('不应发出停止请求')) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updates: StudioJob[] = [];
  const lost: string[] = [];
  const handle = createStudioTracker({
    kind: 'text-video', read, cancel, list: async () => [],
    onUpdate: (j) => updates.push(j), onLost: (msg) => lost.push(msg),
  });
  t.after(() => handle.dispose());
  handle.watch(sample);
  return { handle, updates, lost, tick: async (ms: number) => { t.mock.timers.tick(ms); await flush(); } };
}

test('后台任务查询慢时只保留一个请求，关闭面板不停止后台任务，不接受迟到的旧结果', async (t) => {
  let reads = 0;
  let aborted = 0;
  let resolve!: (j: StudioJob) => void;
  const s = tracker(t, (_, signal) => new Promise((r) => {
    signal.addEventListener('abort', () => { aborted++; });
    reads++;
    resolve = r;
  }));
  await s.tick(2000);
  await s.tick(12_000);
  assert.equal(reads, 1);
  s.handle.watch({ ...sample, id: 'other' });
  resolve(finished);
  await flush();
  assert.equal(aborted, 1);
  assert.equal(s.handle.job.value?.id, 'other');
  await s.tick(2000);
  s.handle.dispose();
  resolve(finished);
  await s.tick(60_000);
  assert.equal(reads, 2);
  assert.equal(aborted, 2);
  assert.equal(s.updates.length, 2);
  assert.deepEqual(s.lost, []);
});

test('五次连接失败后暂停轮询，手动恢复只查同一个任务', async (t) => {
  let reads = 0;
  const s = tracker(t, async (id) => {
    assert.equal(id, 'j');
    if (++reads < 6) throw Object.assign(new Error('占用'), { status: 503 });
    return finished;
  });
  for (const ms of [2000, 2000, 4000, 8000, 16000, 120000]) await s.tick(ms);
  assert.equal(reads, 5);
  assert.ok(s.handle.problem.value);
  assert.ok(s.handle.paused.value);
  await s.handle.reconnect();
  assert.equal(s.handle.job.value?.status, 'done');
  assert.equal(s.handle.paused.value, false);
  await s.tick(60_000);
  assert.equal(reads, 6);
  assert.deepEqual(s.lost, []);
});

test('正在查询时停止：旧查询不能覆盖新结果，停止未收到回执只允许查进度', async (t) => {
  let cancels = 0;
  let reads = 0;
  let finish!: (j: StudioJob) => void;
  const s = tracker(t, async () => {
    if (!reads++) return new Promise((r) => { finish = r; });
    return { ...sample, status: 'cancelled' };
  }, async () => { cancels++; throw new Error('网络波动'); });
  await s.tick(2000);
  await Promise.all([s.handle.cancel(), s.handle.cancel()]);
  finish(finished);
  await s.tick(2000);
  await s.tick(60_000);
  assert.equal(reads, 2);
  assert.equal(cancels, 1);
  assert.equal(s.handle.job.value?.status, 'cancelled');
  assert.deepEqual(s.updates.map((j) => j.status), ['running', 'cancelled']);
});

test('单次查询超时会释放正在读取的请求，已过期的作业和错误编号不会无限等待', async (t) => {
  let reads = 0;
  const s = tracker(t, (_, signal) => {
    if (!reads++) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return Promise.resolve({ ...finished, id: 'not-mine' });
  });
  await s.tick(2000);
  await s.tick(15000);
  await s.tick(2000);
  await s.tick(60000);
  assert.equal(reads, 2);
  assert.equal(s.lost.length, 1);
  assert.equal(s.handle.job.value, null);
  assert.deepEqual(s.updates, [sample]);
});

test('长时间正常查询后照常交付，过期身份禁止继续重试', async (t) => {
  let reads = 0;
  const s = tracker(t, async () => {
    if (++reads === 200) return finished;
    if (reads > 200) throw Object.assign(new Error('身份已过期'), { status: 401 });
    return sample;
  });
  for (let i = 0; i < 200; i++) await s.tick(2000);
  assert.equal(s.handle.job.value?.status, 'done');
  s.handle.watch(sample);
  await s.tick(2000);
  await s.tick(120000);
  assert.equal(reads, 201);
  assert.deepEqual(s.lost, ['身份已过期']);
});

test('提交回执丢失后只按原编号查找，断网保持待核实，手动重连只读不重提', async (t) => {
  let attempts = 0;
  const updates: StudioJob[] = [];
  const original = { ...finished, requestId: 'target-receipt' };
  const s = createStudioTracker({
    kind: 'text-video', read: async () => assert.fail('已完成不轮询'), cancel: async () => assert.fail('不停止'),
    list: async () => {
      if (!attempts++) throw new Error('offline');
      return [{ ...sample, id: 'newer', requestId: 'other' }, { ...original, kind: 'oneclick', id: 'wrong' }, original];
    },
    onLost: assert.fail, onUpdate: job => updates.push(job),
  });
  t.after(() => s.dispose());
  await s.restore('target-receipt');
  assert.ok(s.restoreError.value);
  assert.equal(s.job.value, null);
  await s.restore();
  assert.deepEqual(updates, [original]);
  assert.equal(s.restoreError.value, '');
  assert.equal(attempts, 2);
});

test('原单不存在不能把其他任务当成回执，关闭页面中止恢复与查询', async (t) => {
  const lost: string[] = [];
  let calls = 0;
  let aborted = false;
  const s = createStudioTracker({
    kind: 'text-video', read: async () => sample, cancel: async () => sample,
    list: async (signal) => {
      if (!calls++) return [finished];
      return new Promise<StudioJob[]>((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve([finished]); }));
    },
    onLost: msg => lost.push(msg), onUpdate: () => assert.fail('不能错认其他请求'),
  });
  t.after(() => s.dispose());
  await s.restore('missing-request');
  assert.equal(lost.length, 1);
  const p = s.restore();
  assert.equal(s.restoring.value, true);
  s.dispose();
  await p;
  assert.equal(aborted, true);
  assert.equal(s.job.value, null);
});
