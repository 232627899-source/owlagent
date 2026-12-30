/**
 * 确认卡片的键盘判定（纯函数·离线可测）。
 *
 * 老写法在窗口上全局监听，**按回车一律当「确认」**——键盘用户 Tab 到「取消」再按回车，执行的却是确认
 * （「清空全部对话」这类不可逆的动作也一样）。修法两全：
 *   · 焦点就停在卡片里某个可操作的元素上（取消/确认按钮等）→ 交给浏览器原生激活，按到哪个就是哪个；
 *   · 其余情况（焦点在页面空白处，或还留在卡片背后的输入框里）→ 回车照旧是「确认」这个快捷键、Esc 照旧是取消——
 *     原来「回车即确认」的用法一点没少，只是不再抢走按钮自己的回车。
 */
export type ConfirmKeyAction = 'confirm' | 'cancel' | 'native' | 'none';

/** 事件目标的最小形状（真 DOM 元素天然满足；测试用桩）。 */
export interface KeyTargetLike {
  closest?: (selector: string) => unknown;
}

/** 卡片里「回车该由它自己处理」的元素。 */
export const CARD_INTERACTIVE = 'button, a[href], input, textarea, select, [contenteditable="true"]';

export function confirmKeyAction(
  key: string,
  target: KeyTargetLike | null | undefined,
  card: { contains(node: unknown): boolean } | null | undefined,
): ConfirmKeyAction {
  if (key === 'Escape') return 'cancel';
  if (key !== 'Enter') return 'none';
  if (target && card && card.contains(target) && typeof target.closest === 'function' && target.closest(CARD_INTERACTIVE)) {
    return 'native';
  }
  return 'confirm';
}
