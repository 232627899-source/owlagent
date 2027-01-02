import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { chunkByLines, chunkByLinesDetailed, joinChunkDetails } from '../../src/core/strbits.js';
import { KnowledgeStore, MAX_CONTENT, type KnowledgeEntry } from '../../src/knowledge/store.js';
import { gatewayCreateEntries, gatewayCreateFailureNote } from '../../src/knowledge/gateway.js';
import { normalizeKnowledgeWrite } from '../../src/channels/engine-chat.js';
import { handleKnowledgeEvent } from '../../src/chat/job-tool-events.js';
import { createJobExecutor } from '../../src/jobs/executor.js';
import type { Job } from '../../src/jobs/store.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { generateGatewayReply, type GatewayReplyStores } from '../../src/channels/gateway-reply.js';
import { getLiveSession } from '../../src/channels/progress.js';
import { Vault } from '../../src/core/vault.js';

const KB_MAX = 1_950_000;

class FakeEngineChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(events: Array<Record<string, unknown>>) {
    super();
    setImmediate(() => {
      for (const event of events) this.stdout.write(JSON.stringify(event) + '\n');
      setImmediate(() => this.emit('close', 0, null));
    });
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('close', null, 'SIGTERM'));
    return true;
  }
}

function withStore(fn: (kb: KnowledgeStore, root: string) => Promise<void> | void): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-p121-chunks-'));
  return Promise.resolve(fn(new KnowledgeStore(root), root)).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

function restore(entries: KnowledgeEntry[], batchId: string): string {
  const parts = entries
    .filter((e) => e.chunk?.batchId === batchId)
    .sort((a, b) => a.chunk!.index - b.chunk!.index);
  return joinChunkDetails(parts.map((e) => ({ content: e.content, separatorBefore: e.chunk!.separatorBefore })));
}

function failSecondCreate(kb: KnowledgeStore) {
  const original = kb.create;
  let calls = 0;
  let fail = true;
  kb.create = function (username, input, opts) {
    calls += 1;
    if (fail && calls === 2) return null;
    return original.call(this, username, input, opts);
  };
  return { calls: () => calls, recover: () => { fail = false; } };
}

function modelsAt(root: string): ModelStore {
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('role-a', {
    type: 'openai-compatible',
    name: '测试服务商',
    baseURL: 'https://llm.invalid/v1',
    models: ['test-chat'],
    apiKey: 'TEST-NOT-A-SECRET',
  });
  return models;
}

test('P1-21 明细分块：普通行与超长行相邻、块首尾空白、末尾换行均可逐字还原', () => {
  const samples = [
    '第一行\n第二行\n',
    `  头部空白  \n${'长'.repeat(19)}\n尾部空白  \n\n`,
    '  只有一行且保留首尾空白  ',
  ];
  for (const max of [4, 8, 64]) {
    for (const text of samples) {
      const parts = chunkByLinesDetailed(text, max);
      assert.ok(parts.every((p) => p.content.length <= max), `块内容不能超过 ${max}`);
      assert.equal(joinChunkDetails(parts), text, `max=${max} 必须按 separatorBefore 逐字还原`);
      assert.deepEqual(chunkByLines(text, max), parts.map((p) => p.content), '旧包装仍返回纯内容数组');
    }
  }
  const mixed = chunkByLinesDetailed(`甲\n${'乙'.repeat(17)}\n丙`, 8);
  assert.ok(mixed.some((p, i) => i > 0 && p.separatorBefore === ''), '超长单行硬切边界必须标空分隔符');
  assert.ok(mixed.some((p) => p.separatorBefore === '\n'), '真实换行边界必须标 \\n');
  assert.equal(joinChunkDetails(mixed), `甲\n${'乙'.repeat(17)}\n丙`);
});

