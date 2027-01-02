import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';

(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: () => '', setItem: () => {}, removeItem: () => {},
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { streamChat, subscribeJob } = await import('../src/api/chat');

const job = 'data: {"type":"job","jobId":"long"}\n\n';
const delta = (text: string) => 'data: ' + JSON.stringify({ type: 'delta', text }) + '\n\n';
const end = 'data: {"type":"end"}\n\n';
const enc = new TextEncoder();
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function response(content: string, close = true, cancel?: () => Promise<void> | void) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(content));
      if (close) controller.close();
    },
    cancel,
  }), { headers: { 'x-owlagent-job': 'long' } });
}

function scenario(t: TestContext, get: (i: number) => Response, known = false) {
  const ac = new AbortController();
  const calls: string[] = [];
  const text: string[] = [];
  const jobs: string[] = [];
  const errors: string[] = [];
  let done = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls.push(String(input));
    return get(calls.length);
  });
  t.after(() => ac.abort());
  const opts = { signal: ac.signal };
  const handlers = {
    onJob: (id: string) => jobs.push(id),
    onDelta: (part: string) => text.push(part),
    onError: (e: string) => errors.push(e),
    onDone: () => { done++; },
  } as Parameters<typeof streamChat>[1];
  const stream = known ? subscribeJob('long', handlers, opts) :
    streamChat([{ role: 'user', content: '核对交接表' }], handlers, opts);
  return {
    calls, text, jobs, errors, ac, stream, done: () => done,
    tick: async (ms: number) => { t.mock.timers.tick(ms); await flush(); },
  };
}

test('中途断流只续接已完整接收的事件，结束帧后无需等待 EOF 或底层取消回执', async (t) => {
  let disposed = 0;
  const stuck = () => { disposed++; return new Promise<void>(() => {}); };
  const s = scenario(t, (i) => i === 1
    ? response(job + delta('交接') + 'data: {"type":"de', false, stuck)
    : response(delta('完成') + end + delta('多余'), false, stuck));
  await flush();
  await s.tick(60_001);
  await s.tick(800);
  assert.deepEqual(s.calls, ['/api/chat', '/api/chat/jobs/long?from=1']);
  assert.deepEqual(s.jobs, ['long']);
  assert.deepEqual(s.text, ['交接', '完成']);
  assert.equal(s.done(), 1);
  assert.deepEqual(s.errors, []);
  assert.equal(disposed, 1);
  await s.tick(3_001);
  assert.equal(disposed, 2);
  assert.equal(getEventListeners(s.ac.signal, 'abort').length, 0);
  await s.stream;
});

test('健康长任务十分钟无正文但持续收到心跳，分包的 CRLF 与中文正常解码', async (t) => {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const s = scenario(t, () => new Response(new ReadableStream<Uint8Array>({ start(v) { c = v; } })));
  await flush();
  c.enqueue(enc.encode(job));
  await flush();
  for (let n = 0; n < 40; n++) {
    await s.tick(15_000);
    c.enqueue(enc.encode(': ping\r\n\r\n'));
    await flush();
  }
  for (const b of enc.encode((': trace\n' + delta('完成') + end).replaceAll('\n', '\r\n'))) {
    c.enqueue(Uint8Array.of(b));
  }
  await flush();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.text, ['完成']);
  assert.equal(s.done(), 1);
  assert.deepEqual(s.errors, []);
  await s.stream;
});

test('已知作业号首次连接失败和临时 503 可恢复；坏帧不能推进游标', async (t) => {
  const s = scenario(t, (i) => {
    if (i === 1) throw new TypeError('network unavailable');
    if (i === 2) return new Response(null, { status: 503 });
    if (i === 3) return response(delta('现场') + 'data: {"type":\n\n' + delta('核验') + end);
    return response(delta('核验') + end);
  }, true);
  await flush();
  for (const ms of [800, 1280, 2048]) await s.tick(ms);
  assert.deepEqual(s.calls, ['/api/chat/jobs/long', '/api/chat/jobs/long?from=0', '/api/chat/jobs/long?from=0', '/api/chat/jobs/long?from=1']);
  assert.equal(s.done(), 1);
  assert.deepEqual(s.text, ['现场', '核验']);
  assert.deepEqual(s.errors, []);
  assert.equal(getEventListeners(s.ac.signal, 'abort').length, 0);
  await s.stream;
});

