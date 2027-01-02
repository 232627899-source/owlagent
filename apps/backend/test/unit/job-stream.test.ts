import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { STREAM_DRAIN_IDLE_MS, replayAndFollow, writeJobStream, type JobListener } from '../../src/chat/job-stream.js';
import { STREAM_PULSE_MS } from '../../src/core/http.js';
import { END_EVENT_LINE } from '../../src/chat/usage-collect.js';

class SlowConsumer extends EventEmitter {
  chunks: string[] = [];
  writableEnded = false;
  writableLength = 0;
  destroyed = false;
  constructor(public limit = 1) { super(); }
  write(chunk: string) {
    this.chunks.push(chunk);
    return this.chunks.length % this.limit !== 0;
  }
  end() { this.writableEnded = true; }
  destroy() { this.destroyed = true; this.emit('close'); }
}

function pipe(lines: string[], limit = 1, complete = true) {
  const sink = new SlowConsumer(limit);
  let delivered = 0;
  const job = { done: complete, lines, subs: new Set<JobListener>() };
  const publish = (line: string) => {
    job.lines.push(line);
    for (const sub of job.subs) sub(line);
  };
  writeJobStream(sink, false, (listen) => replayAndFollow(job, 0, listen, () => { delivered++; }, true));
  return { sink, delivered: () => delivered, job, publish };
}

test('慢连接重放一万条事件时按可写状态暂停，保证顺序，不夹带调用来源', () => {
  const chunks = Array.from({ length: 10_000 }, (_, i) => JSON.stringify({ type: 'delta', text: String(i) }));
  const s = pipe([...chunks, '{"type":"end","replyModel":{"model":"private"}}'], 13);
  assert.equal(s.sink.chunks.length, 13);
  assert.equal(s.delivered(), 0);
  let drains = 0;
  while (!s.sink.writableEnded && ++drains < 1000) {
    assert.equal(s.sink.listenerCount('drain'), 1);
    s.sink.emit('drain');
  }
  assert.ok(s.sink.writableEnded);
  assert.deepEqual(s.sink.chunks, [...chunks, END_EVENT_LINE].map((line) => 'data: ' + line + '\n\n'));
  assert.equal(s.delivered(), 0);
  s.sink.emit('finish');
  s.sink.emit('finish');
  assert.equal(s.delivered(), 1);
  assert.equal(s.sink.listenerCount('close'), 0);
  assert.equal(s.sink.listenerCount('drain'), 0);
});

test('重放和实时接收交界处断线，未完成的传输不清除交付记录', () => {
  const s = pipe(['{"type":"status","text":"执行中"}'], 1, false);
  assert.equal(s.job.subs.size, 1);
  s.publish('{"type":"delta","text":"第一份报告"}');
  s.publish(END_EVENT_LINE);
  assert.equal(s.sink.chunks.length, 1);
  s.sink.destroy();
  s.sink.emit('drain');
  assert.equal(s.delivered(), 0);
  assert.equal(s.job.subs.size, 0);
  assert.equal(s.sink.listenerCount('drain'), 0);
  assert.equal(s.job.done, false);
});

test('末帧提交后响应仍未发送完成时断线，不提前标记已交付', () => {
  const s = pipe([], 10, false);
  s.publish(END_EVENT_LINE);
  assert.ok(s.sink.writableEnded);
  s.sink.destroy();
  assert.equal(s.job.subs.size, 0);
  assert.equal(s.delivered(), 0);
  assert.equal(s.sink.listenerCount('finish'), 0);
});

test('永久写不动的连接不会堆积心跳，超时只解除订阅，任务继续执行', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 5000 });
  const s = pipe([], 1, false);
  t.mock.timers.tick(15_000);
  assert.deepEqual(s.sink.chunks, [': ping\n\n']);
  t.mock.timers.tick(120_000);
  assert.equal(s.sink.destroyed, false);
  t.mock.timers.tick(STREAM_DRAIN_IDLE_MS);
  assert.equal(s.sink.chunks.length, 1);
  assert.equal(s.sink.destroyed, true);
  assert.equal(s.job.subs.size, 0);
  assert.equal(s.job.done, false);
  assert.equal(s.delivered(), 0);
});

