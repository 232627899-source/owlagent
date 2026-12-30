/**
 * 出厂种子 v8 迁移（2026-09-24 自检 P06 / P12）——只动「和 v7 出厂原文一字不差」的内容，用户改过的一条不碰；幂等（改过一次就对不上了）。
 *
 *  ① 技能流程里的「技能N」序号引用 → 技能真名：技能名里的「技能N ·」前缀 06-30 就去掉了，流程里的交叉引用却一直没跟着改——
 *     「产物喂给技能八」模型对不上号（首席装的是七位专家的技能，「技能八」能指七样东西）。旧 → 新对照表由 build_seed.py
 *     随种子一起生成（seed/skill-steps-migration.json）；这里按技能名（含「名 · 专家」消歧形）+ 流程逐条完全相等才换。
 *     技能库是全体账号共用的一个大文件：本账号的全部工作区**一次读、一次写**（逐条走 SkillsStore.update 要存几十遍、卡住开机）。
 *  ② 首席人设与三条记忆里「调度七位专家」改实：首席 06-30 起独立承接全部工作（七位专家的技能与知识已装在首席这里），
 *     并没有派活给专家的机制——模型读到「调度」要么假装去调度、要么被搞糊涂。新文字取自当前种子（与新用户同一口径）。
 * 动手前把要改的原文留一份到 seed-backups（失败也继续：都是 git 可复得的出厂内容）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

export interface StepFix {
  /** 认得出的技能名：种子原名 + 「原名 · 专家名」（岗位推荐目录里跨专家同名时的消歧形）。 */
  names: string[];
  old: string[];
  next: string[];
}

/** 读随种子生成的对照表；没有 / 坏了＝空（不迁移，绝不因它挡住播种）。 */
export function loadStepFixes(seedDirPath: string): StepFix[] {
  const j = readJsonSafe<{ items?: unknown }>(path.join(seedDirPath, 'skill-steps-migration.json'), {});
  const items = Array.isArray(j.items) ? j.items : [];
  const out: StepFix[] = [];
  for (const it of items as Array<Record<string, unknown>>) {
    const names = Array.isArray(it?.names) ? (it.names as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
    const old = Array.isArray(it?.old) ? (it.old as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    const next = Array.isArray(it?.next) ? (it.next as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    if (names.length && old.length && next.length) out.push({ names, old, next });
  }
  return out;
}

const sameList = (a: unknown, b: string[]): boolean =>
  Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * ① 本账号这些工作区里「技能名对得上 + 流程与 v7 出厂原文逐条相等」的技能，流程换成新文。返回换了几条。
 * 技能库文件只读一次、有改动才写一次（SkillsStore 按文件修改时间缓存，下次读自然拿到新内容；流程不进技能签名，不用重算向量）。
 */
export function fixSkillStepRefs(
  appDataRoot: string,
  wsKeys: Iterable<string>,
  fixes: StepFix[],
  backup?: (changed: Array<{ ws: string; id: string; name: string; old: string[] }>) => void,
): number {
  if (!fixes.length) return 0;
  const file = path.join(appDataRoot, 'skills.json');
  if (!fs.existsSync(file)) return 0;
  const byName = new Map<string, StepFix>();
  for (const f of fixes) for (const n of f.names) byName.set(n.trim(), f);
  const d = readJsonSafe<{ users?: Record<string, { list?: Array<{ id?: string; name?: string; steps?: unknown }> }> }>(file, {});
  const changed: Array<{ ws: string; id: string; name: string; old: string[] }> = [];
  for (const ws of wsKeys) {
    for (const s of d.users?.[ws]?.list || []) {
      const f = byName.get((s.name || '').trim());
      if (!f || !sameList(s.steps, f.old)) continue; // 名字对不上 / 用户改过流程 → 一条不碰
      changed.push({ ws, id: String(s.id || ''), name: String(s.name || ''), old: [...f.old] });
      s.steps = [...f.next];
    }
  }
  if (!changed.length) return 0;
  try { backup?.(changed); } catch { /* 留底失败不挡迁移：旧文在对照表里一字不少，随时可还原 */ }
  writeJsonAtomic(file, d);
  return changed.length;
}

// The migration only recognizes these exact example strings. Edited workspaces are never matched by prefix.
export const V7_CHIEF_PROMPT =
  '示例旧版项目助手。请调度七位专家生成草稿。';

export const V7_CHIEF_MEMS: ReadonlyArray<{ seedId: string; text: string }> = [
  { seedId: 'mem:chief:0', text: '【怎么想】先调度专家讨论问题。' },
  { seedId: 'mem:chief:4', text: '【怎么做】把问题派给不同的角色。' },
  { seedId: 'mem:chief:5', text: '【怎么做】串起流水线再给出最终答案。' },
];

export interface ChiefWordingStores {
  personas: {
    list(username: string): { defaultRole?: { name: string; prompt: string } };
    setDefaultRole(username: string, role: { name: string; prompt: string }): unknown;
  };
  memory: {
    list(username: string): { facts: Array<{ text: string }> };
    removeByExactText(username: string, kind: 'fact' | 'preference', text: string): number;
    add(username: string, kind: 'fact' | 'preference', text: string, important?: boolean): unknown;
  };
}

/**
 * ② 首席人设与三条记忆「调度七位专家」改实（只在首席工作区＝用户名）。
 * newPrompt / newMems 取自当前种子；v7 原文对得上才换，换记忆＝删掉那条原文、补一条新文（仍是重要记忆）。
 */
export function refreshChiefWording(
  username: string,
  chief: { name: string; prompt: string } | undefined,
  newMems: Map<string, string>,
  stores: ChiefWordingStores,
  backup?: (before: { prompt?: string; mems: string[] }) => void,
): { persona: number; memory: number } {
  const res = { persona: 0, memory: 0 };
  if (!username) return res;
  const cur = stores.personas.list(username).defaultRole;
  const personaHit = !!(chief?.prompt && cur?.prompt === V7_CHIEF_PROMPT && chief.prompt !== V7_CHIEF_PROMPT);
  const facts = new Set(stores.memory.list(username).facts.map((f) => f.text));
  const memHits = V7_CHIEF_MEMS.filter((m) => facts.has(m.text) && newMems.get(m.seedId) && newMems.get(m.seedId) !== m.text);
  if (!personaHit && !memHits.length) return res; // 新用户 / 已改过 / 用户自己改过 → 幂等 no-op
  try { backup?.({ ...(personaHit ? { prompt: cur?.prompt } : {}), mems: memHits.map((m) => m.text) }); } catch { /* 留底失败不挡 */ }
  if (personaHit && chief) {
    try {
      stores.personas.setDefaultRole(username, { name: chief.name, prompt: chief.prompt });
      res.persona = 1;
    } catch { /* 单条失败不连累其余 */ }
  }
  for (const m of memHits) {
    try {
      if (stores.memory.removeByExactText(username, 'fact', m.text) > 0) {
        stores.memory.add(username, 'fact', newMems.get(m.seedId)!, true);
        res.memory += 1;
      }
    } catch { /* 单条失败不连累其余 */ }
  }
  return res;
}
