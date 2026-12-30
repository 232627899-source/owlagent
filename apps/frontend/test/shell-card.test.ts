/**
 * 终端卡（2026-09-26 用户：云端「终端 · 13 条命令挤在一起看不清了」；本机那次失败的两条只摆英文报错）：
 *   ① 对话流里 shell 事件带的人话说明（hint）原样交给界面，没带的不凭空补；② 存会话时说明跟着存、卡片展开状态不存盘；
 *   ③ 默认展开规则：失败的展开、成功的收起，用户点过就按点的来；标题数得出几条没成功。
 * 真跑：mock fetch 起真 ReadableStream 走完整对话流链路；存会话走真 serializeConv / cloneMessages。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (): string => '',
  setItem: (): void => {},
  removeItem: (): void => {},
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { streamChat } = await import('../src/api/chat');
const { serializeConv, cloneMessages } = await import('../src/utils/conversation');
const { shellOpen, shellFailCount } = await import('../src/utils/chatfmt');

function sseResp(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'x-owlagent-job': 'job-shell' } });
}

const GIT = { cmd: 'git status', code: 128, cwd: 'C:/ws', out: '', err: 'fatal: not a git repository', saved: '', hint: '这个文件夹不是代码仓库，git 命令在这里用不了' };

test('对话流：shell 事件里的人话说明原样交给界面（没带的不凭空补键）', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      sseResp([
        'data: {"type":"job","jobId":"job-shell"}\n\n',
        'data: ' + JSON.stringify({ type: 'shell', ...GIT }) + '\n\n',
        'data: ' + JSON.stringify({ type: 'shell', cmd: 'echo 你好', code: 0, cwd: 'C:/ws', out: '你好', err: '', saved: '' }) + '\n\n',
        'data: {"type":"end"}\n\n',
      ]),
    )) as typeof fetch;
  try {
    const got: Array<{ cmd: string; hint?: string }> = [];
    await streamChat(
      [{ role: 'user', content: '跑两条命令' }],
      { onDelta: () => {}, onError: () => {}, onDone: () => {}, onShell: (r) => got.push(r) } as Parameters<typeof streamChat>[1],
    );
    assert.equal(got.length, 2);
    assert.equal(got[0].hint, GIT.hint, '失败说明要交到界面');
    assert.ok(!('hint' in got[1]), '成功的没有说明、不凭空补键');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('存会话：失败说明跟着存，卡片展开状态只在界面上、不存盘；复制消息也不丢说明', () => {
  const conv: Parameters<typeof serializeConv>[0] = {
    id: 'c-shell',
    title: '跑命令',
    updatedAt: 1,
    messages: [{ role: 'assistant', content: '跑完了。', shellRuns: [{ ...GIT, open: false }, { cmd: 'dir', code: 0, cwd: 'C:/ws', out: 'a.txt', err: '', saved: '', open: true }] }],
  };
  const s = serializeConv(conv);
  const runs = s.messages[0].shellRuns || [];
  assert.equal(runs[0].hint, GIT.hint, '刷新后卡片上仍有这句说明');
  assert.ok(!('open' in runs[0]) && !('open' in runs[1]), '展开状态不存盘');
  assert.ok(!('hint' in runs[1]));
  const cl = cloneMessages(conv.messages ?? []);
  assert.equal(cl[0].shellRuns?.[0].hint, GIT.hint);
});

test('默认展开：失败的展开、成功的收起；点过就按点的来；标题数得出几条没成功', () => {
  assert.equal(shellOpen({ code: 128 }), true);
  assert.equal(shellOpen({ code: 0 }), false);
  assert.equal(shellOpen({ code: 128, open: false }), false, '失败的也能收起');
  assert.equal(shellOpen({ code: 0, open: true }), true, '成功的点开就展开');
  assert.equal(shellFailCount([{ code: 0 }, { code: 2 }, { code: 128 }, { code: 0 }]), 2);
});
