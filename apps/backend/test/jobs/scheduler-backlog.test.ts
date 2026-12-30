// ★T142 定时任务补跑账本 · 迟到标注 · 立即运行归队 · 反问不算成功 —— 错过的到点要有账可查、该补的要真补上。
// 门禁钉死：①上一批占着闸时到期的任务**进队列不丢**、跑完立刻续跑并标注迟到；②停机 2 小时回来每个错过任务恰补 1 次；
// ③欠账**不前推**（这是补跑能不能成立的命门）；④升级前的历史陈账只前移、不追溯（升级当天不炸用户）；
// ⑤cron 迟到超阈值不补这一跳但**绝不静默**（记 expired + 回投说明 + 面板可手动补）；⑥阈值只放宽不收紧；
// ⑦runAt 一次性任务永不过期、迟到 48 小时照跑 1 次；⑧密度闸不被账本架空；⑨缺 nextRun 自愈；⑩⑪两个纯函数；⑫关停即收手。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler, lateNote, lateMaxHours, isIncomplete } from '../../src/jobs/scheduler.js';
import { JobsStore, type Job } from '../../src/jobs/store.js';

function tmpJobs(): { store: JobsStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-backlog-'));
  return { store: new JobsStore(dir), dir };
}

/** 直接改盘：造出「起账点在很久以前」的老库（否则新库的起账点＝此刻，所有过去时刻都算升级前陈账）。 */
function patchFile(dir: string, mut: (d: { users: Record<string, Job[]>; ledgerSince?: number }) => void): void {
  const f = path.join(dir, 'jobs.json');
  const d = JSON.parse(fs.readFileSync(f, 'utf-8')) as { users: Record<string, Job[]>; ledgerSince?: number };
  mut(d);
  fs.writeFileSync(f, JSON.stringify(d));
}

