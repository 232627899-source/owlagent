/**
 * 拖拽到列表「边缘自动滚动」的纯速度逻辑（零 DOM/框架依赖·可离线自验）。
 *
 * 用户续「继续优化」：PPT 左侧缩略图竖排在页数一多时要滚动才能看全，可上一版「拖着缩略图重排」却没接边缘滚动——
 * 拖起第 2 页想拉到看不见的第 30 页，拖到列表最底也只是停在那儿、列表纹丝不动，于是重排事实上只能在「眼前这几张」之间挪。
 * 这里把「指针现在离上/下边多近、该以多快往哪滚」抽成纯函数：指针探进顶部一条边缘带就往上滚、探进底部边缘带就往下滚，
 * 越贴边滚得越快（线性加到封顶速度），落在中间或整个滚出容器则不滚（返 0）。真正的 rAF 循环与「指针在不在这一竖栏里」由面板去做，
 * 这个核心只管「给定指针 Y 与容器上下沿，这一帧该滚多少像素、朝哪个方向」，好让门禁拿假坐标真跑走查、不摸 window/rAF。
 *
 * 约定：返回值＝这一帧要加到 scrollTop 的像素增量（带符号）。负＝向上滚（回到更早的页）、正＝向下滚（去更后的页）、0＝不滚。
 */

/**
 * 算这一帧缩略图列表该自动滚多少像素、朝哪滚。
 * @param pointerY   当前指针的视口纵坐标（clientY）。
 * @param rectTop    滚动容器可视区上沿的视口纵坐标（getBoundingClientRect().top）。
 * @param rectBottom 滚动容器可视区下沿的视口纵坐标（getBoundingClientRect().bottom）。
 * @param zonePx     上/下边缘带的厚度（默认 48px）：指针进到这条带里才触发自动滚；容器太矮时自动收窄到高度一半，绝不让上下带交叠。
 * @param maxSpeed   贴到最边时的每帧封顶速度（默认 18px/帧≈60fps 下 ~1080px/s）：越贴边越接近它，绝不失控狂滚。
 * @returns 带符号的像素增量：<0 向上滚 / >0 向下滚 / 0 不滚（指针在中段，或已滚出容器上下沿之外）。
 */
export function edgeScrollVelocity(
  pointerY: number,
  rectTop: number,
  rectBottom: number,
  zonePx = 48,
  maxSpeed = 18,
): number {
  const height = rectBottom - rectTop;
  if (!Number.isFinite(pointerY) || !(height > 0)) return 0; // 容器没量出高度 / 坐标非法：不滚
  const zone = Math.min(zonePx, height / 2); // 矮容器上下带收到各占一半，正中间那点两带都不含 → 不滚，绝不交叠误判
  // 顶部边缘带：指针在 [top, top+zone) 内 → 往上滚（负）；越贴 top 越接近满速。
  if (pointerY >= rectTop && pointerY < rectTop + zone) {
    const depth = (rectTop + zone - pointerY) / zone; // 0（带内沿）→1（正贴 top）
    return -Math.ceil(depth * maxSpeed); // ceil：哪怕刚探进一点也至少 1px、跟手；正贴边＝满速
  }
  // 底部边缘带：指针在 (bottom-zone, bottom] 内 → 往下滚（正）；越贴 bottom 越接近满速。
  if (pointerY <= rectBottom && pointerY > rectBottom - zone) {
    const depth = (pointerY - (rectBottom - zone)) / zone; // 0（带内沿）→1（正贴 bottom）
    return Math.ceil(depth * maxSpeed);
  }
  return 0; // 中段，或指针已在容器上下沿之外（拖离了这一栏）：不滚
}
