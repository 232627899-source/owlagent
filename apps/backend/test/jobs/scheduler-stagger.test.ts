// 定时错峰（2026-08-18）：同一分钟多个 RPA/流程任务自动拉开启动时刻——确定性 0/20/40 秒、绝不随机。
// 门禁钉死四条：①同分钟 3 个 RPA 任务偏移 0/20/40 秒；②单个 RPA 任务不偏移；③普通对话型任务不受影响；
// ④错峰秒数如实写进运行记录（「按错峰延迟 N 秒启动」）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler, rpaStaggerOffsets, isRpaJob, RPA_STAGGER_STEP_SEC } from '../../src/jobs/scheduler.js';
import { JobsStore, type Job } from '../../src/jobs/store.js';

function mkJob(id: string, prompt: string, cron = '* * * * *'): Job {
  return {
    id, name: id, schedule: cron, prompt, enabled: true,
    createdAt: 0, updatedAt: 0, runCount: 0, history: [],
  };
}

function tmpJobs(): { store: JobsStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-stagger-'));
  return { store: new JobsStore(dir), dir };
}

test('纯函数：同分钟 3 个 RPA 任务偏移 0/20/40 秒；普通任务不受影响；单任务不偏移', () => {
  assert.equal(RPA_STAGGER_STEP_SEC, 20, '错峰步长固定 20 秒');
  const r1 = mkJob('r1', 'rpa_run_flow 流程A'), r2 = mkJob('r2', 'rpa_run_flow 流程B'), r3 = mkJob('r3', 'rpa_run_flow 流程C');
  // ① 同分钟 3 个流程任务 → 0/20/40
  assert.deepEqual(rpaStaggerOffsets([{ username: 'a', job: r1 }, { username: 'a', job: r2 }, { username: 'a', job: r3 }]), [0, 20, 40]);
  // ② 单个流程任务 → 不偏移
  assert.deepEqual(rpaStaggerOffsets([{ username: 'a', job: r1 }]), [0]);
  // ③ 普通对话型任务夹在中间 → 一律 0，且不占 RPA 的序号
  const plain = mkJob('p1', '把今天的群消息整理成早报');
  assert.deepEqual(
    rpaStaggerOffsets([{ username: 'a', job: r1 }, { username: 'a', job: plain }, { username: 'a', job: r2 }]),
    [0, 0, 20],
    '普通任务不偏移、也不顶掉流程任务的错峰序号',
  );
  assert.ok(isRpaJob(r1) && !isRpaJob(plain), 'RPA 判定口径与日历一致（prompt 带 rpa_run_flow）');
});

test('tick 派发处真的等了 N×20 秒，且运行记录如实标注「按错峰延迟 N 秒启动」', async t => {
  const { store, dir } = tmpJobs();
  const ran: string[] = [];
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 7, 18) });
  const sch = new JobScheduler(
    store,
    async (_u, job) => {
      ran.push(job.name);
      return { summary: job.name + ' 完成' };
    },
  );
  try {
    // 造 2 个同分钟到点的 RPA 任务 + 1 个同分钟普通任务
    for (const id of ['s1', 's2']) store.create('u1', { name: id, schedule: '* * * * *', prompt: 'rpa_run_flow ' + id });
    store.create('u1', { name: 'p1', schedule: '* * * * *', prompt: '整理早报' });
    // allJobs 最近创建在前 → 顺序 [p1, s2, s1]：p1 偏移 0、s2 偏移 0（首个 RPA）、s1 偏移 20
    const dispatched = sch.tick();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(ran, ['p1', 's2']);
    t.mock.timers.tick(19999);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(ran.length, 2);
    t.mock.timers.tick(1);
    await dispatched;
    assert.deepEqual(ran, ['p1', 's2', 's1']);
    const jobs = store.list('u1');
    const s1 = jobs.find((j) => j.name === 's1')!;
    const s2 = jobs.find((j) => j.name === 's2')!;
    const p1 = jobs.find((j) => j.name === 'p1')!;
    assert.ok(String(s1.lastRun?.summary || '').includes('按错峰延迟 20 秒启动'), '第二个流程任务记录如实标注错峰');
    assert.ok(!String(s2.lastRun?.summary || '').includes('错峰'), '首个流程任务无错峰标注（没延迟就不标）');
    assert.ok(!String(p1.lastRun?.summary || '').includes('错峰'), '普通任务绝不受影响');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runNow 手动立即运行：绝不错峰、绝不加错峰标注', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, dir } = tmpJobs();
  const sch = new JobScheduler(store, async () => ({ summary: '手动跑完' }));
  try {
    store.create('u1', { name: 'm1', schedule: '', prompt: 'rpa_run_flow 手动' });
    const j = store.list('u1')[0];
    await sch.runNow('u1', j.id);
    assert.equal(store.list('u1')[0].lastRun?.summary, '手动跑完');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
