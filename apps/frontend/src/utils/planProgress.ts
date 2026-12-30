/**
 * 「任务计划」倒计时的纯函数（2026-10-19 从 ChatHome.vue 抽出）：模板里的走秒文案与进度条百分比。
 *
 * 三条口径（抽出来就是为了钉住它们）：
 *   ① 真走秒：按 deadline 与「现在」现算，刷新/切对话后按同一 deadline 续算，不从头计时；
 *   ② 老数据没有 deadline（plans 功能上线前挂出的计划）→ 文案给「超时」、进度条返回 0（不画假进度）；
 *   ③ 到期/过了 deadline → 剩余 0 秒、进度 0，绝不出现负数或超 100%。
 */
export function plansLeftSeconds(deadline: number | undefined, now: number): number | null {
  if (!deadline) return null;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

/** 渲染用文案（模板拼接：「还剩 N 秒，」/ 老数据「超时，」）。 */
export function plansLeftText(deadline: number | undefined, now: number): string {
  const left = plansLeftSeconds(deadline, now);
  return left === null ? '超时' : `还剩 ${left} 秒，`;
}

/** 倒计时进度条百分比（0~100）；没有 deadline 或 timeoutMs 就不画（0）。 */
export function plansLeftPct(deadline: number | undefined, timeoutMs: number | undefined, now: number): number {
  if (!deadline || !timeoutMs) return 0;
  return Math.max(0, Math.min(100, ((deadline - now) / timeoutMs) * 100));
}
