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
      engineDir: 'engine', py: 'python', childEnv: {},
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
