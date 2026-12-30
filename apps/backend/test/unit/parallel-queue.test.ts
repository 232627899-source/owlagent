// e2e 并行门禁的排班（2026-09-26 实录）：旧写法「先取号、再看清单空没空」，并发档收工时每一路白占一个号，
//   串行档排在最前的两支（浏览器截图 / 点击）从收编起一次都没跑过、汇总里也不露——清单 108 件只跑了 106。
//   这里拿假的「跑一件」逐支钉死：每支恰好跑一次、串行档在并发档全部收工后单路按登记顺序跑、没跑到的按失败点名。
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQueue, markMissed, MISSED_TAIL, type QueueItem as Item, type QueueResult as Res } from '../_e2e-queue.mjs';

const names = (prefix: string, n: number): Item[] => Array.from({ length: n }, (_, k) => ({ file: `${prefix}-${k}.mjs` }));
const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 跑一遍排班，记下每件跑了几次、在哪一路、什么时候开始/结束（按事件序号计，不看钟表）。 */
async function simulate(parallel: Item[], serial: Item[], concurrency: number) {
  const runs = new Map<string, number>();
  const log: Array<{ file: string; wid: number; start: number; end: number }> = [];
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const results = await runQueue<Item, Res>({
    parallel,
    serial,
    concurrency,
    runItem: async (item, i, wid) => {
      runs.set(item.file, (runs.get(item.file) ?? 0) + 1);
      const start = ++clock;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick((i * 7) % 5); // 长短不一，逼出各路交错收工
      inFlight -= 1;
      log.push({ file: item.file, wid, start, end: ++clock });
      return { file: item.file, ok: true, ms: 1, tail: '' };
    },
  });
  return { results, runs, log, maxInFlight };
}

test('每支恰好跑一次、结果逐位对齐：并发 1~3 路 × 并发档 0~6 支 × 串行档 0~4 支', async () => {
  for (const concurrency of [1, 2, 3]) {
    for (let np = 0; np <= 6; np++) {
      for (let ns = 0; ns <= 4; ns++) {
        const parallel = names('par', np);
        const serial = names('ser', ns);
        const { results, runs } = await simulate(parallel, serial, concurrency);
        const all = [...parallel, ...serial];
        const where = `并发 ${concurrency} 路·并发档 ${np}·串行档 ${ns}`;
        assert.equal(results.length, all.length, `${where}：结果条数要等于清单件数`);
        all.forEach((it, k) => {
          assert.equal(runs.get(it.file), 1, `${where}：${it.file} 必须恰好跑一次`);
          assert.equal(results[k]?.file, it.file, `${where}：第 ${k} 位的结果必须是 ${it.file} 的`);
        });
      }
    }
  }
});

test('9/26 实录复现：2 路并发、并发档 97 支、串行档 11 支——排在串行档最前的截图 / 点击两支照样跑到', async () => {
  const serial = ['e2e-browser-capture.mjs', 'e2e-browser-click.mjs', 'e2e-browser-key.mjs', 'e2e-browser-scroll.mjs', 'e2e-browser-select.mjs',
    'e2e-browser-stealth.mjs', 'e2e-browser-type.mjs', 'e2e-harvest.mjs', 'e2e-videocrawl.test.ts', 'headless-rpa-chaingraph-narrow.mjs',
    'headless-rpa-tour-tplheat.mjs'].map((file) => ({ file }));
  const { runs, results } = await simulate(names('par', 97), serial, 2);
  assert.equal(results.filter(Boolean).length, 108, '108 件一件不少');
  for (const s of serial) assert.equal(runs.get(s.file), 1, `${s.file} 必须跑到且只跑一次`);
});

test('串行档在并发档全部收工后才开跑：单路 [w99]、按登记顺序、一次只跑一支', async () => {
  const parallel = names('par', 5);
  const serial = names('ser', 4);
  const { log } = await simulate(parallel, serial, 2);
  const parEnd = Math.max(...log.filter((e) => e.file.startsWith('par-')).map((e) => e.end));
  const ser = log.filter((e) => e.file.startsWith('ser-')).sort((a, b) => a.start - b.start);
  assert.deepEqual(ser.map((e) => e.file), serial.map((s) => s.file), '串行档按登记顺序跑');
  for (const e of ser) {
    assert.equal(e.wid, 99, `${e.file} 走串行那一路（[w99]）`);
    assert.ok(e.start > parEnd, `${e.file} 必须等并发档全部收工后才开跑`);
  }
  for (let k = 1; k < ser.length; k++) assert.ok(ser[k].start > ser[k - 1].end, '串行档一次只跑一支');
  for (const e of log.filter((x) => x.file.startsWith('par-'))) assert.ok(e.wid === 0 || e.wid === 1, '并发档只用 0、1 两路');
});

test('并发档真的并发：同时在跑的最多就是给的路数，也确实跑满过；路数给坏了按 1 路', async () => {
  assert.equal((await simulate(names('par', 6), [], 2)).maxInFlight, 2, '2 路时同时在跑的是 2 支');
  assert.equal((await simulate(names('par', 6), [], 3)).maxInFlight, 3, '3 路时同时在跑的是 3 支');
  assert.equal((await simulate(names('par', 2), [], 3)).maxInFlight, 2, '件数比路数少时按件数开路');
  for (const bad of [0, -1, Number.NaN]) {
    const { maxInFlight, runs } = await simulate(names('par', 3), names('ser', 1), bad);
    assert.equal(maxInFlight, 1, `路数给成 ${bad} 按 1 路`);
    assert.equal(runs.size, 4, `路数给成 ${bad} 也一支不漏`);
  }
});

test('没跑到的按失败补上并点名，已有的结果一字不动', () => {
  const items = names('x', 4);
  const kept = { file: 'x-1.mjs', ok: true, ms: 9, tail: '原样' };
  const results: Res[] = [];
  results[1] = kept;
  results[3] = { file: 'x-3.mjs', ok: false, ms: 5, tail: '真红' };
  assert.deepEqual(markMissed(items, results), ['x-0.mjs', 'x-2.mjs']);
  assert.deepEqual(results[0], { file: 'x-0.mjs', ok: false, ms: 0, tail: MISSED_TAIL });
  assert.deepEqual(results[2], { file: 'x-2.mjs', ok: false, ms: 0, tail: MISSED_TAIL });
  assert.equal(results[1], kept, '跑过的结果不许被动');
  assert.equal(results[3].tail, '真红', '真红的照旧是真红');
  assert.deepEqual(markMissed(items, results), [], '补过一次就不再有没跑到的');
});
