#!/usr/bin/env node
// C26（2026-09-06）· 引擎「条件跳过」棘轮的判据（纯函数，好单测）。
//
// 为什么要有这道闸：unittest 的尾行 `OK (skipped=N)` 里那个 N，在收口前的文本解析下**一条都没被扣**
// （老口径只累加 failures 与 errors），也没被报出来。于是一批用例悄悄变成跳过，控制台照样打 OK，
// 「引擎 N/N」照样满分。跳过是合理的工程手段，但它必须**看得见、且只许变少**。
//
// 判据放在这里而不是写在运行器里：运行器顶层就干活、还会 process.exit，谁 import 谁就跟着跑一趟全量。
// 判据独立出来才测得动——夹具喂进去几组数，直接看它红不红。

// 2026-09-07 返工：判据从「只比条数」改成**比 id 集合**。
//   复核实测：judgeSkips({skipped:1, detail:[{id:'tests.test_net…test_proxy_allowlist'}]},
//   {skipped:1, skippedIds:['test_capability_policy…test_symlink_escape_caught_by_realpath']})
//   返回 {"status":"ok","fresh":[]} —— 「修好一条 + 新跳一条」条数不变就是绿，而且一个字都不打印，
//   连那条被换掉的安全用例叫什么都看不见。基线里 skippedIds 本来就存着，只是从没被读过。
//   现在的判据是集合包含：**这一趟跳过的每个 id 都必须已经在基线里**；不在的逐条点名。
//   条数那条判据留着（它挡得住「基线没记 id 的老账」这种情形），两条一起看。

/**
 * 拿这一趟的跳过情况与基线比。
 * @param {{skipped: number|null, detail?: Array<{id:string, reason:string}>}} current
 *        skipped 为 null ＝ 这趟**没量到**跳过数（与「量到 0」是两回事）。
 *        detail ＝ 这一趟真跳过的那几条（机器口才有；文本回落解析拿不到明细）。
 * @param {{skipped?: number, skippedIds?: string[]}|null} baseline 基线（没有就传 null）。
 * @returns {{status:'ok'|'grew'|'unmeasured'|'no-baseline', message:string,
 *           fresh: Array<{id:string,reason:string}>, idsCompared: boolean}}
 *          status 只描述事实，退不退非 0 由调用处决定（只有 'grew' 该判红）。
 *          idsCompared ＝ 这一趟到底有没有比过 id（false 时只比了条数，调用处要如实说出来）。
 */
export function judgeSkips(current, baseline) {
  const detail = Array.isArray(current && current.detail) ? current.detail : [];
  if (!current || current.skipped === null || current.skipped === undefined) {
    return {
      status: 'unmeasured',
      message: '跳过数未量到，本趟不与基线比对（未验——既不冒充通过，也不判红）',
      fresh: [],
      idsCompared: false,
    };
  }
  if (!baseline || typeof baseline.skipped !== 'number') {
    return {
      status: 'no-baseline',
      message: `条件跳过 ${current.skipped} 条（还没有基线——先跑一次 --write-skip-baseline 立账）`,
      fresh: detail,
      idsCompared: false,
    };
  }
  // id 能不能比，取决于两边都拿得到 id：基线里记了 skippedIds，且这一趟量到了明细。
  // 任一边缺就**只比条数**，并在 message 里说清「这趟没比 id」——不许拿「没比」冒充「比过了」。
  const known = Array.isArray(baseline.skippedIds) ? new Set(baseline.skippedIds) : null;
  const idsCompared = !!known && (detail.length > 0 || current.skipped === 0);
  const fresh = known ? detail.filter((d) => d && !known.has(d.id)) : [];
  const idNote = idsCompared ? '' : (known
    ? '（本趟没拿到跳过明细，只比了条数——文本回落解析给不出 id）'
    : '（基线里没记 skippedIds，只比了条数——跑一次 --write-skip-baseline 就能把 id 一起立进账）');

  if (current.skipped > baseline.skipped) {
    return {
      status: 'grew',
      message: `条件跳过 ${current.skipped} 条 > 基线 ${baseline.skipped} 条（只许降不许涨）`
        + '——悄悄少跑一批用例，而尾行照样是 OK。',
      fresh,
      idsCompared,
    };
  }
  if (fresh.length) {
    // 条数没涨、身份换了：修好一条老的、又新跳一条别的。总数看着一样，跑的却不是同一批用例。
    return {
      status: 'grew',
      message: `条件跳过 ${current.skipped} 条（≤ 基线 ${baseline.skipped} 条），但其中 ${fresh.length} 条不在基线名单里`
        + '——总数没涨不代表跳的是同一批：修好一条、又新跳一条，条数一样，少跑的却是另一批用例。',
      fresh,
      idsCompared,
    };
  }
  return {
    status: 'ok',
    message: `条件跳过 ${current.skipped} 条 ≤ 基线 ${baseline.skipped} 条${idsCompared ? '，且都在基线名单里' : idNote}`,
    fresh: [],
    idsCompared,
  };
}
