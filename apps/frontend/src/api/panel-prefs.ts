import { apiGet, apiPut } from './client';

/** 面板开关的云端副本（2026-10-18）：跟着账号走，换设备不再全回默认。 */
export function getPanelPrefs() {
  return apiGet<{ disabled: string[]; at?: number }>('/api/prefs/panels');
}
export function putPanelPrefs(disabled: string[], at?: number) {
  return apiPut<{ ok: boolean; disabled: string[]; at: number }>('/api/prefs/panels', { disabled, at });
}
