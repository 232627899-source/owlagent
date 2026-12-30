/**
 * PPT「演示播放（全屏放映）」的纯交互逻辑（零 DOM/框架依赖·可离线自验）。
 *
 * 用户「点击演示播放，也可以通过滑动鼠标滑轮来翻页」：放映态原先只认方向键 / 空格 / 点击翻页，补上鼠标滚轮——
 * 往下滚 = 下一页、往上滚 = 上一页。滚轮事件来得又密又碎（一记实体滚轮往往连发好几个 wheel、触控板惯性更是一串），
 * 直接一事件一翻页会「一下滚过好几页」；这里把「这记滚轮到底该不该翻、往哪翻」抽成纯函数，靠两道闸压成顺手的节奏：
 *   ① 门槛 threshold：|deltaY| 太小（近 0 的抖动 / 触控板噪声）不翻，滤掉误触；
 *   ② 冷却 cooldownMs：距上次翻页不够久就不翻，把「猛滚一记」封顶成可控的翻页速率、绝不哗啦啦滚穿整份。
 * 纯函数（同输入恒同输出、绝不摸 window/Date），把「现在几点 / 上次几点翻的」都当参数传进来，好让门禁拿假时间真跑走查。
 */

/** 一记滚轮的判定结果：翻下一页 / 上一页 / 这记不翻（门槛没过或还在冷却）。 */
export type WheelFlip = 'next' | 'prev' | null;

/**
 * 判定这记鼠标滚轮该不该翻页、往哪翻。
 * @param deltaY     滚轮纵向位移（WheelEvent.deltaY；>0＝向下滚＝下一页，<0＝向上滚＝上一页）。
 * @param now        当前时刻（毫秒·通常 Date.now()）。
 * @param lastFlipAt 上次真正翻页的时刻（毫秒）；本次判定「翻」后调用方要把它更新成 now。
 * @param cooldownMs 两次翻页的最小间隔（默认 140ms≈最快 7 页/秒）：把猛滚 / 触控板惯性封顶成可控速率。
 * @param threshold  触发翻页的最小 |deltaY|（默认 4）：滤掉近 0 抖动 / 触控板细碎噪声，别让轻轻一蹭就翻。
 * @returns 'next' / 'prev' / null（null＝这记不翻）。
 */
export function wheelFlipDir(
  deltaY: number,
  now: number,
  lastFlipAt: number,
  cooldownMs = 140,
  threshold = 4,
): WheelFlip {
  if (!Number.isFinite(deltaY) || Math.abs(deltaY) < threshold) return null; // ① 门槛没过：抖动 / 噪声，不翻
  if (now - lastFlipAt < cooldownMs) return null; // ② 还在冷却窗口内：把翻页速率封顶，绝不一记滚穿好几页
  return deltaY > 0 ? 'next' : 'prev'; // 向下滚→下一页；向上滚→上一页
}
