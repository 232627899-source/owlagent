import { createHash } from 'node:crypto';
import { expertRefKey, type ModelsConfig, type ModelsFile, type ProviderConfig } from './types.js';
import { expertRepresentatives, hasRoleModel, resolveChatDefault } from './model-kinds.js';
import { isZeroTokenBase, zeroTokenGroupFromModels, zeroTokenScope } from './zero-token-catalog.js';

type ResolveConfig = (workspace: string) => ModelsConfig;
type Reference = { providerId: string; model: string };
type Change = {
  action?: unknown; revision?: unknown; workspace?: unknown; groups?: unknown;
  providerId?: unknown; name?: unknown; model?: unknown; next?: unknown; models?: unknown; maxOutputTokens?: unknown;
};
export class InventoryError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function references(config: ModelsConfig) {
  const expert = [...(config.expert?.moaModels ?? [])];
  if (config.expert?.moaOn && !expert.length) {
    for (const { provider, model } of expertRepresentatives(config)) expert.push({ providerId: provider.id, model });
  }
  if (config.expert?.synthModel) expert.push(config.expert.synthModel);
  const bindings: Reference[] = [...expert];
  for (const ref of Object.values(config.roles ?? {})) if (ref) bindings.push(ref);
  if (config.defaultProvider && config.defaultModel) {
    bindings.push({ providerId: config.defaultProvider, model: config.defaultModel });
  }
  const head = resolveChatDefault(config);
  if (head) bindings.push({ providerId: head.provider.id, model: head.model });
  const params = Object.entries(config.mediaParams ?? {}).flatMap(([providerId, values]) =>
    Object.keys(values).map(model => ({ providerId, model })));
  return { expert, bindings, params };
}

const keyOf = (r: Reference) => expertRefKey(r.providerId, r.model);

// 只向来源方提示哪些型号受保护，不返回使用者的账号、角色、对话或凭据。
export function inventoryInfo(data: ModelsFile, workspace: string, resolve: ResolveConfig) {
  const own = data.users[workspace]?.providers ?? [];
  const effective = resolve(workspace);
  const { expert, bindings, params } = references(effective);
  const shared = new Set<string>();
  const usedByOthers = new Map<string, Reference>();
  for (const grant of data.shares ?? []) {
    if (grant.from !== workspace || grant.to === workspace) continue;
    const outgoing = new Set(own.filter(p => !grant.providerIds || grant.providerIds.includes(p.id)).map(p => p.id));
    if (!outgoing.size) continue;
    for (const id of outgoing) shared.add(id);
    const other = references(resolve(grant.to));
    for (const ref of [...other.bindings, ...other.params]) {
      if (outgoing.has(ref.providerId)) usedByOthers.set(keyOf(ref), { providerId: ref.providerId, model: ref.model });
    }
  }
  const reserved = [...new Map(bindings.map(r => [keyOf(r), { providerId: r.providerId, model: r.model }])).values()];
  const flags = { reserved, expert, params, inUseElsewhere: [...usedByOthers.values()], shared: [...shared] };
  // 版本只覆盖管理操作涉及的数据。朗读、推理档位等无关设置不会打断正在进行的批量选择。
  // Only public configuration contributes to a stale-list check. Never include credentials.
  const publicFields = ['id', 'name', 'userNamed', 'type', 'baseURL', 'models', 'maxOutputTokens', 'contextWindow'];
  const revision = createHash('sha256')
    .update(JSON.stringify(effective.providers, publicFields))
    .update(JSON.stringify([workspace, own.map(p => p.id), effective.defaultProvider, effective.defaultModel, effective.roles, effective.expert, flags]))
    .digest('base64url');
  return { workspace, revision, ...flags };
}

export function verifyInventory(info: ReturnType<typeof inventoryInfo>, expected: Change) {
  if (expected.workspace !== info.workspace) throw new InventoryError('当前角色已切换，请关闭并重新打开模型配置。', 409);
  if (expected.revision !== info.revision) throw new InventoryError('模型配置已在别处更改，请核对刷新后的列表再操作。', 409);
}

export function validModelId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && id.length <= 512 && !/[\p{Cc}]/u.test(id) &&
    !['__proto__', 'constructor', 'prototype'].includes(id.trim());
}

function cleanId(id: unknown): string {
  if (!validModelId(id)) {
    throw new InventoryError('请填写有效的模型 ID，每个最多 512 个字符。');
  }
  return id.trim();
}

function list(value: unknown) {
  if (!Array.isArray(value) || !value.length) throw new InventoryError('未选择模型。');
  return new Set(value.map(cleanId));
}

function checkGroup(p: ProviderConfig, models: string[]) {
  if (!isZeroTokenBase(p.baseURL) || p.zeroTokenCombined || !models.length) return;
  const group = zeroTokenGroupFromModels(p.models);
  if (group && zeroTokenGroupFromModels(models) !== group) throw new InventoryError('请在对应的零词元分组里添加或修改模型。');
}

