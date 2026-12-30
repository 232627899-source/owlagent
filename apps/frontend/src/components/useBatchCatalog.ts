import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import { getToolCatalog, type ToolUnit } from '../api/tools';

function validCatalog(list: ToolUnit[]): boolean {
  if (!Array.isArray(list) || !list.length) return false;
  const seen = new Set<string>();
  for (const unit of list) {
    if (!unit || typeof unit.id !== 'string' || !unit.id.trim() || unit.id.trim() !== unit.id ||
        seen.has(unit.id) || typeof unit.label !== 'string' || !unit.label.trim() ||
        typeof unit.category !== 'string' || !unit.category.trim() || typeof unit.desc !== 'string' ||
        !['safe', 'medium', 'high'].includes(unit.risk)) return false;
    seen.add(unit.id);
  }
  return true;
}

/** 每次批量授权重新读取。取消、离开或切换身份后，旧响应不能覆盖新选择。 */
export function useBatchCatalog(active: Readonly<Ref<boolean>>, load = getToolCatalog) {
  const catalog = ref<ToolUnit[]>([]);
  const enabled = ref<Record<string, boolean>>({});
  const state = ref<'idle' | 'loading' | 'failed' | 'ready'>('idle');
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function stop() {
    const previous = pending;
    pending = undefined;
    clearTimeout(timer);
    previous?.abort();
  }
  function reset() {
    stop();
    state.value = 'idle';
    catalog.value = [];
    enabled.value = {};
  }
  function setAll(on: boolean) {
    enabled.value = Object.fromEntries(catalog.value.map(unit => [unit.id, on]));
  }
  async function retry() {
    if (disposed || !active.value || pending || state.value === 'ready') return;
    const request = new AbortController();
    pending = request;
    state.value = 'loading';
    // apiGet 接收外部 signal 时由调用方负责超时。保留默认两分钟，并兼容无 AbortSignal.any 的浏览器。
    timer = setTimeout(() => {
      if (pending !== request) return;
      stop();
      state.value = 'failed';
    }, 120_000);
    try {
      const result = await load(request.signal);
      if (pending !== request) return;
      if (!validCatalog(result?.catalog)) {
        state.value = 'failed';
        return;
      }
      catalog.value = result.catalog;
      setAll(true);
      state.value = 'ready';
    } catch {
      if (pending === request) state.value = 'failed';
    } finally {
      if (pending === request) {
        clearTimeout(timer);
        pending = undefined;
      }
    }
  }
  watch(active, open => open ? void retry() : reset(), { immediate: true, flush: 'sync' });
  onScopeDispose(() => { disposed = true; reset(); });

  // 空数组是用户明确全选后的有效提交值，null 表示不能提交。
  const disabledUnits = computed(() => state.value === 'ready' && active.value
    ? catalog.value.filter(unit => !enabled.value[unit.id]).map(unit => unit.id)
    : null);
  return { catalog, enabled, state, retry, setAll, disabledUnits };
}
