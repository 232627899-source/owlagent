// 弹层关闭链（2026-08-23 从 ChatHome.vue 拆出·方案 7.8 状态下沉第四片）。
// BUG-11（黑盒报告「Esc 弹层栈不一致」）修复的链序**唯一处**：Esc 一次只关一层、按链序命中即返回——
// 链序本身留在组件的 escChain 数组里（改一处即全改），这里提供可独立单测的判定/关闭原语。
import { type Ref } from 'vue';

/** 链上的一层：名字 + 怎么判开 + 怎么关。
 *  canClose / onCloseRequested（T172·2026-09-05）＝这一层自己带「未保存守卫」时的两只可选钩子：
 *  canClose 返回 false 就**只请它自己弹确认**、绝不替它关掉——这枚 Esc 一样算「被这一层吃掉」
 *  （返回 true·绝不顺延去关后面那层，否则一枚 Esc 关两层就是 BUG-11 复发）。 */
export interface EscLayer {
  readonly name: string;
  readonly isOpen: () => boolean;
  readonly close: () => void;
  readonly canClose?: () => boolean;
  readonly onCloseRequested?: () => void;
}

/** 未保存守卫钩子（供 boolLayer / valueLayer 末参传入·不传＝与加钩子之前逐字等价）。 */
export interface EscLayerHooks {
  readonly canClose?: () => boolean;
  readonly onCloseRequested?: () => void;
}

/** BUG-11 铁律：Esc 一次只关**一层**——按链序找第一个开着的关掉即返回（后面的绝不动）；
 *  全关着返回 false（调用方继续走自己的链/什么都不做）。 */
export function runEscCloseChain(layers: readonly EscLayer[]): boolean {
  for (const l of layers) {
    if (l.isOpen()) {
      // T172：这一层说「现在还不能关」（有没落盘的改动）→ 只请它自己弹确认条，绝不替它关掉；
      //   仍然返回 true＝这枚 Esc 到此为止，绝不顺延去关后面那层（一枚 Esc 关两层正是 BUG-11 本身）。
      if (l.canClose && !l.canClose()) {
        l.onCloseRequested?.();
        return true;
      }
      l.close();
      return true;
    }
  }
  return false;
}

/** 布尔开合层（绝大多数面板：show* = ref(false)，关＝置 false）。 */
export function boolLayer(name: string, r: Ref<boolean>, hooks?: EscLayerHooks): EscLayer {
  return {
    name,
    isOpen: () => r.value === true,
    close: () => {
      r.value = false;
    },
    ...hooks,
  };
}

/** 有值即开的层（会话日志/画布这类 string 状态），关＝置回空值（'' 或 null）。 */
export function valueLayer<T>(name: string, r: Ref<T>, empty: T, hooks?: EscLayerHooks): EscLayer {
  return {
    name,
    isOpen: () => !!r.value,
    close: () => {
      r.value = empty;
    },
    ...hooks,
  };
}

/** 正在输入类元素（输入框/文本域/下拉）里打字时，Esc 交给字段自身（取消编辑/收起候选），
 *  不关闭整个面板——避免丢已输入内容。tagName 大小写都认（真实 DOM 给大写）。 */
export function isTypingTarget(el: { tagName?: string } | null | undefined): boolean {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** 这次按键归输入法：正在拼字，或刚用回车确认候选词。
 *  Safari 先结束拼字再发 keydown，isComposing 已是 false，只剩 keyCode 229 可以认。 */
export function isImeEvent(e: { isComposing?: boolean; keyCode?: number }): boolean {
  return !!e.isComposing || e.keyCode === 229;
}

/** 回车提交守卫（与 isTypingTarget 同族·键盘守卫）：中文输入法用回车「确认候选词」时不该当成「发起提交」——
 *  isComposing / keyCode 229 直接放行不触发，其余回车才执行 fn。七个输入场景（对话/侧栏/群聊/知识库/记忆/共享库/品牌）
 *  原先各写一份同一守卫，统一收口这一处（同一逻辑只留一处）。 */
export function onEnter(e: KeyboardEvent, fn: () => void): void {
  if (isImeEvent(e)) return;
  fn();
}

/** Esc 守卫：拼字时按 Esc 是取消候选词，不关面板、不清空输入。必须绑在 keydown 上，
 *  松键时拼字已经结束，分辨不出来。处理过的 Esc 不再往外传，免得一次关两层。 */
export function onEscape(e: KeyboardEvent, fn: () => void): void {
  if (isImeEvent(e) || e.defaultPrevented) return;
  e.preventDefault();
  e.stopPropagation();
  fn();
}
