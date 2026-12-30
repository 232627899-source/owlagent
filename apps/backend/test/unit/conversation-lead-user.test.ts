/* 「对话里人的提问消失」（2026-10-20 真机）：服务端权威落库先于前端 PUT 时，现建会话必须把用户消息一起放进去。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConversationStore } from '../../src/chat/conversations.js';

test('现建会话：带上 leadUser，用户的提问不会消失', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-lead-'));
  try {
    const store = new ConversationStore(root);
    const id = 'c-lead-1';
    store.appendMessage('admin', id,
      { role: 'assistant', content: '已生成', at: 2000, jobId: 'j1' },
      { createTitle: '生成一份 Word 文档', leadUser: { role: 'user', content: '生成一份 Word 文档', at: 1000 } },
    );
    const conv = store.list('admin').find((c) => c.id === id);
    assert.equal(conv?.messages?.length, 2, '一问一答两条');
    assert.equal(conv?.messages?.[0].role, 'user', '第一条必须是用户的提问');
    assert.equal(conv?.messages?.[0].content, '生成一份 Word 文档');
    assert.equal(conv?.messages?.[1].role, 'assistant');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('已有空壳会话（前端先 PUT 了空 messages）：补回用户消息再放助手消息（2026-10-21）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-lead3-'));
  try {
    const store = new ConversationStore(root);
    const id = 'c-lead-3';
    store.upsert('admin', { id, title: 't', updatedAt: 1, messages: [] } as never);
    store.appendMessage('admin', id,
      { role: 'assistant', content: '已生成', at: 3000, jobId: 'j3' },
      { leadUser: { role: 'user', content: '把 40 张图做完', at: 2000 } },
    );
    const msgs = store.list('admin').find((c) => c.id === id)?.messages || [];
    assert.equal(msgs.length, 2, '一问一答两条');
    assert.equal(msgs[0].role, 'user', '用户消息补在最前');
    assert.equal(msgs[1].role, 'assistant');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('已有会话追加：不因为 leadUser 而重复塞一条用户消息', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-lead2-'));
  try {
    const store = new ConversationStore(root);
    const id = 'c-lead-2';
    store.upsert('admin', { id, title: 't', updatedAt: 1, messages: [{ role: 'user', content: '旧问题', at: 1 }] } as never);
    store.appendMessage('admin', id,
      { role: 'assistant', content: '回答', at: 3000, jobId: 'j2' },
      { leadUser: { role: 'user', content: '旧问题', at: 1 } },
    );
    const msgs = store.list('admin').find((c) => c.id === id)?.messages || [];
    assert.equal(msgs.length, 2, '仍是两条（追加不重复插 leadUser）');
    assert.equal(msgs.filter((m) => m.role === 'user').length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('后续轮次按稳定 ID 补齐当前提问，重复落库不复制且不放到答案后面', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-lead-turns-'));
  try {
    const store = new ConversationStore(root);
    const id = 'c-lead-turns';
    store.upsert('admin', { id, title: '培训', updatedAt: 1, messages: [
      { id: 'user-1', role: 'user', content: '第一问', at: 100 },
      { id: 'assistant-1', role: 'assistant', content: '第一答', at: 101, jobId: 'job-1' },
    ] });
    const leadUser = { id: 'user-2', role: 'user' as const, content: '第二问', at: 200 };
    const answer = { role: 'assistant' as const, content: '第二答', at: 201, jobId: 'job-2' };
    store.appendMessage('admin', id, answer, { leadUser });
    store.appendMessage('admin', id, answer, { leadUser });
    const messages = store.getOne('admin', id)?.messages || [];
    assert.deepEqual(messages.slice(0, 3).map((m) => m.id), ['user-1', 'assistant-1', 'user-2']);
    assert.equal(messages[3].jobId, 'job-2');
    assert.equal(messages.filter((m) => m.role === 'user').length, 2);
    assert.equal(messages.filter((m) => m.jobId === 'job-2').length, 1);
    assert.equal(messages[2].content, '第二问');
    assert.equal(messages[3].content, '第二答');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
