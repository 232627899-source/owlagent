import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJobOpts } from '../../src/chat/jobs.js';
import { ConversationStore } from '../../src/chat/conversations.js';
import { MemoryStore } from '../../src/memory/store.js';

test('自动续跑后权威落库仍只保留原始用户命令及其稳定 ID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-chat-lead-user-'));
  const previousData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    const conversations = new ConversationStore(tmp);
    const manager = new ChatJobManager(
      new MemoryStore(tmp), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, conversations,
    );
    type JobView = { spawnOpts?: ChatJobOpts; [key: string]: unknown };
    const priv: {
      jobs: Map<string, JobView>;
      emit(job: JobView, line: string): void;
      finish(job: JobView): void;
    } = {
      jobs: Reflect.get(manager, 'jobs'),
      emit: Reflect.get(manager, 'emit'),
      finish: Reflect.get(manager, 'finish'),
    };
    Reflect.set(manager, 'run', async () => {});
    const opts: ChatJobOpts = {
      username: 'u', workspaceKey: 'ws', profileDir: 'p', convId: 'conv-continuation', model: 'm',
      engineDir: 'engine', py: 'python', childEnv: {}, assistantAt: Date.now() - 45_000,
      payload: { providers: null, memory: null, messages: [{ id: 'user-original', role: 'user', content: '原始命令' }] },
    };
    const id = manager.start(opts);
    const job = priv.jobs.get(id)!;
    job.spawnOpts = {
      ...opts,
      payload: {
        ...opts.payload,
        messages: [...opts.payload.messages, { role: 'user', content: '系统续跑指令' }],
      },
    };
    priv.emit.call(manager, job, JSON.stringify({ type: 'delta', text: '已完成' }));
    priv.emit.call(manager, job, JSON.stringify({ type: 'end' }));
    priv.finish.call(manager, job);

    const first = conversations.list('ws').find((conv) => conv.id === opts.convId);
    assert.ok(first, '后端先落库也必须能找回会话');
    assert.deepEqual(first.messages.filter((m) => m.role === 'user').map((m) => m.id), ['user-original']);
    assert.equal(first.messages.some((m) => String(m.content).includes('系统续跑指令')), false, '系统续跑指令不能冒充用户命令');

    const leadUser = first.messages.find((m) => m.role === 'user');
    assert.ok(leadUser?.at && leadUser.at < opts.assistantAt!, '排队或续做后提问时间不能晚于回复');
    conversations.appendMessage('ws', opts.convId,
      { role: 'assistant', content: '已完成', jobId: id },
      { createTitle: '原始命令', leadUser });
    const replayed = conversations.list('ws').find((conv) => conv.id === opts.convId)!;
    assert.equal(replayed.messages.filter((m) => m.role === 'user').length, 1, '前端用同一 ID 重放仍不得复制原命令');
    assert.equal(replayed.messages.filter((m) => m.role === 'assistant' && m.jobId === id).length, 1);
  } finally {
    if (previousData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = previousData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('服务在排队或流式输出中退出，两次恢复后仍保留一份原问题，不把私有信息放进重放流', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-queued-lead-'));
  const saved = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    const conversations = new ConversationStore(tmp);
    const create = () => new ChatJobManager(
      new MemoryStore(tmp), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, conversations,
    );
    const manager = create();
    Reflect.set(manager, 'run', async () => {});
    const writes = t.mock.method(fs, 'writeFileSync');
    const at = Date.now() - 4000;
    const opts: ChatJobOpts = {
      username: 'u', workspaceKey: 'ws', profileDir: 'p', convId: 'conv-queued', model: 'm',
      engineDir: 'engine', py: 'python', childEnv: {}, assistantAt: at,
      payload: { providers: [{ apiKey: 'private-provider' }], memory: 'private-memory', messages: [
        { role: 'user', content: '上一次的问题' },
        { id: 'question-1', role: 'user', content: '检查车间单号\n编号 A-102', images: ['private-image'] },
      ] },
    };
    const id = manager.start(opts);
    const file = path.join(tmp, 'chat-jobs', id + '.ndjson');
    const captured = writes.mock.calls.find(c => c.arguments[0] === file);
    assert.ok(captured);
    const rows = String(captured.arguments[1]).trim().split('\n').map(row => JSON.parse(row));
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]), ['__meta__']);
    assert.deepEqual(Object.keys(rows[0].__meta__).sort(),
      ['assistantAt', 'convId', 'id', 'model', 'profileDir', 'startedAt', 'username', 'workspaceKey']);
    assert.deepEqual(rows[1], { __lead__: { id: 'question-1', content: '检查车间单号\n编号 A-102', at: at - 1 } });
    fs.appendFileSync(file, '{"type":"delta","text":"已检查"}\n{"type":"delta"');
    for (let n = 0; n < 2; n++) {
      const next = create();
      const job = Reflect.get(next, 'jobs').get(id);
      assert.ok(job);
      assert.doesNotMatch(job.lines.join('\n'), /__lead__|A-102/);
      const record = conversations.getOne('ws', opts.convId)!;
      assert.deepEqual(record.messages.map(m => m.role), ['user', 'assistant']);
      assert.equal(record.messages[0].content, '检查车间单号\n编号 A-102');
      assert.equal(record.messages[0].id, 'question-1');
      assert.equal(record.messages[0].at, at - 1);
      assert.equal(record.messages[1].at, at);
      assert.equal(record.messages[1].jobId, id);
      assert.match(record.messages[1].content, /^已检查[\s\S]*重启被中断/);
      assert.ok(!conversations.getOne('u', opts.convId));
    }
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
