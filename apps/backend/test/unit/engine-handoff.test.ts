/**
 * 看门狗换引擎（2026-12-23）：对话里的引擎卡死 → 停掉、重开一个从断点接着做。钉三件事：
 *  ① 旧引擎真的退出了才起新的——两个同时活着会写同一份断点；
 *  ② 旧引擎卡在原生代码里、到了上限还不退，也要把活接下去；它之后才到的输出、close、error 一律不许动新引擎正在做的这一轮
 *     （原先常驻工位这条路会把正在续做的一轮直接收尾：用户看到无声结束，新引擎的产出没人接）；
 *  ③ 换的途中用户点了停止，就不再重开。
 * 假子进程什么时候退出由用例决定，把时序一拍一拍摆出来；最后一条真起进程，验证不理会退出信号的也收得掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp, { type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { ChatJobManager, type ChatJob, type ChatJobOpts } from '../../src/chat/jobs.js';
import type { ChatJobGrants } from '../../src/chat/job-grants.js';
import type { ChatWorkerPool, ResidentWorker } from '../../src/chat/worker-pool.js';
import { stopEngineAndWait } from '../../src/core/engine-run.js';
import { issueKnowledgeGrant, resolveKnowledgeGrant, revokeKnowledgeGrant } from '../../src/knowledge/search-grants.js';
import { MemoryStore } from '../../src/memory/store.js';
import { renewFileLease } from '../../src/runtime/file-lease.js';

/** 真机上不可能有的进程号：停引擎会按进程号去查进程树，编一个像样的号可能正好是别人的进程。 */
let fakePid = 2_000_000_000;

class StubChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  stdinText = '';
  readonly pid = ++fakePid;
  readonly signals: unknown[] = [];
  killed = false;
  exitCode: number | null = null;
  /** 收到第一个信号时顺带发生的事。 */
  onSignal?: () => void;

  constructor() {
    super();
    this.stdin.on('data', (data: Buffer) => { this.stdinText += data.toString('utf8'); });
  }

  kill(signal?: unknown): boolean {
    this.signals.push(signal);
    this.killed = true;
    const first = this.onSignal;
    this.onSignal = undefined;
    first?.();
    return true;
  }

  say(event: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(event) + '\n');
  }

  quit(code = 0): void {
    this.exitCode = code;
    this.emit('close', code, null);
  }
}

const asChild = (child: StubChild): ChildProcessWithoutNullStreams => child as StubChild & ChildProcessWithoutNullStreams;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, ok: () => boolean, ms = 6_000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(10)) if (Date.now() > end) assert.fail('等不到：' + what);
}

type JobsPrivate = {
  grants: ChatJobGrants;
  pool: ChatWorkerPool;
  jobs: Map<string, ChatJob>;
  spawnEngine(job: ChatJob, opts: ChatJobOpts): void;
  onEngineNoProgress(job: ChatJob, child: ChildProcess): void;
  cancel(jobId: string, username: string, workspaceKey?: string): boolean;
};

const PLAN = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'pending' }] });

