import test from 'node:test';
import assert from 'node:assert/strict';
import { diffConversation, mergeMutation, replayMutation } from '../src/utils/conversationSync';
import { createConversationServerWrites, type ConversationWriteTransport } from '../src/utils/conversationServerWrites';
import type { Conversation, ViewMessage } from '../src/utils/conversation';

const user = (id: string, content: string, at: number): ViewMessage => ({ id, role: 'user', content, at });
const assistant = (id: string, content: string, at: number, jobId?: string): ViewMessage => ({ id, role: 'assistant', content, at, jobId });

test('CAS操作重放：保留远端新增，明确删除和重答不复活，本地新消息只写一次', () => {
  const base: Conversation = {
    id: 'c1', title: '一', updatedAt: 1, revision: 1,
    messages: [user('u1', '问题', 1), assistant('old', '旧回答', 2, 'job-old')],
  };
  const local: Conversation = {
    ...base,
    updatedAt: 4,
    messages: [(base.messages || [])[0], user('u2', '接着问', 4)],
  };
  const mutation = diffConversation(base, local, 5);
  const remote: Conversation = {
    ...base,
    revision: 2,
    updatedAt: 3,
    messages: [...(base.messages || []), assistant('remote', '后台完成', 3, 'job-remote')],
  };
  const merged = replayMutation(remote, mutation);
  assert.deepEqual((merged.messages || []).map((m) => m.id), ['u1', 'remote', 'u2']);
  assert.ok(merged.messageTombstones?.some((t) => t.id === 'old' && t.jobId === 'job-old'));
  const repeated = mergeMutation(mutation, diffConversation(local, local, 6));
  assert.equal(repeated.upserts.filter((m) => m.id === 'u2').length, 1, '同一修改合并后不重复');
  const legal = replayMutation(merged, diffConversation(merged, {
    ...merged,
    messages: [...(merged.messages || []), user('u3', '不同参数的另一条消息', 6)],
  }, 7));
  assert.equal((legal.messages || []).length, 4, '合法新增不被错误去重');
});

test('CAS写队列：409后重读并带新revision重试，成功后才提交本地基准', async () => {
  let stored: Conversation = { id: 'c1', title: '一', updatedAt: 1, revision: 1, messages: [user('u1', '问题', 1)] };
  const expected: number[] = [];
  const transport: ConversationWriteTransport = {
    async get() { return structuredClone(stored); },
    async put(_id, conv, revision) {
      expected.push(revision);
      if (revision !== stored.revision) {
        throw Object.assign(new Error('冲突'), { status: 409, data: { conversation: structuredClone(stored) } });
      }
      stored = { ...structuredClone(conv), revision: revision + 1 };
      return { revision: stored.revision! };
    },
  };
  const local = refLike(structuredClone(stored));
  const writer = createConversationServerWrites({
    transport,
    find: () => local.value,
    isCurrent: () => true,
    committed(_id, conv) { local.value.revision = conv.revision; },
    failed(_id, error) { throw error; },
  });
  stored = {
    ...structuredClone(stored),
    revision: 2,
    updatedAt: 2,
    messages: [...(stored.messages || []), assistant('remote', '另一端新增', 2, 'job-remote')],
  };
  local.value = { ...local.value, updatedAt: 3, messages: [...(local.value.messages || []), user('u2', '本端新增', 3)] };
  writer.record(local.value);
  writer.request('c1');
  await writer.idle('c1');
  assert.deepEqual(expected, [1, 2]);
  assert.deepEqual((stored.messages || []).map((m) => m.id), ['u1', 'remote', 'u2']);
  assert.equal(stored.revision, 3);
  assert.equal(writer.hasPending('c1'), false);
});

