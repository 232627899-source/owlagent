/**
 * 批量整理知识库：提取引擎中途没了，任务一定要有人收尾（2026-12-23）。原先只在引擎退出后 300 毫秒判一次，那时还有批次在等模型
 * （一批要几十秒，是常态），就什么都不做；等那几批做完，再也没有人来看，任务永远停在「整理中」，点续跑也没反应。
 * 这里用假子进程 + 手里攥着的模型结果，按真实先后顺序跑：① 崩溃时还有批次在飞；② 读取正被压着；③ 中间丢过一行；④ 用户已经中止；
 * ⑤ 正常做完的不受影响；⑥ 出错后续跑，上一趟迟到的批次不盖掉新写的；⑦ 引擎早没了、库里还写着进行中的，点续跑拉得起来。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KbTaskManager } from '../../src/kbtask/executor.js';
import { KbTaskStore, type KbTask } from '../../src/kbtask/store.js';
import { fakeKbEngines, heldModel, sleep, waitFor } from './fixtures/fake-kb-engine.js';

function harness(t: TestContext, conc = 4) {
  const { root, engines, models } = fakeKbEngines(t, conc);
  const store = new KbTaskStore(root);
  const mgr = new KbTaskManager(store, models, undefined as never, undefined as never, root);
  const created = mgr.start('u', 'u', { folder: root, kbTitle: '资料' });
  assert.ok(created);
  const { id } = created;
  return {
    store, mgr, engines, id, holdModel: () => heldModel(mgr, id),
    task: (): KbTask => store.get('u', id)!,
    running: (): boolean => mgr.hasRunningOf('u'),
    parts: (): string[] => {
      const dir = path.join(root, 'kbtask-parts', id);
      return fs.readdirSync(dir).filter((f) => f.startsWith('part_')).sort().map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    },
  };
}

test('提取引擎崩溃时还有批次在等模型 → 等它们都做完再标成可续跑；续跑真的再起一个引擎，从断点接着', async (t) => {
  const { mgr, engines, id, task, running, holdModel } = harness(t);
  const model = holdModel();
  engines[0].say({ type: 'start', total: 9 });
  engines[0].batch(1, 3);
  engines[0].batch(2, 6);
  await waitFor('两批都交给模型', () => model.size === 2);
  engines[0].exit(139); // 读到坏文件崩了，没说「提取完了」
  await sleep(500);
  assert.equal(task().status, 'running', '还有批次在做，不能提前收');
  model.get(1)!('要点一');
  await waitFor('第一批写成分段', () => task().partNo === 1);
  await sleep(50);
  assert.equal(task().status, 'running');
  model.get(2)!('要点二');
  await waitFor('最后一批做完后收尾', () => task().status === 'paused');
  assert.match(String(task().message), /续跑/);
  assert.deepEqual([task().partNo, task().checkpointFiles, running()], [2, 6, false], '做完的都要算数');

  assert.equal(mgr.resume('u', id)?.status, 'running');
  assert.equal(engines.length, 2);
  await waitFor('新引擎收到参数', () => engines[1].input.includes('skip_files'));
  assert.equal((JSON.parse(engines[1].input) as { skip_files: number }).skip_files, 6);
  mgr.cancel('u', id);
});

test('崩溃时读取正被压着、后面还有没读到的批次 → 一批批做完，最后照样收尾', async (t) => {
  const { engines, task, parts, holdModel } = harness(t, 2);
  const model = holdModel();
  for (const seq of [1, 2]) engines[0].batch(seq, seq * 3);
  await waitFor('占满两个名额', () => model.size === 2);
  for (const seq of [3, 4]) engines[0].batch(seq, seq * 3);
  engines[0].exit(139);
  await sleep(400);
  assert.equal(task().status, 'running');
  for (const seq of [1, 2, 3, 4]) {
    await waitFor(`第 ${seq} 批交给模型`, () => model.has(seq));
    model.get(seq)!(`要点${seq}`);
  }
  await waitFor('收尾', () => task().status === 'paused');
  assert.deepEqual(parts(), ['要点1', '要点2', '要点3', '要点4']);
  assert.equal(task().checkpointFiles, 12);
});

test('中间丢过一行 → 后面的批次排不上号，也不能卡住：标成可续跑，断点停在缺口前面', async (t) => {
  const { engines, task, holdModel } = harness(t, 1);
  const model = holdModel();
  engines[0].batch(1, 3);
  await waitFor('第一批', () => model.has(1));
  engines[0].stdout.write('{"type":"batch","seq":2,"te\n');
  engines[0].batch(3, 9);
  engines[0].batch(4, 12);
  engines[0].say({ type: 'done' });
  engines[0].exit(0);
  for (const seq of [1, 3, 4]) {
    await waitFor(`第 ${seq} 批交给模型`, () => model.has(seq));
    model.get(seq)!(`要点${seq}`);
  }
  await waitFor('收尾', () => task().status === 'paused');
  assert.deepEqual([task().partNo, task().checkpointFiles], [1, 3], '缺口后面的没写成分段，断点也不许越过去');
});

test('引擎崩溃后用户先点了中止 → 在飞的批次做完也不把「已中止」改掉', async (t) => {
  const { mgr, engines, id, task, holdModel } = harness(t);
  const model = holdModel();
  engines[0].batch(1, 3);
  await waitFor('交给模型', () => model.size === 1);
  engines[0].exit(139);
  await sleep(400);
  mgr.cancel('u', id);
  model.get(1)!('要点一');
  await sleep(400);
  assert.equal(task().status, 'cancelled');
  assert.match(String(task().message), /已中止/);
});

test('引擎说了「提取完了」再退出，最后一批还在做 → 做完进汇总，不许标成中断', async (t) => {
  const { mgr, engines, id, task, holdModel } = harness(t);
  let reduced = 0;
  Reflect.set(mgr, 'reducePhase', async () => { reduced += 1; });
  const model = holdModel();
  engines[0].batch(1, 3);
  engines[0].say({ type: 'done' });
  await waitFor('交给模型', () => model.size === 1);
  engines[0].exit(0);
  await sleep(400);
  assert.equal(reduced, 0, '还有一批没写完，不能先汇总');
  model.get(1)!('要点一');
  await waitFor('进汇总', () => reduced === 1);
  await sleep(50);
  assert.deepEqual([reduced, task().status], [1, 'running']);
  mgr.cancel('u', id);
});

test('提取报错后用户续跑 → 上一趟迟到的批次不许盖掉新一趟写的分段和断点', async (t) => {
  const { mgr, engines, id, task, parts, holdModel } = harness(t);
  const old = holdModel();
  engines[0].batch(1, 3);
  await waitFor('旧的一趟交给模型', () => old.size === 1);
  engines[0].say({ type: 'error', message: '磁盘读不出' });
  await waitFor('报错', () => task().status === 'error');

  assert.equal(mgr.resume('u', id)?.status, 'running');
  const now = holdModel();
  engines[1].batch(1, 5);
  await waitFor('新的一趟交给模型', () => now.size === 1);
  now.get(1)!('新的要点');
  await waitFor('新的一趟写成分段', () => task().partNo === 1);
  old.get(1)!('旧的要点');
  await sleep(50);
  assert.deepEqual(parts(), ['新的要点']);
  assert.deepEqual([task().status, task().partNo, task().checkpointFiles], ['running', 1, 5]);
  mgr.cancel('u', id);
});

test('引擎早没了、库里还写着进行中 → 点续跑拉得起来；真在跑的不重复起', async (t) => {
  const { store, mgr, engines, id } = harness(t);
  mgr.cancel('u', id);
  store.patch('u', id, { status: 'running' });
  assert.equal(mgr.resume('u', id)?.status, 'running');
  assert.equal(engines.length, 2, '原先这里原样返回，点了没反应');
  mgr.resume('u', id);
  assert.equal(engines.length, 2);
  mgr.cancel('u', id);
});
