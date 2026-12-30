/**
 * 出厂种子 v9 迁移（2026-09-30 自检 F-13·用户拍板要改）——首席品牌官资料库并入条目的重名标题加专家短名。
 *
 * 七专家知识并进首席（v6）后，不同专家的条目可能同名（「做事原则」说不清是文案的还是设计的，当时 4 个标题 9 条）。
 * 新标题由 build_seed.py 随种子给出（seed/kb-title-migration.json 对照表）；这里只动**首席工作区（=用户名）**里
 * 「source + 旧标题 + 正文 sha 与出厂原文一字不差」的条目——用户改过标题或正文的一条不碰；
 * 专家自己工作区里的同名条目本就不重名、绝不动（迁移只在首席工作区里认，正是为了不误伤它们）；
 * 幂等（改过一次旧标题就对不上了）；动手前把旧标题留底（旧标题在对照表里也一字不少，随时可还原）。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonSafe } from '../core/safe-store.js';

export interface KbTitleFix {
  seedId: string;
  oldTitle: string;
  newTitle: string;
  source: string;
  contentSha: string;
}

/** 读随种子生成的对照表；没有 / 坏了＝空（不迁移，绝不因它挡住播种）。 */
export function loadKbTitleFixes(seedDirPath: string): KbTitleFix[] {
  let j: { items?: unknown };
  try {
    j = readJsonSafe<{ items?: unknown }>(path.join(seedDirPath, 'kb-title-migration.json'), {});
  } catch {
    return []; // 坏了＝空（readJsonSafe 已把坏文件挪去 .corrupt-* 留证）：对照表只是随包资产，绝不因它挡住播种
  }
  const items = Array.isArray(j.items) ? (j.items as unknown[]) : [];
  const out: KbTitleFix[] = [];
  for (const it of items as Array<Record<string, unknown>>) {
    const seedId = typeof it?.seedId === 'string' ? it.seedId : '';
    const oldTitle = typeof it?.oldTitle === 'string' ? it.oldTitle : '';
    const newTitle = typeof it?.newTitle === 'string' ? it.newTitle : '';
    const source = typeof it?.source === 'string' ? it.source : '';
    const contentSha = typeof it?.contentSha === 'string' ? it.contentSha : '';
    if (seedId && oldTitle && newTitle && newTitle !== oldTitle && source && /^[0-9a-f]{40}$/.test(contentSha)) {
      out.push({ seedId, oldTitle, newTitle, source, contentSha });
    }
  }
  return out;
}

export interface KbTitleStores {
  knowledge: {
    list(username: string): { entries: Array<{ id?: string; title?: string; content?: string; source?: string }> };
    update(username: string, id: string, patch: { title: string }): unknown;
  };
}

/**
 * 首席工作区（=username）里逐条认「source + 旧标题 + 正文 sha 一字不差」的并入条目，标题换成带专家短名的新标题。
 * 返回换了几条。只改标题（update 的 title 单项补丁）：正文、启停、来源、审阅状态一律不动。
 */
export function fixChiefKbTitles(
  username: string,
  fixes: KbTitleFix[],
  stores: KbTitleStores,
  backup?: (oldTitles: string[]) => void,
): number {
  if (!username || !fixes.length) return 0;
  const entries = stores.knowledge.list(username)?.entries || [];
  const shaOf = (s: string): string => createHash('sha1').update(s, 'utf8').digest('hex');
  const hits: Array<{ id: string; newTitle: string; oldTitle: string }> = [];
  for (const f of fixes) {
    for (const e of entries) {
      if ((e.title || '') !== f.oldTitle || (e.source || '') !== f.source) continue;
      if (!e.id || shaOf(e.content || '') !== f.contentSha) continue; // 用户改过正文（或读不到正文）→ 一条不碰
      hits.push({ id: e.id, newTitle: f.newTitle, oldTitle: f.oldTitle });
    }
  }
  if (!hits.length) return 0;
  try { backup?.(hits.map((h) => h.oldTitle)); } catch { /* 留底失败不挡迁移：旧标题在对照表里一字不少 */ }
  let n = 0;
  for (const h of hits) {
    try {
      if (stores.knowledge.update(username, h.id, { title: h.newTitle })) n += 1;
    } catch { /* 单条失败不连累其余 */ }
  }
  return n;
}
