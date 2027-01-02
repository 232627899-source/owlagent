/**
 * 版本升级后旧标签页自愈（黑盒报告 OA-20260819-02·用户 2026-08-20）。
 *
 * 病根：构建产物全量内容哈希、升级包就地把前端 dist 用 /MIR 镜像（旧 chunk 被清）——
 *   旧标签页再点懒加载面板时动态 import 撞 404，且普通刷新一度也救不回（index.html 曾被缓存、仍指旧入口），
 *   只有新开标签页才恢复。
 *
 * 三道兜底，本模块是其中的「前端兜底」：
 *   ① 后端对 index.html 发 Cache-Control: no-store（普通刷新必拿新入口·apps/backend/src/server/bootstrap.ts）；
 *   ② lazyView 加载失败自动重试 3 次（挡住网络瞬断）；
 *   ③ 本模块：重试也救不回（chunk 已被清）→ 全局识别「懒加载 chunk 拉不到」→ 温和提示「系统已更新，正在恢复…」
 *     并**只自动重载一次**（sessionStorage 记戳防循环；有 chunk 真加载成功＝已恢复 → 清戳）。
 */

const STAMP_KEY = 'owl.chunkReloadAt';
/** 记戳多久内不再自动重载（防循环：恢复后又撞故障只提示、不连环刷新）；超窗视为新一次故障、允许再自愈一次。 */
const RELOAD_WINDOW_MS = 10 * 60 * 1000;

/** 这个错误/文案是不是「懒加载 chunk 没拉到」（各浏览器文案不同，统一识别）。导出供回归测试真跑钉死。 */
export function isChunkLoadError(err: unknown): boolean {
  const e = err as { name?: unknown; message?: unknown } | null;
  const name = String(e?.name || '');
  const msg = String(e?.message ?? err ?? '');
  const blob = name + ' ' + msg;
  return (
    /ChunkLoadError/i.test(blob) || // webpack 系通用名（防未来换打包器时漏认）
    /Failed to fetch dynamically imported module/i.test(blob) || // Chrome/Edge
    /error loading dynamically imported module/i.test(blob) || // Firefox
    /Importing a module script failed/i.test(blob) // Safari
  );
}

/** 是否该发起这次自动重载（纯判定·导出供测试）：窗口期内已重载过 → 不再自动来第二次。 */
export function shouldAutoReload(now: number, lastAt: number): boolean {
  return !(lastAt > 0 && now - lastAt < RELOAD_WINDOW_MS);
}

/** 温和提示条：直接操作 DOM（不依赖 Vue 是否正常——chunk 坏时页面可能半残），幂等复用同一个节点。 */
function showRecoveryBanner(text: string): void {
  // 更新时语言分包本身可能不可用，这条提示不能再依赖它。
  const language = typeof document === 'undefined' ? undefined : document.documentElement?.lang;
  const restoring = text === '系统已更新，正在恢复…';
  if (language === 'zh-TW') text = restoring ? '系統已更新，正在還原…' : '系統已更新。如果頁面顯示異常，請重新整理。';
  if (language === 'en') text = restoring ? 'Update installed. Restoring…' : 'Update installed. Reload the page if it still looks wrong.';
  try {
    let el = document.getElementById('owl-chunk-recovery');
    if (!el) {
      el = document.createElement('div');
      el.id = 'owl-chunk-recovery';
      el.style.cssText =
        'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:99999;' +
        'padding:10px 18px;border-radius:12px;font-size:13px;line-height:1.5;' +
        'background:#4a4a68;color:#fff;box-shadow:0 6px 24px rgba(30,30,60,.25);max-width:80vw;text-align:center;';
      document.body.appendChild(el);
    }
    el.textContent = text;
  } catch {
    /* 提示条挂不上也不影响重载本身 */
  }
}

/** 触发「提示 + 只自动重载一次」；窗口期内已在恢复 → 只提示不重复重载（绝不连环刷新）。 */
export function recoverFromChunkError(): void {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(STAMP_KEY) || 0);
  } catch {
    /* sessionStorage 不可用时按没记过戳处理（仍会重载一次；浏览器隐私模式下最坏多刷一次，可接受） */
  }
  if (!shouldAutoReload(Date.now(), last)) {
    showRecoveryBanner('系统刚更新过，若页面仍不正常，请手动刷新一次页面。');
    return;
  }
  try {
    sessionStorage.setItem(STAMP_KEY, String(Date.now()));
  } catch {
    /* 记戳失败照样恢复 */
  }
  showRecoveryBanner('系统已更新，正在恢复…');
  setTimeout(() => {
    try {
      location.reload();
    } catch {
      /* 重载失败无能为力，提示条已留在页面上 */
    }
  }, 900); // 略停一下让人看清「正在恢复」，不是闪崩
}

/** 有懒加载 chunk 真加载成功 → 新旧版本已对齐、恢复完成 → 清掉记戳（下次真故障还能再自愈一次）。 */
export function markChunkRecovered(): void {
  try {
    sessionStorage.removeItem(STAMP_KEY);
  } catch {
    /* 忽略 */
  }
}

/** 2026-10-20：空闲预取也会触发 vite:preloadError——但「预取失败」绝不该让整页自动刷新。
 *  预取期间把计数器抬起来，兜底处理器看到就走「只拦下、不恢复」（用户点开时会由 lazyView 自己的重试接住）。 */
let prefetchDepth = 0;
export function beginPrefetch(): void { prefetchDepth += 1; }
export function endPrefetch(): void { prefetchDepth = Math.max(0, prefetchDepth - 1); }
export function isPrefetching(): boolean { return prefetchDepth > 0; }

/** 挂全局兜底：vite 预加载失败事件 + 未捕获的动态 import 失败（Promise 拒绝与 error 事件两路都认）。 */
export function installChunkRecovery(): void {
  window.addEventListener('vite:preloadError', (e) => {
    e.preventDefault(); // 拦下 vite 的默认抛错，改走我们的温和恢复
    if (isPrefetching()) return; // 预取失败：只拦下，绝不因此刷新整页（真点开时 lazyView 会重试）
    recoverFromChunkError();
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkLoadError(e.reason)) recoverFromChunkError();
  });
  window.addEventListener('error', (e) => {
    if (isChunkLoadError(e.error || e.message)) recoverFromChunkError();
  });
}
