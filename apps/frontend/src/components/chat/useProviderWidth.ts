import { computed, ref, type Ref } from 'vue';

const storageKey = 'owlagent.modelPicker.providerWidth.v1';
const min = 144;

function readWidth() {
  try {
    const value = Number(localStorage.getItem(storageKey));
    return Number.isFinite(value) && value >= min ? value : null;
  } catch {
    return null;
  }
}

export function useProviderWidth(container: Ref<number>) {
  // 只保存主动调整过的宽度。弹窗受窗口大小限制时暂时收窄，不覆盖用户的选择。
  const preferred = ref(readWidth());
  const max = computed(() => Math.max(min, Math.min(Math.floor(container.value * .6), container.value - 300)));
  const clamp = (n: number) => Math.round(Math.min(max.value, Math.max(min, n)));
  const width = computed(() => clamp(preferred.value ?? Math.min(216, Math.round(container.value * .3))));
  const dragging = ref(false);
  let drag: { scale: number; id: number; x: number; start: number; before: number | null } | undefined;

  function save(value: number | null) {
    preferred.value = value;
    try {
      if (value == null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(value));
    } catch { /* 禁用本地存储时仍可调整当前弹窗。 */ }
  }
  function start(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0 || drag) return;
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    handle.focus({ preventScroll: true });
    drag = { scale: handle.currentCSSZoom || 1, id: e.pointerId, x: e.clientX, start: width.value, before: preferred.value };
    dragging.value = true;
  }
  function move(e: PointerEvent) {
    if (drag?.id === e.pointerId) preferred.value = clamp(drag.start + (e.clientX - drag.x) / drag.scale);
  }
  function finish(e: PointerEvent) {
    if (drag?.id !== e.pointerId) return;
    const result = clamp(drag.start + (e.clientX - drag.x) / drag.scale);
    if (result === drag.start) preferred.value = drag.before;
    else save(result);
    drag = undefined;
    dragging.value = false;
  }
  function cancel(e?: PointerEvent) {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    preferred.value = drag.before;
    drag = undefined;
    dragging.value = false;
  }
  function key(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
    if (drag && e.key === 'Escape') cancel();
    else if (drag) return;
    else if (e.key === 'Enter') save(null);
    else if (e.key === 'Home') save(min);
    else if (e.key === 'End') save(max.value);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      save(clamp(width.value + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 32 : 12)));
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  return { width, min, max, dragging, start, move, finish, cancel, key, reset: () => save(null) };
}
