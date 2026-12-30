import { ui as uiText, uiLocale } from '../../i18n/ui.js';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue';
import { useModelUpdates } from './useModelUpdates';
import { modelKey } from './modelCatalog';
import { useModelPreferences } from './useModelPreferences';
import { apiGet, apiPost, type ApiError } from '../../api/client';
import type { ModelExpectation } from '../../api/chat';
import { useAuthStore } from '../../stores/auth';

export interface ModelGroup { id: string; name: string; type: string; models: string[] }
interface ReasoningLevel { key: string; label: string; hint: string }
export interface BlockedChatChoice { providerId: string; model: string; reason: string; suggestion?: string }
interface PickerState {
  blockedChat?: BlockedChatChoice;
  workspace?: string;
  routing?: string;
  activeRoleId?: string;
  current: { providerId: string; providerName: string; model: string } | null;
  reasoning: { kind: string; label?: string; note?: string; level: string; levels: ReasoningLevel[] };
  groups: ModelGroup[];
}

export const MODEL_PICKER: InjectionKey<ReturnType<typeof useModelPicker>> = Symbol('model-picker');

// 每次进入工作区只创建一次。恢复历史对话会替换输入框，账号和角色切换才需要丢弃模型状态。
export function useModelPicker(roleId: Ref<string>) {
  const auth = useAuthStore();
  let disposed = false;
  const state = shallowRef<PickerState | null>(null);
  const loading = ref(true);
  const selection = shallowRef<Promise<boolean>>();
  const saving = computed(() => !!selection.value);
  const err = ref('');
  /** 当前打开的是哪一枚芯片的浮层（'' ＝ 都关着）。 */
  const menu = ref<'' | 'model' | 'reasoning'>('');
  // 浏览器偏好只保存服务商标识与型号，按登录账号和角色隔离，代登时不读写本人收藏。
  // 以本页首次加载的角色为准。其他标签页改了角色时不能把新角色的配置套到当前草稿。
  let workspace: string | undefined;
  let privateChoice: ModelExpectation | undefined;
  let refreshPending = false;
  const announce = useModelUpdates(() => workspace, onModelChanged);
  const serverRole = ref<string>();
  const { scope, prefs, readPrefs, toggleStar, remember } = useModelPreferences(
    computed(() => serverRole.value ?? roleId.value),
  );
  watch(menu, () => { if (menu.value === 'model') readPrefs(); }, { flush: 'sync' });
  let lastLoad = 0;
  let errTimer: ReturnType<typeof setTimeout> | null = null;

  const level = computed(() => state.value?.reasoning.level || 'auto');
  function flashErr(msg: string) {
    if (disposed) return;
    err.value = msg;
    if (errTimer) clearTimeout(errTimer);
    errTimer = setTimeout(() => { err.value = ''; }, 6000);
  }

  let pending: AbortController | undefined;
  function cancelLoad() {
    pending?.abort();
    pending = undefined;
  }

  function staleRole() {
    cancelLoad();
    privateChoice = undefined;
    menu.value = '';
    state.value = null;
    loading.value = false;
    lastLoad = 0;
    flashErr(uiText('账号或角色已切换，请刷新页面后再选择。'));
  }

  function expected(): ModelExpectation | undefined {
    const current = state.value?.current;
    return workspace ? {
      workspace, providerId: current?.providerId ?? '', model: current?.model ?? '', routing: state.value?.routing,
    } : undefined;
  }

  // 没有管理权限的账号仍使用服务器分配。已显示过选择器却丢失角色时不能无条件发送。
  function expectedSelection() {
    if (!auth.can('models')) return auth.can('chat') ? privateChoice ?? null : undefined;
    return state.value ? expected() : null;
  }

  function acceptChoice(choice: Omit<PickerState, 'groups'> | undefined, id: string, model: string) {
    if (!choice || !state.value || choice.workspace !== workspace || choice.current?.providerId !== id ||
        choice.current.model !== model || !choice.routing || !Array.isArray(choice.reasoning?.levels)) return false;
    state.value = { ...state.value, current: choice.current, blockedChat: choice.blockedChat, reasoning: choice.reasoning, routing: choice.routing };
    return true;
  }

  async function handleSaveError(e: unknown, label: string) {
    if (disposed) return;
    const error = e as ApiError;
    if (error?.code === 'MODEL_SCOPE_CHANGED') return staleRole();
    if (error?.status === 409) await load();
    if (!disposed && state.value) flashErr(uiText(label) + (uiLocale.value === 'en' ? ' ' : '') + (error?.message || uiText('网络异常')));
  }

  async function load(showLoading = false) {
    const canPick = auth.can('models');
    if (pending || disposed || (!canPick && !auth.can('chat'))) return;
    const controller = pending = new AbortController();
    if (showLoading) loading.value = true;
    try {
      const signal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        : undefined;
      if (!canPick) {
        const r = await apiGet<{ workspace: string; routing: string }>('/api/chat/selection', { signal, timeoutMs: 15000 });
        if (pending !== controller) return;
        if (!r?.workspace || !r.routing) throw new Error(uiText('未取得对话配置'));
        if (workspace && workspace !== r.workspace) return staleRole();
        workspace = r.workspace;
        privateChoice = { workspace, routing: r.routing, providerId: '', model: '' };
        return;
      }
      const r = await apiGet<PickerState>('/api/models/chat-picker', { signal, timeoutMs: 15000 });
      if (pending !== controller) return;
      if (!r?.reasoning || !Array.isArray(r.reasoning.levels) || !Array.isArray(r.groups) ||
          r.groups.some(g => typeof g?.id !== 'string' || !g.id || typeof g.name !== 'string' || !Array.isArray(g.models) || g.models.some(m => typeof m !== 'string'))) {
        throw new Error(uiText('服务返回的模型列表不完整'));
      }
      if (workspace && r.workspace !== workspace) return staleRole();
      workspace = r.workspace;
      serverRole.value = r.activeRoleId;
      err.value = '';
      state.value = r;
      lastLoad = Date.now();
    } catch (e) {
      if (pending !== controller || controller.signal.aborted) return;
      lastLoad = 0;
      if (showLoading || !state.value || menu.value) flashErr(uiText('模型列表加载失败，点击模型重试。'));
    } finally {
      if (pending === controller) {
        pending = undefined;
        loading.value = false;
      }
    }
  }

  function toggle(which: 'model' | 'reasoning') {
    if (disposed || saving.value) return;
    if (!state.value) { void load(true); return; }
    if (menu.value === which) { menu.value = ''; return; }
    menu.value = which;
    // 打开时顺手刷新（>5 秒）：用户可能刚在「模型」面板里改过，绝不显示一份过期的清单。
    if (Date.now() - lastLoad > 5000) void load();
  }

  // 只有正在修改默认模型或推理强度时，发送才需要等待这一次保存。普通刷新不阻塞输入。
  let initialLoad: Promise<boolean> | undefined;
  function beginLoad() {
    initialLoad = load(true).then(() => !!state.value || !!privateChoice).finally(() => { initialLoad = undefined; });
  }
  function pendingSelection() {
    // 隐藏选择器的账号没有手动刷新按钮，首次网络失败时下次发送可以自行恢复。
    if (!auth.can('models') && auth.can('chat') && !privateChoice && !pending && !initialLoad && !disposed) beginLoad();
    return selection.value ?? initialLoad;
  }
  function saveSelection(label: string, submit: () => Promise<boolean>) {
    cancelLoad();
    err.value = '';
    selection.value = submit().catch(async e => {
      await handleSaveError(e, label);
      return false;
    }).finally(() => {
      selection.value = undefined;
      if (refreshPending) onModelChanged();
    });
    return selection.value;
  }

  function selected(id: string, model: string) {
    const c = state.value?.current;
    return c?.providerId === id && c.model === model;
  }

  function pickModel(g: ModelGroup, m: string) {
    if (disposed || saving.value || !state.value) return;
    const key = modelKey(g.id, m);
    const origin = scope.value;
    if (selected(g.id, m)) { remember(key); menu.value = ''; return; }
    return saveSelection('没切换成功，', async () => {
      const r = await apiPost<{ ok: boolean; choice?: Omit<PickerState, 'groups'> }>('/api/models/default', { providerId: g.id, model: m, expected: expected() }, { timeoutMs: 15000 });
      if (r?.ok !== true) throw new Error(uiText('未能确认当前对话模型'));
      if (disposed) return false;
      if (origin !== scope.value) { onModelChanged(); return false; }
      announce('chat');
      menu.value = '';
      if (!acceptChoice(r.choice, g.id, m)) {
        state.value = null;
        cancelLoad();
        await load(true);
      } // 必须核对服务商和型号。不同服务商可能提供同名模型。
      if (disposed || origin !== scope.value || !selected(g.id, m)) return false;
      remember(key);
      return true;
    });
  }

  function pickLevel(key: string) {
    if (disposed || saving.value || !state.value) return;
    const origin = scope.value;
    if (level.value === key) { menu.value = ''; return; }
    return saveSelection('推理档位未保存，', async () => {
      const r = await apiPost<{ ok?: boolean; level?: string; choice?: Omit<PickerState, 'groups'> }>('/api/models/reasoning', { level: key, expected: expected() }, { timeoutMs: 15000 });
      if (r?.ok !== true || !r.level) throw new Error(uiText('未能确认当前推理强度'));
      if (disposed) return false;
      if (origin !== scope.value) { onModelChanged(); return false; }
      if (!state.value) return false;
      announce('reasoning');
      const current = state.value.current;
      if (!current || !acceptChoice(r.choice, current.providerId, current.model)) {
        if (state.value.routing) await load(true);
        else state.value = { ...state.value, reasoning: { ...state.value.reasoning, level: r.level } };
      }
      menu.value = '';
      return !!state.value && level.value === key;
    });
  }

  // 保留已打开的搜索框和筛选条件。写入期间收到的通知在确认保存后合并处理。
  function onModelChanged() {
    if (disposed) return;
    refreshPending = saving.value;
    if (refreshPending) return;
    cancelLoad();
    if (auth.can('models')) void load(!state.value);
    else if (auth.can('chat')) beginLoad();
  }

  /** 窗口重新获得焦点时若清单已过 5 秒就刷一次（在「模型」面板里改完回到对话页，芯片立刻跟手）。 */
  function onWindowFocus() {
    if (!state.value || saving.value || document.visibilityState !== 'visible') return;
    if (Date.now() - lastLoad > 5000) void load();
  }

  onMounted(() => {
    if (auth.can('models') || auth.can('chat')) beginLoad();
    window.addEventListener('owlagent:model-scope-changed', staleRole);
    window.addEventListener('owlagent:model-changed', onModelChanged);
    window.addEventListener('focus', onWindowFocus);
  });
  onBeforeUnmount(() => {
    disposed = true;
    cancelLoad();
    window.removeEventListener('owlagent:model-scope-changed', staleRole);
    window.removeEventListener('owlagent:model-changed', onModelChanged);
    window.removeEventListener('focus', onWindowFocus);
    if (errTimer) clearTimeout(errTimer);
  });
  return { state, loading, saving, pendingSelection, expectedSelection, err, menu, level, toggle, pickModel, pickLevel, prefs, toggleStar };
}
