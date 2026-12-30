/**
 * 引擎「无进展」看门狗（2026-10-18 审查 P1-2）：
 * 外部通道（微信/企微/钉钉/飞书）、接口服务、工作组成员回复在跑引擎时**只等子进程 close**——引擎若挂在一次永不返回的模型调用上
 * （服务端慢滴漏、socket 级超时永不触发），这条 Promise 永不 settle，`sharedEngineGate` 的名额在 finally 里也就永不归还。
 * 名额池是四类入口（网页对话/接口服务/外部通道/定时任务）共用的，泄漏几次之后所有人都开始排队饿死。
 *
 * 判定口径与 chat/jobs.ts 同款：**零输出**（正文/状态/工具事件/心跳都算活动），不是「跑得久」——
 * 正常长任务一直在刷新计时，绝不误杀。到点只做一件事：杀整棵进程树（child 的 close 会照常收尾、名额照常归还），
 * 由调用方把「长时间没有任何输出」如实报给用户。
 *
 * 与 chat/jobs.ts 的关系：那边多了「可断点续做就自动重开」的裁断，语义更重；阈值同一口径，将来若合并以那边为准。
 */

/** 连续多久零输出＝判卡死（默认 15 分钟；单次模型调用引擎侧硬上限约 5 分钟，限流等待每几秒有状态播报）。 */
export const ENGINE_NO_PROGRESS_MS = (() => {
  const raw = Number(process.env.OWLAGENT_NO_PROGRESS_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60_000;
})();

/** 看门狗巡查间隔（默认 1 分钟）。 */
export const ENGINE_WATCHDOG_TICK_MS = 60_000;

export interface NoProgressWatcher {
  /** 收尾路径必须调：不清的话定时器会一直挂着（已 unref，但白跑） */
  stop(): void;
  /** 有输出就刷新计时（stdout 行/进度回调里调） */
  touch(): void;
}

export function startEngineNoProgressWatchdog(
  onStall: (idleMs: number) => void,
  opts: { idleMs?: number; tickMs?: number; now?: () => number } = {},
): NoProgressWatcher {
  const idleMs = opts.idleMs ?? ENGINE_NO_PROGRESS_MS;
  const tickMs = opts.tickMs ?? ENGINE_WATCHDOG_TICK_MS;
  const now = opts.now ?? Date.now;
  let last = now();
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const idle = now() - last;
    if (idle <= idleMs) return;
    stop();
    try {
      onStall(idle);
    } catch {
      /* 看门狗自己绝不抛：杀进程失败也由调用方原有收尾路径兜底 */
    }
  }, tickMs);
  timer.unref?.();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  return { stop, touch: () => { last = now(); } };
}
