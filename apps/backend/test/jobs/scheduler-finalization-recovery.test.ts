import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { JobsStore, type Job } from '../../src/jobs/store.js';
import { fireKey, nextRun } from '../../src/jobs/cron.js';
import { ExecutionAttemptStore } from '../../src/runtime/execution-attempt.js';

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const SLOT_MS = 10 * 60_000;

function fixture(t: test.TestContext): { root: string; store: JobsStore; attempts: ExecutionAttemptStore; job: Job; clock: { now: number } } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-scheduler-finalize-'));
  const clock = { now: BASE };
  t.mock.method(Date, 'now', () => clock.now);
  const store = new JobsStore(root);
  const job = store.create('u1', { name: '十分报', schedule: '*/10 * * * *', prompt: '生成一次业务副作用' })!;
  store.setNextRun('u1', job.id, BASE);
  return { root, store, attempts: new ExecutionAttemptStore(root), job, clock };
}

function patchLedger(root: string): void {
  const file = path.join(root, 'jobs.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { ledgerSince?: number };
  data.ledgerSince = BASE - 1000;
  fs.writeFileSync(file, JSON.stringify(data));
}

function remove(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

test('P1-SCHED-FINALIZE：recordRun 连续失败可跨重启恢复，只补归档推进且绝不重复执行器', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  patchLedger(root);
  let calls = 0;
  let failures = 2;
  const injectRecordFailures = (target: JobsStore): void => {
    const recordRun = target.recordRun.bind(target);
    target.recordRun = (...args: Parameters<JobsStore['recordRun']>): void => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('注入 recordRun 写盘失败');
      }
      recordRun(...args);
    };
  };
  injectRecordFailures(store);
  const executor = async (): Promise<{ summary: string }> => ({ summary: `业务副作用 ${++calls}` });
  const first = new JobScheduler(store, executor, attempts);
  let restarted: JobScheduler | undefined;
  try {
    await first.tick(new Date(clock.now));
    assert.equal(calls, 1);
    assert.equal(store.get('u1', job.id)?.lastRun, undefined);
    assert.equal(store.get('u1', job.id)?.nextRun, BASE);
    assert.match(attempts.listForJob(job.id)[0]?.result?.error || '', /归档/);
    first.stop();

    const restartedStore = new JobsStore(root);
    injectRecordFailures(restartedStore);
    const restartedAttempts = new ExecutionAttemptStore(root);
    restarted = new JobScheduler(restartedStore, executor, restartedAttempts);
    clock.now = BASE + 60_000;
    await restarted.tick(new Date(clock.now));
    assert.equal(calls, 1, '归档重试不得再次产生业务副作用');
    assert.equal(restartedStore.get('u1', job.id)?.lastRun, undefined);

    clock.now = BASE + 2 * 60_000;
    await restarted.tick(new Date(clock.now));
    const recovered = restartedStore.get('u1', job.id)!;
    assert.equal(calls, 1);
    assert.equal(recovered.runCount, 1);
    assert.equal(recovered.history.length, 1);
    assert.equal(recovered.lastRun?.summary, '业务副作用 1');
    assert.equal(recovered.nextRun, BASE + SLOT_MS);
    assert.equal(restartedAttempts.listForJob(job.id)[0]?.result?.error, undefined);

    clock.now = BASE + SLOT_MS;
    await restarted.tick(new Date(clock.now));
    assert.equal(calls, 2, '恢复后正常 cron 下一槽仍应执行');
    assert.equal(restartedStore.get('u1', job.id)?.nextRun, nextRun(job.schedule, new Date(BASE + SLOT_MS)));
  } finally {
    first.stop();
    restarted?.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：recordRun 落盘后抛错时恢复不得重复 runCount 或历史', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  patchLedger(root);
  let calls = 0;
  let fail = true;
  const recordRun = store.recordRun.bind(store);
  store.recordRun = (...args: Parameters<JobsStore['recordRun']>): void => {
    recordRun(...args);
    if (fail) {
      fail = false;
      throw new Error('注入 recordRun 写后失败');
    }
  };
  const scheduler = new JobScheduler(store, async () => ({ summary: `副作用 ${++calls}` }), attempts);
  try {
    await scheduler.tick(new Date(clock.now));
    assert.equal(store.get('u1', job.id)?.runCount, 1);
    assert.equal(store.get('u1', job.id)?.nextRun, BASE);

    clock.now = BASE + 60_000;
    await scheduler.tick(new Date(clock.now));
    const after = store.get('u1', job.id)!;
    assert.equal(calls, 1);
    assert.equal(after.runCount, 1);
    assert.equal(after.history.length, 1);
    assert.equal(after.nextRun, BASE + SLOT_MS);
  } finally {
    scheduler.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：nextRun 失败与执行失败分开，启动保留旧槽且下一跳只补推进', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  patchLedger(root);
  let calls = 0;
  let fail = true;
  const setNextRun = store.setNextRun.bind(store);
  store.setNextRun = (username: string, id: string, value: number | undefined): void => {
    if (fail && value === BASE + SLOT_MS) {
      fail = false;
      throw new Error('注入 nextRun 写盘失败');
    }
    setNextRun(username, id, value);
  };
  const scheduler = new JobScheduler(store, async () => ({ summary: `副作用 ${++calls}` }), attempts);
  let restarted: JobScheduler | undefined;
  try {
    await scheduler.tick(new Date(clock.now));
    assert.equal(store.get('u1', job.id)?.runCount, 1);
    assert.equal(store.get('u1', job.id)?.nextRun, BASE);
    assert.match(attempts.listForJob(job.id)[0]?.result?.error || '', /nextRun|推进/);
    scheduler.stop();

    const restartedStore = new JobsStore(root);
    const restartedAttempts = new ExecutionAttemptStore(root);
    restarted = new JobScheduler(restartedStore, async () => ({ summary: `副作用 ${++calls}` }), restartedAttempts);
    restarted.start();
    assert.equal(restartedStore.get('u1', job.id)?.nextRun, BASE, '启动刷新不得按当前墙钟吞掉待推进旧槽');
    clock.now = BASE + 60_000;
    await restarted.tick(new Date(clock.now));
    const after = restartedStore.get('u1', job.id)!;
    assert.equal(calls, 1);
    assert.equal(after.runCount, 1);
    assert.equal(after.history.length, 1);
    assert.equal(after.nextRun, BASE + SLOT_MS);
    assert.equal(restartedAttempts.listForJob(job.id)[0]?.result?.error, undefined);
  } finally {
    scheduler.stop();
    restarted?.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：旧版已正常 finish 但无运行记录的卡死槽按当前 dueAt 自愈，不重跑副作用', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  patchLedger(root);
  const lease = attempts.claim(job.id, 'u1', fireKey(new Date(BASE)));
  attempts.markRunning(lease.attemptId);
  attempts.finish(lease.attemptId, { summary: '旧版已经完成业务副作用' });
  let calls = 0;
  const scheduler = new JobScheduler(store, async () => ({ summary: `不得重跑 ${++calls}` }), attempts);
  try {
    await scheduler.tick(new Date(clock.now));
    const after = store.get('u1', job.id)!;
    assert.equal(calls, 0);
    assert.equal(after.runCount, 1);
    assert.equal(after.lastRun?.summary, '旧版已经完成业务副作用');
    assert.equal(after.lastRun?.attemptId, lease.attemptId);
    assert.equal(after.lastRun?.dueAt, BASE);
    assert.equal(after.nextRun, BASE + SLOT_MS);
  } finally {
    scheduler.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：执行器自身失败仍按 error 正常归档推进，不伪装成归档故障或无限重试', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  patchLedger(root);
  let calls = 0;
  const scheduler = new JobScheduler(store, async () => {
    calls += 1;
    throw new Error('模型业务执行失败');
  }, attempts);
  try {
    await scheduler.tick(new Date(clock.now));
    const after = store.get('u1', job.id)!;
    assert.equal(after.lastRun?.status, 'error');
    assert.equal(after.lastRun?.error, '模型业务执行失败');
    assert.equal(after.nextRun, BASE + SLOT_MS);
    const result = attempts.listForJob(job.id)[0]?.result as (Record<string, unknown> & { error?: string }) | undefined;
    assert.equal(result?.error, '模型业务执行失败');
    assert.equal(result && 'schedulerFinalization' in result, false);

    clock.now = BASE + 60_000;
    await scheduler.tick(new Date(clock.now));
    assert.equal(calls, 1);
    assert.equal(store.get('u1', job.id)?.runCount, 1);
  } finally {
    scheduler.stop();
    remove(root);
  }
});

function makeStale(root: string, attemptId: string): void {
  const file = path.join(root, 'jobs-attempts.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    attempts: Record<string, { ownerPid: number; heartbeatAt: number }>;
  };
  data.attempts[attemptId].ownerPid = 99999999;
  data.attempts[attemptId].heartbeatAt = Date.now() - 300_000;
  fs.writeFileSync(file, JSON.stringify(data));
}

function setLedgerSince(root: string, since: number): void {
  const file = path.join(root, 'jobs.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as { ledgerSince?: number };
  data.ledgerSince = since;
  fs.writeFileSync(file, JSON.stringify(data));
}

test('P1-SCHED-RECOVERY：running 已产生副作用后崩溃，恢复 tick 只补归档推进且绝不重跑', async (t) => {
  const { root, attempts, job, clock } = fixture(t);
  patchLedger(root);
  let calls = 0;
  let sideEffects = 0;
  const executor = async (): Promise<{ summary: string }> => {
    calls += 1;
    sideEffects += 1;
    return { summary: `业务副作用 ${calls}` };
  };
  const lease = attempts.claim(job.id, 'u1', fireKey(new Date(BASE)));
  attempts.markRunning(lease.attemptId);
  await executor();
  assert.equal(calls, 1);
  assert.equal(sideEffects, 1);
  makeStale(root, lease.attemptId);
  const restartedStore = new JobsStore(root);
  const restartedAttempts = new ExecutionAttemptStore(root);
  const scheduler = new JobScheduler(restartedStore, executor, restartedAttempts);
  try {
    scheduler.start();
    assert.equal(restartedAttempts.listForJob(job.id)[0]?.recovery?.decision, 'recovered_outcome_unknown');
    await scheduler.tick(new Date(clock.now));
    const recovered = restartedStore.get('u1', job.id)!;
    assert.equal(calls, 1, '结果不明的同一 fireKey 不得再次调用执行器');
    assert.equal(sideEffects, 1, '恢复只能补账本，不能重复业务副作用');
    assert.equal(recovered.runCount, 1);
    assert.equal(recovered.history.length, 1);
    assert.equal(recovered.lastRun?.attemptId, lease.attemptId);
    assert.match(recovered.lastRun?.error || '', /结果不明/);
    assert.match(recovered.lastRun?.error || '', /不自动重做|未自动重做/);
    assert.equal(recovered.nextRun, BASE + SLOT_MS);
    assert.equal(restartedAttempts.listForJob(job.id).length, 1, '恢复不得为旧槽另领 attempt');

    clock.now = BASE + SLOT_MS;
    await scheduler.tick(new Date(clock.now));
    assert.equal(calls, 2, '旧槽收口后，正常 cron 下一槽仍必须执行');
    assert.equal(sideEffects, 2);
  } finally {
    scheduler.stop();
    remove(root);
  }
});

test('P1-SCHED-RECOVERY：claimed 崩溃恢复为 recovered_retry 后允许同一槽重跑', async (t) => {
  const { root, attempts, job, clock } = fixture(t);
  patchLedger(root);
  const lease = attempts.claim(job.id, 'u1', fireKey(new Date(BASE)));
  makeStale(root, lease.attemptId);
  let calls = 0;
  const restartedStore = new JobsStore(root);
  const restartedAttempts = new ExecutionAttemptStore(root);
  const scheduler = new JobScheduler(restartedStore, async () => ({ summary: `安全重跑 ${++calls}` }), restartedAttempts);
  try {
    scheduler.start();
    assert.equal(restartedAttempts.listForJob(job.id)[0]?.recovery?.decision, 'recovered_retry');
    await scheduler.tick(new Date(clock.now));
    const after = restartedStore.get('u1', job.id)!;
    assert.equal(calls, 1, 'claimed 尚未调用执行器，恢复后必须允许重跑');
    assert.equal(after.lastRun?.summary, '安全重跑 1');
    assert.equal(after.runCount, 1);
    assert.equal(after.nextRun, BASE + SLOT_MS);
    const history = restartedAttempts.listForJob(job.id);
    assert.equal(history.length, 2);
    assert.ok(history.some((a) => a.recovery?.decision === 'recovered_retry'));
    assert.ok(history.some((a) => a.state === 'done' && !a.recovery));
  } finally {
    scheduler.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：手动运行写盘失败后跨重启只恢复原结果，随后仍可再次立即运行', async (t) => {
  const { root, store, attempts, clock } = fixture(t);
  const manual = store.create('u1', { name: '手动任务', schedule: '', prompt: '产生一次手动副作用' })!;
  let calls = 0;
  store.recordRun = (): void => {
    throw new Error('注入手动归档写盘失败');
  };
  const executor = async (): Promise<{ summary: string }> => ({ summary: `手动副作用 ${++calls}` });
  const first = new JobScheduler(store, executor, attempts);
  let restarted: JobScheduler | undefined;
  try {
    const failed = await first.runNow('u1', manual.id);
    assert.equal(failed.ok, false);
    assert.match(failed.error || '', /归档/);
    assert.equal(calls, 1);
    assert.equal(store.get('u1', manual.id)?.runCount, 0);
    first.stop();

    const restartedStore = new JobsStore(root);
    const restartedAttempts = new ExecutionAttemptStore(root);
    restarted = new JobScheduler(restartedStore, executor, restartedAttempts);
    restarted.start();
    const recovered = await restarted.runNow('u1', manual.id);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.summary, '手动副作用 1');
    assert.equal(calls, 1, '恢复待收尾时不得生成新 manual 键重复执行');
    const after = restartedStore.get('u1', manual.id)!;
    assert.equal(after.runCount, 1);
    assert.equal(after.history.length, 1);
    assert.equal(after.lastRun?.summary, '手动副作用 1');
    assert.equal(restartedAttempts.listForJob(manual.id).length, 1);

    clock.now += 1000;
    const next = await restarted.runNow('u1', manual.id);
    assert.equal(next.ok, true);
    assert.equal(next.summary, '手动副作用 2');
    assert.equal(calls, 2, '收尾完成后不得永久禁用手动立即运行');
    assert.equal(restartedStore.get('u1', manual.id)?.runCount, 2);
  } finally {
    first.stop();
    restarted?.stop();
    remove(root);
  }
});

test('P1-SCHED-FINALIZE：expired 已归档但推进失败时跨重启按原槽恢复，不重复记录或回投', async (t) => {
  const { root, store, attempts, job, clock } = fixture(t);
  setLedgerSince(root, BASE - 48 * 3600_000);
  const due = BASE - 25 * 3600_000;
  const expectedNext = nextRun(job.schedule, new Date(due))!;
  store.setNextRun('u1', job.id, due);
  let fail = true;
  const setNextRun = store.setNextRun.bind(store);
  store.setNextRun = (username: string, id: string, value: number | undefined): void => {
    if (fail && value === expectedNext) {
      fail = false;
      throw new Error('注入 expired 推进写盘失败');
    }
    setNextRun(username, id, value);
  };
  let calls = 0;
  let notifications = 0;
  const executor = async (): Promise<{ summary: string }> => {
    calls += 1;
    return { summary: 'expired 不应执行' };
  };
  const onExpired = async (): Promise<void> => {
    notifications += 1;
  };
  const first = new JobScheduler(store, executor, attempts, onExpired);
  let restarted: JobScheduler | undefined;
  try {
    await first.tick(new Date(clock.now));
    assert.equal(calls, 0);
    assert.equal(notifications, 1);
    assert.equal(store.get('u1', job.id)?.lastRun?.status, 'expired');
    assert.equal(store.get('u1', job.id)?.nextRun, due);
    first.stop();

    const restartedStore = new JobsStore(root);
    restarted = new JobScheduler(restartedStore, executor, new ExecutionAttemptStore(root), onExpired);
    restarted.start();
    assert.equal(restartedStore.get('u1', job.id)?.nextRun, due, '启动刷新不得绕过 expired 待推进状态');
    await restarted.tick(new Date(clock.now));
    const after = restartedStore.get('u1', job.id)!;
    assert.equal(after.nextRun, expectedNext);
    assert.equal(after.runCount, 1);
    assert.equal(after.history.length, 1);
    assert.equal(after.lastRun?.status, 'expired');
    assert.equal(notifications, 1, '只补推进，不重复回投过期说明');
    assert.equal(calls, 0);
  } finally {
    first.stop();
    restarted?.stop();
    remove(root);
  }
});
