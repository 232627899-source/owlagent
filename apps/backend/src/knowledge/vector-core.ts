import path from 'node:path';
import fs from 'node:fs';
import { readJsonSafe, writeJsonAtomic, DataCorruptionError } from '../core/safe-store.js';
import { ensureDir } from '../config/paths.js';
import {
  embedWith,
  LOCAL_EMBEDDING,
  LOCAL_EMBED_SIG,
  REMOTE_EMBED_QUERY_TIMEOUT_MS,
  REMOTE_EMBED_TIMEOUT_MS,
  REMOTE_EMBED_BUILD_RETRIES,
  type KbEmbedding,
} from './embedder.js';
import { createLogger } from '../core/logger.js';
// 切块族（T174 下沉到 chunk-core.ts·纯函数零依赖，供 trust.ts 的入库风险逐块定位复用同一把尺）；
//   这里再导出，vector-store.ts / 单测 / 其余调用方的 import 路径逐字不变（零回归）。
import { chunkText } from './chunk-core.js';
export { chunkText } from './chunk-core.js';

/**
 * 知识库向量索引·**纯算法核**（用户 2026-06-27·检索移出主线程）：
 * 把"切块 / 嵌入 / 落盘 / 余弦 Top-K"这套**计算逻辑只写这一处**，由两个壳调用——
 *   - 工作线程壳（vector-worker.ts）：正常态在此跑，CPU 密集的嵌入与余弦不占后端主线程；
 *   - 主线程代理（vector-store.ts）：万一工作线程不可用，原地降级跑同一套核，行为与改造前完全一致。
 * 这样"同一逻辑只留一处"，且无论走哪条路结果一字不差。
 *
 * 设计（沿用原 vector-store）：
 *   - **按用户分文件**存（`knowledge-vectors/<base64url(用户名)>.json`，向量 base64(Float32) 压缩）；增删某条目只重写该用户文件。
 *   - **首次用到一次性载入内存**：检索是纯内存遍历算余弦（归一化后即点积），Top-K。
 *   - 单条目块数封顶，防超大文档炸内存。规模再大（上亿字）可换 ANN/磁盘索引，本层接口不变。
 */
const log = createLogger('knowledge-vec');

export interface MemChunk {
  entryId: string;
  text: string;
  vec: Float32Array;
}
interface StoredChunk {
  e: string; // entryId
  t: string; // chunk text
  v: string; // base64(Float32 vector)
}

export interface SearchHit {
  entryId: string;
  text: string;
  score: number;
}

/** 某用户的向量集：sig 标识这批向量出自哪个嵌入源（**单文件单签名**铁律：一份文件里绝不混两种空间的向量）。 */
export interface UserVec {
  sig: string;
  chunks: MemChunk[];
  /** 只建了前面一部分的条目：大条目边建边存，中途退出就停在一半。已有的块照样能搜，但不能当成建好了。 */
  partial?: string[];
}

/** 向量索引运行态：一份内存索引 + 其所在目录。工作线程持一份；主线程降级时各自持一份（互不串）。 */
export interface VecState {
  dir: string;
  /** 内存索引：用户名 → 该用户的向量集（含嵌入源签名）。 */
  mem: Map<string, UserVec>;
  loaded: boolean;
  /** 换嵌入源后的重建在途表：用户名 → 重建 Promise（并发去重，同一用户同时只跑一份重建）。 */
  rebuilding: Map<string, Promise<boolean>>;
  /** 每个用户正在建哪些条目：条目号 → 最近一次来建的记号。条目删了、智能检索关了就从这里拿走，建到一半的跟着停下。 */
  wanted: Map<string, Map<string, object>>;
  /** 上次重建失败时间：失败后冷却一段时间再自动重试，绝不逐轮对话反复捶一个坏掉的远程端点。 */
  rebuildFailAt: Map<string, number>;
  /**
   * 向量文件**暂时读不出来**的工作区（非损坏类：多为杀毒/同步软件正占用、权限抖动）→ 最近一次尝试的时刻。
   * 补读成功之前**绝不往这些工作区的向量文件写**：内存里此刻没有他的旧向量，写就等于拿「只含新条目」的一份
   * 覆盖掉盘上已建好的完整索引（语义检索悄悄失效、云端嵌入还得重花钱重算）。每次要读/要写他时先补读一次，读通即恢复。
   */
  unreadable: Map<string, number>;
  /** 连向量目录都没列出来（极少见）：此刻谁有文件都不知道——内存里没有的工作区，读写前一律先按需补读。 */
  dirUnreadable: boolean;
}

