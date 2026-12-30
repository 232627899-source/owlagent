import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FairGate, GateAbortedError } from '../../src/core/fair-gate.js';
import { JobScheduler, RPA_STAGGER_STEP_SEC } from '../../src/jobs/scheduler.js';
import { JobsStore } from '../../src/jobs/store.js';

test('排队中删除队首和中间项后，放行顺序仍逐张符合最少占用、同数量先到先得', async () => {
  const gate = new FairGate(4);
  const active = await Promise.all(['u0', 'u0', 'u1', 'u2'].map(async key => ({key, release: await gate.acquire(key).granted})));
  const seen: number[] = [];
  const waiting: Array<{ id: number; key: string; result: Promise<() => void>; abort: () => void }> = [];
  for (let id = 0; id < 320; id++) {
    const key = 'u' + ((id * 7 + id % 5) % 19);
    const ticket = gate.acquire(key);
    const result = ticket.granted.then(release => { seen.push(id); return release; });
    if (id % 7 === 0 || id % 11 === 0) {
      ticket.abort();
      ticket.abort();
      await assert.rejects(result, GateAbortedError);
    } else {
      waiting.push({id, key, result, abort: ticket.abort});
    }
  }
  while (waiting.length) {
    const slot = waiting.length % active.length;
    const [leaving] = active.splice(slot, 1);
    const rank = (key: string) => active.filter(x => x.key === key).length;
    const next: (typeof waiting)[number] = waiting.reduce((a, b) => rank(b.key) < rank(a.key) ? b : a);
    waiting.splice(waiting.indexOf(next), 1);
    leaving.release();
    leaving.release();
    await Promise.resolve();
    assert.deepEqual(seen.splice(0), [next.id]);
    assert.equal(gate.waitingCount, waiting.length);
    next.abort();
    active.push({key: next.key, release: await next.result});
  }
  active.forEach(x => x.release());
  assert.equal(gate.activeCount, 0);
  assert.equal(new FairGate(Infinity).maxConcurrency, 1);
});

function fixture(t: TestContext, n: number) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-stagger-'));
  const store = new JobsStore(dir);
  const ran: string[] = [];
  const scheduler = new JobScheduler(store, async (_, job) => {
    ran.push(job.prompt);
    return {summary: 'ok'};
  });
  t.after(() => { scheduler.stop(); rmSync(dir, {recursive: true, force: true}); });
  for (let i = n; i > 0; i--) {
    store.create('me', {name: String(i), prompt: 'rpa_run_flow ' + i, schedule: '* * * * *'}, {force: true});
  }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 21, 0, 0, 0) });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return {store, ran, scheduler, advance};
}

const interval = RPA_STAGGER_STEP_SEC * 1000;

test('四个流程只需三次固定间隔，记录按批次偏移而非重复等待', async t => {
  const {store, ran, scheduler, advance} = fixture(t, 4);
  const pending = scheduler.tick();
  await advance(0);
  for (let finished = 1; finished < 4; finished++) {
    await advance(interval - 1);
    assert.equal(ran.length, finished);
    await advance(1);
    assert.equal(ran.length, finished + 1);
  }
  await pending;
  assert.match(store.list('me').find(j => j.name === '4')!.lastRun!.summary!, /错峰延迟 60 秒/);
});

test('错峰期间暂停、删除、改期的排队项不执行，改指令的任务使用最新配置', async t => {
  const {store, ran, scheduler, advance} = fixture(t, 5);
  const pending = scheduler.tick();
  await advance(0);
  assert.equal(ran.length, 1);
  const [, paused, deleted, changed, edited] = store.list('me');
  store.setEnabled('me', paused.id, false);
  store.remove('me', deleted.id);
  store.update('me', changed.id, {schedule: '0 2 * * *'});
  store.update('me', edited.id, {prompt: 'new instructions'});
  await advance(interval);
  await pending;
  assert.deepEqual(ran, ['rpa_run_flow 1', 'new instructions']);
});

test('关停立即唤醒错峰计时器，未执行的票在重启后继续', async t => {
  const {ran, scheduler, advance} = fixture(t, 2);
  const pending = scheduler.tick();
  await advance(0);
  assert.deepEqual(ran, ['rpa_run_flow 1']);
  scheduler.stop();
  await pending;
  await advance(interval);
  assert.deepEqual(ran, ['rpa_run_flow 1']);
  scheduler.start();
  await scheduler.tick();
  assert.deepEqual(ran, ['rpa_run_flow 1', 'rpa_run_flow 2']);
});

test('同批普通任务无需等待其他账号的流程错峰，新加入的任务能唤醒队列且不重置错峰时间', async t => {
  const {store, ran, scheduler, advance} = fixture(t, 3);
  store.create('other', {name: '文档', prompt: '整理文档', schedule: '* * * * *'}, {force: true});
  const pending = scheduler.tick();
  await advance(0);
  assert.ok(ran.includes('整理文档'), '同批文档被流程挡住');
  assert.ok(ran.includes('rpa_run_flow 1'));
  assert.equal(ran.length, 2);
  await advance(5000);
  store.create('other', {name: '汇报', prompt: '生成汇报提纲', schedule: '* * * * *'}, {force: true});
  await scheduler.tick();
  await advance(0);
  assert.equal(ran.at(-1), '生成汇报提纲', '新到的普通任务不需要等流程结束');
  await advance(interval - 5001);
  assert.equal(ran.length, 3);
  await advance(1);
  assert.equal(ran.at(-1), 'rpa_run_flow 2');
  await advance(interval);
  await pending;
  assert.equal(ran.at(-1), 'rpa_run_flow 3');
  assert.equal(new Set(ran).size, 5);
});
