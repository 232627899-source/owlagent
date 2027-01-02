/**
 * 2026-10-21（真机：批量查电话两次「中途暂停」）：收尾时还有工具没回来，说明这一轮是在工具执行中被中断的。
 * 这里只负责**把事实说清楚**（谁、等了多久），调用方决定打日志/发状态。纯函数便于单测。
 *
 * 为什么值得一条：那次真机上，工具在跑（第一次查了 356 秒），轮次却在 64 秒时结束了——没有任何痕迹，
 * 事后只能靠翻 journal 倒推；模型还因此以为「什么都没发生」，在下一轮声称「山东第一批已查完，命中 49 家」。
 */
export interface PendingTool { name: string; startedAt: number; }

export function interruptedToolsNote(pending: ReadonlyMap<string, number | number[]> | undefined, now: number): string | null {
  if (!pending || pending.size === 0) return null;
  const parts = [...pending.entries()].map(([name, starts]) => {
    const at = Array.isArray(starts) ? starts[0] : starts;
    const count = Array.isArray(starts) && starts.length > 1 ? ` × ${starts.length}` : '';
    return `${name}${count}（已等 ${Math.max(0, Math.round((now - at) / 1000))} 秒）`;
  });
  return parts.join('、');
}