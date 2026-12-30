/**
 * 面板 chunk 的空闲预取（2026-10-20）。
 *
 * 背景：召唤式面板都改成按需 chunk 后，**第一次**打开要等下载+解析（真机实测「技能」559ms、「我的交付物」577ms）。
 * 做法：页面空闲时按顺序、小间隔地把最常打开的几块悄悄取回来——用户点开时已经在本机，只剩渲染。
 *
 * 三条边界（绝不为了快而变慢）：
 *   · 省流量模式（saveData）或不支持空闲回调 → 不预取；
 *   · 2G/slow-2g 网络 → 不预取（宁可点开时慢一次，也不偷吃用户流量）；
 *   · 顺序 + 间隔，绝不和首屏资源抢带宽。
 */
import { beginPrefetch, endPrefetch } from './chunkRecovery';

export interface PrefetchTask {
  /** 排查用：这块叫什么。 */
  key: string;
  load: () => Promise<unknown>;
}

export interface PrefetchOpts {
  /** 每块之间隔多久（默认 200ms）。 */
  gapMs?: number;
  /** 第一块之前等多久（默认 0；挂载后立刻预取会与首屏渲染抢资源，调用方按需延后）。 */
  delayMs?: number;
  /** 注入定时器便于测试（默认 setTimeout）。 */
  schedule?: (fn: () => void, ms: number) => unknown;
}

/** 该不该预取：省流量/2G 一律不预取。 */
export function shouldPrefetch(conn?: { saveData?: boolean; effectiveType?: string } | null): boolean {
  if (!conn) return true; // 拿不到连接信息（多数桌面浏览器）→ 按正常网络处理
  if (conn.saveData) return false;
  const t = String(conn.effectiveType || '');
  if (t === 'slow-2g' || t === '2g') return false;
  return true;
}

/** 依次预取（失败静默：预取只是锦上添花，绝不影响任何功能）。返回取消函数。 */
export function prefetchOnIdle(tasks: PrefetchTask[], opts: PrefetchOpts = {}): () => void {
  const gap = opts.gapMs ?? 200;
  const schedule = opts.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  let cancelled = false;
  let i = 0;
  const step = (): void => {
    if (cancelled || i >= tasks.length) return;
    const task = tasks[i++];
    beginPrefetch();
    Promise.resolve()
      .then(() => task.load())
      .catch(() => undefined) // 预取失败：等用户真点开时 lazyView 自己的重试逻辑接手
      .finally(() => {
        // 稍等一拍再放开：vite:preloadError 可能晚于 Promise 结算才派发
        setTimeout(endPrefetch, 100);
        if (!cancelled) schedule(step, gap);
      });
  };
  schedule(step, opts.delayMs ?? 0);
  return () => { cancelled = true; };
}