/** 「暂停写入」报错里的固定标记：整库建索引据此认出「不是这一条的毛病」、整轮先停（别给几千条挨个刷同一句失败）。 */
export const VEC_FILE_UNREADABLE = '向量索引文件暂时读不出来';

export function createState(appDataRoot: string): VecState {
  return {
    dir: path.join(appDataRoot, 'knowledge-vectors'),
    mem: new Map(),
    loaded: false,
    rebuilding: new Map(),
    wanted: new Map(),
    rebuildFailAt: new Map(),
    unreadable: new Map(),
    dirUnreadable: false,
  };
}

function b64FromVec(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}
function vecFromB64(s: string): Float32Array {
  const buf = Buffer.from(s, 'base64');
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
}

function fileOf(state: VecState, username: string): string {
  return path.join(state.dir, `${Buffer.from(username).toString('base64url')}.json`);
}

/** 把盘上一份向量文件的内容还原成内存形状（旧文件没写 sig 的一律视同内置本地模型——历史数据全是它算的）。 */
function toUserVec(data: { sig?: string; chunks?: StoredChunk[]; partial?: string[] }): UserVec {
  const chunks = (data.chunks || []).map((c) => ({ entryId: c.e, text: c.t, vec: vecFromB64(c.v) }));
  return {
    sig: typeof data.sig === 'string' && data.sig ? data.sig : LOCAL_EMBED_SIG,
    chunks,
    partial: Array.isArray(data.partial) ? data.partial : maybePartial(chunks),
  };
}

/**
 * 旧版写的文件没记哪些条目只建了一半。旧版也是每 PERSIST_EVERY 块存一次，停在半路的块数正好是它的整数倍，这样的都按没建完算：
 * 真没建完的能补上，碰巧建完的多建一次。
 */
function maybePartial(chunks: MemChunk[]): string[] {
  const count = new Map<string, number>();
  for (const c of chunks) count.set(c.entryId, (count.get(c.entryId) ?? 0) + 1);
  return [...count].filter(([, n]) => n % PERSIST_EVERY === 0).map(([id]) => id);
}

/** 同一个工作区「暂时读不出来」的告警至多每分钟一条（整库建索引/状态轮询会连着问很多次，别刷屏）。 */
const UNREADABLE_WARN_GAP_MS = 60_000;

/**
 * 读一个工作区的向量文件进内存——**每个文件各自容错**（2026-09-15 优化盘点）：
 * 老写法一个 try 包住整个载入循环，一份读坏，排在它后面的全都没载入、却已标成「载入完成」；
 * 这些工作区下次增量建索引，就会把盘上完整的向量覆盖成只剩新条目。现在逐个判：
 *   · 读到 → 进内存；文件不存在 → 'missing'（没有可覆盖的东西）；
 *   · 已损坏（JSON 解析不了）→ readJsonSafe 已原样留证 .corrupt-*，原文件里的向量本就救不回：按空索引处理、照常可写
 *     （与改造前同口径·不丢能力；内存里放个空壳，免得之后每问一次就再读一遍、再留一份证）；
 *   · 其余读错（被占用/权限）→ 记进 unreadable：补读成功之前暂停写入。
 */
function loadUserFile(state: VecState, username: string, file: string = fileOf(state, username)): 'ok' | 'missing' | 'corrupt' | 'unreadable' {
  try {
    if (!fs.existsSync(file)) {
      state.unreadable.delete(username);
      return 'missing';
    }
    state.mem.set(username, toUserVec(readJsonSafe<{ sig?: string; chunks: StoredChunk[] }>(file, { chunks: [] })));
    state.unreadable.delete(username);
    return 'ok';
  } catch (e) {
    if (e instanceof DataCorruptionError) {
      state.unreadable.delete(username);
      state.mem.set(username, { sig: LOCAL_EMBED_SIG, chunks: [] });
      log.warn(`向量索引文件已损坏（原样留证：${e.backup}），该工作区按空索引处理，重建索引即可恢复：${username}`);
      return 'corrupt';
    }
    const prev = state.unreadable.get(username) || 0;
    const now = Date.now();
    state.unreadable.set(username, now);
    if (now - prev >= UNREADABLE_WARN_GAP_MS) {
      log.warn(`${VEC_FILE_UNREADABLE}（${(e as Error).message}）——为免覆盖盘上已建好的向量，暂停写入这个工作区的索引，稍后自动补读：${username}`);
    }
    return 'unreadable';
  }
}

