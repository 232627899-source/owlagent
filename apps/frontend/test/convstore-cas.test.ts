import test from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import type { Conversation, ViewMessage } from '../src/utils/conversation';

const storage = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
(globalThis as { window?: unknown }).window = { addEventListener: () => {} };
(globalThis as { document?: unknown }).document = { visibilityState: 'visible', addEventListener: () => {} };
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');
const { createConvStore } = await import('../src/utils/chatConvs');

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('真实createConvStore：后台新增与本地追加交错，旧快照不会覆盖后台消息', async () => {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const original: Conversation = {
    id: 'c-cas', title: '原始', updatedAt: 1, revision: 3,
    messages: [{ id: 'u1', role: 'user', content: '问题', at: 1 }],
  };
  let remote = structuredClone(original);
  const revisions: Array<string | null> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith('/c-cas') && method === 'GET') return json({ conversation: remote, revision: remote.revision });
    if (url.endsWith('/c-cas') && method === 'PUT') {
      const expected = new Headers(init?.headers).get('If-Match');
      revisions.push(expected);
      const body = JSON.parse(String(init?.body)) as Conversation;
      if (Number(expected?.replaceAll('"', '')) !== remote.revision) {
        return json({ code: 'CONVERSATION_REVISION_CONFLICT', error: '冲突', conversation: remote, currentRevision: remote.revision }, 409);
      }
      remote = { ...body, revision: (remote.revision || 0) + 1 };
      return json({ ok: true, id: 'c-cas', revision: remote.revision });
    }
    return json({ ok: true });
  }) as typeof fetch;
  const conversations = ref<Conversation[]>([structuredClone(original)]);
  const messages = ref<ViewMessage[]>([]);
  const store = createConvStore({
    auth,
    messages,
    conversations,
    saveError: ref(''),
    inflight: {},
    liveArrays: new Map(),
    activeJobs: new Map(),
    LEGACY_CONV_KEY: 'test-cas.legacy',
    LIVE_KEY: () => 'test-cas.live',
    MAX_CONVERSATIONS: 20,
    convKey: () => 'test-cas.convs',
    prependConv: (c, max) => { conversations.value = [c, ...conversations.value.filter((x) => x.id !== c.id)].slice(0, max); },
    writePendingNewDraft: () => {},
  });
  store.pushConvToServer(conversations.value[0]);
  remote = {
    ...structuredClone(remote), revision: 4, updatedAt: 2,
    messages: [...(remote.messages || []), { id: 'job-new', role: 'assistant', content: '后台刚完成', at: 2, jobId: 'job-new' }],
  };
  store.persistConv('c-cas', [...(conversations.value[0].messages || []), { role: 'user', content: '本端补充', at: 3 }]);
  for (let i = 0; i < 80 && revisions.length < 2; i++) await sleep(10);
  await sleep(50);
  assert.deepEqual(revisions, ['"3"', '"4"']);
  assert.deepEqual((remote.messages || []).map((m) => m.id), ['u1', 'job-new', (remote.messages || [])[2]?.id]);
  assert.equal((remote.messages || [])[2]?.content, '本端补充');
  assert.equal(remote.revision, 5);
  assert.equal(conversations.value[0]?.revision, 5);
  assert.ok((conversations.value[0].messages || []).every((m) => !!m.id));
});

