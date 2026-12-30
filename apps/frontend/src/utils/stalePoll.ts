/**
 * 过期缓存的轮询判据（2026-10-20）：后端先给旧数字（stale）时，面板要问几次、隔多久问一次。
 * 抽成纯函数是为了能单测——面板里那点定时器逻辑，靠肉眼永远说不清「到底会不会卡在正在刷新」。
 *
 * 规则：
 *   · 拿到的不是 stale（真结果或没缓存）→ 停（返回 null）；
 *   · 还是 stale → 再等 delayMs 问一次，但最多 maxAttempts 次（到点就停，保留旧显示并由界面标陈旧）。
 */
export interface StalePollOpts {
  /** 最多轮询次数（默认 6：3 秒一次 ≈ 18 秒，够后台那次 7~8 秒的扫描收尾）。 */
  maxAttempts?: number;
  /** 每次间隔毫秒（默认 3000）。 */
  delayMs?: number;
}

export function stalePollNext(
  attempt: number,
  res: { stale?: boolean } | null | undefined,
  opts: StalePollOpts = {},
): number | null {
  const maxAttempts = opts.maxAttempts ?? 6;
  const delayMs = opts.delayMs ?? 3000;
  if (!res || !res.stale) return null; // 已经是真结果（或没有结果）：不用再问
  if (attempt >= maxAttempts) return null; // 问够了：停，界面继续标陈旧
  return delayMs;
}