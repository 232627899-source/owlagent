/**
 * AI 经对话存技能（create_skill 工具）的唯一口子——网页对话与外部通道都走这里（2026-09-26 云端自检：同一技能被对话存了两三遍，
 * 每轮重复注入、改一处漏一处）：同名同类、正在用的已经有了就**更新那一份**——旧版本进版本时间线（「经对话更新前的版本」）、
 * 随时能退回；没有才新建。名字去首尾空白、不分大小写；类别任一方没写就当同类；这次没写的类别 / 说明不清掉原来的。
 * 停用的、被「一键否决」的同名技能不去动（照旧新建——用户的停用 / 否决不被悄悄推翻）。
 * 只用技能库的公开方法（list / create / update）；出厂播种、导入、面板新建不走这里（照旧 create）。
 */
import { clampStr } from '../core/strbits.js';
import { MAX_NAME, MAX_CATEGORY, MAX_DESC, MAX_PROMPT } from './package.js';
import type { Skill, SkillInput, SkillsStore } from './store.js';

export function saveSkillFromChat(store: SkillsStore, username: string, input: SkillInput): { skill: Skill; updated: boolean } | null {
  const name = clampStr(input.name, MAX_NAME);
  if (!username || !name || !clampStr(input.prompt, MAX_PROMPT)) return null; // 没写名字或做法＝不存（与 create 同一把尺）
  const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();
  const cat = norm(clampStr(input.category, MAX_CATEGORY));
  const { skills, mutedIds } = store.list(username);
  const hit = skills
    .filter((s) => s.enabled && !mutedIds.includes(s.id) && norm(s.name) === norm(name) && (!cat || !s.category || norm(s.category) === cat))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (!hit) {
    const s = store.create(username, input);
    return s ? { skill: s, updated: false } : null;
  }
  const patch: SkillInput = { prompt: input.prompt };
  if (clampStr(input.category, MAX_CATEGORY)) patch.category = input.category;
  if (clampStr(input.description, MAX_DESC)) patch.description = input.description;
  const s = store.update(username, hit.id, patch, 'chat-update');
  return s ? { skill: s, updated: true } : null;
}