test('P1-21 KnowledgeStore.create：trim 只用于空白判断，正文首尾原样保存，wasTruncated 保留', async () => {
  await withStore((kb) => {
    const content = ' \n  正文首尾都要保留  \n ';
    const e = kb.create('alice', { title: '空白边界', content })!;
    assert.equal(e.content, content);
    assert.equal(kb.get('alice', e.id)?.content, content, '写后回读仍须逐字一致');
    assert.equal(kb.create('alice', { title: '纯空白', content: ' \n\t ' }), null);
    assert.equal(e.truncated, undefined);

    const tooLong = 'x'.repeat(MAX_CONTENT + 1);
    const truncated = kb.create('alice', { title: '仍有单条上限', content: tooLong })!;
    assert.equal(truncated.content.length, MAX_CONTENT);
    assert.equal(truncated.truncated, true);
  });
});

test('P1-21 gatewayCreateEntries：1,950,001 字无换行长文分块入库，元数据还原、回读和哨兵全对', async () => {
  await withStore(async (kb) => {
    const text = '龙'.repeat(KB_MAX) + '尾';
    assert.equal(text.length, 1_950_001);
    const result = gatewayCreateEntries(
      { knowledge: kb },
      { account: 'alice', workspaceKey: 'role-a', channel: 'kbtask' },
      { title: '无换行长文', content: text },
      { batchId: 'long-no-newline', maxChars: KB_MAX },
    );
    assert.equal(result.complete, true);
    assert.equal(result.total, 2);
    assert.equal(result.entries.length, 2);
    assert.equal(result.created, 2);
    assert.ok(result.entries.every((e) => e.content.length <= KB_MAX));
    assert.equal(result.entries[0].title, '无换行长文（第 1/2 部分）');
    assert.equal(result.entries[1].title, '无换行长文（第 2/2 部分）');
    const all = kb.list('role-a').entries;
    assert.equal(all.length, 2, '条目数必须与实际创建一致');
    for (const e of result.entries) assert.equal(kb.get('role-a', e.id)?.content, e.content, '每块写后回读一致');
    const restored = restore(all, 'long-no-newline');
    assert.equal(restored, text);
    assert.ok(restored.endsWith('尾'), '末尾哨兵不能丢');
  });
});

test('P1-21 同 batchId 第二块失败可续传：显式 id/supersedes 只落首块，冲突可检且不重复', async () => {
  await withStore(async (kb) => {
    const old = kb.create('role-a', { title: '旧口径', content: '旧正文' })!;
    const explicitId = '11111111-1111-4111-8111-111111111111';
    const originalCreate = kb.create;
    let calls = 0;
    let failSecond = true;
    kb.create = function (username, input, opts) {
      calls += 1;
      if (failSecond && calls === 2) return null;
      return originalCreate.call(this, username, input, opts);
    };
    const scope = { account: 'alice', workspaceKey: 'role-a', channel: 'chatlog' as const };
    const input = { id: explicitId, title: '长文', content: '123456789\n尾  \n', supersedes: old.id, tags: ['测试'] };
    const first = gatewayCreateEntries({ knowledge: kb }, scope, input, { batchId: 'retry-batch', maxChars: 8 });
    assert.equal(first.complete, false);
    assert.equal(first.failedPart, 2);
    assert.equal(first.entries.length, 1);
    assert.equal(first.total, 3);
    assert.equal(first.entries[0].id, explicitId, '显式 id 只给第一部分');
    assert.equal(first.entries[0].supersedes, old.id, 'supersedes 只给第一部分');
    assert.equal(kb.get('role-a', old.id)?.supersededBy, explicitId);

    failSecond = false;
    const second = gatewayCreateEntries({ knowledge: kb }, scope, input, { batchId: 'retry-batch', maxChars: 8 });
    assert.equal(second.complete, true);
    assert.equal(second.entries.length, 3);
    assert.equal(second.created, 2, '续传只补第二、三块');
    assert.equal(calls, 4, '首轮两次尝试（第二块失败）+ 续传只补第二、三块，第一块不能重新 create');
    const ids = second.entries.map((e) => e.id);
    assert.equal(new Set(ids).size, 3);
    assert.ok(second.entries.slice(1).every((e) => e.id !== explicitId && e.supersedes === undefined));
    let stored = kb.list('role-a').entries;
    assert.equal(stored.length, 4, '旧条目 + 三个部分，不能重复第一块');
    assert.equal(restore(stored, 'retry-batch'), input.content);
    for (const e of second.entries) assert.equal(kb.get('role-a', e.id)?.content, e.content);

    const third = gatewayCreateEntries({ knowledge: kb }, scope, input, { batchId: 'retry-batch', maxChars: 8 });
    assert.equal(third.complete, true);
    assert.equal(third.created, 0, '完整重试全部幂等命中');
    assert.deepEqual(third.entries.map((e) => e.id), ids, '稳定 batchId 必须复用稳定部分 ID');
    assert.equal(kb.list('role-a').entries.length, 4);

    const conflict = gatewayCreateEntries(
      { knowledge: kb },
      scope,
      { ...input, content: 'X23456789\n尾  \n' },
      { batchId: 'retry-batch', maxChars: 8 },
    );
    assert.equal(conflict.complete, false);
    assert.equal(conflict.reason, 'conflict');
    assert.equal(kb.list('role-a').entries.length, 4, '冲突不能覆盖或新增');
    stored = kb.list('role-a').entries;
    assert.equal(restore(stored, 'retry-batch'), input.content, '冲突后原批内容不变');
  });
});

