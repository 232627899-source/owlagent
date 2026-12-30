import { createLogger } from './logger.js';

const log = createLogger('persist-timing');

/**
 * ★T98 落盘主线程停顿计时（升级方案 2026-09-04·会话库分片的前置基线）。
 * 全后端的落盘都汇流到 core/safe-store 的 writeJsonAtomic/writeTextAtomic——在那里逐次记一笔，
 * 这里按天聚合出 {n, max, p95, convBytes}，供管理员月度报表/周报取用，并在达到分片立项阈值时每天告警一次。
 * 纯进程内内存态：不落盘、不联网、只记数字（绝不碰任何内容），重启即从零重算。
 */

export interface PersistSample {
  /** 文件名（basename·绝不记全路径：全路径会带用户目录/客户名） */
  file: string;
  /** 本次落盘的真实字节数 */
  bytes: number;
  stringifyMs: number;
  writeMs: number;
  renameMs: number;
  totalMs: number;
  /** 会话库（conversations.json）标记——分片立项阈值只看它 */
  conv?: boolean;
}

export interface PersistDayStat {
  day: string;
  n: number;
  max: number;
  p95: number;
  convBytes: number;
}

/** 单次落盘超过此毫秒即记 WARN「落盘停顿」；OWLAGENT_PERSIST_WARN_MS 可覆盖。
 *  读取时求值（不在模块加载时定死）——运维可热调、测试可注入。 */
export const PERSIST_WARN_MS_DEFAULT = 20;
export function persistWarnMs(): number {
  const v = Number(process.env.OWLAGENT_PERSIST_WARN_MS);
  return Number.isFinite(v) && v >= 0 ? v : PERSIST_WARN_MS_DEFAULT;
}

/** 小文件（< 64KB）默认的告警线（2026-09-27 第三份本机自检 F-21：4.6KB 的告警台账写 25ms 也记一条 WARN——
 *  小文件在 Windows 上刷盘本就要二三十毫秒，那不是停顿）。显式配了 OWLAGENT_PERSIST_WARN_MS 就不分大小一律照配；
 *  样本照常进按天聚合，一个不丢——只是不为它刷 WARN。 */
export const PERSIST_WARN_SMALL_BYTES = 64 * 1024;
export const PERSIST_WARN_SMALL_MS_DEFAULT = 200;
export function persistWarnMsFor(bytes: number): number {
  const raw = process.env.OWLAGENT_PERSIST_WARN_MS;
  if (raw !== undefined && raw.trim() !== '') return persistWarnMs();
  // 大文件按大小放宽（2026-09-27 系统体检：976KB 的记忆库写 21 毫秒、9MB 的技能库写 66 毫秒也记 WARN——光序列化就要这么久）：
  //   每兆多给 10 毫秒；真停顿（几百毫秒）照样记。样本照常进按天聚合，一个不丢。
  return bytes < PERSIST_WARN_SMALL_BYTES ? PERSIST_WARN_SMALL_MS_DEFAULT : Math.round(PERSIST_WARN_MS_DEFAULT + (bytes / (1024 * 1024)) * PERSIST_WARN_MS_PER_MB);
}
export const PERSIST_WARN_MS_PER_MB = 10;

/** 同一文件「落盘停顿」WARN 的最短间隔（毫秒·OWLAGENT_PERSIST_WARN_COOLDOWN_MS 可配，0＝不冷却、完全按规格逐次打）。
 *  默认 30 分钟（2026-09-26 自检 F-19：原先 1 秒，一个每 5 分钟写一次的小文件一天刷上百条）。
 *  只压日志行数、绝不丢样本：被压的次数全部照常进按天聚合，且随下一条 WARN 的 skipped 字段如实报出。
 *  用意＝防慢盘时刷爆当天日志（logger 单文件超 3MB 只保留尾部约 2000 行），把启动/报错这些关键行挤掉。 */
export const PERSIST_WARN_COOLDOWN_DEFAULT_MS = 30 * 60_000;
export function persistWarnCooldownMs(): number {
  const v = Number(process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS);
  return Number.isFinite(v) && v >= 0 ? v : PERSIST_WARN_COOLDOWN_DEFAULT_MS;
}

/** 会话库分片立项阈值（T98 验收口径·写死）：任一达到即当天告警一次。 */
export const SHARD_TRIGGER = { convBytes: 40 * 1024 * 1024, p95Ms: 200 } as const;

const KEEP_DAYS = 30;
const MAX_SAMPLES_PER_DAY = 5000;

