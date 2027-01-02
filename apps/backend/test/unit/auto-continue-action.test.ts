/* 2026-10-21（目标：任务没做完就停）：服务端自动续跑的**动作**也要验——不只验纯判定。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';

function withTmp(run: (tmp: string) => Promise<void> | void) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-autocont-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  return Promise.resolve()
    .then(() => run(tmp))
    .finally(() => {
      if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
      else process.env.OWLAGENT_APP_DATA = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    });
}

test('计划还有未完成步骤 → 收尾前自动续跑：不发 end、重开引擎、轮次 +1', async () => {
  await withTmp(async () => {
    const mgr = new ChatJobManager(new MemoryStore(process.env.OWLAGENT_APP_DATA as string));
    const emitted: unknown[] = [];
    let spawned = 0;
    let spawnOptsSeen: unknown = null;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line)),
      journalWrite: () => undefined,
      spawnEngine: (_j: ChatJob, opts: unknown) => { spawned += 1; spawnOptsSeen = opts; },
    });
    const job = {
      id: 'job-auto-1', username: 'u', workspaceKey: 'u', convId: 'conv-1', kind: 'chat',
      lines: [JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'pending' }, { status: 'unchecked' }] })],
      subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [{ role: 'user', content: '把 40 张图做完' }] } },
    } as unknown as ChatJob;
    const cont = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue(job);
    assert.equal(cont, true, '这一轮不该收尾，应该续跑');
    assert.equal(job.autoTurns, 1, '轮次记 1');
    assert.ok(emitted.some((e) => String((e as { type?: string }).type) === 'status'), '要给用户一条「自动接着做」的状态');
    assert.ok(!emitted.some((e) => String((e as { type?: string }).type) === 'end'), '续跑时绝不能发 end（发了前端就关气泡）');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(spawned, 1, '到点重开一次引擎');
    const msgs = (spawnOptsSeen as { payload: { messages: Array<{ role: string; content: string }> } }).payload.messages;
    assert.equal(msgs.length, 2, '原历史 + 续跑指令');
    assert.equal(msgs[1].role, 'user');
    assert.ok(msgs[1].content.includes('自动续跑'), '续跑指令写明是系统续跑');
  });
});

test('计划做完了 / 用户停了 / 已到 3 轮 → 不续跑（正常收尾）', async () => {
  await withTmp(async () => {
    const mgr = new ChatJobManager(new MemoryStore(process.env.OWLAGENT_APP_DATA as string));
    Object.assign(mgr, { emit: () => undefined, journalWrite: () => undefined, spawnEngine: () => { throw new Error('不该重开引擎'); } });
    const { mk, fn } = continuationProbe(mgr);
    const donePlan = [JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'done' }] })];
    assert.equal(fn(mk(donePlan)), false, '计划做完 → 不续');
    const open = [JSON.stringify({ type: 'coding_plan', steps: [{ status: 'doing' }] })];
    assert.equal(fn(mk(open, { cancelled: true })), false, '用户停止 → 不续');
    assert.equal(fn(mk(open, { autoTurns: 3 })), false, '到上限 → 不续');
  });
});

function continuationProbe(mgr: ChatJobManager) {
  const mk = (lines: string[], extra: Partial<ChatJob> = {}) => ({
    id: 'j', username: 'u', workspaceKey: 'u', convId: 'c', kind: 'chat', lines, subs: new Set(), done: false,
    spawnOpts: { payload: { messages: [] } }, ...extra,
  } as unknown as ChatJob);
  const fn = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue.bind(mgr);
  return { mk, fn };
}

test('本轮已完成或清空的计划优先于会话内的旧计划，不能额外调用模型', async () => {
  await withTmp(tmp => {
    const mgr = new ChatJobManager(new MemoryStore(tmp));
    let read = 0;
    Object.assign(mgr, {
      conversations: { getOne() { read++; return { messages: [{ role: 'assistant', codingPlan: [{ status: 'doing' }] }] }; } },
      emit() {}, journalWrite() {}, spawnEngine() { assert.fail('结束后不能再次生成'); },
    });
    const { mk, fn } = continuationProbe(mgr);
    for (const steps of [[{ status: 'done' }], []]) {
      const job = mk([JSON.stringify({ type: 'coding_plan', steps })], { convId: 'c' + steps.length });
      const retry = fn(job);
      job.cancelled = true;
      assert.equal(retry, false);
    }
    assert.equal(read, 0);
  });
});
