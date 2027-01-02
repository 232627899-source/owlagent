import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ls = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string): string | null => ls.get(k) ?? null,
  setItem: (k: string, v: string): void => { ls.set(k, String(v)); },
  removeItem: (k: string): void => { ls.delete(k); },
};
(globalThis as { window?: unknown }).window = {
  dispatchEvent: (): boolean => true,
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');

const loadRuntime = () => import('../src/utils/channelRecordsRuntime');
const admin = { username: 'admin', role: 'admin' as const, profileDir: 'default', permissions: {} };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('P2-01：视图不得保留旧的二次 Bearer 拼头', () => {
  const source = readFileSync(new URL('../src/components/ChannelRecordsView.vue', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Authorization:\s*`Bearer \$\{token\}`/);
});

test('P2-01：SSE 直接使用 authHeaders，Authorization 精确为 Bearer abc', async () => {
  const { ChannelRequestGate, startChannelSse } = await loadRuntime();
  const auth = useAuthStore();
  auth.setSession('abc', admin);
  const oldFetch = globalThis.fetch;
  let authorization = '';
  const settled = deferred<void>();
  const gate = new ChannelRequestGate();
  const generation = gate.activate('A');
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    authorization = new Headers(init?.headers).get('Authorization') || '';
    return new Response('data: {"active":false}\n\n', { status: 200 });
  }) as typeof fetch;
  try {
    const ctl = startChannelSse({
      gate,
      channelId: 'A',
      generation,
      onData: () => {},
      onSettled: () => settled.resolve(),
    });
    assert.ok(ctl);
    await settled.promise;
    assert.equal(authorization, 'Bearer abc');
  } finally {
    globalThis.fetch = oldFetch;
    gate.dispose();
  }
});

test('P2-01：B 先回 A 后回，abort 后旧 Promise 仍 resolve 也只能保留 B', async () => {
  const { ChannelRequestGate } = await loadRuntime();
  const gate = new ChannelRequestGate();
  const a = deferred<string>();
  const b = deferred<string>();
  let visible = '';
  let loading = '';
  const finals: string[] = [];
  let signalA: AbortSignal | undefined;

  const generationA = gate.activate('A');
  loading = 'A';
  const requestA = gate.run('A', generationA, (signal) => {
    signalA = signal;
    return a.promise;
  }, {
    onSuccess: (value) => { visible = value; },
    onFinally: () => { loading = 'done:A'; finals.push('A'); },
  });

  const generationB = gate.activate('B');
  loading = 'B';
  const requestB = gate.run('B', generationB, () => b.promise, {
    onSuccess: (value) => { visible = value; },
    onFinally: () => { loading = 'done:B'; finals.push('B'); },
  });
  assert.equal(signalA?.aborted, true, '切换代次必须中止旧请求');

  b.resolve('B 的消息');
  await requestB;
  a.resolve('A 的迟到消息');
  await requestA;
  assert.equal(visible, 'B 的消息');
  assert.equal(loading, 'done:B');
  assert.deepEqual(finals, ['B']);
  gate.dispose();
});

test('P2-01：A 的迟到 error / finally 不得覆盖 B 的新状态', async () => {
  const { ChannelRequestGate } = await loadRuntime();
  const gate = new ChannelRequestGate();
  const a = deferred<string>();
  const b = deferred<string>();
  let visible = '';
  let visibleError = '';
  let loading = '';
  const generationA = gate.activate('A');
  loading = 'A';
  const requestA = gate.run('A', generationA, () => a.promise, {
    onSuccess: (value) => { visible = value; },
    onError: (error) => { visibleError = `${(error as Error).message}@A`; },
    onFinally: () => { loading = 'done:A'; },
  });
  const generationB = gate.activate('B');
  loading = 'B';
  const requestB = gate.run('B', generationB, () => b.promise, {
    onSuccess: (value) => { visible = value; },
    onError: (error) => { visibleError = `${(error as Error).message}@B`; },
    onFinally: () => { loading = 'done:B'; },
  });
  b.resolve('B 已加载');
  await requestB;
  a.reject(new Error('A 的旧错误'));
  await requestA;
  assert.equal(visible, 'B 已加载');
  assert.equal(visibleError, '');
  assert.equal(loading, 'done:B');
  gate.dispose();
});

test('P2-01：卸载后旧 SSE 的迟到响应不应用，也不能重新连接', async () => {
  const { ChannelRequestGate, startChannelSse } = await loadRuntime();
  const oldFetch = globalThis.fetch;
  const response = deferred<Response>();
  const settled = deferred<void>();
  let fetchCount = 0;
  let progressCount = 0;
  const gate = new ChannelRequestGate();
  const generation = gate.activate('A');
  globalThis.fetch = (() => {
    fetchCount++;
    return response.promise;
  }) as typeof fetch;
  try {
    const ctl = startChannelSse({
      gate,
      channelId: 'A',
      generation,
      onData: () => { progressCount++; },
      onSettled: () => settled.resolve(),
    });
    assert.ok(ctl);
    gate.dispose();
    assert.equal(ctl.signal.aborted, true);
    response.resolve(new Response('data: {"active":true,"generating":true,"text":"旧 A"}\n\n', { status: 200 }));
    await settled.promise;
    assert.equal(progressCount, 0);

    const restarted = startChannelSse({
      gate,
      channelId: 'A',
      generation,
      onData: () => { progressCount++; },
      onSettled: () => {},
    });
    assert.equal(restarted, null);
    assert.equal(fetchCount, 1, '卸载后不得因旧 SSE / 轮询收尾重启连接');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('外部通道的保活注释只计入活跃时间，正文跨块解码，正常结束释放读取锁', async () => {
  const { ChannelRequestGate, startChannelSse } = await loadRuntime();
  const auth = useAuthStore();
  auth.setSession('abc', admin);
  const gate = new ChannelRequestGate();
  const generation = gate.activate('A');
  const settled = deferred<void>();
  const oldFetch = globalThis.fetch;
  const data: unknown[] = [];
  let pulses = 0, cancelled = 0, attempts = 0;
  const bytes = new TextEncoder().encode('data: {"active":true,"text":"已核對"}\n\n');
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(': ping\n\n'));
      c.enqueue(bytes.slice(0, bytes.length - 6));
      c.enqueue(bytes.slice(bytes.length - 6));
      c.close();
    },
  });
  const response = new Response(body);
  const reader = body.getReader();
  const cancel = reader.cancel.bind(reader);
  reader.cancel = async () => { cancelled++; return cancel(); };
  body.getReader = (() => reader) as typeof body.getReader;
  globalThis.fetch = (async () => { attempts++; return response; }) as typeof fetch;
  try {
    const ctl = startChannelSse({
      gate, channelId: 'A', generation,
      onActivity: () => { pulses++; },
      onData: x => data.push(x),
      onSettled: () => settled.resolve(),
    });
    assert.ok(ctl);
    await settled.promise;
    assert.deepEqual(data, [{ active: true, text: '已核對' }]);
    assert.equal(attempts, 1);
    assert.equal(pulses, 3);
    assert.equal(cancelled, 0);
    assert.equal(body.locked, false);
  } finally {
    globalThis.fetch = oldFetch;
    gate.dispose();
  }
});
