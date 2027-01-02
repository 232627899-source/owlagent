// 常驻对话工作进程池·生命周期（T114·2026-09-05）：
//   ① 空闲回收只杀「busy=false 且空闲超 TTL」的——在飞的活绝不被打断；
//   ② OWLAGENT_CHAT_WORKER_IDLE_MS=0 ＝**永不回收**（本机单人场景保留全热·能力一点不丢）；
//   ③ 已死的进程顺手摘出池（下轮 prewarm 重拉）；
//   ④ 对外聚合零用户名（隐私口径与 FairGate.snapshot 一致），含名的快照只给单测与内部诊断。
// 用假 child（EventEmitter 桩）注入池，不真起进程——回收逻辑本身就是要验的东西，起真进程反而验不准。
import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ChatWorkerPool, type ResidentWorker } from '../../src/chat/worker-pool.js';

/**
 * 假子进程：产品代码要用到的那几样（once/removeListener/listenerCount 来自 EventEmitter，
 * 外加 stdout 行流、stdin 记账、killed/exitCode/kill）一样不少，别的一概不装。
 * stdinWrites 把「真写出去的那行 payload」留下来，测试据它断**对象**而不是断源码字面量。
 */
class StubChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdinWrites: string[] = [];
  readonly stdin = { write: (s: string): boolean => { this.stdinWrites.push(s); return true; } };
  // 真起成功的子进程一定有进程号；池子只认带进程号的进程（没起成的不进池），桩照真实形态带一个。
  readonly pid = 4242;
  killed = false;
  exitCode: number | null = null;
  kill(): boolean { this.killed = true; return true; }
}

/**
 * 桩 → 产品类型的**唯一一处**强制转换（全文件只留这一处）：
 * 类型抑制点也上棘轮（scripts/textgate-gate.mjs 判据 ⑥），能收成一处就别散着写好几处。
 */
const asChild = (s: StubChild): ResidentWorker['child'] => s as unknown as ResidentWorker['child'];

function fakeWorker(opts: { busy?: boolean; idleAgoMs?: number; dead?: boolean } = {}): ResidentWorker & { stub: StubChild } {
  const stub = new StubChild();
  stub.exitCode = opts.dead ? 0 : null;
  return { child: asChild(stub), stub, busy: !!opts.busy, idleSince: Date.now() - (opts.idleAgoMs ?? 0) };
}

function withEnv<T>(key: string, value: string | undefined, fn: () => T): T {
  const old = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  }
}

/**
 * 等一个异步收尾跑完：轮询到条件成立为止（最多 ms 毫秒）。
 * 为什么不用 await new Promise(r => setImmediate(r))：job_done 的收尾要跨若干个微任务/宏任务，
 * 只等一个 tick 在空闲机上恰好够、在 2 核 CI runner 上就晚（2026-10-18 审查：这条长期在远端红）。
 * 这里只是「多等一会儿再断言」，断言本身一条没松。
 */
async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}
test('空闲回收：超 TTL 的空闲进程被回收；busy 的一律不动；没到点的留着', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => new ChatWorkerPool());
  const m = pool.__workersForTest();
  const idleOld = fakeWorker({ idleAgoMs: 10 * 60_000 });
  const busyOld = fakeWorker({ busy: true, idleAgoMs: 10 * 60_000 });
  const idleFresh = fakeWorker({ idleAgoMs: 1_000 });
  m.set('u-idle-old', idleOld);
  m.set('u-busy', busyOld);
  m.set('u-fresh', idleFresh);
  const n = pool.reapOnce();
  assert.strictEqual(n, 1, '只回收那一个超时空闲的');
  assert.ok(!m.has('u-idle-old') && idleOld.child.killed, '超时空闲的被杀并摘出池');
  assert.ok(m.has('u-busy') && !busyOld.child.killed, '在飞的活绝不被回收打断（哪怕 idleSince 很旧）');
  assert.ok(m.has('u-fresh'), '没到 TTL 的照旧留着（下一条消息还是热的）');
});

test('OWLAGENT_CHAT_WORKER_IDLE_MS=0 ＝永不回收（本机单人场景保留全热，能力一点不丢）', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '0', () => new ChatWorkerPool());
  const m = pool.__workersForTest();
  const w = fakeWorker({ idleAgoMs: 999 * 60_000 });
  m.set('u', w);
  assert.strictEqual(pool.reapOnce(), 0, '设 0 就一个都不回收');
  assert.ok(m.has('u') && !w.child.killed, '进程原封不动（永远热着）');
});

