/**
 * 微信资料整理的「自动重连」要真的重连（2026-12-23）：原先看门狗停掉卡死的引擎、把话改成「已自动重连」，却因为库里还写着
 * 「进行中」，谁也没被拉起来，任务永远停在「整理中」，用户点「继续整理」也没反应。这里用假子进程 + 假时钟真跑：
 *  ① 卡死 → 旧引擎退出后真的起一个新的，做完能收尾；② 旧引擎拖着不走，它迟到的事件不许把新的一趟标成「意外中断」；
 *  ③ 自动重连有上限，用完如实报错；手动「继续整理」次数从头算；④ 引擎早没了、库里还写着进行中的，点「继续整理」救得回来。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { MaterialsTaskManager } from '../../src/materials/executor.js';
import { MaterialsTaskStore, type MaterialsTask } from '../../src/materials/store.js';
import { fillDisk } from './fixtures/full-disk.js';

let fakePid = 2_000_100_000; // 真机上不可能有的进程号：停引擎会按进程号查进程树，绝不能碰到真进程

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly pid = ++fakePid;
  exitCode: number | null = null;
  signals = 0;
  constructor() { super(); this.stdin.resume(); }
  kill(): boolean { this.signals += 1; return true; }
  say(event: Record<string, unknown>): void { this.stdout.write(JSON.stringify(event) + '\n'); }
  quit(): void { this.exitCode = 0; this.emit('close', 0, null); }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 时钟是假的，这里按次数等，不看时间。 */
async function waitFor(what: string, ok: () => boolean, ms = 6_000): Promise<void> {
  for (let i = 0; !ok(); i += 1) {
    if (i * 10 > ms) assert.fail('等不到：' + what);
    await sleep(10);
  }
}

function harness(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-materials-'));
  const engines: FakeChild[] = [];
  const realSpawn = cp.spawn;
  Reflect.set(cp, 'spawn', () => { const c = new FakeChild(); engines.push(c); return c; });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  t.after(() => {
    Reflect.set(cp, 'spawn', realSpawn);
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new MaterialsTaskStore(root);
  const mgr = new MaterialsTaskManager(store);
  const created = mgr.start('u', 'u', { dest: path.join(root, '资料') });
  assert.ok(created);
  const { id } = created;
  return {
    store, mgr, engines, id,
    task: (): MaterialsTask => store.get('u', id)!,
    /** 引擎 30 多分钟没有任何动静：看门狗出手。 */
    stall: (): void => t.mock.timers.tick(32 * 60_000),
  };
}

test('引擎卡死 → 等旧引擎退出后真的重开一个，接着做完；旧引擎迟到的 close 不误伤', async (t) => {
  const { engines, task, stall } = harness(t);
  const [old] = engines;
  old.say({ type: 'progress', phase: 'harvest', scanned: 10, collected: 3 });
  await waitFor('进度', () => task().collected === 3);
  stall();
  assert.ok(old.signals > 0, '卡死的引擎要停掉');
  await sleep(200);
  assert.equal(engines.length, 1, '旧引擎还没退出：两个会同时往同一个文件夹里归集');
  old.quit();
  await waitFor('新引擎', () => engines.length === 2, 1_000);
  assert.match(String(task().message), /已自动重连/);
  await sleep(400); // 进程退出后要过 300 毫秒才判「意外中断」
  assert.deepEqual([task().status, task().error, task().collected], ['running', undefined, 3]);
  engines[1].say({ type: 'materials_stats', collected: 5, dest_dir: 'D:/资料' });
  engines[1].say({ type: 'done' });
  await waitFor('做完', () => task().status === 'done');
  assert.equal(task().collected, 5);
});

test('旧引擎到上限还不退 → 照样换新的；它迟到的事件、error、close 都不算数', async (t) => {
  const { engines, task, stall } = harness(t);
  const [old] = engines;
  stall();
  await waitFor('到上限后换新引擎', () => engines.length === 2);
  old.say({ type: 'error', error: '旧引擎迟到的出错' });
  old.say({ type: 'done' });
  await sleep(30);
  old.emit('error', new Error('旧引擎迟到的 error'));
  old.quit();
  await sleep(400);
  assert.deepEqual([task().status, task().error], ['running', undefined], '旧引擎迟到的事件把新的一趟标坏了');
  engines[1].say({ type: 'done' });
  await waitFor('做完', () => task().status === 'done');
  assert.equal(engines.length, 2);
});

test('自动重连最多两次，再卡就如实报错；手动「继续整理」次数从头算', async (t) => {
  const { mgr, engines, id, task, stall } = harness(t);
  for (const nth of [1, 2]) {
    stall();
    engines[nth - 1].quit();
    await waitFor(`第 ${nth} 次重连`, () => engines.length === nth + 1, 1_000);
  }
  stall();
  engines[2].quit();
  await waitFor('如实报错', () => task().status === 'error');
  assert.match(String(task().error), /连续多次连接卡死.*继续整理/);
  assert.equal(engines.length, 3, '次数用完不再重开');

  assert.equal(mgr.resume('u', id, true)?.status, 'running');
  assert.equal(engines.length, 4);
  stall();
  engines[3].quit();
  await waitFor('手动续过之后又能自动重连', () => engines.length === 5, 1_000);
  assert.equal(task().status, 'running');
  mgr.cancel('u', id);
});

test('换引擎的途中用户中止 → 不再重开；引擎早没了、库里还写着进行中 → 点「继续整理」能拉起来，在跑的不重复起', async (t) => {
  const { store, mgr, engines, id, task, stall } = harness(t);
  stall();
  mgr.cancel('u', id);
  engines[0].quit();
  await sleep(400);
  assert.equal(engines.length, 1);
  assert.equal(task().status, 'cancelled');

  store.patch('u', id, { status: 'running' }); // 引擎没了、状态没人改的僵尸任务
  mgr.resume('u', id, true);
  assert.equal(engines.length, 2, '原先这里原样返回，用户点了没反应');
  mgr.resume('u', id, true);
  assert.equal(engines.length, 2, '真在跑的不许再起一份');
  mgr.cancel('u', id);
});

test('整理时磁盘写满：引擎报的进度和「做完了」存不进盘，后台不崩，任务照样收尾', async (t) => {
  const { mgr, engines, task } = harness(t);
  fillDisk(t);
  engines[0].say({ type: 'progress', phase: 'harvest', scanned: 10, collected: 3 });
  engines[0].say({ type: 'done' });
  await waitFor('做完', () => mgr.runningCount() === 0);
  assert.deepEqual([task().status, task().collected], ['done', 3]);
  assert.match(String(task().message), /整理完成.*还没存下来/);
});
