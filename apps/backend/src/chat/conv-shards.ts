/**
 * 对话库按会话分片（X-04·2026-09-16）——盘上布局与读写的唯一真源。
 *
 * 为什么拆：原先全部工作区的全部对话都在一个 conversations.json 里，改一句话就要把整库序列化、同步写盘，
 *   写的那几百毫秒整个后端卡住（真机 23.9MB：p50 236ms / p95 588ms / 最慢 695ms）。按会话拆开后，
 *   改一句话只写那一个会话（真机中位 20KB）。
 *
 * 布局（数据根下）：
 *   conversations/_format.json              格式标记（有它＝已是分片格式；迁移时最后写、整目录改名是提交点）
 *   conversations/<工作区段>/_order.json     { user: 原工作区键, ids: [会话 id，最近在前] }——顺序＝原来数组里的位置
 *   conversations/<工作区段>/<会话段>.json   一个会话的完整内容（与原来数组里那一项逐字段相同）
 * 目录段 / 文件段：纯小写字母数字 _ -、不以 _ 开头、不是 Windows 保留名、不超 64 → 原样；其余一律 '~' + sha256 前 32 位
 *   （Windows 不分大小写，带大写的一律散列，杜绝 Admin / admin 落进同一个目录；原值都存在文件里，不靠反解目录名）。
 *
 * 崩溃安全（每个文件本身是原子写：临时文件 + 刷盘 + 改名）：
 *   写一个工作区＝① 目录第一次建时先写一份顺序表（工作区键先落盘，之后崩在哪都认得出是谁的）
 *              ② 要删的会话先改名成 .trash（改名是原子的：崩在这之后它就已经算删了）
 *              ③ 写变了的会话 ④ 写顺序表 ⑤ 删掉 .trash。
 *   读的时候对账：顺序表里有、文件也在的按顺序；**文件在、顺序表里没有的追加在后（崩在③④之间新写的会话绝不丢）**；
 *   .trash 视为已删；常规读取时单个坏文件原样留证再跳过，破坏性清理则用 readShardsStrict 拒绝不完整快照。
 */
import fs from 'node:fs';
import { directoryReader, foldOldRows, trackConversation } from './conv-directory.js';
import path from 'node:path';
import { retryBusySync, writeJsonAtomic } from '../core/safe-store.js';
import { shardSeg } from '../core/strbits.js';
import { conversationMediaUrls, readReferenceJson, referenceObject } from '../cleanup/reference-store.js';

export const SHARD_DIR = 'conversations';
export const SHARD_FORMAT = 'owlagent-conv-shards-v1';
const FORMAT_FILE = '_format.json';
const ORDER_FILE = '_order.json';
const TRASH_SUFFIX = '.trash';

// 只回收本进程族的未提交分片与顺序表。探测权限不足、进程号复用时都保留。
// 严格读取（备份检查、引用核对）不触碰文件。
const PREWRITE_NAME = /^(?:[a-z0-9][a-z0-9_-]{0,63}|~[a-f0-9]{32}|_order)\.json\.tmp-([1-9]\d{0,9})-\d{6,20}$/;
function discardAbandonedWrite(file: string, name: string, stopped: Map<number, boolean>): void {
  const match = PREWRITE_NAME.exec(name);
  if (!match) return;
  const pid = Number(match[1]);
  if (pid === process.pid || pid > 0x7fffffff) return;
  if (!stopped.has(pid)) {
    try {
      process.kill(pid, 0); // 信号 0 只检查存活，不发送信号
      stopped.set(pid, false);
    } catch (e) {
      stopped.set(pid, (e as NodeJS.ErrnoException).code === 'ESRCH');
    }
  }
  if (!stopped.get(pid)) return;
  try {
    if (fs.lstatSync(file).isFile()) fs.unlinkSync(file);
  } catch {
    // 被占用或只读，下次再核对。
  }
}

