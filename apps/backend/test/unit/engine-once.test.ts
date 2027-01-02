/* 2026-10-18 架构审查 S1：一次性引擎子命令的统一骨架（chat/engine-once.ts）。
   六个封装共用同一段「起进程 → 逐行喂事件 → 超时杀树 → 关闭即定局」，这里钉住它的四条定局规则。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { onChildLines, onChildRawLines } from '../../src/core/engine-run.js';
import { runEngineOnce, type EngineOnceOpts } from '../../src/core/engine-once.js';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: Writable;
  kill: () => boolean;
  pid: number;
}

function fakeChild(written: string[]): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(chunk, _enc, cb) { written.push(String(chunk)); cb(); },
  });
  child.kill = () => true;
  child.pid = process.pid; // 假进程绝不触碰真实的外部 PID
  return child;
}

const config = () => ({ engineDir: process.cwd(), py: 'python', childEnv: {} });

test('文件事件 → resolve 出结果；stdin 收到请求体', async () => {
  const written: string[] = [];
  const child = fakeChild(written);
  const p = runEngineOnce<{ b64: string }>(
    {
      args: ['docedit'],
      payload: { op: 'x' },
      timeoutMs: 5000,
      label: 'engine·测试',
      fallbackError: '未生成文档',
      onEvent: () => {},
      pick: () => ({ b64: 'AAA' }),
    },
    { spawn: () => child as never, config },
  );
  child.stdout.write(JSON.stringify({ type: 'file', b64: 'AAA' }) + '\n');
  child.emit('close');
  assert.deepEqual(await p, { b64: 'AAA' });
  assert.equal(written.join(''), JSON.stringify({ op: 'x' }));
});

test('引擎回过 error → 用那句原文 reject（不吞成通用文案）', async () => {
  const child = fakeChild([]);
  const p = runEngineOnce<never>(
    {
      args: ['docedit'],
      payload: {},
      timeoutMs: 5000,
      label: 'engine·测试',
      fallbackError: '未生成文档',
      onEvent: () => {},
      pick: () => undefined,
    },
    { spawn: () => child as never, config },
  );
  child.stdout.write(JSON.stringify({ type: 'error', error: '那张图位置找不到' }) + '\n');
  child.emit('close');
  await assert.rejects(p, /那张图位置找不到/);
});

test('什么都没拿到 → 用兜底文案 reject', async () => {
  const child = fakeChild([]);
  const p = runEngineOnce<never>(
    {
      args: ['videoparse'],
      payload: {},
      timeoutMs: 5000,
      label: 'engine·测试',
      fallbackError: '没解析出视频',
      onEvent: () => {},
      pick: () => undefined,
    },
    { spawn: () => child as never, config },
  );
  child.emit('close');
  await assert.rejects(p, /没解析出视频/);
});

test('超时 → 杀树并 reject（不会永远挂着）', async () => {
  const child = fakeChild([]);
  let killed = false;
  child.kill = () => { killed = true; return true; };
  const p = runEngineOnce<never>(
    {
      args: ['videoparse'],
      payload: {},
      timeoutMs: 80,
      label: 'engine·测试',
      fallbackError: '没解析出视频',
      onEvent: () => {},
      pick: () => undefined,
    },
    { spawn: () => child as never, config },
  );
  await assert.rejects(p, /engine·测试/);
  assert.equal(killed, true, '超时必须真的去杀进程');
});

test('跨千块文件只出一行，中文跨字节、空行、CRLF 和无换行的尾帧保持原义', () => {
  const block = Buffer.alloc(8192, 65);
  for (const raw of [true, false]) {
    const out = new PassThrough();
    const lines: string[] = [];
    const reader = (raw ? onChildRawLines : onChildLines)(out, (s) => lines.push(s));
    for (const byte of Buffer.from('  图像🦉')) out.write(Buffer.from([byte]));
    for (let i = 0; i < 1024; i++) out.write(block);
    out.write('\r');
    out.write('\n\n  第二行 \r\n文件');
    out.write('名 ');
    assert.equal(lines[0], (raw ? '  ' : '') + '图像🦉' + 'A'.repeat(8192 * 1024) + (raw ? '\r' : ''));
    assert.deepEqual(lines.slice(1), raw ? ['', '  第二行 \r'] : ['第二行']);
    assert.equal(reader.takeRest(), '文件名 ');
    assert.equal(reader.takeRest(), '');
    out.end();
  }
});

function start(overrides: Partial<EngineOnceOpts<string>> = {}) {
  const child = fakeChild([]);
  let killed = 0, started = 0;
  let result: string | undefined;
  const events: string[] = [];
  child.kill = () => { killed++; return true; };
  const promise = runEngineOnce<string>({
    args: ['image-edit'], payload: { prompt: '清除标注' }, timeoutMs: 5000,
    label: '测试', fallbackError: '未收到结果',
    onEvent(ev) {
      if (typeof ev.text === 'string') {
        events.push(ev.text);
        result = ev.text;
      }
    },
    pick: () => result,
    ...overrides,
  }, { config, spawn: () => { started++; return child as never; } });
  return { child, promise, events, killed: () => killed, started: () => started };
}

test('无换行尾帧跨字节完整送达，诊断、空帧和非对象不进入业务回调', async () => {
  const fx = start();
  fx.child.stdout.write('diagnostic\nnull\n[]\n{"text":"开始"}\n');
  for (const b of Buffer.from('{"text":"结果🦉"}')) fx.child.stdout.write(Buffer.from([b]));
  fx.child.emit('close', 0);
  assert.equal(await fx.promise, '结果🦉');
  assert.deepEqual(fx.events, ['开始', '结果🦉']);
  assert.equal(fx.child.stdout.listenerCount('data'), 0);
  assert.equal(fx.child.stderr.listenerCount('data'), 0);
});

test('处理事件和读取结果的异常只影响对应请求，后续 close 不重复结算', async () => {
  const first = start({ onEvent() { throw new Error('格式损坏'); } });
  first.child.stdout.write('{}\n{}\n');
  first.child.emit('close');
  await assert.rejects(first.promise, /格式损坏/);
  assert.equal(first.killed(), 1);
  let picked = 0;
  const second = start({ pick() { picked++; throw new Error('写回不完整'); } });
  second.child.emit('close');
  second.child.emit('close');
  await assert.rejects(second.promise, /写回不完整/);
  assert.equal(picked, 1);
});

test('请求已取消或无法编码时不启动进程，执行期间断开只停一次且忽略迟到结果', async () => {
  const payload: Record<string, unknown> = {};
  payload.loop = payload;
  const bad = start({ payload });
  await assert.rejects(bad.promise, TypeError);
  assert.equal(bad.started(), 0);
  const client = Object.assign(new EventEmitter(), { destroyed: true });
  const early = start({ client });
  await assert.rejects(early.promise, { name: 'GateAbortedError' });
  assert.equal(early.started(), 0);
  client.destroyed = false;
  let picked = 0;
  const active = start({ client, pick() { picked++; return '过期'; } });
  client.emit('close');
  client.emit('close');
  active.child.stdout.write('{"text":"过期"}\n');
  active.child.emit('close');
  await assert.rejects(active.promise, { name: 'GateAbortedError' });
  assert.deepEqual(active.events, []);
  assert.equal(picked, 0);
  assert.equal(active.killed(), 1);
  assert.equal(client.listenerCount('close'), 0);
});

test('超时不会把 stderr 中的敏感信息返回给用户，也不删除其他模块的监听', async () => {
  const fx = start({ timeoutMs: 25 });
  let count = 0;
  fx.child.stderr.on('data', () => count++);
  fx.child.stderr.write('本机私有目录/private/path');
  await assert.rejects(fx.promise, (e: Error) => /超时/.test(e.message) && !e.message.includes('private/path'));
  fx.child.stderr.write('后续');
  assert.equal(count, 2);
  assert.equal(fx.child.stderr.listenerCount('data'), 1);
});


test('导出超过单次时限仍可完成，只有有效的进度事件续期', async () => {
  const child = fakeChild([]);
  let count = 0;
  const job = runEngineOnce({
    args: ['studio-timeline-export'], payload: {}, timeoutMs: 350, label: 'export',
    fallbackError: '没有结果', isProgress: ev => ev.type === 'status',
    onEvent: ev => { if (ev.type === 'status') count++; }, pick: () => count,
  }, { spawn: () => child as never, config });
  const sender = setInterval(() => {
    child.stdout.write('{"type":"status","text":"frame ' + (count + 1) + '"}\n');
    if (count >= 7) child.emit('close');
  }, 80);
  try {
    assert.equal(await job, 7);
    assert.equal(child.stdout.listenerCount('data'), 0);
  } finally { clearInterval(sender); }
});

test('传输心跳、畸形事件、标准错误输出不能续命，超时回收仅执行一次', async () => {
  const child = fakeChild([]);
  let killed = 0;
  child.kill = () => { killed++; return true; };
  const job = runEngineOnce({
    args: ['studio-oneclick'], payload: {}, timeoutMs: 160, label: 'export',
    fallbackError: '没有结果', isProgress: ev => ev.type === 'status',
    onEvent: () => {}, pick: () => true,
  }, { spawn: () => child as never, config });
  const sender = setInterval(() => {
    child.stdout.write(': ping\nnot-json\n{"type":"heartbeat"}\n');
    child.stderr.write('diagnostic');
  }, 50);
  try {
    await assert.rejects(job, /超时/);
    child.emit('close');
    assert.equal(killed, 1);
    assert.equal(child.stderr.listenerCount('data'), 0);
  } finally { clearInterval(sender); }
});
