/** 只在持续播放吃力时减少绘制像素。原始几何、动画时间和暂停后的清晰度保持不变。 */
export function playbackResolution() {
  let slow = 0, fast = 0, reduced = false;
  return (playing: boolean, elapsed: number, width: number, height: number, dpr: number) => {
    const full = Math.min(1.5, dpr || 1);
    if (!playing || !Number.isFinite(elapsed) || elapsed <= 0 || elapsed > 1200) {
      slow = fast = 0;
      return playing && reduced ? moving() : full;
    }
    slow = elapsed > 70 ? slow + 1 : 0;
    fast = elapsed < 45 ? fast + 1 : 0;
    // 略过首帧着色器编译和偶发卡顿，避免来回切换尺寸。
    if (slow >= 3) reduced = true;
    if (fast >= 60) reduced = false;
    return reduced ? moving() : full;

    function moving() {
      const side = Math.max(width, height, 1);
      return Math.min(full, Math.max(0.55, Math.min(0.8, 620 / side)));
    }
  };
}
