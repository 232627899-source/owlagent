import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import cp, { type SpawnOptions } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as pause } from 'node:timers/promises';
import { runEngineToSummary } from '../../src/jobs/executor.js';
import { runEngineChat } from '../../src/channels/engine-chat.js';
import { abortLiveSession, clearLiveSession, createLiveFeeder, getLiveSession } from '../../src/channels/progress.js';
import { sharedEngineGate } from '../../src/core/fair-gate.js';

// 使用真的管道、退出码和 close 顺序，只替换引擎程序，不访问模型服务。
function engine(t: TestContext) {
  const spawn = cp.spawn;
  let code = 0, records: unknown[] = [], launches = 0;
  Reflect.set(cp, 'spawn', (file: string, args: string[], opts: SpawnOptions) => {
    if (args?.join(' ') !== '-m owlagent_engine.cli chat') return spawn(file, args, opts);
    launches++;
    const output = records.map(r => JSON.stringify(r)).join('\n');
    const script = 'process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(' +
      JSON.stringify(output) + ');process.exitCode=' + code + '})';
    return spawn(process.execPath, ['-e', script], { ...opts, stdio: 'pipe', windowsHide: true });
  });
  syncBuiltinESMExports();
  t.after(() => { Reflect.set(cp, 'spawn', spawn); syncBuiltinESMExports(); });
  return {
    set(exit: number, ...events: unknown[]) { code = exit; records = events; },
    launches: () => launches,
  };
}

const invoke = () => runEngineToSummary('python', process.cwd(), { ...process.env },
  { providers: [], messages: [], memory: '', logo: null });

test('定时任务只在明确可重试且没有操作或正文时重跑，退出和完整收尾严格区分', async t => {
  const stub = engine(t);
  const failure = { type: 'recoverable_restart', error: '临时不可用' };
  stub.set(75, { type: 'status', text: '正在准备' }, { type: 'heartbeat' }, failure);
  assert.equal((await invoke()).transient, true);
  for (const event of [{ type: 'tool', name: 'write' }, { type: 'delta', text: '已有结果' },
    { type: 'file', name: '报告.pdf' }, { type: 'future_operation' }]) {
    stub.set(75, event, failure);
    const r = await invoke();
    assert.equal(r.transient, false, event.type);
    assert.match(r.error || '', /未自动重复执行/);
  }
  stub.set(70, { type: 'delta', text: '内容中断' });
  assert.ok((await invoke()).error);
  stub.set(0, { type: 'status', text: '还在计算' });
  assert.match((await invoke()).error || '', /完成标记/);
  stub.set(0, { type: 'delta', text: '半稿' }, { type: 'turn_reset' }, { type: 'text', text: '终稿' }, { type: 'done' });
  assert.equal((await invoke()).fullText, '终稿');
});

test('等待共享引擎时停止，立即出队且绝不启动子进程', { timeout: 5000 }, async t => {
  const stub = engine(t);
  const gate = sharedEngineGate();
  const release: Array<() => void> = [];
  const f = createLiveFeeder('queue', 'case');
  t.after(() => { release.forEach(fn => fn()); clearLiveSession('queue', 'case'); });
  for (let i = 0; i < gate.maxConcurrency; i++) release.push(await gate.acquire('busy').granted);
  const pending = runEngineChat({}, undefined, 'queue', f);
  assert.equal(gate.snapshot().waitingCount, 1);
  assert.equal(abortLiveSession('queue', 'case'), true);
  assert.equal((await pending).aborted, true);
  assert.equal(gate.snapshot().waitingCount, 0);
  assert.equal(stub.launches(), 0);
});

test('外部通道重试等待不占引擎，停止立即返回。此前有副作用则不进入等待', { timeout: 9000 }, async t => {
  const stub = engine(t);
  const gate = sharedEngineGate();
  const f = createLiveFeeder('backoff', 'case');
  t.after(() => clearLiveSession('backoff', 'case'));
  const failure = { type: 'error', error: '服务正忙', transient: true };
  stub.set(75, failure);
  let waiting = false;
  const pending = runEngineChat({}, msg => { if (msg.includes('重试')) waiting = true; }, 'backoff', f);
  for (let i = 0; i < 250 && !waiting; i++) await pause(15);
  assert.ok(waiting);
  assert.equal(gate.snapshot().activeCount, 0);
  assert.equal(getLiveSession('backoff', 'case').generating, true);
  assert.equal(abortLiveSession('backoff', 'case'), true);
  assert.equal((await pending).aborted, true);
  assert.equal(getLiveSession('backoff', 'case').generating, false);
  assert.equal(stub.launches(), 1);
  stub.set(75, { type: 'tool', name: 'write' }, failure);
  const result = await runEngineChat({});
  assert.ok(result.error);
  assert.ok(!result.transient);
  assert.equal(stub.launches(), 2);
  assert.equal(gate.snapshot().activeCount, 0);
});

test('内部进度持续时不因半小时没有新增可见文字丢失直播，结束后过期回收', t => {
  const f = createLiveFeeder('quiet', 'case');
  t.after(() => clearLiveSession('quiet', 'case'));
  f.arm(() => {});
  f.status('正在整理');
  f.status('正在整理');
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 8 * 3600_000);
  assert.deepEqual(getLiveSession('quiet', 'case').statuses, ['正在整理']);
  f.delta('整理完成');
  f.disarm();
  f.finish();
  assert.equal(getLiveSession('quiet', 'case').text, '整理完成');
  clock.mock.mockImplementation(() => now + 9 * 3600_000);
  assert.equal(getLiveSession('quiet', 'case').active, false);
  assert.equal(abortLiveSession('quiet', 'case'), false);
});
