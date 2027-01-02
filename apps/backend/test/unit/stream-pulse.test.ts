import test from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { setNDJSON, setSSE, STREAM_PULSE_MS } from '../../src/core/http.js';

function responseSink() {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  const sink = { res, chunks: [] as string[], writableNeedDrain: false };
  Object.defineProperty(res, 'writableNeedDrain', { get: () => sink.writableNeedDrain });
  res.write = (line: string) => { sink.chunks.push(String(line)); return true; };
  return sink;
}

for (const type of ['SSE', 'NDJSON'] as const) {
  test(type + ' 长任务在排队和生成期间保持原连接，慢消费者和收尾不会积压无效数据', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const sink = responseSink();
    const { res } = sink;
    const start = type === 'SSE' ? setSSE : setNDJSON;
    const listeners = () => res.listenerCount('close') + res.listenerCount('finish');
    const before = listeners();
    start(res);
    start(res);
    assert.equal(res.headersSent, true);
    assert.equal(listeners(), before + 2);
    assert.equal(res.getHeader('X-Accel-Buffering'), 'no');
    assert.match(String(res.getHeader('Cache-Control')), /no-transform/);
    assert.ok(STREAM_PULSE_MS < 10_000);
    for (let i = 0; i < 600; i++) t.mock.timers.tick(STREAM_PULSE_MS);
    assert.equal(sink.chunks.length, 600);
    assert.ok(sink.chunks.every(line => line === (type === 'SSE' ? ': ping\n\n' : '\n')));
    sink.writableNeedDrain = true;
    t.mock.timers.tick(STREAM_PULSE_MS * 3);
    assert.equal(sink.chunks.length, 600);
    sink.writableNeedDrain = false;
    t.mock.timers.tick(STREAM_PULSE_MS);
    assert.equal(sink.chunks.length, 601);
    res.emit(type === 'SSE' ? 'close' : 'finish');
    t.mock.timers.tick(STREAM_PULSE_MS);
    assert.equal(sink.chunks.length, 601);
    assert.ok(listeners() <= before);
  });
}

test('有作业流接管心跳时，响应头不会启动重复的定时器', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const sink = responseSink();
  setSSE(sink.res, 'job');
  t.mock.timers.tick(STREAM_PULSE_MS * 12);
  assert.deepEqual(sink.chunks, []);
});
