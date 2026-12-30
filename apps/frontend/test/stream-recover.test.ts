/**
 * stability-24（2026-09-12 审查发现）：对话流在**第一个事件之前就断开**时——
 *   旧行为：作业号只由首条 SSE 事件带，断早了 jobId=null → 重连循环进不去，
 *           不重连也不报错，气泡永远空着；日后回看还配一句误导性的「图片记录已丢失」。
 *   修复：① 后端把作业号随**响应头**（X-OwlAgent-Job）先到，前端拿到头就能续连接回作业；
 *         ② 连作业号都没拿到（老后端/头被剥）→ 如实报错出「重试」，绝不闷声留空气泡。
 * 真跑：mock fetch 起真 ReadableStream 走完整 runJobStream 链路（发起→断→重连→补回正文→收尾）。
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

// localStorage 桩必须先于任何模块求值（stores/auth 模块顶层就 getItem）
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (): string => '',
  setItem: (): void => {},
  removeItem: (): void => {},
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { streamChat, subscribeJob } = await import('../src/api/chat');

function sseResp(chunks: string[], headers: Record<string, string> = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close(); // 立即关流＝「流到不了尾」
    },
  });
  return new Response(body, { status: 200, headers });
}

test('stability-24·首事件前断流：按响应头作业号自动重连，正文照样补回（不报错、不空气泡）', async () => {
  const oldFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = ((input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url === '/api/chat') {
      // 第一发：响应头带作业号，但正文流一个事件都没送到就断了
      return Promise.resolve(sseResp([], { 'x-owlagent-job': 'job-abc' }));
    }
    if (url.startsWith('/api/chat/jobs/job-abc?from=0')) {
      // 重连：作业还在，补回正文并收尾
      return Promise.resolve(
        sseResp([
          'data: {"type":"job","jobId":"job-abc"}\n\n',
          'data: {"type":"delta","text":"接回来了"}\n\n',
          'data: {"type":"end"}\n\n',
        ]),
      );
    }
    return Promise.reject(new Error('没预料的请求：' + url));
  }) as typeof fetch;
  try {
    const got: string[] = [];
    const errs: string[] = [];
    let done = 0;
    await streamChat(
      [{ role: 'user', content: '你好' }],
      {
        onDelta: (t) => got.push(t),
        onError: (e) => errs.push(e),
        onDone: () => done++,
      } as Parameters<typeof streamChat>[1],
    );
    assert.equal(got.join(''), '接回来了', '断流后重连必须把正文补回来');
    assert.equal(errs.length, 0, '能接回就绝不报错');
    assert.equal(done, 1, 'onDone 恰好一次');
    assert.ok(
      calls.some((u) => u.startsWith('/api/chat/jobs/job-abc?from=0')),
      '必须真发起了带作业号的重连（响应头作业号真被用上了）',
    );
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('stability-24·首事件前断流且没拿到作业号：如实报错（可重试），绝不闷声留空气泡', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(sseResp([]))) as typeof fetch; // 流即断、无作业号头
  try {
    const errs: Array<{ msg: string; retryable?: boolean }> = [];
    let done = 0;
    await streamChat(
      [{ role: 'user', content: '你好' }],
      {
        onDelta: () => {},
        onError: (e, retryable) => errs.push({ msg: e, retryable }),
        onDone: () => done++,
      } as Parameters<typeof streamChat>[1],
    );
    assert.equal(errs.length, 1, '无从续连时必须如实报一次错');
    assert.equal(errs[0].retryable, true, '这条错误要可重试（气泡出「重新生成」，不是死路）');
    assert.equal(done, 1, 'onDone 照常收尾（计时/在飞标记不误留）');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('stability-24·用户主动停止绝不被兜底报错误伤（停止就是停止，不是断流）', async () => {
  const oldFetch = globalThis.fetch;
  const ac = new AbortController();
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/chat') {
      return Promise.resolve(sseResp([], { 'x-owlagent-job': 'job-stop' }));
    }
    // 重连请求挂起，直到用户取消把 signal 触发
    return new Promise((_res, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new DOMException(' aborted', 'AbortError')));
    });
  }) as typeof fetch;
  try {
    const errs: string[] = [];
    const p = streamChat(
      [{ role: 'user', content: '你好' }],
      {
        onDelta: () => {},
        onError: (e) => errs.push(e),
        onDone: () => {},
      } as Parameters<typeof streamChat>[1],
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 50); // 模拟用户点「停止」
    await p;
    assert.equal(errs.length, 0, '主动取消绝不报错（AbortError 本就不当错误报）');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('持续断网：重连到上限后报错并收尾，不无限等待、不重新 POST 原命令', { timeout: 10_000 }, async () => {
  const oldFetch = globalThis.fetch;
  let posts = 0;
  let recoveries = 0;
  globalThis.fetch = ((input: unknown) => {
    const url = String(input);
    if (url === '/api/chat') {
      posts += 1;
      return Promise.resolve(sseResp([], { 'x-owlagent-job': 'job-offline' }));
    }
    if (url.startsWith('/api/chat/jobs/job-offline')) {
      recoveries += 1;
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    return Promise.reject(new Error('没预料的请求：' + url));
  }) as typeof fetch;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const errors: Array<{ text: string; retryable?: boolean }> = [];
    let done = 0;
    const pending = streamChat(
      [{ role: 'user', content: '只发一次的命令' }],
      {
        onDelta: () => {},
        onError: (text, retryable) => errors.push({ text, retryable }),
        onDone: () => { done += 1; },
      } as Parameters<typeof streamChat>[1],
    );
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    await flush();
    for (const ms of [800, 1280, 2048, 3277, 5243, 8000]) {
      await mock.timers.tick(ms);
      await flush();
    }
    await pending;
    assert.equal(posts, 1, '原命令只 POST 一次');
    assert.equal(recoveries, 6, '连续断网按明确上限停止重连');
    assert.equal(errors.length, 1, '持续断网必须给出一次明确错误');
    assert.equal(errors[0].retryable, true, '保留用户手动重试的出路');
    assert.match(errors[0].text, /重试/);
    assert.equal(done, 1, '失败后 onDone 恰好一次，释放生成状态');
  } finally {
    mock.timers.reset();
    globalThis.fetch = oldFetch;
  }
});

test('重连持续无响应：单次等待也会超时收尾，不重复执行原命令', { timeout: 10_000 }, async () => {
  const oldFetch = globalThis.fetch;
  const oldSetTimeout = globalThis.setTimeout;
  const short = <TArgs extends unknown[]>(
    callback: (...args: TArgs) => void,
    delay?: number,
    ...args: TArgs
  ): ReturnType<typeof oldSetTimeout> => oldSetTimeout(callback, Math.min(delay ?? 0, 1), ...args);
  mock.method(globalThis, 'setTimeout', short);
  let initial = 0;
  let recoveries = 0;
  let posts = 0;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/chat') {
      posts += 1;
      return Promise.reject(new Error('不应重新 POST 原命令'));
    }
    if (url === '/api/chat/jobs/job-hung') {
      initial += 1;
      return Promise.resolve(sseResp([], { 'x-owlagent-job': 'job-hung' }));
    }
    if (url.startsWith('/api/chat/jobs/job-hung?from=')) {
      recoveries += 1;
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return Promise.reject(new Error('没预料的请求：' + url));
  }) as typeof fetch;
  try {
    const errors: string[] = [];
    let done = 0;
    await subscribeJob('job-hung', {
      onDelta: () => {},
      onError: (text) => errors.push(text),
      onDone: () => { done += 1; },
    } as Parameters<typeof subscribeJob>[1], { recoveryTimeoutMs: 10 });
    assert.equal(initial, 1, '先按已知作业号接续一次');
    assert.equal(recoveries, 6, '每次连接不返回也有明确超时');
    assert.equal(errors.length, 1, '超时后给出一次真实错误');
    assert.equal(done, 1, '超时后正常收尾');
    assert.equal(posts, 0, '恢复过程不重新 POST 原命令');
  } finally {
    try { mock.restoreAll(); } finally { globalThis.fetch = oldFetch; }
  }
});

test('首发请求没有响应头：有界收尾且不重复 POST 原命令', { timeout: 2_000 }, async () => {
  const oldFetch = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    if (String(input) !== '/api/chat') return Promise.reject(new Error('没预料的请求：' + String(input)));
    posts += 1;
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch;
  try {
    const errors: string[] = [];
    let done = 0;
    const pending = streamChat(
      [{ role: 'user', content: '只发一次的命令' }],
      { onDelta: () => {}, onError: (text) => errors.push(text), onDone: () => { done += 1; } } as Parameters<typeof streamChat>[1],
      { recoveryTimeoutMs: 10 },
    );
    const outcome = await Promise.race([
      pending.then(() => 'finished'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 200)),
    ]);
    assert.equal(outcome, 'finished', '首发没有响应头时不能无限等待');
    assert.equal(posts, 1, '原命令只 POST 一次');
    assert.equal(errors.length, 1, '必须给出一次明确错误');
    assert.equal(done, 1, '等待状态必须释放');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('首段 SSE 没有数据：按响应头作业号续接，不重发原命令', { timeout: 2_000 }, async () => {
  const oldFetch = globalThis.fetch;
  let posts = 0;
  let recoveries = 0;
  globalThis.fetch = ((input: unknown) => {
    const url = String(input);
    if (url === '/api/chat') {
      posts += 1;
      const body = new ReadableStream<Uint8Array>({ start: () => {} });
      return Promise.resolve(new Response(body, { status: 200, headers: { 'x-owlagent-job': 'job-first-idle' } }));
    }
    if (url.startsWith('/api/chat/jobs/job-first-idle?from=0')) {
      recoveries += 1;
      return Promise.resolve(sseResp(['data: {"type":"delta","text":"已接续"}\n\n', 'data: {"type":"end"}\n\n']));
    }
    return Promise.reject(new Error('没预料的请求：' + url));
  }) as typeof fetch;
  try {
    const text: string[] = [];
    const errors: string[] = [];
    let done = 0;
    await streamChat(
      [{ role: 'user', content: '只发一次的命令' }],
      { onDelta: (part) => text.push(part), onError: (error) => errors.push(error), onDone: () => { done += 1; } } as Parameters<typeof streamChat>[1],
      { recoveryTimeoutMs: 10 },
    );
    assert.equal(text.join(''), '已接续');
    assert.equal(posts, 1, '重连使用已有作业号，不重发原命令');
    assert.equal(recoveries, 1, '首段无数据后按作业号真实续接一次');
    assert.deepEqual(errors, [], '能接续就不能误报失败');
    assert.equal(done, 1);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('连续空响应：重连到上限后收尾，不无限生成也不重复 POST', { timeout: 2_000 }, async () => {
  const oldFetch = globalThis.fetch;
  const oldSetTimeout = globalThis.setTimeout;
  const short = <TArgs extends unknown[]>(
    callback: (...args: TArgs) => void,
    delay?: number,
    ...args: TArgs
  ): ReturnType<typeof oldSetTimeout> => oldSetTimeout(callback, Math.min(delay ?? 0, 1), ...args);
  mock.method(globalThis, 'setTimeout', short);
  const ac = new AbortController();
  let posts = 0;
  let recoveries = 0;
  globalThis.fetch = ((input: unknown) => {
    const url = String(input);
    if (url === '/api/chat') posts += 1;
    else if (url.startsWith('/api/chat/jobs/job-empty-forever?from=')) recoveries += 1;
    else return Promise.reject(new Error('没预料的请求：' + url));
    const body = new ReadableStream<Uint8Array>({ start: () => {} });
    return Promise.resolve(new Response(body, { status: 200, headers: { 'x-owlagent-job': 'job-empty-forever' } }));
  }) as typeof fetch;
  try {
    const errors: string[] = [];
    let done = 0;
    const pending = streamChat(
      [{ role: 'user', content: '只发一次的命令' }],
      { onDelta: () => {}, onError: (error) => errors.push(error), onDone: () => { done += 1; } } as Parameters<typeof streamChat>[1],
      { recoveryTimeoutMs: 10, signal: ac.signal },
    );
    const outcome = await Promise.race([
      pending.then(() => 'finished'),
      new Promise<string>((resolve) => oldSetTimeout(() => resolve('pending'), 500)),
    ]);
    ac.abort();
    await pending;
    assert.equal(outcome, 'finished', '连续空响应不能无限重连');
    assert.equal(recoveries, 6, '空响应也计入连续失败次数');
    assert.equal(posts, 1, '原命令只 POST 一次');
    assert.equal(errors.length, 1, '连续空响应必须给出明确错误');
    assert.equal(done, 1, '连续空响应必须释放等待状态');
  } finally {
    try { mock.restoreAll(); } finally {
      globalThis.fetch = oldFetch;
      globalThis.setTimeout = oldSetTimeout;
    }
  }
});

test('收到首段后不按总时长掐断健康任务', { timeout: 2_000 }, async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown) => {
    if (String(input) !== '/api/chat') return Promise.reject(new Error('没预料的请求：' + String(input)));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        setTimeout(() => controller.enqueue(enc.encode('data: {"type":"delta","text":"仍在生成"}\n\n')), 0);
        setTimeout(() => {
          controller.enqueue(enc.encode('data: {"type":"end"}\n\n'));
          controller.close();
        }, 40);
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { 'x-owlagent-job': 'job-healthy' } }));
  }) as typeof fetch;
  try {
    const text: string[] = [];
    const errors: string[] = [];
    let done = 0;
    await streamChat(
      [{ role: 'user', content: '长任务' }],
      { onDelta: (part) => text.push(part), onError: (error) => errors.push(error), onDone: () => { done += 1; } } as Parameters<typeof streamChat>[1],
      { recoveryTimeoutMs: 5 },
    );
    assert.equal(text.join(''), '仍在生成');
    assert.deepEqual(errors, [], '首段已经到达后不得再按首段超时中断');
    assert.equal(done, 1);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
