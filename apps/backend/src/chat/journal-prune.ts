/**
 * 孤儿会话日志的清理判定（2026-10-20）：对话已经删了，它的 journal（只追加日志）还留在盘上——
 * 真机体检：343 份日志里 305 份属于已删对话，共 16.1MB。
 *
 * 安全边界（按「绝不丢证据」定）：
 *   · 只清**对话已不存在**的（现存对话的日志一份都不动）；
 *   · 只清**够老**的（默认 7 天；刚删的对话留一阵，排查还要用）；
 *   · 只清 .ndjson（目录里别的一概不碰）；
 *   · 纯判定、不删——删除由调用方做并吞异常。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface OrphanJournalPlan {
  files: string[];
  bytes: number;
}

export function planOrphanJournalPrune(
  dir: string,
  liveConvIds: Iterable<string>,
  opts: { now?: number; minAgeMs?: number } = {},
): OrphanJournalPlan {
  const now = opts.now ?? Date.now();
  const minAge = opts.minAgeMs ?? 7 * 24 * 3600 * 1000;
  const live = new Set<string>();
  for (const id of liveConvIds) if (id) live.add(String(id));
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { files: [], bytes: 0 };
  }
  const files: string[] = [];
  let bytes = 0;
  for (const name of names) {
    if (!name.endsWith('.ndjson')) continue;
    const id = name.slice(0, -'.ndjson'.length);
    if (!id || live.has(id)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs < minAge) continue;
      files.push(full);
      bytes += st.size;
    } catch {
      /* 读不到就跳过，绝不误删 */
    }
  }
  return { files, bytes };
}