/**
 * 面板级开关（2026-10-18·「一切皆是插件」的最后一层）：
 * 面板注册表 PANEL_PLUGINS 已是 26 个面板的唯一真源，但一直**没有停用入口**——想要清爽菜单的人只能忍着。
 *
 * 边界（铁律 0）：
 *  · 只隐藏**入口**（设置分类/搜索），不删面板、不动权限、不动任何能力；
 *  · 三个核心面板（设置/插件/对话）**永不停用**——恢复入口本身就在里面，停了就找不回来；
 *  · 先读当前账号的本机副本，登录后再与服务端同步，保留较新的设置。
 */
import { ref } from 'vue';
import { useAuthStore } from '../stores/auth';
import { getPanelPrefs, putPanelPrefs } from '../api/panel-prefs';

export const PANEL_PREFS_KEY = 'owlagent.panels.disabled';

/** 永不停用的面板：设置（含恢复入口）、插件（本面板）、对话（没有任何替代入口）。 */
export const CORE_PANEL_KEYS: readonly string[] = ['settings', 'plugins', 'conversation'];

function sanitize(keys: unknown): string[] {
  const arr = Array.isArray(keys) ? keys : [];
  const out: string[] = [];
  for (const k of arr) {
    if (typeof k !== 'string') continue;
    const key = k.trim().slice(0, 80);
    if (!key || CORE_PANEL_KEYS.includes(key)) continue;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

let owner = '';
let revision = 0;
let storageKey = PANEL_PREFS_KEY;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
const sameAccount = (version: number) =>
  version === revision && (!owner || useAuthStore().user?.username === owner);

/** 本机那份（键 + 最后写入时刻）；旧格式（纯数组）按 at=0 读，升级零丢失。 */
export function readPanelPrefs(): { keys: string[]; at: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) || '[]') as unknown;
    if (Array.isArray(raw)) return { keys: sanitize(raw), at: 0 };
    const o = (raw ?? {}) as { keys?: unknown; at?: unknown };
    return { keys: sanitize(o.keys), at: Number(o.at) || 0 };
  } catch {
    return { keys: [], at: 0 }; // 脏数据一律回落「全开」，绝不让一个坏偏好把界面拦死
  }
}

export function readDisabledPanels(): string[] {
  return readPanelPrefs().keys;
}

export function writeDisabledPanels(keys: string[], at = Date.now()): string[] {
  const clean = sanitize(keys);
  try {
    localStorage.setItem(storageKey, JSON.stringify({ keys: clean, at }));
  } catch {
    /* 存不进去（隐私模式/配额满）：本轮仍按内存值生效，下次打开回默认 */
  }
  return clean;
}

/** 共享单例：设置分类/搜索/插件面板三处读同一个 ref，改一处三处即时生效。
 *  初值留空、由 initPanelPrefs() 从 localStorage 灌入——模块导入时不碰存储（测试与 SSR 都安全）。 */
export const disabledPanels = ref<string[]>([]);

// 本机旧版只有一个默认管理员。未标明所有者的偏好不用于其他账号，也不覆盖云端数据。
export function initPanelPrefs(username = '', localAdmin = false): void {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  revision++;
  owner = username;
  storageKey = owner ? PANEL_PREFS_KEY + '.' + owner : PANEL_PREFS_KEY;
  if (localAdmin && owner === 'admin') {
    try {
      if (localStorage.getItem(storageKey) === null) {
        const legacy = localStorage.getItem(PANEL_PREFS_KEY);
        if (legacy) {
          const parsed = JSON.parse(legacy);
          writeDisabledPanels(sanitize(Array.isArray(parsed) ? parsed : parsed?.keys), 0);
        }
      }
    } catch { /* 旧缓存不可用时从云端读取 */ }
  }
  disabledPanels.value = readDisabledPanels();
}

function pushToServer(at: number): void {
  if (pushTimer) clearTimeout(pushTimer);
  const version = revision;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (!sameAccount(version)) return;
    void putPanelPrefs(disabledPanels.value, at).then((saved) => {
      // 服务器可能已经收到别的设备更新的设置。请求发出后若又编辑或切换了账号，不用旧回执改界面。
      if (!sameAccount(version) || !saved?.ok || !Array.isArray(saved.disabled)) return;
      if (Number.isSafeInteger(saved.at) && saved.at > at && saved.at > readPanelPrefs().at) {
        disabledPanels.value = writeDisabledPanels(saved.disabled, saved.at);
      }
    }).catch(() => { /* 下次打开时按时间戳同步 */ });
  }, 300);
}

export async function hydratePanelPrefsFromServer(): Promise<void> {
  try {
    const version = revision;
    const r = await getPanelPrefs();
    if (!sameAccount(version)) return;
    const local = readPanelPrefs();
    const serverAt = Number((r as { at?: unknown }).at) || 0;
    const serverKeys = Array.isArray(r.disabled) ? r.disabled : [];
    if (serverAt > local.at) {
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = null;
      disabledPanels.value = writeDisabledPanels(serverKeys, serverAt); // 云端更新 → 采用
    } else if (local.at > serverAt) {
      pushToServer(local.at);
    }
  } catch {
    /* 拉不到就按本机走 */
  }
}

export function setPanelEnabled(key: string, enabled: boolean): string[] {
  const cur = disabledPanels.value.filter((k) => k !== key);
  const next = enabled || CORE_PANEL_KEYS.includes(key) ? cur : [...cur, key];
  return updateDisabledPanels(next);
}

export function updateDisabledPanels(next: string[]): string[] {
  revision++;
  // 同一毫秒内连点，或另一台设备的时钟稍快，新操作都要排在已接受的记录之后。
  const last = readPanelPrefs().at;
  const at = Number.isSafeInteger(last + 1) ? Math.max(Date.now(), last + 1) : Date.now();
  disabledPanels.value = writeDisabledPanels(next, at);
  pushToServer(at);
  return disabledPanels.value;
}

export function isPanelEnabled(key: string, disabled: string[] = disabledPanels.value): boolean {
  return CORE_PANEL_KEYS.includes(key) || !disabled.includes(key);
}

export function filterEnabledPanels<T extends { key: string }>(panels: T[], disabled: string[] = disabledPanels.value): T[] {
  return panels.filter((p) => isPanelEnabled(p.key, disabled));
}
