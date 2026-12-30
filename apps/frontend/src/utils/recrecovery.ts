/**
 * 录屏创作·「刷新 / 崩溃后捞回已录部分」（用户 2026-07-16）。
 *
 * 干什么：录制过程中，MediaRecorder 每秒切出一块（start(1000)）——这里把每一块**边录边落进浏览器本地库
 *   （IndexedDB）**。万一发生整页强制刷新 / 浏览器崩溃 / 意外关标签，回到录屏创作页面时就能把「刷新那一刻
 *   之前已经录到的那部分」重新拼回来、送进剪辑器，不至于整段白录。
 *
 * 诚实边界（关键）：这**不是**「穿越刷新继续录」——整页刷新会把屏幕采集会话（getDisplayMedia）连同网页文档
 *   一起销毁，任何纯浏览器录屏都无法在刷新后接着采集。所以能捞回的只有**刷新前已写入本地的片段**，刷新那一刻
 *   之后的画面没被采集到、谁也变不出来。这是一层「别全丢」的安全网，不是让录制不中断。
 *
 * 安全网原则：所有本地库读写都是尽力而为、层层吞异常——**绝不因为捞回这条支线的任何失败而中断真正的录制**。
 *   拿不到库 / 写失败 → 静默放弃捞回，录制照常。
 *
 * 单一会话：同一时刻只保留「最近一场」录制的底稿——新录制一开始就先清掉任何旧的未捞回会话（beginRecoverySession
 *   内先 clear），永不堆积；正常收尾（成片已进剪辑器 + 存进录像库）后调 clearRecoverySessions 抹掉底稿。
 */

/** 一场录制的元信息（跟着底稿一起存，捞回时据它复原剪辑器画布 / 双轨）。 */
export interface RecoveryMeta {
  mime: string; // 主屏这段封装格式（video/webm 或 video/mp4）
  w: number; // 主屏真实宽（像素·进剪辑器作画布宽；0＝让剪辑器自探）
  h: number; // 主屏真实高（像素）
  hadAudio: boolean; // 主屏这段有没有录到声音
  dual: boolean; // 是否双轨（同时录了摄像头）
  camMime?: string; // 摄像头这段封装格式（双轨才有）
  camW?: number; // 摄像头真实宽
  camH?: number; // 摄像头真实高
  camHadAudio?: boolean; // 摄像头这段有没有录到麦克风声
  startedAt: number; // 开录时刻（Date.now()·给「录制于 HH:MM」用）
}

interface RecoveryMetaRow extends RecoveryMeta {
  id: string; // 会话 id
}

/** 捞回时载回的一场底稿：主屏 Blob（必有内容才返回）＋（双轨的）摄像头 Blob。 */
export interface LoadedRecovery {
  meta: RecoveryMetaRow;
  desktop: Blob; // 主屏这段（拼好的 Blob·size>0）
  camera: Blob | null; // 摄像头这段（双轨且真录到才非空）
  bytes: number; // 两段字节合计（给「约 X MB」用）
}

const DB_NAME = 'owlagent-rec-recovery';
const DB_VERSION = 1;
const STORE_META = 'sessions'; // 单行：当前会话元信息
const STORE_CHUNK = 'chunks'; // 多行：按写入顺序自增主键攒的片段（含所属会话 sid 与轨别 track）

interface ChunkRow {
  sid: string;
  track: 'desktop' | 'camera';
  blob: Blob;
}

function getIdb(): IDBFactory | null {
  try {
    return typeof indexedDB !== 'undefined' ? indexedDB : null;
  } catch {
    return null;
  }
}

