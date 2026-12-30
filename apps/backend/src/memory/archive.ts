/**
 * 记忆·归档族（优化清单第 5 条·2026-09-21·用户「记忆满了整并不淘汰」）：
 *   以前每类记忆存到 MAX_ITEMS（200）条，再记一条就按「重要度 + 时近」**删掉**最旧最不重要的那条——数据就这么没了。
 *   现在改成**归档**：溢出的条目挪进 archived（带归档时刻与原因），面板可见、可恢复、可彻底删除，绝不悄悄丢；
 *   注入 / 召回只看在册的两张表（facts / preferences），归档的一律不进（所以「存储不上限」不会撑上下文）。
 *   「整并」（consolidate.ts）把意思相同的几条合成一条：合成句进在册表，原句归档并记下「合进了哪一条」。
 *
 * 本文件只做纯数据操作（拿到 UserMemory 就地改，不读盘不写盘）：读盘 → 调这里 → 写盘由 store.withUser 包住。
 * 拆成独立文件而不是堆进 store.ts：store.ts 是热点文件、有超大文件门禁封顶（与 validity.ts / delivery-pref.ts 同款做法）。
 */
import type { MemoryItem, MemoryKind } from './store.js';

export type ArchiveReason = 'overflow' | 'consolidated' | 'manual';

export interface ArchivedEntry extends MemoryItem {
  kind: MemoryKind;
  archivedAt: number;
  /** overflow＝存储满了溢出；consolidated＝被整并进了别的条目（mergedInto＝那条的 at）；manual＝用户手动归档。 */
  reason: ArchiveReason;
  mergedInto?: number;
}

/** 归档族要碰的那几个字段（结构类型：store 的 UserMemory 天然满足）。 */
export interface ArchiveHost {
  facts: MemoryItem[];
  preferences: MemoryItem[];
  archived?: ArchivedEntry[];
}

/** 溢出排序（与 add() 老口径一字不差）：已被更正的旧值最后、重要的在前、其次最新在前——尾部就是最先让位的。 */
export function overflowOrder(a: MemoryItem, b: MemoryItem): number {
  return Number(!!a.supersededAt) - Number(!!b.supersededAt) || Number(!!b.imp) - Number(!!a.imp) || b.at - a.at;
}

/**
 * 在册表超过 cap → 尾部溢出的条目整体挪进 archived（原来是 splice 掉）。返回这次归档的条目（空＝没溢出）。
 * 就地排序 list（老口径也是就地排），再从 cap 处切开。
 */
export function archiveOverflow(u: ArchiveHost, kind: MemoryKind, list: MemoryItem[], cap: number, now = Date.now()): ArchivedEntry[] {
  if (list.length <= cap) return [];
  list.sort(overflowOrder);
  const over = list.splice(cap);
  const out = over.map((it) => ({ ...it, kind, archivedAt: now, reason: 'overflow' as const }));
  (u.archived ||= []).push(...out);
  return out;
}

export function listArchived(u: ArchiveHost): ArchivedEntry[] {
  return u.archived ? [...u.archived] : [];
}

/** 按 at（同毫秒撞 at 时再按正文）在归档表里定位；带了正文却对不上 → -1（绝不误动旁边那条）。 */
function findArchived(u: ArchiveHost, at: number, wantText?: string): number {
  const arr = u.archived || [];
  const norm = (s: string) => (s || '').toLowerCase().replace(/\s+/g, '');
  if (wantText !== undefined) {
    const w = norm(wantText);
    return arr.findIndex((e) => e.at === at && norm(e.text) === w);
  }
  return arr.findIndex((e) => e.at === at);
}

/**
 * 恢复一条归档：挪回它那一类的在册表，at 刷成现在（恢复＝重新确认这句，下次溢出绝不先拿它开刀），
 * 去掉归档字段。在册表可能因此暂时超过 cap——刻意不在这里再溢出别的条目（用户要的是「这条回来」，不是「换一条走」）；
 * 下次 add() 溢出时再按老口径处理。返回恢复后的条目（null＝没找到）。
 */
