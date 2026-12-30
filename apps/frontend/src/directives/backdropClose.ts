import type { Directive } from 'vue';
import { focusDialog, loopTab, returnFocus } from '../utils/focusScope';
import { isImeEvent, isTypingTarget } from '../utils/panelStack';

/**
 * v-backdrop-close —— 遮罩"点空白处关闭"，但只在 **按下与松开都落在遮罩背景本身** 时才关闭。
 *
 * 起因（用户反馈）：原来用 @click.self 关闭，浏览器的 click 会在"按下点"和"松开点"
 * 的共同祖先上触发——于是在面板内按下鼠标、拖到面板外松开，click 落在遮罩上，面板被误关。
 * 用户在输入框里选字、或不小心拖一下就经常误关设置页，体验很差。
 *
 * 本指令分别监听 mousedown / mouseup：
 *   · mousedown 必须发生在遮罩本身（e.target === el）才记一笔"起点在背景"；
 *   · mouseup 也必须在遮罩本身，且起点也在背景，才真正关闭。
 * 任一端落在面板内都不关闭——彻底杜绝误关。
 *
 * 用法：<div class="overlay" v-backdrop-close="() => $emit('close')"> …面板… </div>
 * 绑定值是关闭回调（如 () => $emit('close') / () => emit('cancel')）。
 *
 * v-focus-layer —— 点空白处不该关的整屏层用它（剪辑器、群聊房间、编辑表单、看大图）。
 *   · 不带值：只管焦点。Esc 仍由这一层自己或首页的关闭链处理；
 *   · 带回调：按 Esc 时调用它，下面的面板不会跟着关。
 *
 * 凡是盖在别的弹层上面的层，都要挂这两个指令里的一个。不挂的话，Tab 会把焦点拉回被盖住的那层。
 */
interface LayerEl extends HTMLElement {
  __bdDownOnSelf?: boolean;
  __bdDown?: (e: MouseEvent) => void;
  __bdUp?: (e: MouseEvent) => void;
  __bdKey?: (e: KeyboardEvent) => void;
  __bdClose?: () => void;
  __bdOpener?: HTMLElement | null;
}
type CloseBinding = { value?: () => void };

// 弹窗栈：后打开的在上面。多层叠加时（如设置页上再开确认框），Tab 只在最上面那层里转，Esc 只关最上面那层。
const bdStack: LayerEl[] = [];

const isNativeDialog = (el: HTMLElement): boolean => el instanceof HTMLDialogElement;
/** 原生 dialog 由浏览器管焦点，嵌在页面里的面板（语音合成）不是弹层，这两种不接管。 */
function managesFocus(el: HTMLElement): boolean {
  return !isNativeDialog(el) && getComputedStyle(el).position !== 'static';
}
// 录屏面板收起后仍留在页面里继续录，藏着的那层不参与判断。
function isOpen(el: HTMLElement): boolean {
  return el.getClientRects().length > 0 && (isNativeDialog(el) || managesFocus(el));
}
function topLayer(): LayerEl | undefined {
  return bdStack.filter(isOpen).pop();
}
/** 归 Esc 管的层。只管焦点的层不算，Esc 照旧落到它下面那层。 */
function closableLayers(): LayerEl[] {
  return bdStack.filter(el => el.__bdClose && isOpen(el));
}

/** 正开着几层能用 Esc 关的弹层。 */
export function overlayDepth(): number {
  return closableLayers().length;
}

function keepTabInside(e: KeyboardEvent, el: LayerEl): void {
  // 上面另开着原生弹窗：这一层此刻点不动也聚焦不了，交给浏览器。
  if ([...document.querySelectorAll('dialog[open]')].some(dialog => !dialog.contains(el))) return;
  // 焦点在挂到 body 下的菜单、浮层里，由它们自己处理。同样挂在 body 下、但已登记的层不在此列。
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && !active.closest('#app') && !bdStack.some(layer => layer.contains(active))) return;
  loopTab(e, el);
}

