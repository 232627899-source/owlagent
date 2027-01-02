import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp, { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { ChatJobManager, type ChatJob, type ChatJobOpts } from '../../src/chat/jobs.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { ChatWorkerPool, type ResidentWorker } from '../../src/chat/worker-pool.js';
import { FairGate } from '../../src/core/fair-gate.js';
import { MemoryStore } from '../../src/memory/store.js';

const openPlan = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'pending' }] });
const donePlan = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'done' }] });
const delta = JSON.stringify({ type: 'delta', text: '已完成一部分' });

class StubChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly stdinWrites: string[] = [];
  // 真起成功的子进程一定有进程号；池子只认带进程号的进程（没起成的不进池），桩照真实形态带一个。
  readonly pid = 4242;
  killed = false;
  exitCode: number | null = null;

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => { this.stdinWrites.push(String(chunk)); });
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const asChild = (child: StubChild): ChildProcessWithoutNullStreams => child as StubChild & ChildProcessWithoutNullStreams;

type JobsPrivate = {
  pool: ChatWorkerPool;
  spawnEngine(job: ChatJob, opts: ChatJobOpts): void;
  maybeAutoContinue(job: ChatJob): boolean;
  retryTimedOutRound(job: ChatJob, code: number | null): boolean;
  finalizeWithWechat(job: ChatJob): Promise<void>;
};

function makeOpts(convId: string): ChatJobOpts {
  return {
    username: 'A', workspaceKey: 'A', profileDir: 'default', convId, model: 'm',
    engineDir: '.', py: 'python', childEnv: {},
    payload: { providers: [], memory: null, messages: [{ role: 'user', content: '把任务做完' }] },
  };
}

function makeJob(id: string, plan = openPlan): ChatJob {
  return {
    id, username: 'A', workspaceKey: 'A', profileDir: 'default', convId: 'c-' + id,
    model: 'm', kind: 'chat', lines: [delta, plan], done: false, subs: new Set(),
    spawnOpts: makeOpts('c-' + id),
  };
}

function makeManager(tmp: string, gate: FairGate, useWorker = false): JobsPrivate {
  const mgr = new ChatJobManager(new MemoryStore(tmp));
  Object.assign(mgr, {
    engineGate: gate,
    useWorker,
    emit: (job: ChatJob, line: string) => {
      job.lines.push(line);
      for (const sub of job.subs) sub(line);
    },
    journalAppend: () => undefined,
    journalWrite: () => undefined,
    persistAppend: () => undefined,
    maybeAutoExtract: () => undefined,
    persistTurnToConversation: () => undefined,
  });
  return mgr as ChatJobManager & JobsPrivate;
}

function patchSpawn(factory: () => ChildProcessWithoutNullStreams): () => void {
  const real = cp.spawn;
  Reflect.set(cp, 'spawn', factory);
  syncBuiltinESMExports();
  return () => {
    Reflect.set(cp, 'spawn', real);
    syncBuiltinESMExports();
  };
}

async function withTmp(run: (tmp: string) => void | Promise<void>): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-slot-continuation-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    await run(tmp);
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function holdA(gate: FairGate, job: ChatJob) {
  const release = await gate.acquire('A').granted;
  let calls = 0;
  const slot = () => { calls += 1; release(); };
  job.releaseSlot = slot;
  return { slot, calls: () => calls };
}

function watchB(gate: FairGate, job: ChatJob, observe: () => void) {
  const ticket = gate.acquire('B');
  let started = false;
  let doneAtStart = false;
  let release: (() => void) | undefined;
  const settled = ticket.granted.then((rel) => {
    release = rel;
    started = true;
    doneAtStart = job.done;
    observe();
  }, () => undefined);
  return {
    ticket,
    settled,
    get started() { return started; },
    get doneAtStart() { return doneAtStart; },
    release: () => release?.(),
  };
}

