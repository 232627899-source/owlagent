/* 2026-10-18 审查（P1-13）：会话过期时原来只 auth.clear()、不跳转——云端用户停在对话页，后续请求全 401，
   而且 persistConv 因 isMySession() 变 false 全部静默 return（刚才聊的没存上，用户不知道）。
   本闸钉：401 → 广播 owlagent:unauthorized（由 App.vue 负责跳登录页）；非 401 不广播。 */
import test from 'node:test';
import assert from 'node:assert/strict';

const ls = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string): string | null => (ls.has(k) ? (ls.get(k) ?? null) : null),
  setItem: (k: string, v: string): void => { ls.set(k, String(v)); },
  removeItem: (k: string): void => { ls.delete(k); },
};
const events: string[] = [];
(globalThis as { window?: unknown }).window = {
  addEventListener: (): void => {},
  dispatchEvent: (e: { type?: string }): boolean => { events.push(String(e?.type)); return true; },
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { apiGet } = await import('../src/api/client');

const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
let mode: '401' | '500' | 'ok' = '401';
globalThis.fetch = (async (): Promise<Response> => {
  if (mode === '401') return json({ error: '登录已过期' }, 401);
  if (mode === '500') return json({ error: 'boom' }, 500);
  return json({ ok: true });
}) as typeof fetch;

test('401 → 广播 owlagent:unauthorized（App 据此跳登录页）', async () => {
  events.length = 0;
  mode = '401';
  await apiGet('/api/x').catch(() => {});
  assert.deepEqual(events, ['owlagent:unauthorized']);
});

test('500 / 正常请求 → 不广播（别把一次普通失败当成登录过期）', async () => {
  events.length = 0;
  mode = '500';
  await apiGet('/api/x').catch(() => {});
  mode = 'ok';
  await apiGet('/api/x');
  assert.deepEqual(events, []);
});

const admin = { username: 'admin', role: 'admin' as const, profileDir: 'default', permissions: {} };
const alice = { username: 'alice', role: 'user' as const, profileDir: 'u-alice', permissions: {} };

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

test('P1-23：旧管理员请求的 401 不得清掉新代登 token / priorToken，也不广播', async () => {
  const { useAuthStore } = await import('../src/stores/auth');
  const auth = useAuthStore();
  auth.setSession('admin-old', admin);
  const oldFetch = globalThis.fetch;
  const response = deferredResponse();
  globalThis.fetch = (() => response.promise) as typeof fetch;
  events.length = 0;
  try {
    const pending = apiGet('/api/old-admin-request');
    auth.beginImpersonation('imp-new', alice, 'admin');
    response.resolve(json({ error: '旧会话已过期' }, 401));
    await pending.catch(() => {});
    assert.equal(auth.token, 'imp-new');
    assert.equal(auth.priorToken, 'admin-old');
    assert.equal(ls.get('owlagent.token'), 'imp-new');
    assert.equal(ls.get('owlagent.priorToken'), 'admin-old');
    assert.deepEqual(events, []);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('P1-23：Studio 裸 fetch 的旧 401 同样不得清新代登；当前 401 仍清身份并广播', async () => {
  const { useAuthStore } = await import('../src/stores/auth');
  const { studioGetJob } = await import('../src/api/studio');
  const auth = useAuthStore();
  const oldFetch = globalThis.fetch;
  try {
    auth.setSession('studio-admin-old', admin);
    const stale = deferredResponse();
    globalThis.fetch = (() => stale.promise) as typeof fetch;
    events.length = 0;
    const pending = studioGetJob('old-job');
    auth.beginImpersonation('studio-imp-new', alice, 'admin');
    stale.resolve(json({ error: '旧会话已过期' }, 401));
    await pending.catch(() => {});
    assert.equal(auth.token, 'studio-imp-new');
    assert.equal(auth.priorToken, 'studio-admin-old');
    assert.deepEqual(events, []);

    auth.setSession('studio-current', admin);
    globalThis.fetch = (async () => json({ error: '当前会话已过期' }, 401)) as typeof fetch;
    await studioGetJob('current-job').catch(() => {});
    assert.equal(auth.token, '');
    assert.deepEqual(events, ['owlagent:unauthorized']);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