/** 分片里存的会话：只依赖 id / updatedAt 两个字段，其余原样透传（不在这里重复定义会话结构）。 */
export interface ShardConv {
  id: string;
  updatedAt: number;
}
export interface ShardConversationTombstone {
  id: string;
  revision: number;
  deletedAt: number;
}
export type ShardUsers<T extends ShardConv> = Record<string, T[]>;
export type ShardConversationTombstones = Record<string, ShardConversationTombstone[]>;

function normalizeConversationTombstones(value: unknown): ShardConversationTombstone[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, ShardConversationTombstone>();
  for (const raw of value) {
    const t = raw as Partial<ShardConversationTombstone> | null;
    if (!t || typeof t.id !== 'string' || !t.id) continue;
    const revision = Number(t.revision);
    const deletedAt = Number(t.deletedAt);
    if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isFinite(deletedAt) || deletedAt < 0) continue;
    const prev = byId.get(t.id);
    if (!prev || deletedAt >= prev.deletedAt) byId.set(t.id, { id: t.id, revision, deletedAt });
  }
  return [...byId.values()];
}

export function shardRoot(appDataRoot: string): string {
  return path.join(appDataRoot, SHARD_DIR);
}

/** 这个数据根是不是已经是分片格式（有格式标记才算；没有标记的半截目录不算）。 */
export function hasShards(appDataRoot: string): boolean {
  return fs.existsSync(path.join(shardRoot(appDataRoot), FORMAT_FILE));
}

