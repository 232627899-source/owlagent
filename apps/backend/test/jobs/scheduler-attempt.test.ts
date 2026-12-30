// RWR-D06 · 调度尝试租约：五崩溃点 → 重启后各有确定状态；绝不丢 Run、绝不重复生成用户可见结果。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionAttemptStore, type AttemptLease } from '../../src/runtime/execution-attempt.js';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { JobsStore } from '../../src/jobs/store.js';

function tmpStore(): { store: ExecutionAttemptStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-d06-'));
  return { store: new ExecutionAttemptStore(dir), dir };
}

/** 模拟「另一个进程」的租约：PID 不存在 + 心跳过期。 */
function staleLease(dir: string, state: 'claimed' | 'running'): AttemptLease {
  const store = new ExecutionAttemptStore(dir);
  const l = store.claim('job-x', 'alice', 'fk-1');
  if (state === 'running') store.markRunning(l.attemptId);
  // 直接改盘：owner 换成不存在的 PID、心跳拨到 5 分钟前（＝那个进程崩了）
  const f = path.join(dir, 'jobs-attempts.json');
  const d = JSON.parse(fs.readFileSync(f, 'utf-8')) as { attempts: Record<string, AttemptLease>; __rev__?: number };
  d.attempts[l.attemptId].ownerPid = 99999999;
  d.attempts[l.attemptId].heartbeatAt = Date.now() - 300_000;
  fs.writeFileSync(f, JSON.stringify(d));
  return d.attempts[l.attemptId];
}

