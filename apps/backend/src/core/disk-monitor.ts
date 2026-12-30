import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';
import { resolveAppDataRoot, resolveAgentDataRoot } from '../config/paths.js';

/**
 * T133 · 磁盘低水位守卫（2026-09-05）。
 *
 * 用户的痛点：盘悄悄写满，等到写盘报错才知道——那时候对话/知识/凭据可能已经落不下去了。
 * 本模块把它变成「见底之前先说一声」：每 5 分钟量一次数据根所在盘的余量，紧张就告警。
 *
 * 三条铁律（逐处落成代码，不是口号）：
 *  · **只观测、只告警，绝不拦任何写入**。磁盘真满了由各处既有的写盘路径如实报错——那是「本来能做的事
 *    做到最后一刻」。这里绝不新增任何「盘紧就拒绝生成/上传/导出/备份」的分支，也绝不删用户任何东西。
 *  · **绝不误报，也绝不失声**。探不到余量（网络盘 / 容器挂载 / 老内核）一律 known=false、按 ok 处理，
 *    绝不谎报低水位；反过来，档位一旦恶化（low → critical）立刻再报一次，不等冷却——绝不把「情况变糟」压掉。
 *  · **大盘上的比率不许变成噪声**。1TB 盘剩 43GB 就是 4.2%，按「10GB 或 5%」的纯 OR 会天天弹红横幅——
 *    横幅天天亮，真见底那天就没人看了（那才是真正的能力弱化：告警失效）。所以分四档：比率信号一条不丢，
 *    但「比率低而绝对量还宽裕」只落一条 INFO（tight），红横幅只在真见底时亮。
 *
 * 定时器 unref——绝不因看护拖住进程退出（与 memory-monitor 同一铁律）。
 */
const log = createLogger('disk');

const GB = 1e9;

export interface DiskSample {
  /** 被采样的目录（数据根）。 */
  root: string;
  /** 该目录所在卷（Windows 上是 'C:\\'）；用于去重两个数据根同盘的情形。 */
  volume: string;
  /** 可用字节；探不到＝ -1（known=false 时无意义）。 */
  freeBytes: number;
  /** 总字节；探不到＝ -1。 */
  totalBytes: number;
  /** 可用/总，夹在 [0,1]；探不到＝ 0。 */
  ratio: number;
  /** 是否真采到了（statfs 不支持 / 网络盘 / 权限问题 ⇒ false）。 */
  known: boolean;
}

/** 四档：ok（安稳）/ tight（比率低但绝对量还宽裕，只记 INFO）/ low（该清理了）/ critical（再写就可能丢东西）。 */
export type DiskTier = 'ok' | 'tight' | 'low' | 'critical';

export interface DiskThresholds {
  /** 低于此绝对可用量＝ critical。 */
  critBytes: number;
  /** 低于此绝对可用量＝ low。 */
  lowBytes: number;
  /** 可用比率低于此值＝比率信号成立。 */
  lowRatio: number;
  /** 比率信号只有在绝对可用量也低于此值时才升级成 low（大盘防噪声的那道闸）。 */
  ratioCapBytes: number;
}

export interface DiskWarnState {
  /** 上次告警时刻（毫秒）；0＝还没报过 / 已恢复。 */
  lastWarnAtMs: number;
  /** 上次告警时的档位；档位恶化要绕过冷却立即再报。 */
  lastTier: DiskTier;
}

const DEFAULT_CRIT_BYTES = 2 * GB;
const DEFAULT_LOW_BYTES = 10 * GB;
const DEFAULT_LOW_RATIO = 0.05;
const DEFAULT_RATIO_CAP_BYTES = 20 * GB;
const DEFAULT_COOLDOWN_MIN = 60;

/** 纯函数：读一个正数环境变量；非数字/负数/NaN/空 一律回落默认值（配错绝不把守卫弄哑）。 */
function envNum(env: NodeJS.ProcessEnv, key: string, dflt: number): number {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return dflt;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return dflt;
  return n;
}