test('CAS写队列：显式删除遇冲突仍删除，服务端另一条新结果保留', async () => {
  let stored: Conversation = {
    id: 'c1', title: '一', updatedAt: 1, revision: 1,
    messages: [user('u1', '问题', 1), assistant('old', '旧答案', 2, 'job-old')],
  };
  let conflicts = 0;
  const transport: ConversationWriteTransport = {
    async get() { return structuredClone(stored); },
    async put(_id, conv, revision) {
      if (!conflicts++) {
        stored = { ...structuredClone(stored), revision: 2, messages: [...(stored.messages || []), assistant('new', '后台结果', 3, 'job-new')] };
        throw Object.assign(new Error('冲突'), { status: 409, data: { conversation: structuredClone(stored) } });
      }
      assert.equal(revision, 2);
      stored = { ...structuredClone(conv), revision: 3 };
      return { revision: 3 };
    },
  };
  const local = refLike(structuredClone(stored));
  const writer = createConversationServerWrites({
    transport,
    find: () => local.value,
    isCurrent: () => true,
    committed() {},
    failed(_id, error) { throw error; },
  });
  writer.record(local.value);
  local.value = { ...local.value, messages: (local.value.messages || []).filter((m) => m.id !== 'old') };
  writer.record(local.value);
  writer.request('c1');
  await writer.idle('c1');
  assert.deepEqual((stored.messages || []).map((m) => m.id), ['u1', 'new']);
  assert.ok(stored.messageTombstones?.some((t) => t.jobId === 'job-old'));
});

function refLike<T>(value: T): { value: T } {
  return { value };
}

test('首发稳定ID等待占位遇到服务端同轮回合，不另起回复也不覆盖真实进度', async () => {
  const base: Conversation = {
    id: 'c1', title: '培训手册', updatedAt: 1000, revision: 1,
    messages: [user('m-user-stable', '帮我做培训手册', 1000)],
  };
  const local: Conversation = {
    ...base, updatedAt: 1500,
    messages: [...(base.messages || []), assistant('m-local-stable', '', 1500)],
  };
  const remote: Conversation = {
    ...base, revision: 2, updatedAt: 1500,
    messages: [...(base.messages || []), {
      ...assistant('m-server-stable', '我先核对资料并规划手册。', 1500, 'job-1'),
      codingPlan: [{ text: '检索资料', status: 'doing' }],
    }],
  };
  const merged = replayMutation(remote, diffConversation(base, local));
  assert.equal((merged.messages || []).filter((m) => m.role === 'assistant').length, 1);
  assert.equal(merged.messages?.[1].id, 'm-local-stable');
  assert.equal(merged.messages?.[1].jobId, 'job-1');
  assert.equal(merged.messages?.[1].content, '我先核对资料并规划手册。');
  assert.equal(merged.messages?.[1].codingPlan?.[0].status, 'doing');

  const stored = structuredClone(remote);
  let puts = 0;
  const transport: ConversationWriteTransport = {
    async get() { return structuredClone(stored); },
    async put(_id, conv, revision) {
      puts += 1;
      if (revision !== stored.revision) {
        throw Object.assign(new Error('冲突'), { status: 409, data: { conversation: structuredClone(stored) } });
      }
      Object.assign(stored, structuredClone(conv), { revision: revision + 1 });
      return { revision: stored.revision! };
    },
  };
  const writer = createConversationServerWrites({
    transport,
    find: () => local,
    isCurrent: () => true,
    committed() {},
    failed(_id, error) { throw error; },
  });
  writer.record(local);
  writer.request('c1');
  await writer.idle('c1');
  assert.equal(puts, 2);
  assert.equal((stored.messages || []).filter((m) => m.role === 'assistant').length, 1);
  assert.equal(stored.messages?.[1].content, '我先核对资料并规划手册。');
  assert.equal(stored.messages?.[1].jobId, 'job-1');

  const other = replayMutation(remote, diffConversation(base, {
    ...local,
    messages: [...(base.messages || []), assistant('m-other-turn', '', 1600)],
  }));
  assert.equal((other.messages || []).filter((m) => m.role === 'assistant').length, 2, '不同时间的另一轮不能按内容或角色误合并');
});

