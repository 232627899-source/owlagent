import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversationRevisionError,
  ConversationStore,
  type StoredConversation,
} from '../../src/chat/conversations.js';
import { shardSeg } from '../../src/core/strbits.js';

function withRoot(fn: (root: string, makeStore: () => ConversationStore) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-revision-'));
  const stores: ConversationStore[] = [];
  const makeStore = (): ConversationStore => {
    const store = new ConversationStore(root);
    stores.push(store);
    return store;
  };
  try {
    fn(root, makeStore);
  } finally {
    for (const store of stores) {
      try { store.flushNow(); } catch { /* 临时目录清理前的尽力冲刷 */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function revisionError(fn: () => unknown): ConversationRevisionError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ConversationRevisionError, `应抛 ConversationRevisionError，实际：${String(e)}`);
    return e;
  }
  assert.fail('应抛 ConversationRevisionError');
}

const full = (store: ConversationStore, id: string): StoredConversation =>
  structuredClone(store.getOne('u', id)) as StoredConversation;

test('revision 从新建 1 递增；存储内部 CAS、会话删除账与重启共同挡住旧写入', () => {
  withRoot((root, makeStore) => {
    const store = makeStore();
    assert.deepEqual(store.upsert('u', {
      id: 'c-cas', title: '旧标题', updatedAt: 1,
      messages: [{ role: 'user', content: '问题', at: 1 }],
    }), { id: 'c-cas', revision: 1 });
    const stale = full(store, 'c-cas');
    assert.deepEqual(
      store.appendMessage('u', 'c-cas', { role: 'assistant', content: 'job-new 正文', jobId: 'job-new', at: 2 }),
      { id: 'c-cas', revision: 2 },
    );

    const conflict = revisionError(() => store.upsert('u', stale, undefined, {
      expectedRevision: 1,
      requirePrecondition: true,
    }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.currentRevision, 2);
    assert.equal(store.getOne('u', 'c-cas')?.messages.some((m) => m.jobId === 'job-new'), true, '409 后新消息不丢');

    const latest = full(store, 'c-cas');
    latest.title = '新标题';
    assert.deepEqual(store.upsert('u', latest, undefined, {
      expectedRevision: 2,
      requirePrecondition: true,
    }), { id: 'c-cas', revision: 3 });
    assert.deepEqual(store.remove('u', ['c-cas']), [{ id: 'c-cas', revision: 4 }]);
    store.flushNow();

    const order = JSON.parse(fs.readFileSync(path.join(root, 'conversations', shardSeg('u'), '_order.json'), 'utf8')) as {
      conversationTombstones?: Array<{ id: string; revision: number; deletedAt: number }>;
    };
    const tombstone = order.conversationTombstones?.find((t) => t.id === 'c-cas');
    assert.equal(tombstone?.revision, 4);
    assert.ok(tombstone && tombstone.deletedAt > 0, '会话 tombstone 含持久化删除时刻');
    assert.ok(!JSON.stringify(order).includes('job-new 正文'), '会话删除账不复制消息正文');

    const again = makeStore();
    assert.deepEqual(
      again.appendMessage('u', 'c-cas', { role: 'assistant', content: '迟到结果', jobId: 'job-new', at: 3 }),
      { id: 'c-cas', revision: 4, skipped: 'conversation-deleted' },
    );
    assert.equal(again.getOne('u', 'c-cas'), undefined, '后台 append 不能复活已删会话');
    const deleted = revisionError(() => again.upsert('u', latest, undefined, {
      expectedRevision: 2,
      requirePrecondition: true,
    }));
    assert.equal(deleted.status, 409);
    assert.equal(deleted.currentRevision, 4);
    assert.equal(deleted.deleted, true);
    assert.equal(again.getOne('u', 'c-cas'), undefined, '旧 PUT 也不能复活已删会话');
  });
});

test('显式删除与重答：消息 tombstone 跨重启按 ID/jobId 拦截，新 jobId 不继承旧删除账', () => {
  withRoot((_root, makeStore) => {
    const store = makeStore();
    store.upsert('u', {
      id: 'c-regenerate', title: '重答', updatedAt: 1,
      messages: [
        { role: 'user', content: '问题', at: 1 },
        { role: 'assistant', content: '旧答案', jobId: 'job-old', at: 2 },
      ],
    });
    const old = full(store, 'c-regenerate');
    const oldAssistant = old.messages[1];
    const withoutOld = structuredClone(old);
    withoutOld.messages = [withoutOld.messages[0]];
    assert.deepEqual(store.upsert('u', withoutOld, undefined, {
      expectedRevision: 1,
      requirePrecondition: true,
    }), { id: 'c-regenerate', revision: 2 });
    const tombstone = store.getOne('u', 'c-regenerate')?.messageTombstones?.find((t) => t.jobId === 'job-old');
    assert.equal(tombstone?.id, oldAssistant.id);
    assert.ok(tombstone && tombstone.deletedAt > 0);
    store.flushNow();

    const again = makeStore();
    assert.deepEqual(
      again.appendMessage('u', 'c-regenerate', { role: 'assistant', content: '旧作业迟到', jobId: 'job-old', at: 2 }),
      { id: 'c-regenerate', revision: 2, skipped: 'message-deleted' },
    );
    assert.deepEqual(
      again.appendMessage('u', 'c-regenerate', { role: 'assistant', content: '新答案', jobId: 'job-new', at: 2 }),
      { id: 'c-regenerate', revision: 3 },
    );
    const messages = again.getOne('u', 'c-regenerate')?.messages || [];
    assert.deepEqual(messages.map((m) => m.jobId), [undefined, 'job-new']);
    assert.notEqual(messages[1].id, oldAssistant.id, '新 jobId 是新消息，不复制旧消息身份');

    const stale = revisionError(() => again.upsert('u', old, undefined, {
      expectedRevision: 1,
      requirePrecondition: true,
    }));
    assert.equal(stale.currentRevision, 3);
    assert.equal(again.getOne('u', 'c-regenerate')?.messages.some((m) => m.jobId === 'job-new'), true, '旧重答快照不能删掉新答案');
    again.flushNow();

    const restarted = makeStore();
    assert.equal(
      restarted.appendMessage('u', 'c-regenerate', { role: 'assistant', content: '再次迟到', jobId: 'job-old', at: 2 })?.skipped,
      'message-deleted',
    );
    assert.deepEqual((restarted.getOne('u', 'c-regenerate')?.messages || []).map((m) => m.jobId), [undefined, 'job-new']);
  });
});

test('清空后重启：jobId 与无 jobId 时间槽 tombstone 都有效，新轮次可追加且不带回旧清空内容', () => {
  withRoot((_root, makeStore) => {
    const store = makeStore();
    store.upsert('u', {
      id: 'c-clear', title: '清空', updatedAt: 1,
      messages: [
        { role: 'user', content: '旧问题', at: 1 },
        { role: 'assistant', content: '旧网页答案', jobId: 'job-clear', at: 2 },
        { role: 'assistant', content: '旧定时回投', at: 3 },
      ],
    });
    const cleared = full(store, 'c-clear');
    cleared.messages = [];
    store.upsert('u', cleared, undefined, { expectedRevision: 1, requirePrecondition: true });
    store.flushNow();

    const again = makeStore();
    assert.equal(
      again.appendMessage('u', 'c-clear', { role: 'assistant', content: '网页旧作业迟到', jobId: 'job-clear', at: 2 })?.skipped,
      'message-deleted',
    );
    assert.equal(
      again.appendMessage('u', 'c-clear', { role: 'assistant', content: '旧定时回投', at: 3 })?.skipped,
      'message-deleted',
      '无 jobId 的后台写入按角色 + at 别名拦截',
    );
    assert.deepEqual(again.getOne('u', 'c-clear')?.messages, []);
    assert.deepEqual(
      again.appendMessage('u', 'c-clear', { role: 'assistant', content: '新答案', jobId: 'job-after-clear', at: 2 }, {
        leadUser: { role: 'user', content: '新问题', at: 10 },
      }),
      { id: 'c-clear', revision: 3 },
    );
    assert.deepEqual((again.getOne('u', 'c-clear')?.messages || []).map((m) => m.content), ['新问题', '新答案']);
    again.flushNow();

    const restarted = makeStore();
    assert.deepEqual((restarted.getOne('u', 'c-clear')?.messages || []).map((m) => m.content), ['新问题', '新答案']);
    assert.equal(restarted.getOne('u', 'c-clear')?.messageTombstones?.some((t) => t.jobId === 'job-clear'), true);
  });
});

test('老数据无 revision/消息 ID：读取确定性升级但不整库重写，只持久化被修改的会话分片', () => {
  withRoot((root, makeStore) => {
    const legacy: StoredConversation[] = [
      { id: 'c-old-1', title: '一', updatedAt: 1, messages: [{ role: 'user', content: '一', at: 1 }] },
      { id: 'c-old-2', title: '二', updatedAt: 2, messages: [
        { role: 'user', content: '重复', at: 2 },
        { role: 'user', content: '重复', at: 2 },
      ] },
    ];
    fs.writeFileSync(path.join(root, 'conversations.json'), JSON.stringify({ users: { u: legacy } }), 'utf8');
    const shardOf = (id: string): string => path.join(root, 'conversations', shardSeg('u'), shardSeg(id) + '.json');
    const store = makeStore();
    const listed = store.list('u');
    assert.ok(listed.every((c) => c.revision === 0));
    const oldIds = listed[1].messages.map((m) => m.id);
    assert.equal(new Set(oldIds).size, 2, '完全相同的老消息也有各自稳定 ID');
    store.flushNow();
    const old2Before = fs.readFileSync(shardOf('c-old-2'), 'utf8');
    assert.equal(JSON.parse(old2Before).revision, undefined, '只读升级不重写老分片');
    assert.equal(JSON.parse(old2Before).messages[0].id, undefined);

    const changed = full(store, 'c-old-1');
    changed.title = '一·改过';
    store.upsert('u', changed, undefined, { expectedRevision: 0, requirePrecondition: true });
    store.flushNow();
    const raw1 = JSON.parse(fs.readFileSync(shardOf('c-old-1'), 'utf8')) as StoredConversation;
    const raw2 = JSON.parse(fs.readFileSync(shardOf('c-old-2'), 'utf8')) as StoredConversation;
    assert.equal(raw1.revision, 1);
    assert.ok(raw1.messages[0].id, '被修改会话在首次写入时持久化升级字段');
    assert.equal(raw2.revision, undefined);
    assert.equal(fs.readFileSync(shardOf('c-old-2'), 'utf8'), old2Before, '未触碰分片一个字节都不重写');

    const again = makeStore();
    const old2 = again.getOne('u', 'c-old-2');
    assert.equal(old2?.revision, 0);
    assert.deepEqual(old2?.messages.map((m) => m.id), oldIds, '未落盘的老 ID 跨重启仍确定一致');
  });
});

test('前端明确提交的删除标记与既有删除账合并，旧作业不能复活', () => {
  withRoot((_root, makeStore) => {
    const store = makeStore();
    store.upsert('u', { id: 'c-incoming-tomb', title: '一', updatedAt: 1, messages: [{ id: 'm-old', role: 'assistant', content: '旧答案', jobId: 'job-old', at: 1 }] });
    const current = full(store, 'c-incoming-tomb');
    current.messages = [];
    current.messageTombstones = [{ id: 'm-old', jobId: 'job-old', role: 'assistant', at: 1, deletedAt: 2 }];
    store.upsert('u', current, undefined, { expectedRevision: 1, requirePrecondition: true });
    assert.equal(store.appendMessage('u', 'c-incoming-tomb', { role: 'assistant', content: '迟到旧答案', jobId: 'job-old', at: 1 })?.skipped, 'message-deleted');
    store.flushNow();
    assert.equal(makeStore().getOne('u', 'c-incoming-tomb')?.messageTombstones?.some((t) => t.id === 'm-old'), true);
  });
});
