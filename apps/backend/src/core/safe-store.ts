import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createLogger } from './logger.js';
import { record as recordPersist, persistWarnMsFor, persistWarnCooldownMs } from './persist-timing.js';

const log = createLogger('safe-store');

/**
 * 数据文件损坏错误：读到“存在但解析失败”的文件时抛出。
 * 上层应据此**拒绝以空数据覆盖、必要时拒绝启动**，绝不把损坏当成空（血泪第 8 条）。
 */
export class DataCorruptionError extends Error {
  constructor(
    public readonly file: string,
    public readonly backup: string,
    options?: { cause?: unknown },
  ) {
    super(`数据文件疑似损坏，已备份为 ${backup}，拒绝以空数据覆盖：${file}`);
    this.name = 'DataCorruptionError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** 机密文件权限：仅属主可读写（Windows 上尽力而为、不报错）。 */
const SECRET_MODE = 0o600;

/** ★T98 落盘计时埋点：同一文件的 WARN 冷却与「被压掉多少次」计数（纯内存态·只记数字不记内容）。 */
const warnState = new Map<string, { last: number; skipped: number }>();

/**
 * ★T98（升级方案 2026-09-04）：记一笔落盘计时，总时长超阈值时打「落盘停顿」结构化 WARN。
 * 三条纪律：
 *  ① 绝不改写盘路径（临时文件 + fsync + rename 一个字不动）；
 *  ② 绝不抛（埋点岔子不许连累数据落盘）——全程 try/catch 吞掉；
 *  ③ 绝不丢样本——WARN 冷却只压日志行数，被压的次数照常进按天聚合，并随下一条 WARN 的 skipped 如实报出
 *     （logger 当天文件只保留尾部约 2000 行，慢盘时逐次刷 WARN 会把启动/报错这些关键行挤掉）。
 */
/** 告警里再细分的几段（2026-09-27 云端自检 F-06：只看得到「写入+刷盘」一个数，分不清是磁盘刷盘慢、还是文件被占用在重试）。 */
interface PersistDetail {
  mkdirMs?: number;
  fsyncMs?: number;
  /** 改名撞「被占用」退避重试的次数（0＝一次就成）。 */
  retries?: number;
  /** 退避用尽、改成了复制覆盖。 */
  copied?: boolean;
}

/**
 * 各段里最慢的是哪一步（给人看的中文名；刷盘慢多半是磁盘/云盘本身，改名慢多半是杀软/同步盘占着文件）。
 * 2026-10-18：导出给单测直接用——它只跟「哪段数字最大」有关，不该靠真跑磁盘去碰运气
 * （CI 那次翻转就是因为慢盘上 fsync 148ms > 注入的改名 120ms）。
 */
export function slowestPart(stringifyMs: number, writeMs: number, renameMs: number, d: PersistDetail): string {
  const fsync = d.fsyncMs ?? 0;
  const parts: Array<[string, number]> = [
    ['建目录', d.mkdirMs ?? 0],
    ['序列化', stringifyMs],
    ['写入', Math.max(0, writeMs - fsync)],
    ['刷盘', fsync],
    [d.retries ? `改名（文件被占用、重试 ${d.retries} 次${d.copied ? '后改复制覆盖' : ''}）` : '改名', renameMs],
  ];
  return parts.reduce((a, b) => (b[1] > a[1] ? b : a))[0];
}

function notePersist(
  file: string,
  bytes: number,
  stringifyMs: number,
  writeMs: number,
  renameMs: number,
  totalMs: number,
  detail: PersistDetail = {},
): void {
  try {
    const base = path.basename(file);
    recordPersist({ file: base, bytes, stringifyMs, writeMs, renameMs, totalMs, conv: base === 'conversations.json' });
    const warnMs = persistWarnMsFor(bytes); // 小文件的线高一些（F-21）：显式配了就一律照配
    if (totalMs <= warnMs) return;
    const now = Date.now();
    const st = warnState.get(file) || { last: 0, skipped: 0 };
    const cd = persistWarnCooldownMs();
    if (cd > 0 && now - st.last < cd) {
      st.skipped++;
      warnState.set(file, st);
      return;
    }
    const skipped = st.skipped;
    warnState.set(file, { last: now, skipped: 0 });
    const r1 = (n: number): number => Math.round(n * 10) / 10;
    // 卡了多久、阈值多少、慢在哪一步放最前面：日志一行被截短时（搜日志的结果常只留前一百来字）也看得出严重程度。
    log.warn('落盘停顿', {
      totalMs: r1(totalMs),
      warnMs,
      slowest: slowestPart(stringifyMs, writeMs, renameMs, detail),
      file: base,
      bytes,
      stringifyMs: r1(stringifyMs),
      writeMs: r1(writeMs),
      ...(detail.fsyncMs !== undefined ? { fsyncMs: r1(detail.fsyncMs) } : {}),
      renameMs: r1(renameMs),
      ...(detail.mkdirMs !== undefined ? { mkdirMs: r1(detail.mkdirMs) } : {}),
      ...(detail.retries ? { renameRetries: detail.retries } : {}),
      ...(detail.copied ? { renameCopied: true } : {}),
      ...(skipped > 0 ? { skipped } : {}),
    });
  } catch {
    /* 埋点失败绝不影响落盘 */
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 安全读取 JSON：
 * - 文件不存在 → 返回 fallback（默认值）。
 * - 文件存在但为空（半写事故）→ 备份为 `.empty-<时间戳>` 留证 + 告警，再返回 fallback（绝不无声当全新状态）。
 * - 文件存在但损坏 → 备份为 `.corrupt-<时间戳>` 并抛 DataCorruptionError（绝不当作空）。
 * 全程 UTF-8，绝不随系统默认编码（中文 Windows 默认 GBK 会把整库读成乱码/空）。
 */
export function readJsonSafe<T>(file: string, fallback: T): T {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw err;
  }
  if (raw.trim() === '') {
    // ★2026-08-22（升级方案 4.3 收口·全库一处生效）：「存在但空」是半写事故现场（磁盘满/断电/安全软件干预），
    //   绝不无声当默认值——先把事故件原样备份留证（.empty-<时间戳>）+ 日志告警，再回退默认值（系统照常可用）。
    //   关键库要更强语义（抛错让调用方显式处置）的走 readJsonStrict；这里兜底其余全部调用方。
    const backup = `${file}.empty-${timestamp()}`;
    try {
      fs.copyFileSync(file, backup);
      log.warn(`数据文件为空（疑似半写事故），已原样留证为 ${backup}，本轮按默认值读取：${file}`);
    } catch {
      log.warn(`数据文件为空（疑似半写事故），留证失败，本轮按默认值读取：${file}`);
    }
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    const backup = `${file}.corrupt-${timestamp()}`;
    try {
      fs.copyFileSync(file, backup);
    } catch {
      /* 备份失败也绝不静默丢——仍抛错让上层拒绝启动 */
    }
    throw new DataCorruptionError(file, backup, { cause: err });
  }
}

/** 「文件被占用」类错误码：Windows 上杀软/索引器/同步盘扫到刚写好的临时文件时，rename 会撞这三个（读小文件撞上的也是这三个）。 */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** 这个错误是不是「被占用」类（EPERM / EBUSY / EACCES）。 */
export function isBusyError(e: unknown): boolean {
  return BUSY_CODES.has((e as NodeJS.ErrnoException | null)?.code || '');
}

/** 是不是磁盘（或者给这个用户的配额）满了。引擎报过来的只有一句话，按 Python 的原话认。 */
export function isDiskFull(e: unknown): boolean {
  if (typeof e === 'string') return /\[Errno 28\]|\[WinError 112\]|No space left on device|Disk quota exceeded/.test(e);
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

/** 环境变量取正整数（缺省/非法/负数一律回退默认值；上限只是防「2^N 退避把进程钉死」的常识护栏，不构成能力限制）。 */
function envInt(name: string, dflt: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return dflt;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return Math.min(n, max);
}

/**
 * T93「被占用就退避重试」口径的唯一真源：次数与基准毫秒。
 * OWLAGENT_RENAME_RETRIES（默认 6·上限 20）、OWLAGENT_RENAME_BASE_MS（默认 20·上限 5000）；第 i 次重试前睡 baseMs×2^i，
 * 默认 20→40→…→640ms，累计约 1.26s。renameWithRetry 与 retryBusySync 都从这里取，谁也不另写一份。
 */
export function busyBackoff(): { retries: number; baseMs: number } {
  return { retries: envInt('OWLAGENT_RENAME_RETRIES', 6, 20), baseMs: envInt('OWLAGENT_RENAME_BASE_MS', 20, 5000) };
}

/** 同步睡眠（Atomics.wait，绝不忙转烧 CPU）。
 *  SAB 懒建且整段兜底：极端环境下 SharedArrayBuffer/Atomics 不可用时「不睡也照样重试」，
 *  绝不让睡眠这点小事把 safe-store 整个模块加载或某次落盘顶垮（落盘是全库命门）。 */
let sleepBuf: Int32Array | null = null;
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    if (!sleepBuf) sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(sleepBuf, 0, 0, ms);
  } catch {
    /* Atomics.wait / SharedArrayBuffer 不可用：跳过等待直接进下一轮重试，能力不减 */
  }
}

/**
 * ★T93（升级方案 2026-09-04）：原子替换的最后一步——rename 撞「拒绝访问」自动退避重试，实在不行退到复制覆盖。
 *
 * 背景：Windows 上杀软/云同步/搜索索引会短暂持有刚写好的 .tmp 或目标文件句柄，`fs.renameSync` 抛
 * EPERM/EBUSY/EACCES——此前这一抛就把整条落盘链路顶垮（严重时未捕获异常直接把进程带走）。
 *
 * 行为（能力只增不减）：
 *  1) 先原样试一次 rename（成功＝零开销，热路径分毫不受影响）；
 *  2) 撞占用类错误码 → 20→40→80→160→320→640ms 指数退避重试（默认 6 次·累计约 1.26s·Atomics.wait 不忙转）；
 *  3) 仍失败 → 退到 copyFileSync(tmp, file) + 对 file fsync + 删 tmp，记一条 WARN「rename 被占用，已改复制覆盖」；
 *  4) 非占用类错误码（ENOENT/ENOSPC/ENOTDIR…）→ **原样立刻抛，一次都不重试**（错得快才修得快）；
 *  5) 连复制也失败 → 照旧抛错（绝不假装写成功）。
 * 次数与基准毫秒可配：OWLAGENT_RENAME_RETRIES（默认 6·上限 20）、OWLAGENT_RENAME_BASE_MS（默认 20·上限 5000）。
 *
 * 取舍（如实记档）：复制覆盖这一步**不是原子替换**，中途崩会留下半截目标文件。故只在退避全部用尽后才走，
 * 且复制 + fsync 成功之后才删 tmp——真崩在复制中途时，完整新内容仍原样躺在 `<file>.tmp-*` 里可恢复。
 */
export function renameWithRetry(tmp: string, file: string, opts?: { retries?: number; baseMs?: number }): { retries: number; copied: boolean } {
  const env = busyBackoff();
  const retries = Math.max(0, Math.min(20, Number(opts?.retries ?? env.retries)));
  const baseMs = Math.max(1, Math.min(5000, Number(opts?.baseMs ?? env.baseMs)));
  let lastErr: NodeJS.ErrnoException | undefined;
  for (let i = 0; i <= retries; i++) {
    try {
      fs.renameSync(tmp, file);
      if (i > 0) log.warn(`rename 曾被占用（${lastErr?.code}），第 ${i} 次重试成功：${file}`);
      return { retries: i, copied: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (!BUSY_CODES.has(e.code || '')) throw err; // 非占用类：原样抛、不重试
      lastErr = e;
      if (i < retries) sleepSync(baseMs * 2 ** i);
    }
  }
  // —— 退避用尽：退到「复制覆盖」。新内容仍在 tmp 里完整躺着，复制 + fsync 成功才删 tmp。
  try {
    fs.copyFileSync(tmp, file);
    const fd = fs.openSync(file, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    log.warn(`rename 被占用（${lastErr?.code}），已改复制覆盖：${file}`);
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* tmp 删不掉不影响正确性（下次写盘换新名）——绝不因此报错 */
    }
    return { retries, copied: true };
  } catch (copyErr) {
    // 复制也失败：如实抛（保留原始占用错误作 cause），绝不静默丢这次写入
    const err = new Error(
      `原子替换失败（rename ${lastErr?.code} 重试 ${retries} 次后复制覆盖也失败）：${file}——${(copyErr as Error).message}`,
      { cause: lastErr ?? copyErr },
    );
    throw Object.assign(err, { code: (copyErr as NodeJS.ErrnoException).code }); // 调用方靠它分清是被占用还是磁盘满
  }
}

/**
 * 同步执行 fn，撞「被占用」就按 T93 的节奏退避重试（2026-09-11 从 backup-scheduler 收归这里：那边原先另写了一份退避，
 * 还不认 OWLAGENT_RENAME_RETRIES / OWLAGENT_RENAME_BASE_MS——同一件事两份口径，调了一处另一处不跟）。
 * 非占用类错误原样立刻抛、一次都不重试；重试用尽仍被占用就抛最后那个错误——绝不把「读不出」变成「没有」。
 * opts.retries：调用方要更少的次数时传，取它与口径的较小者（只许比口径少：等待时长由环境变量说了算，调用方拉不长）。
 */
export function retryBusySync<T>(fn: () => T, opts: { retries?: number } = {}): T {
  const { retries: cap, baseMs } = busyBackoff();
  const retries = opts.retries === undefined ? cap : Math.max(0, Math.min(cap, opts.retries));
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (e) {
      if (i >= retries || !isBusyError(e)) throw e;
      sleepSync(baseMs * 2 ** i);
    }
  }
}

/**
 * 把内容写进临时文件并刷盘。返回盘上字节数，以及「写完、还没刷盘」的时刻（计时埋点用）。
 * 写入或刷盘失败时把这个临时文件删掉再抛原来的错：它不完整、没有用处，磁盘满时留着只会越重试越满（2026-12-23 修）。
 * 改名失败的不在这里处理——那时临时文件里是一份完整的新内容，留着还能捡回来（见 renameWithRetry）。
 */
function writeTmp(tmp: string, text: string, secret: boolean): { bytes: number; writtenAt: number } {
  const fd = fs.openSync(tmp, 'w', secret ? SECRET_MODE : 0o644);
  let open = true;
  try {
    fs.writeFileSync(fd, text, 'utf-8');
    const writtenAt = performance.now();
    fs.fsyncSync(fd);
    // 字节数取盘上真值：fstat 是 O(1) 系统调用；绝不用 Buffer.byteLength(text)——那要把几十 MB 的串再扫一遍，
    // 等于给最热的写盘路径白加成本（铁律 0：埋点不许拖慢既有能力）。
    let bytes = text.length;
    try {
      bytes = fs.fstatSync(fd).size;
    } catch {
      /* 量不到就用字符数顶上，只影响埋点 */
    }
    open = false;
    fs.closeSync(fd);
    return { bytes, writtenAt };
  } catch (e) {
    try {
      if (open) fs.closeSync(fd); // 先关句柄再删：Windows 上开着的文件未必删得掉
    } catch {
      /* 关不掉也照删 */
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 删不掉就留给启动清扫，绝不盖过真正的写盘错误 */
    }
    throw e;
  }
}

/** 数据根里不是本模块写的大目录（媒体、工作区、浏览器资料…）：清扫时不进去。 */
const SWEEP_SKIP = new Set(['files', 'workspace', 'browser-profile', 'python-env', 'doc-text-cache', 'logs', 'deliveries', 'uploads-staging', '_restore-snapshots']);

/**
 * 清掉进程被杀时留下的原子写临时件（<名>.tmp-<进程号>-<时间戳>）。正常的几毫秒就会被改名收编，过了 24 小时还在的必是残留。
 * 只删名字精确匹配的普通文件；depth＝往下扫几层子目录（0＝只扫 root 本身）。任何一步失败都跳过，不影响启动。
 */
export function sweepAtomicLeftovers(root: string, depth: number): number {
  const cut = Date.now() - 24 * 3600 * 1000;
  let removed = 0;
  const walk = (dir: string, left: number): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const f of ents) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) {
        if (left > 0 && !SWEEP_SKIP.has(f.name)) walk(p, left - 1);
        continue;
      }
      if (!f.isFile() || !/\.tmp-\d+-\d+$/.test(f.name)) continue;
      try {
        if (fs.statSync(p).mtimeMs < cut) {
          fs.unlinkSync(p);
          removed++;
        }
      } catch {
        /* 个别文件删不掉跳过（可能正被占用） */
      }
    }
  };
  walk(root, depth);
  if (removed) log.info(`已清理 ${removed} 个超过 24 小时的临时文件残留`);
  return removed;
}