test('已死的常驻进程被顺手摘出池（下一条请求由 prewarm 重拉）', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => new ChatWorkerPool());
  const m = pool.__workersForTest();
  m.set('u-dead', fakeWorker({ dead: true, idleAgoMs: 0 }));
  pool.reapOnce();
  assert.ok(!m.has('u-dead'), '已退出的进程不该继续占着池位');
});

test('markIdle 刷新空闲起点：刚干完活的进程绝不会被下一拍立刻回收', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => new ChatWorkerPool());
  const m = pool.__workersForTest();
  const w = fakeWorker({ busy: true, idleAgoMs: 99 * 60_000 });
  m.set('u', w);
  pool.markIdle(w);
  assert.strictEqual(w.busy, false);
  assert.strictEqual(pool.reapOnce(), 0, '刚转空闲的必须从现在起重新计时');
});

test('对外聚合零用户名（隐私红线）；含名快照只给单测，两者条数一致', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => new ChatWorkerPool());
  const m = pool.__workersForTest();
  m.set('用户', fakeWorker({ busy: true }));
  m.set('同事甲', fakeWorker({ idleAgoMs: 5_000 }));
  const agg = pool.aggregate();
  assert.deepStrictEqual({ count: agg.count, busy: agg.busy, idle: agg.idle }, { count: 2, busy: 1, idle: 1 });
  assert.ok(agg.maxIdleMs >= 5_000, '最长空闲如实报（运维据此判断该不该调 TTL）');
  const s = JSON.stringify(agg);
  assert.ok(!s.includes('用户') && !s.includes('同事甲') && !s.includes('username'), '对外聚合绝不含用户名/对话键（与 FairGate.snapshot 同一条隐私口径）');
  assert.strictEqual(pool.snapshot().length, agg.count, '含名快照与聚合数必须对得上（同一份池）');
});

test('回退开关 OWLAGENT_NO_CHAT_WORKER=1：常驻路整条关闭、prewarm 不起任何进程', () => {
  const pool = withEnv('OWLAGENT_NO_CHAT_WORKER', '1', () => new ChatWorkerPool());
  assert.strictEqual(pool.enabled, false, '一键回一次性进程（文档铁律）');
  pool.prewarm('u', { engineDir: '.', py: 'python', childEnv: {} });
  assert.strictEqual(pool.__workersForTest().size, 0, '关了就一个进程都不该拉起');
});

// ── P9（2026-09-07）· 常驻轮的**真跑**断言：把 regression-chat 里三条「签名/写法级」文本闸换成行为闸 ──
//   被换掉的原文（逐字）：
//     assert.match(jobs, /w\?\.busy\) return false;/,                                 '池忙必须回一次性 spawn（并发能力不降级）')
//     assert.match(jobs, /prewarm\(username: string/,                                 'ChatJobManager 必须提供 prewarm 预热')
//     assert.match(jobs, /removeListener\('close', onDown\)\.removeListener\('error', onDown\)/, 'finishRound 必须解绑 close/error')
//     assert.match(jobs, /_env: \{[\s\S]{0,200}?OWLAGENT_FS_ROOT/,                    'payload 必须带 _env 工作区')
//   它们钉的都是**源码长什么样**：给 prewarm 加个参数、把 w 改名成 worker、把 return false 换成
//   return NOT_POOLED——行为一个字没变，闸当场红。下面四条钉的是**发生了什么**：忙的时候到底有没有
//   走一次性路、一轮完了监听器数到底有没有回 0、真写出去的那行 payload 里 _env 到底带没带工作区根。
//   listenerCount 回 0 这条比原来那句字面强得多——原来那句只保证「源码里有这句解绑」，
//   即使解绑的是另一个函数引用（照样泄漏）它也照绿。
//
// 常驻进程用假 child（PassThrough 当 stdout、记账对象当 stdin）注入池：这一段要验的是后端侧的
// 收尾与回退，真起一个 chat-serve 反而把 pid 写进真实数据根的 engine-pids.json（单测不该动真实数据根）。
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ChatJobManager } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';
import { renewFileLease } from '../../src/runtime/file-lease.js';
import { bindActiveKnowledgeGrant, issueKnowledgeGrant, resolveKnowledgeGrant, revokeKnowledgeGrant } from '../../src/knowledge/search-grants.js';

