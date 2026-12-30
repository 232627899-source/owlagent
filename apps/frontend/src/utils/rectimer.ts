/**
 * 录屏计时（暂停/继续感知）——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么要按「在录段之和」而非墙钟：MediaRecorder.pause() 会停止收帧，成片时长＝各在录段时长之和、
 * 不含暂停空档。若显示时长按墙钟一路狂涨，就会比成片长出一截、对不上还误导用户。故这里把「真正在录」的
 * 毫秒累加成 accumMs，当前在录段用 spanStart 记起点（0＝当前处于暂停/停止、不在走表），显示与成片永远一致。
 */

export interface RecTimerState {
  /** 已计入的「真正在录」毫秒（历次在录段之和，不含暂停空档）。 */
  accumMs: number;
  /** 当前在录段的起点时间戳；0 表示当前暂停/停止（不在走表）。 */
  spanStart: number;
}

/** 全新计时：未累计、未起段。 */
export function resetTimer(): RecTimerState {
  return { accumMs: 0, spanStart: 0 };
}

/** 开录 / 继续：起一段新的在录段。已在录（spanStart>0）则原样返回，绝不重置起点、不重复起段。 */
export function startSpan(st: RecTimerState, now: number): RecTimerState {
  if (st.spanStart > 0) return st;
  return { accumMs: st.accumMs, spanStart: now };
}

/** 暂停 / 停止：把当前在录段结算进 accumMs、清空 spanStart。已暂停（spanStart<=0）则幂等原样返回。 */
export function pauseSpan(st: RecTimerState, now: number): RecTimerState {
  if (st.spanStart <= 0) return st;
  return { accumMs: st.accumMs + Math.max(0, now - st.spanStart), spanStart: 0 };
}

/** 当前累计的在录时长（毫秒）：已结算的 accumMs ＋（在录中才加）当前段已走的时长。绝不为负。 */
export function elapsedMs(st: RecTimerState, now: number): number {
  return Math.max(0, st.accumMs + (st.spanStart > 0 ? Math.max(0, now - st.spanStart) : 0));
}