/** 纯函数：门槛口径（全部可用环境变量覆盖；配错一律回落默认，绝不因为一处笔误让守卫失效）。 */
export function diskThresholds(env: NodeJS.ProcessEnv = process.env): DiskThresholds {
  const critBytes = envNum(env, 'OWLAGENT_DISK_CRIT_BYTES', DEFAULT_CRIT_BYTES);
  const lowBytes = envNum(env, 'OWLAGENT_DISK_LOW_BYTES', DEFAULT_LOW_BYTES);
  const rawRatio = envNum(env, 'OWLAGENT_DISK_LOW_RATIO', DEFAULT_LOW_RATIO);
  // 比率夹在 [0, 0.5]：设成 0.9 等于「盘只要没空一半就报警」，那是噪声不是告警。
  const lowRatio = Math.min(0.5, Math.max(0, rawRatio));
  const ratioCapBytes = envNum(env, 'OWLAGENT_DISK_LOW_RATIO_CAP', DEFAULT_RATIO_CAP_BYTES);
  return { critBytes, lowBytes, lowRatio, ratioCapBytes };
}

/** 纯函数：告警冷却（分钟）；夹在 [1, 1440]——最短 1 分钟，最长一天。 */
export function diskWarnCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const min = envNum(env, 'OWLAGENT_DISK_WARN_COOLDOWN_MIN', DEFAULT_COOLDOWN_MIN);
  return Math.min(1440, Math.max(1, min)) * 60_000;
}