type JobsPrivate = {
  pool: ChatWorkerPool;
  jobs: Map<string, Record<string, unknown>>;
  spawnEngineWorker(job: unknown, opts: unknown): boolean;
};
function mkManager(tmp: string): JobsPrivate {
  return new ChatJobManager(new MemoryStore(tmp)) as unknown as JobsPrivate;
}
function mkJob(id: string): Record<string, unknown> {
  return {
    id, username: 'u', workspaceKey: 'u', profileDir: '', convId: 'c-' + id,
    model: 'm', lines: [] as string[], done: false, kind: 'chat', external: true,
    subs: new Set<(l: string) => void>(),
  };
}
const OPTS = (fsRoot: string): Record<string, unknown> => ({
  engineDir: '.', py: 'python', childEnv: { OWLAGENT_FS_ROOT: fsRoot },
  payload: { messages: [{ role: 'user', content: '你好' }] },
});

test('池忙：同用户另一轮在飞时，常驻路必须**退出**让调用方走一次性 spawn（并发能力不降级）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-pool-busy-'));
  try {
    const mgr = mkManager(tmp);
    const busy = new StubChild();
    mgr.pool.__workersForTest().set('u', { child: asChild(busy), busy: true, idleSince: Date.now() });
    const job = mkJob('j-busy');
    mgr.jobs.set('j-busy', job);
    const took = mgr.spawnEngineWorker(job, OPTS(tmp));
    assert.strictEqual(took, false, '池忙必须回 false —— 调用方据此走一次性 spawn');
    assert.strictEqual(busy.stdinWrites.length, 0, '这一轮一个字节都不该写给在飞的那个常驻进程');
    assert.strictEqual(mgr.pool.__workersForTest().size, 1, '不该顺手再拉一个常驻进程');
    assert.strictEqual(busy.listenerCount('close'), 0, '没接手的轮不该往别人的进程上挂监听器');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('常驻轮收尾：job_done 后名额归还（busy 归 0）、close/error 监听器真回 0（防 MaxListeners 泄漏）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-pool-round-'));
  try {
    const mgr = mkManager(tmp);
    const child = new StubChild();
    const w: ResidentWorker = { child: asChild(child), busy: false, idleSince: Date.now() - 60_000 };
    mgr.pool.__workersForTest().set('u', w);
    const job = mkJob('j-round');
    mgr.jobs.set('j-round', job);

    const took = mgr.spawnEngineWorker(job, OPTS(path.join(tmp, 'ws')));
    assert.strictEqual(took, true, '池里有空闲常驻进程时必须走常驻路');
    assert.strictEqual(w.busy, true, '接了活就得占位');
    assert.strictEqual(child.listenerCount('close') + child.listenerCount('error'), 2, '在飞时各挂一个掉线监听');

    // 真写出去的那行 payload：断**对象**，不断源码字面量
    assert.strictEqual(child.stdinWrites.length, 1, 'payload 必须单行下发');
    const sent = JSON.parse(child.stdinWrites[0]) as { job_id?: string; _env?: Record<string, string> };
    assert.strictEqual(sent.job_id, 'j-round', 'payload 必须带作业号（引擎据它回 job_done）');
    assert.strictEqual(sent._env?.OWLAGENT_FS_ROOT, path.join(tmp, 'ws'), 'payload 必须带 _env 工作区根（常驻进程逐轮应用/回收）');

    // 喂 job_done 哨兵 → 收尾
    child.stdout.write(JSON.stringify({ type: 'job_done' }) + '\n');
    await waitFor(() => w.busy === false && child.listenerCount('close') === 0);
    assert.strictEqual(w.busy, false, 'job_done 后名额必须真归还（下一轮才用得上这个热进程）');
    assert.strictEqual(child.listenerCount('close'), 0, 'close 监听器必须真被摘掉');
    assert.strictEqual(child.listenerCount('error'), 0, 'error 监听器必须真被摘掉');
    assert.strictEqual(child.stdout.listenerCount('data'), 0, '行读取器也要摘干净（否则整轮闭包被扣住）');

    // 再跑一轮：监听器数不许累积（常驻进程跨轮不死，逐轮叠一对就会撞 MaxListeners）
    const job2 = mkJob('j-round-2');
    mgr.jobs.set('j-round-2', job2);
    assert.strictEqual(mgr.spawnEngineWorker(job2, OPTS(path.join(tmp, 'ws'))), true);
    assert.strictEqual(child.listenerCount('close') + child.listenerCount('error'), 2, '第二轮之后仍然只有一对，没有叠加');
    child.stdout.write(JSON.stringify({ type: 'job_done' }) + '\n');
    await waitFor(() => child.listenerCount('close') + child.listenerCount('error') === 0);
    assert.strictEqual(child.listenerCount('close') + child.listenerCount('error'), 0, '两轮跑完监听器数回 0');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('prewarm 的判定：没热就拉、已热不重拉、进程死了要重拉（钉行为，不钉签名）', () => {
  const pool = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => new ChatWorkerPool());
  const calls: string[] = [];
  const m = pool.__workersForTest();
  // 用桩替掉真起进程那一步：真拉一个 chat-serve 会把 pid 登记进真实数据根的 engine-pids.json，
  // 单测不该动真实数据根。这里要钉的是 prewarm「什么时候该拉、什么时候不该拉」的判定本身。
  Object.assign(pool, {
    spawnWorker: (u: string): ResidentWorker => {
      calls.push(u);
      const w = fakeWorker();
      m.set(u, w);
      return w;
    },
  });
  const opts = { engineDir: '.', py: 'python', childEnv: {} };
  pool.prewarm('u', opts);
  assert.deepStrictEqual(calls, ['u'], '池里没有热进程 → 必须拉一个');
  pool.prewarm('u', opts);
  assert.deepStrictEqual(calls, ['u'], '已经热着 → 绝不重复拉（重复拉＝每次请求多起一个 Python）');
  const dead = fakeWorker({ dead: true });
  m.set('u', dead);
  pool.prewarm('u', opts);
  assert.deepStrictEqual(calls, ['u', 'u'], '进程已死 → 下一次预热必须重拉');
});

