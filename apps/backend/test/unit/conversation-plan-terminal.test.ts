/* 计划终态绝不回退（2026-10-19·P1-4 兜底③）：服务端已收口的计划，绝不被前端仍是 doing/pending 的旧快照覆盖回去。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConversationStore } from '../../src/chat/conversations.js';

const mk = (root: string): ConversationStore => new ConversationStore(root);

test('服务端已收口的计划：本地 stale PUT 不能把它改回 doing/pending', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-plan-'));
  try {
    const store = mk(root);
    const id = 'c-plan-1';
    // ① 服务端权威落库：计划已收口
    store.upsert('admin', {
      id, title: 't', updatedAt: 1, messages: [
        { role: 'user', content: '做点事', at: 1 },
        { role: 'assistant', content: '好了', at: 2, jobId: 'j1',
          codingPlan: [{ text: 'a', status: 'done' }, { text: 'b', status: 'unchecked', note: '未完成·需核对' }],
          codingPlanEndedAt: 99 },
      ],
    } as never);
    // ② 前端拿着旧快照（doing/pending、无 endedAt）PUT 上来
    store.upsert('admin', {
      id, title: 't', updatedAt: 2, messages: [
        { role: 'user', content: '做点事', at: 1 },
        { role: 'assistant', content: '好了', at: 2, jobId: 'j1',
          codingPlan: [{ text: 'a', status: 'done' }, { text: 'b', status: 'doing' }] },
      ],
    } as never);
    const got = store.list('admin').find((c) => c.id === id);
    const m = got?.messages?.[1];
    assert.ok(m, '会话应存在');
    assert.equal(m.codingPlan?.[1].status, 'unchecked', '终态不许被改回 doing');
    assert.equal(m.codingPlanEndedAt, 99, 'endedAt 不许被抹掉');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('服务端没 endedAt：以本地为准（不猜、不擅自收口）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'owl-conv-plan2-'));
  try {
    const store = mk(root);
    const id = 'c-plan-2';
    store.upsert('admin', { id, title: 't', updatedAt: 1, messages: [{ role: 'assistant', content: '', at: 2, jobId: 'j2', codingPlan: [{ text: 'b', status: 'doing' }] }] } as never);
    store.upsert('admin', { id, title: 't', updatedAt: 2, messages: [{ role: 'assistant', content: '', at: 2, jobId: 'j2', codingPlan: [{ text: 'b', status: 'pending' }] }] } as never);
    const got2 = store.list('admin').find((c) => c.id === id);
    const m = got2?.messages?.[0];
    assert.ok(m, '会话应存在');
    assert.equal(m.codingPlan?.[0].status, 'pending', '服务端没 endedAt 时照旧以本地那份为准');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
