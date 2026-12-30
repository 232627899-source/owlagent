/**
 * 重新打开对话时「要不要替用户接着做」（2026-10-21）：
 *
 * 场景：后端崩了/进程被重启，作业随之结束——服务端自动续跑没机会跑（作业已经死了），
 * 对话里只剩一张「未完成·需核对」的计划卡，用户得自己点继续。
 *
 * 边界（宁可不动，也不乱跑）：
 *   · 只在**刚刚**被中断时接（默认 10 分钟内；老计划绝不复活）；
 *   · 计划里确实有未完成步骤；
 *   · 同一条对话每个页面会话只自动接一次；
 *   · 有作业在跑 / 输入框有草稿 → 不接，延迟回调执行前也要重新检查；
 *   · 普通失败 / 用户主动停止 → 不接。
 */
export interface ResumeOnLoadInput {
  /** 计划里未完成的步骤数。 */
  openSteps: number;
  /** 这条助手消息的计划收口时刻（ms）；没有＝计划还开着（说明不是「结束时留下的」）。 */
  endedAt?: number;
  now: number;
  /** 这页已经自动接过这条对话了。 */
  alreadyResumed?: boolean;
  /** 有作业在跑（含正在排队/生成）。 */
  busy?: boolean;
  /** 上限（默认 10 分钟）。 */
  maxAgeMs?: number;
  /** 普通失败或用户主动停止不自动接续。 */
  failed?: boolean;
  stopped?: boolean;
  /** 输入框已有草稿；延迟回调执行前也必须重新检查。 */
  hasDraft?: boolean;
}

export function resumeEndedAtMs(seconds?: number): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

export function shouldResumeOnLoad(i: ResumeOnLoadInput): boolean {
  if (i.openSteps <= 0 || i.failed || i.stopped) return false;
  if (i.alreadyResumed || i.busy || i.hasDraft) return false;
  if (!i.endedAt) return false;
  const age = i.now - i.endedAt;
  if (age < 0) return false;
  return age <= (i.maxAgeMs ?? 10 * 60_000);
}

export function scheduleResumeOnLoad(
  readState: () => ResumeOnLoadInput,
  resume: (openSteps: number) => void,
  setTimer: (callback: () => void, delayMs: number) => unknown = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  canSchedule: () => boolean = () => true,
): boolean {
  if (!canSchedule()) return false;
  const initial = readState();
  if (!shouldResumeOnLoad(initial)) return false;
  setTimer(() => {
    const current = readState();
    if (!shouldResumeOnLoad({ ...current, alreadyResumed: initial.alreadyResumed })) return;
    resume(current.openSteps);
  }, 1500);
  return true;
}

/** 自动接续时发出去的那句话（写明是系统接续，不是用户新需求）。 */
export function resumeText(openSteps: number): string {
  return `（系统接续：上一次执行被中断，计划里还有 ${openSteps} 步没做完）接着上次继续做，不要重做已完成的步骤，全部做完给一句汇总。`;
}

/**
 * 自动接续的冷却（2026-10-21 自查）：默认 30 分钟内每条对话只自动接一次。
 *   防的是「用户反复刷新页面 → 每次都续 3 轮 → 一路烧算力」。时间戳存 localStorage（跨刷新有效）。
 */
export const RESUME_COOLDOWN_MS = 30 * 60_000;

export function resumeCooldownOk(lastAt: number | undefined, now: number, cooldownMs = RESUME_COOLDOWN_MS): boolean {
  if (!lastAt || !Number.isFinite(lastAt)) return true;
  const gap = now - lastAt;
  if (gap < 0) return true; // 时钟回拨：不拦
  return gap >= cooldownMs;
}