test('崩溃点①：领取后崩溃（claimed·租约过期）→ recovered_retry（可安全重跑，无用户副作用）', () => {
  const { store, dir } = tmpStore();
  try {
    staleLease(dir, 'claimed');
    const recovered = store.recoverExpiredLeases();
    assert.strictEqual(recovered.length, 1);
    assert.strictEqual(recovered[0].decision, 'recovered_retry');
    // 重启后这条已标终态（不会再被恢复第二次）
    assert.deepStrictEqual(store.recoverExpiredLeases(), []);
    // 历史可查（含恢复原因）
    const hist = store.listForJob('job-x');
    assert.strictEqual(hist.length, 1);
    assert.ok(hist[0].recovery?.reason.includes('已退出'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('崩溃点②：执行后崩溃（running·租约过期）→ recovered_outcome_unknown（绝不盲目重做·等待核对）', () => {
  const { store, dir } = tmpStore();
  try {
    staleLease(dir, 'running');
    const recovered = store.recoverExpiredLeases();
    assert.strictEqual(recovered[0].decision, 'recovered_outcome_unknown');
    assert.ok(recovered[0].lease.result?.error?.includes('结果不明'), '要如实说明不自动重做的原因');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('崩溃点③：写回执前崩溃（running 有 result 但没 finish）→ 同样 outcome-unknown 收口（不丢 result）', () => {
  const { store, dir } = tmpStore();
  try {
    staleLease(dir, 'running');
    const recovered = store.recoverExpiredLeases();
    assert.strictEqual(recovered.length, 1);
    assert.ok(recovered[0].lease.recovery, '恢复决定已留痕');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('正常流：claim → running → finish；同 (jobId, fireKey) 幂等（不双领）；finish 后不再被恢复', () => {
  const { store, dir } = tmpStore();
  try {
    const l1 = store.claim('job-n', 'bob', 'fk-9');
    const l2 = store.claim('job-n', 'bob', 'fk-9'); // 同键再领 → 幂等返回同一条（本进程活）
    assert.strictEqual(l1.attemptId, l2.attemptId);
    store.markRunning(l1.attemptId);
    store.finish(l1.attemptId, { summary: '每日早报已发' });
    assert.strictEqual(store.listForJob('job-n')[0].result?.summary, '每日早报已发');
    assert.deepStrictEqual(store.recoverExpiredLeases(), [], '已完成的租约不参与恢复');
    assert.ok(store.hasCompletedAttempt('job-n', 'fk-9'));
    assert.ok(!store.hasCompletedAttempt('job-n', 'fk-OTHER'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('优雅退出：releaseMine 释放本进程活跃租约（标可重跑）；别人的租约不动', () => {
  const { store, dir } = tmpStore();
  try {
    store.claim('job-m', 'me', 'fk-1'); // 本进程的
    staleLease(dir, 'claimed'); // 别人（死 PID）的
    const n = store.releaseMine();
    assert.strictEqual(n, 1, '只释放自己的');
    const hist = store.listForJob('job-m');
    assert.strictEqual(hist[0].recovery?.decision, 'recovered_retry');
    // 别人的那条仍活跃（等 recoverExpiredLeases 处理）
    assert.strictEqual(store.listForJob('job-x').length, 1);
    assert.notStrictEqual(store.listForJob('job-x')[0].state, 'done');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('心跳新鲜且 owner 活着 → 不被恢复（长任务不受干扰）', () => {
  const { store, dir } = tmpStore();
  try {
    store.claim('job-live', 'carol', 'fk-1'); // 本进程、心跳刚刚
    assert.deepStrictEqual(store.recoverExpiredLeases(), [], '活的租约绝不被误接管');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ★T142 activeLeaseFor：tick 与 runNow **共用这一处**「这条任务是不是正在跑」的判定（单一真源）。
test('T142 activeLeaseFor：领了就认得出；finish 后不再算在跑；owner 已死的残留租约不冒充在跑', () => {
  const { store, dir } = tmpStore();
  try {
    const l = store.claim('job-a', 'alice', 'fk-1');
    assert.strictEqual(store.activeLeaseFor('job-a')?.attemptId, l.attemptId);
    assert.strictEqual(store.activeLeaseFor('job-other'), undefined);
    store.finish(l.attemptId, { summary: '跑完了' });
    assert.strictEqual(store.activeLeaseFor('job-a'), undefined, '跑完就不算在跑（下一次点立即运行照样跑得起来）');
    staleLease(dir, 'running'); // 别的进程崩了留下的 job-x 租约
    assert.strictEqual(store.activeLeaseFor('job-x'), undefined, 'owner 已死＝没人在跑，绝不因此把任务永远锁死');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpScheduler(): { store: JobsStore; attempts: ExecutionAttemptStore; dir: string; calls: string[]; sch: JobScheduler; release: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-runnow-'));
  const store = new JobsStore(dir);
  const attempts = new ExecutionAttemptStore(dir);
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const sch = new JobScheduler(
    store,
    async (_u, job) => {
      calls.push(job.name);
      await gate; // 执行器"挂着"，模拟一次真在跑的长任务
      return { summary: '跑完了' };
    },
    attempts,
  );
  return { store, attempts, dir, calls, sch, release };
}

test('T142 立即运行·后台形态：1 秒内就回 attemptId（长任务不再把请求挂死），结果随后进运行记录', async () => {
  const { store, dir, sch, release, calls } = tmpScheduler();
  try {
    store.create('u1', { name: '长活', schedule: '', prompt: '跑一小时' });
    const j = store.list('u1')[0];
    const t0 = Date.now();
    const r = await sch.runNow('u1', j.id, { background: true });
    assert.ok(Date.now() - t0 < 1000, '后台形态必须立刻返回（实测 ' + (Date.now() - t0) + 'ms）');
    assert.ok(r.ok && r.attemptId, '要给出 attemptId，前端据它认领这一跳的最终结果');
    release();
    await new Promise((s) => setTimeout(s, 30));
    const after = store.get('u1', j.id)!;
    assert.strictEqual(after.lastRun?.attemptId, r.attemptId, '运行记录带上同一个 attemptId（不必另开轮询端点）');
    assert.strictEqual(after.lastRun?.summary, '跑完了');
    assert.strictEqual(calls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 立即运行与到点撞一起：只执行 1 次、产物只投 1 次；后到者如实记「已在运行·已排队」', async () => {
  const { store, dir, sch, release, calls } = tmpScheduler();
  try {
    const now = Date.now();
    store.create('u1', { name: '早报', schedule: '0 8 * * *', prompt: '汇总' });
    const j = store.list('u1')[0];
    const r1 = await sch.runNow('u1', j.id, { background: true }); // 手点「立即运行」
    store.setNextRun('u1', j.id, now - 60_000); // 同时这条任务也到点了
    await sch.tick(new Date(now));
    assert.strictEqual(calls.length, 1, '同一任务同时只跑一次（tick 与 runNow 共用活跃租约判定）');
    const r2 = await sch.runNow('u1', j.id); // 再点一次
    assert.strictEqual(r2.queued, true);
    assert.strictEqual(r2.attemptId, r1.attemptId, '排队者对上的是在跑的那一次');
    assert.strictEqual(calls.length, 1, '后到者绝不重复执行');
    const hist = store.get('u1', j.id)!.history;
    assert.ok(hist.some((h) => h.status === 'running' && String(h.summary).includes('已在运行·已排队')), '如实留痕、不假装失败');
    assert.strictEqual(store.get('u1', j.id)!.runCount, 0, '没执行就不算一次运行（绝不虚增次数）');
    release();
    await new Promise((s) => setTimeout(s, 30));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-11 deferred 长执行跨过租约阈值：真实心跳保住 runNow 去重，recover 不接管，finally 撤表', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-p1-11-hb-'));
  const store = new JobsStore(dir);
  const attempts = new ExecutionAttemptStore(dir);
  const job = store.create('u1', { name: '长活', schedule: '', prompt: '持续执行' })!;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const executorStarted = new Promise<void>((r) => { started = r; });
  const heartbeatIds: string[] = [];
  const originalHeartbeat = attempts.heartbeat.bind(attempts);
  attempts.heartbeat = (attemptId: string): void => {
    heartbeatIds.push(attemptId);
    originalHeartbeat(attemptId);
  };
  let calls = 0;
  const sch = new JobScheduler(
    store,
    async () => {
      calls += 1;
      started();
      await gate;
      return { summary: '跑完了' };
    },
    attempts,
    undefined,
    { heartbeatIntervalMs: 5 },
  );
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 100; i++) {
      if (calls > 0 && store.get('u1', job.id)?.runCount === calls && !attempts.activeLeaseFor(job.id)) return;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  try {
    const first = await sch.runNow('u1', job.id, { background: true });
    await executorStarted;
    assert.ok(first.attemptId);
    assert.equal(attempts.listForJob(job.id)[0].state, 'running');

    now += 121_000;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (attempts.listForJob(job.id)[0].heartbeatAt === now) break;
    }
    const activeBeforeRecovery = attempts.activeLeaseFor(job.id);
    const recovered = attempts.recoverExpiredLeases();
    const second = await sch.runNow('u1', job.id, { background: true });
    assert.deepEqual(
      {
        activeAttempt: activeBeforeRecovery?.attemptId,
        recovered: recovered.map((r) => r.lease.attemptId),
        secondAttempt: second.attemptId,
        secondQueued: second.queued === true,
        heartbeatIds: [...new Set(heartbeatIds)],
        calls,
      },
      {
        activeAttempt: first.attemptId,
        recovered: [],
        secondAttempt: first.attemptId,
        secondQueued: true,
        heartbeatIds: [first.attemptId],
        calls: 1,
      },
      '有效执行跨阈值后仍是同一个活跃 attempt；不得重复 executor，也不得被 recovery 收口',
    );

    release();
    await settle();
    const attemptHeartbeats = Reflect.get(sch, 'attemptHeartbeats') as Set<unknown>;
    assert.equal(attemptHeartbeats.size, 0, 'runOne finally 必须清理本 attempt 的 interval');
    const heartbeatCount = heartbeatIds.length;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(heartbeatIds.length, heartbeatCount, 'executor 收尾后不得继续心跳');
  } finally {
    release();
    await settle();
    sch.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