/**
 * 这个工作区的向量此刻「能安全读写」吗？——不在暂停名单里（且目录没读坏过、或他已在内存）→ 能；
 * 否则当场补读一次：读通 / 本就没有文件 / 已损坏按空处理 → 能；仍读不出 → 不能（写入方据此暂停、检索走关键词）。
 */
function userReadable(state: VecState, username: string): boolean {
  const suspect = state.unreadable.has(username) || (state.dirUnreadable && !state.mem.has(username));
  if (!suspect) return true;
  return loadUserFile(state, username) !== 'unreadable';
}

/** 删除类改动前的同一道闸：读不出来就这次先不改写他的向量文件（已删条目的残留块在检索时会被过滤掉、不会注入模型）。 */
function writableOrWarn(state: VecState, username: string): boolean {
  if (userReadable(state, username)) return true;
  log.warn(`${VEC_FILE_UNREADABLE}：这次删除先不改写 ${username} 的向量文件（残留块在检索时会被过滤、不会注入模型），补读成功后照常`);
  return false;
}

/** 首次用到把所有用户的向量从盘载入内存（一次性，幂等）。旧文件没写 sig 的一律视同内置本地模型（历史数据全是它算的）。 */
export function ensureLoaded(state: VecState): void {
  if (state.loaded) return;
  state.loaded = true;
  let files: string[];
  try {
    if (!fs.existsSync(state.dir)) return;
    files = fs.readdirSync(state.dir);
  } catch (e) {
    state.dirUnreadable = true;
    log.warn(`载入向量索引失败（目录读不出来：${(e as Error).message}）——各工作区在用到时再逐个补读，补读成功前绝不写它们的向量文件`);
    return;
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const username = Buffer.from(f.replace(/\.json$/, ''), 'base64url').toString();
    loadUserFile(state, username, path.join(state.dir, f));
  }
  const paused = state.unreadable.size;
  log.info(`知识库向量索引已载入：${state.mem.size} 个用户${paused ? `（另有 ${paused} 个暂时读不出来：已暂停写入、用到时自动补读）` : ''}`);
}

/**
 * ★T110 单工作区热重载：把某个工作区的向量文件从盘重读一份覆盖内存（交接包导入 / 一键恢复后用）。
 * 只动这一个键：其它工作区的索引一字不碰；不触发重建、不写盘（盘是真源，这里纯读）。
 * 文件不存在＝该工作区确实没有向量了（比如恢复包里就没有）→ 把内存里的旧值删掉，绝不留幽灵索引。
 * 返回重读到的块数；读失败返回 -1（如实上报，调用方据此报「没能热加载」而不是假装成功）。
 */
export function reloadUser(state: VecState, username: string): number {
  ensureLoaded(state); // 先保证全量载入过——否则 loaded 仍是 false，下一次 ensureLoaded 会把本次结果连同别人的一起重读（结果一样，只是白读一趟）
  const f = fileOf(state, username);
  try {
    if (!fs.existsSync(f)) {
      state.mem.delete(username);
      state.unreadable.delete(username);
      return 0;
    }
    const uv = toUserVec(readJsonSafe<{ sig?: string; chunks: StoredChunk[] }>(f, { chunks: [] }));
    state.mem.set(username, uv);
    state.unreadable.delete(username);
    log.info(`向量索引热重载：${username} → ${uv.chunks.length} 块`);
    return uv.chunks.length;
  } catch (e) {
    // 读失败时内存里那份是恢复/导入**之前**的旧索引——留着它，下一次写就会拿旧数据盖掉刚换进来的文件（优化盘点补的一刀）。
    //   损坏 → 按空索引处理（已留证、可重建）；其余读错 → 丢掉旧内存态并暂停写入，补读成功再恢复。
    state.mem.delete(username);
    if (e instanceof DataCorruptionError) {
      state.mem.set(username, { sig: LOCAL_EMBED_SIG, chunks: [] });
      state.unreadable.delete(username);
    } else {
      state.unreadable.set(username, Date.now());
    }
    log.warn(`向量索引热重载失败（${username}）：${(e as Error).message}`);
    return -1;
  }
}

