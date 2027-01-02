/**
 * Web / 通道 / 工作组 / 接口 / 定时任务共享无进展判据。
 * 只认引擎事件，浏览器与代理保活不延长任务。与 Python 的读取上限留出 5 分钟差值，
 * 让模型连接先报告错误。显式配置的作业静默上限优先，持续有进展的任务不设总时限。
 */
function modelIdleSeconds(value = ''): number {
  const raw = Number(value.trim());
  return /^[0-9]{1,9}$/.test(value.trim()) && raw >= 1 && raw <= 86_400 ? raw : 1800;
}

export const ENGINE_NO_PROGRESS_MS = (() => {
  const raw = Number(process.env.OWLAGENT_NO_PROGRESS_MS);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : modelIdleSeconds(process.env.OWLAGENT_MODEL_IDLE_S) * 1000 + 5 * 60_000;
})();

/** 用实际静默时长给出提示，秒级配置不会显示成「0 分钟」。 */
export function engineIdleLabel(ms: number): string {
  return ms < 60_000 ? Math.max(1, Math.round(ms / 1000)) + ' 秒' : Math.round(ms / 60_000) + ' 分钟';
}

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
  const tickMs = opts.tickMs ?? Math.min(ENGINE_WATCHDOG_TICK_MS, Math.max(10, Math.ceil(idleMs / 4)));
  const now = opts.now ?? (() => performance.now());
  let last = now();
  let checked = last;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const at = now();
    // 系统从睡眠中恢复时，先给已经就绪的管道事件一次处理机会。
    // 漏过的巡查不整段计入静默，也不能让卡死任务无限获得新的完整预算。
    const gap = at - checked;
    const resumed = gap > 2 * tickMs + 1000;
    if (resumed) last = Math.min(at, last + gap - tickMs);
    checked = at;
    const idle = at - last;
    if (idle <= idleMs) return;
    if (resumed) {
      // 恢复时定时器可能先于已就绪的管道事件运行。只让出这一轮，不重置静默预算。
      const observed = last;
      setImmediate(() => {
        if (!stopped && last === observed) reportStall(idle);
      }).unref?.();
      return;
    }
    reportStall(idle);
  }, tickMs);
  timer.unref?.();
  function reportStall(idle: number): void {
    stop();
    try {
      onStall(idle);
    } catch {
      /* 看门狗自己绝不抛：杀进程失败也由调用方原有收尾路径兜底 */
    }
  }
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  return { stop, touch: () => { last = now(); } };
}
