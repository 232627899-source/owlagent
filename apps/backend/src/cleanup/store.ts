import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createLogger } from '../core/logger.js';
import { prepareTsWorker } from '../runtime/ts-worker.js';
import { BORN_SIDECAR_SUFFIX, SIDECAR_SUFFIXES, bornAtFrom, mediaPathKey, mediaReferenceKey, sidecarOwnerOf } from '../media/store.js';

const log = createLogger('cleanup');

/**
 * 垃圾清理与留存（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）。
 *
 * 唯一职责：帮管理员清理「无主/过期的**成品与上传文件**」、控制磁盘占用。
 *
 * 安全红线（最高优先，宁可少删不可误删）：
 *   ① 扫描/删除**只在白名单目录内**——即 MediaStore 的文件根（<数据根>/files，按用户分桶存放
 *      生成图、文档、上传、音视频）。绝不触碰账号、长期记忆、模型/通道/任何配置、密钥、
 *      .vault-key、.env、*.json 配置库、数据库文件——这些都在 files 目录**之外**，天然隔离。
 *   ② 即便落在 files 目录内，凡命中**敏感黑名单**（.vault-key / *.env / accounts*.json /
 *      models.json / memory*.json / channels.json / mcp.json / apiservice.json / 任何
 *      配置·凭据·数据库文件）一律跳过、绝不删——多一道兜底，防有人把敏感文件塞进 files。
 *   ③ 删除是危险操作：默认 dryRun 预览（只算不删），dryRun=false 才真删；且每个待删文件
 *      删前**再校验一次**：resolve 后仍在 files 根内（前缀校验防 ../ 穿越）、不在黑名单、确属文件。
 *   ④ 管理员限定由路由层 requireAdmin 把关；本层只做"安全地扫描/删除受控目录"。
 *
 * 纯标准库实现，不引第三方；路径全部运行时以 files 根锚定、可移植。
 */

/** 单个用户桶的占用统计（对外只暴露脱敏的桶名，不暴露绝对路径）。 */
export interface UserUsage {
  /** 用户桶目录名（即 MediaStore 里一人一目录的 profileDir，已是脱敏短名如 u-xxx）。 */
  bucket: string;
  files: number;
  bytes: number;
}

/** 一个过期文件项（对外用相对/脱敏路径，绝不外泄绝对盘符路径）。 */
export interface ExpiredItem {
  /** 相对 files 根的相对路径（用 / 分隔，跨平台一致）。 */
  path: string;
  bytes: number;
  /** 已存在天数（按**出生时刻 bornAt** 计，向下取整——同内容去重是硬链接，mtime 是所有名字共享的，靠不住）。 */
  ageDays: number;
}

/** 只读观察的一个目录（不参与任何删除）：给「哪些东西在悄悄长」一个可见入口。 */
export interface ObservedDir {
  name: string;
  files: number;
  bytes: number;
  /** 最老那个文件的年龄（天；空目录为 -1）。 */
  oldestDays: number;
}

/** 已删对话残留的引擎工作区（只读报告；删不删由管理员决定）。 */
export interface OrphanWorkspaces {
  dirs: number;
  bytes: number;
  /** 最老那个目录的年龄（天）。 */
  oldestDays: number;
}

/** 扫描耗时分解（毫秒）。walkMs＝遍历+逐文件判定；observedMs＝五个只读观察目录；orphansMs＝孤儿工作区；totalMs＝整趟。 */
export interface ScanTimings { walkMs: number; observedMs: number; orphansMs: number; totalMs: number; }

export interface ScanResult {
  totalFiles: number;
  totalBytes: number;
  /** 阈值天数（超过即判过期），回显给前端。 */
  olderThanDays: number;
  byUser: UserUsage[];
  /** 无主桶（已删除账号残留的目录·2026-08-30 用户问「被删除用户的文件会不会占空间」后补上识别能力）：
   *  桶名不在在册账号 profileDir 名单里、也不是系统/特殊目录（default/admin/点开头/根）——
   *  这些文件不论新旧都可由管理员勾选连带清理（清理面板先预览确认）。未传在册名单时恒为空（能力关闭）。 */
  orphans: UserUsage[];
  /** 过期文件清单（最多回 MAX_LIST 条，避免目录巨大时撑爆响应）。 */
  expired: ExpiredItem[];
  /** 过期文件总数（可能多于 expired.length，因列表有上限）。 */
  expiredCount: number;
  /** 过期文件真删可释放的字节（按 inode 算：同一份字节被几个名字共用时，**所有**名字都删掉才算释放）。 */
  expiredBytes: number;
  /** 名字合计字节（不做 inode 去重的朴素求和）——与 totalBytes 一起给出，让「升级后总占用变小」有据可查。 */
  namesBytes: number;
  /** 同内容去重省下的字节（namesBytes − totalBytes）。 */
  dedupSavedBytes: number;
  /** 过期但**仍被引用**的文件（默认不删；勾了 includeReferenced 才进删除清单）。 */
  referenced: { count: number; bytes: number; files: ExpiredItem[] };
  /** 已删对话残留的引擎工作区（2026-10-18：实测 276 个 / 1.9GB）。只报数，绝不进删除路径。 */
  orphanWorkspaces: OrphanWorkspaces;
  /** 只读观察目录（恢复前快照 / 改名快照等）：只报数，绝不进删除路径。 */
  observed: ObservedDir[];
  /** 2026-10-19（审查 P1-1 第一步）：这次扫描的时间都花在哪——只增字段、零行为变化。 */
  timings?: ScanTimings;
  /** 只读扫描的引用保护：'on'＝清单构建成功；'off'＝未注入或读取失败。真删默认仍须完整清单，显式 includeReferenced 除外。 */
  referenceCheck: 'on' | 'off';
  /** 内容库孤儿（`.content` 里再没名字引用的副本）——面板如实露出，由启动期/清理后的扫除回收。 */
  orphanContent: { files: number; bytes: number };
  /** ★只读观察（T113·2026-09-05）：对话工作区里的上下文归档（各对话工作区下的 _context_archive）占了多少。
   *  它**永不**进 expired、**永不**被 clean() 触及——生命周期跟着对话走（删对话即随 purgeWorkspaceOf 一起清），
   *  这里只报个数，让管理员心里有底。未传观察根时该字段不出现（能力关闭）。 */
  contextArchives?: { files: number; bytes: number; oldestAgeDays: number };
}

