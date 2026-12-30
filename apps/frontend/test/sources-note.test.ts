/**
 * 记忆条目的时效小标签（一事一议·某事 / 有效到某天）一路带到界面（2026-09-25）：
 *   后端 2026-09-21 起就给记忆来源带上 note、「依据来源」面板也会画它，但中间两处把它丢了——
 *   ① 对话流里解析 sources 事件时只取了来源 / 引用 / 分数 / 标题；② 存会话时只存这四样。于是小标签从没显示过。
 * 真跑：mock fetch 起真 ReadableStream 走完整对话流链路；存会话走真 serializeConv / cloneMessages。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// localStorage 桩必须先于任何模块求值（stores/auth 模块顶层就 getItem）
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (): string => '',
  setItem: (): void => {},
  removeItem: (): void => {},
};
const { createPinia, setActivePinia } = await import('pinia');
setActivePinia(createPinia());
const { streamChat } = await import('../src/api/chat');
const { serializeConv, cloneMessages } = await import('../src/utils/conversation');

function sseResp(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'x-owlagent-job': 'job-note' } });
}

const MEM = { source: 'mem', ref: '张总报价按含税算', note: '一事一议·张总报价' };

test('对话流：sources 事件里记忆的时效小标签原样交给界面（没带的不凭空补）', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      sseResp([
        'data: {"type":"job","jobId":"job-note"}\n\n',
        'data: ' + JSON.stringify({ type: 'sources', items: [MEM, { source: 'kb-own', ref: '销售手册' }], stats: { mem: 1, kb: 1 } }) + '\n\n',
        'data: {"type":"end"}\n\n',
      ]),
    )) as typeof fetch;
  try {
    const got: Array<{ source: string; ref: string; note?: string }> = [];
    await streamChat(
      [{ role: 'user', content: '张总那单怎么报价' }],
      { onDelta: () => {}, onError: () => {}, onDone: () => {}, onSources: (items) => got.push(...items) } as Parameters<typeof streamChat>[1],
    );
    assert.equal(got.length, 2);
    assert.equal(got[0].note, '一事一议·张总报价', '记忆的时效小标签要交到界面');
    assert.ok(!('note' in got[1]), '没带小标签的条目不凭空补一个键');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('存会话：依据来源里的时效小标签跟着存、复制消息也不丢', () => {
  const conv: Parameters<typeof serializeConv>[0] = {
    id: 'c-note',
    title: '报价',
    updatedAt: 1,
    messages: [{ role: 'assistant', content: '按含税报。', sources: [MEM, { source: 'web', ref: 'https://www.gov.cn/1', title: '政策原文' }] }],
  };
  const s = serializeConv(conv);
  const src = s.messages[0].sources || [];
  assert.equal(src[0].note, '一事一议·张总报价', '刷新后面板仍能画出小标签');
  assert.equal(src[1].title, '政策原文');
  assert.equal(src[1].note, undefined);
  const cl = cloneMessages(conv.messages ?? []);
  assert.equal(cl[0].sources?.[0].note, '一事一议·张总报价');
});
