import { apiGet, apiPost, apiPut, apiDelete } from './client';

/** 角色 / 人设（05 篇模块 4 / 权限 profiles）：定制专门的 AI 助手；选中的角色作为 caller_system 注入对话。 */
export interface Persona {
  id: string;
  name: string;
  prompt: string;
  createdAt: number;
  updatedAt: number;
}
/** ⑧ 默认助手（未选任何角色时）的可编辑名称 + 人设；工作区＝你的既有数据。 */
export interface DefaultRole {
  name: string;
  prompt: string;
}
export interface PersonaList {
  personas: Persona[];
  activeId?: string;
  defaultRole?: DefaultRole;
}

export function listPersonas() {
  return apiGet<PersonaList>('/api/personas');
}
export function createPersona(name: string, prompt: string) {
  return apiPost<{ ok: boolean; persona: Persona } & PersonaList>('/api/personas', { name, prompt });
}
export function updatePersona(id: string, patch: { name?: string; prompt?: string }) {
  return apiPut<{ ok: boolean; persona: Persona } & PersonaList>(`/api/personas/${encodeURIComponent(id)}`, patch);
}
export function removePersona(id: string) {
  return apiDelete<{ ok: boolean } & PersonaList>(`/api/personas/${encodeURIComponent(id)}`);
}
export function activatePersona(id: string) {
  return apiPost<{ ok: boolean } & PersonaList>(`/api/personas/${encodeURIComponent(id)}/activate`, {});
}
export function deactivatePersona() {
  return apiPost<{ ok: boolean } & PersonaList>('/api/personas/deactivate', {});
}
/** ⑧ 编辑「默认助手」的名称/人设（未选角色时生效）。 */
export function setDefaultRole(name: string, prompt: string) {
  return apiPut<{ ok: boolean; defaultRole: DefaultRole } & PersonaList>('/api/personas/default-role', { name, prompt });
}
