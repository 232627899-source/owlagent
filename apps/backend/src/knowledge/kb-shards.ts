/**
 * 知识库按工作区分片（X-04 后半·2026-09-16）——盘上布局与读写的唯一真源。
 *
 * 为什么拆、为什么按工作区（不按条目）：知识库原来是一个 knowledge.json，每次增删改都立即整库序列化、同步写盘（真机 17.4MB）。
 *   真机形状：203 个工作区 · 5066 条 · 最重工作区 4.38MB · 单条最大 2.4MB · 中位 0.9KB。按条目拆会有五千多个文件、启动光读文件就一两秒；
 *   按工作区拆是 203 个文件，最坏写 4.4MB（比整库快约 4 倍），绝大多数小工作区一次只写几 KB。
 *
 * 布局（数据根下）：
 *   knowledge/_format.json          格式标记（有它＝已是分片格式；迁移时最后写、整目录改名是提交点）
 *   knowledge/_meta.json            整库级字段（users 以外的一切，如共享库退订集合 sharedOptOut）——原样透传、一个不丢
 *   knowledge/<工作区段>.json        { user: 原工作区键, knowledge: 该工作区原样（list / vectorEnabled …） }
 * 段名与对话库分片同一把尺（core/strbits.ts 的 shardSeg）；文件名必须等于 shardSeg(里面记的工作区键)——对不上当损坏处理，
 *   杜绝「两个文件都说自己是同一个工作区、谁赢看目录顺序」。
 *
 * 读的口径与原来单文件一致：**损坏即抛**——分片读不出来（空文件留 .empty- 事故副本）就直接报错、原样留在盘上等人处理，
 *   绝不当空库、绝不跳过（静默回空会让随后的保存把损坏件盖掉）。
 * 写：知识库没有防抖、每次写都立刻落盘（落盘成功后才发知识变更通知与事实事件）——分片后照旧同步，只写被改的那几个工作区。
 * 指纹（大小:修改时刻）：知识库按它判断「外部改过没有」（T110：一键恢复 / 交接导入之后不用重启就读得到）；**一律先取指纹再读内容**——
 *   反过来的话，读完、取指纹之间被外部改了，就会把「旧内容」记成「新指纹」，从此再也发现不了。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isShardSeg, shardSeg } from '../core/strbits.js';
import { retryBusySync, writeJsonAtomic } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';

export const KB_SHARD_DIR = 'knowledge';
export const KB_SHARD_FORMAT = 'owlagent-kb-shards-v1';
const FORMAT_FILE = '_format.json';
const META_FILE = '_meta.json';

export interface KbFileShape<U> {
  users: Record<string, U>;
  [k: string]: unknown;
}

export function kbShardRoot(appDataRoot: string): string {
  return path.join(appDataRoot, KB_SHARD_DIR);
}
/** 这个数据根是不是已经是分片格式（有格式标记才算）。 */
export function hasKbShards(appDataRoot: string): boolean {
  return fs.existsSync(path.join(kbShardRoot(appDataRoot), FORMAT_FILE));
}
/** 某个工作区分片的文件名（不含目录）。 */
export function kbShardName(user: string): string {
  return shardSeg(user) + '.json';
}
/**
 * 是不是自家的工作区分片文件：必须是 shardSeg 产得出的段名 + .json。格式标记 / 整库级字段 / 临时件 / 事故副本不是；
 * 同步盘冲突副本（「xx (1).json」）、系统杂项这类别人放进来的文件也一律不碰（不读、不报错、不删）。
 */
export function isKbShardName(name: string): boolean {
  return name.endsWith('.json') && isShardSeg(name.slice(0, -'.json'.length));
}
/** 文件指纹：大小:修改时刻；不存在＝空串。 */
export function fileSig(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}
/** 格式标记指纹：整个分片目录被恢复换掉时会变——知识库据此连形态一起重判。 */
export function kbFormatSignature(appDataRoot: string): string {
  return fileSig(path.join(kbShardRoot(appDataRoot), FORMAT_FILE));
}
export function kbMetaFile(appDataRoot: string): string {
  return path.join(kbShardRoot(appDataRoot), META_FILE);
}

/**
 * 读一个工作区分片。文件不在＝null；空文件 / 坏 JSON＝抛（readJsonStrict 口径，空文件留 .empty- 副本）；
 * 缺工作区键或内容、或文件名与工作区键对不上＝抛（原样留在盘上，一个字不改）。
 */
