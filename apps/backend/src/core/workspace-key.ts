/**
 * T131 · 工作区键口径的唯一真源（后端侧「要读 store」的那几件）。
 *
 * roles/workspace.ts 是刻意零依赖的纯函数底座（前缀 / 新建 / 解析 / 判默认），本文件只放**需要认识 store**
 * 的那几件：技能匹配该用哪个键取模型、微信通道该用哪个键查、某个工作区键归哪个账号。
 * ★同一逻辑只留一处：角色键前缀一律从 roles/workspace.js 的 ROLE_WS_PREFIX 引入，绝不在本文件再写一遍字面量；
 *   「按工作区键找拥有者」的遍历委托 PersonaStore.ownerOfWorkspaceKey（与 promptByWorkspaceKey 同一趟、同一把尺）。
 */
import { ROLE_WS_PREFIX } from '../roles/workspace.js';

/** 「按工作区键找拥有者账号」所需的最小依赖（结构类型，避免与 personas 互相引用）。 */
export interface WorkspaceOwnerDeps {
  personas?: { ownerOfWorkspaceKey(workspaceKey: string): string };
}

/** 「这个键有没有配模型」所需的最小依赖（ModelStore 的结构子集）。 */
export interface HasModelLike {
  hasModel(key: string): boolean;
}

/**
 * 技能匹配（向量法 / 对话模型法）该用哪个键取模型：**当前角色的工作区键**。
 * 模型配置本就按工作区落盘（models/routes.ts 全篇 a.workspaceKey），对话也按 workspaceKey 取；
 * 技能匹配此前用 a.username，非默认角色下会拿**默认角色的模型**去判定，与对话本身用的模型链不是一套。
 */
export function skillMatchModelKey(a: { workspaceKey?: string; username: string }): string {
  return a.workspaceKey || a.username;
}

/** 微信通道查找键：通道按角色隔离（channels 库的 users 键即工作区键），故一律工作区键优先、回退账号名。 */
export function wechatKeyFor(x: { workspaceKey?: string; username: string }): string {
  return x.workspaceKey || x.username;
}

/**
 * 反查「这个工作区键归哪个账号」——记账 / 分账要落到**人**头上。
 *  · 非 r: 前缀＝默认角色键＝账号名本身 → 原样返回；
 *  · r: 键 → 交 personas 反查（与 promptByWorkspaceKey 同一趟遍历）；
 *  · ★铁律 0：反查不到（角色已删 / 库读不到）**原样返回该键**，绝不丢事件、绝不并到别人账上。
 */
export function usernameForWorkspaceKey(key: string, deps: WorkspaceOwnerDeps = {}): string {
  if (!key || !key.startsWith(ROLE_WS_PREFIX)) return key;
  return deps.personas?.ownerOfWorkspaceKey(key) || key;
}

/**
 * ★铁律 0 两全解：技能匹配真去取模型时用哪个键。
 * 该工作区自己配了模型 → 就用它（T131 要修的正是这条：换角色后技能配的模型丢了）；
 * 一个都没配 → 回落拥有者账号的模型（旧能力一字不减）——绝不因为「切了个还没配模型的角色」
 * 就把向量法 / 对话模型法静默降级成关键词法、或把云端向量挤回本地。两边都没配才如实原样返回、由上层照实报。
 */
export function modelKeyForRun(models: HasModelLike, key: string, deps: WorkspaceOwnerDeps = {}): string {
  if (!key || models.hasModel(key)) return key;
  const owner = usernameForWorkspaceKey(key, deps);
  return owner && owner !== key && models.hasModel(owner) ? owner : key;
}