/**
 * ★T110 全量失效：一键恢复把整个 knowledge-vectors/ 目录换掉后调一次——内存索引整个丢弃、
 * 下一次任何操作经 ensureLoaded 从盘全量重读（懒加载，不在这里同步读盘阻塞恢复回执）。
 * ★铁律 0：**刻意不动 state.rebuilding**——在途重建的 Promise 还有等待者持着，撕掉会让它们永远悬挂；
 *   那份重建完工时会拿「当前 mem」对齐，对不上就自弃本轮、稍后重来（reconcile 一路已有此路径），数据不丢。
 *   rebuildFailAt 反而要清：数据整批换过了，旧的失败冷却不该压着新数据不给重建（能力只增不减）。
 */
export function invalidateAll(state: VecState): void {
  state.mem.clear();
  state.loaded = false;
  state.rebuildFailAt.clear();
  state.unreadable.clear(); // 下一次 ensureLoaded 全量重读、逐个重新判，旧的暂停标记作废
  state.dirUnreadable = false;
  log.info('向量索引已整体失效，下次使用时从盘重载');
}

/** 停下正在建的索引；不传用户名就全部停。数据整批换过、账号改了名，手上这些就过时了，再写会写错地方。 */
export function stopBuilding(state: VecState, username?: string): void {
  if (username === undefined) state.wanted.clear();
  else state.wanted.delete(username);
}

function persist(state: VecState, username: string): void {
  ensureDir(state.dir);
  const cur = state.mem.get(username);
  const stored: StoredChunk[] = (cur?.chunks || []).map((c) => ({ e: c.entryId, t: c.text, v: b64FromVec(c.vec) }));
  // sig 落盘＝嵌入源签名（本地模型ID或远程 baseURL#model），**绝不含密钥**。
  // partial 没有也写个空的：没有这一项的会被当成旧版文件，见 maybePartial。
  writeJsonAtomic(fileOf(state, username), { sig: cur?.sig || LOCAL_EMBED_SIG, partial: cur?.partial ?? [], chunks: stored });
}

/** 大条目每建这么多块存一次盘。改这个数会认不出旧版只建了一半的条目，见 maybePartial。 */
const PERSIST_EVERY = 256;

/**
 * 重新索引某条目：切块→嵌入→替换该条目的旧块、持久化。content 为空＝删除其块。
 * emb＝当前嵌入源（缺省内置本地）。若该用户已有向量出自**别的嵌入源**，先就地重建（单文件单签名铁律，
 * 绝不把两种空间的向量混进一份文件）；重建失败则抛错——条目文本本身已在知识库存好，检索走关键词回退，不丢功能。
 */
export async function indexEntry(
  state: VecState,
  username: string,
  entryId: string,
  content: string,
  emb: KbEmbedding = LOCAL_EMBEDDING,
): Promise<void> {
  const wanted = state.wanted.get(username) ?? new Map<string, object>();
  state.wanted.set(username, wanted);
  const mark = {};
  wanted.set(entryId, mark);
  const still = (): boolean => state.wanted.get(username)?.get(entryId) === mark;
  try {
    await buildEntry(state, username, entryId, content, emb, still);
  } finally {
    if (still()) wanted.delete(entryId);
  }
}

