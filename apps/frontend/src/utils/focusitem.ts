import { getCurrentScope, nextTick, onScopeDispose, type Ref } from 'vue';

// 列表切换时取消原先的定位，避免高亮落到新列表中同名的条目上。
export function createFocusHighlight(
  highlightId: Ref<string | null>,
  domIdPrefix: string,
  scroll: ScrollIntoViewOptions = { behavior: 'smooth', block: 'center' },
) {
  let timer: number | undefined;
  let disposed = false;
  if (getCurrentScope()) onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
  });
  return function focus(newId: string | undefined): void {
    if (!newId || disposed) return;
    clearTimeout(timer);
    highlightId.value = newId;
    nextTick(() => {
      if (!disposed && highlightId.value === newId) document.getElementById(domIdPrefix + newId)?.scrollIntoView(scroll);
    });
    timer = window.setTimeout(() => {
      if (highlightId.value === newId) highlightId.value = null;
    }, 2500);
  };
}
