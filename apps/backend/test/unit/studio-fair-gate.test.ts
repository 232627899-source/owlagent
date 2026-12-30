// 创作台重活过公平名额池（2026-09-16 用户拍板「只给重活排队、交互操作永远立刻跑」）：
//   ① 名额被占满时，创作台的引擎调用在队列里等，不抢机器；② 名额一还就放行；③ 跑完一定归还——哪怕引擎根本起不来。
// 让解释器指到一个不存在的路径，这一跳就会秒回错误：不真起 Python、不碰真引擎，测的正是「排队 + 必还」这件事。
// 名额池是懒建单例、上限只读一次环境变量，所以先设环境变量、再动态装载这两个模块（静态 import 会被提前求值）。
import test from 'node:test';
import assert from 'node:assert/strict';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('创作台重活过公平名额池：名额满了在队里等、放行后照跑、跑完必还（引擎起不来也还）', { timeout: 60_000 }, async () => {
  process.env.OWLAGENT_ENGINE_MAX_CONC = '1';
  process.env.OWLAGENT_PYTHON = 'owlagent-no-such-python-for-test';
  const { acquireEngineSlot, sharedEngineGate } = await import('../../src/core/fair-gate.js');
  const { runEngineStudio } = await import('../../src/core/engine-run.js');
  const { backgroundWorkCount } = await import('../../src/runtime/inflight.js');
  assert.equal(sharedEngineGate().maxConcurrency, 1, '前提：本趟名额池只有一个名额');

  const hold = await acquireEngineSlot('占位');
  let settled = false;
  const run = runEngineStudio('studio-transcode', { srcPath: 'x.mp4', outPath: 'y.mp4' }, { timeoutMs: 3000 }).then((r) => {
    settled = true;
    return r;
  });

  await sleep(400);
  assert.equal(settled, false, '名额被占满：创作台重活在排队等，不抢机器');
  assert.equal(sharedEngineGate().waitingCount, 1, '真的排在队列里（不是自己偷偷跑了）');
  assert.equal(sharedEngineGate().activeCount, 1, '占着的仍是那个占位名额');
  assert.equal(backgroundWorkCount(), 1, '排队的也算在后台跑，换新版不能自动重启');

  hold();
  const out = await run;
  assert.equal(settled, true, '名额一还就放行');
  assert.ok(out.error, '解释器是假的 → 这一跳如实回错（不抛）');
  assert.equal(sharedEngineGate().activeCount, 0, '跑完名额一定归还（引擎起不来也还）');
  assert.equal(backgroundWorkCount(), 0, '跑完就不算了');

  const again = await Promise.race([
    acquireEngineSlot('复核').then((rel) => {
      rel();
      return true;
    }),
    sleep(3000).then(() => false),
  ]);
  assert.equal(again, true, '名额没泄漏：还能立刻再取到（泄漏的话这里会一直等到超时）');
});
