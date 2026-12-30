/**
 * RWR-D05 · 修订式安全存储（用户 2026-08-15《插件页面优化》文档）：
 * 在 safe-store 的「原子写 + 损坏备份」之上补三件套——空文件同等处理、单调修订号防并发丢更新、跨进程锁文件。
 *
 * 铁律：
 *  · **空文件＝损坏**：读到 0 字节/纯空白，与 JSON 解析失败同等对待（备份事故副本 + 抛错），
 *    绝不静默当空回退默认值（那会把“半写事故”伪装成“全新状态”，随后一次保存就把用户数据永久覆盖）。
 *  · **修订号防丢更新**：写前读当前修订 rev；写时核对 rev 未被别人推进，否则抛 RevisionConflictError（可重试）。
 *    并发两个写者基于同一修订保存 → 恰一个成功，另一方拿到冲突而不是默默覆盖较新数据。
 *  · **锁文件**：跨进程互斥（单进程多写者也靠修订核对兜底）；带持有者与心跳，过期自动接管恢复。
 *  · 保存流水：读修订 → 写唯一临时文件 → fsync → 原子替换 → 核对。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isAlive } from '../core/strbits.js'; // pid 存活探针原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic, DataCorruptionError } from '../core/safe-store.js';

/** 并发写者基于同一修订保存 → 后来者拿到这个（可重试：重读最新再保存）。 */
export class RevisionConflictError extends Error {
  constructor(
    public readonly file: string,
    public readonly expectedRev: number,
    public readonly actualRev: number,
  ) {
    super(`保存冲突：文件已被其它写入更新（本地修订 ${expectedRev}，盘上已是 ${actualRev}）——请重读最新数据后再保存：${file}`);
    this.name = 'RevisionConflictError';
  }
}

/** 空文件事故：与损坏同等（尽力备份 + 抛错），绝不静默回退默认值；留证失败时文案不得谎称已备份。 */
export class EmptyFileError extends DataCorruptionError {
  constructor(file: string, backup: string, backupError?: unknown) {
    super(file, backup, backupError === undefined ? undefined : { cause: backupError });
    this.name = 'EmptyFileError';
    this.message = backupError === undefined
      ? `数据文件为空（0 字节/纯空白），已备份为 ${backup}，拒绝以空数据覆盖：${file}`
      : `数据文件为空（0 字节/纯空白），留证失败（目标 ${backup}）：${backupError instanceof Error ? backupError.message : String(backupError)}；拒绝以空数据覆盖：${file}`;
  }
}

const REV_KEY = '__rev__';

export interface RevisionStore<T> {
  /** 读：仅真正 ENOENT→fallback；空文件→EmptyFileError；坏 JSON→DataCorruptionError（均先尽力留证）。 */
  load(): T;
  /** 保存（带修订核对）：expectedRev 缺省＝load 时记下的修订。冲突抛 RevisionConflictError。 */
  save(data: T, expectedRev?: number): void;
  /** 当前盘上修订号（无文件＝0）。 */
  currentRev(): number;
}

export function openRevisionStore<T>(file: string, fallback: T): RevisionStore<T> {
  let lastRev = 0;

  const readRaw = (): { value: T; rev: number } => {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { value: fallback, rev: 0 };
      throw err;
    }
    if (raw.trim() === '') {
      const backup = `${file}.empty-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.copyFileSync(file, backup);
      } catch (err) {
        throw new EmptyFileError(file, backup, err);
      }
      throw new EmptyFileError(file, backup);
    }
    let parsed: T & { [REV_KEY]?: unknown };
    try {
      parsed = JSON.parse(raw) as T & { [REV_KEY]?: unknown };
    } catch (err) {
      const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      try {
        fs.copyFileSync(file, backup);
      } catch (backupError) {
        const error = new DataCorruptionError(file, backup, { cause: err });
        error.message = `数据文件疑似损坏，留证失败（目标 ${backup}）：${backupError instanceof Error ? backupError.message : String(backupError)}；拒绝以空数据覆盖：${file}`;
        throw error;
      }
      throw new DataCorruptionError(file, backup, { cause: err });
    }
    const rev = typeof parsed?.[REV_KEY] === 'number' ? (parsed[REV_KEY] as number) : 0;
    delete (parsed as { [REV_KEY]?: unknown })[REV_KEY];
    return { value: parsed, rev };
  };

  return {
    load(): T {
      const { value, rev } = readRaw();
      lastRev = rev;
      return value;
    },
    currentRev(): number {
      // 与 load 同一把尺：只有真正 ENOENT 可回退，损坏/读取失败不得伪装成旧修订号。
      return readRaw().rev;
    },
    save(data: T, expectedRev?: number): void {
      const expect = expectedRev ?? lastRev;
      // 读取、留证或修订核对任一失败都直接上抛，writeJsonAtomic 绝不会从事故现场继续写回。
      const onDisk = readRaw().rev;
      if (onDisk !== expect) throw new RevisionConflictError(file, expect, onDisk);
      writeJsonAtomic(file, { ...(data as object), [REV_KEY]: onDisk + 1 });
      lastRev = onDisk + 1;
    },
  };
}

// ─────────────────────── 跨进程锁文件（带持有者与过期恢复） ───────────────────────

export interface LockInfo {
  pid: number;
  host: string;
  acquiredAt: number;
  heartbeatAt: number;
}

export function lockPathFor(file: string): string {
  return `${file}.lock`;
}


/** 获取锁：锁空闲/持有者已死/心跳超时（>30s 视为残留）→ 取得；被活持有 → 抛 Error（含持有者信息）。 */
export function acquireLock(file: string): LockInfo {
  const lock = lockPathFor(file);
  try {
    const prev = JSON.parse(fs.readFileSync(lock, 'utf-8')) as LockInfo;
    const staleMs = Date.now() - (prev.heartbeatAt || 0);
    if (isAlive(prev.pid) && staleMs < 30_000) {
      throw new Error(`文件正被 pid=${prev.pid}（${prev.host}）持有（心跳 ${Math.round(staleMs / 1000)}s 前）——稍后重试：${file}`);
    }
    // 残留锁（持有者死了/心跳超时）→ 接管（过期恢复信息留在 .stale 备查）
    try {
      fs.copyFileSync(lock, `${lock}.stale-${Date.now()}`);
    } catch { /* ignore */ }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  const info: LockInfo = { pid: process.pid, host: 'local', acquiredAt: Date.now(), heartbeatAt: Date.now() };
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  writeJsonAtomic(lock, info);
  return info;
}

/** 心跳续约 + 释放（只删自己的锁）。 */
export function heartbeatLock(file: string, info: LockInfo): void {
  const lock = lockPathFor(file);
  try {
    const cur = JSON.parse(fs.readFileSync(lock, 'utf-8')) as LockInfo;
    if (cur.pid === info.pid) {
      cur.heartbeatAt = Date.now();
      writeJsonAtomic(lock, cur);
    }
  } catch { /* ignore */ }
}

export function releaseLock(file: string, info: LockInfo): void {
  const lock = lockPathFor(file);
  try {
    const cur = JSON.parse(fs.readFileSync(lock, 'utf-8')) as LockInfo;
    if (cur.pid === info.pid) fs.unlinkSync(lock);
  } catch { /* ignore */ }
}

/** 兼容原 readJsonSafe 的调用方：空文件也当损坏（D05 起收口——通过 revision store 或直接用本包装）。 */
export function readJsonStrict<T>(file: string, fallback: T): T {
  return openRevisionStore<T>(file, fallback).load();
}

export { readJsonSafe, writeJsonAtomic };
