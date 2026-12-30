import { isTypingTarget } from './panelStack';

// 弹层的焦点规则：打开时移入，Tab 在弹层里循环，关闭后归还。v-backdrop-close 和 v-focus-layer 统一调用。
const CANDIDATES = 'a[href], area[href], button, input, select, textarea, summary, iframe, audio[controls], video[controls], [contenteditable="true"], [tabindex]';

function reachable(el: HTMLElement): boolean {
  if (el.tabIndex < 0 || el.matches(':disabled') || el.closest('[inert]')) return false;
  if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return false;
  // 收起的 details 里的控件量得到尺寸，却不能聚焦，要再问一次浏览器。
  // 不带参数：content-visibility: auto 只是滚出了屏幕，那样的控件能聚焦。
  if (el.checkVisibility?.() === false) return false;
  // 一组单选框只有选中的那个能用 Tab 走到。
  const radio = el as HTMLInputElement;
  if (radio.type !== 'radio' || !radio.name || radio.checked) return true;
  const group = [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].filter(r => r.name === radio.name && r.form === radio.form);
  return !group.some(r => r.checked) && group[0] === radio;
}

/** 弹层里能用 Tab 走到的控件，按出现顺序。 */
export function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(CANDIDATES)].filter(reachable);
}

/**
 * 按下 Tab 时焦点该去哪。
 * 返回目标控件；null 表示不用管，浏览器自己会移到弹层里的下一项。
 */
export function tabTarget<T>(items: readonly T[], active: T | null, backwards: boolean): T | null {
  if (!items.length) return null;
  const at = active === null ? -1 : items.indexOf(active);
  const edge = backwards ? 0 : items.length - 1;
  return at === -1 || at === edge ? items[backwards ? items.length - 1 : 0] : null;
}

const NAMED = '[role=dialog], [role=alertdialog]';
/** 弹层的主体：读屏软件要读的是带名称的那一层，不是遮罩。 */
export function dialogBody(overlay: HTMLElement): HTMLElement {
  return overlay.matches(NAMED) ? overlay : overlay.querySelector<HTMLElement>(NAMED) ?? overlay;
}

/** 把焦点放到弹层主体上。不直接选中输入框，免得触屏设备弹出软键盘。 */
export function focusDialog(overlay: HTMLElement): void {
  const body = dialogBody(overlay);
  if (!body.hasAttribute('tabindex')) body.tabIndex = -1;
  body.focus({ preventScroll: true });
}

/** 按下 Tab 时让焦点留在 root 里，到头后从另一头接上。 */
export function loopTab(e: KeyboardEvent, root: HTMLElement): void {
  const items = focusableIn(root);
  const active = document.activeElement as HTMLElement | null;
  // 刚打开，或刚点过弹层里的空白处：后面还有控件就交给浏览器，它会从点过的位置接着找。
  if (!e.shiftKey && active && root.contains(active) && !items.includes(active) &&
      items.some(item => active.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
  const target = tabTarget(items, active, e.shiftKey);
  if (!target && items.length) return;
  e.preventDefault();
  if (target) target.focus();
  else focusDialog(root);
}

/** 关闭弹层后归还焦点。原来的控件已经不在页面上，或者别处已经接管了焦点，就不动。 */
export function returnFocus(opener: HTMLElement | null): void {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  if (!opener?.isConnected || opener === document.body) return;
  // 触屏上选中输入框会弹出软键盘，挡住刚露出来的页面。
  if (isTypingTarget(opener) && window.matchMedia('(pointer: coarse)').matches) return;
  opener.focus({ preventScroll: true });
}

/** 菜单里用上下方向键、Home、End 移动焦点，到头后从另一头接上。 */
export function stepMenuFocus(event: KeyboardEvent, menu: HTMLElement): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const items = [...menu.querySelectorAll<HTMLElement>('button:not(:disabled)')];
  const at = items.findIndex(item => item === document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : event.key === 'ArrowDown' ? (at + 1) % items.length : at < 1 ? items.length - 1 : at - 1;
  items[next]?.focus();
}
