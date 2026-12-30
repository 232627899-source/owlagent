import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * kbtask「汇总成一篇」(reduce) 阶段的断点存档。
 *
 * map 阶段的分段早已逐个落盘成 part_*.txt（停了可续）；但 reduce 的逐轮合并结果原先只在内存里，
 * 中途停 / 重启就全丢、只能从头再汇总（白白重跑大量模型调用）。这里把**每完成一轮的合并结果**落盘，
 * 重来时若源分段没变，就从上次那一轮接着合，省掉重复的汇总轮次。
 *
 * 非回归保证：存档一旦缺失 / 损坏 / 源已变（sig 不符），一律当作没有存档、回到原行为（从头汇总）——
 * 只会「省去重复轮次」或「和从前一模一样」，绝不会因此丢内容或把不相干的源汇总到一起。
 */

const CKPT_FILE = 'reduce_state.json';

interface ReduceCkpt {
  sig: string; // 源分段签名：段数 + 总字数 + 内容哈希，任一变化即作废
  round: number; // 已完成到第几轮合并
  segments: string[]; // 该轮完成后剩余的各段（即下一轮的输入）
}

/** 源分段签名：段数、总字数、内容哈希三者全中才认为是「同一批源」（任一不符即作废存档）。 */
export function reduceSig(parts: string[]): string {
  let chars = 0;
  for (const p of parts) chars += p.length;
  const h = createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 16);
  return `${parts.length}:${chars}:${h}`;
}

/** 落盘一轮 reduce 进度（原子写）。写失败只是少省一次功、绝不影响主流程。 */
export function saveReduceCkpt(dir: string, sig: string, round: number, segments: string[]): void {
  try {
    writeJsonAtomic(path.join(dir, CKPT_FILE), { sig, round, segments } satisfies ReduceCkpt);
  } catch {
    /* 落盘失败不致命：大不了下次从头汇总 */
  }
}

/** 读断点：仅当存在、可解析、且 sig 与当前源分段一致时才返回；否则 null（＝按原行为从头汇总）。 */
export function loadReduceCkpt(dir: string, sig: string): { round: number; segments: string[] } | null {
  let d: Partial<ReduceCkpt>;
  try {
    d = readJsonSafe<Partial<ReduceCkpt>>(path.join(dir, CKPT_FILE), {});
  } catch {
    return null; // 损坏时 readJsonSafe 会抛——也按「没有存档」处理，回到原行为
  }
  if (!d || d.sig !== sig) return null; // 没存档 / 源已变 → 作废
  if (!Array.isArray(d.segments) || d.segments.length === 0) return null;
  if (typeof d.round !== 'number' || !Number.isFinite(d.round) || d.round < 1) return null;
  return { round: d.round, segments: d.segments.map((s) => String(s)) };
}
