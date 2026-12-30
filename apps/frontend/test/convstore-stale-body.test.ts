/**
 * 对话正文「没取到 / 本机那份是旧的」绝不冒充全文（2026-09-25·丢数据排查）。
 *   T55 起没打开过的对话只有目录（messages 缺位＝未加载≠空对话）。下面几处曾把「没加载」当成「是空的」或把旧正文当最新：
 *   本机缓存旧（另一台设备上接着聊过）却被拼上服务端的新版本号、换电脑首次打开时图片对账给没打开过的对话造出「只有图」的正文、
 *   打开时服务端取不到就拿旧缓存当全文——点开只看到旧的 / 只剩几张图，接着说一句，整段不全的正文就推上服务端把原有历史冲掉。
 * 钉的是：
 *  ① 本机缓存比服务端旧：缓存里的旧正文绝不被标成新版本；点开拿的是服务端最新全文；
 *  ② 换电脑首次打开（本机没有任何缓存）：图片对账绝不给没打开过的对话造正文；
 *  ③ 打开时服务端取不到、本机也没缓存：如实返回取不到；就算有人往里存了一句，也绝不把只有这一句的正文推上服务端；
 *  ④ 服务端取不到、本机只有旧版正文：旧正文照样拿得到（只给看），但不当成这条对话的全文；
 *  ⑤ 取到了（服务端恢复）：照常加载、照常保存推送——能力一点不少。
 * 真的 createConvStore；浏览器本地库换成内存版，网络换成记账的假服务端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import type { ViewMessage, Conversation } from '../src/utils/conversation';

// localStorage 桩：必须先于任何模块求值（stores/auth 模块顶层就 getItem）
const lsData = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string): string | null => (lsData.has(k) ? (lsData.get(k) ?? null) : null),
  setItem: (k: string, v: string): void => {
    lsData.set(k, String(v));
  },
  removeItem: (k: string): void => {
    lsData.delete(k);
  },
};
(globalThis as { window?: unknown }).window = { addEventListener: (): void => {} };
(globalThis as { document?: unknown }).document = { visibilityState: 'visible', addEventListener: (): void => {} };

// 内存版浏览器本地库：只实现 utils/idb.ts 用到的那几样（open → onsuccess；transaction().objectStore().get / put；oncomplete）
const idbData = new Map<string, unknown>();
type Req = { result?: unknown; error?: unknown; onsuccess?: () => void; onerror?: () => void };
const fakeDb = {
  objectStoreNames: { contains: (): boolean => true },
  createObjectStore: (): void => {},
  onclose: null as null | (() => void),
  onversionchange: null as null | (() => void),
  transaction: () => {
    const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error?: unknown; objectStore: () => unknown } = {
      objectStore: () => ({
        get: (k: string): Req => {
          const req: Req = {};
          queueMicrotask(() => {
            req.result = idbData.has(k) ? structuredClone(idbData.get(k)) : undefined;
            req.onsuccess?.();
          });
          return req;
        },
        put: (v: unknown, k: string): Req => {
          idbData.set(k, structuredClone(v));
          queueMicrotask(() => tx.oncomplete?.());
          return {};
        },
      }),
    };
    return tx;
  },
};
(globalThis as { indexedDB?: unknown }).indexedDB = {
  open: (): Req & { onupgradeneeded?: () => void } => {
    const req: Req & { onupgradeneeded?: () => void } = {};
    queueMicrotask(() => {
      req.result = fakeDb;
      req.onsuccess?.();
    });
    return req;
  },
};

const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');
const { createConvStore } = await import('../src/utils/chatConvs');
const { createDeliveries } = await import('../src/utils/chatDeliveries');

// 假服务端：目录（带消息条数）/ 单条全文（可注入「这会儿取不到」）/ 推送记账 / 图片对账（上报为空＝回全部对话，与真服务端同口径）
const server = {
  page: {} as { scope?: string; total?: number; nextCursor?: string },
  imageReads: [] as string[][],
  metas: [] as Array<Conversation & { messagesCount?: number }>,
  full: new Map<string, Conversation>(),
  failGet: new Set<string>(),
  outputs: {} as Record<string, Array<{ url: string; at?: number }>>,
  puts: [] as Array<{ id: string; body: { messages?: ViewMessage[] } }>,
  deliveries: [] as Array<{ convId: string; title?: string; content: string; at: number; jobId: string; jobName?: string }>,
};
const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method || 'GET';
  if (url.startsWith('/api/chat/conversations?meta=1')) return json({ ...server.page, conversations: server.metas });
  if (url === '/api/chat/scheduled-deliveries') return json({ deliveries: server.deliveries.splice(0) });
  const one = /^\/api\/chat\/conversations\/([^/?]+)$/.exec(url);
  if (one && method === 'GET') {
    const id = decodeURIComponent(one[1]);
    if (server.failGet.has(id)) return json({ error: '服务暂时不可用' }, 503);
    const c = server.full.get(id);
    return c ? json({ conversation: c }) : json({ error: '会话不存在' }, 404);
  }
  if (one && method === 'PUT') {
    server.puts.push({ id: decodeURIComponent(one[1]), body: JSON.parse(String(init?.body || '{}')) });
    return json({ ok: true });
  }
  if (url === '/api/chat/outputs') {
    const asked = Object.keys((JSON.parse(String(init?.body || '{}')) as { convs?: Record<string, unknown> }).convs || {});
    server.imageReads.push(asked);
    const out = asked.length ? Object.fromEntries(asked.filter((id) => server.outputs[id]).map((id) => [id, server.outputs[id]])) : server.outputs;
    return json({ outputs: out });
  }
  return json({ ok: true });
}) as typeof fetch;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const u = (content: string): ViewMessage => ({ role: 'user', content });
const a = (content: string, at: number): ViewMessage => ({ role: 'assistant', content, at });
const cachedOf = (id: string): Conversation | undefined => ((idbData.get('test.convs') as Conversation[] | undefined) || []).find((c) => c.id === id);

function reset(): void {
  idbData.clear();
  lsData.clear();
  server.metas = [];
  server.page = {};
  server.imageReads.length = 0;
  server.full.clear();
  server.failGet.clear();
  server.outputs = {};
  server.puts.length = 0;
  server.deliveries.length = 0;
}

function makeStore() {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const messages = ref<ViewMessage[]>([]);
  const conversations = ref<Conversation[]>([]);
  const saveError = ref('');
  const inflight: Record<string, boolean> = {};
  const store = createConvStore({
    auth,
    messages,
    conversations,
    saveError,
    inflight,
    liveArrays: new Map(),
    activeJobs: new Map(),
    LEGACY_CONV_KEY: 'test.legacy',
    LIVE_KEY: () => 'test.live',
    MAX_CONVERSATIONS: 50,
    convKey: () => 'test.convs',
    prependConv: (c, max) => {
      conversations.value = [c, ...conversations.value.filter((x) => x.id !== c.id)].slice(0, max);
    },
    writePendingNewDraft: () => {},
  });
  return { store, messages, conversations, saveError, inflight };
}

test('① 另一台设备上接着聊过（服务端比本机缓存新）：本机旧正文绝不被标成新版本冒充；点开拿的是服务端最新全文', async () => {
  reset();
  idbData.set('test.convs', [{ id: 'c1', title: '周报', updatedAt: 1000, messages: [u('第一问'), a('第一答', 1000)] }]);
  server.metas = [{ id: 'c1', title: '周报', updatedAt: 2000, messagesCount: 4 }];
  server.full.set('c1', { id: 'c1', title: '周报', updatedAt: 2000, messages: [u('第一问'), a('第一答', 1000), u('另一台设备上的第二问'), a('第二答', 2000)] });
  const { store, conversations } = makeStore();
  await store.loadConversations();
  const cached = cachedOf('c1');
  assert.ok(!(cached?.updatedAt === 2000 && cached.messages?.length === 2), `本机旧正文（2 条）绝不能被标成服务端的新版本号（实得版本 ${cached?.updatedAt}、${cached?.messages?.length} 条）`);
  await store.ensureConvLoaded('c1');
  assert.equal(conversations.value.find((c) => c.id === 'c1')?.messages?.length, 4, '点开拿的是服务端最新全文（4 条），不是本机旧的 2 条');
});

test('② 换电脑首次打开（本机没有任何缓存）：图片对账绝不给没打开过的对话造「只有图」的正文', async () => {
  reset();
  server.metas = [{ id: 'c2', title: '海报', updatedAt: 3000, messagesCount: 6 }];
  server.outputs = { c2: [{ url: '/api/media/alice/p1.png', at: 2500 }] };
  const { store, conversations } = makeStore();
  await store.loadConversations();
  await store.reconcileLostImages();
  await sleep(20);
  assert.equal(Array.isArray(conversations.value.find((c) => c.id === 'c2')?.messages), false, '没打开过的对话仍只有目录（点开时再从服务端取全文）');
  assert.ok(!Array.isArray(cachedOf('c2')?.messages), '本机缓存里也不许写进一份只有图的正文');
});

test('③ 打开时服务端取不到、本机也没缓存：如实返回取不到；就算有人往里存了一句，也绝不把只有这一句的正文推上服务端', async () => {
  reset();
  server.metas = [{ id: 'c3', title: '合同', updatedAt: 4000, messagesCount: 8 }];
  server.failGet.add('c3');
  const { store, conversations, saveError } = makeStore();
  await store.loadConversations();
  assert.equal(await store.ensureConvLoaded('c3'), null, '取不到就如实说取不到');
  store.persistConv('c3', [u('接着上次的说')]);
  await sleep(700);
  const bad = server.puts.filter((p) => p.id === 'c3' && Array.isArray(p.body.messages));
  assert.equal(bad.length, 0, '只有这一句的正文绝不推上服务端（那会冲掉服务端的 8 条历史）');
  assert.equal(Array.isArray(conversations.value.find((c) => c.id === 'c3')?.messages), false, '这条对话仍按「没加载」对待，不被这一句冒充成全文');
  assert.ok(saveError.value, '如实告诉用户这一下没存上（不静默）');
});

test('④ 服务端取不到、本机只有旧版正文：旧正文照样拿得到（只给看），但不当成这条对话的全文', async () => {
  reset();
  idbData.set('test.convs', [{ id: 'c4', title: '报价', updatedAt: 1000, messages: [u('一'), a('一答', 1000)] }]);
  server.metas = [{ id: 'c4', title: '报价', updatedAt: 5000, messagesCount: 4 }];
  server.failGet.add('c4');
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(await store.ensureConvLoaded('c4'), null, '取不到最新全文就如实返回取不到（旧版不冒充最新）');
  assert.equal(Array.isArray(conversations.value.find((c) => c.id === 'c4')?.messages), false, '内存里仍是「没加载」');
  const peek = await store.peekCachedBody('c4');
  assert.equal(peek?.length, 2, '本机旧版正文照样拿得到、先给用户看（有旧正文好过空白）');
});

test('⑥ 旧版已经写坏的缓存（旧正文被标成了新版本号）：条数对不上就不当全文，点开照样取服务端最新的，本机缓存随之修好', async () => {
  reset();
  idbData.set('test.convs', [{ id: 'c6', title: '周报', updatedAt: 2000, messages: [u('第一问'), a('第一答', 1000)] }]); // 版本号是新的、正文却是旧的 2 条
  server.metas = [{ id: 'c6', title: '周报', updatedAt: 2000, messagesCount: 4 }];
  server.full.set('c6', { id: 'c6', title: '周报', updatedAt: 2000, messages: [u('第一问'), a('第一答', 1000), u('第二问'), a('第二答', 2000)] });
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(Array.isArray(conversations.value.find((c) => c.id === 'c6')?.messages), false, '条数对不上：不拿这份缓存当全文');
  await store.ensureConvLoaded('c6');
  assert.equal(conversations.value.find((c) => c.id === 'c6')?.messages?.length, 4, '点开取的是服务端最新全文');
  await store.writeConversations();
  assert.equal(cachedOf('c6')?.messages?.length, 4, '本机缓存随之修好');
});

test('⑦ 旧版改名 / 置顶把服务端清成 0 条的自愈照旧：同版本、服务端报 0 条、本机有全文 → 用本机全文补传回去', async () => {
  reset();
  idbData.set('test.convs', [{ id: 'c7', title: '会议纪要', updatedAt: 3000, messages: [u('记一下'), a('好的', 3000)] }]);
  server.metas = [{ id: 'c7', title: '会议纪要', updatedAt: 3000, messagesCount: 0 }];
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(conversations.value.find((c) => c.id === 'c7')?.messages?.length, 2, '本机全文照常挂上');
  await sleep(700);
  const healed = server.puts.filter((p) => p.id === 'c7' && p.body.messages?.length === 2);
  assert.equal(healed.length, 1, '把本机全文补传回服务端（自愈能力一点不少）');
});

test('⑦b 真服务端的目录每条都带版本号，旧版缓存没有：清空的对话照样补回来，标题和置顶以服务端为准', async () => {
  // 0＝老数据从没有过版本号；1＝被旧版清空以后，又在别的电脑上改过名
  for (const revision of [0, 1]) {
    reset();
    idbData.set('test.convs', [{ id: 'c7', title: '旧标题', updatedAt: 3000, messages: [u('记一下'), a('好的', 3000)] }]);
    server.metas = [{ id: 'c7', title: '改过的标题', pinned: true, updatedAt: 3000, revision, messagesCount: 0 }];
    const { store, conversations } = makeStore();
    await store.loadConversations();
    assert.equal(conversations.value.find((c) => c.id === 'c7')?.messages?.length, 2, `版本号 ${revision}：本机全文照常挂上`);
    await sleep(700);
    const healed = server.puts.filter((p) => p.id === 'c7' && p.body.messages?.length === 2);
    assert.equal(healed.length, 1, `版本号 ${revision}：把本机全文补传回服务端`);
    const body = healed[0].body as Partial<Conversation>;
    assert.equal(body.title, '改过的标题', '补正文不许把服务端改过的标题改回去');
    assert.equal(body.pinned, true, '补正文不许把服务端的置顶取消掉');
  }
});

test('⑦c 有版本号的缓存和服务端对不上版本：服务端报 0 条也不拿旧正文补回去', async () => {
  reset();
  idbData.set('test.convs', [{ id: 'c7', title: '会议纪要', updatedAt: 3000, revision: 2, messages: [u('记一下'), a('好的', 3000)] }]);
  server.metas = [{ id: 'c7', title: '会议纪要', updatedAt: 3000, revision: 3, messagesCount: 0 }];
  const { store, conversations } = makeStore();
  await store.loadConversations();
  await sleep(700);
  assert.equal(conversations.value.find((c) => c.id === 'c7')?.messages, undefined, '版本对不上，正文点开时再从服务端取');
  assert.equal(server.puts.length, 0, '不往服务端推');
});

test('⑦d 老版本全局缓存比服务端新：没有版本号也要补传，补传完才清掉；比服务端旧的不补传', async () => {
  reset();
  idbData.set('test.legacy', [
    { id: 'newer', title: '本机新版', updatedAt: 5000, messages: [u('一'), a('一答', 1000), u('本机多写的一句')] },
    { id: 'older', title: '本机旧版', updatedAt: 1000, messages: [u('很早以前')] },
  ]);
  server.metas = [
    { id: 'newer', title: '服务端旧版', updatedAt: 2000, revision: 1, messagesCount: 2 },
    { id: 'older', title: '服务端新版', updatedAt: 4000, revision: 1, messagesCount: 6 },
  ];
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(conversations.value.find((c) => c.id === 'newer')?.messages?.length, 3, '本机新版的正文留住了');
  assert.equal(conversations.value.find((c) => c.id === 'older')?.title, '服务端新版');
  await sleep(700);
  assert.deepEqual(server.puts.map((p) => p.id), ['newer'], '只补传本机更新的那条');
  assert.equal(server.puts[0].body.messages?.at(-1)?.content, '本机多写的一句');
  assert.equal(cachedOf('newer')?.messages?.length, 3, '本用户的缓存里也有全文');
  assert.deepEqual(idbData.get('test.legacy'), [], '收进来以后才清老缓存');
});

test('⑤ 服务端恢复后：照常加载、照常保存推送（能力一点不少）', async () => {
  reset();
  server.metas = [{ id: 'c5', title: '方案', updatedAt: 6000, messagesCount: 2 }];
  server.full.set('c5', { id: 'c5', title: '方案', updatedAt: 6000, messages: [u('做个方案'), a('好的', 6000)] });
  server.failGet.add('c5');
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(await store.ensureConvLoaded('c5'), null);
  server.failGet.delete('c5');
  const got = await store.ensureConvLoaded('c5');
  assert.equal(got?.messages?.length, 2, '服务端恢复后照常取到全文');
  const msgs = [...(conversations.value.find((c) => c.id === 'c5')?.messages || []), u('再加一页')];
  store.persistConv('c5', msgs);
  await sleep(700);
  const pushed = server.puts.filter((p) => p.id === 'c5' && Array.isArray(p.body.messages));
  assert.equal(pushed.length, 1, '已加载的对话照常推送');
  assert.equal(pushed[0]?.body.messages?.length, 3, '推的是完整的三条');
});

function makeDeliveries(h: ReturnType<typeof makeStore>, currentId = '', mediaUnavailable = ref(false)) {
  return createDeliveries({
    messages: h.messages,
    conversations: h.conversations,
    currentId: ref(currentId),
    showToast: () => {},
    scrollToBottom: () => {},
    saveConversations: h.store.saveConversations,
    MAX_CONVERSATIONS: 50,
    backendDown: ref(false),
    supervisorMissing: ref(false),
    mediaUnavailable,
    persistConv: h.store.persistConv,
    scheduledPreviews: {},
    ensureConvLoaded: h.store.ensureConvLoaded,
    systemAlerts: ref([]),
    diskLow: ref(null),
    lastExit: ref(null),
    issueUnread: ref(0),
  });
}

test('⑧ 定时任务结果送到一条正文取不到的对话：绝不拿这一条造出不全的正文（服务端已权威落库，点开时整段取回）', async () => {
  reset();
  server.metas = [{ id: 'c8', title: '日报', updatedAt: 7000, messagesCount: 10 }];
  server.failGet.add('c8');
  const h = makeStore();
  await h.store.loadConversations();
  server.deliveries.push({ convId: 'c8', title: '日报', content: '今日日报已生成', at: 7100, jobId: 'j8' });
  await makeDeliveries(h).pollScheduledDeliveries();
  await sleep(700);
  const c8 = h.conversations.value.find((c) => c.id === 'c8');
  assert.equal(Array.isArray(c8?.messages), false, '仍按「没加载」对待，不被这一条冒充成全文');
  assert.equal(h.conversations.value[0]?.id, 'c8', '顶到列表最前（让用户知道有新结果）');
  assert.equal(server.puts.filter((p) => p.id === 'c8' && Array.isArray(p.body.messages)).length, 0, '绝不把只有这一条的正文推上服务端');
  assert.ok(!Array.isArray(cachedOf('c8')?.messages), '本机缓存里也不写进这份不全的正文');
});

test('⑨ 结果送到一条本机列表里没有的对话（别的设备上建的 / 被挤出列表）：只建目录条目，点开时从服务端取全文', async () => {
  reset();
  server.full.set('c9', { id: 'c9', title: '周报', updatedAt: 8000, messages: [u('那边设备上的问题'), a('那边的回答', 7900), a('周报结果', 8000)] });
  const h = makeStore();
  await h.store.loadConversations();
  server.deliveries.push({ convId: 'c9', title: '周报', content: '周报结果', at: 8000, jobId: 'j9' });
  await makeDeliveries(h).pollScheduledDeliveries();
  const c9 = h.conversations.value.find((c) => c.id === 'c9');
  assert.ok(c9, '列表里亮出这条对话');
  assert.equal(Array.isArray(c9?.messages), false, '只建目录，不拿这一条当它的全文');
  await h.store.ensureConvLoaded('c9');
  assert.equal(h.conversations.value.find((c) => c.id === 'c9')?.messages?.length, 3, '点开取到服务端的完整三条');
});

test('⑩ 眼前这条正文先前没取到、结果送到时服务端恢复了：换上取到的最新全文（结果已在里面、不重复），不往空白里塞', async () => {
  reset();
  server.metas = [{ id: 'c10', title: '方案', updatedAt: 9000, messagesCount: 3 }];
  server.full.set('c10', { id: 'c10', title: '方案', updatedAt: 9100, messages: [u('写个方案'), a('方案初稿', 9000), a('定时复核结果', 9100)] });
  const h = makeStore();
  await h.store.loadConversations();
  h.messages.value = []; // 打开时没取到：屏幕上是空白
  server.deliveries.push({ convId: 'c10', title: '方案', content: '定时复核结果', at: 9100, jobId: 'j10' });
  await makeDeliveries(h, 'c10').pollScheduledDeliveries();
  await sleep(700);
  assert.equal(h.messages.value.length, 3, '屏幕换成服务端最新的完整三条（结果只出现一次）');
  assert.equal(server.puts.filter((p) => p.id === 'c10' && (p.body.messages?.length ?? 3) < 3).length, 0, '绝不推一份比服务端少的正文');
});

test('⑪ 已完成接续：本地空占位被服务端真实正文和 PPT 补回，忙碌时不覆盖，同步不再上传', async () => {
  reset();
  const finalMessage: ViewMessage = {
    role: 'assistant', content: '<think>逐页核对</think>已完成：20 页 PPT 已逐页核对，下载卡片在上方。',
    at: 9200, jobId: 'job-resume-11', docs: [{ url: '/api/media/alice/files/training.pptx', name: '新人入职培训（20页）', ext: 'pptx' }],
  };
  server.metas = [{ id: 'c11', title: '新人培训', updatedAt: 9000, messagesCount: 4 }];
  server.full.set('c11', { id: 'c11', title: '新人培训', updatedAt: 9200, messages: [u('新人培训 PPT，20 页'), a('初稿', 9000), u('（系统接续）继续收尾'), finalMessage] });
  const h = makeStore();
  await h.store.loadConversations();
  const local = h.conversations.value[0]!;
  local.messages = [u('新人培训 PPT，20 页'), a('初稿', 9000), u('（系统接续）继续收尾'), { role: 'assistant', content: '', at: 9100, jobId: 'job-resume-11' }];
  h.messages.value = local.messages.map((m) => ({ ...m }));
  server.metas[0]!.updatedAt = 9200;

  h.inflight.c11 = true;
  assert.deepEqual(await h.store.syncConvsFromServer('c11', () => true), [], '仍在运行时不抢本地进度');
  assert.equal(h.messages.value[3]?.content, '');
  h.inflight.c11 = false;
  assert.deepEqual(await h.store.syncConvsFromServer('c11', () => true), ['c11']);
  assert.match(h.messages.value[3]?.content || '', /已完成：20 页 PPT 已逐页核对/);
  assert.equal(h.messages.value[3]?.docs?.[0]?.url, '/api/media/alice/files/training.pptx');
  await h.store.writeConversations();
  assert.equal(cachedOf('c11')?.messages?.[3]?.content, finalMessage.content, '本地缓存也恢复完整原文');
  await sleep(300);
  assert.equal(server.puts.filter((p) => p.id === 'c11').length, 0, '从服务端对齐不触发回传，不形成同步循环');
});

test('⑫ 完成结果拉取较慢时用户已切换对话：只更新存储，不覆盖眼前的另一条对话', async () => {
  reset();
  server.metas = [{ id: 'c12', title: '培训', updatedAt: 1000, messagesCount: 2 }];
  server.full.set('c12', { id: 'c12', title: '培训', updatedAt: 9400, messages: [u('接着核对'), { role: 'assistant', content: '真实完成汇总', at: 9400, jobId: 'job-12' }] });
  const h = makeStore();
  await h.store.loadConversations();
  h.conversations.value[0]!.messages = [u('接着核对'), { role: 'assistant', content: '', at: 9300, jobId: 'job-12' }];
  h.messages.value = h.conversations.value[0].messages!.map((m) => ({ ...m }));
  server.metas[0]!.updatedAt = 9400;
  let current = 'c12';
  const task = h.store.syncConvsFromServer('c12', () => current === 'c12');
  current = 'other';
  assert.deepEqual(await task, ['c12']);
  assert.equal(h.messages.value[1]?.content, '', '旧会话的慢返回不覆盖当前消息');
  assert.equal(h.conversations.value[0]?.messages?.[1]?.content, '真实完成汇总', '该会话自己的权威结果仍正常更新');
});

test('⑬ 权威正文第一次拉取失败：即使版本时间没变，下一轮也会重试，不永久停在空占位', async () => {
  reset();
  server.metas = [{ id: 'c13', title: '培训', updatedAt: 1000, messagesCount: 2 }];
  server.full.set('c13', { id: 'c13', title: '培训', updatedAt: 9600, messages: [u('继续核对'), { role: 'assistant', content: '已经完成的正文', at: 9600, jobId: 'job-13' }] });
  const h = makeStore();
  await h.store.loadConversations();
  h.conversations.value[0]!.messages = [u('继续核对'), { role: 'assistant', content: '', at: 9500, jobId: 'job-13' }];
  h.messages.value = h.conversations.value[0].messages!.map((m) => ({ ...m }));
  server.metas[0]!.updatedAt = 9600;
  server.failGet.add('c13');
  assert.deepEqual(await h.store.syncConvsFromServer('c13', () => true), ['c13']);
  assert.equal(h.messages.value[1]?.content, '');
  server.failGet.delete('c13');
  assert.deepEqual(await h.store.syncConvsFromServer('c13', () => true), [], '版本相同无需重复替换目录');
  assert.equal(h.messages.value[1]?.content, '已经完成的正文', '缺正文时下一轮仍会重试取回');
});

test('附件盘断开只显示附件提醒，恢复或旧版没有字段时不误报', async (t) => {
  const offline = ref(false);
  const { backendWatchTick } = makeDeliveries(makeStore(), '', offline);
  const original = globalThis.fetch;
  const originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = original;
    globalThis.window = originalWindow;
  });
  Object.assign(globalThis, { window: { ...originalWindow, setTimeout, clearTimeout } });
  for (const mediaAvailable of [true, false, true, false, undefined]) {
    globalThis.fetch = async () => Response.json({ ok: true, ready: true, mediaAvailable });
    await backendWatchTick();
    assert.equal(offline.value, mediaAvailable === false);
  }
});

test('首页只接纳最近目录和置顶，换页后按 revision 打开，不把上次缓存的旧正文冒充新版', async () => {
  reset();
  const scope = '0'.repeat(24);
  server.page = { scope, total: 500, nextCursor: 'more' };
  server.metas = [{ id: 'recent', title: '交接', revision: 4, updatedAt: 3000, messagesCount: 1 }];
  idbData.set('test.convs', [
    { ...server.metas[0], revision: 3, messages: [u('缓存旧版')] },
    { id: 'archive', title: '历史', revision: 2, updatedAt: 50, messages: [u('不在首页')] },
  ]);
  server.full.set('recent', { ...server.metas[0], messages: [u('交接修订')] });
  const { store, conversations } = makeStore();
  await store.loadConversations();
  assert.equal(store.history.total, 500);
  assert.equal(store.history.scope, scope);
  assert.deepEqual(conversations.value.map(c => c.id), ['recent']);
  assert.equal(conversations.value[0].messages, undefined);
  assert.equal((await store.ensureConvLoaded('recent'))?.messages?.[0].content, '交接修订');
  server.metas = [{ id: 'archive', title: '早期', revision: 3, updatedAt: 50, messagesCount: 1 }];
  server.full.set('archive', { ...server.metas[0], messages: [u('历史修订')] });
  server.page = { scope: '1'.repeat(24), total: 500 };
  await store.loadEarlier();
  assert.equal(store.history.error, true);
  assert.equal(store.history.next, 'more');
  assert.equal(conversations.value.length, 1);
  server.page = { scope, total: 500 };
  await store.loadEarlier();
  store.rememberHistory(server.metas);
  assert.equal(store.history.error, false);
  assert.equal(conversations.value.length, 2);
  assert.equal((await store.ensureConvLoaded('archive'))?.messages?.[0].content, '历史修订');
  assert.deepEqual(server.imageReads.slice(-2), [['recent'], ['archive']]);
  assert.equal(server.puts.length, 0);
});

test('文件或项目跳转能直接打开目录外的旧对话，不纳入错误、重复、已删或换号前的回包', async () => {
  reset();
  const { store, conversations } = makeStore();
  server.page = { scope: '2'.repeat(24), total: 1000, nextCursor: 'more' };
  await store.loadConversations();
  const c: Conversation = { id: 'agv-17', title: '试运行', revision: 7, updatedAt: 5, messages: [u('签字前补测')] };
  server.full.set(c.id, c);
  server.full.set('other', c);
  assert.equal(await store.fetchLinkedConversation('missing'), false);
  assert.equal(await store.fetchLinkedConversation('other'), false);
  assert.equal(await store.fetchLinkedConversation(c.id), true);
  store.rememberHistory([{ ...c, title: '旧标题' }]);
  assert.equal(conversations.value.length, 1);
  assert.equal(conversations.value[0].title, '试运行');
  assert.equal(conversations.value[0].messages?.[0].content, '签字前补测');
  assert.equal(conversations.value[0].revision, 7);
  server.full.set('old', { ...c, id: 'old' });
  const pending = store.fetchLinkedConversation('old');
  useAuthStore().setSession('new', { username: 'bob', role: 'user', permissions: {} } as never);
  assert.equal(await pending, false);
  assert.equal(conversations.value.length, 1);
  assert.equal(server.puts.length, 0);
});

test('部分对话有图、部分丢失全部图时，按已载入 ID 核对，不请求其它历史的图片', async () => {
  reset();
  const { store, conversations } = makeStore();
  const missing = '/api/media/alice/missing.png';
  const present = '/api/media/alice/keep.png';
  conversations.value = [
    { id: 'a', title: '一', updatedAt: 1, messages: [u('图'), { ...a('', 1), images: [present] }] },
    { id: 'b', title: '二', updatedAt: 2, messages: [u('图'), a('', 2)] },
    { id: 'c', title: '三', updatedAt: 3 },
  ];
  server.outputs = { a: [{ url: present }], b: [{ url: missing }], c: [{ url: '/api/media/alice/other.png' }] };
  await store.reconcileLostImages();
  await store.reconcileLostImages('b');
  assert.deepEqual(server.imageReads, [['a', 'b'], ['b']]);
  assert.deepEqual(conversations.value[0].messages?.[1].images, [present]);
  assert.deepEqual(conversations.value[1].messages?.[1].images, [missing]);
  assert.equal(conversations.value[2].messages, undefined);
});