export function readKbShard<U>(file: string): { user: string; knowledge: U } | null {
  const missing = {}; // 「文件不在」的专用回退值：按引用比，文件里真写着 null 的照样当损坏抛
  const parsed = readJsonStrict<{ user?: unknown; knowledge?: unknown } | null>(file, missing);
  if (parsed === missing) return null;
  if (!parsed || typeof parsed.user !== 'string' || !parsed.knowledge || typeof parsed.knowledge !== 'object') {
    throw new Error(`知识库分片 ${file} 缺工作区键或内容（原样留在盘上，未做任何改动）`);
  }
  if (kbShardName(parsed.user) !== path.basename(file)) {
    throw new Error(`知识库分片 ${file} 里记的工作区键与文件名对不上（原样留在盘上，未做任何改动）`);
  }
  return { user: parsed.user, knowledge: parsed.knowledge as U };
}

/** 读某个分片目录里的整库级字段（users 以外的一切）。不在＝空；空文件 / 坏 JSON＝抛。 */
function readMetaIn(root: string): Record<string, unknown> {
  const m = readJsonStrict<Record<string, unknown> | null>(path.join(root, META_FILE), {});
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`知识库整库级字段 ${path.join(root, META_FILE)} 不是对象（原样留在盘上，未做任何改动）`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) if (k !== 'users') out[k] = v;
  return out;
}
export function readKbMeta(appDataRoot: string): Record<string, unknown> {
  return readMetaIn(kbShardRoot(appDataRoot));
}

/**
 * 读整个知识分片库（目录不存在＝空库）。损坏即抛。顺带交回每个分片的指纹（读之前取的）与整库级字段的指纹，
 * 供在跑的知识库之后按文件判断外部改过没有。
 */
export function readKbShards<U>(root: string): { data: KbFileShape<U>; sigs: Map<string, { sig: string; user: string }>; metaSig: string } {
  const data: KbFileShape<U> = { users: {} };
  const sigs = new Map<string, { sig: string; user: string }>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return { data, sigs, metaSig: '' };
  }
  const metaSig = fileSig(path.join(root, META_FILE));
  Object.assign(data, readMetaIn(root)); // 按传进来的目录读（迁移读回时是临时目录，不是正式目录）
  for (const name of names) {
    if (!isKbShardName(name)) continue;
    const fp = path.join(root, name);
    const sig = fileSig(fp);
    const got = readKbShard<U>(fp);
    if (!got) continue; // 列目录之后被删：当没看见
    data.users[got.user] = got.knowledge;
    sigs.set(name, { sig, user: got.user });
  }
  return { data, sigs, metaSig };
}

/**
 * 写被改的工作区与（需要时）整库级字段。全新数据根先写格式标记（没有它下次启动认不出这是分片库）。
 * 返回写过的每个文件落盘后的指纹（在跑的知识库记下来，自己写的不当成外部改动）。
 */
export function writeKbShards<U>(
  appDataRoot: string,
  d: KbFileShape<U>,
  users: Iterable<string>,
  meta: boolean,
  from = 'fresh',
): { files: Array<{ name: string; user: string; sig: string }>; metaSig?: string } {
  const root = kbShardRoot(appDataRoot);
  if (!hasKbShards(appDataRoot)) writeJsonAtomic(path.join(root, FORMAT_FILE), { format: KB_SHARD_FORMAT, createdAt: new Date().toISOString(), from });
  const files: Array<{ name: string; user: string; sig: string }> = [];
  for (const user of users) {
    const k = d.users[user];
    if (k === undefined) continue; // 知识库从不整个删工作区键（清空＝list 为空），这里没有就是没改
    const fp = path.join(root, kbShardName(user));
    writeJsonAtomic(fp, { user, knowledge: k });
    files.push({ name: kbShardName(user), user, sig: fileSig(fp) });
  }
  if (!meta) return { files };
  writeJsonAtomic(path.join(root, META_FILE), metaOf(d));
  return { files, metaSig: fileSig(path.join(root, META_FILE)) };
}

export function metaOf<U>(d: KbFileShape<U>): Record<string, unknown> {
  const m: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) if (k !== 'users' && v !== undefined) m[k] = v;
  return m;
}

/**
 * 单文件 → 分片的一次性迁移：全部先写临时目录、读回深比对（工作区一个不少、每个工作区逐字段一致、整库级字段一致），
 * 对得上才写格式标记、整目录改名提交；原文件改名留底（绝不删）。任何一步失败：正式目录与原文件都没动，返回原因。
 * 成功时交回盘上每个分片的指纹（迁移刚写完、读回比对过，指纹与内存里那份就是同一份）。
 */