function onLayerKey(e: KeyboardEvent, el: LayerEl): void {
  if ((e.key !== 'Escape' && e.key !== 'Tab') || isImeEvent(e) || e.defaultPrevented) return;
  if (e.key === 'Tab') {
    if (topLayer() === el && managesFocus(el) && !e.ctrlKey && !e.metaKey && !e.altKey) keepTabInside(e, el);
    return;
  }
  // Esc 关闭（用户 2026-08-15：全系统 30 个弹窗按 Esc 都没反应——在统一指令里补一处、全部弹窗一次全好）。
  //   与点遮罩同一条关闭回调；非输入法组合中才关（中文输入法选词的 Esc 不误关弹窗）；只关栈顶那层。
  if (closableLayers().pop() !== el) return; // 不是栈顶（上面还有更近的弹窗）→ 让给它
  const active = document.activeElement as HTMLElement | null;
  if (isTypingTarget(active) || active?.isContentEditable) return;
  e.preventDefault();
  e.stopImmediatePropagation(); // 吃掉本次 Esc，防止同一按键顺延关闭下层面板
  el.__bdClose?.();
}

const layerHooks = {
  created(el: LayerEl): void {
    el.__bdOpener = document.activeElement as HTMLElement | null;
  },
  mounted(el: LayerEl, binding: CloseBinding): void {
    el.__bdClose = binding.value;
    el.__bdKey = (e: KeyboardEvent) => onLayerKey(e, el);
    window.addEventListener('keydown', el.__bdKey);
    // 里外两层一起挂载时，Vue 先通知里层。外层要排到它下面。
    const inner = bdStack.findIndex(layer => el.contains(layer));
    bdStack.splice(inner < 0 ? bdStack.length : inner, 0, el);
    if (managesFocus(el)) {
      // 面板自己在 onMounted 里选中输入框的，照它的来。
      queueMicrotask(() => {
        if (topLayer() === el && !el.contains(document.activeElement)) focusDialog(el);
      });
    }
  },
  updated(el: LayerEl, binding: CloseBinding): void {
    el.__bdClose = binding.value;
  },
  beforeUnmount(el: LayerEl): void {
    if (el.__bdKey) window.removeEventListener('keydown', el.__bdKey);
    const i = bdStack.indexOf(el);
    if (i >= 0) bdStack.splice(i, 1);
    if (!managesFocus(el)) el.__bdOpener = null;
  },
  unmounted(el: LayerEl): void {
    const opener = el.__bdOpener;
    el.__bdOpener = null;
    if (!opener) return;
    returnFocus(opener);
    // 打开它的控件已经不在，或被停用了：落到下面那层弹层上，不留在页面空白处。
    const below = topLayer();
    if (document.activeElement === document.body && below && managesFocus(below)) focusDialog(below);
  },
};

export const vFocusLayer: Directive<LayerEl, (() => void) | undefined> = layerHooks;

export const vBackdropClose: Directive<LayerEl, (() => void) | undefined> = {
  ...layerHooks,
  mounted(el, binding) {
    el.__bdDown = (e: MouseEvent) => {
      // 只认遮罩背景本身；按在面板内（子元素）不算
      el.__bdDownOnSelf = e.target === el;
    };
    el.__bdUp = (e: MouseEvent) => {
      if (el.__bdDownOnSelf && e.target === el) el.__bdClose?.();
      el.__bdDownOnSelf = false;
    };
    el.addEventListener('mousedown', el.__bdDown);
    el.addEventListener('mouseup', el.__bdUp);
    layerHooks.mounted(el, binding);
  },
  beforeUnmount(el) {
    if (el.__bdDown) el.removeEventListener('mousedown', el.__bdDown);
    if (el.__bdUp) el.removeEventListener('mouseup', el.__bdUp);
    layerHooks.beforeUnmount(el);
  },
};

// 让 vue-tsc 认得模板里的全局指令（在 main.ts 用 app.directive 注册）
declare module 'vue' {
  interface GlobalDirectives {
    vBackdropClose: typeof vBackdropClose;
    vFocusLayer: typeof vFocusLayer;
  }
}
