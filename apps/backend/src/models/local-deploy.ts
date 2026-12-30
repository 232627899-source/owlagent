/**
 * 「部署本地模型」的登记——各面共用这一处（2026-09-18）。
 *
 * 引擎 deploy_local_model 经本机 Ollama 把模型拉下来后发 local_model_deploy 事件，后端据此把模型登记进
 * **发起这一轮的那个工作区**的模型列表（Ollama 本地服务商·免密钥），「模型配置」里即见即用。
 *
 * 此前只有网页对话在「把事件转发给页面」那一步顺手登记，于是：
 *   ① 拉取要几分钟到几十分钟，中途关了页面（没人在听）就不登记——模型下好了，列表里却没有；
 *   ② 登记进的是账号默认角色，而模型配置按角色分开存——在别的角色里部署的，那个角色的列表里看不到；
 *   ③ 外部通道 / 定时任务 / 对外接口这几面同样把工具开给了 AI，却根本不登记——工具回「正在登记进模型列表」＝假回执。
 * 现在各面在自己收事件的地方认出这个事件，登记这一步统一交给这里（同一逻辑只留一处）。
 */
import type { ModelStore } from './store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('models');

/** 只用到模型库的这一个口子（测试可以换成最小替身）。 */
export type LocalModelRegistrar = Pick<ModelStore, 'ensureLocalOllama'>;

/** 事件里带的模型名 → 可登记的名字（去空白、限长）；不是非空字符串就返回 null（不登记、也不瞎报）。 */
export function localModelName(model: unknown): string | null {
  if (typeof model !== 'string') return null;
  const name = model.trim();
  return name ? name.slice(0, 200) : null;
}

/** 下好了却没登记上时给用户的一句如实说明（带上手动补登的办法）。 */
export function localModelNotRegisteredNote(model: string, why: string): string {
  return `（本地模型「${model}」已经下载到本机，但没能自动登记进模型列表：${why}。可以到「模型配置」添加「Ollama 本地」服务商、填上这个模型名，就能用了。）`;
}

/**
 * 把一个已拉取完成的本地模型登记进 workspaceKey 的模型列表（重复登记不会重复添加）。
 * 成功返回 null；失败返回一句给用户看的如实说明——调用方把它接到这一轮的回复后面，绝不让「正在登记」那句话独自送出去。
 */
export function registerLocalModel(store: LocalModelRegistrar | undefined, workspaceKey: string, model: string): string | null {
  if (!store) return localModelNotRegisteredNote(model, '模型配置暂不可用');
  try {
    const r = store.ensureLocalOllama(workspaceKey, model);
    log.info(`本地模型已登记：${model}（${r.providerId}${r.added ? '·新增' : '·已在'}·工作区 ${workspaceKey}）`);
    return null;
  } catch (e) {
    log.warn(`登记本地模型失败（${model}·工作区 ${workspaceKey}）：` + (e as Error).message);
    return localModelNotRegisteredNote(model, (e as Error).message || '写入模型配置失败');
  }
}

/** 一批拉好的模型逐个登记；返回没登记上的那几句如实说明（每句前空一行，可直接接在回复后面）——全登记上＝空串。 */
export function registerLocalModels(store: LocalModelRegistrar | undefined, workspaceKey: string, models: readonly string[] | undefined): string {
  let notes = '';
  for (const m of models || []) {
    const miss = registerLocalModel(store, workspaceKey, m);
    if (miss) notes += '\n\n' + miss;
  }
  return notes;
}
