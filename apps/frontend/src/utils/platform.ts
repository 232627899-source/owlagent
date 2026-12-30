import { ui as uiText } from '../i18n/ui.js';
// 平台相关的文案和快捷键只在这里定。两件事必须分开判断：
//   · 浏览器所在的电脑：决定快捷键写 ⌘ 还是 Ctrl、按键怎么认；
//   · 运行 OwlAgent 的电脑：决定启动器名称、路径示例、开机自启的说法。
// 常有人用 Mac 的浏览器访问 Windows 上的 OwlAgent，两者不一定相同。
import { computed, ref } from 'vue';
import { localAccess } from './deviceAccess.js';

export type HostOs = 'win32' | 'darwin' | 'linux';
type ClientOs = HostOs | 'ios' | 'android' | '';
type NavigatorLike = { platform?: string; userAgent?: string; maxTouchPoints?: number };

/** 按浏览器自报的信息判断系统。iPad 会自称 Mac，靠触点数区分。 */
export function detectClientOs(nav: NavigatorLike | undefined): ClientOs {
  if (!nav) return '';
  const text = `${nav.platform || ''} ${nav.userAgent || ''}`;
  if (/iP(hone|ad|od)/.test(text)) return 'ios';
  if (/Android/i.test(text)) return 'android';
  if (/Mac/.test(nav.platform || nav.userAgent || '')) return (nav.maxTouchPoints ?? 0) > 1 ? 'ios' : 'darwin';
  if (/Win/.test(text)) return 'win32';
  if (/Linux|X11|CrOS/.test(text)) return 'linux';
  return '';
}

export const clientOs = detectClientOs(typeof navigator === 'undefined' ? undefined : navigator);
/** 苹果键盘：Mac，以及外接键盘的 iPad / iPhone。 */
export const appleKeys = clientOs === 'darwin' || clientOs === 'ios';
/** 正在 OwlAgent 自己的 Mac 窗口里，不是浏览器。标记由窗口程序写在浏览器标识里。 */
export const macWindow = /OwlAgentMac\//.test(typeof navigator === 'undefined' ? '' : navigator.userAgent || '');

// ---------------------------------------------------------------- 快捷键

const APPLE: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃' };
const APPLE_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'];

/** 'Mod+Shift+O' → ['⇧', '⌘', 'O'] 或 ['Ctrl', 'Shift', 'O']。Mod 是主修饰键。 */
export function hotkeyParts(keys: string, apple = appleKeys): string[] {
  const parts = keys.split('+');
  if (!apple) return parts.map(k => (k === 'Mod' ? 'Ctrl' : k));
  const mods = APPLE_ORDER.filter(k => parts.includes(k)).map(k => APPLE[k]);
  return [...mods, ...parts.filter(k => !APPLE_ORDER.includes(k))];
}

/** 提示语里的写法：⌘J 或 Ctrl+J。 */
export function hotkeyLabel(keys: string, apple = appleKeys): string {
  return hotkeyParts(keys, apple).join(apple ? '' : '+');
}

/** 读屏软件用的 aria-keyshortcuts 写法。 */
export function hotkeyAria(keys: string, apple = appleKeys): string {
  return keys.replace('Mod', apple ? 'Meta' : 'Control').replace('Ctrl', 'Control');
}

/** 新建对话的快捷键。Mac 上 Option+N 是变音符死键，教用户按 ⇧⌘O。 */
export const newChatKeys = appleKeys ? 'Mod+Shift+O' : 'Alt+N';

interface KeyLike {
  key: string; code?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean;
}

/**
 * 主修饰键是否按下，⌘ 和 Ctrl 都认。
 * 例外：Mac 的文本框里 Ctrl+K / B / F 是系统的编辑键，光标在文本框里时让给系统。
 */
export function modPressed(e: KeyLike, typing = false, apple = appleKeys): boolean {
  if (e.metaKey) return true;
  return !!e.ctrlKey && !(apple && typing);
}

/** Alt+N、Ctrl+Shift+O、⇧⌘O。Mac 上按 Option+N 时 key 是 Dead，改看物理键位。 */
export function isNewChatKey(e: KeyLike, typing = false, apple = appleKeys): boolean {
  if (e.altKey && !e.ctrlKey && !e.metaKey) return e.key.toLowerCase() === 'n' || (apple && e.code === 'KeyN');
  return !e.altKey && !!e.shiftKey && e.key.toLowerCase() === 'o' && modPressed(e, typing, apple);
}

// ---------------------------------------------------------------- 运行 OwlAgent 的电脑

const known = (os: unknown): os is HostOs => os === 'win32' || os === 'darwin' || os === 'linux';

// 登录后由后端告知。还没拿到时，本机访问说明浏览器和服务在同一台电脑，直接用浏览器的系统。
const reported = ref<HostOs>();
export function setHostOs(os: unknown): void {
  if (known(os)) reported.value = os;
}
export const hostOs = computed<HostOs | ''>(() => reported.value ?? (localAccess && known(clientOs) ? clientOs : ''));

const TEXT = {
  win32: {
    get restart() { return uiText('请双击安装目录里的「启动 OwlAgent.cmd」重新拉起。'); },
    get autostart() { return uiText('登录 Windows 时自动启动'); },
    get window() { return uiText('真 Edge 窗口'); },
    get source() { return uiText('C:\\Users\\you\\Desktop\\公司资料'); },
    get output() { return uiText('D:\\知识库成品'); },
    get folder() { return uiText('D:\\公司资料'); },
    get animation() { return uiText('D:\\三维动画'); },
    get backup() { return uiText('D:\\OwlAgent备份'); },
  },
  darwin: {
    get restart() { return uiText('请重新打开「应用程序」里的 OwlAgent。'); },
    get autostart() { return uiText('登录 Mac 时自动启动'); },
    get window() { return uiText('真浏览器窗口'); },
    get source() { return uiText('/Users/you/Desktop/公司资料'); },
    get output() { return uiText('/Users/you/Documents/知识库成品'); },
    get folder() { return uiText('/Users/you/Documents/公司资料'); },
    get animation() { return uiText('/Users/you/Movies/三维动画'); },
    get backup() { return uiText('/Volumes/移动硬盘/OwlAgent备份'); },
  },
  linux: {
    get restart() { return uiText('请在安装目录运行 ./owlagent.sh start 重新启动。'); },
    get autostart() { return uiText('登录 Linux 时自动启动'); },
    get window() { return uiText('真浏览器窗口'); },
    get source() { return uiText('/home/you/桌面/公司资料'); },
    get output() { return uiText('/home/you/文档/知识库成品'); },
    get folder() { return uiText('/home/you/文档/公司资料'); },
    get animation() { return uiText('/home/you/视频/三维动画'); },
    get backup() { return uiText('/mnt/backup/OwlAgent备份'); },
  },
  unknown: {
    get restart() { return uiText('请在运行 OwlAgent 的电脑上重新启动它。'); },
    get autostart() { return uiText('登录系统时自动启动'); },
    get window() { return uiText('真浏览器窗口'); },
    get source() { return uiText('资料文件夹的完整路径'); },
    get output() { return uiText('成品文件夹的完整路径'); },
    get folder() { return uiText('资料文件夹的完整路径'); },
    get animation() { return uiText('动画文件夹的完整路径'); },
    get backup() { return uiText('备份文件夹的完整路径'); },
  },
} as const;

export function hostTextFor(os: HostOs | '') {
  return TEXT[os || 'unknown'];
}
export const hostText = computed(() => hostTextFor(hostOs.value));