/** still：这一条还要不要建。等模型的时候条目可能删了、又改了，智能检索可能关了，每次等完都要再问。 */
async function buildEntry(state: VecState, username: string, entryId: string, content: string, emb: KbEmbedding, still: () => boolean): Promise<void> {
  ensureLoaded(state);
  if (!userReadable(state, username)) {
    throw new Error(`${VEC_FILE_UNREADABLE}（多为杀毒或同步软件正占用），为免覆盖已建好的向量已暂停写入；本条暂未建向量，检索先走关键词，稍后自动重试`);
  }
  const existed = state.mem.get(username);
  if (existed && existed.chunks.length && existed.sig !== emb.sig) {
    const okRebuild = await reconcileUser(state, username, emb);
    if (!okRebuild) throw new Error('向量模型已切换但旧向量重建未成功，本条暂未建向量（检索先走关键词，稍后自动重试）');
    if (!still()) return;
  }
  const pieces = chunkText(content);
  const mine: MemChunk[] = [];
  /** 把这一条换成 mine 再存盘。别的条目以现在的为准：拿开头看到的那份写回去，等模型这会儿删掉的又会回来。 */
  const put = (done: boolean): void => {
    ensureLoaded(state); // 等模型这会儿内存可能整个清掉了（别的账号改名、导入交接包），不重读就会把盘上别的条目盖没
    if (!userReadable(state, username)) throw new Error(`${VEC_FILE_UNREADABLE}，这一条没建完，下次启动后补`);
    const cur = state.mem.get(username);
    if (cur?.chunks.length && cur.sig !== emb.sig) throw new Error('向量模型刚换过，这一条先不建，检索走关键词');
    state.mem.set(username, {
      sig: emb.sig,
      chunks: [...(cur?.chunks ?? []).filter((c) => c.entryId !== entryId), ...mine],
      partial: [...(cur?.partial ?? []).filter((id) => id !== entryId), ...(done ? [] : [entryId])],
    });
    persist(state, username);
  };
  if (!pieces.length) return put(true);
  // 大文档分窗口建索引、边建边落盘（用户 2026-06-24·性能事故修复）：
  //   - embed() 内部已分小批控内存；这里再按窗口**增量落盘**，即便中途崩溃也保住已完成的块，
  //     重建时按 entryId 过滤旧块、只需重跑没存上的部分（幂等）；
  //   - 大条目打进度日志，便于观测——原先大文档建索引是数分钟静默，崩了也看不出卡在哪。
  const big = pieces.length > PERSIST_EVERY;
  if (big) log.info(`开始为大条目建向量：共 ${pieces.length} 块，分小批嵌入、边建边存`);
  for (let start = 0; start < pieces.length; start += PERSIST_EVERY) {
    const window = pieces.slice(start, start + PERSIST_EVERY);
    // 后台建索引：远程嵌入用后台超时(60s) + 退避重试(骑过短时限流)——条目一多请求成串打过去，云端极易短时限流，一次不退让就整库建不起来。
    const vecs = await embedWith(emb, window, REMOTE_EMBED_TIMEOUT_MS, REMOTE_EMBED_BUILD_RETRIES);
    if (!still()) return;
    for (let i = 0; i < window.length; i++) mine.push({ entryId, text: window[i], vec: vecs[i] });
    put(start + PERSIST_EVERY >= pieces.length);
    if (big) log.info(`建向量进度：${Math.min(start + PERSIST_EVERY, pieces.length)}/${pieces.length} 块`);
  }
}

/** 删除某条目的所有块。纯删减，不碰嵌入源、不需要 emb。 */
export function removeEntry(state: VecState, username: string, entryId: string): void {
  state.wanted.get(username)?.delete(entryId);
  ensureLoaded(state);
  if (!writableOrWarn(state, username)) return;
  const cur = state.mem.get(username);
  if (!cur) return;
  const next = cur.chunks.filter((c) => c.entryId !== entryId);
  if (next.length !== cur.chunks.length) {
    state.mem.set(username, { ...cur, chunks: next });
    persist(state, username);
  }
}

/** 批量删除多条目的块（一次落盘）——给"批量删除知识条目"用，避免逐条反复写盘。 */
export function removeEntries(state: VecState, username: string, entryIds: string[]): void {
  for (const id of entryIds) state.wanted.get(username)?.delete(id);
  ensureLoaded(state);
  if (!writableOrWarn(state, username)) return;
  const cur = state.mem.get(username);
  if (!cur) return;
  const set = new Set(entryIds);
  const next = cur.chunks.filter((c) => !set.has(c.entryId));
  if (next.length !== cur.chunks.length) {
    state.mem.set(username, { ...cur, chunks: next });
    persist(state, username);
  }
}

/** 清空某用户的全部向量（"关闭智能检索"用）。 */
export function clear(state: VecState, username: string): void {
  state.wanted.delete(username);
  ensureLoaded(state);
  if (!state.mem.has(username) && !state.unreadable.has(username)) return;
  state.mem.delete(username);
  try {
    if (fs.existsSync(fileOf(state, username))) fs.rmSync(fileOf(state, username));
    state.unreadable.delete(username); // 文件真没了才撤暂停标记
  } catch {
    /* 删文件失败忽略（仍被占用：暂停写入标记留着，免得之后拿新条目盖掉那份文件） */
  }
}

