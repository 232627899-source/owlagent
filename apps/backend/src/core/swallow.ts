/**
 * 静默容错的**计数器**（2026-10-19 审查 P2-5 窄版）。
 *
 * 病根：全仓 746 处空 `catch {}`。绝大多数是正当的「清理/关流/可选能力」容错，不该逐个改写；
 *   但它们连起来造成一个盲区——**没有任何一处能回答「这些 catch 今天吃掉了多少错」**。
 *
 * 口径（刻意保守）：
 *   · 只记「原因 + 次数 + 最后一次的短原因」，不记堆栈、不记用户数据（reasons 是写死的常量，不是用户输入）；
 *   · 计数在内存里（进程重启即清零）——它不是审计日志，是**现场温度计**；
 *   · 只通过 /api/health 的运维详情段暴露（与 rssMB 同一把 memDetail 闸），匿名探针拿不到。
 *
 * 用法（只给「吞掉之后可能有后果」的那几处，不给纯清理用）：
 *   try { ... } catch (e) { swallow('jobs:transferPending', e); }
 */
const counts = new Map<string, number>();
const lastMsg = new Map<string, string>();

/** 记一次被吞掉的错误。reason 用「文件:动作」短标签，便于 grep 回代码。 */
export function swallow(reason: string, err?: unknown): void {
  counts.set(reason, (counts.get(reason) ?? 0) + 1);
  if (err !== undefined) {
    const msg = String((err as { message?: unknown })?.message ?? err).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (msg) lastMsg.set(reason, msg);
  }
}

/** 次数最多的原因（默认前 5）：给 /api/health 的运维详情段用。 */
export function swallowStats(limit = 5): Array<{ reason: string; count: number; last?: string }> {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([reason, count]) => ({ reason, count, ...(lastMsg.get(reason) ? { last: lastMsg.get(reason)! } : {}) }));
}

/** 全部被吞掉的总次数（一行数字，方便做告警阈值）。 */
export function swallowedTotal(): number {
  let n = 0;
  for (const v of counts.values()) n += v;
  return n;
}

/** 仅测试用：清空计数。 */
export function resetSwallowStats(): void {
  counts.clear();
  lastMsg.clear();
}