test('真实createConvStore：后台先补首条提问，前端随后冲突重放，两端都不能重复同一条用户命令', async () => {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const command = '帮我写10篇新闻报道，每篇不低于1000字，word文档发我';
  const convId = 'c-lead-race';
  let remote: Conversation = { id: convId, title: command.slice(0, 24), updatedAt: 0, revision: 0, messages: [] };
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith(`/${convId}`) && method === 'GET') return json({ conversation: remote, revision: remote.revision });
    if (url.endsWith(`/${convId}`) && method === 'PUT') {
      puts += 1;
      const expected = Number(new Headers(init?.headers).get('If-Match')?.replaceAll('"', ''));
      if (puts === 1) {
        const incoming = JSON.parse(String(init?.body)) as Conversation;
        const leadUserId = incoming.messages?.find((m) => m.role === 'user')?.id;
        assert.ok(leadUserId, '后端补首条提问前必须收到前端用户消息 ID');
        remote = {
          ...remote, revision: 1, updatedAt: 10,
          messages: [
            { id: leadUserId, role: 'user', content: command, at: 150 },
            { id: 'server-assistant', role: 'assistant', content: '已生成', at: 200, jobId: 'job-1' },
          ],
        };
        return json({ code: 'CONVERSATION_REVISION_CONFLICT', conversation: remote, currentRevision: 1 }, 409);
      }
      if (expected !== remote.revision) return json({ code: 'CONVERSATION_REVISION_CONFLICT', conversation: remote, currentRevision: remote.revision }, 409);
      const body = JSON.parse(String(init?.body)) as Conversation;
      remote = { ...body, revision: (remote.revision || 0) + 1 };
      return json({ ok: true, id: convId, revision: remote.revision });
    }
    return json({ ok: true });
  }) as typeof fetch;
  const original: Conversation = {
    id: convId, title: command.slice(0, 24), updatedAt: 1, revision: 0,
    messages: [
      { id: 'local-user', role: 'user', content: command },
      { id: 'local-assistant', role: 'assistant', content: '已生成', at: 200, jobId: 'job-1' },
    ],
  };
  const conversations = ref<Conversation[]>([structuredClone(original)]);
  const store = createConvStore({
    auth,
    messages: ref<ViewMessage[]>([]),
    conversations,
    saveError: ref(''),
    inflight: {},
    liveArrays: new Map(),
    activeJobs: new Map(),
    LEGACY_CONV_KEY: 'test-lead-race.legacy',
    LIVE_KEY: () => 'test-lead-race.live',
    MAX_CONVERSATIONS: 20,
    convKey: () => 'test-lead-race.convs',
    prependConv: (c, max) => { conversations.value = [c, ...conversations.value.filter((x) => x.id !== c.id)].slice(0, max); },
    writePendingNewDraft: () => {},
  });
  store.pushConvToServer(conversations.value[0]);
  for (let i = 0; i < 100 && puts < 2; i++) await sleep(10);
  await sleep(40);
  assert.equal(puts, 2, '首次冲突后应重放一次并成功');
  assert.equal((remote.messages || []).filter((m) => m.role === 'user').length, 1, '服务端只能有一条用户命令');
  assert.equal((conversations.value[0].messages || []).filter((m) => m.role === 'user').length, 1, '页面也只能有一条用户命令');
  assert.equal((remote.messages || []).filter((m) => m.jobId === 'job-1').length, 1, '同一作业的助手回复仍只留一条');
});