export function migrateKbToShards<U>(
  appDataRoot: string,
  legacyFile: string,
  d: KbFileShape<U>,
): { ok: true; sigs: Map<string, { sig: string; user: string }>; metaSig: string } | { ok: false; reason: string } {
  const root = kbShardRoot(appDataRoot);
  const stamp = Date.now();
  const tmp = path.join(appDataRoot, `${KB_SHARD_DIR}.migrating-${stamp}`);
  const names = new Map<string, string>(); // 分片文件名 → 工作区键（提交后按它取指纹）
  try {
    const users = Object.keys(d.users || {});
    for (const u of users) {
      const name = kbShardName(u);
      if (names.has(name)) throw new Error(`两个工作区（${names.get(name)} / ${u}）落到同一个分片名，为不丢数据先不迁移`);
      names.set(name, u);
      writeJsonAtomic(path.join(tmp, name), { user: u, knowledge: d.users[u] });
    }
    writeJsonAtomic(path.join(tmp, META_FILE), metaOf(d));
    const back = readKbShards<U>(tmp).data;
    const want = users.slice().sort();
    const got = Object.keys(back.users).sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) throw new Error(`读回的工作区对不上（原 ${want.length} 个，读回 ${got.length} 个）`);
    for (const u of want) {
      if (JSON.stringify(d.users[u]) !== JSON.stringify(back.users[u])) throw new Error(`工作区 ${u} 读回内容对不上`);
    }
    if (JSON.stringify(metaOf(d)) !== JSON.stringify(metaOf(back))) throw new Error('整库级字段读回对不上');
    writeJsonAtomic(path.join(tmp, FORMAT_FILE), { format: KB_SHARD_FORMAT, migratedAt: new Date(stamp).toISOString(), from: path.basename(legacyFile), users: want.length });
    // 已有一个没有格式标记的半截目录：挪开留着，绝不删。整目录改名撞「被占用」按 T93 口径退避重试（刚写完的分片正是杀软要扫的）
    if (fs.existsSync(root)) retryBusySync(() => fs.renameSync(root, path.join(appDataRoot, `${KB_SHARD_DIR}.incomplete-${stamp}`)));
    retryBusySync(() => fs.renameSync(tmp, root)); // ← 提交点
  } catch (e) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 临时目录清不掉不影响（下次迁移用新名字） */
    }
    return { ok: false, reason: (e as Error).message };
  }
  try {
    retryBusySync(() => fs.renameSync(legacyFile, `${legacyFile}.migrated-${stamp}`));
  } catch {
    /* 分片已提交；原文件没改名的话下次整库重读时按「旧版程序写过它」并一次，内容相同不会变 */
  }
  const sigs = new Map<string, { sig: string; user: string }>();
  for (const [name, user] of names) sigs.set(name, { sig: fileSig(path.join(root, name)), user });
  return { ok: true, sigs, metaSig: fileSig(path.join(root, META_FILE)) };
}

/**
 * 把旧版程序在分片之后写出的单文件并进来：每个工作区按条目 id 取并集，同一条留 updatedAt 更新的（一样新以分片为准）；
 * 分片里没有的工作区整个加进来；整库级的共享库退订集合取并集（谁关过就算关——只影响本人注入、不动数据，偏保守）。
 * 返回被改的工作区与整库级字段是否变了。
 */
export function mergeLegacyKbInto<E extends { id: string; updatedAt?: number }, U extends { list: E[] }>(
  shards: KbFileShape<U>,
  legacy: KbFileShape<U>,
): { touched: string[]; metaChanged: boolean; added: number; replaced: number } {
  const touched: string[] = [];
  let added = 0;
  let replaced = 0;
  for (const [user, lk] of Object.entries(legacy?.users || {})) {
    if (!lk || !Array.isArray(lk.list)) continue;
    const cur = shards.users[user];
    if (!cur || !Array.isArray(cur.list)) {
      shards.users[user] = lk;
      added += lk.list.length;
      touched.push(user);
      continue;
    }
    const byId = new Map(cur.list.map((e) => [e.id, e]));
    let changed = false;
    for (const e of lk.list) {
      if (!e?.id) continue;
      const have = byId.get(e.id);
      if (!have) {
        cur.list.unshift(e);
        byId.set(e.id, e);
        added += 1;
        changed = true;
      } else if ((e.updatedAt || 0) > (have.updatedAt || 0)) {
        cur.list[cur.list.indexOf(have)] = e;
        byId.set(e.id, e);
        replaced += 1;
        changed = true;
      }
    }
    if (changed) touched.push(user);
  }
  let metaChanged = false;
  const lo = (legacy as { sharedOptOut?: Record<string, boolean> } | undefined)?.sharedOptOut;
  if (lo && typeof lo === 'object') {
    const target = shards as { sharedOptOut?: Record<string, boolean> };
    for (const [k, v] of Object.entries(lo)) {
      if (!v || target.sharedOptOut?.[k]) continue;
      (target.sharedOptOut ||= {})[k] = true;
      metaChanged = true;
    }
  }
  return { touched, metaChanged, added, replaced };
}