/** 单条删除/跳过的记录（脱敏路径 + 原因）。 */
export interface CleanItem {
  path: string;
  bytes: number;
  ageDays?: number;
  /** 跳过原因（黑名单/未过期/越界/已不存在/非文件等）；删除项不带此字段。 */
  reason?: string;
}

export class CleanupPreviewChangedError extends Error {
  constructor() {
    super('清理范围或文件已变化，本次未删除。请重新预览后确认。');
  }
}

export interface CleanResult {
  previewId?: string;
  /** 分批口径：还剩多少个候选没处理（真删到上限时 >0；预览恒 0）。 */
  remaining?: number;
  /** 本次请求的分批上限（回显，便于面板解释为什么还剩）。 */
  maxFiles?: number;
  dryRun: boolean;
  olderThanDays: number;
  /** 已删（dryRun 时为"将删"）的文件清单。 */
  deleted: CleanItem[];
  /** 实际删除（dryRun 时为 0）。 */
  deletedCount: number;
  /** 释放（dryRun 时为"将释放"）的字节数——按 inode 算的**真实释放**（含随后回收的内容库副本）。 */
  freedBytes: number;
  /** 本次删掉的**名字**字节合计（旧口径，保留不丢）。与 freedBytes 的差＝被别的名字撑着、这次并没真腾出来的部分。 */
  freedNamesBytes: number;
  /** 因安全原因被跳过的文件（黑名单/越界等），用于审计透明。 */
  skipped: CleanItem[];
  /** 因「仍被引用」而未删的文件数/字节（includeReferenced=false 时才可能非 0）。 */
  referencedSkipped: { count: number; bytes: number };
  /** 真删之后回收掉的内容库副本（dryRun 恒为 0）。 */
  contentReclaimed: { files: number; bytes: number };
}

/** 列表上限：目录可能有海量文件，扫描全统计但只回前 N 条明细，避免响应过大。 */
const MAX_LIST = 500;
/** 过期阈值天数默认值与夹紧范围（防误传 0 天把今天的文件全删）。 */
const DEFAULT_DAYS = 7;
const MIN_DAYS = 1;
const MAX_DAYS = 3650;
/** 单次扫描遍历的文件数硬上限（极端目录防失控；正常远不及）。 */
const MAX_WALK = 200_000;
/** 一次请求最多真删多少个文件（分批删的默认值/硬上限）。 */
const MAX_DELETE_DEFAULT = 5000;
const MAX_DELETE_CAP = 50_000;

/**
 * 敏感文件黑名单（命中即绝不扫描入"可删"、绝不删除）。
 * 注意：这些文件本就存在 files 目录**之外**（应用数据根直下），正常永远不会出现在 files 内；
 * 此黑名单是"万一有人误放"的最后一道兜底，按**文件名**（basename，大小写不敏感）匹配。
 */
const BLACKLIST_EXACT = new Set(
  [
    '.vault-key',
    'models.json',
    'channels.json',
    'mcp.json',
    'apiservice.json',
    'accounts.json',
    'tokens.json',
    'chat-outputs.json',
  ].map((s) => s.toLowerCase()),
);

/** 黑名单的模式匹配（按 basename 小写测试）：配置/凭据/数据库/环境文件，一律拒删。 */
const BLACKLIST_PATTERNS: RegExp[] = [
  /\.env$/i, // *.env / .env.production 等
  /\.env\./i, // .env.local 这类
  /^accounts.*\.json$/i, // accounts*.json
  /^memory.*\.json$/i, // memory*.json
  /^channels.*\.json$/i,
  /^models.*\.json$/i,
  /^mcp.*\.json$/i,
  /^apiservice.*\.json$/i,
  /^tokens.*\.json$/i,
  /\.vault-key(?:\.|$)/i, // T108：连 .vault-key.bak / .vault-key.corrupt-* 一起护住（主钥备份丢了＝全部密文报废）
  /\.(db|sqlite|sqlite3)$/i, // 任何数据库文件
  /\.(key|pem|p12|pfx|crt|cer)$/i, // 凭据/证书/私钥
  /\.corrupt-/i, // 安全存储留下的损坏备份，属内部数据，别动
];

/** 遍历回调拿到的「一个可清理单元」＝主文件 + 跟它一起删的旁车（T132）。 */
interface WalkUnit {
  abs: string;
  /** 主文件自身字节（多个名字共用一份字节时，这份是**共享**的）。 */
  selfBytes: number;
  /** 旁车字节合计（旁车各自独占 inode，删了就是实打实释放）。 */
  sidecarBytes: number;
  /** selfBytes + sidecarBytes（清单展示与候选口径）。 */
  bytes: number;
  /** 出生时刻＝max(自身 mtime, 出生旁车 mtime)——去重硬链接下唯一可靠的「这个名字多大岁数」。 */
  bornMs: number;
  blacklisted: boolean;
  /** `${dev}:${ino}`（bigint 字符串）——同一份字节只算一次的键。 */
  inoKey: string;
  mtimeNs: string;
  /** 硬链接数（判「删光名字到底释不释放」）。 */
  nlink: number;
  /** 是否是 `.content` 内容库原件（计字节、但永不列入可删）。 */
  inContentLib: boolean;
  /** 随主文件一起删的旁车绝对路径。 */
  sidecars: string[];
}