// 在独立副本上完成所有校验和变更。一次提交即使跨越多个服务商，也只写一次文件。
export function editInventory(data: ModelsFile, workspace: string, input: Change, resolve: ResolveConfig) {
  const info = inventoryInfo(data, workspace, resolve);
  verifyInventory(info, input);
  const config = structuredClone(data.users[workspace] ?? { providers: [] });
  const own = new Map(config.providers.map(p => [p.id, p]));
  const provider = (id: unknown) => {
    const p = typeof id === 'string' && own.get(id);
    if (!p) throw new InventoryError('只能管理当前角色自己的服务商。', 403);
    // 旧配置没有分组字段。首次编辑前记录原组合，删除到只剩一家后仍能补回其他型号。
    if (isZeroTokenBase(p.baseURL) && zeroTokenScope(p.models) === 'all') p.zeroTokenCombined = true;
    return p;
  };
  const others = new Set(info.inUseElsewhere.map(keyOf));
  let changed = 0;
  if (input.action === 'remove') {
    if (!Array.isArray(input.groups) || !input.groups.length) throw new InventoryError('未选择要移除的模型。');
    const protectedKeys = new Set([...info.reserved.map(keyOf), ...others]);
    const seen = new Set<string>();
    for (const group of input.groups) {
      const p = provider(group?.providerId);
      if (seen.has(p.id)) throw new InventoryError('同一个服务商不能重复提交。');
      seen.add(p.id);
      const ids = list(group.models);
      const current = new Set(p.models);
      for (const id of ids) {
        if (!current.has(id)) throw new InventoryError('部分模型已不在清单中，请刷新后重试。', 409);
        if (protectedKeys.has(expertRefKey(p.id, id))) throw new InventoryError('选择中有正在使用的模型，请先更换对应的用途。', 409);
        if (config.mediaParams?.[p.id]) delete config.mediaParams[p.id][id];
      }
      if (config.mediaParams?.[p.id] && !Object.keys(config.mediaParams[p.id]).length) delete config.mediaParams[p.id];
      p.models = p.models.filter(id => !ids.has(id));
      changed += ids.size;
    }
  } else {
    const p = provider(input.providerId);
    if (input.action === 'append') {
      const ids = list(input.models);
      const current = new Set(p.models);
      const extra = [...ids].filter(m => !current.has(m));
      checkGroup(p, [...p.models, ...extra]);
      p.models = [...p.models, ...extra];
      changed = extra.length;
    } else if (input.action === 'settings') {
      if (input.name !== undefined) {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100 || /[\p{Cc}]/u.test(input.name)) {
          throw new InventoryError('请填写 1 至 100 个字符的服务商名称。');
        }
        const name = input.name.trim();
        if (name !== p.name || !p.userNamed) { p.name = name; p.userNamed = true; changed = 1; }
      }
      const n = input.maxOutputTokens;
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > 1_000_000) {
        throw new InventoryError('请填写 1 至 1000000 的整数，或留空。');
      }
      if (n !== (p.maxOutputTokens ?? 0)) {
        if (n) p.maxOutputTokens = n;
        else delete p.maxOutputTokens;
        changed = 1;
      }
    } else if (input.action === 'rename') {
      const before = cleanId(input.model);
      const next = cleanId(input.next);
      if (!p.models.includes(before)) throw new InventoryError('原模型已不存在，请刷新后重试。', 409);
      if (p.models.includes(next)) throw new InventoryError('该型号已存在。');
      if (others.has(expertRefKey(p.id, before))) throw new InventoryError('此型号还有其他用户或角色在使用，暂时不能修改。', 409);
      const ids = p.models.map(id => id === before ? next : id);
      checkGroup(p, ids);
      const pointsHere = (ref?: Reference) => ref?.providerId === p.id && ref.model === before;
      const head = resolveChatDefault(resolve(workspace));
      const isChat = (config.defaultProvider === p.id && config.defaultModel === before) ||
        (head?.provider.id === p.id && head.model === before);
      const isExpert = info.expert.some(pointsHere);
      const renamed = { ...p, models: ids };
      if ((isChat || isExpert) && !hasRoleModel(renamed, next, 'chat')) {
        throw new InventoryError('新型号不能用于对话，请先更换当前用途。');
      }
      for (const [role, ref] of Object.entries(config.roles ?? {})) {
        if (!ref || !pointsHere(ref)) continue;
        if (!hasRoleModel(renamed, next, role as keyof NonNullable<ModelsConfig['roles']>)) {
          throw new InventoryError('新型号不支持当前用途，请先更换用途。');
        }
        ref.model = next;
      }
      if (config.defaultProvider === p.id && config.defaultModel === before) config.defaultModel = next;
      for (const ref of config.expert?.moaModels ?? []) if (pointsHere(ref)) ref.model = next;
      if (config.expert?.synthModel && pointsHere(config.expert.synthModel)) config.expert.synthModel.model = next;
      const saved = config.mediaParams?.[p.id];
      if (saved && Object.hasOwn(saved, before)) {
        if (Object.hasOwn(saved, next)) throw new InventoryError('新型号已有单独保存的参数，请使用其他 ID。');
        saved[next] = saved[before];
        delete saved[before];
      }
      p.models = ids;
      changed = 1;
    } else throw new InventoryError('不支持的模型操作。');
  }
  return { config, changed };
}
