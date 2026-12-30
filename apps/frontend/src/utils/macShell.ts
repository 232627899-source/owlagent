// 与 OwlAgent 自己的 Mac 窗口（发行工具/macos/window.m）打交道，只此一处。
// 在浏览器里打开时 macWindow 为假，下面的函数什么都不做。
//   页面 → 窗口：webkit.messageHandlers.owl.postMessage({ type, … })
//   窗口 → 页面：window 上的 owlagent:menu 事件，detail 是命令名（与设置里的功能键一致）
import { macWindow } from './platform';

type ShellMessage =
  | { type: 'theme'; value: 'auto' | 'dark' | 'light' } // 标题栏、菜单和右键菜单跟着换深浅色
  | { type: 'drag' }                                     // 按住顶栏空白处，拖动窗口
  | { type: 'zoom' }                                     // 双击顶栏空白处，按系统设置缩放或最小化
  | { type: 'browser'; path?: string };                  // 用默认浏览器打开

export function tellShell(message: ShellMessage): void {
  if (!macWindow) return;
  try {
    (window as unknown as { webkit?: { messageHandlers?: { owl?: { postMessage(m: ShellMessage): void } } } })
      .webkit?.messageHandlers?.owl?.postMessage(message);
  } catch { /* 窗口程序比页面旧，不认识这条消息：当没发 */ }
}

/**
 * 从窗口转到浏览器时，网址里带着 open=面板名（见上面的 browser），页面一打开就进那个面板。
 * 返回要开的面板和去掉这个参数后的网址；网址里没写就返回 null。没有这个面板、或没有权限用，key 是空的。
 */
export function panelFromUrl(href: string, panels: readonly { key: string }[]): { key: string; href: string } | null {
  const url = new URL(href);
  const wanted = url.searchParams.get('open');
  if (wanted === null) return null;
  url.searchParams.delete('open');
  return { key: panels.some((p) => p.key === wanted) ? wanted : '', href: url.href };
}

/** 能拖动窗口的地方：标了 data-drag 的区域里，除去按钮、输入框和能选中的文字。 */
const DRAG = '[data-drag]';
const HOLD = 'button, a, input, textarea, select, summary, label, [role="button"], [role="menuitem"], [contenteditable], [data-no-drag]';

export function dragsWindow(target: { closest(selector: string): unknown } | null): boolean {
  return !!target?.closest(DRAG) && !target.closest(HOLD);
}

export function installWindowDrag(): void {
  if (!macWindow) return;
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !dragsWindow(e.target as Element | null)) return;
    e.preventDefault(); // 不选中标题文字
    (document.activeElement as HTMLElement | null)?.blur?.();
    tellShell({ type: e.detail === 2 ? 'zoom' : 'drag' });
  });
}