export function restoreArchived(u: ArchiveHost, at: number, wantText?: string, now = Date.now()): MemoryItem | null {
  const i = findArchived(u, at, wantText);
  if (i < 0) return null;
  const e = u.archived!.splice(i, 1)[0];
  const { kind, archivedAt: _a, reason: _r, mergedInto: _m, ...rest } = e;
  const item: MemoryItem = { ...rest, at: now };
  (kind === 'preference' ? u.preferences : u.facts).push(item);
  return item;
}

/** 彻底删除一条归档（只在用户明确点了「彻底删除」时才调）。返回是否删到。 */
export function purgeArchived(u: ArchiveHost, at: number, wantText?: string): boolean {
  const i = findArchived(u, at, wantText);
  if (i < 0) return false;
  u.archived!.splice(i, 1);
  return true;
}

export interface ConsolidateApplyResult {
  merged: MemoryItem;
  archived: number;
}

/**
 * 落一次整并：sourceAts 那几条（同一类）合成 mergedText 一条——
 *   合成句进在册表（at＝now；重要度＝任一来源重要即重要；「自动记住」标＝所有来源都是自动才保留；
 *   分类 / 缘由 / 适用时机取第一条有的；时效 / 情境只在所有来源**同一档同一情境**时才合（不一样的那组不合，返回 null——
 *   绝不把一事一议合成长期、也绝不把两件事的备忘合成一条）；交付偏好那条永不参与整并（单值、另有口径）。
 *   来源逐条归档（reason=consolidated、mergedInto=合成句的 at）。少于两条来源、或有一条找不到 → null，一个字不动。
 */
export function applyConsolidation(u: ArchiveHost, kind: MemoryKind, sourceAts: number[], mergedText: string, now = Date.now()): ConsolidateApplyResult | null {
  const text = (mergedText || '').trim();
  const list = kind === 'preference' ? u.preferences : u.facts;
  const ats = [...new Set(sourceAts)];
  if (!text || ats.length < 2) return null;
  const idx = ats.map((at) => list.findIndex((it) => it.at === at));
  if (idx.some((i) => i < 0)) return null;
  const src = idx.map((i) => list[i]);
  if (src.some((it) => it.deliveryFormat || it.deliveryLocation)) return null;
  const key = (it: MemoryItem) => `${it.validity || 'durable'}|${it.scopeId || ''}|${it.topic || ''}|${it.validUntil ?? ''}`;
  if (new Set(src.map(key)).size !== 1) return null;
  const first = (pick: (it: MemoryItem) => string | undefined) => src.map(pick).find((v) => !!v);
  const base = src[0];
  const merged: MemoryItem = {
    text,
    at: now,
    ...(src.some((it) => it.imp) ? { imp: true } : {}),
    ...(src.every((it) => it.auto) ? { auto: true } : {}),
    ...(first((it) => it.category) ? { category: first((it) => it.category) as MemoryItem['category'] } : {}),
    ...(first((it) => it.rationale) ? { rationale: first((it) => it.rationale) } : {}),
    ...(first((it) => it.appliesWhen) ? { appliesWhen: first((it) => it.appliesWhen) } : {}),
    ...(base.validity ? { validity: base.validity } : {}),
    ...(base.scopeId ? { scopeId: base.scopeId } : {}),
    ...(base.topic ? { topic: base.topic } : {}),
    ...(base.validUntil !== undefined ? { validUntil: base.validUntil } : {}),
  };
  // 从大下标往小删，下标不漂
  for (const i of [...idx].sort((a, b) => b - a)) list.splice(i, 1);
  (u.archived ||= []).push(...src.map((it) => ({ ...it, kind, archivedAt: now, reason: 'consolidated' as const, mergedInto: now })));
  list.push(merged);
  return { merged, archived: src.length };
}
