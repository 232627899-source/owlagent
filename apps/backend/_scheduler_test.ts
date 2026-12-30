/* 离线回归测试：JobScheduler（模块8 调度器）——到点触发/同分钟去重/★firedKeys 删任务后清理(防长跑累积)/
   执行器报错不崩 tick。注入 mock store + mock executor，不碰真引擎。
   运行：cd apps/backend && npx tsx _scheduler_test.ts （置 backend 根，不进 dist；保留作回归守卫） */
import { JobScheduler } from './src/jobs/scheduler.js';
import type { JobsStore, Job, JobRun } from './src/jobs/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

function mkJob(id: string, schedule = '* * * * *'): Job {
  const now = Date.now();
  return {
    id,
    name: 'job' + id,
    schedule,
    prompt: 'p',
    output: '',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    runCount: 0,
    history: [],
  } as Job;
}
function mkStore(list: { username: string; job: Job }[]): JobsStore {
  return {
    allJobs: () => list.slice(),
    get: (u: string, id: string) => list.find((x) => x.username === u && x.job.id === id)?.job,
    recordRun: (_u: string, id: string, run: JobRun) => {
      const j = list.find((x) => x.job.id === id)?.job;
      if (j) {
        j.lastRun = run;
        j.runCount++;
        j.history.push(run);
      }
    },
    setNextRun: (_u: string, id: string, nr?: number) => {
      const j = list.find((x) => x.job.id === id)?.job;
      if (j) j.nextRun = nr;
    },
  } as unknown as JobsStore;
}

async function main() {
  // 1) 到点即触发执行器一次，firedKeys 记一笔
  let calls = 0;
  const list = [{ username: 'alice', job: mkJob('A') }];
  const sched = new JobScheduler(
    mkStore(list),
    async () => {
      calls++;
      return { summary: 'ok' };
    },
  );
  const fk = () => (sched as unknown as { firedKeys: Map<string, string> }).firedKeys;
  const now = new Date();
  await sched.tick(now);
  check('到点触发执行器一次', calls === 1);
  check('firedKeys 记下该任务', fk().has('A') && fk().size === 1);

  // 2) 同一分钟再 tick → 不重复触发（去重 + 最小间隔双保险）
  await sched.tick(now);
  check('同分钟不重复触发', calls === 1);

  // 3) ★删除任务后再 tick → firedKeys 中该任务被清理（防 24/7 长跑累积）
  list.length = 0;
  await sched.tick(new Date(now.getTime() + 60_000));
  check('删除任务后 firedKeys 被清理', fk().size === 0);

  // 4) 执行器报错 → 归档为 error、tick 不抛（护栏）
  let threw = false;
  const list2 = [{ username: 'bob', job: mkJob('B') }];
  const sched2 = new JobScheduler(mkStore(list2), async () => {
    throw new Error('boom');
  });
  try {
    await sched2.tick(new Date());
  } catch {
    threw = true;
  }
  check('执行器报错时 tick 不抛', !threw);
  check('错误被归档为 error', list2[0].job.lastRun?.status === 'error');

  console.log('ALL', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}
void main();
