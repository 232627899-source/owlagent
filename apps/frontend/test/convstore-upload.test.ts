/**
 * 会话保存·大图只传一次行为测试（2026-09-23·用户云端真机：发 5 张图 + 1 份文档）：
 *   本机按云端条件模拟一轮 5 张大图，浏览器往服务器上传了约 228MB——每张图被「大图转存」传了两遍（发送后连着几次保存，
 *   前一趟还在传、后一趟又传一遍），整段对话还连同原图推了 4 次服务端（每次 30 多兆）。云端上行带宽窄，一轮就要传好几分钟。
 * 钉的是：
 *  ① 连着几次保存：每张图只传一次；图没换成链接前绝不连原图推服务端，换成链接后推一次、只带链接；
 *  ② 某张图转存失败：照旧连那张原图推服务端（服务端会自己转存），一张都不丢；
 *  ③ 不带图的对话：照旧当场推服务端（行为一点不变）；
 *  ④ 这阵保存落定后不再攥着大图：之后同一张图再发一次，照常重新转存（而不是拿一个早已不认的旧记忆顶替）。
 * 真的 createConvStore（持久化整族），只把网络换成记账的假服务端。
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
// 测试环境没有 IndexedDB，写入路径应返回可见错误但不污染日志。
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { useAuthStore } = await import('../src/stores/auth');
const { createConvStore } = await import('../src/utils/chatConvs');

// —— 假服务端：转存接口记下传的是哪张图、稍等一下再回地址（模拟上传要花时间）；推会话接口记下请求体 ——
const uploads: string[] = [];
const puts: Array<{ id: string; body: { messages?: Array<{ images?: string[] }> } }> = [];
let failOn = '';
let uploadDelay = 15;
let seq = 0;
const json = (o: unknown, status = 200): Response => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method || 'GET';
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  if (url === '/api/media/upload' && method === 'POST') {
    const d = String(body.dataUrl || '');
    uploads.push(d);
    await new Promise((r) => setTimeout(r, uploadDelay));
    if (failOn && d === failOn) return json({ error: '上传失败' }, 500);
    seq++;
    return json({ url: `/api/media/alice/images/${seq}.png` });
  }
  const m = /^\/api\/chat\/conversations\/([^/?]+)$/.exec(url);
  if (m && method === 'PUT') {
    puts.push({ id: decodeURIComponent(m[1]), body: body as { messages?: Array<{ images?: string[] }> } });
    return json({ ok: true });
  }
  return json({ ok: true });
}) as typeof fetch;

async function waitFor(cond: () => boolean, what: string, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('等不到：' + what);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = (ms = 150): Promise<void> => new Promise((r) => setTimeout(r, ms));
const img = (i: number): string => 'data:image/png;base64,' + 'iVBORw0KGgo' + String(i).repeat(2000);
const imagesIn = (p: { body: { messages?: Array<{ images?: string[] }> } }): string[] => (p.body.messages || []).flatMap((x) => x.images || []);

function makeStore() {
  const auth = useAuthStore();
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
  return { store, messages, conversations };
}
function reset(): void {
  uploads.length = 0;
  puts.length = 0;
  failOn = '';
  uploadDelay = 15;
}

test('① 连着几次保存：每张图只传一次；图换成链接前不连原图推服务端，换完推一次、只带链接', async () => {
  reset();
  const { store, messages } = makeStore();
  const imgs = [1, 2, 3, 4, 5].map(img);
  messages.value = [{ role: 'user', content: '帮我生成5张电商主图', images: [...imgs] }, { role: 'assistant', content: '' }];
  // 发送那一刻存一次；图还在传的时候作业号到了、技能标识到了，又各存一次——真机就是这个时序（后两次克隆出来的仍是原图）
  store.persistConv('c1', messages.value);
  await waitFor(() => uploads.length >= 1, '第一张图开始转存');
  store.persistConv('c1', messages.value);
  await waitFor(() => uploads.length >= 3, '转存进行到一半');
  store.persistConv('c1', messages.value);
  assert.equal(puts.length, 0, '图还没换成链接：一次都不该连原图推服务端');
  await waitFor(() => puts.length >= 1, '换成链接后推服务端');
  await settle();
  assert.equal(uploads.length, 5, `每张图只传一次（实际传了 ${uploads.length} 次）`);
  assert.equal(new Set(uploads).size, 5);
  assert.ok(puts.every((p) => imagesIn(p).every((s) => !s.startsWith('data:'))), '推服务端的一律只带链接');
  const last = puts[puts.length - 1];
  assert.equal(last.id, 'c1');
  assert.equal(imagesIn(last).length, 5, '5 张图一张不少');
  assert.ok((messages.value[0].images || []).every((s) => s.startsWith('/api/media/')), '眼前这条对话里也换成了链接');
});

test('② 某张图转存失败：照旧连那张原图推服务端（服务端自己转存），一张都不丢', async () => {
  reset();
  const { store, messages } = makeStore();
  const imgs = [11, 12, 13].map(img);
  failOn = imgs[1];
  messages.value = [{ role: 'user', content: '看图', images: [...imgs] }];
  store.persistConv('c2', messages.value);
  await waitFor(() => puts.length >= 1, '转存完推服务端');
  await settle();
  const sent = imagesIn(puts[puts.length - 1]);
  assert.equal(sent.length, 3, '三张都在');
  assert.equal(sent.filter((s) => s.startsWith('data:')).length, 1, '传不上去的那张照原图推');
  assert.ok(sent.includes(imgs[1]));
});

test('③ 不带图的对话：不等转存、照常推服务端（静下来就推，只推一次·2026-09-24 推送合并）', async () => {
  reset();
  const { store, messages } = makeStore();
  messages.value = [{ role: 'user', content: '你好' }];
  store.persistConv('c3', messages.value);
  await waitFor(() => puts.length >= 1, '推服务端');
  await settle(400);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].id, 'c3');
  assert.equal(uploads.length, 0);
});

test('④ 这阵保存落定后不再攥着大图：同一张图之后再发一次，照常重新转存', async () => {
  reset();
  const { store, messages } = makeStore();
  const one = img(21);
  messages.value = [{ role: 'user', content: '第一次', images: [one] }];
  store.persistConv('c4', messages.value);
  await waitFor(() => puts.length >= 1, '第一次推');
  await settle();
  assert.equal(uploads.length, 1);
  messages.value.push({ role: 'user', content: '同一张再发一次', images: [one] });
  store.persistConv('c4', messages.value);
  await waitFor(() => uploads.length >= 2, '第二次转存');
  await settle();
  assert.equal(uploads.length, 2, '落定后记忆已清：同一张图重新转存一次');
});

test('⑤ 攒着一次纯文字推送时又存进来带原图的一份、转存还没完：到点绝不连原图推，等转存完只推链接（2026-09-24 推送合并）', async () => {
  reset();
  uploadDelay = 700; // 转存比合并推送的等待（0.3 秒）慢：到点时新那份还带着原图
  const { store, messages } = makeStore();
  messages.value = [{ role: 'user', content: '先说句话' }];
  store.persistConv('c5', messages.value); // 纯文字：进合并推送、0.3 秒后推
  messages.value.push({ role: 'user', content: '再发张图', images: [img(31)] });
  store.persistConv('c5', messages.value); // 攒着的这一会儿又存进来带原图的
  const mine = (): typeof puts => puts.filter((p) => p.id === 'c5'); // 上一条用例攒着的推送可能晚到——只数这条对话的
  await settle(450);
  assert.equal(mine().length, 0, '到点时图还在转存：这一下不推（更不能连原图推）');
  await waitFor(() => mine().length >= 1, '转存完推服务端');
  await settle(500);
  assert.ok(mine().every((p) => imagesIn(p).every((s) => !s.startsWith('data:'))), '一次都没连原图推');
  assert.equal(imagesIn(mine()[mine().length - 1]).length, 1, '图一张不少（换成了链接）');
  assert.equal(uploads.length, 1, '图只传一次');
});
