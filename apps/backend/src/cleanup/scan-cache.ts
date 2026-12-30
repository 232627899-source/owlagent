/**
 * 清理扫描结果的**落盘缓存**（2026-10-20·P1-1④ 第一刀）：一次全量扫描约 7 秒，而进程一重启内存缓存就没了。
 * 把它写进盘上，重启后 2 分钟内再打开面板＝秒开（数字与「几秒前」照实标注，不假装是刚扫的）。
 *
 * 三条口径：
 *   · 只留最近 8 个口径（每个约 100KB），超了丢最旧的；
 *   · 每个口径自带 at，读回来仍要按 TTL 判（陈旧就重扫，绝不把隔夜数字当刚扫的）；
 *   · 文件坏了当作没有（绝不影响扫描与删除）。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface ScanCacheEntry { at: number; data: unknown; }
export interface ScanCacheFile { version: 1; entries: Record<string, ScanCacheEntry>; }

const VERSION = 1;
export const MAX_ENTRIES = 8;

export function loadScanCache(file: string): Map<string, ScanCacheEntry> {
  const out = new Map<string, ScanCacheEntry>();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  try {
    const parsed = JSON.parse(raw) as ScanCacheFile;
    if (!parsed || parsed.version !== VERSION || !parsed.entries || typeof parsed.entries !== 'object') return out;
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (v && typeof v.at === 'number' && v.data) out.set(k, { at: v.at, data: v.data });
    }
  } catch {
    /* 坏文件＝没有缓存 */
  }
  return out;
}

/** 丢掉过期与超额的口径，返回**要保留**的那些（纯函数，便于单测）。 */
export function pruneScanCache(entries: Map<string, ScanCacheEntry>, opts: { now: number; ttlMs: number; max?: number }): Map<string, ScanCacheEntry> {
  const max = opts.max ?? MAX_ENTRIES;
  const fresh = [...entries.entries()].filter(([, v]) => opts.now - v.at < opts.ttlMs).sort((a, b) => b[1].at - a[1].at);
  return new Map(fresh.slice(0, max));
}

export function saveScanCache(file: string, entries: Map<string, ScanCacheEntry>, opts: { now: number; ttlMs: number; max?: number }): void {
  try {
    const keep = pruneScanCache(entries, opts);
    const payload: ScanCacheFile = { version: VERSION, entries: Object.fromEntries(keep) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    /* 落盘失败不影响扫描 */
  }
}