/**
 * 录制来源（displaySurface）→ 人话标签——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么：浏览器共享弹窗里「整个屏幕 / 某个窗口 / 某个标签页」挨得很近、极易点错，录满十分钟才发现抓错了那块最气人。
 * getDisplayMedia 拿到的屏幕轨 getSettings().displaySurface 会告诉你用户到底选了哪种，把它回显在「正在录制」那一行，
 * 就像 Loom / OBS 回显所选来源一样，选错当场就能看出来。浏览器不给这个字段时返回空串（不显示、绝不瞎标一个错的）。
 */

/** displaySurface 枚举 → 人话；未知 / 空 → 空串（宁可不显示，也不硬编一个可能错的来源）。 */
export function recSurfaceLabel(surface: string): string {
  switch (surface) {
    case 'monitor':
      return '整个屏幕';
    case 'window':
      return '某个窗口';
    case 'browser':
      return '某个标签页';
    default:
      return '';
  }
}
