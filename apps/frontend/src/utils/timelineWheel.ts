// 时间线上的滚轮和触控板手势。触控板双指捏合时，Chrome、Edge、Firefox 发来带 ctrlKey 的滚轮事件，位移很小、次数很多；
// Safari 和 OwlAgent 的 Mac 窗口发 gesturestart / gesturechange，见下面的 pinchSteps。
interface WheelLike {
  deltaX: number; deltaY: number; deltaMode: number; ctrlKey: boolean; metaKey: boolean;
}
export type WheelAction = { zoom: number } | { scroll: number } | null;

const MOUSE_STEP = 1.15; // 鼠标滚一格的缩放倍数

/** 该缩放、该横滚，还是不接管（null）。横向位移占多数说明用户在横滑，浏览器自己滚得更顺。 */
export function timelineWheel(e: WheelLike): WheelAction {
  const unit = e.deltaMode === 1 ? 16 : 1; // 部分鼠标按「行」报滚动量，折算成像素，手感才一致
  if (e.ctrlKey || e.metaKey) {
    const factor = Math.exp(-e.deltaY * unit / 100);
    return { zoom: Math.min(MOUSE_STEP, Math.max(1 / MOUSE_STEP, factor)) };
  }
  if (e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return null;
  return { scroll: e.deltaY * unit };
}

/** 手势事件报的是从捏合开始到现在的总倍数，换算成每一步该缩放的倍数。一个时间线用一份。 */
export function pinchSteps(): (type: string, scale: number) => number {
  let last = 1;
  return (type, scale) => {
    if (type === 'gesturestart') last = 1;
    if (type !== 'gesturechange' || !(scale > 0)) return 1;
    const factor = scale / last;
    last = scale;
    return factor;
  };
}
