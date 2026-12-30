import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { visibleJobLine } from '../../src/chat/usage-collect.js';
import { canViewReplyModel } from '../../src/models/selection.js';
import { readJsonStrict } from '../../src/storage/revision-store.js';
import { MediaStore } from '../../src/media/store.js';
import { createConvRouter } from '../../src/chat/conv-routes.js';
import { ConversationStore, type StoredConversation } from '../../src/chat/conversations.js';
import type { AuthInfo } from '../../src/auth/service.js';

const auth: AuthInfo = {
  username: 'alice', role: 'user', profileDir: 'u-alice', workspaceKey: 'alice', via: 'session',
  permissions: { chat: true } as AuthInfo['permissions'],
};

async function withHttpStore(fn: (ctx: {
  root: string;
  store: ConversationStore;
  media: MediaStore;
  request: (method: string, url: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
}) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-revision-http-'));
  const store = new ConversationStore(root);
  const media = new MediaStore(root);
  const app = express();
  app.use(express.json());
  app.use('/api/chat', (_req, res, next) => {
    res.locals.auth = auth;
    next();
  }, createConvRouter(store, media));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await fn({
      root,
      store, media,
      request: (method, url, body, headers = {}) => fetch(base + url, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.flushNow();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('P1-09 反例：job-new 已追加后，旧 revision 的整量 PUT 不得再删掉新消息', async () => {
  await withHttpStore(async ({ store, request }) => {
    store.upsert('alice', {
      id: 'c1', title: '对话', updatedAt: 1,
      messages: [{ role: 'user', content: '问题', at: 1 }],
    });
    const stale = structuredClone(store.getOne('alice', 'c1')) as StoredConversation;
    store.appendMessage('alice', 'c1', { role: 'assistant', content: '服务端新答案', jobId: 'job-new', at: 2 });

    const put = await request('PUT', '/api/chat/conversations/c1', stale, { 'If-Match': '"1"' });
    const body = await put.json() as { currentRevision?: number };
    const jobNew = store.getOne('alice', 'c1')?.messages.find((m) => m.jobId === 'job-new')?.content;
    assert.deepEqual(
      { status: put.status, currentRevision: body.currentRevision, jobNew },
      { status: 409, currentRevision: 2, jobNew: '服务端新答案' },
    );
  });
});

test('同 convId 双请求竞争创建只有一个成功，获胜消息保留且合法更新成功', async () => {
  await withHttpStore(async ({ store, request }) => {
    const creations: StoredConversation[] = ['首先到达', '竞争创建'].map((content, index) => ({
      id: 'c-create-race', title: content, updatedAt: index + 1, revision: 0,
      messages: [{ role: 'user', content, at: index + 1 }],
    }));
    const responses = await Promise.all(creations.map((conv) =>
      request('PUT', '/api/chat/conversations/c-create-race', conv, { 'If-Match': '"0"' })));
    const bodies = await Promise.all(responses.map((response) => response.json() as Promise<{
      revision?: number;
      currentRevision?: number;
    }>));
    assert.deepEqual(responses.map((response) => response.status).sort((a, b) => a - b), [200, 409]);
    const winner = responses.findIndex((response) => response.status === 200);
    const loser = responses.findIndex((response) => response.status === 409);
    assert.ok(winner >= 0 && loser >= 0);
    assert.equal(bodies[winner].revision, 1);
    assert.equal(bodies[loser].currentRevision, 1);

    const persisted = store.getOne('alice', 'c-create-race');
    assert.equal(persisted?.title, creations[winner].title);
    assert.deepEqual(persisted?.messages.map((message) => message.content), [creations[winner].messages[0].content]);

    const latest = structuredClone(persisted) as StoredConversation;
    latest.title = '合法更新';
    latest.messages.push({ role: 'assistant', content: '基于 revision 1 的更新', at: 3 });
    const updated = await request('PUT', '/api/chat/conversations/c-create-race', latest, { 'If-Match': '"1"' });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json() as { revision?: number }).revision, 2);
    assert.deepEqual(
      store.getOne('alice', 'c-create-race')?.messages.map((message) => message.content),
      [creations[winner].messages[0].content, '基于 revision 1 的更新'],
    );
  });
});

test('条件批量预检拒绝重复 convId，同批更新和创建都不写半批', async () => {
  await withHttpStore(async ({ store, request }) => {
    store.upsert('alice', {
      id: 'c-existing', title: '原标题', updatedAt: 1, revision: 0,
      messages: [{ role: 'user', content: '原消息', at: 1 }],
    });
    const response = await request('PUT', '/api/chat/conversations', {
      conversations: [
        { id: 'c-existing', title: '不应落盘', updatedAt: 2, revision: 1, messages: [{ role: 'user', content: '原消息', at: 1 }] },
        { id: 'c-duplicate', title: '重复一', updatedAt: 2, revision: 0, messages: [] },
        { id: 'c-duplicate', title: '重复二', updatedAt: 3, revision: 0, messages: [] },
      ],
    });
    assert.equal(response.status, 409);
    assert.equal(store.getOne('alice', 'c-existing')?.title, '原标题');
    assert.deepEqual(store.getOne('alice', 'c-existing')?.messages.map((message) => message.content), ['原消息']);
    assert.equal(store.getOne('alice', 'c-duplicate'), undefined);
  });
});

test('仅有对话权限时，历史、单条、冲突响应不暴露旧模型，回存也不丢失引擎记下的来源', async () => {
  await withHttpStore(async ({ store, request }) => {
    const source = { model: 'model-private', provider: 'provider-private', fallback: true };
    store.appendMessage('alice', 'which', {
      role: 'assistant', content: '实际答复', jobId: 'original', at: 2, replyModel: source,
    });
    const path = '/api/chat/conversations/which';
    const saved = store.getOne('alice', 'which')!;
    const incoming = { ...saved, messages: saved.messages.map(m => ({ ...m, replyModel: { provider: 'wrong', model: 'wrong' } })) };
    const conflict = await request('PUT', path, incoming, { 'If-Match': '"0"' });
    assert.equal(conflict.status, 409);
    for (const response of [conflict, await request('GET', path), await request('GET', '/api/chat/conversations')]) {
      const json = await response.text();
      assert.match(json, /实际答复/);
      assert.doesNotMatch(json, /replyModel|model-private|provider-private/);
    }
    const put = await request('PUT', path, incoming, { 'If-Match': JSON.stringify(saved.revision) });
    assert.equal(put.status, 200);
    assert.deepEqual(store.getOne('alice', 'which')?.messages[0].replyModel, source);
    const fake = { id: 'fake', title: '另一条', revision: 0, updatedAt: 2, messages: incoming.messages };
    const batch = await request('PUT', '/api/chat/conversations', { conversations: [fake] });
    assert.equal(batch.status, 200);
    assert.equal(store.getOne('alice', 'fake')?.messages[0].replyModel, undefined);
  });
});

test('重新连接旧作业按当前模型权限展示来源，保留原有事件内容和结束标记', () => {
  const line = JSON.stringify({ type: 'end', replyModel: { provider: 'private', model: 'model' } });
  const text = JSON.stringify({ type: 'text', text: line });
  assert.equal(visibleJobLine(line, canViewReplyModel(auth)), '{"type":"end"}');
  assert.equal(visibleJobLine(text, false), text);
  assert.equal(visibleJobLine(line, canViewReplyModel({ ...auth, role: 'admin' })), line);
  assert.equal(visibleJobLine(line, canViewReplyModel({ ...auth, permissions: { ...auth.permissions, models: true } })), line);
});

test('保留超过 300 条的历史，批量、随后新增和后台交付都不能挤掉最早记录，重启后仍可用', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-long-history-'));
  try {
    const records = Array.from({ length: 625 }, (_, i) => ({
      id: 'hold-' + i, title: '车间 ' + i, pinned: i === 624, updatedAt: 2000 - i,
      messages: [{ role: 'user' as const, content: '验收单 ' + i }],
    }));
    const store = new ConversationStore(root);
    assert.equal(store.replaceAll('alice', records).length, records.length);
    store.upsert('alice', { id: 'added', title: '新增', messages: [], updatedAt: 5000 });
    store.appendMessage('alice', 'generated', { role: 'assistant', content: '成片' });
    store.appendMessage('alice', 'hold-1', { role: 'assistant', content: '追问结果' });
    store.remove('alice', ['hold-620']);
    store.flushNow();
    const again = new ConversationStore(root);
    assert.equal(again.list('alice').length, 626);
    assert.equal(again.getOne('alice', 'hold-624')?.pinned, true);
    assert.deepEqual(again.getOne('alice', 'hold-1')?.messages.map(m => m.content), ['验收单 1', '追问结果']);
    assert.equal(again.getOne('alice', 'hold-620'), undefined);
    assert.equal(again.search('alice', '验收单 623')[0]?.id, 'hold-623');
    assert.equal((await again.historyPage('bob', { limit: 60, include: 'hold-624' })).items.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('首页只取近期与置顶。多条同毫秒记录、删除游标和插入新项后翻页不重复、不漏历史', async () => {
  await withHttpStore(async ({ store, request }) => {
    const records = Array.from({ length: 125 }, (_, i) => ({
      id: 'id-' + String(i).padStart(3, '0'), title: '周报 ' + i, updatedAt: i === 124 ? 1 : 50, pinned: i === 124,
      messages: [{ role: 'assistant' as const, content: '第 ' + i + ' 次测试' }],
    }));
    store.replaceAll('alice', records);
    const url = '/api/chat/conversations?meta=1&limit=60';
    type Page = { conversations: Array<StoredConversation & { messagesCount: number }>; total: number; nextCursor?: string; scope: string };
    const page = async (extra = ''): Promise<Page> => (await request('GET', url + extra)).json() as Promise<Page>;
    const first = await page();
    assert.equal(first.total, 125);
    assert.equal(first.conversations.length, 61);
    assert.ok(first.nextCursor);
    assert.equal(first.conversations[0]?.id, 'id-124');
    assert.equal(first.conversations[0]?.pinned, true);
    assert.ok(first.conversations.every(c => c.revision === 1 && c.messagesCount === 1 && !('messages' in c)));
    assert.equal((await page('&include=id-121')).conversations.at(-1)?.id, 'id-121');
    store.remove('alice', ['id-059']);
    store.upsert('alice', { id: 'new', title: '刚刚', updatedAt: 100, messages: [] });
    const second = await page('&cursor=' + first.nextCursor);
    const third = await page('&cursor=' + second.nextCursor);
    assert.equal(second.conversations.length, 60);
    assert.equal(third.conversations.length, 4);
    assert.equal(third.nextCursor, undefined);
    assert.deepEqual([first, second, third].flatMap(p => p.conversations.map(c => c.id)).sort(), records.map(c => c.id));
    assert.equal((await page('&cursor=invalid')).conversations.length, 61);
    const oldScope = { 'X-Owl-Conversation-Scope': 'previous-role' };
    assert.equal((await request('POST', '/api/chat/conversations/delete', { ids: ['id-124'] }, oldScope)).status, 409);
    assert.equal((await request('GET', '/api/chat/conversations/id-124', undefined, oldScope)).status, 409);
    assert.equal((await request('GET', '/api/chat/journal?convId=id-124', undefined, oldScope)).status, 409);
    assert.equal((await request('POST', '/api/chat/fork', { convId: 'id-124' }, oldScope)).status, 409);
    assert.equal(store.list('alice').length, 125);
    assert.equal((await request('GET', '/api/chat/conversations/id-124', undefined, { 'X-Owl-Conversation-Scope': first.scope })).status, 200);
    assert.equal((await request('GET', '/api/chat/conversations?meta=1')).status, 200);
  });
});

test('检索返回目录以外的标题和正文，支持后续页，不带正文数组、私有思考或跨工作区结果', async () => {
  await withHttpStore(async ({ store, request }) => {
    const records = Array.from({ length: 126 }, (_, i) => ({
      id: 'task-' + i, title: (i === 125 ? '交接单' : '电量') + i, updatedAt: 830 - i, renamed: true,
      messages: [{ role: 'assistant' as const, content: '<think>隐藏词</think>交接单 ' + i }],
    }));
    store.replaceAll('alice', records);
    store.upsert('alice-other', { ...records[0], id: 'out-of-scope' });
    const ids: string[] = [];
    let cursor = '';
    do {
      const result = await request('GET', '/api/chat/conversations/search?page=1&limit=40&q=' + encodeURIComponent('交接单') + '&cursor=' + cursor);
      assert.equal(result.status, 200);
      const body = await result.json() as { hits: Array<{ id: string; renamed: boolean; revision: number; where: string }>; nextCursor?: string };
      assert.doesNotMatch(JSON.stringify(body), /隐藏词|out-of-scope|"messages":/);
      assert.ok(body.hits.length <= 40 && body.hits.every(h => h.renamed && h.revision === 1));
      ids.push(...body.hits.map(h => h.id));
      cursor = body.nextCursor || '';
      assert.ok(ids.length <= records.length);
      if (!cursor) assert.equal(body.hits.at(-1)?.where, 'title');
    } while (cursor);
    assert.deepEqual(ids, records.map(c => c.id));
    assert.deepEqual((await store.historyPage('alice', { query: '隐藏词', limit: 10 })).items, []);
    assert.equal(store.search('alice', '交接单').length, 20);
    assert.equal(store.search('alice', '交接单', { limit: 100 }).length, 50);
  });
});

test('保存、批量导入、分叉和删除返回成功时，独立读盘已可见，无需等待防抖计时器', async () => {
  await withHttpStore(async ({ root, request }) => {
    const persisted = (id: string) => new ConversationStore(root).getOne('alice', id);
    const record = (id: string) => ({ id, revision: 0, title: id, updatedAt: 1, messages: [{ role: 'user', content: '轮轴复核' }] });
    const saved = await request('PUT', '/api/chat/conversations/move', record('move'), { 'If-Match': '"0"' });
    assert.equal(saved.status, 200);
    assert.equal(persisted('move')?.messages[0].content, '轮轴复核');
    const batch = await request('PUT', '/api/chat/conversations', { conversations: [record('axle'), record('frame')] });
    assert.equal(batch.status, 200);
    assert.equal(persisted('axle')?.revision, 1);
    assert.equal(persisted('frame')?.revision, 1);
    const fork = await request('POST', '/api/chat/fork', { convId: 'move' });
    assert.equal(fork.status, 200);
    const forkId = (await fork.json() as { id: string }).id;
    assert.equal(persisted(forkId)?.messages[0].content, '轮轴复核');
    assert.equal((await request('POST', '/api/chat/conversations/delete', { ids: ['move'] })).status, 200);
    assert.equal(persisted('move'), undefined);
    assert.equal(persisted(forkId)?.messages[0].content, '轮轴复核');
  });
});

test('一个工作区无法落盘时不报成功，也不阻止其他工作区保存。恢复可写后可重试', async () => {
  await withHttpStore(async ({ root, store, request }) => {
    const record: StoredConversation = { id: 'same', title: '受阻', updatedAt: 1, messages: [] };
    const blocker = path.join(root, 'conversations', 'alice');
    fs.mkdirSync(path.dirname(blocker), { recursive: true });
    const marker = { note: '模拟目录被同名文件占用', timestamp: Date.now() };
    fs.writeFileSync(blocker, JSON.stringify(marker), { flag: 'wx' });
    const identity = () => {
      const { ino, size, mtimeNs } = fs.statSync(blocker, { bigint: true });
      return { ino, size, mtimeNs };
    };
    const original = identity();
    try {
      store.upsert('bob', { ...record, title: '正常' });
      const reply = await request('PUT', '/api/chat/conversations/same', record, { 'If-Match': '"0"' });
      assert.equal(reply.status, 503);
      assert.equal((await reply.json() as { code: string }).code, 'CONVERSATION_SAVE_FAILED');
      assert.equal(await store.commitWorkspace('bob'), true);
      assert.equal(new ConversationStore(root).getOne('bob', record.id)?.title, '正常');
      assert.deepEqual(identity(), original);
    } finally {
      fs.unlinkSync(blocker);
    }
    assert.equal(await store.commitWorkspace('alice'), true);
    assert.equal(new ConversationStore(root).getOne('alice', record.id)?.title, '受阻');
  });
});

test('同时到达的提交可被关停同步冲刷接管，最后一版写入不会被旧分片覆盖', async () => {
  await withHttpStore(async ({ root, store }) => {
    const record = { id: 'axle', title: '初稿', updatedAt: 1, messages: [] };
    store.upsert('alice', record);
    assert.equal(await store.commitWorkspace('alice'), true);
    const pending: Promise<boolean>[] = [];
    for (let i = 0; i < 120; i++) {
      store.upsert('alice', { ...record, title: '记录' + i, updatedAt: i + 2 });
      pending.push(store.commitWorkspace('alice'));
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    store.upsert('alice', { ...record, title: '定稿', updatedAt: 200 });
    store.flushNow();
    assert.ok((await Promise.all(pending)).every(Boolean));
    assert.equal(new ConversationStore(root).getOne('alice', record.id)?.title, '定稿');
  });
});

function factorySample(i: number): StoredConversation {
  return { id: 'unit-' + i, title: '第' + i + '组交接单', updatedAt: 7000 - i, pinned: i === 91, messages: [
    { role: 'user', content: '核对工单 A-' + (340 + i) + '，装配 🛠️ ChANGÉ。' },
    { role: 'assistant', content: '<think>未公开推理</think>底盘护板已复核。转速 ' + i + ' 转。' },
  ] };
}

function writeBarrier() {
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, async block() { reached(); await wait; } };
}

test('批量导入各自确认。其他用户能保存、交付任务。导入期间改名与删除以最后一次为准', { timeout: 20000 }, async t => {
  await withHttpStore(async ({ root, store }) => {
    const first = writeBarrier(), second = writeBarrier();
    const write = fs.promises.writeFile;
    const stub = t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
      const file = String(args[0]);
      if (file.includes('unit-0.json.tmp-')) {
        const user = path.basename(path.dirname(file));
        if (user === 'alice') await first.block();
        if (user === 'charlie') await second.block();
      }
      return write(...args);
    });
    const importRows = (user: string) => {
      store.replaceAll(user, Array.from({ length: 68 }, (_, i) => factorySample(i)));
      return store.commitWorkspace(user);
    };
    const a = importRows('alice');
    const c = importRows('charlie');
    const deadline = setTimeout(() => { first.release(); second.release(); }, 9000);
    try {
      assert.equal(await Promise.race([first.entered, a]), undefined);
      assert.throws(() => store.allMediaUrlsForCleanup(() => {}), /正在批量保存/);
      const bob = factorySample(0);
      store.upsert('bob', bob);
      assert.ok(await store.commitWorkspace('bob'));
      assert.ok(store.appendMessageDurable('bob', bob.id, { role: 'assistant', content: '质检报告已交付', at: 9000 }));
      const separate = new ConversationStore(root);
      assert.equal(separate.getOne('bob', bob.id)?.messages.at(-1)?.content, '质检报告已交付');
      assert.equal(separate.getOne('alice', bob.id), undefined);
      store.upsert('alice', { ...factorySample(0), title: '最终装配记录', updatedAt: 12000 });
      store.remove('alice', ['unit-1']);
      first.release();
      assert.equal(await Promise.race([second.entered, c]), undefined);
      assert.ok(await a);
      const cold = new ConversationStore(root);
      assert.equal(cold.getOne('alice', 'unit-0')?.title, '最终装配记录');
      assert.equal(cold.getOne('alice', 'unit-1'), undefined);
      assert.equal(cold.getOne('charlie', 'unit-0'), undefined);
    } finally {
      first.release(); second.release();
      clearTimeout(deadline);
      stub.mock.restore();
      await Promise.all([a, c]);
    }
    assert.ok(await c);
    const cold = new ConversationStore(root);
    assert.equal(cold.list('alice').length, 67);
    assert.equal(cold.list('charlie').length, 68);
    assert.equal(cold.getOne('charlie', 'unit-0')?.title, factorySample(0).title);
  });
});

test('批量预写在关停时可被接管。迟到的临时文件不得覆盖新版本', { timeout: 15000 }, async t => {
  await withHttpStore(async ({ root, store }) => {
    const pending = writeBarrier();
    const write = fs.promises.writeFile;
    const stub = t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof write>) => {
      if (String(args[0]).includes('unit-0.json.tmp-')) await pending.block();
      return write(...args);
    });
    store.replaceAll('alice', Array.from({ length: 80 }, (_, i) => factorySample(i)));
    const batch = store.commitWorkspace('alice');
    const dir = path.join(root, 'conversations', 'alice');
    const deadline = setTimeout(pending.release, 7000);
    try {
      assert.equal(await Promise.race([pending.entered, batch]), undefined);
      store.upsert('alice', { ...factorySample(0), title: '关停前定稿', updatedAt: 13000 });
      store.flushNow();
      assert.equal(new ConversationStore(root).getOne('alice', 'unit-0')?.title, '关停前定稿');
    } finally {
      pending.release();
      clearTimeout(deadline);
      stub.mock.restore();
    }
    assert.ok(await batch);
    for (let i = 0; i < 100 && fs.readdirSync(dir).some(file => file.includes('.tmp-')); i++) {
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(fs.readdirSync(dir).filter(file => file.includes('.tmp-')), []);
    const cold = new ConversationStore(root);
    assert.equal(cold.list('alice').length, 80);
    assert.equal(cold.getOne('alice', 'unit-0')?.title, '关停前定稿');
  });
});


test('重启只回收已确认退出进程的分片临时文件。进程存活、无探测权限和非标准名称一律保留', async t => {
  await withHttpStore(async ({ root, store }) => {
    store.upsert('alice', factorySample(0));
    store.flushNow();
    const folder = path.join(root, 'conversations', 'alice');
    const gone = 1900000001, protectedPid = 1900000002;
    const obsolete = ['unit-0.json.tmp-' + gone + '-12345678', '_order.json.tmp-' + gone + '-12345678'];
    const keep = ['unit-0.json.tmp-' + process.pid + '-98765432', 'custom.json.tmp-not-ours',
      'unit-0.json.tmp-' + protectedPid + '-23456789', 'notes.txt.tmp-' + gone + '-12345678'];
    for (const file of [...obsolete, ...keep]) fs.writeFileSync(path.join(folder, file), 'test');
    const probes: number[] = [];
    const probe = t.mock.method(process, 'kill', (pid: number, signal: number) => {
      if (signal === 0) probes.push(pid);
      throw Object.assign(new Error('模拟系统返回'), { code: pid === gone ? 'ESRCH' : 'EPERM' });
    });
    try {
      store.allMediaUrlsForCleanup();
      for (const file of obsolete) assert.ok(fs.existsSync(path.join(folder, file)));
      assert.equal(new ConversationStore(root).list('alice').length, 1);
    } finally {
      probe.mock.restore();
    }
    assert.deepEqual(probes.sort(), [gone, protectedPid]);
    for (const file of obsolete) assert.equal(fs.existsSync(path.join(folder, file)), false);
    for (const file of keep) assert.ok(fs.existsSync(path.join(folder, file)));
  });
});

test('缓存只供目录和正文排除未命中项。打开、改名、续写和删除后重启仍以原件为准', async () => {
  await withHttpStore(async ({ root, store }) => {
    const files = path.join(root, 'conversations', 'alice');
    const index = path.join(files, '_directory.cache');
    store.replaceAll('alice', Array.from({ length: 96 }, (_, i) => factorySample(i)));
    const closeStore = (s: ConversationStore) => s.registerFlush({ track: close => close() });
    closeStore(store);
    const entries = () => readJsonStrict<{ entries: { head: { id: string; title: string }; count: number; words?: string }[] }>(index, { entries: [] }).entries;
    const original = path.join(root, 'before-changes.cache');
    fs.copyFileSync(index, original);
    const initial = entries();
    assert.equal(initial.length, 96);
    for (const [i, entry] of initial.entries()) {
      const sample = factorySample(i);
      assert.equal(entry.head.id, sample.id);
      assert.equal(entry.head.title, sample.title);
      assert.equal(entry.count, sample.messages.length);
      assert.ok(Object.keys(entry).every(k => ['head', 'stamp', 'words', 'count'].includes(k)));
      assert.ok(Object.keys(entry.head).every(k => ['id', 'title', 'revision', 'renamed', 'pinned', 'updatedAt'].includes(k)));
      assert.ok(entry.words && [64, 256, 512, 1024].includes(Buffer.from(entry.words, 'base64').length));
    }
    assert.doesNotMatch(JSON.stringify(initial), /未公开推理|已复核|A-431|ChANGÉ|messages"|messageTombstones/);
    const current = new ConversationStore(root);
    const countReads = new Map<string, number>();
    const read = fs.readFileSync;
    try {
      fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
        if (typeof file === 'string' && path.dirname(file) === files && path.basename(file).startsWith('unit-')) {
          countReads.set(file, (countReads.get(file) || 0) + 1);
        }
        return Reflect.apply(read, fs, [file, ...args]);
      }) as typeof fs.readFileSync;
      const first = await current.historyPage('alice', {limit: 60});
      assert.equal(first.total, 96);
      assert.equal(first.items.length, 61);
      assert.equal(first.items[0].id, 'unit-91');
      assert.ok(first.items.every(x => x.messagesCount === 2 && !('messages' in x)));
      assert.equal(countReads.size, 0);
      assert.equal(current.getOne('alice', 'unit-91')?.messages[0].content, factorySample(91).messages[0].content);
      assert.equal(countReads.size, 1);
      assert.equal(current.titleOf('alice', 'unit-78'), '第78组交接单');
      assert.equal(countReads.size, 1);
    } finally { fs.readFileSync = read; }
    current.upsert('alice', { id: 'unit-77', title: '核对轮组', updatedAt: 9876 } as StoredConversation, undefined, { expectedRevision: 1 });
    const ack = current.appendMessage('alice', 'unit-75', { role: 'assistant', content: '已经交付', jobId: 'factory-job' });
    assert.equal(ack?.revision, 2);
    const amended = current.getOne('alice', 'unit-93')!;
    current.upsert('alice', { ...amended, messages: [amended.messages[0]] }, undefined, { expectedRevision: 1 });
    assert.equal(current.remove('alice', ['unit-88']).length, 1);
    assert.ok(await current.commitWorkspace('alice'));
    closeStore(current);
    assert.ok(!entries().some(({ head }) => head.id === 'unit-88' || head.title === '第88组交接单'));
    const again = new ConversationStore(root);
    assert.equal(again.search('alice', '已经交付')[0]?.id, 'unit-75');
    assert.equal(again.search('alice', '核对轮组')[0]?.id, 'unit-77');
    assert.equal(again.getOne('alice', 'unit-77')?.messages[1].content, factorySample(77).messages[1].content);
    assert.equal(again.getOne('alice', 'unit-75')?.messages.length, 3);
    assert.equal(again.getOne('alice', 'unit-93')?.messageTombstones?.length, 1);
    assert.equal(again.getOne('alice', 'unit-88'), undefined);
    assert.throws(() => again.upsert('alice', factorySample(88)));
    fs.copyFileSync(original, index);
    const older = new ConversationStore(root);
    assert.equal(older.getOne('alice', 'unit-88'), undefined);
    assert.equal(older.search('alice', '已经交付')[0]?.id, 'unit-75');
    assert.equal(older.getOne('alice', 'unit-77')?.title, '核对轮组');
    assert.equal(older.getOne('alice', 'unit-93')?.messages.length, 1);
    for (const failure of ['invalid', 'missing']) {
      if (failure === 'invalid') fs.writeFileSync(index, '{broken');
      else fs.unlinkSync(index);
      const rebuild = new ConversationStore(root);
      assert.equal((await rebuild.historyPage('alice', { limit: 60 })).total, 95);
      assert.equal(rebuild.search('alice', '已经交付')[0]?.id, 'unit-75');
      assert.equal(rebuild.getOne('alice', 'unit-88'), undefined);
      closeStore(rebuild);
      assert.equal(entries().length, 95);
    }
    assert.ok(!fs.readdirSync(files).some(s => s.includes('corrupt-')));
  });
});

test('旧正文按可见文字匹配，任意位置、长文、跨语言、单字和翻页结果与逐条查询一致', async () => {
  await withHttpStore(async ({ root, store }) => {
    const items = Array.from({ length: 130 }, (_, i) => factorySample(i));
    items[105].messages[1].content = '工位'.repeat(66000) + '结束行 3.25秒';
    items[117].messages[0].content = 'Αθήνα ДЕТАЛЬ Straße 车轴 👩🏽‍🔧 e\u0301 中间\n换行 ぎょう';
    store.replaceAll('alice', items);
    store.replaceAll('bob', items.map(c => ({ ...c, messages: [{ role: 'assistant', content: '另一账号的相同编号' }] })));
    store.registerFlush({ track: close => close() });
    const fresh = new ConversationStore(root);
    const terms = ['工','未公开推理','已复核','A-406','🛠️','A-431','changé','Αθήνα','Τ','Деталь','straße','👩🏽‍🔧','e\u0301','ぎょ','换行','中间\n','结束行','3.25秒','另一账号','护板已复核','第103组','并不存在的记录'];
    for (const query of terms) {
      const q = query.trim().toLowerCase();
      const actual: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await fresh.historyPage('alice', { query, cursor, limit: 19 });
        actual.push(...page.items.map(c => c.id));
        cursor = page.nextCursor;
        assert.ok(actual.length <= items.length);
      } while (cursor);
      const expected = items.filter(c => c.title.toLowerCase().includes(q) ||
        c.messages.some(m => m.content.replace(/<think>.*?<\/think>/gs, '').toLowerCase().includes(q))).map(c => c.id);
      assert.deepEqual(actual, expected, query);
      assert.deepEqual(fresh.search('alice', query, { limit: 50 }).map(c => c.id), expected.slice(0, 50));
    }
    assert.equal(fresh.search('bob', '另一账号')[0]?.id, items[0].id);
    assert.deepEqual(fresh.search('bob', '已复核'), []);
    assert.deepEqual(fresh.recall('alice', '上次工单 A-431 底盘护板已复核', { limit: 3 }).map(h => h.id), ['unit-0','unit-1','unit-2']);
  });
});

test('仅清理独有附件，另一角色旧对话中的下载参数、编码和文件名大小写不影响引用保护', async () => {
  const prev = process.env.OWLAGENT_FILES_ROOT;
  delete process.env.OWLAGENT_FILES_ROOT;
  try {
    await withHttpStore(async ({ root, store, media, request }) => {
      assert.equal(media.directory, path.join(root, 'files'));
      const pic = (n: number) => media.save(auth.profileDir, Buffer.alloc(2048, n).toString('base64'), 'image/png');
      const common = pic(4), own = pic(5), protectedFile = pic(6);
      const other = Array.from({ length: 82 }, (_, i) => factorySample(i));
      const file = path.basename(common);
      const encoded = '%' + file.charCodeAt(0).toString(16) + file.slice(1);
      const link = common.replace(file, process.platform === 'win32' ? encoded.toUpperCase() : encoded);
      other[80].messages[1].images = [link + '?download=1#preview'];
      store.replaceAll('alice-work', other);
      const written = (id: string, images: string[]) => store.upsert('alice', {
        id, title: id, updatedAt: 1, messages: [{ role: 'assistant', content: '图', images }],
      });
      written('first', [common, own]);
      written('second', [protectedFile]);
      store.flushNow();
      const drop = async (id: string) => {
        const res = await request('POST', '/api/chat/conversations/delete', { ids: [id] });
        assert.equal(res.status, 200);
        return (await res.json() as { purged: number }).purged;
      };
      assert.equal(await drop('first'), 1);
      assert.ok(media.resolveByUrl(auth.profileDir, common));
      assert.equal(media.resolveByUrl(auth.profileDir, own), null);
      const src = path.join(root, 'conversations', 'alice-work', 'unit-79.json');
      fs.writeFileSync(src, '{broken');
      assert.equal(await drop('second'), 0);
      assert.ok(media.resolveByUrl(auth.profileDir, protectedFile));
      assert.equal(store.getOne('alice', 'second'), undefined);
    });
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_FILES_ROOT;
    else process.env.OWLAGENT_FILES_ROOT = prev;
  }
});

test('同一工作区边搜索边删除时，已命中和未打开的旧记录都不应再出现', async (t) => {
  await withHttpStore(async ({ store }) => {
    store.replaceAll('alice', Array.from({ length: 130 }, (_, i) => factorySample(i)));
    store.flushNow();
    let ticks = 0, checks = 0;
    const clock = t.mock.method(performance, 'now', () => ++ticks * 5);
    try {
      const result = await store.historyPage('alice', {
        limit: 100, query: '复核', cancelled: () => {
          if (++checks === 4) {
            store.remove('alice', ['unit-0', 'unit-72']);
            store.flushNow();
          }
          return false;
        },
      });
      assert.equal(result.total, 128);
      assert.equal(result.items.length, 100);
      assert.equal(result.items[0].id, 'unit-1');
      assert.equal(result.items[99].id, 'unit-101');
      assert.ok(!result.items.some(x => x.id === 'unit-72'));
    } finally { clock.mock.restore(); }
  });
});
