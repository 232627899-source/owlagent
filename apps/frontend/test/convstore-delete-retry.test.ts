/* 2026-10-18 审查（P1-14）：删对话原先是 fire-and-forget——断网/5xx 时本地已移除、服务端还在，
   下次加载以服务端打底合并，「删了又复活」。本闸钉：失败进待重试队列（localStorage），下次加载先重放，
   重放成功即清空队列；重放还是失败就继续留着（绝不因为一次失败就把「删过」这件事忘了）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import type { ViewMessage, Conversation } from '../src/utils/conversation';

const ls = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string): string | null => (ls.has(k) ? (ls.get(k) ?? null) : null),
  setItem: (k: string, v: string): void => { ls.set(k, String(v)); },
  removeItem: (k: string): void => { ls.delete(k); },
};
(globalThis as { window?: unknown }).window = { addEventListener: (): void => {}, dispatchEvent: (): boolean => true };
(globalThis as { document?: unknown }).document = { visibilityState: 'visible', addEventListener: (): void => {} };
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');
const { createConvStore } = await import('../src/utils/chatConvs');

const PENDING = 'owlagent.convs.pendingDelete:user:alice';
const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
let deleteScope = '';
let page: Record<string, unknown> | null = null;
let deleteCalls = 0;
let deleteShouldFail = true;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  if (url.startsWith('/api/chat/conversations/delete') && init?.method === 'POST') {
    deleteScope = new Headers(init.headers).get('X-Owl-Conversation-Scope') || '';
    deleteCalls += 1;
    if (deleteShouldFail) throw new Error('network down');
    return json({ ok: true });
  }
  if (url.startsWith('/api/chat/conversations')) return json(page || { conversations: [] });
  return json({ ok: true });
}) as typeof fetch;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeStore() {
  const auth = useAuthStore();
  auth.setSession('tok', { username: 'alice', role: 'user', permissions: {} } as never);
  return createConvStore({
    auth, messages: ref<ViewMessage[]>([]), conversations: ref<Conversation[]>([]), saveError: ref(''),
    inflight: {}, liveArrays: new Map(), activeJobs: new Map(),
    LEGACY_CONV_KEY: 'legacy', LIVE_KEY: () => 'live', MAX_CONVERSATIONS: 50, convKey: () => 'convs',
    prependConv: (c: Conversation, max: number) => { void c; void max; },
    writePendingNewDraft: () => {},
  });
}

test('删除失败 → 进待重试队列；下次加载先重放，成功即清空', async () => {
  ls.clear();
  deleteCalls = 0;
  deleteShouldFail = true;
  const store = makeStore();
  store.deleteConvsOnServer(['a', 'b']);
  await sleep(60);
  const pending = JSON.parse(ls.get(PENDING) || '[]') as string[];
  assert.deepEqual(pending.sort(), ['a', 'b'], '失败必须记下来（否则服务端还在、下次加载就复活）');

  deleteShouldFail = false;
  await store.loadConversations();
  assert.ok(deleteCalls >= 2, '加载时应重放一次删除');
  assert.equal(ls.has(PENDING), false, '重放成功 → 队列清空');
});

test('重放仍失败 → 队列继续留着（不丢「删过」这件事）', async () => {
  ls.clear();
  deleteCalls = 0;
  deleteShouldFail = true;
  const store = makeStore();
  store.deleteConvsOnServer(['c']);
  await sleep(60);
  await store.loadConversations(); // 这一趟重放还是失败
  const pending = JSON.parse(ls.get(PENDING) || '[]') as string[];
  assert.deepEqual(pending, ['c'], '失败就留着，等联网/下次再试');
});

test('删除重试绑定工作区，未署名的旧队列或其他账号与角色的同名记录不参与', async () => {
  ls.clear();
  deleteCalls = 0;
  deleteShouldFail = false;
  const store = makeStore();
  const scope = 'a'.repeat(24);
  page = { scope, customRole: true, total: 1, conversations: [{ id: 'same', title: '上次未删成功', revision: 2, updatedAt: 4 }] };
  const key = 'owlagent.convs.pendingDelete:';
  for (const other of ['owlagent.convs.pendingDelete', PENDING, key + 'user:bob', key + 'b'.repeat(24)]) {
    ls.set(other, '["same"]');
  }
  await store.loadConversations();
  assert.equal(deleteCalls, 0);
  ls.set(key + scope, '["same"]');
  await store.loadConversations();
  assert.equal(deleteCalls, 1);
  assert.equal(deleteScope, scope);
  assert.equal(ls.has(key + scope), false);
  assert.equal(ls.get(key + 'b'.repeat(24)), '["same"]');
  assert.equal(ls.get(PENDING), '["same"]');
  assert.equal(await store.fetchLinkedConversation('same'), false);
  assert.deepEqual(await store.allConversationIds(), []);
  page = null;
});
