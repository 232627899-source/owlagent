import { apiGet, apiPost, apiDelete } from './client';

/** 插件（05 篇模块 7 / 权限 plugins）：可声明能力（命令/通道适配/记忆/工具）的扩展包。 */
export type PluginCapability = 'command' | 'channel' | 'memory' | 'tool';
export type PluginSource = 'builtin' | 'local' | 'registry';

export interface Plugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  capabilities: PluginCapability[];
  source: PluginSource;
  sourceRef?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface PluginList {
  plugins: Plugin[];
}
export function listPlugins() {
  return apiGet<PluginList>('/api/plugins');
}

// ⭐ 系统能力插件总览（用户 2026-08-15：所有 agent 能力=插件，插件页全可见）。
export interface SystemModule {
  id: string;
  name: string;
  desc: string;
  deps: string[];
  source: 'builtin' | 'user';
  replace: string;
  switchable: boolean;
  switchKind?: 'engine-tools' | 'skill' | 'channel';
  state?: string;
}
export interface SystemModuleCategory {
  id: string;
  name: string;
  desc: string;
  modules: SystemModule[];
}
export function getSystemModules() {
  return apiGet<{ modules: SystemModuleCategory[]; brief: string }>('/api/plugins/system-modules');
}

// ============ 插件预设（2026-10-18·阶段③第一刀） ============
/** 一条预设＝名字 + 一组「关掉的能力单元」（与工具开关同一套 id）。内置两条不可删改。 */
export interface PluginPreset {
  id: string;
  name: string;
  disabledUnits: string[];
  builtin?: boolean;
  /** 这条预设一并指定的对话模型（可选）：应用时切回它；缺省＝只管工具开关。 */
  model?: { providerId: string; model: string };
  createdAt?: number;
}
export function listPresets() {
  return apiGet<{ presets: PluginPreset[] }>('/api/plugins/presets');
}
export function createPreset(input: { name: string; disabledUnits: string[] }) {
  return apiPost<{ ok: boolean; preset: PluginPreset; presets: PluginPreset[] }>('/api/plugins/presets', input);
}
export function deletePreset(id: string) {
  return apiDelete<{ ok: boolean; presets: PluginPreset[] }>(`/api/plugins/presets/${encodeURIComponent(id)}`);
}
export function applyPreset(id: string) {
  return apiPost<{ ok: boolean; applied: string; disabled: string[]; modelApplied?: boolean; modelError?: string }>(`/api/plugins/presets/${encodeURIComponent(id)}/apply`, {});
}