interface DayBucket {
  day: string;
  n: number;
  max: number;
  convBytes: number;
  samples: number[];
  shardWarned: boolean;
}

const buckets = new Map<string, DayBucket>();

/** 北京时间 YYYY-MM-DD（全库统一北京时间口径，跨时区不错位；补零后字典序即时间序）。 */
function beijingDay(at: number): string {
  const d = new Date(at + 8 * 3600_000);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${m}-${day}`;
}

function bucketOf(at: number): DayBucket {
  const day = beijingDay(at);
  let b = buckets.get(day);
  if (!b) {
    b = { day, n: 0, max: 0, convBytes: 0, samples: [], shardWarned: false };
    buckets.set(day, b);
    if (buckets.size > KEEP_DAYS) {
      const keys = [...buckets.keys()].sort(); // 环形保留最近 30 天（日期串等长等序，字典序即时间序）
      for (const k of keys.slice(0, buckets.size - KEEP_DAYS)) buckets.delete(k);
    }
  }
  return b;
}

function p95Of(samples: number[]): number {
  if (samples.length === 0) return 0;
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * 0.95) - 1)];
}
const round1 = (n: number): number => Math.round(n * 10) / 10;

/** 记一笔落盘样本（safe-store 每次写盘调）。绝不抛、绝不阻塞主流程。
 *  at 参数只为测试造跨天场景，生产恒用默认值。 */
export function record(s: PersistSample, at: number = Date.now()): void {
  try {
    const b = bucketOf(at);
    b.n++;
    const ms = Number.isFinite(s.totalMs) ? s.totalMs : 0;
    if (ms > b.max) b.max = ms;
    if (b.samples.length < MAX_SAMPLES_PER_DAY) {
      b.samples.push(ms);
    } else {
      // 降采样（蓄水池 Algorithm R）：超 5000 条/天后随机替换——n 仍计全量、p95 保持无偏估计，内存封顶。
      const idx = Math.floor(Math.random() * b.n);
      if (idx < MAX_SAMPLES_PER_DAY) b.samples[idx] = ms;
    }
    if ((s.conv || s.file === 'conversations.json') && Number.isFinite(s.bytes) && s.bytes > b.convBytes) {
      b.convBytes = s.bytes;
    }
    evaluateShardTrigger(b);
  } catch {
    /* 计时埋点永不影响写盘主流程 */
  }
}

/** 会话库体量按天记账（conversations.ts flushNow 落盘后按盘上真实大小调）。只更新体量、不计样本数（不重复计 n）。 */
export function recordConvBytes(bytes: number, at: number = Date.now()): void {
  try {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    const b = bucketOf(at);
    if (bytes > b.convBytes) b.convBytes = bytes;
    evaluateShardTrigger(b);
  } catch {
    /* 同上 */
  }
}

/** 分片立项阈值判定：任一达到即当天 WARN 一次（shardWarned 锁死，绝不刷屏）。
 *  p95 要排序，故只在「max 已够 200ms（p95 ≤ max 的必要条件）且样本够 20 条、每 10 条复算一次」时才算——
 *  热路径上不做无谓排序。 */
function evaluateShardTrigger(b: DayBucket): void {
  if (b.shardWarned) return;
  let hit = '';
  if (b.convBytes >= SHARD_TRIGGER.convBytes) hit = '会话库体量';
  else if (b.max >= SHARD_TRIGGER.p95Ms && b.n >= 20 && b.n % 10 === 0 && p95Of(b.samples) >= SHARD_TRIGGER.p95Ms) {
    hit = '落盘停顿 p95';
  }
  if (!hit) return;
  b.shardWarned = true;
  log.warn('已达会话库分片立项条件', {
    day: b.day,
    hit,
    convBytes: b.convBytes,
    p95Ms: round1(p95Of(b.samples)),
    maxMs: round1(b.max),
    n: b.n,
    trigger: { convBytes: SHARD_TRIGGER.convBytes, p95Ms: SHARD_TRIGGER.p95Ms },
  });
}

/** 按天聚合报表（近 30 天·日期升序）：管理员月度成本报表/周报直接取用。 */
export function report(): PersistDayStat[] {
  return [...buckets.values()]
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .map((b) => ({ day: b.day, n: b.n, max: round1(b.max), p95: round1(p95Of(b.samples)), convBytes: b.convBytes }));
}

/** 清空进程内聚合（仅测试用）。 */
export function resetPersistTiming(): void {
  buckets.clear();
}
