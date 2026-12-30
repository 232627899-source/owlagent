import { createHash } from 'node:crypto';
import { hasRoleModel } from '../models/model-kinds.js';
import type { ModelStore } from '../models/store.js';

/** 只保存来源标识，地址可能携带租户参数，不能明文写入任务文件。 */
export interface TaskOrigin {
  model: string;
  providerId?: string;
  endpointHash?: string;
}

function fingerprint(url: string): string {
  return createHash('sha256').update(url.trim().replace(/\/+$/, '')).digest('hex');
}

/** 来源只取自提交时的服务端配置，不接受引擎事件中的连接参数。 */
export function taskOrigin(connection: unknown): TaskOrigin | null {
  if (!connection || typeof connection !== 'object') return null;
  const { providerId, baseURL, model } = connection as Record<string, unknown>;
  if (typeof providerId !== 'string' || !providerId || typeof baseURL !== 'string' || !baseURL ||
      typeof model !== 'string' || !model) return null;
  return { providerId, endpointHash: fingerprint(baseURL), model };
}

/** 仅取本轮事件的媒体参数。连接、账号与目标对话均由后端提供。 */
export function submittedModel(connection: unknown, event: Record<string, unknown>) {
  const source = taskOrigin(connection);
  if (!source || (event.model && event.model !== source.model)) return null;
  const format = typeof event.format === 'string' && /^[a-z0-9]{1,8}$/i.test(event.format)
    ? event.format.toLowerCase() : 'glb';
  const wheels = event.wheelCount;
  const wheelCount: 4 | 6 | undefined = wheels === 4 || wheels === 6 ? wheels : undefined;
  return {
    ...source,
    format,
    title: typeof event.title === 'string' && event.title ? event.title.slice(0, 100) : '3D模型',
    hasImage: event.hasImage === true,
    ...(event.wheelRig === true && format === 'glb' ? { wheelRig: true, wheelCount } : {}),
  };
}

export function resolveTaskOrigin(store: ModelStore, workspaceKey: string, task: TaskOrigin) {
  if (!task.model) return null;
  const cfg = store.getConfig(workspaceKey);
  let provider;
  if (task.providerId || task.endpointHash) {
    provider = cfg.providers.find(p => p.id === task.providerId);
    if (!provider || !task.endpointHash || fingerprint(provider.baseURL) !== task.endpointHash ||
        !hasRoleModel(provider, task.model, 'threed')) return null;
  } else {
    // 旧版台账没有来源。只恢复明确绑定、且型号唯一的记录，避免向其他平台提交旧任务号。
    const assigned = cfg.roles?.threed;
    const candidates = cfg.providers.filter(p => hasRoleModel(p, task.model, 'threed'));
    if (candidates.length !== 1 || assigned?.model !== task.model || candidates[0].id !== assigned.providerId) return null;
    provider = candidates[0];
  }
  const apiKey = store.getApiKey(workspaceKey, provider.id);
  return provider.baseURL && apiKey ? { baseURL: provider.baseURL, apiKey } : null;
}
