/**
 * 录制状态 → 标签页图标（favicon）——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么：标签栏一挤，标题几乎看不见，但 16px 的 favicon 一直在。录制时把图标换成红点
 * （Loom / Meet / Zoom 通用的「正在录/直播」信号），一眼就能在一排标签里认出正在录的那个；
 * 停止 / 离开面板再换回原图标（组件里存下 originalFavicon，卸载时设回），不留残迹。
 */

/** 录制中（含暂停）→ 内联红点 SVG data URI（不依赖额外静态资源）；未录制 → 还原 originalHref。 */
export function recFaviconHref(recording: boolean, originalHref: string): string {
  if (!recording) return originalHref || '';
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#e5484d"/></svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