/**
 * 原子写 JSON：临时文件 + fsync + 整体替换（rename）。
 * 半写崩溃时不会破坏原文件——要么是旧的完整内容，要么是新的完整内容。
 * dropTmp：目标一直被占用、没写成时，把临时文件删掉。给内存里还留着这份内容、会反复重写的调用方用，不然占用多久就堆多少份。
 */
export function writeJsonAtomic(file: string, data: unknown, opts?: { secret?: boolean; retries?: number; baseMs?: number; dropTmp?: boolean }): void {
  // ★T98 分段计时：stringify / write+fsync / rename（含 T93 的退避重试耗时）三段 + 总时长。写盘路径一个字不动。
  const t0 = performance.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const t1 = performance.now();
  const json = JSON.stringify(data, null, 2);
  const t2 = performance.now();
  const { bytes, writtenAt: tw } = writeTmp(tmp, json, !!opts?.secret);
  const t3 = performance.now();
  let rn: ReturnType<typeof renameWithRetry>;
  try {
    rn = renameWithRetry(tmp, file, { retries: opts?.retries, baseMs: opts?.baseMs });
  } catch (e) {
    // 只在被占用时删：那是目标文件都没打开，旧内容还完整。别的错可能已经写坏了一半，这份得留着
    try {
      if (opts?.dropTmp && isBusyError(e)) fs.unlinkSync(tmp);
    } catch {
      /* 删不掉就留给启动清扫 */
    }
    throw e;
  }
  const t4 = performance.now();
  if (opts?.secret) {
    try {
      fs.chmodSync(file, SECRET_MODE);
    } catch {
      /* Windows 上 chmod 效果有限，忽略 */
    }
  }
  notePersist(file, bytes, t2 - t1, t3 - t2, t4 - t3, t4 - t0, { mkdirMs: t1 - t0, fsyncMs: t3 - tw, ...rn });
}

/** 原子写纯文本（如 .token），同样走临时文件 + 替换。 */
export function writeTextAtomic(file: string, text: string, opts?: { secret?: boolean }): void {
  const t0 = performance.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const t2 = performance.now();
  const { bytes, writtenAt: tw } = writeTmp(tmp, text, !!opts?.secret);
  const t3 = performance.now();
  const rn = renameWithRetry(tmp, file);
  const t4 = performance.now();
  if (opts?.secret) {
    try {
      fs.chmodSync(file, SECRET_MODE);
    } catch {
      /* 忽略 */
    }
  }
  // 纯文本无序列化段 → stringifyMs=0
  notePersist(file, bytes, 0, t3 - t2, t4 - t3, t4 - t0, { mkdirMs: t2 - t0, fsyncMs: t3 - tw, ...rn });
}
