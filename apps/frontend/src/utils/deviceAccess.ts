import { ui as uiText } from '../i18n/ui.js';
import { macWindow } from './platform.js';

// 地址只用于解释界面中的“本机”。授权和部署类型始终由后端判定。
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]'
    || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export const localAccess = typeof location !== 'undefined' && isLoopbackHost(location.hostname);
export const serviceHost = localAccess ? '本机' : 'OwlAgent 服务器';

/** Mac 窗口里没有地址栏，也不是浏览器，下面几处的说法要跟着换。inShell 平时不用传。 */
export function microphoneProblem(inShell = macWindow): string {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return uiText('当前页面不是安全上下文，浏览器无法使用麦克风。请用管理员提供的 HTTPS 地址访问，或在运行 OwlAgent 的电脑上用本机地址打开。');
  }
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return inShell
      ? uiText('这个窗口用不了麦克风。请在「文件」菜单里选「在浏览器中打开」，到浏览器里录音。')
      : uiText('当前浏览器未提供录音功能，请检查设备或浏览器设置。');
  }
  return '';
}

// 浏览器自己没拿到系统授权时，报的也是 NotAllowedError，只能从说明文字里区分。
function deniedBySystem(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: string; message?: string };
  return name === 'NotAllowedError' && /by system/i.test(message || '');
}

/** os 是浏览器所在电脑的系统，取 utils/platform 的 clientOs。 */
export function microphoneError(error: unknown, os = '', inShell = macWindow): string {
  const name = (error as { name?: string })?.name;
  if (name === 'NotFoundError') return uiText('没有找到麦克风，请连接输入设备后重试。');
  if (name === 'NotReadableError') return uiText('无法读取麦克风，请检查设备是否被其他程序占用。');
  if (inShell) return uiText('请打开「系统设置 → 隐私与安全性 → 麦克风」，勾选 OwlAgent，再重新打开 OwlAgent。');
  if (deniedBySystem(error)) {
    return os === 'darwin'
      ? uiText('macOS 没有允许这个浏览器使用麦克风。请打开「系统设置 → 隐私与安全性 → 麦克风」，勾选正在用的浏览器，再重启浏览器。')
      : uiText('系统没有允许这个浏览器使用麦克风。请在系统的隐私设置里允许后，重启浏览器。');
  }
  return uiText('打不开麦克风，请在浏览器地址栏允许本页使用麦克风。');
}

/**
 * 开始录屏失败的说明。浏览器里用户在共享弹窗点了取消时返回空，不当错误。
 * Mac 窗口分不清是用户取消还是系统不让录，一律指到浏览器去录，免得点了没反应。
 */
export function captureProblem(error: unknown, os = '', inShell = macWindow): string {
  const { name, message } = (error ?? {}) as { name?: string; message?: string };
  if (inShell && (name === 'NotAllowedError' || name === 'AbortError')) return uiText('这个窗口没能开始录屏，请点「用浏览器打开来录」。');
  if (deniedBySystem(error)) {
    return os === 'darwin'
      ? uiText('macOS 没有允许这个浏览器录制屏幕。请打开「系统设置 → 隐私与安全性 → 录屏与系统录音」（旧版叫「屏幕录制」），勾选正在用的浏览器，再重启浏览器。')
      : uiText('系统没有允许这个浏览器录制屏幕。请在系统的隐私设置里允许后，重启浏览器。');
  }
  if (name === 'NotAllowedError' || name === 'AbortError') return '';
  const text = uiText('无法开始录屏：') + (message || name || uiText('未知错误'));
  if (os === 'linux' && (name === 'NotFoundError' || name === 'NotReadableError')) {
    return text + uiText('。Wayland 桌面共享屏幕要靠 PipeWire 和 xdg-desktop-portal，请确认两者已安装并在运行。');
  }
  return text;
}

/** 勾了系统声音却没录到时的补充说明。整屏的系统声音要看浏览器和系统版本支不支持。 */
export function systemAudioNote(os: string): string {
  if (os !== 'darwin' && os !== 'linux') return '';
  return uiText('如果弹窗里没有这个勾，说明这个浏览器在{0}上录不了整屏的系统声音，可以改成共享「某个标签页」，或者录麦克风。', [os === 'darwin' ? ' macOS ' : ' Linux ']);
}

// 浏览器的权限对话框无法通过 AbortSignal 取消。离开页面后才获准的流必须立即释放。
export function requestMicrophone(signal: AbortSignal): Promise<MediaStream | null> {
  return navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
    if (!signal.aborted) return stream;
    for (const track of stream.getTracks()) track.stop();
    return null;
  });
}