async function waitFor(pred: () => boolean, ms = 2500): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('等待收尾/续跑超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function cleanupSlot(
  mgr: JobsPrivate,
  a: { slot: () => void },
  b: { ticket: { abort(): void }; settled: Promise<void>; release(): void },
): Promise<void> {
  b.ticket.abort();
  a.slot();
  await b.settled;
  b.release();
  mgr.pool.stopReaper();
}

test('P1-13 一次性 close：A 续跑窗口 B 不启动，最终 finish 后 B 才启动且 A 只释放一次', async () => {
  await withTmp(async (tmp) => {
    const gate = new FairGate(1);
    const mgr = makeManager(tmp, gate);
    const children: StubChild[] = [];
    let maxActive = gate.activeCount;
    const observe = () => { maxActive = Math.max(maxActive, gate.activeCount); };
    const restore = patchSpawn(() => {
      const child = new StubChild();
      children.push(child);
      observe();
      return asChild(child);
    });
    const job = makeJob('once');
    const a = await holdA(gate, job);
    const b = watchB(gate, job, observe);
    try {
      mgr.spawnEngine(job, makeOpts(job.convId));
      assert.equal(children.length, 1);
      children[0].emit('close', 0, null);
      await waitFor(() => job.autoTurns === 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const startedEarly = b.started;
      await waitFor(() => children.length === 2);
      const keptOriginalSlot = job.releaseSlot === a.slot;
      job.lines.push(donePlan);
      children[1].emit('close', 0, null);
      await waitFor(() => job.done && b.started);

      assert.equal(startedEarly, false, '续跑窗口不得先把名额给 B');
      assert.equal(b.doneAtStart, true, 'B 只能在 A 最终 finish 之后启动');
      assert.equal(keptOriginalSlot, true, '续跑必须沿用原 job.releaseSlot');
      assert.equal(a.calls(), 1, 'A 的释放函数只能调用一次');
      assert.ok(maxActive <= 1, `真实闸 active 不得超过 1，实得 ${maxActive}`);
    } finally {
      restore();
      await cleanupSlot(mgr, a, b);
    }
  });
});

test('P1-13 worker finishRound：续跑不占新名额，最终 finish 才放行 B', async () => {
  await withTmp(async (tmp) => {
    const gate = new FairGate(1);
    const mgr = makeManager(tmp, gate, true);
    const child = new StubChild();
    const worker: ResidentWorker = { child: asChild(child), busy: false, idleSince: Date.now() };
    mgr.pool.__workersForTest().set('A', worker);
    let maxActive = gate.activeCount;
    const observe = () => { maxActive = Math.max(maxActive, gate.activeCount); };
    const job = makeJob('worker-round');
    const a = await holdA(gate, job);
    const b = watchB(gate, job, observe);
    try {
      mgr.spawnEngine(job, makeOpts(job.convId));
      assert.equal(child.stdinWrites.length, 1);
      child.stdout.write(JSON.stringify({ type: 'job_done' }) + '\n');
      await waitFor(() => job.autoTurns === 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const startedEarly = b.started;
      await waitFor(() => child.stdinWrites.length === 2);
      const keptOriginalSlot = job.releaseSlot === a.slot;
      job.lines.push(donePlan);
      child.stdout.write(JSON.stringify({ type: 'job_done' }) + '\n');
      await waitFor(() => job.done && b.started);

      assert.equal(startedEarly, false, 'finishRound 不得在续跑决策前 release');
      assert.equal(b.doneAtStart, true);
      assert.equal(keptOriginalSlot, true);
      assert.equal(a.calls(), 1);
      assert.ok(maxActive <= 1);
    } finally {
      await cleanupSlot(mgr, a, b);
    }
  });
});

test('P1-13 worker onDown：异常后续跑仍持原名额，最终收尾不重复释放', async () => {
  await withTmp(async (tmp) => {
    const gate = new FairGate(1);
    const mgr = makeManager(tmp, gate, true);
    const first = new StubChild();
    mgr.pool.__workersForTest().set('A', { child: asChild(first), busy: false, idleSince: Date.now() });
    const replacements: StubChild[] = [];
    Object.assign(mgr.pool, {
      spawnWorker: (key: string): ResidentWorker => {
        const child = new StubChild();
        replacements.push(child);
        const worker = { child: asChild(child), busy: false, idleSince: Date.now() };
        mgr.pool.__workersForTest().set(key, worker);
        return worker;
      },
    });
    let maxActive = gate.activeCount;
    const observe = () => { maxActive = Math.max(maxActive, gate.activeCount); };
    const job = makeJob('worker-down');
    job.lines.push(JSON.stringify({ type: 'recoverable_restart' }));
    const a = await holdA(gate, job);
    const b = watchB(gate, job, observe);
    try {
      mgr.spawnEngine(job, makeOpts(job.convId));
      first.emit('close', 75, null);
      await waitFor(() => job.autoTurns === 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const startedEarly = b.started;
      await waitFor(() => replacements.length === 1 && replacements[0].stdinWrites.length === 1);
      job.lines.push(donePlan);
      replacements[0].stdout.write(JSON.stringify({ type: 'job_done' }) + '\n');
      await waitFor(() => job.done && b.started);

      assert.equal(startedEarly, false, 'onDown 不得在续跑决策前 release');
      assert.equal(b.doneAtStart, true);
      assert.equal(a.calls(), 1);
      assert.ok(maxActive <= 1);
    } finally {
      await cleanupSlot(mgr, a, b);
    }
  });
});

async function verifyFinalRelease(
  tmp: string,
  id: string,
  mutate: (job: ChatJob) => void,
  drive: (mgr: JobsPrivate, job: ChatJob) => void | Promise<void>,
): Promise<void> {
  const gate = new FairGate(1);
  const mgr = makeManager(tmp, gate);
  const job = makeJob(id);
  mutate(job);
  const a = await holdA(gate, job);
  let maxActive = gate.activeCount;
  const b = watchB(gate, job, () => { maxActive = Math.max(maxActive, gate.activeCount); });
  try {
    await drive(mgr, job);
    await waitFor(() => job.done && b.started);
    assert.equal(b.doneAtStart, true, `${id}：B 必须在最终 finish 后启动`);
    assert.equal(a.calls(), 1, `${id}：不得漏释放或重复释放`);
    assert.ok(maxActive <= 1);
  } finally {
    await cleanupSlot(mgr, a, b);
  }
}

test('P1-13 取消、不续跑、续跑上限都经最终 finish 释放', async () => {
  await withTmp(async (tmp) => {
    await verifyFinalRelease(tmp, 'cancelled', (job) => { job.cancelled = true; }, async (mgr, job) => {
      await mgr.finalizeWithWechat(job);
    });
    await verifyFinalRelease(tmp, 'no-continue', (job) => { job.lines = [delta, donePlan]; }, async (mgr, job) => {
      await mgr.finalizeWithWechat(job);
    });
    await verifyFinalRelease(tmp, 'limit', (job) => { job.autoTurns = 3; }, async (mgr, job) => {
      await mgr.finalizeWithWechat(job);
    });
  });
});

test('P1-13 一次性 error 异常收尾只释放一次', async () => {
  await withTmp(async (tmp) => {
    await verifyFinalRelease(tmp, 'engine-error', () => undefined, (mgr, job) => {
      const child = new StubChild();
      const restore = patchSpawn(() => asChild(child));
      try {
        mgr.spawnEngine(job, makeOpts(job.convId));
        child.emit('error', new Error('spawn/管道异常'));
      } finally {
        restore();
      }
    });
  });
});

test('P1-13 续跑 spawn 失败仍由 finish 释放并放行 B', async () => {
  await withTmp(async (tmp) => {
    await verifyFinalRelease(tmp, 'spawn-failure', () => undefined, (mgr, job) => {
      Object.assign(mgr, { spawnEngine: () => { throw new Error('测试注入 spawn 失败'); } });
      assert.equal(mgr.maybeAutoContinue(job), true);
    });
  });
});

test('P1-13 maybeAutoContinue 拒绝 done 作业，迟到 close 不得再起引擎', async () => {
  await withTmp(async (tmp) => {
    const mgr = makeManager(tmp, new FairGate(1));
    let spawned = 0;
    Object.assign(mgr, { spawnEngine: () => { spawned += 1; } });
    const job = makeJob('late-close');
    job.done = true;
    const continued = mgr.maybeAutoContinue(job);
    if (continued) job.cancelled = true;
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(continued, false);
    assert.equal(spawned, 0);
    mgr.pool.stopReaper();
  });
});

test('同一对话编号的旧计划按账号和角色分别续跑，单次收尾只读当前对话', async (t) => {
  await withTmp(async tmp => {
    const mgr = makeManager(tmp, new FairGate(1));
    const store = new ConversationStore(tmp);
    Object.assign(mgr, { conversations: store, spawnEngine: () => assert.fail('测试不能启动引擎') });
    const keys = ['alice', 'bob', 'alice-role'];
    for (const key of keys) {
      store.upsert(key, { id: 'c-same', title: key, updatedAt: 1, messages: [
        { role: 'assistant', content: '待核对', codingPlan: [{ status: 'pending', text: '校对轮组' }] },
      ] });
    }
    store.flushNow();
    const list = t.mock.method(store, 'list', () => assert.fail('不应全量读取'));
    const one = t.mock.method(store, 'getOne');
    for (const expected of [true, false]) {
      for (const workspaceKey of keys) {
        const job = makeJob('same');
        const identity = { workspaceKey, username: workspaceKey.split('-')[0] };
        Object.assign(job, identity, { lines: [delta] });
        Object.assign(job.spawnOpts!, identity);
        const result = mgr.maybeAutoContinue(job);
        job.cancelled = true;
        assert.equal(result, expected, workspaceKey);
      }
    }
    assert.equal(list.mock.callCount(), 0);
    assert.deepEqual(one.mock.calls.map(call => call.arguments[0]), keys);
  });
});

test('超时后不重做有外部效果的步骤，工具状态未明时不续跑和不发成品', async () => {
  await withTmp(async (tmp) => {
    const mgr = makeManager(tmp, new FairGate(1));
    const queued = makeJob('retry-first', donePlan);
    const signal = JSON.stringify({ type: 'recoverable_restart' });
    queued.lines = [signal];
    let sends = 0;
    Object.assign(mgr, {
      media: { resolveByUrl() { sends++; return undefined; } },
      wechatGateway: {},
      spawnEngine: () => assert.fail('任务已经中断'),
    });
    assert.equal(mgr.retryTimedOutRound(queued, 75), true);
    assert.equal(mgr.retryTimedOutRound(queued, 75), false);
    queued.cancelled = true;
    for (const line of [
      '{"type": "tool", "name": "save"}',
      '{"path": "doc.pdf", "type": "file"}',
      '{"type": "delta", "text": "已写入半句"}',
      donePlan,
    ]) {
      const job = makeJob('acted');
      job.lines = [line, signal];
      assert.equal(mgr.retryTimedOutRound(job, 75), false, line);
      job.cancelled = true;
    }
    const uncertain = makeJob('unknown');
    uncertain.pendingTools = new Map([['publish', [Date.now()]]]);
    assert.equal(mgr.maybeAutoContinue(uncertain), false);
    for (const state of ['cancelled', 'failed', 'no-result', 'done']) {
      const job = makeJob('delivery-' + state, donePlan);
      job.autoSendWechat = true;
      job.producedFiles = [{ url: 'fake', name: 'report' }];
      if (state === 'cancelled') job.cancelled = true;
      if (state === 'failed') job.lines.push('{"type":"error","error":"引擎异常"}');
      if (state === 'no-result') job.pendingTools = uncertain.pendingTools;
      await mgr.finalizeWithWechat(job);
      assert.equal(sends, state === 'done' ? 1 : 0);
    }
  });
});
