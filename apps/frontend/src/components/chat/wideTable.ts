import { ui as uiText, uiLocale } from '../../i18n/ui.js';
import { watch, type ObjectDirective } from 'vue';

/** 只处理已经生成完的宽表格。菜单是滚动容器的同级元素，横向滚动时入口不跟着移走。 */
export function wideTableReader(open: (table: HTMLTableElement) => void): ObjectDirective<HTMLElement, string> {
  const observers = new WeakMap<HTMLElement, () => void>();
  function clear(el: HTMLElement) {
    observers.get(el)?.();
    observers.delete(el);
  }
  function attach(el: HTMLElement, text: string) {
    clear(el);
    if (!text || !text.includes('|')) return;
    const tables = el.querySelectorAll<HTMLTableElement>('.table-scroll > table');
    if (!tables.length) return;
    const tools = Array.from(tables, table => {
      const frame = table.parentElement!;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'table-reader-open';
      button.hidden = true;
      button.setAttribute('aria-haspopup', 'dialog');
      const label = document.createElement('span');
      const action = document.createElement('span');
      button.append(label, action);
      button.onclick = () => open(table);
      frame.before(button);
      return { frame, table, button, label, action };
    });
    // 这些按钮由指令创建，不参与 Vue 模板更新。只改标签，保留原消息、滚动位置和焦点。
    const stop = watch(uiLocale, () => {
      for (const { frame, table, button, label, action } of tools) {
        label.textContent = uiText('{0}列 · 可横向滚动', [table.rows[0]?.cells.length ?? 0]);
        action.textContent = uiText('展开表格');
        if (!button.hidden) frame.setAttribute('aria-label', uiText('可左右滚动的表格'));
      }
    }, { immediate: true });
    function resetFrame(frame: HTMLElement) {
      frame.removeAttribute('tabindex');
      frame.removeAttribute('role');
      frame.removeAttribute('aria-label');
    }
    // 显示入口会改变外层消息高度。下一帧再修改布局，避免同一帧丢掉会话区的尺寸通知。
    let pending = 0;
    function update() {
      pending = 0;
      for (const { frame, button } of tools) {
        const wide = frame.scrollWidth > frame.clientWidth + 1;
        if (button.hidden === !wide) continue;
        button.hidden = !wide;
        if (wide) {
          frame.tabIndex = 0;
          frame.setAttribute('role', 'region');
          frame.setAttribute('aria-label', uiText('可左右滚动的表格'));
        } else resetFrame(frame);
      }
    }
    const observe = new ResizeObserver(() => {
      if (!pending) pending = requestAnimationFrame(update);
    });
    for (const { frame, table } of tools) {
      observe.observe(frame);
      observe.observe(table);
    }
    observers.set(el, () => {
      stop();
      observe.disconnect();
      cancelAnimationFrame(pending);
      for (const { frame, button } of tools) {
        button.remove();
        resetFrame(frame);
      }
    });
  }
  return {
    mounted: (el, { value }) => attach(el, value),
    updated(el, { value, oldValue }) {
      if (value !== oldValue) attach(el, value);
    },
    beforeUnmount: clear,
  };
}
