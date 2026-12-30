import { composeSubscribedKnowledge, type SkillsStore, type Skill } from './store.js';
import type { KnowledgeStore } from '../knowledge/store.js';

/**
 * 知识订阅·把某技能订阅到的知识条目最新正文刷进它的知识层（FR7 §十「刷新」+「追溯」）。**手动同步端点与知识变更自动钩子共用此一处**（同一逻辑只留一处）。
 * 取本工作区知识库里「订阅到、仍存在且启用、正文非空」的条目 → composeSubscribedKnowledge 合成（带「来自知识库：<标题>」可追溯标注、按 MAX_KNOWLEDGE 限长）
 *   → store.syncKnowledgeFromSources（幂等：无变化不动/真变化留备份可回滚）。
 * 关键保护：**没订阅任何源的技能一律不碰其知识层**（绝不误删手写知识——这是 5g「从根源不引入」的红线）。
 * 返回：ok=技能是否存在；synced=真合进的条目数；unavailable=订阅了但已失效（删/禁用/正文空）的条目数（如实告知不夸大）；changed=知识层是否真变化。
 */
export function refreshSubscribedKnowledge(
  store: SkillsStore,
  knowledge: KnowledgeStore,
  username: string,
  skillId: string,
): { ok: boolean; synced: number; unavailable: number; changed: boolean; skill?: Skill } {
  const skill = store.get(username, skillId);
  if (!skill) return { ok: false, synced: 0, unavailable: 0, changed: false };
  const ids = Array.isArray(skill.knowledgeSources) ? skill.knowledgeSources : [];
  if (!ids.length) return { ok: true, synced: 0, unavailable: 0, changed: false, skill }; // 没订阅 → 不碰知识层（保护手写知识）
  const entries: Array<{ title: string; content: string }> = [];
  let unavailable = 0;
  for (const id of ids) {
    const e = knowledge.get(username, id);
    if (e && e.enabled && (e.content || '').trim()) entries.push({ title: e.title, content: e.content });
    else unavailable++; // 已删 / 已禁用 / 正文空 → 计「已失效」，如实回报
  }
  const text = composeSubscribedKnowledge(entries);
  const r = store.syncKnowledgeFromSources(username, skillId, text);
  return { ok: r.ok, synced: entries.length, unavailable, changed: r.changed, skill: r.skill };
}

/**
 * 知识库变更时刷新该工作区**所有订阅了知识源**的技能（FR7 §十「知识联动：知识库变更→刷新订阅技能」/ 开发文档 line102「知识联动在知识库变更时刷新订阅技能」）。
 * 由 bootstrap 接到 KnowledgeStore.onChange——任何知识写入路径（知识库面板增删改/导入、聊天落库、聊天记录·微信资料·知识库汇编落库等）都自动触发，单点接线全覆盖。
 * **best-effort**：单条技能刷新异常不连累其它、更绝不连累知识写入本身（KnowledgeStore 侧已 try/catch 包裹监听器，绝不让刷新失败回滚用户的知识保存）。返回真发生变化的技能数（供审计/调试）。
 */
export function refreshAllSubscribedSkills(store: SkillsStore, knowledge: KnowledgeStore, username: string): number {
  let changed = 0;
  let skills: Skill[];
  try {
    skills = store.list(username).skills;
  } catch {
    return 0;
  }
  for (const s of skills) {
    if (!s.knowledgeSources?.length) continue;
    try {
      if (refreshSubscribedKnowledge(store, knowledge, username, s.id).changed) changed++;
    } catch {
      /* 单条失败跳过，不连累其它技能/知识写入 */
    }
  }
  return changed;
}