/** 起一个正在跑的作业；之后每次要起引擎，都给一个新的假子进程。route 选走常驻工位还是一次性进程。 */
async function withJob(route: '常驻工位' | '一次性进程', run: (h: {
  mgr: JobsPrivate; job: ChatJob; engines: StubChild[]; finishRound(engine: StubChild): void; text(): string; count(type: string): number;
}) => Promise<void>, grant?: { ticket: string; active(user: string, profile: string): boolean }): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-handoff-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  const engines: StubChild[] = [];
  const next = (): StubChild => { const c = new StubChild(); engines.push(c); return c; };
  const realSpawn = cp.spawn;
  Reflect.set(cp, 'spawn', () => asChild(next()));
  syncBuiltinESMExports();
  try {
    const made = new ChatJobManager(new MemoryStore(tmp));
    Object.assign(made, {
      useWorker: route === '常驻工位',
      emit: (job: ChatJob, line: string) => { job.lines.push(line); },
      journalAppend: () => undefined,
      journalWrite: () => undefined,
      persistAppend: () => undefined,
      maybeAutoExtract: () => undefined,
      persistTurnToConversation: () => undefined,
    });
    const mgr: JobsPrivate = made as ChatJobManager & JobsPrivate;
    Object.assign(mgr.pool, {
      spawnWorker: (key: string): ResidentWorker => {
        const w: ResidentWorker = { child: asChild(next()), busy: false, idleSince: Date.now() };
        mgr.pool.__workersForTest().set(key, w);
        return w;
      },
    });
    const opts: ChatJobOpts = {
      username: 'A', workspaceKey: 'A', profileDir: 'default', convId: 'c-1', model: 'm', engineDir: '.', py: 'python', childEnv: {},
      asrGen: { apiKey: 'test-asr-backend-only' },
      payload: { providers: [], memory: null, messages: [{ role: 'user', content: '把这批资料整理成知识库' }] },
    };
    const job: ChatJob = {
      id: 'handoff-1', username: 'A', workspaceKey: 'A', profileDir: 'default', convId: 'c-1', model: 'm', kind: 'chat',
      lines: [], done: false, subs: new Set(), kbResumable: true,
    };
    mgr.jobs.set(job.id, job);
    if (grant) {
      // 和 start 一样在首轮启动前绑定，文件租约由真实的 engineRequest 签发。
      opts.payload.kb_grant = grant.ticket;
      opts.payload.capabilityPermit = { expires_at: Date.now() - 1, fs: { enabled: true, actions: ['read'], roots: ['/work/A'] } };
      mgr.grants.attach(job, opts.payload, grant.active);
    }
    mgr.spawnEngine(job, opts);
    assert.equal(engines.length, 1, '前提：第一个引擎已经起来');
    // 直接检查两条启动路径写给引擎的字节，避免用源码格式推断凭据隔离。
    const input = JSON.parse(engines[0].stdinText);
    assert.equal(input.job_id, job.id);
    assert.equal(input.toolAuth.run_id, job.id);
    assert.ok(Array.isArray(input.toolAuth.tickets));
    assert.ok(!('asrGen' in input));
    assert.ok(!engines[0].stdinText.includes('test-asr-backend-only'));
    const events = (): Array<{ type?: string; text?: string }> => job.lines.map((l) => JSON.parse(l) as { type?: string; text?: string });
    await run({
      mgr, job, engines,
      finishRound: (engine) => {
        if (route === '常驻工位') engine.say({ type: 'job_done' });
        else { engine.say({ type: 'done' }); engine.quit(); }
      },
      text: () => events().filter((e) => e.type === 'delta').map((e) => e.text).join(''),
      count: (type) => events().filter((e) => e.type === type).length,
    });
    if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
  } finally {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

for (const route of ['常驻工位', '一次性进程'] as const) {
  test(route + '：计划交接始终只传一份累计正文，保留最初要求与之前交付标记', async () => {
    await withJob(route, async ({ job, engines, finishRound }) => {
      const snapshots: Array<{ messages: Array<{ role: string; content: string }>; plan_continuation?: boolean; plan_has_product?: boolean }> = [];
      for (let i = 0; i < 3; i++) {
        // 常驻工位可能重复使用同一条输入管道，按请求帧取样。
        const frames = () => engines.flatMap((e) => e.stdinText.split('\n').filter(Boolean));
        await waitFor('计划交接', () => frames().length > i);
        const engine = engines[engines.length - 1];
        snapshots.push(JSON.parse(frames()[i]));
        engine.say({ type: 'tool', name: 'coding_plan' });
        if (i === 1) job.lines.push(JSON.stringify({ type: 'file', name: '交接记录.docx' }));
        engine.say({ type: 'coding_plan', steps: [{ status: i === 2 ? 'done' : 'pending' }] });
        engine.say({ type: 'delta', text: ['甲', '乙', '丙'][i] });
        finishRound(engine);
      }
      await waitFor('计划完成', () => job.done);
      assert.deepEqual(snapshots.map((r) => !!r.plan_continuation), [false, true, true]);
      assert.deepEqual(snapshots.map((r) => !!r.plan_has_product), [false, false, true]);
      assert.deepEqual(snapshots.map((r) => r.messages.length), [1, 3, 3]);
      assert.deepEqual(snapshots[2].messages[0], snapshots[0].messages[0]);
      assert.deepEqual(snapshots[2].messages[1], { role: 'assistant', content: '甲乙' });
      assert.match(snapshots[2].messages[2].content, /2\/3/);
    });
  });

  test(`${route}：旧引擎还没退出就不起新的；它一退出马上接着做，两段正文都在同一轮里`, async () => {
    await withJob(route, async ({ mgr, job, engines, finishRound, text, count }) => {
      const [old] = engines;
      old.say({ type: 'delta', text: '前半段。' });
      await waitFor('前半段', () => text() === '前半段。');
      mgr.onEngineNoProgress(job, asChild(old));
      assert.ok(old.signals.length > 0, '卡死的引擎要当场收到停止');
      await sleep(1_200); // 比原来写死的 800 毫秒久
      assert.equal(engines.length, 1, '旧引擎还活着，不许起第二个：两个会同时写一份断点');
      assert.equal(job.done, false);

      old.quit();
      await waitFor('新引擎', () => engines.length === 2, 1_000);
      engines[1].say({ type: 'delta', text: '后半段。' });
      await waitFor('后半段', () => text().endsWith('后半段。'));
      finishRound(engines[1]);
      await waitFor('收尾', () => job.done);
      assert.equal(text(), '前半段。后半段。');
      assert.deepEqual([count('end'), count('error')], [1, 0]);
    });
  });

  test(`${route}：旧引擎到上限还不退 → 照样换新的；它迟到的输出、error、close 不许动新引擎这一轮`, async () => {
    await withJob(route, async ({ mgr, job, engines, finishRound, text, count }) => {
      const [old] = engines;
      mgr.onEngineNoProgress(job, asChild(old));
      await waitFor('到上限后换新引擎', () => engines.length === 2);
      assert.ok(old.signals.includes('SIGKILL'), '到上限要再强行结束一次');
      const [, fresh] = engines;
      assert.equal(job.child, asChild(fresh));

      old.say({ type: 'delta', text: '旧引擎迟到的话。' });
      old.say({ type: 'job_done' });
      await sleep(30);
      old.emit('error', new Error('旧引擎迟到的 error'));
      old.quit();
      await sleep(400); // 收尾里有异步的，多等一会儿再看
      assert.equal(job.done, false, '旧引擎迟到的退出把正在续做的一轮收尾了');
      assert.equal(job.child, asChild(fresh), '新引擎必须还接着这一轮');
      assert.equal(engines.length, 2, '也不许因此再多起一个');
      assert.deepEqual([count('end'), count('error')], [0, 0]);

      fresh.say({ type: 'delta', text: '新引擎做完了。' });
      await waitFor('新引擎的正文', () => text() === '新引擎做完了。');
      finishRound(fresh);
      await waitFor('收尾', () => job.done);
      assert.equal(text(), '新引擎做完了。', '旧引擎迟到的话不许混进来');
      assert.deepEqual([count('end'), count('error')], [1, 0]);
    });
  });

  test(`${route}：带着没做完的计划续跑也走同一套；停的那一下旧引擎当场报 error，也不许收尾`, async () => {
    await withJob(route, async ({ mgr, job, engines, finishRound, count }) => {
      const [old] = engines;
      job.kbResumable = false;
      job.lines.push(PLAN);
      old.onSignal = () => old.emit('error', new Error('kill EPERM'));
      mgr.onEngineNoProgress(job, asChild(old));
      assert.equal(job.autoTurns, 1);
      assert.equal(job.done, false);
      old.quit();
      await waitFor('新引擎', () => engines.length === 2, 1_000);
      assert.deepEqual([job.done, count('end'), count('error')], [false, 0, 0]);
      job.autoTurns = 3; // 续跑次数用完：这一轮做完就该正常收尾
      finishRound(engines[1]);
      await waitFor('收尾', () => job.done);
      assert.equal(count('end'), 1);
    });
  });
}

test('换引擎的途中用户点了停止 → 不再重开，这一轮照常收尾', async () => {
  await withJob('常驻工位', async ({ mgr, job, engines, count }) => {
    const [old] = engines;
    mgr.onEngineNoProgress(job, asChild(old));
    assert.equal(mgr.cancel(job.id, 'A'), true);
    old.quit();
    await waitFor('收尾', () => job.done);
    assert.equal(engines.length, 1, '停止之后绝不重开引擎');
    assert.equal(count('end'), 1);
  });
});

test('作业已经收尾之后，旧进程才到的 close 不再补第二个结束', async () => {
  await withJob('一次性进程', async ({ mgr, job, engines, count }) => {
    const [old] = engines;
    job.kbResumable = false; // 不能续做：如实报错、停掉，3 秒兜底强制收尾
    mgr.onEngineNoProgress(job, asChild(old));
    await waitFor('兜底收尾', () => job.done);
    old.say({ type: 'delta', text: '迟到的话' });
    old.quit();
    await sleep(50);
    assert.deepEqual([count('end'), count('error'), count('delta')], [1, 1, 0]);
  });
});

test('等旧引擎退出：真进程不理会退出信号也收得掉；没起来过的、已经退了的不等；一直不退的到上限就放行', { timeout: 30_000 }, async (t) => {
  const child = cp.spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } });
  await once(child.stdout, 'data');
  assert.equal(await stopEngineAndWait(child, 15_000), true);
  assert.ok(child.exitCode !== null || child.signalCode !== null, '返回时进程必须真的没了');
  assert.equal(await stopEngineAndWait(child, 15_000), true, '已经退了的不等');

  const never = new StubChild();
  const t0 = Date.now();
  assert.equal(await stopEngineAndWait(asChild(never), 100), false);
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(never.listenerCount('close'), 0, '不等了就把监听摘掉');
});