test('空闲回收缺省按部署形态：本机 2 小时、云端（公开模式）15 分钟；env 显式给了照配（首响提速④·2026-09-22）', () => {
  const desktop = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', undefined, () => withEnv('OWLAGENT_PUBLIC_MODE', undefined, () => new ChatWorkerPool().idleTtlMs));
  assert.equal(desktop, 2 * 3600_000, '本机版：隔一两个小时再聊，工位还热着（真机账本 53% 的轮次隔 15 分钟以上才来）');
  const cloud = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', undefined, () => withEnv('OWLAGENT_PUBLIC_MODE', '1', () => new ChatWorkerPool().idleTtlMs));
  assert.equal(cloud, 15 * 60_000, '云端多客户：T114 的 15 分钟口径一字不变');
  const explicit = withEnv('OWLAGENT_CHAT_WORKER_IDLE_MS', '60000', () => withEnv('OWLAGENT_PUBLIC_MODE', undefined, () => new ChatWorkerPool().idleTtlMs));
  assert.equal(explicit, 60000, '显式配置永远最高优先级');
});

test('常驻进程没发 job_done 就退出，保留半句并报中断，释放名额且不重复报错', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-interrupted-'));
  try {
    const mgr = mkManager(tmp);
    for (const [index, reason] of ['signal', 'zero', 'fault', 'reported', 'cancelled'].entries()) {
      const child = new StubChild();
      const w: ResidentWorker = { child: asChild(child), busy: false, idleSince: Date.now() };
      mgr.pool.__workersForTest().set('u', w);
      const job = mkJob('j-interrupt-' + index);
      mgr.jobs.set(String(job.id), job);
      assert.ok(mgr.spawnEngineWorker(job, OPTS(path.join(tmp, 'ws'))));
      child.stdout.write(JSON.stringify({ type: 'delta', text: '已核对批次' }) + '\n');
      if (reason === 'reported') child.stdout.write(JSON.stringify({ type: 'error', error: '本轮已报告' }) + '\n');
      if (reason === 'cancelled') job.cancelled = true;
      if (reason === 'fault') child.emit('error', new Error('worker lost'));
      else child.emit('close', reason === 'zero' ? 0 : null, reason === 'zero' ? null : 'SIGKILL');
      await waitFor(() => job.done === true);
      const events = (job.lines as string[]).map(line => JSON.parse(line));
      assert.equal(events.find(e => e.type === 'delta')?.text, '已核对批次');
      assert.equal(events.filter(e => e.type === 'error').length, reason === 'cancelled' ? 0 : 1, reason);
      assert.equal(events.filter(e => e.type === 'end').length, 1);
      assert.equal(events.at(-1).type, 'end');
      assert.equal(child.listenerCount('close') + child.listenerCount('error') + child.stdout.listenerCount('data'), 0);
      assert.equal(w.busy, false);
      assert.equal(mgr.pool.__workersForTest().has('u'), false);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('长任务文件授权只续当前账号、当前子进程的这一轮，取消、收尾和换轮即失效', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-lease-'));
  try {
    const mgr = mkManager(tmp);
    let enabled = true;
    const active = (user: string, profile: string) => enabled && user === 'u' && profile === 'u/profile';
    const child = new StubChild();
    const worker: ResidentWorker = { child: asChild(child), busy: false, idleSince: Date.now() };
    mgr.pool.__workersForTest().set('u', worker);
    const job = { ...mkJob('long-a'), profileDir: 'u/profile', external: false, cancelled: false };
    mgr.jobs.set('long-a', job);
    const opts = OPTS(path.join(tmp, 'ws'));
    opts.payload = { capabilityPermit: { fs: { enabled: true, actions: ['read'], roots: [tmp] } }, messages: [] };
    assert.equal(mgr.spawnEngineWorker(job, opts), true);
    const { fileLease } = JSON.parse(child.stdinWrites[0]) as { fileLease: string };
    assert.ok(fileLease);
    const renew = () => renewFileLease('long-a', fileLease, active);
    assert.ok((renew() || 0) > Date.now());
    assert.equal(renewFileLease('other', fileLease, active), undefined);
    assert.equal(renewFileLease('long-a', 'wrong', active), undefined);
    enabled = false;
    assert.equal(renew(), undefined);
    enabled = true;
    job.cancelled = true;
    assert.equal(renew(), undefined);
    job.cancelled = false;
    job.profileDir = 'other';
    assert.equal(renew(), undefined);
    job.profileDir = 'u/profile';
    child.killed = true;
    assert.equal(renew(), undefined);
    child.killed = false;
    child.stdout.write('{"type":"job_done"}\n');
    await waitFor(() => !worker.busy);
    assert.equal(renew(), undefined);
    const other = { ...mkJob('long-b'), profileDir: 'u/profile', external: false };
    mgr.jobs.set('long-b', other);
    assert.equal(mgr.spawnEngineWorker(other, opts), true);
    assert.equal(renewFileLease('long-b', fileLease, active), undefined);
    child.stdout.write('{"type":"job_done"}\n');
    await waitFor(() => !worker.busy);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('超过六小时仍在执行的检索只能读取原角色，收尾、撤销和停用立即失效，普通票照常过期', () => {
  const scope = { account: 'u', workspaceKey: 'u:roleA', channel: 'web' as const, ctxWindow: 12345 };
  const later = 8 * 3600_000;
  const ticket = issueKnowledgeGrant(scope, 1);
  assert.equal(bindActiveKnowledgeGrant(ticket, 'u', 'u:roleB', () => true, 5), undefined);
  assert.equal(bindActiveKnowledgeGrant(ticket, 'v', 'u:roleA', () => true, 5), undefined);
  const end = bindActiveKnowledgeGrant(ticket, 'u', 'u:roleA', () => true, 5);
  assert.ok(end);
  const other = issueKnowledgeGrant(scope, 8);
  const unused = issueKnowledgeGrant(scope, later);
  assert.equal(resolveKnowledgeGrant(other, later), undefined);
  assert.deepEqual(resolveKnowledgeGrant(ticket, later), scope);
  end();
  assert.equal(resolveKnowledgeGrant(ticket, later + 5), undefined);
  revokeKnowledgeGrant(unused);
  let enabled = true;
  const key = issueKnowledgeGrant(scope, 15);
  assert.ok(bindActiveKnowledgeGrant(key, 'u', scope.workspaceKey, () => enabled, 16));
  enabled = false;
  assert.equal(resolveKnowledgeGrant(key, 17), undefined);
  enabled = true;
  assert.equal(bindActiveKnowledgeGrant(key, 'u', scope.workspaceKey, () => enabled, later), undefined);
  assert.equal(resolveKnowledgeGrant(key, later), undefined);
});
