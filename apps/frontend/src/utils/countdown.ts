/**
 * 开录前 3-2-1 倒数的「按截止时间戳现算」纯核——零 DOM、零定时器，供 StudioPanel 与后端回归门禁共用。
 *
 * 真机血泪：倒数的全部意义就是留几秒让用户切到「要录的窗口」，可这一切走本标签就沉入后台——浏览器会把
 * setInterval/setTimeout 节流、合并、甚至整个冻住（开摄像头画中画走 requestAnimationFrame 的合成路后台直接停）。
 * 旧写法「每 tick 让 countdownN -= 1」一旦后台丢拍就卡在半路（真机卡死在「1」永不开录）。
 *
 * 根治＝倒数不数「tick 跑了几次」，只认「到截止时间戳还剩多少」：每次醒来（无论被延迟到多晚）都现算剩余、
 * 过点即刻判定 done——哪怕某一拍被冻结/延迟到远超截止时刻才触发，它一触发就 done、绝不再绕回半路卡住。
 * 这个纯函数就是那套判定，能在 node 里用 mock 时钟决定性验证「延迟/丢拍的一拍也照样收尾」。
 */

export interface CountdownState {
  /** 是否已到点（到点即真开录）。 */
  done: boolean;
  /** 当前该显示的满屏大数字（3→2→1）；done 时为 0。 */
  n: number;
}

/**
 * 按截止时间戳现算当前倒数状态。
 * @param deadline 截止时间戳（Date.now() 口径，= 开始时刻 + 秒数*1000）
 * @param now      当前时间戳（Date.now() 口径）
 *
 * 铁律：remain <= 0 一律 done（哪怕这一拍被后台冻结延迟到远超 deadline 才触发，也照样收尾开录，绝不卡死）；
 *      未到点则显示 ceil(剩余秒)，且至少显示 1（0 只留给「已到点」，避免显示一个多余的「0」再跳走）。
 */
export function countdownState(deadline: number, now: number): CountdownState {
  const remainMs = deadline - now;
  if (remainMs <= 0) return { done: true, n: 0 };
  return { done: false, n: Math.max(1, Math.ceil(remainMs / 1000)) };
}