/** 一个**此刻绝不会命中**的 cron（按北京时间当前小时 +3）：让用例只走账本分支，不受真实时钟影响、绝不偶发。 */
function cronNotNow(now = new Date()): string {
  const cstHour = new Date(now.getTime() + 8 * 3600_000).getUTCHours();
  return `0 ${(cstHour + 3) % 24} * * *`;
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test('T142 纯函数 lateNote：准点不啰嗦；分钟/小时/天三档；HH:MM 按北京时间（与 fireKey 同一把尺）', () => {
  const t = Date.UTC(2026, 8, 1, 0, 5, 0); // 北京时间 08:05
  assert.equal(lateNote(undefined, t), '', '没有"应触发时刻"就没有迟到一说（手动运行绝不加前缀）');
  assert.equal(lateNote(t, t + 30_000), '', '差 30 秒＝准点，一个字都不加');
  assert.ok(lateNote(t, t + 7 * 60_000).includes('延迟 7 分钟'));
  assert.ok(lateNote(t, t + 3 * 3600_000).includes('延迟 3 小时'));
  assert.ok(lateNote(t, t + 48 * 3600_000).includes('延迟 48 小时'), '三天以内报小时（比"2 天"更有画面感）');
  assert.ok(lateNote(t, t + 100 * 3600_000).includes('延迟 4 天'));
  assert.ok(lateNote(t, t + 7 * 60_000).includes('本应 08:05 触发'), 'HH:MM 必须是北京时间（UTC+8）');
  assert.equal(lateMaxHours(), 24, '默认阈值 24 小时');
});

test('T142 纯函数 isIncomplete「反问不算成功」：0 产物 + 短问句才判；缺 products 一律不判（零回归）', () => {
  assert.equal(isIncomplete({ summary: '你想要哪个季度的？', products: 0 }), true);
  assert.equal(isIncomplete({ summary: '要发给张总吗', products: 0 }), true, '「吗/呢」收尾也是反问');
  assert.equal(isIncomplete({ summary: '你想要哪个季度的？' }), false, 'products 缺省＝未知，绝不判（mock 执行器零回归）');
  assert.equal(isIncomplete({ summary: '海报已做好', products: 1 }), false);
  assert.equal(isIncomplete({ error: '模型不可用', summary: '要继续吗？', products: 0 }), false, '出错就是 error，不抢 incomplete');
  assert.equal(isIncomplete({ summary: '报告正文'.repeat(60) + '你觉得呢？', products: 0 }), false, '长稿末尾一句反问＝成品，绝不误判');
  assert.equal(isIncomplete({ summary: '   ', products: 0 }), false);
});

test('T142 占闸不丢跳：上一批还在跑时到期的任务进队列，跑完立刻续跑，且运行记录如实标「本应…延迟」', async () => {
  const { store, dir } = tmpJobs();
  const calls: string[] = [];
  const d = deferred<{ summary: string }>();
  const sch = new JobScheduler(store, async (_u, job) => {
    calls.push(job.name);
    return job.name === 'A' ? d.promise : { summary: `${job.name} 完成` };
  });
  try {
    const now = Date.now();
    store.create('u1', { name: 'A', schedule: cronNotNow(), prompt: '长活' });
    store.create('u1', { name: 'B', schedule: cronNotNow(), prompt: '早报' });
    const a = store.list('u1').find((j) => j.name === 'A')!;
    const b = store.list('u1').find((j) => j.name === 'B')!;
    store.setNextRun('u1', a.id, now - 60_000); // A 欠一跳
    store.setNextRun('u1', b.id, now + 3600_000); // B 还没到点
    const p1 = sch.tick(new Date(now)); // A 入队并开跑（卡在 deferred 上）
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, ['A'], '这一跳只有 A 到期');
    // 闸被占着的这会儿 B 到期了——从前这一跳会被**整跳丢弃**，现在必须进队列
    const bDue = now - 5 * 60_000;
    store.setNextRun('u1', b.id, bDue);
    await sch.tick(new Date(now + 1000));
    assert.equal((sch as unknown as { queue: unknown[] }).queue.length, 1, 'B 必须在队列里等着（绝不丢跳）');
    assert.deepEqual(calls, ['A'], 'B 还没执行（串行闸仍在）');
    d.resolve({ summary: 'A 完成' });
    await p1; // A 跑完 → 排空循环立刻续跑 B（不必等下一跳）
    assert.deepEqual(calls, ['A', 'B'], 'A 跑完后 B 立即被补上');
    const bAfter = store.list('u1').find((j) => j.name === 'B')!;
    assert.equal(bAfter.lastRun?.status, 'ok');
    assert.ok(String(bAfter.lastRun?.summary).includes('本应'), '补跑必须如实标注本应几点触发');
    assert.ok(String(bAfter.lastRun?.summary).includes('延迟 5 分钟'), '延迟多久要说准');
    assert.equal(bAfter.lastRun?.dueAt, bDue, '运行记录留下"本应几点"，面板据它显示');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 停机 2 小时回来：每个错过的任务恰补跑 1 次、nextRun 正确前移，再跳不重复', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  const sch = new JobScheduler(store, async () => { n += 1; return { summary: '早报已出' }; });
  try {
    const now = Date.now();
    store.create('u1', { name: '早报', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    store.setNextRun('u1', j.id, now - 2 * 3600_000);
    await sch.tick(new Date(now));
    assert.equal(n, 1, '错过的那一跳恰补 1 次');
    const after = store.get('u1', j.id)!;
    assert.ok(String(after.lastRun?.summary).includes('延迟 2 小时'));
    assert.ok((after.nextRun || 0) > now, 'nextRun 已前移到未来（欠账还清）');
    await sch.tick(new Date(now + 1000));
    assert.equal(n, 1, '第二跳绝不重复补（跑过就是跑过）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 命门·欠账不前推：refreshNextRuns 遇到"过去的 nextRun 且这一跳没跑过"必须原样保留', () => {
  const { store, dir } = tmpJobs();
  const sch = new JobScheduler(store, async () => ({ summary: 'x' }));
  try {
    const now = Date.now();
    store.create('u1', { name: '早报', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    const owed = now - 2 * 3600_000;
    patchFile(dir, (d) => { d.ledgerSince = now - 10 * 3600_000; }); // 起账点在欠账之前＝这是真欠账
    store.setNextRun('u1', j.id, owed);
    sch.refreshNextRuns();
    assert.equal(store.get('u1', j.id)?.nextRun, owed, '欠账必须原样留着等补跑——一启动就抹平＝把停机期间的活全丢了');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 历史陈账不追溯：起账点之前的旧 nextRun 只前移、不记 expired、不回投（升级当天不炸用户）', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  let expiredCalls = 0;
  const sch = new JobScheduler(
    store,
    async () => { n += 1; return { summary: 'x' }; },
    undefined,
    async () => { expiredCalls += 1; },
  );
  try {
    const now = Date.now();
    store.create('u1', { name: '老任务', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    const since = store.ledgerSince(); // 新库＝此刻
    store.setNextRun('u1', j.id, since - 1000); // 比起账点还早＝升级前遗留的陈账
    sch.refreshNextRuns();
    const nr = store.get('u1', j.id)?.nextRun || 0;
    assert.ok(nr > now, '陈账被前移到未来（不追溯）');
    await sch.tick(new Date(now));
    assert.equal(n, 0, '陈账不补跑');
    assert.equal(expiredCalls, 0, '也不记 expired、不回投打扰用户');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 cron 迟到超 24 小时：这一跳不补，但绝不静默——记 expired + 回投 1 条说明 + 明写可手动立即运行', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  const notified: string[] = [];
  const sch = new JobScheduler(
    store,
    async () => { n += 1; return { summary: 'x' }; },
    undefined,
    async (_u, _j, text) => { notified.push(text); },
  );
  try {
    const now = Date.now();
    store.create('u1', { name: '陈货', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    patchFile(dir, (d) => { d.ledgerSince = now - 48 * 3600_000; });
    const due = now - 25 * 3600_000;
    store.setNextRun('u1', j.id, due);
    await sch.tick(new Date(now));
    assert.equal(n, 0, '迟到超阈值这一跳不跑（避免一堆陈货一起炸）');
    const after = store.get('u1', j.id)!;
    assert.equal(after.lastRun?.status, 'expired');
    assert.ok(String(after.lastRun?.summary).includes('本应'), '要说清本应几点');
    assert.ok(String(after.lastRun?.summary).includes('立即运行'), '必须给用户挽回路径（能力不丢）');
    assert.ok(String(after.lastRun?.summary).includes('下一跳'), '要说清下一跳照常执行');
    assert.equal(notified.length, 1, '恰回投 1 条说明（绝不静默过去）');
    const { nextRun } = await import('../../src/jobs/cron.js');
    const expectedNext = nextRun(j.schedule, new Date(due));
    assert.equal(after.nextRun, expectedNext, 'expired 也从本槽 dueAt 推进下一槽，不能按完成墙钟吞掉中间槽');
    sch.refreshNextRuns();
    assert.equal(store.get('u1', j.id)?.nextRun, expectedNext, '下一槽若也已到期，必须作为欠账保留');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 阈值只放宽不收紧：OWLAGENT_JOBS_LATE_MAX_HOURS=48 时，25 小时的欠账照样补跑', async () => {
  const { store, dir } = tmpJobs();
  const old = process.env.OWLAGENT_JOBS_LATE_MAX_HOURS;
  process.env.OWLAGENT_JOBS_LATE_MAX_HOURS = '48';
  let n = 0;
  const sch = new JobScheduler(store, async () => { n += 1; return { summary: 'x' }; });
  try {
    assert.equal(lateMaxHours(), 48);
    const now = Date.now();
    store.create('u1', { name: '陈货', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    patchFile(dir, (d) => { d.ledgerSince = now - 72 * 3600_000; });
    store.setNextRun('u1', j.id, now - 25 * 3600_000);
    await sch.tick(new Date(now));
    assert.equal(n, 1, '阈值调大后照补（只放宽不收紧）');
    assert.ok(String(store.get('u1', j.id)?.lastRun?.summary).includes('延迟 25 小时'));
  } finally {
    if (old === undefined) delete process.env.OWLAGENT_JOBS_LATE_MAX_HOURS;
    else process.env.OWLAGENT_JOBS_LATE_MAX_HOURS = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 一次性任务永不过期：runAt 迟到 48 小时仍执行 1 次并标注延迟小时数，跑完归「已完成」不再触发', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  const sch = new JobScheduler(store, async () => { n += 1; return { summary: '提醒：吃药' }; });
  try {
    const now = Date.now();
    store.create('u1', { name: '提醒吃药', schedule: '', prompt: '提醒我吃药', runAt: now + 60_000 });
    const j = store.list('u1')[0];
    patchFile(dir, (d) => { d.ledgerSince = now - 96 * 3600_000; d.users.u1[0].runAt = now - 48 * 3600_000; });
    await sch.tick(new Date(now));
    assert.equal(n, 1, '用户等的就是这一次——迟到多久都得跑');
    const after = store.get('u1', j.id)!;
    assert.ok(String(after.lastRun?.summary).includes('延迟 48 小时'), '如实标注迟到了多久');
    assert.equal(after.enabled, false);
    assert.ok(after.completedAt, '跑完归「已完成」');
    await sch.tick(new Date(now + 1000));
    assert.equal(n, 1, '一次性绝不重复触发');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 立即运行归队：手动试跑一次「还没到点」的一次性任务，约好的那个时刻照样响（绝不被试跑吞掉）', async () => {
  const { store, dir } = tmpJobs();
  const at: number[] = [];
  const sch = new JobScheduler(store, async () => { at.push(Date.now()); return { summary: '提醒：吃药' }; });
  try {
    const now = Date.now();
    store.create('u1', { name: '提醒吃药', schedule: '', prompt: '提醒我吃药', runAt: now + 30 * 60_000 });
    const j = store.list('u1')[0];
    sch.refreshNextRuns();
    await sch.runNow('u1', j.id); // 用户手点「立即运行」先试跑看看效果
    assert.equal(at.length, 1);
    const mid = store.get('u1', j.id)!;
    assert.equal(mid.enabled, true, '试跑绝不把还没到点的一次性任务就此收掉');
    assert.equal(mid.completedAt, undefined, '它还没"完成"——约的那个点还没到');
    assert.equal(mid.nextRun, mid.runAt, '面板上「下次运行」仍是约定的那个时刻（排期一点没乱）');
    assert.ok(!String(mid.lastRun?.summary).includes('本应'), '手动跑没有"迟到"一说，一个字都不加');
    // 到点了：照样触发那一次
    await sch.tick(new Date(now + 31 * 60_000));
    assert.equal(at.length, 2, '约好的那一刻必须照响（从前会因为"有过 lastRun"而永远不响）');
    const after = store.get('u1', j.id)!;
    assert.equal(after.enabled, false);
    assert.ok(after.completedAt, '这一次跑完才归「已完成」');
    await sch.tick(new Date(now + 32 * 60_000));
    assert.equal(at.length, 2, '之后绝不重复');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 安全护栏不被账本架空：最小间隔内的欠账一律不跑（防每分钟一跑烧额度）', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  const sch = new JobScheduler(store, async () => { n += 1; return { summary: 'x' }; });
  try {
    const now = Date.now();
    store.create('u1', { name: '密任务', schedule: '* * * * *', prompt: '汇总' });
    const j = store.list('u1')[0];
    store.recordRun('u1', j.id, { at: now - 120_000, status: 'ok', summary: '刚跑过' });
    store.setNextRun('u1', j.id, now - 60_000); // 账本上确实欠一跳
    await sch.tick(new Date(now));
    assert.equal(n, 0, '距上次运行不足最小间隔 → 账本分支同样不放行（补跑绝不解除密度上限）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 自愈：启用中的 cron 任务缺 nextRun（新建后没重启 / 暂停恢复后没人补）→ tick 就地补上，绝不永远不跑', async () => {
  const { store, dir } = tmpJobs();
  let n = 0;
  const sch = new JobScheduler(store, async () => { n += 1; return { summary: 'x' }; });
  try {
    const now = Date.now();
    store.create('u1', { name: '每日', schedule: cronNotNow(), prompt: '汇总' });
    const j = store.list('u1')[0];
    assert.equal(j.nextRun, undefined, '新建的任务此前 nextRun 恒空（重启前没人算）');
    await sch.tick(new Date(now));
    const after = store.get('u1', j.id)!;
    assert.ok((after.nextRun || 0) > now, 'tick 就地补上了 nextRun');
    assert.equal(n, 0, '补 nextRun 不等于现在就跑（补的是未来时刻）');
    // 暂停 → 恢复后 nextRun 被清空，同样能自愈
    store.setEnabled('u1', j.id, false);
    store.setNextRun('u1', j.id, undefined);
    store.setEnabled('u1', j.id, true);
    await sch.tick(new Date(now + 1000));
    assert.ok((store.get('u1', j.id)?.nextRun || 0) > now, '暂停恢复后照样补得上（既有漏跑一并修掉）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 反问不算成功：到点只回一句反问且 0 产物 → status=incomplete（不计失败，也绝不冒充成功）', async () => {
  const { store, dir } = tmpJobs();
  const sch = new JobScheduler(store, async () => ({ summary: '你想要哪个季度的报表？', products: 0 }));
  try {
    const now = Date.now();
    store.create('u1', { name: '季报', schedule: cronNotNow(), prompt: '出报表' });
    const j = store.list('u1')[0];
    store.setNextRun('u1', j.id, now - 60_000);
    await sch.tick(new Date(now));
    const after = store.get('u1', j.id)!;
    assert.equal(after.lastRun?.status, 'incomplete');
    assert.ok(String(after.lastRun?.summary).includes('你想要哪个季度的报表？'), '产出照常留存、照常投递——只是账面不记成功');
    assert.equal(after.runCount, 1, '跑过就是跑过，运行次数照记');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T142 关停即收手：队列里还没跑的项不再执行，也不被丢掉（重新启动接着跑）', async () => {
  const { store, dir } = tmpJobs();
  const calls: string[] = [];
  const d = deferred<{ summary: string }>();
  const sch = new JobScheduler(store, async (_u, job) => {
    calls.push(job.name);
    return job.name === 'j1' ? d.promise : { summary: 'ok' };
  });
  try {
    const now = Date.now();
    for (const name of ['j3', 'j2', 'j1']) store.create('u1', { name, schedule: cronNotNow(), prompt: name });
    for (const j of store.list('u1')) store.setNextRun('u1', j.id, now - 60_000);
    const p = sch.tick(new Date(now));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, ['j1'], '按 allJobs 顺序先跑第一条');
    sch.stop();
    d.resolve({ summary: 'ok' });
    await p;
    assert.deepEqual(calls, ['j1'], '关停后剩余项不再执行');
    assert.equal((sch as unknown as { queue: unknown[] }).queue.length, 2, '没跑的原样退回队列——绝不在关停时把活丢掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-11 单次执行跨三个 cron 槽：重启后按 dueAt 逐槽补跑、并发 1、每槽恰一次', async (t) => {
  const { store, dir } = tmpJobs();
  const { ExecutionAttemptStore } = await import('../../src/runtime/execution-attempt.js');
  const attempts = new ExecutionAttemptStore(dir);
  const base = Date.UTC(2026, 0, 1, 0, 0, 0); // 北京时间 08:00，之后每 10 分钟一个槽
  let now = base;
  t.mock.method(Date, 'now', () => now);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const executorStarted = new Promise<void>((r) => { started = r; });
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const executor = async (): Promise<{ summary: string }> => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (calls === 1) {
        started();
        await gate;
      }
      return { summary: `第 ${calls} 次完成` };
    } finally {
      active -= 1;
    }
  };
  const options = { heartbeatIntervalMs: 5 };
  const sch = new JobScheduler(store, executor, attempts, undefined, options);
  let restarted: JobScheduler | undefined;
  let firstTick: Promise<void> | undefined;
  try {
    const job = store.create('u1', { name: '十分报', schedule: '*/10 * * * *', prompt: '汇总' })!;
    patchFile(dir, (d) => { d.ledgerSince = base - 1000; });
    store.setNextRun('u1', job.id, base);
    firstTick = sch.tick(new Date(base));
    await executorStarted;

    for (const minutes of [10, 20, 30]) {
      now = base + minutes * 60_000;
      await sch.tick(new Date(now));
      assert.equal(calls, 1, '首次 executor 尚未收口时不得并发重跑');
    }
    now = base + 31 * 60_000;
    release();
    await firstTick;
    assert.equal(store.get('u1', job.id)?.lastRun?.dueAt, base);
    assert.equal(store.get('u1', job.id)?.nextRun, base + 10 * 60_000, '完成后必须先从本槽 dueAt 推进到紧邻下一槽');
    sch.stop();

    const restartedStore = new JobsStore(dir);
    const restartedAttempts = new ExecutionAttemptStore(dir);
    restarted = new JobScheduler(restartedStore, executor, restartedAttempts, undefined, options);
    restarted.start();
    assert.equal(restartedStore.get('u1', job.id)?.nextRun, base + 10 * 60_000, '重启预检/refresh 不得抹掉下一笔欠账');
    await restarted.tick(new Date(now));
    assert.equal(restartedStore.get('u1', job.id)?.lastRun?.dueAt, base + 10 * 60_000);

    now += 5 * 60_000; // 保持既有 MIN_INTERVAL=300s：距上次实际运行满 5 分钟再补下一槽
    await restarted.tick(new Date(now));
    assert.equal(restartedStore.get('u1', job.id)?.lastRun?.dueAt, base + 20 * 60_000);
    now += 5 * 60_000;
    await restarted.tick(new Date(now));

    const after = restartedStore.get('u1', job.id)!;
    const expectedDue = [base, base + 10 * 60_000, base + 20 * 60_000, base + 30 * 60_000];
    assert.deepEqual(after.history.slice().reverse().map((r) => r.dueAt), expectedDue, '原槽与跨过的三个槽各归档恰好一次');
    assert.equal(after.runCount, 4);
    assert.equal(calls, 4);
    assert.equal(maxActive, 1, '所有补跑继续共用串行闸');
    assert.equal(after.nextRun, base + 40 * 60_000, '下一槽仍留在 jobs.json，不按完成墙钟跳过');
    const ledger = restartedAttempts.listForJob(job.id);
    assert.equal(ledger.length, 4, '每个 cron 槽各有一条 attempt 台账');
    assert.ok(ledger.every((a) => a.state === 'done' && !a.recovery));
    await restarted.tick(new Date(now));
    assert.equal(calls, 4, '同一 now 重跳不得重复已经收口的槽');
  } finally {
    release();
    await firstTick;
    sch.stop();
    restarted?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
