/**
 * 对话推服务端·合并推送行为测试（2026-09-24 第四份自检 v2·N2）：
 *   真机日志：一轮对话开头 6 毫秒内同一条对话连推 3 次（PUT 整段对话），之后每个小事件（改了个文件、跑了条命令…）又各推一遍；
 *   长对话每次几百 KB，几个请求还可能乱序到达（旧的后到反把新的盖掉）。
 * 钉的是：
 *  ① 一阵连着的保存只推一次，推的是最后那一刻的全文（不是第一次那份旧的）；
 *  ② 一直有动静也不会一直憋着：最多攒 2 秒必推一次；
 *  ③ 本地两路照旧每次当场写（实时快照立刻就是最新的）——刷新、崩溃都丢不了；
 *  ④ 攒着的这一会儿对话被删了 / 身份切了：一次都不推（绝不把删掉的推回去、绝不串到新身份）；
 *  ⑤ 页面藏起来：攒着的立刻推出去（小的走 keepalive，浏览器关页也保证发得出去）；
 *  ⑥ 不同对话各推各的，互不合并。
 * 真的 createConvStore，只把网络换成记账的假服务端。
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
// 页面藏起的监听：给一个最小的 window / document 桩，记下挂上去的回调（store 建的时候挂）
const hideHandlers: Array<() => void> = [];
const docStub = {
  visibilityState: 'visible',
  addEventListener: (type: string, fn: () => void): void => {
    if (type === 'visibilitychange') hideHandlers.push(fn);
  },
};
(globalThis as { window?: unknown }).window = { addEventListener: (): void => {} };
(globalThis as { document?: unknown }).document = docStub;
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');
const { createConvStore } = await import('../src/utils/chatConvs');

const puts: Array<{ id: string; at: number; keepalive: boolean; body: { title?: string; messages?: Array<{ content?: string }> } }> = [];
const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const m = /^\/api\/chat\/conversations\/([^/?]+)$/.exec(url);
  if (m && init?.method === 'PUT') {
    puts.push({ id: decodeURIComponent(m[1]), at: Date.now(), keepalive: !!init.keepalive, body: JSON.parse(String(init.body)) });
  }
  return json({ ok: true });
}) as typeof fetch;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('等不到：' + what);
    await sleep(5);
  }
}
const lastContent = (p: { body: { messages?: Array<{ content?: string }> } }): string => {
  const ms = p.body.messages || [];
  return String(ms[ms.length - 1]?.content ?? '');
};

function makeStore() {
  const auth = useAuthStore();
  auth.setSession('tok-alice', { username: 'alice', role: 'user', permissions: {} } as never);
  const messages = ref<ViewMessage[]>([]);
  const conversations = ref<Conversation[]>([]);
  const store = createConvStore({
    auth,
    messages,
    conversations,
    saveError: ref(''),
    inflight: {},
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
  return { store, messages, conversations, auth };
}

test('①③ 一阵连着的保存只推一次、推的是最后那一刻的全文；本地实时快照每次当场就是最新的', async () => {
  puts.length = 0;
  const { store, messages } = makeStore();
  messages.value = [{ role: 'user', content: '帮我写一份周报' }, { role: 'assistant', content: '' }];
  store.persistConv('a1', messages.value); // 发出
  messages.value[1].jobId = 'job-1';
  store.persistConv('a1', messages.value); // 作业号到了
  messages.value[1].content = '好的，这就开始';
  store.persistConv('a1', messages.value); // 技能标识 / 第一句话到了
  const live = JSON.parse(lsData.get('test.live') || '{}') as { messages?: Array<{ content?: string }> };
  assert.equal(live.messages?.[1]?.content, '好的，这就开始', '本地实时快照当场就是最新的（刷新、崩溃都丢不了）');
  assert.equal(puts.length, 0, '还在攒：一次都没推');
  await waitFor(() => puts.length >= 1, '静下来推一次');
  await sleep(400);
  assert.equal(puts.length, 1, `三次保存只推一次（实际 ${puts.length} 次）`);
  assert.equal(lastContent(puts[0]), '好的，这就开始', '推的是最后那一刻的全文');
});

test('② 一直有动静也不会一直憋着：最多攒 2 秒必推一次', async () => {
  puts.length = 0;
  const { store, messages } = makeStore();
  messages.value = [{ role: 'user', content: '改一下这个网页' }, { role: 'assistant', content: '' }];
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) {
    messages.value[1].content = '改了第 ' + i + ' 个文件';
    store.persistConv('a2', messages.value); // 每 100 毫秒一个小事件（改文件 / 跑命令…），一直没静下来
    await sleep(100);
  }
  await waitFor(() => puts.length >= 2, '持续动静里也按时推');
  const firstGap = puts[0]!.at - t0;
  assert.ok(firstGap < 2600, `第一次推不晚于约 2 秒（实测 ${firstGap}ms）`);
  await sleep(500);
  assert.ok(puts.length <= 3, `3 秒的持续动静最多推两三次，而不是 30 次（实际 ${puts.length} 次）`);
  assert.equal(lastContent(puts[puts.length - 1]!), '改了第 29 个文件', '最后一次推的是最新全文');
});

test('④ 攒着的这一会儿对话被删了 / 身份切了：一次都不推', async () => {
  puts.length = 0;
  const { store, messages, conversations, auth } = makeStore();
  messages.value = [{ role: 'user', content: '这条马上要删' }];
  store.persistConv('a4', messages.value);
  conversations.value = conversations.value.filter((c) => c.id !== 'a4'); // 用户删了这条对话
  await sleep(700);
  assert.equal(puts.length, 0, '删掉了的对话绝不推回去');

  messages.value = [{ role: 'user', content: '代登的这位说的话' }];
  store.persistConv('a4b', messages.value);
  auth.setSession('tok-bob', { username: 'bob', role: 'user', permissions: {} } as never); // 身份切走
  await sleep(700);
  assert.equal(puts.length, 0, '身份切了：绝不把上一位的对话推到新身份名下');
});

test('⑤ 页面藏起来：攒着的立刻推出去（小的走 keepalive）；⑥ 不同对话各推各的', async () => {
  puts.length = 0;
  const { store, messages } = makeStore();
  messages.value = [{ role: 'user', content: '第一条对话' }];
  store.persistConv('a5', messages.value);
  store.persistConv('a6', [{ role: 'user', content: '第二条对话' }]);
  assert.equal(puts.length, 0);
  assert.ok(hideHandlers.length >= 1, '建对话页时挂上了「页面藏起」监听');
  docStub.visibilityState = 'hidden';
  for (const h of hideHandlers) h();
  docStub.visibilityState = 'visible';
  await waitFor(() => puts.length >= 2, '藏起即推');
  assert.deepEqual(puts.map((p) => p.id).sort(), ['a5', 'a6'], '两条对话各推一次、互不合并');
  assert.ok(puts.every((p) => p.keepalive), '小的走 keepalive（关页也保证发得出去）');
  await sleep(500);
  assert.equal(puts.length, 2, '推过了就不会到点再推一遍');
});

test('⑦ 关页兜底的额度按字节、几条合计：中文长对话超额就照常发，小的照样走 keepalive；合计超额的后面那条照常发', async () => {
  puts.length = 0;
  const { store } = makeStore();
  const zh = '中'.repeat(25_000); // 2.5 万字≈7.5 万字节：按字符数量会误以为装得下，浏览器会把整条拒掉
  const mid = '文'.repeat(12_000); // ≈3.6 万字节：单条装得下，两条合计装不下
  store.persistConv('k1', [{ role: 'user', content: zh }]);
  store.persistConv('k2', [{ role: 'user', content: '短的' }]);
  store.persistConv('k3', [{ role: 'user', content: mid }]);
  store.persistConv('k4', [{ role: 'user', content: mid }]);
  docStub.visibilityState = 'hidden';
  for (const h of hideHandlers) h();
  docStub.visibilityState = 'visible';
  await waitFor(() => ['k1', 'k2', 'k3', 'k4'].every((id) => puts.some((p) => p.id === id)), '藏起即推');
  const ka = Object.fromEntries(puts.map((p) => [p.id, p.keepalive]));
  assert.equal(ka.k1, false, '超额的照常发（不走 keepalive，免得整条被浏览器拒掉）');
  assert.equal(ka.k2, true, '小的照样走 keepalive');
  assert.equal([ka.k3, ka.k4].filter(Boolean).length, 1, '两条合计超额：只有一条走 keepalive，另一条照常发');
  assert.ok(puts.filter((p) => ['k1', 'k2', 'k3', 'k4'].includes(p.id)).every((p) => (p.body.messages || []).length === 1), '四条全文都推出去了');
});

test('⑧ 到点前这条被「冷对话卸载」换成只剩目录的桩：照样推全文（本机更新的补传 / 被清空的自愈补回不白推）；卸载后又改名，并成一次也带着全文', async () => {
  puts.length = 0;
  const { store, conversations } = makeStore();
  store.persistConv('u1', [{ role: 'user', content: '本机新写的一句' }, { role: 'assistant', content: '回答' }]);
  // 打开应用后没在看的对话会被原地卸成桩（对话页的冷对话卸载：把 messages 置空、目录留着）
  const c1 = conversations.value.find((x) => x.id === 'u1');
  if (!c1) throw new Error('夹具失效：列表里没有 u1');
  c1.messages = undefined;
  await waitFor(() => puts.some((p) => p.id === 'u1'), '到点推');
  const m1 = puts.filter((p) => p.id === 'u1');
  assert.equal(m1.length, 1);
  assert.equal((m1[0]!.body.messages || []).length, 2, '推的是全文，不是只剩目录（只推目录＝本机那份新内容白推一趟）');

  store.persistConv('u2', [{ role: 'user', content: '第二条' }]);
  const c2 = conversations.value.find((x) => x.id === 'u2');
  if (!c2) throw new Error('夹具失效：列表里没有 u2');
  c2.messages = undefined;
  c2.title = '改了个名';
  store.pushConvToServer(c2); // 改名 / 置顶走的是直接推（这时手里只有目录）
  await waitFor(() => puts.some((p) => p.id === 'u2'), '到点推');
  const m2 = puts.filter((p) => p.id === 'u2');
  assert.equal(m2.length, 1, '并成一次');
  assert.equal(m2[0]!.body.title, '改了个名', '目录是最新的');
  assert.equal((m2[0]!.body.messages || []).length, 1, '正文也带着（卸载不改内容，攒着那一刻的就是最新的）');
});