/**
 * 该用户是否有**当前嵌入源**算出的向量（>0 块且签名匹配）。决定对话用向量还是回退关键词。
 * 签名不匹配＝刚切换过向量模型：顺手在后台踢一脚重建（去重+失败冷却），本轮先诚实回 false 走关键词——
 * 绝不拿旧空间的向量配新空间的查询混算出错误的"相似度"。
 */
export function hasVectors(state: VecState, username: string, emb: KbEmbedding = LOCAL_EMBEDDING): boolean {
  ensureLoaded(state);
  userReadable(state, username); // 暂停名单里的顺手补读一次：读通就当场恢复语义检索（仍读不出＝本轮走关键词）
  const cur = state.mem.get(username);
  if (!cur || !cur.chunks.length) return false;
  if (cur.sig !== emb.sig) {
    reconcileInfo(state, username, emb, true);
    return false;
  }
  return true;
}

/** 该用户的块数（供前端显示"已建索引 N 块"）。计原始块数，与嵌入源无关（重建中也如实显示规模）。 */
export function chunkCount(state: VecState, username: string): number {
  ensureLoaded(state);
  userReadable(state, username);
  return state.mem.get(username)?.chunks.length || 0;
}

/** 已建完索引的条目号，只建了一部分的不算。向量文件这会儿读不出来就返回 null，不能当成一条都没建过。 */
export function indexedEntryIds(state: VecState, username: string): string[] | null {
  ensureLoaded(state);
  if (!userReadable(state, username)) return null;
  const cur = state.mem.get(username);
  const ids = new Set((cur?.chunks || []).map((c) => c.entryId));
  for (const id of cur?.partial ?? []) ids.delete(id);
  return [...ids];
}

