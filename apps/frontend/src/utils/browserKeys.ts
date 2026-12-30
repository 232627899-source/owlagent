// 内置浏览器面板的按键转发。按键来自用户眼前的键盘，网页却开在运行 OwlAgent 的电脑上，两边系统可能不同：
// Mac 上按 ⌘A，网页开在 Windows 或 Linux 上时要送 Ctrl+A，反过来也一样。
import type { HostOs } from './platform';

interface KeyInput {
  key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean;
  getModifierState?: (key: string) => boolean;
}
export interface BrowserKey { key: string; ctrl: boolean; shift: boolean; alt: boolean; meta: boolean }

const NAMED = new Set(['Enter', 'Backspace', 'Tab', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown']);

/** 要转发给网页的按键；返回 null 表示不拦，交给隐形输入框（打字、粘贴、输入法）。 */
export function forwardedKey(e: KeyInput, apple: boolean, host: HostOs | ''): BrowserKey | null {
  const { key } = e;
  if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'Dead') return null;
  const mod = apple ? e.metaKey : e.ctrlKey;
  // 粘贴要用本机剪贴板里的内容，让输入框自己收，再作为文字送进网页。
  if (mod && !e.altKey && key.toLowerCase() === 'v') return null;
  // Option 或 AltGr 打出来的符号是文字，不是快捷键。
  if (key.length === 1 && ((apple && e.altKey && !e.ctrlKey && !e.metaKey) || e.getModifierState?.('AltGraph'))) return null;
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !NAMED.has(key)) return null;
  const hostMod = (host || (apple ? 'darwin' : 'win32')) === 'darwin' ? 'meta' : 'ctrl';
  const other = apple ? e.ctrlKey : e.metaKey;
  return {
    key, shift: e.shiftKey, alt: e.altKey,
    ctrl: (mod && hostMod === 'ctrl') || (apple && other),
    meta: (mod && hostMod === 'meta') || (!apple && other),
  };
}
