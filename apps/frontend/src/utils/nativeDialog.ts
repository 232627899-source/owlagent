import { onBeforeUnmount, type Ref } from 'vue';
import { isImeEvent } from './panelStack';

/**
 * 原生弹窗（<dialog> + showModal）的打开、关闭和 Esc。
 *
 * 模板上的 @cancel.self.prevent 只拦得住一次。拦过以后，用户没点击也没打字就再按 Esc，浏览器会直接关掉弹窗。
 * 组件不知道它关了：没保存的内容看不见，入口也点不开。所以：
 *   · 按键这一步就拦下 Esc，交给组件决定关不关；
 *   · 仍被浏览器关掉的，马上重新打开。
 * @cancel.self.prevent 仍要写，安卓的返回手势走那条路。
 */
interface Shown { escape: () => void }
const shown: Shown[] = []; // 后打开的在后面
let handled = false; // 这次按下的 Esc 已经交给弹窗了

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || isImeEvent(e)) return;
  if (!e.repeat) handled = false;
  const top = shown.at(-1);
  if (!top && !handled) return;
  // 背后的面板也在听 Esc。焦点落在页面空白处时，它们会连同弹窗里没保存的内容一起关掉。
  e.stopImmediatePropagation();
  const box = e.target as HTMLInputElement | null;
  if (!e.repeat && box?.type === 'search' && box.value) {
    handled = true;
    return; // 浏览器自带的搜索框有字时，先清空文字，不关弹窗
  }
  e.preventDefault();
  if (e.repeat) return; // 按住不放只算一次。弹窗关掉以后也不算，免得接着关下面那层
  handled = true;
  top?.escape();
}

/** 程序启动时调用，要排在所有面板的 Esc 监听前面。 */
export function installDialogEsc(): void {
  window.addEventListener('keydown', onKeydown, true);
}

/** escape：按 Esc 时做什么。有没保存的内容就先问，不能直接关。 */
export function useNativeDialog(dialog: Readonly<Ref<HTMLDialogElement | undefined>>, escape: () => void) {
  const entry: Shown = { escape };
  function forget(): void {
    const i = shown.indexOf(entry);
    if (i >= 0) shown.splice(i, 1);
  }
  /** 浏览器自己关掉的，重新打开。组件自己关的已经先从 shown 里去掉了。 */
  function reopen(): void {
    if (shown.includes(entry)) show();
  }
  function show(): void {
    const el = dialog.value;
    if (!el) return;
    if (!el.open) el.showModal();
    el.addEventListener('close', reopen);
    forget();
    shown.push(entry);
  }
  function hide(): void {
    forget();
    dialog.value?.close();
  }
  onBeforeUnmount(hide);
  return { show, hide };
}