/** 格式标记的签名（大小+修改时刻）：整目录被恢复 / 换掉时它会变——对话库据此知道要重读。 */
export function formatSignature(appDataRoot: string): string {
  try {
    const st = fs.statSync(path.join(shardRoot(appDataRoot), FORMAT_FILE));
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readOrder(dir: string) {
  return readJson(path.join(dir, ORDER_FILE)) as { user?: unknown; ids?: unknown; conversationTombstones?: unknown };
}

/** 清理作业前只读回本次交付。不能为确认一条回复遍历所有账号，也不能顺手隔离别人的坏文件。 */
export function readConversationShard<T extends ShardConv>(root: string, user: string, id: string): T | undefined {
  const dir = path.join(root, shardSeg(user));
  const order = readOrder(dir);
  if (order.user !== user || normalizeConversationTombstones(order.conversationTombstones).some((t) => t.id === id)) return;
  // 和正常恢复一致，崩溃时顺序表可能落后于已经提交的文件。按原始 id 核对，不能只认文件名。
  const conv = readJson(path.join(dir, shardSeg(id) + '.json')) as T;
  return conv?.id === id ? conv : undefined;
}

/** 常规读取可隔离坏分片；strict 用于破坏性清理，只读且不允许任何信息缺失。 */
type ReadMode = 'directory' | ((conversation: ShardConv) => void);
function readUserDir(dir: string, onNote: (msg: string) => void, strict: boolean, mode?: ReadMode): {
  user: string;
  list: ShardConv[];
  conversationTombstones: ShardConversationTombstone[];
  bytes: number;
} | null {
  let user = '';
  let orderIds: string[] = [];
  let conversationTombstones: ShardConversationTombstone[] = [];
  let bytes = 0;
  try {
    const o = readOrder(dir);
    if (typeof o.user === 'string') user = o.user;
    if (Array.isArray(o.ids)) orderIds = o.ids.filter((x): x is string => typeof x === 'string');
    if (strict && (!user || (o.ids !== undefined && (!Array.isArray(o.ids) || o.ids.some((id) => typeof id !== 'string'))))) {
      throw new Error('顺序表缺工作区键或会话 id 不完整');
    }
    conversationTombstones = normalizeConversationTombstones(o.conversationTombstones);
  } catch (e) {
    if (strict) throw new Error(`会话顺序表不可完整读取：${dir}`, { cause: e });
  }
  const deletedIds = new Set(conversationTombstones.map((t) => t.id));
  const byId = new Map<string, ShardConv>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (strict) throw e;
    return null;
  }
  const directory = mode === 'directory' && !strict;
  const lookup = directory ? directoryReader(dir, user, names.length) : undefined;
  const stopped = new Map<number, boolean>();
  for (const name of names) {
    const fp = path.join(dir, name);
    if (directory && name.includes('.json.tmp-') && !name.endsWith('.json')) {
      discardAbandonedWrite(fp, name, stopped);
      continue;
    }
    if (name.endsWith(TRASH_SUFFIX)) {
      if (!strict) {
        try {
          fs.rmSync(fp, { force: true });
        } catch {
          /* 收不掉下次再收 */
        }
      }
      continue;
    }
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    let snapshot: ShardConv | undefined;
    try {
      let stat: fs.Stats | undefined;
      if (lookup) {
        try { stat = fs.statSync(fp); } catch { /* 取不到属性时仍核对原件 */ }
      }
      let indexed: ShardConv | undefined;
      if (stat && lookup) {
        // 缓存异常只能回退读原件，不能让完整分片被当成损坏文件隔离。
        try { indexed = lookup(name, fp, stat); } catch { /* 回读 */ }
      }
      const conv = indexed ?? readJson(fp) as ShardConv;
      if (!conv || typeof conv.id !== 'string' || !conv.id) throw new Error('缺会话 id');
      if (strict && byId.has(conv.id)) throw new Error(`重复会话 id：${conv.id}`);
      if (deletedIds.has(conv.id)) {
        if (!strict) {
          try {
            retryBusySync(() => fs.renameSync(fp, fp + TRASH_SUFFIX));
            fs.rmSync(fp + TRASH_SUFFIX, { force: true });
          } catch {
            /* 删除账已经生效；残件收不掉也不把会话读回来 */
          }
        }
        continue;
      }
      // 引用核对逐条取出 URL，只有 id 和时间需要留下做顺序表对账。
      if (strict && typeof mode === 'function') snapshot = conv;
      byId.set(conv.id, snapshot ? { id: conv.id, updatedAt: conv.updatedAt } : conv);
      try {
        const info = stat ?? fs.statSync(fp);
        bytes += info.size;
        if (directory && !indexed) trackConversation(conv, fp, info);
      } catch (e) {
        if (strict) throw e;
      }
    } catch (e) {
      if (strict) throw new Error(`会话分片不可完整读取：${fp}`, { cause: e });
      const dest = `${fp}.corrupt-${Date.now()}`;
      try {
        retryBusySync(() => fs.renameSync(fp, dest));
      } catch {
        /* 挪不动就原地留着，下次照样跳过 */
      }
      onNote(`对话分片读不出来，已原样留证到 ${dest}：${(e as Error).message}`);
    }
    if (snapshot && typeof mode === 'function') mode(snapshot);
  }
  if (!user) {
    if (byId.size === 0) return null;
    onNote(`对话分片目录 ${dir} 缺工作区键（顺序表丢了），这些会话暂不挂到任何人名下、文件原样保留`);
    return null;
  }
  const list: ShardConv[] = [];
  const seen = new Set<string>();
  for (const id of orderIds) {
    const c = byId.get(id);
    if (strict && !c && !deletedIds.has(id)) throw new Error(`顺序表中的会话文件缺失：${dir}/${id}`);
    if (c && !seen.has(id)) {
      list.push(c);
      seen.add(id);
    }
  }
  const extra = [...byId.values()].filter((c) => !seen.has(c.id)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (extra.length) onNote(`对话分片 ${user}：${extra.length} 个会话不在顺序表里（上次写到一半），已按时间接在后面`);
  return { user, list: [...list, ...extra], conversationTombstones, bytes };
}

/** 读整个分片库。order＝盘上顺序表（对账后）——对话库据此算下次落盘要删哪些、顺序变没变。 */
export function readShards<T extends ShardConv>(
  root: string,
  onNote: (msg: string) => void = () => {},
  strict = false,
  mode?: ReadMode,
): { users: ShardUsers<T>; order: Map<string, string[]>; conversationTombstones: ShardConversationTombstones; bytes: number } {
  const users: ShardUsers<T> = {};
  const order = new Map<string, string[]>();
  const conversationTombstones: ShardConversationTombstones = {};
  let bytes = 0;
  let names: string[] = [];
  try {
    if (strict) {
      const format = readJson(path.join(root, FORMAT_FILE)) as { format?: unknown };
      if (format?.format !== SHARD_FORMAT) throw new Error('会话分片格式标记不匹配');
    }
    names = fs.readdirSync(root);
  } catch (e) {
    if (strict) throw e;
    return { users, order, conversationTombstones, bytes };
  }
  for (const name of names) {
    if (name.startsWith('_') || name.startsWith('.')) continue; // _format.json 与 .repair-backup 等内部维护目录不属于工作区分片
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch (e) {
      if (strict) throw e;
      continue;
    }
    const got = readUserDir(dir, onNote, strict, mode);
    if (!got) continue;
    if (mode === 'directory' && !strict) foldOldRows(got.list);
    if (strict && Object.hasOwn(users, got.user)) throw new Error(`工作区键重复：${got.user}`);
    users[got.user] = got.list as T[];
    order.set(got.user, got.list.map((c) => c.id));
    conversationTombstones[got.user] = got.conversationTombstones;
    bytes += got.bytes;
  }
  return { users, order, conversationTombstones, bytes };
}

export function readShardsStrict<T extends ShardConv>(root: string): { users: ShardUsers<T> } {
  return readShards<T>(root, () => {}, true);
}

// 扫描工作线程和实际清理走同一份严格校验。这里不能修复或挪走原件，不能依靠目录缓存。
export function conversationReferences(root: string): string[] {
  const file = path.join(root, 'conversations.json');
  const out = new Set<string>();
  const add = (users: Record<string, unknown>) => {
    for (const url of conversationMediaUrls(users)) out.add(url);
  };
  if (hasShards(root)) {
    readShards(shardRoot(root), () => {}, true, c => add({ current: [c] }));
  }
  if (fs.existsSync(file)) {
    const legacy = referenceObject(readReferenceJson(file, { users: {} }), '会话库');
    add(referenceObject(legacy.users, '会话 users'));
  }
  return [...out];
}

export function shardOrderWrite(
  dir: string, user: string, ids: string[], tombstones: ShardConversationTombstone[] = [],
): { file: string; value: Record<string, unknown> } {
  return {
    file: path.join(dir, ORDER_FILE),
    value: { user, ids, ...(tombstones.length ? { conversationTombstones: tombstones } : {}) },
  };
}

/**
 * 把一个工作区落盘（只写变了的）。writeIds＝'all' 写全部；否则写这些 id，外加「顺序表里原来没有的」新会话（漏标也不会漏写）。
 * prevOrder＝盘上原来的顺序（没写过＝空）。返回新的顺序与本次写入的字节数。
 */
export function writeUserShards(
  root: string,
  user: string,
  list: ShardConv[],
  writeIds: Set<string> | 'all',
  prevOrder: string[],
  conversationTombstones: ShardConversationTombstone[] = [],
  writePrepared: (file: string, value: unknown) => void = writeJsonAtomic,
): { order: string[]; bytes: number; wrote: number; removed: number } {
  const dir = path.join(root, shardSeg(user));
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const c of list) {
    if (c && typeof c.id === 'string' && c.id && !seen.has(c.id)) {
      ids.push(c.id);
      seen.add(c.id);
    }
  }
  const prevSet = new Set(prevOrder);
  const orderFile = path.join(dir, ORDER_FILE);
  let previousTombstones: ShardConversationTombstone[] = [];
  try {
    const prev = readJson(orderFile) as { conversationTombstones?: unknown };
    previousTombstones = normalizeConversationTombstones(prev.conversationTombstones);
  } catch {
    /* 首次写入或顺序表损坏时按没有旧删除账处理 */
  }
  const nextTombstones = normalizeConversationTombstones(conversationTombstones);
  const tombstonesChanged = JSON.stringify(previousTombstones) !== JSON.stringify(nextTombstones);
  const orderData = (orderIds: string[]) => shardOrderWrite(dir, user, orderIds, nextTombstones).value;
  // ① 顺序表先上盘；删除账变化时也在搬分片前先落盘，崩溃后旧写入仍不能复活会话
  if (!fs.existsSync(orderFile)) writeJsonAtomic(orderFile, orderData(prevOrder));
  else if (tombstonesChanged) writeJsonAtomic(orderFile, orderData(prevOrder));
  // ② 要删的先改名成 .trash
  const trashed: string[] = [];
  for (const id of prevOrder) {
    if (seen.has(id)) continue;
    const fp = path.join(dir, shardSeg(id) + '.json');
    try {
      if (fs.existsSync(fp)) {
        retryBusySync(() => fs.renameSync(fp, fp + TRASH_SUFFIX)); // 被占用退避重试：改名没成这条下次会「删了又回来」
        trashed.push(fp + TRASH_SUFFIX);
      }
    } catch {
      /* 改名失败：删除账仍挡住读取；残留文件留到下次收 */
    }
  }
  // ③ 写变了的会话
  let bytes = 0;
  let wrote = 0;
  for (const c of list) {
    if (!c?.id) continue;
    if (writeIds !== 'all' && !writeIds.has(c.id) && prevSet.has(c.id)) continue;
    const fp = path.join(dir, shardSeg(c.id) + '.json');
    writePrepared(fp, c);
    wrote += 1;
    try {
      const stat = fs.statSync(fp);
      bytes += stat.size;
      trackConversation(c, fp, stat);
    } catch {
      /* 只做统计 */
    }
  }
  // ④ 顺序表（顺序或删除账变了才写）
  const same = ids.length === prevOrder.length && ids.every((id, i) => id === prevOrder[i]);
  if (!same || tombstonesChanged) writePrepared(orderFile, orderData(ids));
  // ⑤ 收掉 .trash
  for (const t of trashed) {
    try {
      fs.rmSync(t, { force: true });
    } catch {
      /* 读的时候会再收 */
    }
  }
  return { order: ids, bytes, wrote, removed: trashed.length };
}

/**
 * 单文件 → 分片的一次性迁移。全部先写进临时目录、**读回来逐会话深比对**，对得上才写格式标记、整目录改名成正式目录
 * （改名＝提交点），最后把原文件改名留底（绝不删）。任何一步失败：正式目录一个字都没动、原文件原样在，返回失败原因，
 * 调用方继续按老办法用原文件，下次启动再试。
 */
export function migrateToShards<T extends ShardConv>(
  appDataRoot: string,
  legacyFile: string,
  users: ShardUsers<T>,
  onNote: (msg: string) => void = () => {},
  conversationTombstones: ShardConversationTombstones = {},
): { ok: true; order: Map<string, string[]>; conversationTombstones: ShardConversationTombstones; bytes: number; conversations: number } | { ok: false; reason: string } {
  const root = shardRoot(appDataRoot);
  const stamp = Date.now();
  const tmp = path.join(appDataRoot, `${SHARD_DIR}.migrating-${stamp}`);
  try {
    let total = 0;
    for (const [user, list] of Object.entries(users)) {
      const arr = Array.isArray(list) ? list : [];
      const uniq = new Set(arr.map((c) => c?.id));
      if (uniq.size !== arr.length || arr.some((c) => !c?.id)) {
        throw new Error(`工作区 ${user} 里有重复或缺 id 的会话（${arr.length} 条里只有 ${uniq.size} 个不同 id），为不丢任何一条先不迁移`);
      }
      writeUserShards(tmp, user, arr, 'all', [], conversationTombstones[user] || []);
      total += arr.length;
    }
    // 读回深比对：工作区一个不少、顺序一致、每个会话逐字段一致
    const back = readShards<T>(tmp, onNote);
    const wantUsers = Object.keys(users).sort();
    const gotUsers = Object.keys(back.users).sort();
    if (JSON.stringify(wantUsers) !== JSON.stringify(gotUsers)) throw new Error(`读回的工作区对不上（原 ${wantUsers.length} 个，读回 ${gotUsers.length} 个）`);
    for (const user of wantUsers) {
      const a = users[user] || [];
      const b = back.users[user] || [];
      if (a.length !== b.length) throw new Error(`工作区 ${user} 读回会话数对不上（原 ${a.length}，读回 ${b.length}）`);
      for (let i = 0; i < a.length; i++) {
        if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) throw new Error(`工作区 ${user} 第 ${i + 1} 个会话（${a[i].id}）读回内容对不上`);
      }
    }
    writeJsonAtomic(path.join(tmp, FORMAT_FILE), { format: SHARD_FORMAT, migratedAt: new Date(stamp).toISOString(), from: path.basename(legacyFile), users: wantUsers.length, conversations: total });
    // 已有一个没有格式标记的半截目录（多半是更早一次迁移没做完）：挪开留着，绝不删
    // 整目录改名：刚写完的一堆分片正是杀软/索引要扫的，Windows 上目录里任一文件被人打开着改名就会被拒——按 T93 口径退避重试
    if (fs.existsSync(root)) retryBusySync(() => fs.renameSync(root, path.join(appDataRoot, `${SHARD_DIR}.incomplete-${stamp}`)));
    retryBusySync(() => fs.renameSync(tmp, root)); // ← 提交点
  } catch (e) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 临时目录清不掉不影响（下次迁移用新名字） */
    }
    return { ok: false, reason: (e as Error).message };
  }
  // 原文件改名留底：到这一步分片已经提交；改名失败也不回退（分片是真源，原文件只是留底）
  try {
    retryBusySync(() => fs.renameSync(legacyFile, `${legacyFile}.migrated-${stamp}`));
  } catch (e) {
    onNote(`对话库已迁成分片，但原文件没能改名留底（${(e as Error).message}）——下次启动会按「旧版程序写过它」合并一次，内容相同不会变`);
  }
  const back = readShards<T>(root, onNote);
  let conversations = 0;
  for (const l of Object.values(back.users)) conversations += l.length;
  return { ok: true, order: back.order, conversationTombstones: back.conversationTombstones, bytes: back.bytes, conversations };
}

/** 把旧版程序在分片之后写出的单文件并进来：按会话 id 取并集，同一个会话留 updatedAt 更新的那份（一样新以分片为准）。 */
export function mergeLegacyInto<T extends ShardConv>(
  shards: ShardUsers<T>,
  legacy: ShardUsers<T>,
): { users: ShardUsers<T>; touched: string[]; added: number; replaced: number } {
  const touched: string[] = [];
  let added = 0;
  let replaced = 0;
  for (const [user, legacyList] of Object.entries(legacy || {})) {
    if (!Array.isArray(legacyList) || !legacyList.length) continue;
    const cur = shards[user] || [];
    const byId = new Map(cur.map((c) => [c.id, c]));
    let changed = false;
    for (const c of legacyList) {
      if (!c?.id) continue;
      const have = byId.get(c.id);
      if (!have) {
        byId.set(c.id, c);
        added += 1;
        changed = true;
      } else if ((c.updatedAt || 0) > (have.updatedAt || 0)) {
        byId.set(c.id, c);
        replaced += 1;
        changed = true;
      }
    }
    if (changed) {
      shards[user] = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      touched.push(user);
    }
  }
  return { users: shards, touched, added, replaced };
}