/** 打开（必要时建）本地库；任何异常都归一成 null（拿不到库＝这层安全网静默失效，录制不受影响）。 */
function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    const f = getIdb();
    if (!f) {
      resolve(null);
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = f.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_CHUNK)) db.createObjectStore(STORE_CHUNK, { autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
}

function txDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

function getAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve((req.result as T[]) || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/**
 * 开一场新的捞回会话：先抹掉任何旧的未捞回底稿（只留最新一场），再写入本场元信息。
 * 返回会话 id；拿不到库 / 写失败返回 ''（调用方据空 id 判定：不落片段，录制照常）。
 */
export async function beginRecoverySession(meta: RecoveryMeta, signal?: AbortSignal): Promise<string> {
  const db = await openDb();
  if (!db) return '';
  if (signal?.aborted) { db.close(); return ''; }
  const id = 'rec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try {
    const tx = db.transaction([STORE_META, STORE_CHUNK], 'readwrite');
    tx.objectStore(STORE_META).clear(); // 新录制开始＝抹掉旧的未捞回会话，永不堆积
    tx.objectStore(STORE_CHUNK).clear();
    tx.objectStore(STORE_META).put({ ...meta, id } as RecoveryMetaRow);
    const ok = await txDone(tx);
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return ok ? id : '';
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return '';
  }
}

/**
 * 落一块片段（边录边写）。空 id / 空块直接跳过。任何失败静默吞掉——
 * 捞回是安全网，绝不能因为它写失败而影响正在进行的录制。
 */
export async function appendRecoveryChunk(id: string, track: 'desktop' | 'camera', blob: Blob): Promise<void> {
  if (!id || !blob || !blob.size) return;
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_CHUNK, 'readwrite');
    tx.objectStore(STORE_CHUNK).add({ sid: id, track, blob } as ChunkRow);
    await txDone(tx);
  } catch {
    /* best-effort：写失败不作声，录制不受影响 */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
}

/**
 * 载回最近一场可捞回的底稿：把按写入顺序攒的片段按轨别拼成 Blob。
 * 主屏这段没有任何内容（size 0）→ 返回 null（没什么可捞，不打扰用户）。
 */
export async function loadRecoverySession(): Promise<LoadedRecovery | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const metas = await getAll<RecoveryMetaRow>(db, STORE_META);
    const meta = metas[0];
    if (!meta) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    const chunks = await getAll<ChunkRow>(db, STORE_CHUNK);
    try {
      db.close();
    } catch {
      /* ignore */
    }
    const dParts: Blob[] = [];
    const cParts: Blob[] = [];
    for (const c of chunks) {
      if (c.sid && c.sid !== meta.id) continue; // 只认当前会话（防旧残留混入）
      if (c.track === 'camera') cParts.push(c.blob);
      else dParts.push(c.blob);
    }
    const desktop = new Blob(dParts, { type: meta.mime || 'video/webm' });
    if (!desktop.size) return null; // 主屏没录到内容＝没什么可捞
    const camera = cParts.length ? new Blob(cParts, { type: meta.camMime || meta.mime || 'video/webm' }) : null;
    const bytes = desktop.size + (camera ? camera.size : 0);
    return { meta, desktop, camera, bytes };
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

/** 抹掉所有捞回底稿（正常收尾后 / 用户点「丢弃」后调用）。任何失败静默吞掉。 */
export async function clearRecoverySessions(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction([STORE_META, STORE_CHUNK], 'readwrite');
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_CHUNK).clear();
    await txDone(tx);
  } catch {
    /* ignore */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
}

// —— 纯函数助手（不碰本地库·可在任何环境直接单测）——

/** 据封装格式给下载 / 存库用的扩展名（只有 mp4 与 webm 两种录制产物）。 */
export function recoveryExtFromMime(mime: string): string {
  return /mp4/i.test(mime || '') ? 'mp4' : 'webm';
}

/** 把「可捞回底稿」说成人话：约 X MB · 录制于 HH:MM（给恢复条显示，一眼认出是哪次）。 */
export function describeRecoverable(bytes: number, startedAt: number, now: number = Date.now()): string {
  const mb = Math.max(0.1, Math.round((Math.max(0, bytes) / 1048576) * 10) / 10);
  const d = new Date(startedAt || now);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `约 ${mb} MB · 录制于 ${hh}:${mm}`;
}
