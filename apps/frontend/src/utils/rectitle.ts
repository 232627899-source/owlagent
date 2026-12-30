/**
 * 录制状态 → 浏览器标签标题——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么要改标签标题：录屏时你正对着「别的窗口/标签」录，OwlAgent 这个标签沉在后台。把「● 02:15 录制中」
 * 写进标签标题后，浏览器标签栏、Windows 任务栏悬停都能一眼看到「还在录、录了多久」，不用切回来盯面板。
 * 停止录制 / 离开面板则还原成原标题（组件里在卸载/停止时把 document.title 设回 originalTitle），不留残迹。
 */

/**
 * 组装标签标题：
 * - 正在录制：`● <时钟> 录制中`（时钟空则 `● 录制中`，不留多余空格）；
 * - 已暂停：`⏸ <时钟> 已暂停`；
 * - 未在录制：一律还原 `base`（忽略 paused/clock），base 空则回落「OwlAgent」。
 */
export function recTabTitle(recording: boolean, paused: boolean, clock: string, base = 'OwlAgent'): string {
  const b = (base || '').trim() || 'OwlAgent';
  if (!recording) return b;
  const c = (clock || '').trim();
  const head = paused ? '⏸' : '●';
  const tail = paused ? '已暂停' : '录制中';
  return c ? `${head} ${c} ${tail}` : `${head} ${tail}`;
}