/** 该 basename 是否落在敏感黑名单（exact 或 pattern 命中）。 */
function isBlacklisted(base: string): boolean {
  const low = base.toLowerCase();
  if (BLACKLIST_EXACT.has(low)) return true;
  return BLACKLIST_PATTERNS.some((re) => re.test(base));
}

export class CleanupSafetyError extends Error {
  readonly status = 503;
  readonly code = 'CLEANUP_SNAPSHOT_UNAVAILABLE';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CleanupSafetyError';
  }
}

export class CleanupStore {
  /** 白名单根：MediaStore 的文件根绝对路径（产出/媒体/上传都在此，按用户分桶）。 */
  private readonly root: string;

  /** ★只读观察根（T113）：对话工作区根 <数据根>/workspace。**只统计、绝不删** ——
   *  walk()（clean() 唯一的遍历源）与 isSafeTarget() 一个字都没动，删除路径在实现层面根本够不着这里。 */
  private readonly observeRoot?: string;

  /** ★引用清单（T132·bootstrap 注入）：产出记录 / 会话消息 / 补发队列 / 外部通道 / 两条整理成品……
   *  刻意用**一个闭包**而不是逐个 store 注入——「谁还在引用媒体文件」这件事只在 bootstrap 一处列全，
   *  以后再多一个持有 /api/media URL 的库，只改那一行（改一处先摸全链）。
   *  未注入＝只读扫描不做引用保护；默认真删会被拒绝，显式 includeReferenced=true 除外。 */
  private readonly refUrls?: (deferConversations?: (root: string) => void) => Iterable<string>;
  /** ★内容库孤儿扫除（T132·bootstrap 注入 MediaStore.sweepOrphanContent）——真删完调一次，让 freedBytes 是真释放。 */
  private readonly sweepContent?: () => { files: number; bytes: number };
  /** 只读观察目录（只统计、绝不删）：见 ScanResult.observed。 */
  private readonly observeDirs: Array<{ name: string; dir: string }>;
  private readonly workspaceRoot?: string;
  private readonly convIds?: () => Iterable<string>;

  /**
   * @param filesRoot MediaStore.directory（<数据根>/files）。这是**唯一**被允许扫描/清理的目录。
   * @param opts.observeRoot 只读观察根（对话工作区）：只进 scan 的统计口径，绝不进任何删除路径。
   * @param opts.refUrls 已知仍被引用的媒体 URL（只读）：被引用的过期文件默认移出待删清单。
   * @param opts.sweepOrphanContent 真删之后回收内容库孤儿副本，让释放数字不谎报。
   */
  constructor(
    filesRoot: string,
    opts?: {
      observeRoot?: string;
      refUrls?: (deferConversations?: (root: string) => void) => Iterable<string>;
      sweepOrphanContent?: () => { files: number; bytes: number };
      /** 只读观察目录（名字 + 绝对路径）：只统计、绝不进删除路径。 */
      observeDirs?: Array<{ name: string; dir: string }>;
      /** 引擎工作区根 + 现存对话 id 的提供者：用来只读识别「已删对话的残留工作区」。 */
      workspaceRoot?: string;
      convIds?: () => Iterable<string>;
    },
  ) {
    this.root = path.resolve(filesRoot);
    this.observeRoot = opts?.observeRoot ? path.resolve(opts.observeRoot) : undefined;
    this.refUrls = opts?.refUrls;
    this.sweepContent = opts?.sweepOrphanContent;
    this.observeDirs = (opts?.observeDirs || []).map((d) => ({ name: d.name, dir: path.resolve(d.dir) }));
    this.workspaceRoot = opts?.workspaceRoot ? path.resolve(opts.workspaceRoot) : undefined;
    this.convIds = opts?.convIds;
  }

  /** 每次最多删多少个（默认 5000，夹在 [1, 50000]）——分批删，防一条请求拖几十秒。 */
  static normalizeMaxFiles(v: unknown): number {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return MAX_DELETE_DEFAULT;
    return Math.max(1, Math.min(MAX_DELETE_CAP, Math.floor(n)));
  }

  /** 把任意天数输入夹紧到安全范围（默认 7，下限 1 防误删当天文件）。 */
  static normalizeDays(v: unknown): number {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return DEFAULT_DAYS;
    return Math.max(MIN_DAYS, Math.min(MAX_DAYS, Math.floor(n)));
  }

  /** root 的"带分隔符前缀"，用于严格的前缀包含校验（防 files-evil 这类同前缀越界）。 */
  private get rootPrefix(): string {
    return this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
  }

  /**
   * 把一个绝对路径判定为"是否安全地落在 files 白名单根内、且非黑名单文件"。
   * 这是删除前的**最终闸门**：resolve 后必须以 rootPrefix 开头（挡 ../ 穿越、绝对路径逃逸、
   * 符号链接父路径逃逸），且 basename 不在黑名单。任何一项不满足 → 拒绝（返回 false）。
   */
  private isSafeTarget(abs: string): boolean {
    const resolved = path.resolve(abs);
    // 必须严格在根内部（根目录本身不是"待删文件"，故用带分隔符前缀，且排除等于根）。
    if (resolved === this.root) return false;
    if (!resolved.startsWith(this.rootPrefix)) return false;
    if (isBlacklisted(path.basename(resolved))) return false;
    return true;
  }