test('十二条长任务保持各自的原订阅，单个读端短暂阻塞不积压心跳、不拖住其余连接', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date', 'setTimeout'], now: 100_000 });
  const clients = Array.from({ length: 12 }, () => pipe([], Infinity, false));
  const original = clients.map(c => [...c.job.subs][0]);
  const packet = (i: number) => JSON.stringify({ type: 'delta', text: '客戶 ' + i });
  const slow = clients[0].sink;
  slow.limit = 1;
  for (let step = 1; step <= 600; step++) {
    t.mock.timers.tick(STREAM_PULSE_MS);
    if (step === 2) clients.forEach((client, i) => client.publish(packet(i)));
    if (step === 12) {
      assert.deepEqual(slow.chunks, [': ping\n\n']);
      for (const c of clients.slice(1)) assert.equal(c.sink.chunks.length, step + 1);
      slow.limit = Infinity;
      slow.emit('drain');
    }
  }
  for (const [i, c] of clients.entries()) {
    assert.equal(c.job.subs.size, 1);
    assert.ok(c.job.subs.has(original[i]), '不更换原订阅');
    assert.equal(c.sink.destroyed, false);
    assert.equal(c.sink.writableEnded, false);
    c.publish(END_EVENT_LINE);
    c.sink.emit('finish');
    assert.equal(c.delivered(), 1);
    assert.equal(c.sink.writableEnded, true);
    assert.equal(c.job.subs.size, 0);
    assert.equal(c.sink.chunks.filter(s => s === ': ping\n\n').length, i === 0 ? 589 : 600);
    assert.deepEqual(c.sink.chunks.filter(s => s.startsWith('data:')), [
      'data: ' + packet(i) + '\n\n', 'data: ' + END_EVENT_LINE + '\n\n',
    ]);
    assert.equal(c.sink.eventNames().length, 0);
  }
});

test('大回复暂停读取超过旧上限，后台先完成并清理订阅，原连接仍按游标完整收尾', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const s = pipe(['{"type":"status","text":"准备生成"}'], 1, false);
  for (let i = 0; i < 12000; i++) s.publish(JSON.stringify({ type: 'delta', text: String(i) }));
  s.publish(END_EVENT_LINE);
  s.job.done = true;
  s.job.subs.clear();
  t.mock.timers.tick(12 * 60_000);
  assert.equal(s.sink.destroyed, false);
  assert.equal(s.sink.chunks.length, 1);
  assert.equal(s.delivered(), 0);
  s.sink.limit = Infinity;
  s.sink.emit('drain');
  assert.deepEqual(s.sink.chunks, s.job.lines.map(l => 'data: ' + l + '\n\n'));
  s.sink.emit('finish');
  assert.equal(s.delivered(), 1);
  assert.equal(s.sink.eventNames().length, 0);
});

test('写队列确实减少才延长等待，新增事件和心跳不能让堵死的连接无限续期', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const s = pipe([], 1, false);
  s.sink.writableLength = 64_000;
  s.publish('{"type":"delta","text":"甲"}');
  t.mock.timers.tick(STREAM_DRAIN_IDLE_MS - 2 * STREAM_PULSE_MS);
  s.sink.writableLength = 24_000;
  t.mock.timers.tick(3 * STREAM_PULSE_MS);
  assert.equal(s.sink.destroyed, false);
  s.publish('{"type":"delta","text":"乙"}');
  t.mock.timers.tick(STREAM_DRAIN_IDLE_MS);
  assert.equal(s.sink.destroyed, true);
  assert.equal(s.job.subs.size, 0);
  assert.equal(s.sink.listenerCount('drain'), 0);
});

test('末帧也要等到真正发完，写死后释放订阅而不确认交付', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const s = pipe([END_EVENT_LINE]);
  assert.ok(s.sink.writableEnded);
  assert.equal(s.delivered(), 0);
  t.mock.timers.tick(STREAM_DRAIN_IDLE_MS + 1000);
  assert.ok(s.sink.destroyed);
  s.sink.emit('finish');
  assert.equal(s.delivered(), 0);
  assert.equal(s.sink.eventNames().length, 0);
});
