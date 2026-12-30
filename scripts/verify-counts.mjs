#!/usr/bin/env node
/**
 * T92 · verify 报告里 `counts` 三段的读取规则（判据是纯函数，IO 在下面那一支里）。
 *
 * 为什么单独一份而不是塞在 verify.mjs 里：verify.mjs 一 import 就开始跑各关，测试没法直接调它的内部函数。
 * 判据被这样藏起来的下场，2026-09-07 复核已经量到了：那条「绝不拿上一次的数字顶上」的断言
 * 跑在一个隔离空壳根上，那儿**压根不存在**陈旧计数文件——分母选错，把 verify.mjs 里防陈旧的那一行
 * 整条删掉，它照样全绿。判据搬到这里之后，测试是拿一份 2020 年的计数直接喂 judgeCounts 的。
 *
 * 两条判据（都只看数据本身，不看文件名、不看谁写的）：
 *   · **新鲜**：generatedAt 必须不早于本次 verify 的开跑时刻。早于＝上一趟留下的，一律当「这一档没跑这个面」；
 *     缺 generatedAt 或解析不出时间的，同样当没跑（宁可留白也不报可能是假的数）。
 *   · **完整**：pass/total 必须都是数字。带 `partial: true` 的计数**照样收进报告**（数据只增不减），
 *     但那面 partial 会被原样带上，钩子对账时按「那一趟没跑完」处理，不当完整结果比。
 */

/**
 * 判一份计数文件能不能当本次结果用。
 * @param {any} json 计数文件解析出来的对象（不是对象/解析失败就传 null）
 * @param {number} startedAtMs 本次 verify 的开跑时刻
 * @returns {{ value: object|null, why: string }} value 为 null 时 why 说明是为什么留白
 */
export function judgeCounts(json, startedAtMs) {
  if (!json || typeof json !== 'object') return { value: null, why: 'unreadable' };
  if (typeof json.pass !== 'number' || typeof json.total !== 'number') return { value: null, why: 'no-numbers' };
  const t = Date.parse(String(json.generatedAt || ''));
  if (!Number.isFinite(t)) return { value: null, why: 'no-timestamp' };
  if (t < startedAtMs) return { value: null, why: 'stale' };
  return { value: json, why: json.partial === true ? 'partial' : 'fresh' };
}

export const SKIP_MARKER_RE = /^\[startup-check\] SKIP：|\[verify-skip\](?:\s|$)/m;

/** 汇总各检查项状态：任何失败即 failed；否则有未验项即 unverified；全部通过才是 passed。 */
export function verificationStatus(suites) {
  if (suites.some((s) => s.status === 'failed')) return 'failed';
  if (suites.some((s) => s.status === 'skipped')) return 'unverified';
  return 'passed';
}

/** why → 给人看的一句话（报告落盘时打在控制台上）。 */
export const COUNTS_WHY_TEXT = {
  unreadable: '读不到或不是合法 json',
  'no-numbers': '里面没有 pass/total 两个数',
  'no-timestamp': '没有能解析的 generatedAt',
  stale: '是本次开跑**之前**生成的（上一趟留下的），按「这一档没跑这个面」处理',
  partial: '标着 partial＝那一趟没跑完，数字照收但别当完整结果',
  fresh: '',
};

/**
 * 读三份计数（IO 这一层）。读不到/不新鲜就填 null——如实留白，绝不因此改 verify 的结论。
 * @param {(face:string)=>string} fileOf 面 → 计数文件路径
 * @param {string[]} faces
 * @param {number} startedAtMs
 * @param {{readFileSync:Function}} fsMod
 * @returns {{ counts: object, notes: string[] }}
 */
export function readCountsFiles(fileOf, faces, startedAtMs, fsMod) {
  const counts = {};
  const notes = [];
  for (const face of faces) {
    let json = null;
    try { json = JSON.parse(fsMod.readFileSync(fileOf(face), 'utf8')); } catch { json = null; }
    const { value, why } = judgeCounts(json, startedAtMs);
    counts[face] = value;
    // 'unreadable' 是最常见的一档（这一档压根没跑那个面），不值得每次都刷一行。
    if (why !== 'fresh' && why !== 'unreadable') notes.push(`${face} 计数留白/存疑：${COUNTS_WHY_TEXT[why]}`);
  }
  return { counts, notes };
}
