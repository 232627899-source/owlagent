import { computed, onBeforeUnmount, onMounted, shallowRef, watch, type Ref } from 'vue';
import { useAuthStore } from '../../stores/auth';
import { parseModelPrefs, type ModelPrefs } from './modelCatalog';

const eventName = 'owlagent:model-preferences';
const empty = (): ModelPrefs => ({ stars: [], recent: [] });

// 配置页和对话选择器共用一份收藏。代登录时不触碰本人的浏览器偏好。
export function useModelPreferences(role: Ref<string>) {
  const auth = useAuthStore();
  const scope = computed(() => auth.user?.username && !auth.isImpersonating
    ? 'owlagent.modelPicker.v1.' + JSON.stringify([auth.user.username, role.value]) : '');
  const prefs = shallowRef<ModelPrefs>(empty());
  let memoryOnly = false;
  function readPrefs() {
    if (!scope.value || memoryOnly) return;
    try { prefs.value = parseModelPrefs(localStorage.getItem(scope.value)); }
    catch { memoryOnly = true; }
  }
  watch(scope, () => {
    prefs.value = empty();
    memoryOnly = false;
    readPrefs();
  }, { flush: 'sync', immediate: true });
  function onStorage(e: StorageEvent) {
    if (!e.key || e.key === scope.value) readPrefs();
  }
  function update(e: Event) {
    const { key, value } = (e as CustomEvent<{ key: string; value: ModelPrefs }>).detail;
    if (key === scope.value) prefs.value = value;
  }
  onMounted(() => {
    window.addEventListener('storage', onStorage);
    window.addEventListener(eventName, update);
  });
  onBeforeUnmount(() => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(eventName, update);
  });
  function save(value: ModelPrefs) {
    prefs.value = value;
    if (!scope.value) return;
    if (!memoryOnly) {
      try { localStorage.setItem(scope.value, JSON.stringify(value)); }
      catch { memoryOnly = true; }
    }
    window.dispatchEvent(new CustomEvent(eventName, { detail: { key: scope.value, value } }));
  }
  function setStars(keys: string[], on?: boolean) {
    readPrefs();
    const { stars, recent } = prefs.value;
    const changed = new Set(keys);
    const rest = stars.filter(k => !changed.has(k));
    save({ stars: (on ?? !stars.includes(keys[0])) ? [...changed, ...rest] : rest, recent });
  }
  function remember(key: string) {
    readPrefs();
    const { stars, recent } = prefs.value;
    save({ stars, recent: [key, ...recent.filter(k => k !== key)].slice(0, 12) });
  }
  function remap(keys: Map<string, string | null>) {
    readPrefs();
    const change = (items: string[]) => [...new Set(items.map(k => keys.has(k) ? keys.get(k) : k)
      .filter((k): k is string => !!k))];
    save({ stars: change(prefs.value.stars), recent: change(prefs.value.recent) });
  }
  return { scope, prefs, readPrefs, setStars, toggleStar: (key: string) => setStars([key]), remember, remap };
}