  /** 相对 files 根的脱敏相对路径（统一 / 分隔），对外只给这个、不泄露绝对盘符。 */
  private relOf(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  /** 取顶层桶名（相对路径的第一段＝用户专属目录）；无则归 '(根)'。 */
  private bucketOf(rel: string): string {
    const seg = rel.split('/')[0];
    return seg || '(根)';
  }

  /** 特殊桶：永远不算「无主」——default/admin 是管理员主桶（含历史遗留形态），'(根)' 是散件，点开头的目录是系统缓存。 */
  private static readonly SPECIAL_BUCKETS = new Set(['(根)', 'default', 'admin']);

  /** 该桶是否「无主」（已删除账号的残留目录）：传了在册名单才判定（未传＝能力关闭，恒 false）。 */
  private isOrphanBucket(bucket: string, live?: Set<string>): boolean {
    if (!live) return false;
    if (CleanupStore.SPECIAL_BUCKETS.has(bucket)) return false;
    if (bucket.startsWith('.')) return false; // .preview-cache 等系统缓存目录不是用户桶
    return !live.has(bucket);
  }

  /**
   * ★引用护栏的清单构建（T132）：把「还有人在用」的媒体 URL 全集折成 files 根下的相对路径集合
   * （与 relOf 同一形态、`/` 分隔）。
   * 只读扫描失败时如实标 off；真删要求完整清单，任何失败都在扫描候选前停止。
   */
  private buildRefSet(required = false): Set<string> | null {
    if (!this.refUrls) {
      if (required) throw new CleanupSafetyError('引用清单未配置，已停止清理，未删除任何文件');
      return null;
    }
    try {
      const s = new Set<string>();
      for (const u of this.refUrls()) {
        const key = mediaReferenceKey(String(u || ''));
        if (key) s.add(key);
      }
      return s;
    } catch (e) {
      if (required) throw new CleanupSafetyError('引用数据不可完整读取，已停止清理，未删除任何文件', { cause: e });
      log.warn('引用清单构建失败，只读扫描标记为保护未生效：' + (e as Error).message);
      return null;
    }
  }

  /**
   * 递归遍历 files 根，把每个**可清理单元**（主文件 + 跟着它一起删的旁车）交给 visit。
   * 安全：
   *   - 用 withFileTypes，**绝不跟随符号链接当目录递归**（isDirectory 对软链为 false，软链按"文件项"看待，
   *     而其 resolve 后路径仍会被 isSafeTarget 校验，越界即拒）。
   *   - 每进一层都再次确认仍在根内（双保险）。
   *   - 命中黑名单文件直接跳过、连统计都不计入"可删"，但计入总占用（让管理员看到真实磁盘量）。
   * T132 起：每文件恰好 1 次 bigint stat（拿 dev:ino 做同字节去重、拿 nlink 判「删了到底释不释放」），
   *   旁车折进主文件、`.content` 只计不删。
   */
  private walk(visit: (file: WalkUnit) => void): void {
    if (!fs.existsSync(this.root)) return;
    let count = 0;
    const stack: string[] = [this.root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // 单目录不可读，跳过不致命
      }
      // `.content` 是同内容去重的内容库（一份字节的家）：**照走遍历、照计字节**（不然孤儿副本占的盘
      // 在面板上彻底看不见、管理员再也查不出这块占用），只是永不列入「过期可删」——由 sweep 回收。
      const inContentLib = path.basename(dir) === '.content';
      const plain: string[] = [];
      for (const ent of entries) {
        const abs = path.join(dir, ent.name);
        // 双保险：拼出来的路径必须仍在根内（理论上必然，防御未知边角）。
        if (abs !== this.root && !path.resolve(abs).startsWith(this.rootPrefix)) continue;
        if (ent.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!ent.isFile()) continue; // 软链/管道/设备等一律不当作可清理文件
        plain.push(ent.name);
      }
      // 第一遍：每个文件恰好 stat 一次。**必须 bigint**——Windows 上普通 stat 的 ino 是有损 Number
      // （本机实测 155092712169803330 vs 真值 …337），拿它当键会把不同文件并成一份、总占用少报。
      const stats = new Map<string, fs.BigIntStats>();
      for (const name of plain) {
        if (count >= MAX_WALK) {
          log.warn(`扫描达到上限 ${MAX_WALK} 文件，提前停止（目录异常庞大）`);
          return;
        }
        try {
          const st = fs.statSync(path.join(dir, name), { bigint: true });
          if (!st.isFile()) continue;
          stats.set(name, st);
          count++;
        } catch {
          /* 读不到（已删/权限）→ 跳过 */
        }
      }
      // 第二遍：旁车折进主文件（它们是跟着主文件一起删的，不该独立成项）。
      for (const [name, st] of stats) {
        // ★主文件已不在的**孤儿旁车**不折叠、恢复成独立可删项——那才是真垃圾（旁车若只跳过不删，就永远清不掉了）。
        if (sidecarOwnerOf(name, (b) => stats.has(b))) continue;
        const abs = path.join(dir, name);
        const selfBytes = Number(st.size);
        let sidecarBytes = 0;
        const sidecars: string[] = [];
        let sideBornMs = 0;
        for (const suf of SIDECAR_SUFFIXES) {
          const sc = stats.get(name + suf);
          if (!sc) continue;
          sidecars.push(abs + suf);
          sidecarBytes += Number(sc.size);
          if (suf === BORN_SIDECAR_SUFFIX) sideBornMs = Number(sc.mtimeMs);
        }
        visit({
          abs,
          selfBytes,
          sidecarBytes,
          bytes: selfBytes + sidecarBytes,
          bornMs: bornAtFrom(Number(st.mtimeMs), sideBornMs),
          blacklisted: isBlacklisted(name),
          inoKey: `${st.dev}:${st.ino}`,
          mtimeNs: String(st.mtimeNs),
          nlink: Number(st.nlink),
          inContentLib,
          sidecars,
        });
      }
    }
  }

