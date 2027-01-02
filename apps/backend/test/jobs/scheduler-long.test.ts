import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { JobScheduler, type JobExecutor } from '../../src/jobs/scheduler.js';
import { JobsStore } from '../../src/jobs/store.js';
import { ExecutionAttemptStore } from '../../src/runtime/execution-attempt.js';
import { fireKey } from '../../src/jobs/cron.js';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function hold() {
  let resume!: () => void;
  const until = new Promise<void>((resolve) => { resume = resolve; });
  return { until, resume };
}
function fixture(t: TestContext, executor: JobExecutor, width = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-schedule-long-'));
  const store = new JobsStore(root);
  const attempts = new ExecutionAttemptStore(root);
  const scheduler = new JobScheduler(store, executor, attempts, undefined, {
    maxConcurrent: width, ownerOf: (user) => user.split('::')[0],
  });
  t.after(() => { scheduler.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  let offset = 0;
  const add = (user: string, name: string, prompt = '整理交接清单') => {
    const runAt = Date.now() - 55_000 + offset++ * 1000;
    const job = store.create(user, { name, prompt, runAt, schedule: '' }, { force: true })!;
    return { ...job, runAt };
  };
  return { root, store, attempts, scheduler, add };
}

test('一人长任务中途新到另一人的任务立即执行，同一账号多个角色顺序执行', async t => {
  const first = hold();
  const ran: string[] = [];
  const { scheduler, add, store } = fixture(t, async (_user, job) => {
    ran.push(job.name);
    if (job.name === 'A') await first.until;
    return { summary: job.name + '完成' };
  });
  add('alice::a', 'A');
  const pending = scheduler.tick();
  try {
    await turn();
    add('alice::b', 'B');
    const c = add('bob', 'C');
    await scheduler.tick();
    await turn();
    assert.deepEqual(ran, ['A', 'C']);
    assert.equal(store.get('bob', c.id)?.lastRun?.status, 'ok');
    await scheduler.tick();
    assert.equal(scheduler.hasRunningOf('alice::a'), true);
  } finally { first.resume(); await pending; }
  assert.deepEqual(ran, ['A', 'C', 'B']);
});

test('12 个账号的 24 个到期任务受限并行，每个账号同时只跑一个，单条失败不阻塞队列', async t => {
  const owners = new Set<string>(), started: string[] = [], overlaps: string[] = [];
  let peak = 0;
  const { scheduler, add, store } = fixture(t, async (user, job) => {
    if (owners.has(user)) overlaps.push(user);
    owners.add(user);
    started.push(job.id);
    peak = Math.max(peak, owners.size);
    await turn();
    owners.delete(user);
    if (job.name === 'u5-1') throw new Error('单任务模拟失败');
    return { summary: '已完成' };
  }, 3);
  for (let n = 0; n < 12; n++) {
    add('u' + n, 'u' + n + '-1');
    add('u' + n, 'u' + n + '-2');
  }
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(peak, 3);
  assert.deepEqual(overlaps, []);
  assert.equal(started.length, 24);
  assert.equal(new Set(started).size, 24);
  assert.equal(store.list('u5').find(j => j.name === 'u5-1')?.lastRun?.status, 'error');
  assert.equal(store.list('u5').find(j => j.name === 'u5-2')?.lastRun?.status, 'ok');
});

test('关停后已开始执行的任务不能变成可安全重试，重启后不再调用执行器', async t => {
  const ran: string[] = [];
  const { store, attempts, add, scheduler } = fixture(t, async (_, job) => { ran.push(job.name); return {summary:'重复了'}; });
  const j = add('alice','已执行');
  const lease = attempts.claim(j.id, 'alice', fireKey(new Date(j.runAt)));
  attempts.markRunning(lease.attemptId);
  scheduler.stop();
  assert.equal(attempts.listForJob(j.id)[0].recovery?.decision, 'recovered_outcome_unknown');
  const restarted = new JobScheduler(store, async (_, job) => { ran.push(job.name); return {}; }, attempts);
  try { restarted.start(); await restarted.tick(); }
  finally { restarted.stop(); }
  assert.deepEqual(ran, []);
  assert.equal(store.get('alice', j.id)?.lastRun?.status, 'error');
});
