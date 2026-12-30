import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../core/safe-store.js';
import { sha256, shardSeg } from '../core/strbits.js';
import { stripThink } from '../core/text-clean.js';
import type { StoredMessage, StoredConversation } from './conversations.js';
import type { ShardConv } from './conv-shards.js';

// 目录只加快列举，不是存档。顺序、实际存在的文件、删除记录始终由原来的分片读取流程确定。
// 不保留正文、附件或删除账的副本。目录丢失、被改动或来自另一台电脑都可重建。
const CACHE = '_directory.cache';
export const RECENT_ROWS = 60;
type Head = Omit<StoredConversation, 'messages' | 'messageTombstones'>;
interface Item { head: Head; count: number; stamp: string; words?: string }
interface Ref { file: string; stamp: string; count: number; mask?: Buffer; fromIndex?: boolean }

const deferred = new WeakMap<StoredConversation, Ref>();
const files = new WeakMap<ShardConv, Ref>();
const signature = (s: fs.Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs, s.birthtimeMs].join('/');

function header(c: Head): Head {
  const { id, title, updatedAt, pinned, renamed, revision } = c;
  return { id, title, updatedAt, pinned, renamed, revision };
}

export function directoryCount(c: StoredConversation): number {
  return deferred.get(c)?.count ?? (Array.isArray(c.messages) ? c.messages.length : 0);
}

function parseBody(c: StoredConversation, text: string): StoredConversation {
  const value = JSON.parse(text) as StoredConversation;
  if (value?.id !== c.id || (value.revision ?? 0) !== (c.revision ?? 0)) throw new Error('对话版本已变更，请刷新后重试');
  return value;
}

/** 只读遍历不会把已归档的消息重新留在常驻内存里。 */
function assertCurrent(ref: Ref): void {
  if (signature(fs.statSync(ref.file)) !== ref.stamp) throw new Error('历史文件已变更，请刷新后重试');
}

function detached(c: StoredConversation, ref: Ref): StoredConversation {
  assertCurrent(ref);
  return parseBody(c, fs.readFileSync(ref.file, 'utf8'));
}

export function expandConversation(c: StoredConversation): void {
  const ref = deferred.get(c);
  if (!ref) return;
  const full = detached(c, ref);
  // 写入路径需要真正的原对象和所有扩展字段，绝不把目录壳当作会话落盘。
  for (const key of Object.keys(c)) Reflect.deleteProperty(c, key);
  delete (c as {toJSON?: unknown}).toJSON;
  Object.defineProperties(c, Object.getOwnPropertyDescriptors(full));
  deferred.delete(c);
}

function defer(head: Head, ref: Ref): StoredConversation {
  const c: StoredConversation = {
    ...header(head),
    get messages() { return detached(c, ref).messages; },
    get messageTombstones() { return detached(c, ref).messageTombstones; },
  };
  Object.defineProperty(c, 'toJSON', { configurable: true, value: () => detached(c, ref) });
  files.set(c, ref);
  deferred.set(c, ref);
  return c;
}

export function trackConversation(c: ShardConv, file: string, stat: fs.Stats): void {
  const cold = deferred.get(c as StoredConversation);
  // 兼容旧库并入时会原样重写部分未展开的记录。读引用必须跟着新文件走。
  const ref: Ref = cold ?? { file, stamp: '', count: directoryCount(c as StoredConversation) };
  ref.file = file;
  ref.stamp = signature(stat);
  ref.fromIndex = false;
  files.set(c, ref);
}

function load(dir: string, user: string) {
  const map = new Map<string, Item>();
  try {
    const file = path.join(dir, CACHE);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 32 * 1024 * 1024) return map;
    const { digest, entries, workspace } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (workspace !== user || !Array.isArray(entries) || digest !== sha256(JSON.stringify([user, entries]))) return map;
    for (const item of entries as Item[]) {
      const c = item?.head;
      if (typeof c?.id !== 'string' || !c.id || typeof c.title !== 'string' || !Number.isFinite(c.updatedAt)
        || !Number.isSafeInteger(item.count) || item.count < 0 || typeof item.stamp !== 'string') continue;
      map.set(shardSeg(c.id) + '.json', item);
    }
  } catch { map.clear(); }
  return map;
}

/** 只在正常启动时使用。导出、清理引用等严格读取始终直接打开原文件。 */
export function directoryReader(dir: string, user: string, count: number) {
  if (count <= RECENT_ROWS || !user || path.basename(dir) !== shardSeg(user)) return;
  const items = load(dir, user);
  return (name: string, file: string, stat: fs.Stats) => {
    const saved = items.get(name);
    const stamp = signature(stat);
    if (!saved || saved.stamp !== stamp) return;
    const mask = typeof saved.words === 'string' && saved.words.length < 1500 ? Buffer.from(saved.words, 'base64') : undefined;
    return defer(saved.head, { file, stamp, count: saved.count, fromIndex: true, mask: mask && [64, 256, 512, 1024].includes(mask.length) ? mask : undefined });
  };
}