for (const stage of ['读取', '退避']) {
  test(stage + '时主动停止立即释放，不晚到报错，不再重连', async (t) => {
    const s = scenario(t, () => response(': headers only\n\n', stage === '退避'));
    await flush();
    assert.deepEqual(s.jobs, ['long'], '响应头已足够确定可停止的任务');
    s.ac.abort();
    await flush();
    assert.equal(s.done(), 1);
    await s.tick(120_000);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.errors, []);
    assert.equal(getEventListeners(s.ac.signal, 'abort').length, 0);
    await s.stream;
  });
}

test('只有重复的作业号不算进展，六次无进展后停止等待', async (t) => {
  const s = scenario(t, () => response(job));
  await flush();
  for (const ms of [800, 1280, 2048, 3277, 5243, 8000]) await s.tick(ms);
  assert.equal(s.done(), 1);
  assert.equal(s.calls.length, 7);
  assert.deepEqual(s.jobs, ['long']);
  assert.equal(s.errors.length, 1);
  assert.equal(getEventListeners(s.ac.signal, 'abort').length, 0);
  await s.stream;
});

test('首发慢上传与代理迟到的首字节不应中断原连接', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const errors: string[] = [];
  const received: string[] = [];
  const signals: AbortSignal[] = [];
  let resolve!: (r: Response) => void;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  t.mock.method(globalThis, 'fetch', (_url: string, opts: RequestInit) => {
    calls++;
    signals.push(opts.signal!);
    return new Promise<Response>(accept => { resolve = accept; });
  });
  const onDone = () => {};
  const hand = { onDone, onError: (e: string) => errors.push(e), onDelta: (x: string) => received.push(x) };
  const run = streamChat([{ role: 'user', content: '長任務', images: ['data:image/png;base64,YQ=='] }], hand);
  await flush();
  t.mock.timers.tick(120_000);
  assert.equal(signals[0].aborted, false);
  resolve(new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }),
    { headers: { 'x-owlagent-job': 'long' } }));
  await flush();
  t.mock.timers.tick(31_000);
  await flush();
  stream.enqueue(enc.encode(job + delta('完成') + end));
  stream.close();
  await run;
  assert.equal(calls, 1);
  assert.deepEqual(received, ['完成']);
  assert.deepEqual(errors, []);
});

test('正常结束立即交付，HTTP 稍后自然收尾，浏览器不主动断流或另发请求', async (t) => {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(v) { c = v; c.enqueue(enc.encode(job + delta('完整') + end)); },
    cancel() { cancelled++; },
  });
  const s = scenario(t, () => new Response(body));
  await s.stream;
  assert.equal(s.done(), 1);
  assert.deepEqual(s.text, ['完整']);
  assert.equal(cancelled, 0);
  await s.tick(1250);
  c.enqueue(enc.encode(': closing\n\n'));
  c.close();
  await flush();
  await s.tick(60_001);
  assert.equal(cancelled, 0);
  assert.equal(body.locked, false);
  assert.deepEqual(s.calls, ['/api/chat']);
  assert.deepEqual(s.errors, []);
  assert.equal(getEventListeners(s.ac.signal, 'abort').length, 0);
});

test('已收到结束帧时，尾部网络错误不会误触发第二次订阅', async (t) => {
  let c!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(v) { c = v; c.enqueue(enc.encode(job + end)); },
  });
  const s = scenario(t, () => new Response(body));
  await s.stream;
  c.error(new Error('after end'));
  await s.tick(30_000);
  assert.equal(s.done(), 1);
  assert.equal(body.locked, false);
  assert.deepEqual(s.calls, ['/api/chat']);
  assert.deepEqual(s.errors, []);
});
