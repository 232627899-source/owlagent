import test from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { createLiveFeeder, clearLiveSession, getLiveSession, streamChannelProgress } from '../../src/channels/progress.js';

function subscribe(ws: string, ch: string) {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const sink = { res, frames: [] as string[], blocked: false, broken: false };
  Object.defineProperty(res, 'writableNeedDrain', { get: () => sink.blocked });
  res.write = (line: string) => {
    if (sink.broken) throw new Error('writer closed');
    sink.frames.push(String(line));
    return !sink.blocked;
  };
  streamChannelProgress(res, ws, ch);
  return { res, frames: sink.frames, sink, data: () => sink.frames.filter(f => f.startsWith('data: ')).map(f => JSON.parse(f.slice(6))) };
}

test('外部通道在五分钟后保持同一连接，静默只发心跳，变更后只推一次快照', t => {
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100 });
  t.mock.method(performance, 'now', () => Date.now());
  const feed = createLiveFeeder('a', 'q');
  feed.delta('前段');
  const x = subscribe('a', 'q');
  try {
    assert.equal(x.res.getHeader('X-Accel-Buffering'), 'no');
    assert.equal(x.data()[0].text, '前段');
    for (let i = 0; i < 54; i++) clock.tick(6000);
    assert.equal(x.res.writableEnded, false);
    assert.equal(x.data().length, 1);
    assert.equal(x.frames.filter(f => f.startsWith(': ping')).length, 54);
    feed.delta('後段');
    feed.tool('检查');
    feed.toolResult('检查', '通过');
    feed.status('已核對');
    clock.tick(200);
    assert.deepEqual(x.data().at(-1), JSON.parse(JSON.stringify(getLiveSession('a', 'q'))));
    assert.equal(x.data().at(-1).text, '前段後段');
    assert.equal(x.data().length, 2);
    feed.finish();
    clock.tick(200);
    assert.equal(x.data().at(-1).generating, false);
    clearLiveSession('a', 'q');
    clock.tick(200);
    assert.deepEqual(x.data().at(-1), { active: false });
    for (let i = 0; i < 15; i++) clock.tick(200);
    assert.ok(x.res.writableEnded);
    x.res.emit('finish');
    const total = x.frames.length;
    clock.tick(6000);
    assert.equal(x.frames.length, total);
  } finally { x.res.emit('close'); clearLiveSession('a', 'q'); }
});

test('外部通道不会混用其他用户的同名通道，读端阻塞时合并快照，断开后停止写入', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  t.mock.method(performance, 'now', () => Date.now());
  const a = createLiveFeeder('aa', 'local'), b = createLiveFeeder('bb', 'local');
  const x = subscribe('aa', 'local'), y = subscribe('bb', 'local'), other = subscribe('aa', 'local');
  try {
    a.delta('甲'); b.delta('乙');
    x.sink.blocked = true;
    t.mock.timers.tick(6000);
    assert.equal(x.frames.length, 1);
    assert.equal(y.data().at(-1).text, '乙');
    assert.equal(other.data().at(-1).text, '甲');
    a.resetText(); a.delta('下一段');
    x.sink.blocked = false;
    t.mock.timers.tick(200);
    assert.deepEqual(x.data().map(e => e.text), ['', '下一段']);
    x.res.emit('close'); const before = x.frames.length;
    other.sink.broken = true; a.delta('新内容');
    t.mock.timers.tick(200);
    assert.ok(other.res.destroyed);
    t.mock.timers.tick(6000);
    assert.equal(x.frames.length, before);
    assert.equal(y.data().length, 2);
    assert.equal(getLiveSession('aa', 'local').generating, true);
  } finally {
    for (const sub of [x,y,other]) sub.res.emit('close');
    for (const w of ['aa','bb']) clearLiveSession(w,'local');
  }
});

test('空闲收尾期间新任务继续沿用原连接，同一毫秒更新无需等时间戳变化', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  t.mock.method(performance, 'now', () => Date.now());
  const x = subscribe('grace','same');
  const feed = createLiveFeeder('grace','same');
  feed.delta('初始');
  const y = subscribe('grace','same');
  try {
    feed.delta('更新');
    for (let i = 0; i < 20; i++) t.mock.timers.tick(200);
    assert.equal(x.res.writableEnded, false);
    assert.equal(x.data()[1].text, '初始更新');
    assert.equal(y.data()[1].text, '初始更新');
    assert.equal(Object.hasOwn(getLiveSession('grace','same'), 'frame'), false);
    for (let i=0;i<70;i++) feed.toolResult('未匹配'+i, String(i));
    t.mock.timers.tick(200);
    assert.equal(y.data().at(-1).toolCalls.length, 60);
    x.sink.blocked=true;
    t.mock.timers.tick(200);
    t.mock.timers.tick(91_000);
    assert.ok(x.res.destroyed);
    assert.equal(y.res.writableEnded, false);
  } finally {
    x.res.emit('close'); y.res.emit('close');
    clearLiveSession('grace','same');
  }
});