/** 纯函数：把一次采样折成 DiskSample（可脱离真实磁盘单测）。总量 ≤0 / 非有限数 ⇒ 一律「不知道」。 */
export function buildDiskSample(root: string, volume: string, freeBytes: number, totalBytes: number): DiskSample {
  if (!Number.isFinite(freeBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0 || freeBytes < 0) {
    return unknownDiskSample(root, volume);
  }
  const ratio = Math.min(1, Math.max(0, freeBytes / totalBytes));
  return { root, volume, freeBytes, totalBytes, ratio, known: true };
}

/** 纯函数：一条「探不到」的采样。探不到就如实说不知道，绝不拿 0 冒充「盘满了」去吓人。 */
export function unknownDiskSample(root: string, volume = ''): DiskSample {
  return { root, volume, freeBytes: -1, totalBytes: -1, ratio: 0, known: false };
}

/**
 * 纯函数：四档判定（边界含等号）。
 *  · critical：可用 ≤ critBytes（默认 2GB）——再写就可能丢东西了。
 *  · low：可用 ≤ lowBytes（默认 10GB），**或**比率 < lowRatio 且可用 < ratioCapBytes（默认 20GB）。
 *    后半句就是大盘防噪声那道闸：1TB 盘剩 43GB（4.2%）不算见底，剩 15GB（1.5%）才算。
 *  · tight：只有比率低、绝对量还宽裕——比率信号一条不丢，但只值一条 INFO，不弹横幅、不进告警总线。
 *  · ok：其余；**known===false 一律 ok**（不知道就不吓人）。
 */
export function diskTier(s: DiskSample, th: DiskThresholds): DiskTier {
  if (!s.known) return 'ok';
  if (s.freeBytes <= th.critBytes) return 'critical';
  if (s.freeBytes <= th.lowBytes) return 'low';
  const ratioLow = s.ratio < th.lowRatio;
  if (ratioLow && s.freeBytes < th.ratioCapBytes) return 'low';
  if (ratioLow) return 'tight';
  return 'ok';
}

/** 纯函数：这一档要不要亮横幅／进告警总线。 */
export function isLow(t: DiskTier): boolean {
  return t === 'low' || t === 'critical';
}

const RANK: Record<DiskTier, number> = { ok: 0, tight: 1, low: 2, critical: 3 };

/** 纯函数：GB 文案（一位小数）。 */
function gb(bytes: number): string {
  return (bytes / GB).toFixed(1);
}

/**
 * 纯函数：给定采样 + 门槛 + 既有状态 + 当前时刻，决定「报不报、报什么、什么级别」，并回新状态。
 *
 * 冷却默认 60 分钟；**档位恶化一律绕过冷却立即再报**（照 core/alerts.ts 的「级别抬高一律放行」）——
 * 用户在剩 9GB 时看过一次，盘掉到 800MB 还压着不说，那是把能救的事变成救不了（铁律 0）。
 * 恢复（回到 ok/tight）时把 lastWarnAtMs 归零：下次再坏立刻能报，不等冷却。
 */
export function decideDiskWarn(
  s: DiskSample,
  th: DiskThresholds,
  st: DiskWarnState,
  nowMs: number,
  cooldownMs: number,
): { warn?: string; level?: 'warn' | 'error'; tier: DiskTier; state: DiskWarnState } {
  const tier = diskTier(s, th);
  if (!isLow(tier)) {
    // 恢复了：清掉冷却记忆，下次再坏照常报（绝不因为「上次报过」就此失声）。
    return { tier, state: { lastWarnAtMs: 0, lastTier: tier } };
  }
  const worse = RANK[tier] > RANK[st.lastTier];
  const inCooldown = st.lastWarnAtMs > 0 && nowMs - st.lastWarnAtMs < cooldownMs;
  if (inCooldown && !worse) {
    // 同档位、还在冷却期内：只记着，不吵人（lastWarnAtMs 原样回传，冷却窗口不被刷新）。
    return { tier, state: { lastWarnAtMs: st.lastWarnAtMs, lastTier: tier } };
  }
  const pct = Math.round(s.ratio * 1000) / 10;
  const tail =
    '请先清理这个盘，或把数据目录换到空间大的盘（设 OWLAGENT_APP_DATA 指向新目录后重启；' +
    '先复制旧目录过去，源目录别删）。';
  const warn =
    tier === 'critical'
      ? `磁盘快满了：数据目录 ${s.root} 所在盘只剩 ${gb(s.freeBytes)}GB / ${gb(s.totalBytes)}GB（${pct}%）` +
        `——再写就可能丢东西了。${tail}`
      : `磁盘空间不足：数据目录 ${s.root} 所在盘剩 ${gb(s.freeBytes)}GB / ${gb(s.totalBytes)}GB（${pct}%）。` +
        `生成大文件、打备份包、导交接包都吃盘。${tail}`;
  return {
    warn,
    level: tier === 'critical' ? 'error' : 'warn',
    tier,
    state: { lastWarnAtMs: nowMs, lastTier: tier },
  };
}

/**
 * 目录在哪个卷上（去重用的键）。Windows 按盘符；macOS / Linux 的路径都从 / 开始，看不出是不是同一块盘，
 * 要按设备号分——否则数据根、媒体目录分在几块盘上时会被当成一块，写满的那块永远报不出来。
 */
function volumeOf(abs: string, realAbs: string): string {
  if (process.platform === 'win32') return path.parse(realAbs).root || path.parse(abs).root;
  return `dev:${fs.statSync(abs).dev}`;
}

/**
 * 副作用层：量一次某目录所在盘的余量。**永不抛**——探不到就如实回 known:false，
 * 绝不因为「探测失败」把调用方的活变成做不成（backup-scheduler 的软预检就靠这一条：探不到照打）。
 */
export function sampleDisk(root: string): DiskSample {
  try {
    const abs = path.resolve(root);
    // 2026-10-18：目录可能是 junction/软链到另一块盘（真机：<数据根>/files → D:\\…）。
    //   原先按字面路径取卷（path.parse）会把 D: 的目录记成 C:，再被「同卷去重」吃掉——
    //   于是那块盘写满了，磁盘档位照旧 ok。这里先解析真实路径再取卷。
    let realAbs = abs;
    try {
      realAbs = fs.realpathSync(abs);
    } catch {
      /* 解析不了就按字面路径走（原行为） */
    }
    const v = fs.statfsSync(abs);
    const free = Number(v.bavail) * Number(v.bsize);
    const total = Number(v.blocks) * Number(v.bsize);
    return buildDiskSample(abs, volumeOf(abs, realAbs), free, total);
  } catch {
    return unknownDiskSample(root);
  }
}

/**
 * 纯函数：把多个数据根的采样合成一条结论。
 *  · 按 volume 去重（默认布局两个数据根同盘，多采一次没意义）；探不到的（volume 空）不参与去重，各留各的。
 *  · low = 任一为 low/critical；tier 取**最差**的一档；known = 任一采到了。
 *    双盘布局下这条保证「智能体数据盘写满」不会被「应用盘还很空」盖掉（卡片只写了一个 root，这是补全）。
 */
export function mergeSamples(samples: DiskSample[], th: DiskThresholds): {
  known: boolean;
  low: boolean;
  tier: DiskTier;
  samples: DiskSample[];
} {
  const seen = new Set<string>();
  const uniq: DiskSample[] = [];
  for (const s of samples) {
    const key = s.known && s.volume ? `v:${s.volume}` : `r:${s.root}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(s);
  }
  let tier: DiskTier = 'ok';
  for (const s of uniq) {
    const t = diskTier(s, th);
    if (RANK[t] > RANK[tier]) tier = t;
  }
  return { known: uniq.some((s) => s.known), low: isLow(tier), tier, samples: uniq };
}

/**
 * 额外要盯的目录（2026-10-18）：媒体库经 junction 落在**另一块盘**上（真机：`<数据根>/files` → `D:\\…`），
 * 而默认只采样数据根所在卷——那块盘写满时磁盘档位照旧报 ok，写文件却开始失败，运维看到的是「莫名其妙」。
 * 由 bootstrap 把媒体目录塞进来；statfs 会跟着 junction 走到真实卷，mergeSamples 再按卷去重。
 */
let extraRoots: string[] = [];
export function setDiskRootsExtra(paths: string[]): void {
  extraRoots = paths.filter((p) => typeof p === 'string' && p);
  snapCache = null; // 换了采样面：缓存立刻作废，别拿旧的一卷当全部
}

/** 看护面清点（只读·排障与测试用）：当前会采样哪几个目录。 */
export function diskRootsInUse(): string[] {
  return defaultRoots();
}

/** 默认采样的数据根：应用数据根 + 智能体数据根 + 额外目录（同盘会在 mergeSamples 里去重）。 */
function defaultRoots(): string[] {
  const base: string[] = [];
  try {
    base.push(resolveAppDataRoot(), resolveAgentDataRoot());
  } catch {
    /* 解析不到就只留额外目录 */
  }
  return [...base, ...extraRoots];
}

let snapCache: { at: number; value: { known: boolean; low: boolean; tier: DiskTier; samples: DiskSample[] } } | null = null;
/** 快照缓存 30 秒——健康探针被打得再频繁也不锤磁盘。惰性判时间戳，**零新增定时器**。 */
const SNAP_TTL_MS = 30_000;

/**
 * 磁盘快照（供 /api/health 直读）。结果缓存 30 秒，缓存内不再碰盘。
 * 传入 roots 时不走缓存（测试与看护自带 roots，各算各的，绝不互相污染）。
 */
export function diskSnapshot(
  roots?: string[],
  nowMs: number = Date.now(),
): { known: boolean; low: boolean; tier: DiskTier; samples: DiskSample[] } {
  const th = diskThresholds();
  if (roots && roots.length) return mergeSamples(roots.map(sampleDisk), th);
  if (snapCache && nowMs - snapCache.at < SNAP_TTL_MS) return snapCache.value;
  const value = mergeSamples(defaultRoots().map(sampleDisk), th);
  snapCache = { at: nowMs, value };
  return value;
}

let timer: NodeJS.Timeout | null = null;
let warnState: DiskWarnState = { lastWarnAtMs: 0, lastTier: 'ok' };
/** tight（比率低但绝对量宽裕）本进程只记一条 INFO，不刷屏。 */
let tightLogged = false;

export interface DiskMonitorOptions {
  /** 要看的数据根；缺省＝应用数据根 + 智能体数据根。 */
  roots?: string[];
  /** 巡检周期（毫秒），默认 5 分钟，下限 30 秒。 */
  intervalMs?: number;
  /** 低水位回调（接告警总线用）。抛异常不连累巡检。 */
  onLow?: (tier: DiskTier, sample: DiskSample, text: string) => void;
  /** 恢复回调（清告警用）。 */
  onRecover?: () => void;
}

/** 巡检周期的人话（不足一分钟就说秒——日志里的说法与实际必须是同一把尺）。 */
function everyText(intervalMs: number): string {
  return intervalMs < 60_000 ? `${Math.round(intervalMs / 1000)} 秒` : `${Math.round(intervalMs / 60_000)} 分钟`;
}

/** 找出「最该说的那一条」采样：档位最差的；同档取可用量最小的。 */
function worstSample(samples: DiskSample[], th: DiskThresholds): DiskSample | null {
  let best: DiskSample | null = null;
  let bestRank = -1;
  for (const s of samples) {
    const r = RANK[diskTier(s, th)];
    if (r > bestRank || (r === bestRank && best && s.known && best.known && s.freeBytes < best.freeBytes)) {
      best = s;
      bestRank = r;
    }
  }
  return best;
}

function sampleOnce(opts: DiskMonitorOptions): void {
  try {
    const th = diskThresholds();
    const roots = opts.roots?.length ? opts.roots : defaultRoots();
    const snap = mergeSamples(roots.map(sampleDisk), th);
    const worst = worstSample(snap.samples, th) ?? unknownDiskSample(roots[0] ?? '');
    const wasLow = isLow(warnState.lastTier);
    const d = decideDiskWarn(worst, th, warnState, Date.now(), diskWarnCooldownMs());
    warnState = d.state;
    if (d.warn) {
      if (d.level === 'error') log.error(d.warn);
      else log.warn(d.warn);
      try {
        opts.onLow?.(d.tier, worst, d.warn);
      } catch {
        /* 告警外送出岔绝不连累巡检（下一拍还会再报） */
      }
    } else if (d.tier === 'tight' && !tightLogged) {
      tightLogged = true;
      log.info(
        `磁盘可用比率偏低（还不紧张）：${worst.root} 所在盘剩 ${gb(worst.freeBytes)}GB / ${gb(worst.totalBytes)}GB` +
          `（${Math.round(worst.ratio * 1000) / 10}%）。绝对余量还宽裕，只记一笔备查，不打扰。`,
      );
    }
    if (wasLow && !isLow(d.tier)) {
      tightLogged = false;
      try {
        opts.onRecover?.();
      } catch {
        /* 清告警出岔无所谓（下轮巡检还会再清一次） */
      }
    }
  } catch {
    // 观测失败绝不连累主服务：吞掉即可，下个周期再试。
  }
}

/**
 * 启动磁盘看护。默认每 5 分钟巡检一次；**只观测、只告警，绝不拦任何写入、绝不删任何东西**。
 * 定时器 unref——绝不因看护拖住进程退出。重复调用幂等（只装一个定时器）。
 */
export function startDiskMonitor(opts: DiskMonitorOptions = {}): void {
  if (timer) return;
  const intervalMs = Math.max(30_000, opts.intervalMs ?? 5 * 60_000);
  const th = diskThresholds();
  const roots = opts.roots?.length ? opts.roots : defaultRoots();
  const first = mergeSamples(roots.map(sampleDisk), th);
  const w = worstSample(first.samples, th);
  if (w?.known) {
    log.info(
      `磁盘看护已启动：数据目录 ${w.root}（所在盘剩 ${gb(w.freeBytes)}GB / ${gb(w.totalBytes)}GB），` +
        `每 ${everyText(intervalMs)}巡检一次；剩余低于 ${gb(th.lowBytes)}GB 会告警。` +
        `只提醒、绝不拦任何写入。`,
    );
  } else {
    log.info('本机取不到磁盘余量（不影响任何功能），磁盘看护只记录不告警。');
  }
  timer = setInterval(() => sampleOnce(opts), intervalMs);
  timer.unref();
  // 起步先量一次：盘早就见底的机器不用干等 5 分钟才知道。
  sampleOnce(opts);
}

/** 停止看护（优雅关停与致命崩退两条路径都调；幂等）。 */
export function stopDiskMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 仅供测试：复位看护内部状态与快照缓存（不影响定时器）。 */
export function __resetDiskMonitorForTest(): void {
  warnState = { lastWarnAtMs: 0, lastTier: 'ok' };
  tightLogged = false;
  snapCache = null;
}
