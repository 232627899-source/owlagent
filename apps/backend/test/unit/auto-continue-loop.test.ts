/* 2026-10-21（目标：任务没做完就停）：**整条收尾回路**的行为验证——续跑 → 做完 → 真正收尾。
   不 spawn 真引擎：把 spawnEngine 换成替身，喂事件流模拟两轮；验的是「什么时候不该发 end、什么时候必须发」。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';

async function withMgr(run: (mgr: ChatJobManager) => Promise<void> | void) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-autoloop-'));
  const prev = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp;
  try {
    await run(new ChatJobManager(new MemoryStore(tmp)));
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const openPlan = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'pending' }] });
const donePlan = JSON.stringify({ type: 'coding_plan', steps: [{ status: 'done' }, { status: 'done' }] });

test('收尾回路：计划没做完 → 不发 end、到点重开；下一轮做完 → 发 end 并真正收尾', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const job = {
      id: 'loop-1', username: 'u', workspaceKey: 'u', convId: 'c1', kind: 'chat',
      lines: [{ type: 'delta', text: '先做第一批' } as unknown as string].map((x) => (typeof x === 'string' ? x : JSON.stringify(x))),
      subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [{ role: 'user', content: '把 40 张图做完' }] } },
    } as unknown as ChatJob;
    job.lines.push(openPlan);
    const finalize = (mgr as unknown as { finalizeWithWechat(j: ChatJob): Promise<void> }).finalizeWithWechat.bind(mgr);

    await finalize(job);
    assert.ok(!emitted.some((e) => e.type === 'end'), '第一轮收尾绝不能发 end（发了前端就关气泡）');
    assert.ok(!job.done, '作业还没结束');
    assert.ok(emitted.some((e) => e.type === 'status'), '要告诉用户「自动接着做」');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(spawned, 1, '到点重开一次引擎');
    assert.equal(job.autoTurns, 1);

    // 第二轮：计划全部完成 → 正常收尾
    job.lines.push(JSON.stringify({ type: 'delta', text: '40 张全部做完' }));
    job.lines.push(donePlan);
    await finalize(job);
    assert.ok(emitted.some((e) => e.type === 'end'), '做完这轮必须发 end');
    assert.equal(job.done, true, '真正收尾');
    assert.equal(spawned, 1, '不再重开');
  });
});

test('回退读会话计划只做一次：同一对话的后续轮不再被「僵尸计划」拖着续跑（2026-10-21）', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    const convId = 'c-zombie';
    // 会话里留着一份「未完成」的计划（旧话题遗留）——用替身喂给 manager（真 store 是私有的，也不该为此公开）
    const convFixture = { id: convId, title: 't', updatedAt: 1, messages: [
      { role: 'user', content: '旧任务' },
      { role: 'assistant', content: '挂了计划', codingPlan: [{ text: '第一步', status: 'pending' }] },
    ] };
    const reads: string[][] = [];
    Object.assign(mgr, { conversations: { getOne: (workspace: string, id: string) => {
      reads.push([workspace, id]);
      return workspace === 'u' && id === convId ? convFixture : undefined;
    } } });
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const mk = (id: string) => ({
      id, username: 'u', workspaceKey: 'u', convId, kind: 'chat',
      lines: [JSON.stringify({ type: 'delta', text: '收到' })], subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [{ role: 'user', content: '聊点别的' }] } },
    } as unknown as ChatJob);
    const fn = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue.bind(mgr);
    // 第一次：新作业第一轮 → 允许回退，按会话里的计划续跑
    assert.equal(fn(mk('z1')), true, '第一次应回退到会话计划并续跑');
    await new Promise((r) => setTimeout(r, 700));
    // 第二次：换了个新作业（用户又说了一句无关的话）→ 同一对话不再回退
    assert.equal(fn(mk('z2')), false, '同一对话第二次不应再被僵尸计划拖着跑');
    assert.equal(spawned, 1, '只重开过一次');
    assert.deepEqual(reads, [['u', convId]], '只回读当前工作区的这一条对话一次');
  });
});

test('引擎卡死但计划没做完 → 带上计划重开（占用续跑预算），不再是「报错收尾」', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const job = {
      id: 'stall-1', username: 'u', workspaceKey: 'u', convId: 'c-stall', kind: 'chat',
      lines: [openPlan], subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [{ role: 'user', content: '把这两步做完' }] } },
    } as unknown as ChatJob;
    const child = { kill: () => undefined } as unknown as import('node:child_process').ChildProcess;
    job.child = child;
    (mgr as unknown as { onEngineNoProgress(j: ChatJob, c: unknown): void }).onEngineNoProgress(job, child);
    assert.equal(job.autoTurns, 1, '占用一轮续跑预算');
    assert.ok(
      emitted.some((e) => e.type === 'status' && String(e.text).includes('没有进展')),
      '要告诉用户「卡住了、已重开」',
    );
    assert.ok(!emitted.some((e) => e.type === 'error'), '不该直接报错收尾');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(spawned, 1, '到点重开一次引擎');
  });
});

test('决策之后、重开之前用户点了停止 → 绝不重开（600ms 窗口也不能漏）', async () => {
  await withMgr(async (mgr) => {
    let spawned = 0;
    Object.assign(mgr, { emit: () => undefined, journalWrite: () => undefined, spawnEngine: () => { spawned += 1; } });
    const job = {
      id: 'race-1', username: 'u', workspaceKey: 'u', convId: 'c-race', kind: 'chat',
      lines: [openPlan], subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [{ role: 'user', content: '做完它' }] } },
    } as unknown as ChatJob;
    const cont = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue(job);
    assert.equal(cont, true, '先做出续跑决定');
    job.cancelled = true; // 这 600ms 里用户点了停止
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(spawned, 0, '停止之后绝不重开引擎');
  });
});

test('续过一轮却零工具调用 → 不再续（不陪着说「收到」烧预算）', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const job = {
      id: 'idle-1', username: 'u', workspaceKey: 'u', convId: 'c8', kind: 'chat',
      lines: [openPlan, JSON.stringify({ type: 'delta', text: '收到' })],
      subs: new Set(), done: false, autoTurns: 1, roundMark: 1,
      spawnOpts: { payload: { messages: [] } },
    } as unknown as ChatJob;
    const cont = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue(job);
    assert.equal(cont, false, '这一轮没干活就不该再续');
    assert.ok(
      emitted.some((e) => e.type === 'status' && String(e.text).includes('没有实际进展')),
      '空转也要说明白',
    );
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(spawned, 0, '不重开');
  });
});

test('引擎崩了但计划没做完 → 续跑接管（不急着报错收尾）', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const job = {
      id: 'crash-1', username: 'u', workspaceKey: 'u', convId: 'c9', kind: 'chat',
      lines: [openPlan], subs: new Set(), done: false,
      spawnOpts: { payload: { messages: [] } },
    } as unknown as ChatJob;
    const cont = (mgr as unknown as { maybeAutoContinue(j: ChatJob): boolean }).maybeAutoContinue(job);
    assert.equal(cont, true, '崩了但计划没做完 → 应该续跑');
    assert.ok(!emitted.some((e) => e.type === 'error'), '续跑接管时不该先甩一条报错');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(spawned, 1, '重开一次引擎接着做');
  });
});

test('轮次到顶 / 用户停止 / 报错 → 直接收尾（不再续，也不吞掉收尾）', async () => {
  await withMgr(async (mgr) => {
    const emitted: Array<Record<string, unknown>> = [];
    let spawned = 0;
    Object.assign(mgr, {
      emit: (_j: ChatJob, line: string) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      journalWrite: () => undefined,
      spawnEngine: () => { spawned += 1; },
    });
    const mk = (extra: Record<string, unknown>) => {
      const j = {
        id: 'loop-2', username: 'u', workspaceKey: 'u', convId: 'c2', kind: 'chat',
        lines: [openPlan], subs: new Set(), done: false,
        spawnOpts: { payload: { messages: [] } }, ...extra,
      } as unknown as ChatJob;
      return j;
    };
    const finalize = (mgr as unknown as { finalizeWithWechat(j: ChatJob): Promise<void> }).finalizeWithWechat.bind(mgr);
    const exhausted = mk({ autoTurns: 3 });
    await finalize(exhausted);
    assert.ok(emitted.some((e) => e.type === 'end'), '到上限要正常收尾');
    assert.equal(spawned, 0, '到上限不重开');
    assert.ok(
      emitted.some((e) => e.type === 'status' && String(e.text).includes('上限')),
      '到上限要说明白（不能默默停住）',
    );
    const stopped = mk({ cancelled: true, id: 'loop-3' });
    await finalize(stopped);
    assert.equal(spawned, 0, '用户停止绝不自动续');
  });
});