for (const [route, exit] of [
  ['一次性进程', '正常续跑'], ['常驻工位', '回退一次性进程'],
  ['一次性进程', '异常退出续跑'], ['常驻工位', '异常退出续跑'],
  ['一次性进程', '超时重试'], ['常驻工位', '超时重试'],
] as const) {
  const fallback = exit === '回退一次性进程';
  const title = fallback ? '常驻工位被占用，交接期间清扫过期票后回退一次性进程' : route + exit;
  test(title + '仍能检索原工作区并续签文件，结束后两票失效', async () => {
    const scope = { account: 'A', workspaceKey: 'A', channel: 'web' as const, ctxWindow: 8192 };
    const ticket = issueKnowledgeGrant(scope);
    const active = (user: string, profile: string) => user === 'A' && profile === 'default';
    const later = Date.now() + 8 * 3600_000;
    try {
      await withJob(route, async ({ mgr, job, engines, finishRound, count }) => {
        const [first] = engines;
        const { fileLease: oldLease, kb_grant: firstGrant } = JSON.parse(first.stdinText);
        assert.equal(firstGrant, ticket);
        assert.ok(oldLease && renewFileLease(job.id, oldLease, active));
        assert.deepEqual(resolveKnowledgeGrant(ticket, later), scope);

        if (exit === '超时重试') {
          // 常驻进程的 onDown 不取退出码，只能依赖引擎在退出前发出的超时事件。
          if (route === '常驻工位') first.say({ type: 'recoverable_restart' });
          first.quit(75);
        } else {
          first.say({ type: 'coding_plan', steps: [{ status: 'pending' }] });
          first.say({ type: 'delta', text: '第一批已整理。' });
          if (exit === '异常退出续跑') first.quit(1);
          else finishRound(first);
        }
        // 换轮定时器尚未触发时取样，等作业真正收尾后再断言，以免失败时定时器跳出假引擎环境。
        const pending = [exit === '超时重试' ? job.tempRestarts : job.autoTurns, job.done, engines.length];
        const paused = resolveKnowledgeGrant(ticket, later);
        const oldRenewal = renewFileLease(job.id, oldLease, active);
        const other = issueKnowledgeGrant({ ...scope, account: 'B', workspaceKey: 'B' }, later);
        revokeKnowledgeGrant(other);
        const worker = fallback && mgr.pool.get(job.username);
        const available = !!worker && !worker.busy;
        if (worker) {
          worker.busy = true;
          worker.activeJobId = 'another-conversation';
        }

        await waitFor('续跑引擎收到请求', () => !!engines[1]?.stdinText);
        const next = engines[1];
        const input = JSON.parse(next.stdinText);
        const scoped = resolveKnowledgeGrant(input.kb_grant, later + 1);
        const renewed = renewFileLease(job.id, input.fileLease, active);
        const stale = renewFileLease(job.id, oldLease, active);
        next.say({ type: 'coding_plan', steps: [{ status: 'done' }] });
        next.say({ type: 'delta', text: '第二批已整理。' });
        if (fallback) { next.say({ type: 'done' }); next.quit(); }
        else finishRound(next);
        await waitFor('续跑收尾', () => job.done);

        assert.deepEqual(pending, [1, false, 1]);
        assert.equal(paused, undefined, '换轮空窗不接受旧进程的知识调用');
        assert.equal(oldRenewal, undefined, '换轮空窗不接受旧进程的文件续签');
        if (fallback) assert.ok(available, '首轮必须先归还常驻工位');
        assert.equal(input.job_id, job.id);
        assert.equal('_env' in input, route === '常驻工位' && !fallback);
        assert.ok(input.fileLease && input.fileLease !== oldLease);
        assert.equal(stale, undefined, '首轮文件票不可被继续使用');
        assert.deepEqual(scoped, scope, '续跑必须保留原账号和工作区的知识库授权');
        assert.ok(renewed, '续跑引擎必须能续签当前作业的文件许可');
        assert.equal(renewFileLease(job.id, input.fileLease, active), undefined);
        assert.equal(resolveKnowledgeGrant(input.kb_grant), undefined);
        assert.deepEqual([engines.length, count('end'), count('error')], [2, 1, 0]);
      }, { ticket, active });
    } finally {
      revokeKnowledgeGrant(ticket);
    }
  });
}
