// RWR-S01 · 聊天记录整理任务跨用户所有权（真跑 manager 层）：读/停/删/导 全部拒绝且**副作用零发生**。
// 基线漏洞（修复前实锤，文档卡预言）：cancel 先按 id 杀 runtimes 里的进程、后查属主——
// 用户 B 拿 A 的任务 id 能把 A 正在跑的引擎杀掉，然后才 404。本测试钉死：拒绝发生在任何副作用之前。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatlogTaskStore } from '../../src/chatlog/store.js';
import { ChatlogTaskManager } from '../../src/chatlog/executor.js';

function newManager(): { mgr: ChatlogTaskManager; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-s01-'));
  const store = new ChatlogTaskStore(dir);
  const mgr = new ChatlogTaskManager(store, undefined as never, undefined as never, undefined as never, dir, undefined as never);
  return { mgr, dir };
}

/** 造一个 A 的 running 任务 + 挂一个假运行时（kill 计数——任何越权 cancel 都会在它上面现形）。 */
function seedRunningTask(mgr: ChatlogTaskManager, username: string): { id: string; kills: { n: number } } {
  const task = (mgr as unknown as { store: ChatlogTaskStore }).store.create(username, 'wk-' + username, 'p-' + username, {
    platform: 'wechat',
    scope: 'all',
    baseTitle: '测试档案',
  } as never);
  assert.ok(task, '造任务失败');
  const kills = { n: 0 };
  ((mgr as unknown as { runtimes: Map<string, { cancelled: boolean; child?: { kill(): void } }> }).runtimes).set(task.id, {
    cancelled: false,
    child: { kill: () => { kills.n++; } },
  });
  return { id: task.id, kills };
}

test('跨用户四类动作全部拒绝、且不产生任何副作用（杀进程/删记录/导入都没发生）', async () => {
  const { mgr, dir } = newManager();
  try {
    const { id, kills } = seedRunningTask(mgr, 'alice');

    // ①读：B 读不到 A 的任务
    assert.strictEqual(mgr.get('bob', id), undefined);

    // ②停：B 拿 A 的任务 id cancel → 拒绝（null）且 **A 的引擎进程绝未被杀**（修复前会被杀）
    assert.strictEqual(mgr.cancel('bob', id), null);
    assert.strictEqual(kills.n, 0, '越权 cancel 绝不能杀到他人的进程（副作用先于拒绝＝事故）');
    assert.strictEqual(mgr.get('alice', id)?.status, 'running', 'A 的任务原样在跑');

    // ③删：B 删不掉 A 的记录
    assert.strictEqual(mgr.remove('bob', id), false);
    assert.ok(mgr.get('alice', id), 'A 的任务仍在');

    // ④导入：B 导不进（也读不到归档）
    const imp = await mgr.importToKb('bob', id);
    assert.strictEqual(imp.ok, false);

    // ⑤属主解析（路由统一闸用）：ownerOf 只认 A
    assert.strictEqual(mgr.ownerOf(id), 'alice');
    assert.strictEqual(mgr.ownerOf('no-such-id'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一用户行为照旧：自己停自己的 → 进程被杀、状态 cancelled；自己删 → 真删', () => {
  const { mgr, dir } = newManager();
  try {
    const { id, kills } = seedRunningTask(mgr, 'alice');
    const t = mgr.cancel('alice', id);
    assert.ok(t, '本人 cancel 成功');
    assert.strictEqual(kills.n, 1, '自己的进程正常被杀');
    assert.strictEqual(mgr.get('alice', id)?.status, 'cancelled');
    assert.strictEqual(mgr.remove('alice', id), true);
    assert.strictEqual(mgr.get('alice', id), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('路由源码闸：chatlog 四条 :id 路由全部先过 resourceOwner.require（统一拒绝·拒绝已审计）', () => {
  const src = fs.readFileSync(new URL('../../src/chatlog/routes.ts', import.meta.url), 'utf8');
  const uses = (src.match(/resourceOwner\.require\(/g) || []).length;
  assert.ok(uses >= 4, `四条 :id 路由（读/停/导/删）都要过闸，实际 ${uses} 处`);
  for (const frag of ["action: 'read'", "action: 'stop'", "action: 'import'", "action: 'delete'"]) {
    assert.ok(src.includes(frag), `缺少 ${frag}`);
  }
  // 先闸后动作：每条路由里 require 必须出现在 mgr.* 动作之前（抽查 cancel 路由顺序）
  const cancelIdx = src.indexOf("r.post('/:id/cancel'");
  const seg = src.slice(cancelIdx, src.indexOf("r.post('/:id/import'"));
  assert.ok(seg.indexOf('resourceOwner.require') < seg.indexOf('mgr.cancel'), 'cancel 必须先验权再调 mgr.cancel');
});

test('chat 停止入口同闸：/jobs/:id/cancel 先 resourceOwner 后 jobs.cancel（jobs 内部仍双保险）', () => {
  const src = fs.readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  const i = src.indexOf("r.post('/jobs/:id/cancel'");
  const seg = src.slice(i, i + 900);
  assert.ok(seg.includes('resourceOwner.require'), '停止入口必须过统一闸');
  assert.ok(seg.indexOf('resourceOwner.require') < seg.indexOf('jobs.cancel('), '先验权后动作');
  const jobsSrc = fs.readFileSync(new URL('../../src/chat/jobs.ts', import.meta.url), 'utf8');
  assert.ok(jobsSrc.includes('ownerOf(jobId'), 'jobs 暴露 ownerOf 供统一闸解析属主');
  assert.ok(jobsSrc.includes("job.username !== username"), 'jobs.cancel 内部所有权双保险仍在');
});