test('P1-21 外部通道 knowledge 事件：400,001 字全文保留，不再 400,000 截尾', () => {
  const content = '中'.repeat(400_000) + '哨';
  const write = normalizeKnowledgeWrite({ title: '通道长文', content, tags: ['通道'] })!;
  assert.equal(content.length, 400_001);
  assert.equal(write.content, content);
  assert.equal(write.content.length, 400_001);
  assert.ok(write.content.endsWith('哨'));
});

test('P1-21 无效知识条目明确拒绝且不误导重试', () => withStore((kb) => {
  const input = { title: '空白正文', content: '   ', tags: [] };
  const result = gatewayCreateEntries({ knowledge: kb }, { account: 'u', workspaceKey: 'role-a', channel: 'web' }, input, { batchId: 'invalid-input' });
  assert.equal(result.complete, false);
  assert.equal(result.reason, 'invalid');
  assert.equal(result.created, 0);
  assert.equal(kb.list('role-a').entries.length, 0, '无效输入不能产生空知识条目');
  const note = gatewayCreateFailureNote(input, result);
  assert.match(note, /知识库这条没存成：「空白正文」/);
  assert.doesNotMatch(note, /请重试/, '永久输入错误必须请用户修改，不能谎称重试就能成功');
  const retryNote = gatewayCreateFailureNote(input, { complete: false, entries: [], created: 0, total: 3, failedPart: 2, reason: 'write_failed' });
  assert.match(retryNote, /0\/3 块，第 2 块未完成/, '统一提示必须保留失败块号和真实写入数量');
}));