test('真实createConvStore：同轮空占位没有ID和作业号时，回写只认领身份不重复追加', async () => {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const convId = 'c-pending-identity';
  const liveMessages: ViewMessage[] = [
    { id: 'local-user', role: 'user', content: '问题', at: 100 },
    { role: 'assistant', content: '', at: 200 },
  ];
  let remote: Conversation = {
    id: convId, title: '问题', updatedAt: 100, revision: 1,
    messages: [liveMessages[0], { id: 'server-assistant', role: 'assistant', content: '服务端先交付', at: 200, jobId: 'job-pending' }],
  };
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';
    if (url.endsWith(`/${convId}`) && method === 'GET') return json({ conversation: remote, revision: remote.revision });
    if (url.endsWith(`/${convId}`) && method === 'PUT') {
      puts += 1;
      const expected = Number(new Headers(init?.headers).get('If-Match')?.replaceAll('"', ''));
      if (puts === 1) return json({ code: 'CONVERSATION_REVISION_CONFLICT', conversation: remote, currentRevision: remote.revision }, 409);
      if (expected !== remote.revision) return json({ code: 'CONVERSATION_REVISION_CONFLICT', conversation: remote, currentRevision: remote.revision }, 409);
      const body = JSON.parse(String(init?.body)) as Conversation;
      remote = { ...body, revision: (remote.revision || 0) + 1 };
      return json({ ok: true, id: convId, revision: remote.revision });
    }
    return json({ ok: true });
  }) as typeof fetch;
  const original: Conversation = { id: convId, title: '问题', updatedAt: 100, revision: 0, messages: liveMessages };
  const conversations = ref<Conversation[]>([original]);
  const store = createConvStore({
    auth,
    messages: ref<ViewMessage[]>([]),
    conversations,
    saveError: ref(''),
    inflight: {},
    liveArrays: new Map([[convId, liveMessages]]),
    activeJobs: new Map(),
    LEGACY_CONV_KEY: 'test-pending-identity.legacy',
    LIVE_KEY: () => 'test-pending-identity.live',
    MAX_CONVERSATIONS: 20,
    convKey: () => 'test-pending-identity.convs',
    prependConv: (c, max) => { conversations.value = [c, ...conversations.value.filter((x) => x.id !== c.id)].slice(0, max); },
    writePendingNewDraft: () => {},
  });
  store.pushConvToServer(original);
  for (let i = 0; i < 100 && puts < 2; i++) await sleep(10);
  await sleep(40);
  assert.equal(puts, 2);
  assert.equal(liveMessages.filter((m) => m.role === 'assistant').length, 1);
  assert.equal(liveMessages[1].jobId, 'job-pending');
  assert.equal(liveMessages[1].id, remote.messages?.[1].id);
  assert.equal((remote.messages || []).filter((m) => m.role === 'assistant').length, 1);
});

test('长会话收到保存回执时不逐条扫描已有历史，保留流式正文并按作业号去重', async (t) => {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const id = 'c-history';
  const history: ViewMessage[] = Array.from({ length: 2000 }, (_, i) =>
    ({ id: 'm' + i, role: 'user', at: i, content: String(i) }));
  let reads = 0;
  const live: ViewMessage[] = history.map(m => ({ ...m, get id() { reads++; return m.id; } }));
  const streaming: ViewMessage = { id: 'local', jobId: 'same', role: 'assistant', at: 2001, content: '正在继续' };
  live.push(streaming);
  const original: Conversation = {
    id, title: '长会话', updatedAt: 2001, revision: 1,
    messages: [...history,
      { id: 'server', jobId: 'same', role: 'assistant', at: 2001, content: '旧回复' },
      { id: 'extra', role: 'user', at: 2000, content: '补到的消息' }],
  };
  const conversations = ref<Conversation[]>([original]);
  const store = createConvStore({
    auth, messages: ref([]), conversations, saveError: ref(''), inflight: {},
    liveArrays: new Map([[id, live]]), activeJobs: new Map(), MAX_CONVERSATIONS: 20,
    LEGACY_CONV_KEY: 'history.legacy', LIVE_KEY: () => 'history.live', convKey: () => 'history.convs',
    prependConv: () => {}, writePendingNewDraft: () => {},
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(String(input).endsWith('/' + id));
    assert.equal(init?.method, 'PUT');
    return json({ ok: true, id, revision: 2 });
  });
  store.pushConvToServer(original);
  for (let i = 0; i < 200 && conversations.value[0].revision !== 2; i++) await sleep(10);
  assert.equal(conversations.value[0].revision, 2);
  assert.equal(live.length, history.length + 2);
  assert.equal(live.at(-1), streaming);
  assert.equal(streaming.content, '正在继续');
  assert.equal(live.at(-2)?.id, 'extra');
  assert.deepEqual(live.slice(0, history.length).map(m => m.content), history.map(m => m.content));
  assert.ok(reads > 0 && reads <= history.length * 4, '已有消息的 ID 读取次数为 ' + reads);
});