export function needsDirectory(rows: StoredConversation[]): boolean {
  return rows.length > RECENT_ROWS && rows.some(row => !files.get(row)?.fromIndex);
}

export function foldOldRows(rows: ShardConv[]) {
  for (let i = RECENT_ROWS; i < rows.length; i++) {
    const c = rows[i] as StoredConversation, ref = files.get(c);
    if (ref && !deferred.has(c)) {
      ref.mask ??= indexWords(c);
      rows[i] = defer(c, ref);
    }
  }
}

export function checkpointDirectory(root: string, user: string, rows: StoredConversation[]) {
  const dir = path.join(root, shardSeg(user));
  const file = path.join(dir, CACHE);
  if (!fs.existsSync(path.join(dir, '_order.json'))) return;
  if (rows.length <= RECENT_ROWS) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  const entries: Item[] = [];
  for (const c of rows) {
    const ref = files.get(c);
    if (ref && ref.file === path.join(dir, shardSeg(c.id) + '.json')) {
      if (!deferred.has(c)) ref.mask ??= indexWords(c);
      entries.push({ head: header(c), count: ref.count, stamp: ref.stamp, words: ref.mask?.toString('base64') });
    }
  }
  const digest = sha256(JSON.stringify([user, entries]));
  writeJsonAtomic(file, { workspace: user, digest, entries });
}

/** 和正文搜索共用可见文字口径，避免把推理过程作为命中内容。 */
function spokenText(m: StoredMessage | undefined): string {
  const t = m?.content || '';
  return m?.role === 'assistant' ? stripThink(t) : t;
}

// 连续输入和翻页会反复命中旧文件。限量复用已核对过的可见文字，释放或改写对话后不再复用。
// 仅以具体的只读对象为键。不同角色的同名对话、恢复后的新对象和可修改的记录不共享缓存。
let textCache = new WeakMap<StoredConversation, string[]>();
let textBytes = 0;
export function* searchText(c: StoredConversation): IterableIterator<string> {
  const ref = deferred.get(c);
  if (!ref) {
    for (const m of c.messages || []) yield spokenText(m);
    return;
  }
  const hit = textCache.get(c);
  if (hit) {
    assertCurrent(ref);
    yield* hit;
    return;
  }
  const texts = (detached(c, ref).messages || []).map(spokenText);
  const bytes = texts.reduce((n, text) => n + 32 + text.length * 2, 32);
  if (bytes <= 512 * 1024) {
    if (bytes + textBytes > 12 * 1024 * 1024) {
      textCache = new WeakMap();
      textBytes = 0;
    }
    textCache.set(c, texts);
    textBytes += bytes;
  }
  yield* texts;
}

// 按 1、2、4 个 UTF-16 单元记位。只允许用未置位排除，命中仍须读原记录逐条验证。
// 不保留文字副本。长文、老缓存、异常消息直接回读，不能因缺索引漏掉结果。
function bits(mask: Uint8Array, s: string, i: number, n: number, set: boolean): boolean {
  let h = s.charCodeAt(i);
  if (n > 1) h = (h << 16) ^ s.charCodeAt(i + 1);
  if (n === 4) h = Math.imul(h, 65599) ^ (s.charCodeAt(i + 2) << 16) ^ s.charCodeAt(i + 3);
  h = Math.imul(h ^ (h >>> 16), 0x9e3779b1);
  h ^= h >>> 15;
  const a = h & (mask.length * 8 - 1), b = (h >>> 16) & (mask.length * 8 - 1);
  if (set) {
    mask[a >>> 3] |= 1 << (a & 7);
    mask[b >>> 3] |= 1 << (b & 7);
    return true;
  }
  return !!(mask[a >>> 3] & (1 << (a & 7))) && !!(mask[b >>> 3] & (1 << (b & 7)));
}

function indexWords(c: StoredConversation): Buffer | undefined {
  try {
    let size = 0;
    const texts: string[] = [];
    for (const m of c.messages) {
      const text = spokenText(m).toLowerCase();
      size += text.length;
      if (size > 128 * 1024) return;
      if (text) texts.push(text);
    }
    const mask = Buffer.alloc(size < 96 ? 64 : size < 400 ? 256 : size < 2400 ? 512 : 1024);
    for (const text of texts) {
      for (let i = 0; i < text.length; i++) {
        bits(mask, text, i, 1, true);
        if (i + 2 <= text.length) bits(mask, text, i, 2, true);
        if (i + 4 <= text.length) bits(mask, text, i, 4, true);
      }
    }
    return mask;
  } catch { return; }
}

export function mayContain(c: StoredConversation, q: string): boolean {
  const mask = deferred.get(c)?.mask;
  if (!mask || !q) return true;
  const n = q.length >= 4 ? 4 : q.length >= 2 ? 2 : 1;
  for (let i = 0; i + n <= q.length && i < 96; i++) if (!bits(mask, q, i, n, false)) return false;
  return true;
}