test('同一作业由服务端先落盘、浏览器使用另一消息 ID，不能误判为删除或打乱提问顺序', () => {
  const q1: ViewMessage = { id: 'q1', role: 'user', content: '第一问' };
  const q2: ViewMessage = { id: 'q2', role: 'user', content: '第二问' };
  const a1 = assistant('server', '第一答', 1, 'one');
  const a2 = assistant('local2', '第二答', 2, 'two');
  const remote: Conversation = { id: 'c1', title: '一', updatedAt: 2, messages: [q1, a1, q2, a2] };
  const local = { ...remote, messages: [q1, { ...a1, id: 'browser' }, q2, a2] };
  const operation = diffConversation(remote, local);
  assert.deepEqual(operation.deletions, []);
  const result = replayMutation(remote, operation);
  assert.deepEqual(result.messages?.map(m => m.content), ['第一问', '第一答', '第二问', '第二答']);
  assert.equal(result.messageTombstones, undefined);
  const later = { ...remote, messages: [q2, a2] };
  const inserted = replayMutation(later, diffConversation(undefined, local));
  assert.deepEqual(inserted.messages?.map(m => m.content), ['第一问', '第一答', '第二问', '第二答']);
});

test('保存冲突期间追加下一轮，不能把后台已完成的另一作业推断为删除', async () => {
  const first = user('u1', '提问', 1);
  let current: Conversation = { id: 'c1', title: '一', updatedAt: 1, revision: 1, messages: [first] };
  const remote = { ...current, revision: 2, messages: [first, assistant('server', '后台回答', 2, 'done')] };
  const writes: Conversation[] = [];
  const writer = createConversationServerWrites({
    transport: {
      async get() { return remote; },
      async put(_id, conv, revision) {
        writes.push(conv);
        if (revision === 1) throw Object.assign(new Error('冲突'), { status: 409, data: { conversation: remote } });
        return { revision: revision + 1 };
      },
    },
    isCurrent: () => true, find: () => current, committed() {}, failed(_id, error) { throw error; },
  });
  writer.record(current);
  writer.request('c1');
  current = { ...current, updatedAt: 3, messages: [first, user('u2', '第二问', 3)] };
  writer.record(current);
  writer.request('c1');
  await writer.idle();
  for (const saved of writes.slice(1)) {
    assert.deepEqual(saved.messages?.map(m => m.content), ['提问', '后台回答', '第二问']);
    assert.equal(saved.messageTombstones, undefined);
  }
  assert.ok(writes.length >= 2);
});

test('前次保存的成功回执到达较晚时，使用返回版本继续保存新消息', async () => {
  const current: Conversation = { id: 'c1', title: '一', updatedAt: 1, revision: 1, messages: [user('q', '问题', 1)] };
  const writes: Conversation[] = [];
  const writer = createConversationServerWrites({
    transport: {
      async get() { throw new Error('unexpected'); },
      async put(_id, conv, revision) { writes.push(conv); return { revision: revision + 1 }; },
    },
    isCurrent: () => true, find: () => current, committed() {}, failed(_id, error) { throw error; },
  });
  writer.record(current);
  writer.request('c1');
  current.messages!.push(assistant('a', '新回答', 2, 'new'));
  writer.record(current);
  writer.request('c1');
  await writer.idle();
  assert.deepEqual(writes.map(m => m.revision), [1, 2]);
  assert.deepEqual(writes[1].messages?.map(m => m.content), ['问题', '新回答']);
});

test('保存暂时失败时停止本轮重试，等待联网或下一次保存', async () => {
  const current: Conversation = { id: 'c1', title: '断网', updatedAt: 1, revision: 1, messages: [] };
  let calls = 0;
  const writer = createConversationServerWrites({
    transport: {
      async get() { throw new Error('unexpected'); },
      async put() {
        if (++calls < 3) throw new Error('offline');
        return { revision: 2 };
      },
    },
    isCurrent: () => true, find: () => current, committed() {}, failed() {},
  });
  writer.record(current);
  writer.request('c1');
  await writer.idle();
  assert.equal(calls, 1);
  assert.ok(writer.hasPending('c1'));
  writer.flush();
  await writer.idle();
  assert.equal(calls, 2);
  writer.flush();
  await writer.idle();
  assert.equal(calls, 3);
  assert.ok(!writer.hasPending('c1'));
});
