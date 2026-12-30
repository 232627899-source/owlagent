import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FairGate, GateAbortedError, sharedEngineGate } from '../../src/core/fair-gate.js';
import { createJobExecutor } from '../../src/jobs/executor.js';
import { JobScheduler } from '../../src/jobs/scheduler.js';
import { JobsStore, type Job } from '../../src/jobs/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { inflightBreakdown } from '../../src/runtime/inflight.js';

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

test('同等占用时交互优先，连续三次让行后后台任务获准，两个队列分别保序', async () => {
  const gate = new FairGate(1);
  const release = await gate.acquire('owner').granted;
  const actual: string[] = [];
  const queued = ['b1','b2','f1','f2','f3','f4','f5','f6','f7'].map(id =>
    gate.acquire('same', id.startsWith('b') ? 'scheduled' : 'interactive').granted.then(done => {
      actual.push(id);
      done();
    }));
  release();
  await Promise.all(queued);
  assert.deepEqual(actual, ['f1','f2','f3','b1','f4','f5','f6','b2','f7']);
  assert.equal(gate.waitingCount, 0);
  assert.equal(gate.activeCount, 0);
});

test('跨队列先看用户已有占用，取消后台票不泄漏计数', async () => {
  const gate = new FairGate(2);
  const one = await gate.acquire('busy').granted;
  const two = await gate.acquire('other').granted;
  const cancelled = gate.acquire('new','scheduled');
  const bg = gate.acquire('new','scheduled');
  const fg = gate.acquire('busy');
  cancelled.abort();
  await assert.rejects(cancelled.granted, GateAbortedError);
  two();
  assert.equal(gate.runningFor('new'), 1);
  assert.equal(gate.waitingCount, 1);
  (await bg.granted)();
  (await fg.granted)();
  one();
  assert.equal(gate.activeCount, 0);
});

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'owl-job-retry-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('test', {
    type:'openai-compatible', name:'synthetic', baseURL:'http://127.0.0.1:1/v1', models:['demo'], apiKey:'synthetic',
  });
  const store = new JobsStore(root);
  store.create('test', {name:'demo', prompt:'测试', schedule:'* * * * *'}, {force:true});
  const job = store.list('test')[0]!;
  return { models, memory:new MemoryStore(root), store, job };
}

test('只有到点任务走后台队列，立即运行保持交互优先级', async t => {
  const {store, job} = fixture(t);
  const seen: boolean[] = [];
  const sch = new JobScheduler(store, async (_user, _job, ctx) => {
    seen.push(!!ctx?.scheduled);
    return {summary:'ok'};
  });
  t.after(() => sch.stop());
  await sch.tick();
  await sch.runNow('test', job.id);
  assert.deepEqual(seen,[true,false]);
});

test('两次退避共135秒不占引擎，保留关停登记并重新排队后才重试', async t => {
  const {models, memory, job} = fixture(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const gate = sharedEngineGate();
  const holds = await Promise.all(Array.from({length:gate.maxConcurrency-1}, (_,i) => gate.acquire('occupy'+i).granted));
  t.after(() => holds.forEach(release => release()));
  let rounds = 0;
  const exec = createJobExecutor(models,memory,{
    runEngine: async () => {
      assert.equal(gate.runningFor('test'), 1);
      return ++rounds < 3 ? {error:'temporary',transient:true} : {summary:'ok',fullText:'ok'};
    },
  });
  const done = exec('test',job,{scheduled:true});
  await nextTurn();
  for (const wait of [45_000,90_000]) {
    assert.equal(inflightBreakdown().scheduled, 1);
    assert.equal(gate.runningFor('test'), 0);
    const interactive = gate.acquire('interactive');
    assert.equal(interactive.admittedImmediately, true);
    const release = await interactive.granted;
    t.mock.timers.tick(wait-1);
    await nextTurn();
    assert.equal(gate.waitingCount, 0);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(gate.waitingCount, 1);
    assert.equal(gate.runningFor('test'),0);
    release();
    await nextTurn();
  }
  assert.equal((await done).error, undefined);
  assert.equal(rounds,3);
  assert.equal(gate.runningFor('test'),0);
  assert.equal(inflightBreakdown().scheduled,0);
});

test('镜像初始化失败也释放全局名额和运行登记', async t => {
  const {models, memory, job} = fixture(t);
  const exec = createJobExecutor(models,memory,{
    conversations: {} as never,
    chatJobs: { registerMirror() {throw new Error('mirror setup');} } as never,
    runEngine: async () => { throw new Error('unexpected execution'); },
  });
  const mirrored: Job = {...job,originWorkspaceKey:'test',originConvId:'synthetic'};
  await assert.rejects(exec('test',mirrored,{scheduled:true}), /mirror setup/);
  assert.equal(sharedEngineGate().runningFor('test'),0);
  assert.equal(inflightBreakdown().scheduled,0);
});

