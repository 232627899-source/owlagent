// ★frontend-u-01（2026-09-12 审查发现）：面板新建/改完任务后「下次运行时间」不自动刷新——
//   原先 nextRun 要等下一个调度 tick（最长一分钟）自愈才补上，面板立刻刷新看到的还是旧时间/空。
// 修复＝refreshNextRunFor：路由在建/改/停启后当场重算这一条。本文件钉死：
//   ①新建当场有 nextRun ②改名不碰账（真欠账保留）③改排期旧欠账作废、按新排期重算
//   ④暂停即清、恢复即补 ⑤一次性任务 runAt 口径（跑过则无）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { JobsStore, type Job } from '../../src/jobs/store.js';

function tmpJobs(): { store: JobsStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-refresh-nr-'));
  return { store: new JobsStore(dir), dir };
}

/** 一个**此刻绝不会命中**的 cron（北京时间当前小时 +3）：用例不受真实时钟影响、绝不偶发。 */
function cronNotNow(now = new Date()): string {
  const cstHour = new Date(now.getTime() + 8 * 3600_000).getUTCHours();
  return `0 ${(cstHour + 3) % 24} * * *`;
}

function mkScheduler(store: JobsStore): JobScheduler {
  // 执行器本组用例用不到（不 tick、不 runNow），给个绝不被调到的桩即可。
  return new JobScheduler(store, (() => Promise.resolve({ ok: true })) as never);
}

test('frontend-u-01①：新建任务当场就有 nextRun（不再等下一个 tick）', () => {
  const { store, dir } = tmpJobs();
  try {
    const sch = mkScheduler(store);
    const job = store.create('u', { name: '早会纪要', schedule: cronNotNow(), prompt: '整理' })!;
    assert.equal(job.nextRun, undefined, 'store 自建出来仍是空（刷新是调度器的事）');
    sch.refreshNextRunFor('u', job.id);
    const after = store.get('u', job.id)!;
    assert.ok(after.nextRun && after.nextRun > Date.now(), '当场补出未来的 nextRun');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frontend-u-01②：改名/改指令绝不碰账——真欠账原样保留（T142 命门不回退）', () => {
  const { store, dir } = tmpJobs();
  try {
    const sch = mkScheduler(store);
    const job = store.create('u', { name: '欠账任务', schedule: cronNotNow(), prompt: 'p' })!;
    // 造一笔真欠账：nextRun 在过去、没跑过（直接改盘把起账点压到更早，让它算「起账点之后的真欠账」）
    const debtAt = Date.now() - 3600_000;
    const f = path.join(dir, 'jobs.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf-8')) as { users: Record<string, Job[]>; ledgerSince?: number };
    d.ledgerSince = debtAt - 60_000;
    d.users['u'][0].nextRun = debtAt;
    fs.writeFileSync(f, JSON.stringify(d));
    sch.refreshNextRunFor('u', job.id); // 无 scheduleChanged＝改名档
    assert.equal(store.get('u', job.id)!.nextRun, debtAt, '真欠账必须原样留着等 tick 补跑，绝不被刷新抹掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frontend-u-01③：改排期 → 旧欠账作废、按新排期从下一跳记起', () => {
  const { store, dir } = tmpJobs();
  try {
    const sch = mkScheduler(store);
    const job = store.create('u', { name: '改时间', schedule: cronNotNow(), prompt: 'p' })!;
    const debtAt = Date.now() - 3600_000;
    const f = path.join(dir, 'jobs.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf-8')) as { users: Record<string, Job[]>; ledgerSince?: number };
    d.ledgerSince = debtAt - 60_000;
    d.users['u'][0].nextRun = debtAt;
    fs.writeFileSync(f, JSON.stringify(d));
    sch.refreshNextRunFor('u', job.id, { scheduleChanged: true });
    const after = store.get('u', job.id)!;
    assert.ok(after.nextRun && after.nextRun > Date.now(), '改了排期就按新排期重算到未来（旧时间的欠账不再追究）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frontend-u-01④：暂停当场清空 nextRun、恢复当场补回', () => {
  const { store, dir } = tmpJobs();
  try {
    const sch = mkScheduler(store);
    const job = store.create('u', { name: '停启', schedule: cronNotNow(), prompt: 'p' })!;
    sch.refreshNextRunFor('u', job.id);
    const filled = store.get('u', job.id)!.nextRun;
    assert.ok(filled, '先补出 nextRun');
    store.setEnabled('u', job.id, false);
    sch.refreshNextRunFor('u', job.id);
    assert.equal(store.get('u', job.id)!.nextRun, undefined, '暂停当场清空');
    store.setEnabled('u', job.id, true);
    sch.refreshNextRunFor('u', job.id);
    const restored = store.get('u', job.id)!.nextRun;
    assert.ok(restored && restored > Date.now(), '恢复当场补回未来时刻');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frontend-u-01⑤：一次性任务 nextRun＝runAt；跑过即无', () => {
  const { store, dir } = tmpJobs();
  try {
    const sch = mkScheduler(store);
    const runAt = Date.now() + 3600_000;
    const job = store.create('u', { name: '一次性', schedule: '', prompt: 'p', runAt } as never)!;
    sch.refreshNextRunFor('u', job.id);
    assert.equal(store.get('u', job.id)!.nextRun, runAt, '一次性任务的下次运行就是 runAt 本身');
    // 跑过（lastRun.at >= runAt）→ 无下次
    const f = path.join(dir, 'jobs.json');
    const d = JSON.parse(fs.readFileSync(f, 'utf-8')) as { users: Record<string, Job[]> };
    d.users['u'][0].lastRun = { at: runAt + 1000 } as never;
    fs.writeFileSync(f, JSON.stringify(d));
    sch.refreshNextRunFor('u', job.id, { scheduleChanged: true }); // 排期面变了才重算（绕开欠账保留分支）
    assert.equal(store.get('u', job.id)!.nextRun, undefined, '跑过的一次性任务没有下次');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