test('P1-21 三条运行时入口都使用稳定批次并如实返回部分失败', async (t) => {
  await t.test('网页对话 handleKnowledgeEvent：第二块失败后可续传且只补一块', async () => {
    await withStore(async (kb) => {
      const failure = failSecondCreate(kb);
      const content = '龙'.repeat(KB_MAX) + '尾';
      const line = JSON.stringify({ type: 'knowledge', title: '网页长文', content, tags: [] });
      const job = { id: 'web-stable', username: 'alice', workspaceKey: 'role-a' };
      const emitted: string[] = [];
      const emit = (json: string) => { emitted.push(json); };
      assert.equal(handleKnowledgeEvent(line, job, kb, undefined, emit), true);
      assert.equal(kb.list('role-a').entries.length, 1, '第二块失败时只保留真实写成的首块');
      assert.match(emitted.join('\n'), /1\/2 块，第 2 块未完成/, '网页对话必须如实报出失败块号');

      failure.recover();
      assert.equal(handleKnowledgeEvent(line, job, kb, undefined, emit), true);
      assert.equal(failure.calls(), 3, '两轮共三次 create：重试只补第二块');
      const entries = kb.list('role-a').entries;
      assert.equal(entries.length, 2, '首块不得重复写入');
      assert.equal(restore(entries, entries[0].chunk!.batchId), content);
      assert.equal(emitted.length, 1, '恢复完整后不得再报部分失败');
    });
  });

  await t.test('定时任务 createJobExecutor：稳定 job id 让同轮写入幂等续传', async () => {
    await withStore(async (kb, root) => {
      const failure = failSecondCreate(kb);
      const content = '龙'.repeat(KB_MAX) + '尾';
      const result = {
        summary: '简报完成',
        fullText: '简报完成',
        knowledgeWrites: [{ title: '定时长文', content, tags: [] }],
      };
      const exec = createJobExecutor(modelsAt(root), new MemoryStore(root), {
        knowledge: kb,
        runEngine: async () => result,
      });
      const job: Job = {
        id: 'job-stable', name: '每日简报', schedule: '', prompt: '整理行业简报',
        enabled: true, createdAt: 1, updatedAt: 1, runCount: 0, history: [],
      };
      const first = await exec('role-a', job, undefined);
      assert.equal(first.error, undefined, first.error);
      assert.match(first.summary || '', /1\/2 块，第 2 块未完成/, '定时任务运行记录必须如实带失败块号');
      assert.equal(kb.list('role-a').entries.length, 1);

      failure.recover();
      const second = await exec('role-a', job, undefined);
      assert.equal(second.error, undefined, second.error);
      assert.doesNotMatch(second.summary || '', /没有完整存好/);
      assert.equal(failure.calls(), 3, '同一个 job id 重跑只补缺失的第二块');
      const entries = kb.list('role-a').entries;
      assert.equal(entries.length, 2);
      assert.equal(restore(entries, entries[0].chunk!.batchId), content);
    });
  });

  await t.test('外部通道完整事件链：直播报出部分失败，重试不重复首块或后续小条', async () => {
    await withStore(async (kb, root) => {
      const failure = failSecondCreate(kb);
      const content = '龙'.repeat(KB_MAX) + '尾';
      const events = [
        { type: 'knowledge', title: '通道长文', content, tags: [] },
        { type: 'knowledge', title: '通道附条', content: '后续小条', tags: [] },
        { type: 'delta', text: '完成' },
        { type: 'done' },
      ];
      const realSpawn = cp.spawn;
      Reflect.set(cp, 'spawn', () => new FakeEngineChild(events));
      syncBuiltinESMExports();
      const previousAppData = process.env.OWLAGENT_APP_DATA;
      process.env.OWLAGENT_APP_DATA = root;
      const stores: GatewayReplyStores = {
        modelStore: modelsAt(root),
        memory: new MemoryStore(root),
        knowledge: kb,
        personas: new PersonaStore(root),
        messages: new ChannelMessagesStore(root),
      };
      let failureNote = '';
      const originalCreate = kb.create;
      kb.create = function (username, input, opts) {
        if (failure.calls() === 2) {
          failureNote = getLiveSession('role-a', 'channel-kb').statuses?.join('\n') || '';
        }
        return originalCreate.call(this, username, input, opts);
      };
      try {
        const first = await generateGatewayReply(stores, 'role-a', 'channel-kb', '保存资料', '场景');
        assert.equal(first.error, undefined, first.error);
        assert.match(failureNote, /1\/2 块，第 2 块未完成/, '通道直播状态必须如实报出失败块号');
        assert.equal(kb.list('role-a').entries.length, 2, '首块与后续独立小条真实落库，失败块不落');

        failure.recover();
        const second = await generateGatewayReply(stores, 'role-a', 'channel-kb', '保存资料', '场景');
        assert.equal(second.error, undefined, second.error);
        assert.equal(failure.calls(), 4, '通道重试只补长文第二块，首块和小条均幂等');
        const entries = kb.list('role-a').entries;
        assert.equal(entries.length, 3);
        assert.equal(entries.filter((entry) => entry.title === '通道附条').length, 1);
        const firstLong = entries.find((entry) => entry.title.startsWith('通道长文'));
        assert.ok(firstLong?.chunk?.batchId, '长文必须带稳定批次标识');
        assert.equal(restore(entries, firstLong.chunk!.batchId), content);
      } finally {
        Reflect.set(cp, 'spawn', realSpawn);
        syncBuiltinESMExports();
        if (previousAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
        else process.env.OWLAGENT_APP_DATA = previousAppData;
      }
    });
  });
});
