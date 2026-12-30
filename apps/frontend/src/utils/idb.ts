import { ui as uiText } from '../i18n/ui.js';
/**
 * 轻量 IndexedDB 键值存储。
 * 对话历史里含生成图的"同源小链接"与文字、运行轨迹；用 IndexedDB（配额远大于 localStorage 的 ~5MB）。
 *
 * 关键纪律（血泪：对话刷新后整条消失）：
 *  - 写入的值**必须是纯数据**（不能含 Vue 响应式 Proxy）——否则结构化克隆可能抛 DataCloneError，
 *    导致**整次写入失败、所有对话都存不进去**（旧的还在、新建/删除/在飞任务全丢）。故调用方传入前要先转纯对象。
 *  - 写入失败**绝不静默吞掉**：回传错误，让上层弹提示，别让用户在毫不知情中丢数据。
 */
const DB_NAME = 'owlagent';
const STORE = 'kv';
// VERSION 2 → 3（2026-07-25 第二轮·双向串号 root cause 修完）：race 守卫 isMySession() 全量加上
//   （persistConv/pushConvToServer/writeConversations/loadConversations 入口都过闸），配一次性清空让 IDB 与
//   干净服务端对齐——版本 2 那次清理后可能又有 race 写入的残留，bump 3 再清一次 + 新代码生效 = 一次到位。
const VERSION = 3;

let dbPromise: Promise<IDBDatabase> | null = null;

function indexedDbFactory(): IDBFactory | null {
  const candidate = (globalThis as typeof globalThis & { indexedDB?: IDBFactory }).indexedDB;
  return candidate && typeof candidate.open === 'function' ? candidate : null;
}

function open(): Promise<IDBDatabase> {
  // 缓存连接：避免每次读写都重新 open（更快、写入提交更及时，缩小"刷新前没存完"的竞态窗口）。
  if (dbPromise) return dbPromise;
  const factory = indexedDbFactory();
  if (!factory) return Promise.reject(new Error(uiText('当前环境不支持 IndexedDB')));
  dbPromise = new Promise((resolve, reject) => {
    const req = factory.open(DB_NAME, VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      } else if (ev.oldVersion < 3) {
        // 一次性防御清理（VERSION 1 → 2 时触发一次）：清空整个 kv store，让 loadConversations 从服务端权威源重拉。
        try {
          req.transaction?.objectStore(STORE).clear();
        } catch {
          /* 清不掉也不阻断：下次刷新再试 */
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // 连接意外关闭/被其它标签页升级 → 丢弃缓存，下次重开。
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export async function idbGet<T>(key: string): Promise<T | undefined> {
  try {
    const db = await open();
    return await new Promise<T | undefined>((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return undefined;
  }
}

/**
 * 写入。成功返回 null；失败返回错误说明（供上层弹提示、绝不静默丢数据）。
 * 注意：val 必须是纯数据（调用方负责剥离响应式 Proxy）。
 */
export async function idbSet(key: string, val: unknown): Promise<string | null> {
  const hasIndexedDb = indexedDbFactory() !== null;
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error(uiText('写入被中止')));
    });
    return null;
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    // 别再静默吞掉——既留痕，也回传给上层提示用户（多为：含不可克隆对象 / 超配额）。
    if (hasIndexedDb) console.error('[idb] 本地保存失败：', msg, e);
    dbPromise = null; // 连接可能已坏，丢弃缓存下次重开
    return msg;
  }
}
