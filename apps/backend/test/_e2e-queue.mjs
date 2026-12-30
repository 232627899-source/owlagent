// 并行 e2e 门禁的排班（唯一真源·e2e-parallel.mjs 用它发号）：并发档 N 路抢号跑，收工后串行档单路从自己的第一支起跑。
// 为什么单拎出来（2026-09-26 实录）：旧写法「先取号、再看清单空没空」——并发档收工时每一路最后那次取号都白占一个号，
//   串行档接着这个号往下取，排在最前的 N 支整支漏跑、汇总里一个字不露：清单 108 件只跑了 106，
//   浏览器截图 / 点击两支从收编进串行档起一次都没跑过（当天单跑补验 7/0、18/0）。
//   拎出来才能拿假的「跑一件」逐支钉死「每支恰好跑一次」（见 unit/parallel-queue.test.ts）。

/** 没跑到的件在汇总里的说明：按失败算、逐支点名。 */
export const MISSED_TAIL = '一次都没跑到（排班漏跑·不是测试本身红）';

/**
 * 排班：parallel 用 concurrency 路并发跑，全部收工后 serial 单路按顺序跑（时序敏感件在机器安静时收尾）。
 * runItem(item, i, wid) 返回这一件的结果；返回的数组与 [...parallel, ...serial] 逐位对齐。
 * 先看清单空没空再取号——收工那一下不占号；串行档开跑前号码再显式归到它自己的第一支（双保险）。
 * 串行档那一路的 wid 固定是 99（日志里的 [w99]）。
 */
export async function runQueue({ parallel, serial = [], concurrency, runItem }) {
  const items = [...parallel, ...serial];
  const results = new Array(items.length);
  let next = 0;
  const lane = async (end, wid) => {
    while (next < end) {
      const i = next++;
      results[i] = await runItem(items[i], i, wid);
    }
  };
  const lanes = Math.min(Math.max(1, Math.trunc(Number(concurrency)) || 1), parallel.length);
  await Promise.all(Array.from({ length: lanes }, (_, w) => lane(parallel.length, w)));
  next = parallel.length;
  await lane(items.length, 99);
  return results;
}

/** 清单里登记了却没有结果的，按失败补进结果并返回它们的名字（排班毛病再出现也藏不住）。 */
export function markMissed(items, results) {
  const missed = [];
  items.forEach((it, i) => {
    if (results[i]) return;
    results[i] = { file: it.file, ok: false, ms: 0, tail: MISSED_TAIL };
    missed.push(it.file);
  });
  return missed;
}
