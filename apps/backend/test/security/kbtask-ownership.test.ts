// T106 · 「本机文件夹→知识库」长任务跨用户所有权（真跑 manager 层）：停/删全部拒绝且**副作用零发生**。
// 基线漏洞（修复前实锤）：runtimes 与 kbtask-parts 都只按任务 id 键控——
//   · cancel：B 拿 A 的 id 先把 A 正在跑的引擎子进程 kill() 掉，之后才在 store.patch 拿不到而返回 null；
//   · remove：更狠——先杀进程、再 fs.rmSync(kbtask-parts/<id>) 把 A 的全部断点分段删光，最后才返回 false。
// 副作用先于拒绝＝事故。本测试钉死：拒绝发生在任何副作用之前，且本人操作逐字节不变。
// 与 chatlog-ownership.test.ts 同形（chatlog/kbcompile/materials 三族早已如此，kbtask 是最后一处漏网）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbTaskStore } from '../../src/kbtask/store.js';
import { KbTaskManager } from '../../src/kbtask/executor.js';

function newManager(): { mgr: KbTaskManager; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t106-kb-'));
  const store = new KbTaskStore(dir);
  const mgr = new KbTaskManager(store, undefined as never, undefined as never, undefined as never, dir);
  return { mgr, dir };
}

/** 造一个 A 的 running 任务 + 挂一个假运行时（kill 计数——任何越权 cancel 都会在它上面现形）。 */
function seedRunningTask(mgr: KbTaskManager, username: string): { id: string; kills: { n: number } } {
  const task = (mgr as unknown as { store: KbTaskStore }).store.create(username, 'wk-' + username, {
    folder: 'D:/素材/' + username,
    kbTitle: '测试知识库',
  } as never);
  assert.ok(task, '造任务失败');
  const kills = { n: 0 };
  ((mgr as unknown as { runtimes: Map<string, { cancelled: boolean; child?: { kill(): void } }> }).runtimes).set(task.id, {
    cancelled: false,
    child: { kill: () => { kills.n++; } },
  });
  return { id: task.id, kills };
}

/** kbtask-parts/<id>：断点分段目录（续跑靠它）。造两个分段文件，用来验证越权 remove 一个字节都没删掉。 */
function seedParts(dir: string, id: string): string {
  const p = path.join(dir, 'kbtask-parts', id);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'p1.txt'), '第一段提炼结果', 'utf8');
  fs.writeFileSync(path.join(p, 'p2.txt'), '第二段提炼结果', 'utf8');
  return p;
}

test('攻击样本①：B 拿 A 的任务 id 调 cancel → 拒绝，且 A 的引擎进程绝未被杀、状态仍 running', () => {
  const { mgr, dir } = newManager();
  try {
    const { id, kills } = seedRunningTask(mgr, 'alice');
    assert.strictEqual(mgr.get('bob', id), undefined, 'B 本就读不到 A 的任务');
    assert.strictEqual(mgr.cancel('bob', id), null, '越权 cancel 必须拒绝');
    assert.strictEqual(kills.n, 0, '越权 cancel 绝不能杀到他人的进程（副作用先于拒绝＝事故）');
    assert.strictEqual(mgr.get('alice', id)?.status, 'running', 'A 的任务原样在跑');
    const rt = (mgr as unknown as { runtimes: Map<string, { cancelled: boolean }> }).runtimes.get(id);
    assert.strictEqual(rt?.cancelled, false, '受害者运行时的 cancelled 标记也不许被翻');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('攻击样本②：B 删 A 的任务 → 拒绝，且 kbtask-parts/<id> 断点分段一个文件都没少', () => {
  const { mgr, dir } = newManager();
  try {
    const { id, kills } = seedRunningTask(mgr, 'alice');
    const parts = seedParts(dir, id);
    assert.strictEqual(mgr.remove('bob', id), false, '越权 remove 必须拒绝');
    assert.deepStrictEqual(fs.readdirSync(parts).sort(), ['p1.txt', 'p2.txt'], '越权 remove 绝不能删他人的断点分段（续跑从此断档）');
    assert.strictEqual(kills.n, 0, '越权 remove 也不能顺手杀进程');
    assert.ok(mgr.get('alice', id), 'A 的任务记录仍在');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('零回归：本人停/删自己的任务，行为逐字节不变（进程被杀、状态 cancelled、分段目录真删）', () => {
  const { mgr, dir } = newManager();
  try {
    const { id, kills } = seedRunningTask(mgr, 'alice');
    const parts = seedParts(dir, id);
    const t = mgr.cancel('alice', id);
    assert.ok(t, '本人 cancel 成功');
    assert.strictEqual(kills.n, 1, '自己的进程正常被杀');
    assert.strictEqual(mgr.get('alice', id)?.status, 'cancelled');
    assert.strictEqual(mgr.remove('alice', id), true, '本人 remove 成功');
    assert.strictEqual(mgr.get('alice', id), undefined);
    assert.ok(!fs.existsSync(parts), '本人删任务时断点分段目录照旧一起清掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ownerOf 只认真属主（路由统一闸解析属主用·不回内容）', () => {
  const { mgr, dir } = newManager();
  try {
    const { id } = seedRunningTask(mgr, 'alice');
    assert.strictEqual(mgr.ownerOf(id), 'alice');
    assert.strictEqual(mgr.ownerOf('no-such-id'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('路由源码闸：kbtask 的 cancel/delete 都先过 resourceOwner.require 再触达资源', () => {
  const src = fs.readFileSync(new URL('../../src/kbtask/routes.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("resourceType: 'kbtask'"), 'kbtask 必须接进统一属主闸');
  const i = src.indexOf("r.post('/:id/cancel'");
  assert.ok(i > 0, '找不到 cancel 路由');
  const seg = src.slice(i, src.indexOf("r.post('/:id/resume'"));
  assert.ok(seg.indexOf('resourceOwner.require') >= 0 && seg.indexOf('resourceOwner.require') < seg.indexOf('mgr.cancel'), 'cancel 必须先验权再调 mgr.cancel');
  const j = src.indexOf("r.delete('/:id'");
  assert.ok(j > 0, '找不到 delete 路由');
  const seg2 = src.slice(j, j + 900);
  assert.ok(seg2.indexOf('resourceOwner.require') >= 0 && seg2.indexOf('resourceOwner.require') < seg2.indexOf('mgr.remove'), 'delete 必须先验权再调 mgr.remove');
});

test('执行器自洽：chatlog 的 remove 也先验权后 rmSync（路由有统一闸兜着，但别把安全全押在上层）', () => {
  const src = fs.readFileSync(new URL('../../src/chatlog/executor.ts', import.meta.url), 'utf8');
  const i = src.indexOf('remove(username: string, id: string): boolean');
  assert.ok(i > 0, '找不到 chatlog remove');
  const seg = src.slice(i, i + 600);
  // 比的是**真代码**：注释里也写着 rmSync(taskDir(id))，得挑 `fs.rmSync(` 这个实际调用形态。
  assert.ok(seg.includes('this.store.get(username, id)'), 'chatlog remove 必须先验权');
  assert.ok(seg.indexOf('this.store.get(username, id)') < seg.indexOf('fs.rmSync('), 'chatlog remove 必须先验权再删目录');
});