  /**
   * 只读统计观察根下所有 `_context_archive` 目录的文件数/字节/最老天数（T113 上下文归档）。
   * **刻意与 walk() 分家**：walk 是 clean() 的遍历源，这里另起一条只读路径——
   * 观察根永远进不了删除逻辑，「唯一白名单根」这条安全红线一个字没松。
   */
  private walkObserve(): { files: number; bytes: number; oldestAgeDays: number } | undefined {
    const base = this.observeRoot;
    if (!base || !fs.existsSync(base)) return undefined;
    let files = 0;
    let bytes = 0;
    let oldestMs = Date.now();
    let count = 0;
    const stack: Array<{ dir: string; inArchive: boolean }> = [{ dir: base, inArchive: false }];
    while (stack.length) {
      const { dir, inArchive } = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (count >= MAX_WALK) return { files, bytes, oldestAgeDays: Math.floor((Date.now() - oldestMs) / 86400000) };
        const abs = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          stack.push({ dir: abs, inArchive: inArchive || ent.name === '_context_archive' });
          continue;
        }
        if (!inArchive || !ent.isFile()) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        count++;
        files++;
        bytes += st.size;
        if (st.mtimeMs < oldestMs) oldestMs = st.mtimeMs;
      }
    }
    return { files, bytes, oldestAgeDays: files ? Math.floor((Date.now() - oldestMs) / 86400000) : 0 };
  }

  /** 只读统计「已删对话残留的引擎工作区」：只认 conv-<uuid> 目录，且 uuid 不在现存对话里。 */
  private walkOrphanWorkspaces(): OrphanWorkspaces {
    const root = this.workspaceRoot;
    const ids = this.convIds;
    if (!root || !ids || !fs.existsSync(root)) return { dirs: 0, bytes: 0, oldestDays: -1 };
    let known: Set<string>;
    try {
      known = new Set(ids());
    } catch {
      return { dirs: 0, bytes: 0, oldestDays: -1 }; // 拿不到在册对话 → 一律不判（宁可不报也不误报）
    }
    let dirs = 0;
    let bytes = 0;
    let oldestMs = Date.now();
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return { dirs: 0, bytes: 0, oldestDays: -1 };
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const m = /^conv-([0-9a-f-]{36})$/i.exec(ent.name);
      if (!m || known.has(m[1])) continue;
      const abs = path.join(root, ent.name);
      let st: fs.Stats;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      const size = this.walkObservedDir(abs);
      dirs++;
      bytes += size.bytes;
      if (st.mtimeMs < oldestMs) oldestMs = st.mtimeMs;
    }
    return { dirs, bytes, oldestDays: dirs ? Math.floor((Date.now() - oldestMs) / 86400000) : -1 };
  }

  /** 只读统计一个观察目录（字节数、文件数、最老文件年龄）。绝不递归到目录符号链接之外、也不进任何删除路径。 */
  private walkObservedDir(dir: string): Omit<ObservedDir, 'name'> {
    let files = 0;
    let bytes = 0;
    let oldestMs = Date.now();
    let count = 0;
    const stack: string[] = [dir];
    while (stack.length) {
      const cur = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (count >= MAX_WALK) break;
        const abs = path.join(cur, ent.name);
        if (ent.isDirectory()) { stack.push(abs); continue; }
        if (!ent.isFile()) continue;
        try {
          const st = fs.statSync(abs);
          count++; files++; bytes += st.size;
          if (st.mtimeMs < oldestMs) oldestMs = st.mtimeMs;
        } catch {
          continue;
        }
      }
    }
    return { files, bytes, oldestDays: files ? Math.floor((Date.now() - oldestMs) / 86400000) : -1 };
  }

  /**
   * 扫描的**工作线程**版（2026-10-18）：四万多个文件的 stat 约 7 秒，跑主线程会把后端冻住 7 秒。
   * 这里把「扫描要用的入参」打包交给线程，线程里 new 一个同样的 store 跑同一个 scan()——同一份实现，绝不另写一份。
   * 线程起不来就抛，由调用方回落主线程；删除永远留在主线程（破坏性动作不走后台）。
   */
  async scanOffThread(olderThanDaysRaw: unknown, liveBuckets?: string[]): Promise<ScanResult> {
    const { Worker } = await import('node:worker_threads');
    const isTs = import.meta.url.endsWith('.ts');
    let conversationRoot: string | undefined;
    const refUrls = this.refUrls ? [...this.refUrls(root => { conversationRoot = root; })] : [];
    const convIds = this.convIds ? [...this.convIds()] : [];
    const launch = prepareTsWorker(new URL(isTs ? './scan-worker.ts' : './scan-worker.js', import.meta.url), isTs);
    let worker: InstanceType<typeof Worker>;
    try {
      worker = new Worker(launch.url, {
        workerData: {
          filesRoot: this.root,
          olderThanDays: olderThanDaysRaw,
          liveBuckets,
          observeRoot: this.observeRoot,
          observeDirs: this.observeDirs,
          workspaceRoot: this.workspaceRoot,
          convIds,
          conversationRoot,
          refUrls,
          sweepContent: false,
        },
        ...(isTs ? { execArgv: [] } : {}),
      });
    } catch (error) {
      launch.cleanup();
      throw error;
    }
    worker.once('exit', launch.cleanup);
    worker.unref();
    return await new Promise<ScanResult>((resolve, reject) => {
      worker.once('message', (m: { ok: boolean; result?: ScanResult; error?: string }) => {
        void worker.terminate();
        if (m.ok && m.result) resolve(m.result);
        else reject(new Error(m.error || '扫描线程返回错误'));
      });
      worker.once('error', (e) => { void worker.terminate(); reject(e); });
      worker.once('exit', (code) => { if (code !== 0) reject(new Error(`扫描线程退出码 ${code}`)); });
    });
  }

  /**
   * 扫描（只读、绝不删）：统计总占用、各用户桶占用、无主桶识别、过期文件清单。
   * @param olderThanRaw 过期阈值天数（夹紧到 [1,3650]，默认 7）。
   * @param liveBuckets 在册账号的 profileDir 名单（路由层从 AccountStore 取）；未传 → 无主识别关闭（orphans 恒空）。
   */
  scan(olderThanRaw?: unknown, liveBuckets?: string[]): ScanResult {
    const tScan0 = Date.now();
    const olderThanDays = CleanupStore.normalizeDays(olderThanRaw ?? DEFAULT_DAYS);
    const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
    const live = liveBuckets ? new Set(liveBuckets.filter(Boolean)) : undefined;

    let totalFiles = 0;
    let totalBytes = 0;
    let namesBytes = 0;
    let expiredCount = 0;
    let orphanContentFiles = 0;
    let orphanContentBytes = 0;
    let referencedCount = 0;
    let referencedBytes = 0;
    const byUser = new Map<string, UserUsage>();
    const expired: ExpiredItem[] = [];
    const referenced: ExpiredItem[] = [];
    const refs = this.buildRefSet(); // null＝本次不做引用保护（未注入 / 读不出），行为与升级前一致
    const seenIno = new Set<string>();
    /** inode → 这份字节有几个名字、其中几个过期、body 多大、链接数——用来算「真删到底能释放多少」。 */
    const groups = new Map<string, { self: number; names: number; expiredNames: number; sideFreed: number; nlink: number }>();

    this.walk(({ abs, selfBytes, sidecarBytes, bytes, bornMs, blacklisted, inoKey, nlink, inContentLib, sidecars }) => {
      const rel = this.relOf(abs);
      const bucket = this.bucketOf(rel);
      const firstOfIno = !seenIno.has(inoKey);
      if (firstOfIno) seenIno.add(inoKey);
      // 同一份字节只计一次（硬链接去重后的真实占盘）；旁车各自独占 inode，一律照计。
      const realBytes = (firstOfIno ? selfBytes : 0) + sidecarBytes;
      namesBytes += bytes;
      // 「文件总数」按**名字个数**报（主文件 + 它的旁车），与升级前逐字相同——绝不因为折叠展示就少报文件。
      const nameCount = 1 + sidecars.length;
      totalFiles += nameCount;
      totalBytes += realBytes;
      const u = byUser.get(bucket) ?? { bucket, files: 0, bytes: 0 };
      u.files += nameCount;
      u.bytes += realBytes;
      byUser.set(bucket, u);
      if (inContentLib) {
        // 内容库原件：字节照计（不然孤儿副本占的盘在面板上彻底看不见），但**永不**列入可删清单。
        if (nlink <= 1) {
          orphanContentFiles++;
          orphanContentBytes += selfBytes;
        }
        return;
      }
      const g = groups.get(inoKey) ?? { self: selfBytes, names: 0, expiredNames: 0, sideFreed: 0, nlink };
      if (!groups.has(inoKey)) groups.set(inoKey, g);
      g.names++; // 黑名单名字也算「撑着这份字节的名字」——它永远不删，那这份字节就永远释放不了
      // 黑名单文件计入总量但**永不**列入"过期可删"，避免管理员误以为可清理。
      if (blacklisted) return;
      if (bornMs < cutoff) {
        const ageDays = Math.floor((Date.now() - bornMs) / (24 * 60 * 60 * 1000));
        if (refs && refs.has(mediaPathKey(rel))) {
          // ★引用护栏：还挂在对话 / 产出记录 / 补发队列 / 通道记录 / 整理成品里的文件默认不删——
          //   删了它，那条对话里的图、那份成品的下载链接就当场变死链。
          referencedCount++;
          referencedBytes += bytes;
          if (referenced.length < MAX_LIST) referenced.push({ path: rel, bytes, ageDays });
          return;
        }
        g.expiredNames++;
        g.sideFreed += sidecarBytes;
        expiredCount++;
        if (expired.length < MAX_LIST) expired.push({ path: rel, bytes, ageDays });
      }
    });
    const tWalkMs = Date.now() - tScan0;

    // 真删可释放＝①每个过期名字的旁车字节（独占 inode，删了就释放）＋②「所有名字都过期」的那份共享字节
    //   （只要还有一个名字留着，这份字节就一个都腾不出来——绝不谎报）。
    let expiredBytes = 0;
    for (const g of groups.values()) {
      expiredBytes += g.sideFreed;
      if (g.names > 0 && g.expiredNames === g.names) expiredBytes += g.self;
    }

    const users = [...byUser.values()].sort((a, b) => b.bytes - a.bytes);
    expired.sort((a, b) => b.bytes - a.bytes);
    referenced.sort((a, b) => b.bytes - a.bytes);
    const orphans = users.filter((u) => this.isOrphanBucket(u.bucket, live));
    const archives = this.walkObserve(); // 只读观察：上下文归档只报数、绝不进 expired/删除路径

    // 2026-10-19（审查 P1-1）：把「时间花在哪」如实交出去——管理员的 10 秒到底花在遍历还是观察目录，
    //   一眼能看出来；只加字段，不改任何判定与返回结构。
    const tObs0 = Date.now();
    const observed = this.observeDirs.map((d) => ({ name: d.name, ...this.walkObservedDir(d.dir) }));
    const tOrph0 = Date.now();
    const orphanWorkspaces = this.walkOrphanWorkspaces();
    const timings: ScanTimings = { walkMs: tWalkMs, observedMs: tOrph0 - tObs0, orphansMs: Date.now() - tOrph0, totalMs: Date.now() - tScan0 };
    return {
      totalFiles,
      totalBytes,
      olderThanDays,
      byUser: users,
      orphans,
      expired,
      expiredCount,
      expiredBytes,
      namesBytes,
      dedupSavedBytes: Math.max(0, namesBytes - totalBytes),
      referenced: { count: referencedCount, bytes: referencedBytes, files: referenced },
      referenceCheck: refs ? 'on' : 'off',
      orphanContent: { files: orphanContentFiles, bytes: orphanContentBytes },
      ...(archives ? { contextArchives: archives } : {}),
      // 2026-10-18：只读观察目录（恢复前快照 / 改名快照这类「只增不减、又不在清理白名单里」的）——
      //   只报数，绝不出现在 expired / 删除路径里。
      observed,
      orphanWorkspaces,
      timings,
    };
  }

  /**
   * 清理（危险操作）。两种互斥的口径：
   *   - 默认（过期清理）：删除超过 olderThanDays 天的成品/上传文件；
   *   - onlyOrphans=true（无主专项·2026-08-30 用户「不能只清无主目录吗」）：**只**清无主桶（已删账号残留目录）
   *     里的文件、不论新旧，过期文件一个字节不碰（媒体库大多是老文件，绝不被卷进来）。
   *   - dryRun=true（默认）：只计算"将删哪些、释放多少"，**绝不真删**。
   *   - dryRun=false：真删，但每个待删文件删前**再过一遍最终闸门**（isSafeTarget + 仍是文件）。
   * 任何黑名单 / 越界 / 已不存在 / 非文件的项一律进 skipped、绝不删。
   *
   * T132 起再加两条：
   *   - **引用护栏**：还被对话 / 产出记录 / 补发队列 / 外部通道 / 整理成品挂着的过期文件默认保留
   *     （删了它，那条对话里的图、那份成品的下载链接当场变死链）。传 includeReferenced=true ＝
   *     候选集合与升级前**逐字节一致**——护栏只是默认档，绝不是新的能力上限。
   *   - **内容库不进删除清单**：`.content/<hash>` 是同内容去重的字节本体，删还在用的那份一个字节都腾不出来、
   *     反而毁掉去重；真正的孤儿副本由 sweepOrphanContent（启动期全库一次 + 每次真删完一次）回收。
   */
  clean(
    opts: { olderThanDays?: unknown; dryRun?: unknown; liveBuckets?: string[]; onlyOrphans?: unknown; includeReferenced?: unknown; maxFiles?: unknown; previewId?: unknown } = {},
  ): CleanResult {
    const olderThanDays = CleanupStore.normalizeDays(opts.olderThanDays ?? DEFAULT_DAYS);
    // 2026-10-18：一次最多删多少个。70GB / 2.8 万个文件那种规模，一条请求里全删完可能跑几十秒甚至被反代掐断；
    //   分批删、把「还剩多少」如实回给面板，让管理员自己决定要不要接着点——能力不减（想一次删完就把上限调大）。
    const maxFiles = CleanupStore.normalizeMaxFiles(opts.maxFiles);
    // dryRun 默认 true：只有显式传 false（布尔 false 或字符串 'false'）才真删。
    const dryRun = !(opts.dryRun === false || opts.dryRun === 'false');
    // 无主专项：必须显式传 true 且带了在册名单才生效——缺省绝不碰无主桶。
    const live = opts.liveBuckets ? new Set(opts.liveBuckets.filter(Boolean)) : undefined;
    const onlyOrphans = (opts.onlyOrphans === true || opts.onlyOrphans === 'true') && !!live;
    if (!dryRun && (opts.onlyOrphans === true || opts.onlyOrphans === 'true') && !live) {
      throw new CleanupSafetyError('活跃文件桶名录不可用，已停止清理，未删除任何文件');
    }
    const cutoff = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
    const includeReferenced = opts.includeReferenced === true || opts.includeReferenced === 'true';
    const refs = includeReferenced ? null : this.buildRefSet(!dryRun);

    const deleted: CleanItem[] = [];
    const skipped: CleanItem[] = [];
    let refSkipCount = 0;
    let refSkipBytes = 0;

    // 先收集候选（默认口径=过期且非黑名单；无主专项=无主桶内文件不论新旧），再逐个删——分离清晰、便于审计。
    const candidates: {
      abs: string;
      bytes: number;
      selfBytes: number;
      sidecarBytes: number;
      ageDays: number;
      orphan: boolean;
      sidecars: string[];
      inoKey: string;
      mtimeNs: string;
      bornMs: number;
    }[] = [];
    /** inode → 这份字节被几个名字撑着、body 多大、链接数（算「真删到底能腾出多少」）。 */
    const groups = new Map<string, { self: number; names: number; nlink: number }>();
    this.walk(({ abs, selfBytes, sidecarBytes, bytes, bornMs, blacklisted, inoKey, mtimeNs, nlink, inContentLib, sidecars }) => {
      if (inContentLib) return; // ★内容库原件永不进删除清单（由 sweepOrphanContent 按 nlink===1 回收）
      const rel = this.relOf(abs);
      const g = groups.get(inoKey) ?? { self: selfBytes, names: 0, nlink };
      if (!groups.has(inoKey)) groups.set(inoKey, g);
      g.names++;
      const orphan = onlyOrphans ? this.isOrphanBucket(this.bucketOf(rel), live) : false;
      if (blacklisted) {
        // 黑名单即便过期/即便在无主桶也绝不删，记一条 skipped 以示透明。
        if ((onlyOrphans && orphan) || (!onlyOrphans && bornMs < cutoff)) {
          skipped.push({ path: rel, bytes, reason: '敏感文件（黑名单保护）' });
        }
        return;
      }
      if (onlyOrphans) {
        if (!orphan) return; // 无主专项：非无主桶一律不动（在册用户的过期文件也不碰）
      } else if (bornMs >= cutoff) return; // 过期口径：未过期不动（按出生时刻，去重 link 出来的新名字不算老货）
      if (refs && refs.has(mediaPathKey(rel))) {
        // ★引用护栏：还被对话 / 产出记录 / 补发队列 / 通道记录 / 整理成品挂着的文件默认保留。
        refSkipCount++;
        refSkipBytes += bytes;
        if (skipped.length < MAX_LIST) skipped.push({ path: rel, bytes, reason: '仍被对话 / 产出记录引用（未勾选「连同被引用的一起删」）' });
        return;
      }
      const ageDays = Math.floor((Date.now() - bornMs) / (24 * 60 * 60 * 1000));
      candidates.push({ abs, bytes, selfBytes, sidecarBytes, ageDays, orphan, sidecars, inoKey, mtimeNs, bornMs });
    });

    // 先核对整批，再开始删除。旧 API 调用方仍可不传；管理界面在预览后回传摘要。
    const signature = createHash('sha256');
    signature.update(JSON.stringify([olderThanDays, onlyOrphans, includeReferenced, maxFiles]));
    for (const c of candidates) {
      signature.update(JSON.stringify([c.abs, c.inoKey, c.mtimeNs, c.bornMs, c.bytes, c.sidecars]));
    }
    const previewId = signature.digest('hex');
    if (!dryRun && opts.previewId !== undefined && opts.previewId !== previewId) {
      throw new CleanupPreviewChangedError();
    }

    /** 真正进了「已删（dryRun 时＝将删）」清单的候选——释放字节只按它们算，安全闸拦下/删失败的一律不算。 */
    const done: typeof candidates = [];
    let freedNamesBytes = 0;
    // 分批：真删时最多处理 maxFiles 个（dryRun 预览不截断——预览就是要看全貌）。
    const budget = dryRun ? candidates.length : maxFiles;
    let touched = 0;
    for (const c of candidates) {
      if (touched >= budget) break;
      touched++;
      const rel = this.relOf(c.abs);
      // —— 最终安全闸门：删前再校验 resolve 后仍在白名单根内、非黑名单 ——
      if (!this.isSafeTarget(c.abs)) {
        skipped.push({ path: rel, bytes: c.bytes, reason: '安全校验未过（越界/黑名单），已拒删' });
        continue;
      }
      if (dryRun) {
        deleted.push({ path: rel, bytes: c.bytes, ageDays: c.ageDays });
        freedNamesBytes += c.bytes;
        done.push(c);
        continue;
      }
      // 真删前再确认仍是存在的普通文件（防 TOCTOU：扫描后被改成目录/软链）。
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(c.abs, { bigint: true });
      } catch {
        skipped.push({ path: rel, bytes: c.bytes, reason: '文件已不存在' });
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ path: rel, bytes: c.bytes, reason: '已非普通文件，拒删' });
        continue;
      }
      if ([st.dev, st.ino].join(':') !== c.inoKey || String(st.mtimeNs) !== c.mtimeNs || Number(st.size) !== c.selfBytes) {
        skipped.push({ path: rel, bytes: c.bytes, reason: '文件在扫描后发生变化，已保留' });
        continue;
      }
      try {
        fs.unlinkSync(c.abs);
        // 旁车（显示名 / 真源大纲 / 出生戳）随主文件一起清，绝不留一地孤儿旁车。
        for (const sc of c.sidecars) {
          try {
            fs.unlinkSync(sc);
          } catch {
            /* 旁车已不在 → 忽略 */
          }
        }
        deleted.push({ path: rel, bytes: c.bytes, ageDays: c.ageDays });
        freedNamesBytes += c.bytes;
        done.push(c);
      } catch (e) {
        skipped.push({ path: rel, bytes: c.bytes, reason: '删除失败：' + (e as Error).message });
      }
    }

    // —— 真实释放（绝不谎报）——
    //   ①每个被删名字的旁车字节：旁车各自独占 inode，删了就是实打实腾出来。
    //   ②共享的那份 body：只有「撑着它的名字全删光」才算腾出——留一个名字就一个字节都没释放。
    //     且若这份字节还有内容库副本撑着（nlink > 名字数），真正释放它的是紧随其后的 sweepOrphanContent，
    //     那部分记进 contentReclaimed、这里绝不重复计；dryRun 是「真跑一遍能腾多少」的预测，故照算上。
    const doomedNow = new Map<string, number>();
    for (const c of done) doomedNow.set(c.inoKey, (doomedNow.get(c.inoKey) ?? 0) + 1);
    let freedBytes = 0;
    const bodyCounted = new Set<string>();
    for (const c of done) {
      freedBytes += c.sidecarBytes;
      const g = groups.get(c.inoKey);
      if (!g || g.names <= 0 || (doomedNow.get(c.inoKey) ?? 0) !== g.names) continue;
      if (bodyCounted.has(c.inoKey)) continue;
      bodyCounted.add(c.inoKey);
      if (dryRun || g.nlink <= g.names) freedBytes += g.self;
    }

    // 真删完把内容库里「再没名字引用」的副本回收掉——否则 freedBytes 报的空间根本没释放（谎报）。
    let contentReclaimed = { files: 0, bytes: 0 };
    if (!dryRun && deleted.length && this.sweepContent) {
      try {
        contentReclaimed = this.sweepContent();
      } catch {
        /* 回收失败不影响本次清理结果（下次启动/下次清理再回收） */
      }
      freedBytes += contentReclaimed.bytes;
    }

    if (!dryRun && deleted.length) {
      const orphanN = candidates.filter((c) => c.orphan).length;
      log.info(
        `管理员清理：删除 ${deleted.length} 个文件（${onlyOrphans ? `无主桶专项·${orphanN} 个` : `过期阈值 ${olderThanDays} 天`}），` +
          `释放 ${freedBytes} 字节（名字合计 ${freedNamesBytes}·回收内容库副本 ${contentReclaimed.files} 份）` +
          (refSkipCount ? `，另有 ${refSkipCount} 个因仍被引用而保留` : ''),
      );
    }

    return {
      dryRun,
      ...(dryRun ? { previewId } : {}),
      olderThanDays,
      deleted,
      deletedCount: dryRun ? 0 : deleted.length,
      freedBytes,
      freedNamesBytes,
      skipped,
      referencedSkipped: { count: refSkipCount, bytes: refSkipBytes },
      contentReclaimed,
      // 分批口径：还剩多少个候选没处理（真删到上限时 >0，面板据此提示「再点一次继续」）。
      remaining: dryRun ? 0 : Math.max(0, candidates.length - touched),
      maxFiles,
    };
  }
}
