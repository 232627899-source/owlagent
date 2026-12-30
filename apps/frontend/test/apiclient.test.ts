/**
 * 门禁：T130 铁律 0 同款清扫——前端统一请求封装的 120 秒哨。
 *
 * 病根（弱化）：默认 120s 超时本身是**该有的止损**（2026-08-30 全链超时收口，挂起的请求到点必断），
 *   但它把后端明摆着开了 30 分钟窗口的活也一刀砍了——下载大视频 / 换 LOGO 时后端还在干活、前端已报
 *   「请求超时了，请重试」，用户以为失败再发一遍＝白烧一次。
 * 两全解：默认 120s **原样不动**（整站放开就是把安全能力砍了），只给这几处显式传 timeoutMs（与后端同口径），
 *   并留 timeoutMs: 0 ＝不限时这条口子。这组测试把「默认仍在」与「豁免口真的生效」两头都钉死。
 *
 * 这是前端第一个 import src/api/ 的测试：client → stores/auth 在**模块顶层**就读 localStorage，
 * Node 里没有它会直接 ReferenceError——所以下面先补桩、再动态 import（顺序不能换）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// ① localStorage 桩必须先于任何模块求值（stores/auth 模块顶层就 getItem）
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (): string => '',
  setItem: (): void => {},
  removeItem: (): void => {},
};
// ② pinia：useAuthStore() 需要一个活动实例（apiFetch 一进来就调它）
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { apiFetch, resolveTimeoutSignal } = await import('../src/api/client');

test('T130 默认 120s 止损原样还在：不传 timeoutMs 一律装超时哨', () => {
  const sig = resolveTimeoutSignal({});
  assert.ok(sig instanceof AbortSignal, '默认必须装哨——不装就回到「挂起请求永不断」的老毛病＝安全能力弱化');
  assert.equal(sig?.aborted, false, '刚装上的哨不该已经触发');
});

test('T130 长请求豁免口：显式 timeoutMs 照样装哨（只是给得更长），绝不静默不设防', () => {
  const sig = resolveTimeoutSignal({ timeoutMs: 30 * 60_000 });
  assert.ok(sig instanceof AbortSignal, '给了 30 分钟也要有哨——豁免的是"太短"，不是"不设防"');
});

test('T130 timeoutMs: 0 ＝不限时（留给后端本就跑完为止的活）', () => {
  assert.equal(resolveTimeoutSignal({ timeoutMs: 0 }), undefined, '0 就是明确的"别装哨"，不该被当成"没传"走默认');
});

test('T130 调用方自带 signal（主动取消）时绝不抢：既有行为零回归', () => {
  const ac = new AbortController();
  assert.equal(resolveTimeoutSignal({ signal: ac.signal }), undefined, '调用方自己管取消，封装不许覆盖它的 signal');
});

test('T130 超时到点翻译成人话，不把浏览器天书甩给用户', async () => {
  const oldFetch = globalThis.fetch;
  // 永不 resolve 的 fetch：只有超时哨能把它掐断——20ms 是为了跑得快，语义与 120s 完全一致
  globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_res, rej) => {
    init?.signal?.addEventListener('abort', () => rej(new DOMException('timeout', 'TimeoutError')));
  })) as typeof fetch;
  const pending = apiFetch('/api/whatever', { timeoutMs: 20 });
  const keepAlive = setTimeout(() => undefined, 50);
  try {
    await assert.rejects(
      pending,
      (e: Error) => e.message === '请求超时了，请重试',
      '超时必须给中文人话',
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = oldFetch;
  }
});

test('T130 timeoutMs 绝不混进 fetch 的 init（那是本封装自己的字段）', async () => {
  const oldFetch = globalThis.fetch;
  let seen: Record<string, unknown> | undefined;
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    seen = init as unknown as Record<string, unknown>;
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }) as typeof fetch;
  try {
    await apiFetch('/api/whatever', { timeoutMs: 30 * 60_000, method: 'POST' });
    assert.ok(seen, 'fetch 应被调到');
    assert.equal('timeoutMs' in (seen as object), false, '自定义字段必须解构剔掉，绝不塞给 fetch');
    assert.equal(seen?.method, 'POST', '其余 RequestInit 字段照常透传');
    assert.ok(seen?.signal instanceof AbortSignal, '哨还是要装上的');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('T130 网络层断给的是断网人话，不是超时话术（两种错别混一起）', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
  try {
    await assert.rejects(
      () => apiFetch('/api/whatever'),
      (e: Error) => e.message !== '请求超时了，请重试' && e.message.length > 0,
      '断网/服务没起要给断网提示，不该冒充超时',
    );
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('浏览器只返回通用网络错误时，以请求本身的超时信号为准', async () => {
  const original = globalThis.fetch;
  const keepAlive = setTimeout(() => undefined, 1000);
  try {
    for (const headersReceived of [false, true]) {
      globalThis.fetch = async (_url, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init!.signal!.addEventListener('abort', () => controller.error(new TypeError('Load failed')), { once: true });
          },
        });
        const response = new Response(body);
        if (!headersReceived) await response.text();
        return response;
      };
      await assert.rejects(apiFetch('/api/bootstrap/state', { timeoutMs: 20 }), {
        message: '请求超时了，请重试', status: 0,
      });
    }
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = original;
  }
});

test('主动取消与超时分开提示，网络断开仍按连接错误处理', async () => {
  const original = globalThis.fetch;
  try {
    const cancel = new AbortController();
    globalThis.fetch = async () => { throw new TypeError('Load failed'); };
    cancel.abort();
    await assert.rejects(apiFetch('/api/auth/me', { signal: cancel.signal }), {
      name: 'AbortError', message: '请求已取消', status: 0,
    });
    await assert.rejects(apiFetch('/api/auth/me'), { message: /网络连接不上/, status: 0 });
  } finally {
    globalThis.fetch = original;
  }
});

test('取消后迟到的 401 不得清掉同令牌的新一轮会话，当前 401 仍须清理', async () => {
  const { useAuthStore } = await import('../src/stores/auth');
  const auth = useAuthStore();
  const original = globalThis.fetch;
  const controller = new AbortController();
  try {
    auth.setSession('fixture', { username: 'demo', role: 'admin', profileDir: '', permissions: {} });
    let finish!: (response: Response) => void;
    globalThis.fetch = () => new Promise<Response>((resolve) => { finish = resolve; });
    const previous = apiFetch('/api/models/state', { signal: controller.signal });
    controller.abort();
    finish(new Response(null, { status: 401 }));
    await assert.rejects(previous, { name: 'AbortError', status: 0 });
    assert.equal(auth.isAuthenticated, true);

    globalThis.fetch = async () => new Response(null, { status: 401 });
    await assert.rejects(apiFetch('/api/models/state'), { status: 401 });
    assert.equal(auth.isAuthenticated, false);
  } finally {
    auth.clear();
    globalThis.fetch = original;
  }
});