/** 向量检索：按当前嵌入源 embed 查询 → 对该用户所有块算余弦 → Top-K。归一化后余弦＝点积。 */
export async function search(
  state: VecState,
  username: string,
  query: string,
  topK = 4,
  emb: KbEmbedding = LOCAL_EMBEDDING,
): Promise<SearchHit[]> {
  ensureLoaded(state);
  userReadable(state, username);
  const cur = state.mem.get(username);
  if (!cur || !cur.chunks.length) return [];
  if (cur.sig !== emb.sig) {
    // 签名不匹配＝旧向量还没重建完：踢后台重建、本轮回空（调用方回退关键词检索），绝不跨空间混算。
    reconcileInfo(state, username, emb, true);
    return [];
  }
  // 检索在对话这一轮里同步跑：远程嵌入用**交互查询**超时（20s）收紧——云端被并发压慢也绝不让对话干等，到点抛错 → 调用方(assemble)catch 后回落关键词检索。
  const [q] = await embedWith(emb, [query], REMOTE_EMBED_QUERY_TIMEOUT_MS);
  const n = q.length;
  const scored: SearchHit[] = [];
  for (const c of cur.chunks) {
    const v = c.vec;
    if (v.length !== n) continue; // 维度守卫：不同维向量绝不硬点积（单文件单签名下不该出现，防御性保留）
    let dot = 0;
    for (let i = 0; i < n; i++) dot += q[i] * v[i];
    scored.push({ entryId: c.entryId, text: c.text, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, topK));
}

/* ============================== 换源重建（用户 2026-07-03·向量模型可切换） ============================== */

/** 重建失败后的自动重试冷却：期间检索继续走关键词回退，不反复捶坏掉的远程端点。 */
const REBUILD_RETRY_COOLDOWN_MS = 60_000;
/** 重建分窗口大小（与 indexEntry 落盘窗口同口径）。 */
const REBUILD_WINDOW = 256;

/**
 * 换源重建：用**存着的块原文**按新嵌入源重算全部向量。
 * 铁律：**整份成功才落盘**（原子替换）——中途失败老向量原样保留（内存与盘都不动），检索继续关键词回退；
 * 并发去重（同一用户在途只跑一份）；重建期间若有条目被删，完工时按当前块表对齐，绝不复活已删条目。
 * 返回 true＝已一致（或本就一致/没东西可建）；false＝重建失败（进入冷却，稍后自动重试）。
 */
export async function reconcileUser(state: VecState, username: string, emb: KbEmbedding): Promise<boolean> {
  ensureLoaded(state);
  const cur = state.mem.get(username);
  if (!cur || !cur.chunks.length || cur.sig === emb.sig) return true;
  const inflight = state.rebuilding.get(username);
  if (inflight) return inflight;
  const snapshot = cur.chunks;
  const fromSig = cur.sig;
  const job = (async () => {
    try {
      log.info(`知识库向量模型已切换（${fromSig} → ${emb.sig}），用存着的块原文重建：共 ${snapshot.length} 块`);
      const vecs: Float32Array[] = [];
      for (let start = 0; start < snapshot.length; start += REBUILD_WINDOW) {
        const window = snapshot.slice(start, start + REBUILD_WINDOW).map((c) => c.text);
        // 换源重建同属后台吞吐活：后台超时(60s) + 退避重试，骑过短时限流（与 indexEntry 同口径）。
        const out = await embedWith(emb, window, REMOTE_EMBED_TIMEOUT_MS, REMOTE_EMBED_BUILD_RETRIES);
        for (const v of out) vecs.push(v);
        if (snapshot.length > REBUILD_WINDOW)
          log.info(`向量重建进度：${Math.min(start + REBUILD_WINDOW, snapshot.length)}/${snapshot.length} 块`);
      }
      // 完工对齐：重建期间可能有条目被删/被清空——以**当前**块表为准挑向量，绝不复活已删内容。
      const now = state.mem.get(username);
      if (!now) return true; // 重建期间被整个清空：结果直接弃掉，尊重清空
      const pool = new Map<string, Float32Array[]>();
      for (let i = 0; i < snapshot.length; i++) {
        const k = `${snapshot[i].entryId}\u0000${snapshot[i].text}`;
        const arr = pool.get(k);
        if (arr) arr.push(vecs[i]);
        else pool.set(k, [vecs[i]]);
      }
      const rebuilt: MemChunk[] = [];
      for (const c of now.chunks) {
        const arr = pool.get(`${c.entryId}\u0000${c.text}`);
        const v = arr && arr.shift();
        if (!v) {
          // 出现快照里没有的新块（理论上不会：新增条目会先等本重建完）：本轮放弃，下次踢再重建。
          log.warn('向量重建期间块表出现快照外内容，本轮结果弃用、稍后重来');
          return false;
        }
        rebuilt.push({ entryId: c.entryId, text: c.text, vec: v });
      }
      state.mem.set(username, { ...now, sig: emb.sig, chunks: rebuilt });
      persist(state, username);
      state.rebuildFailAt.delete(username);
      log.info(`向量重建完成：${rebuilt.length} 块（${emb.sig}）`);
      return true;
    } catch (e) {
      state.rebuildFailAt.set(username, Date.now());
      log.warn(`向量重建失败（老向量原样保留、检索先走关键词回退，${REBUILD_RETRY_COOLDOWN_MS / 1000}s 后自动重试）：${(e as Error).message}`);
      return false;
    } finally {
      state.rebuilding.delete(username);
    }
  })();
  state.rebuilding.set(username, job);
  return job;
}

/**
 * 重建状态探针（非阻塞）：stale＝盘上向量与当前嵌入源不一致；rebuilding＝重建在途；
 * failed＝上次重建没成、此刻仍未一致（检索正走关键词回退、冷却期内等自动重试）。
 * kick=true 且不在途、不在失败冷却期 → 顺手发起后台重建（fire-and-forget）。
 * 把 failed 单独报出来，是为了让前端把「正在重建（有望建好）」与「这个云端向量模型算不出向量（一直在回落关键词）」
 * 分开如实说：否则失败冷却态（stale=true、rebuilding=false）会被当成「busy」永远显示「正在重建…」——那是句永不兑现的空话。
 */
export function reconcileInfo(
  state: VecState,
  username: string,
  emb: KbEmbedding,
  kick = false,
): { stale: boolean; rebuilding: boolean; failed: boolean } {
  ensureLoaded(state);
  const cur = state.mem.get(username);
  const stale = !!(cur && cur.chunks.length && cur.sig !== emb.sig);
  let rebuilding = state.rebuilding.has(username);
  if (stale && kick && !rebuilding) {
    const failAt = state.rebuildFailAt.get(username) || 0;
    if (Date.now() - failAt >= REBUILD_RETRY_COOLDOWN_MS) {
      void reconcileUser(state, username, emb).catch(() => {});
      rebuilding = true;
    }
  }
  // 待换新源、且上次重建留下了失败戳 → 这一刻检索确在走关键词回退（成功重建会清掉该戳）。
  const failed = stale && state.rebuildFailAt.has(username);
  return { stale, rebuilding, failed };
}
