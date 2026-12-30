/**
 * T96 · 每日自动备份 + 轮转 + 超期提醒（2026-09-05）。
 *
 * 用户的痛点：数据全在一块盘上、备份全靠人记得点一下。本模块把它变成「到点自己备、旧的自己转、
 * 太久没备份主动喊人」。
 *
 * 三条铁律（都在下面逐处落成代码，不是口号）：
 *  · **打包绝不占主线程**：几百 MB 的数据根同步打包会把事件循环焊住十几秒——对话/长连接/健康探针全卡，
 *    还会被 T97 的事件循环看门狗当成卡死收走。所以打包放工作线程（admin/backup-worker.ts）；
 *    工作线程起不来就地回落主线程（能力一条不减，只是那一次会卡，日志如实说），并在整个备份期间
 *    往 T97 的在途账上记一笔（inflight），看门狗与优雅关停都据此知道「这会儿有活在跑」。
 *  · **只删自己的，护栏硬到宁可不删**（2026-09-10 改写：此前这里写「轮转是本模块唯一的删除动作」，与代码不符）。
 *    本模块会删（或换掉）的东西一共九类，一类不多（2026-09-11 补齐⑦⑧⑨，并在②里写明本轮自己的占位与成功路径上的临时名）：
 *      ① 轮转：只删**本实例**的自动包与代码快照——名字带本实例标识 + 记在本实例台账里 + 盘上字节数与台账一致，
 *         三条缺一不删；至少留 1 份、最新那份任何情况都不删，而且**本轮新包必须打完并通过中央目录校验**才准动任何旧包；
 *      ② **本轮自己的临时件**：失败时删掉它，以及本轮自己刚建、没换成功的 0 字节占位（别人的正式名一个不碰）；
 *         成功时也会动它——硬链接认领正式名之后摘掉临时名（数据仍在正式名下，只少了一个名字），
 *         或把它换到本轮自己刚建的 0 字节占位上（换掉的只是那个占位）；
 *      ③ 本实例超过 15 分钟没人动的临时件残骸（别的实例的一个不碰）；
 *      ④ 旧格式代码快照残骸 repo-日期.bundle.lock / .tmp-*（超过 15 分钟；2026-09-10 核实里面的提交仓库里全有）；
 *      ⑤ 同一实例同一天再跑、工作区已干净时，本实例当天那份「未提交.patch」（与此前同实例的语义一致，只删得到本实例台账为证的那份）；
 *      ⑥ 校验目录可写时自己建的探针文件；
 *      ⑦ 同一实例同一天再打代码快照：新的一份换掉**本实例台账为证**的当天那份（快照 / 补丁 / 清单；「一天一份」按实例算，
 *         拿不出台账为证的一律不换、新的顺延 -2）；
 *      ⑧ 本轮要写的临时名若已经在了（只可能是本进程同一毫秒上一轮删不掉留下的），先把这个名字摘掉再写——
 *         摘名字不动数据：它若是已落位正式件的另一个名字，正式件毫发无伤；
 *      ⑨ 数据根里的身份文件 backup-identity.json：坏了、或不是本模块写的样子时，**原件留证（.corrupt-*）真落了盘**才换成新随机数，
 *         留证不成就本轮不打包、原样不动（见 ensureBackupIdentity）。
 *    手动包、改过名的包、旧格式的自动包、别的实例打的包——一律不删，列表里照常显示、照常能恢复能修复。
 *  · **绝不用「跳过」把红徽章洗白**：`lastAt`（最近一次判定）与 `lastPackedAt`（最近一次真落包）分开记，
 *    超期一律按后者算。
 *
 * 「这份包是谁打的」怎么认（2026-09-10：测试实例按「只留 4 份」把真实例的备份轮转掉之后补的）：
 *  · 本实例标识＝sha256(机器名 ‖ 数据根身份键 ‖ 数据根里一次性的随机数) 的前 12 位，写进每个新文件名。
 *    数据根拷一份、同一路径重装、换台机器，都算新实例；把自己的包恢复回原处，随机数跟着回来，还是原来那个实例。
 *  · 台账放在备份目录里（.OwlAgent备份台账-<标识>.json），只由本实例写；它描述的就是那个目录，不进包、恢复也不回滚它。
 *  · 数据根在系统临时目录里的（测试、门禁、打包验证起的都是这种），默认备份落在它自己的临时目录、默认不打代码快照，
 *    绝不落到本机共用的那个备份目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { PROGRAM_ROOT } from '../config/paths.js';
import { readJsonSafe, writeJsonAtomic, renameWithRetry, retryBusySync, DataCorruptionError } from '../core/safe-store.js';
import { localPathProblem } from '../core/drive-fallback.js';
import { checkWrite } from '../core/path-guard.js';
import { platformHints } from '../core/platform/hints.js';
import { machineId } from '../core/platform/machine-id.js';
import { collectFiles, zipFileListToChunks, readZipEocdFromFile, isLegacyBrokenZip, repairZipEocdSize, type ZipFileInput } from '../core/zip.js';
import { flushAllConversations } from '../chat/conversations.js';
import { enterInflight } from '../runtime/inflight.js';
import { prepareTsWorker, prepareTsWorkerAsync } from '../runtime/ts-worker.js';
import { markMainThreadBusy } from '../runtime/loop-watchdog.js';
import { createLogger } from '../core/logger.js';
import { sampleDisk } from '../core/disk-monitor.js'; // T133：磁盘余量采样唯一真源（探不到照打，行为与原来一字不差）
import { activeVault } from '../core/vault.js'; // 备份口令（2026-09-16）：只取本机主钥的校验值判断封存件是否有效（不经手主钥本身）
import { keyProtectionState, filterBackupRels, type KeyProtection } from './backup-key.js';

const log = createLogger('backup');

// —— 设置与状态 ——

export interface BackupSettings {
  /** 到点自动备份的总开关。 */
  enabled: boolean;
  /** 每天几点（0-23）。 */
  hour: number;
  /** 几分（0-59）——默认错开整点，别跟一堆整点任务撞在一起。 */
  minute: number;
  /** 备份包落到哪个目录（可以是另一块盘/网络盘——绝不锁在数据根里）。 */
  targetDir: string;
  /** 自动包保留几份（≥1 是硬下限）。 */
  keep: number;
  /** 多少天没备份算「超期」，界面红徽章 + 主动提醒。 */
  overdueDays: number;
  /** 即使清单没变，超过这么多天也强制真打一份（防「哈希相同」把备份永久冻住）。 */
  forceEveryDays: number;
  /** 同轮再落一份代码仓库快照（无 .git 自动跳过）。 */
  repoBundle: boolean;
  /**
   * 唯一备份（用户 2026-09-19）：每次备份只留最新一份——新包写好、校验过之后才删旧的（本实例台账为证的那几份），
   * 中途失败旧包一份不动，任何时刻都不会一份备份都没有。开着时轮转按 1 份算、「保留 N 份」原值留着，关掉即恢复。
   */
  single: boolean;
}

export interface BackupState {
  /** 最近一次「到点判定并处理完」的时刻（含跳过）。 */
  lastAt: number;
  /** 最近一次**真落包**的时刻——超期徽章只按它算。 */
  lastPackedAt: number;
  lastFile: string;
  lastBytes: number;
  lastFileCount: number;
  /** 空串＝上轮成功。 */
  lastError: string;
  /** 清单哈希（相对路径+大小+修改时间）。 */
  lastHash: string;
  /** 「只在新发作时推一条」的去重键。 */
  lastNotifiedKey: string;
  /** 'YYYY-MM-DD'，判「今日已跑」。 */
  lastRunDay: string;
  /** 本机第一次看到这套备份看护的时刻——「从来没备份过」的提醒从它起算，刚装好就先喊一嗓子纯属打扰。 */
  firstSeenAt: number;
  /**
   * 定时那一轮卡在身份文件这一步时的当天再试（2026-09-11）：哪一天的（'YYYY-MM-DD'）、当天已约了几次、下一次不早于何时。
   * 只按天算——换了一天就作废，照常到点。
   */
  idRetryDay: string;
  idRetries: number;
  idRetryAt: number;
  /**
   * 用户在界面上亲手删掉的备份文件（删除按钮 / 打开唯一备份时清旧包·2026-09-19）：名字 + 所在目录的身份键（canonKey）+ 时刻，只留最近 200 笔。
   * 给真备份目录绊线认「这是主人亲手删的」用（它此前只认「一轮备份里轮转并划账」）；产品自己不靠它做任何判断。
   */
  userDeleted: UserDeletedEntry[];
}

export interface UserDeletedEntry {
  name: string;
  dirKey: string;
  at: number;
}

/**
 * 路径的「身份键」：同一个目录不管怎么写（尾部斜杠、大小写、8.3 短名、目录联接）都得到同一串。
 *  · 走 fs.realpathSync.native（联接、8.3 短名、大小写都交给系统解析）；路径还不存在，就解析最近一个存在的祖先、再接上余下几段；
 *  · 去掉尾部分隔符（盘符根 C:\ 保留原样）；Windows 上整串小写。
 * 刻意不复用 core/path-guard 的 canonicalize：那是安全闸，走的是 JS 版 realpath（不解析 8.3 与大小写），不许为这里去改它。
 * 台账里的 rootKey 就是这把尺子量出来的；绊线脚本（scripts/real-backup-tripwire.mjs）拿同一算法比对「真数据根」，两边必须一致。
 */
export function canonKey(p: string): string {
  if (!p) return '';
  const out = realResolve(p);
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

/**
 * 路径的真实位置（大小写照盘上原样）：canonKey 除「整串小写」以外的那一整段，一次性数据根的默认目标目录也用它（同一逻辑只留一处）。
 */
function realResolve(p: string): string {
  let head = path.resolve(p);
  const rest: string[] = [];
  let real = head;
  for (;;) {
    try {
      real = fs.realpathSync.native(head);
      break;
    } catch {
      const up = path.dirname(head);
      if (up === head) {
        real = head; // 连根都解析不了：原样用，绝不因此抛
        break;
      }
      rest.unshift(path.basename(head));
      head = up;
    }
  }
  let out = rest.length ? path.join(real, ...rest) : real;
  const root = path.parse(out).root;
  while (out.length > root.length && (out.endsWith(path.sep) || out.endsWith('/'))) out = out.slice(0, -1);
  return out;
}

/** 身份键 k 是不是严格落在身份键 t 里面（t 本身不算）。 */
function keyInside(t: string, k: string): boolean {
  const rel = path.relative(t, k);
  return !!rel && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

/**
 * 这个数据根是不是「一次性的」：落在系统临时目录里（测试、门禁、打包验证起的实例全是这样建的数据根）。
 * 两种情形一律不猜、按真实例算：系统临时目录就是盘符根，或者就是用户主目录——那样判下去会把真数据根也算进来。
 */
export function isThrowawayDataRoot(appDataRoot: string): boolean {
  if (!appDataRoot) return false;
  const t = canonKey(os.tmpdir());
  if (!t || t === canonKey(path.parse(t).root) || t === canonKey(os.homedir() || '')) return false;
  return keyInside(t, canonKey(appDataRoot));
}

/**
 * 默认目标目录（D4 未定前；界面上明示这是默认位置、用户一句话就能改）。
 * 真实例：刻意放在用户主目录而不是数据根——备份跟数据放同一块盘，盘一坏两份一起没，等于没备。一个字没改。
 * 一次性数据根（2026-09-10）：落在它**自己的**临时目录里（数据根的上一级；上一级就是系统临时目录本身时，落在数据根里面），
 *   绝不落到本机共用的那个备份目录——测试实例曾在那里按「只留 4 份」把真实例的备份轮转掉。
 *   也绝不在系统临时目录下攒一个大家共用的备份目录：按归属轮转之后，死掉的实例留下的包没人收，那个目录只会越堆越大。
 *   数据根是经目录联接 / 符号链接进到临时目录里的（2026-09-11 补）：照字面算，「上一级」会落到临时目录之外，
 *   联接要是正好建在家目录下，算出来的就是本机共用的那个备份目录——所以照字面算出来不在临时目录里时，改按它的真实位置算。
 *   普通情形照字面算的本来就在临时目录里，一个字不变。
 */
export function defaultTargetDir(appDataRoot?: string): string {
  if (appDataRoot && isThrowawayDataRoot(appDataRoot)) {
    const t = canonKey(os.tmpdir());
    const besideRoot = (root: string): string => {
      const parent = path.dirname(root);
      return path.join(canonKey(parent) === t ? root : parent, 'OwlAgent备份');
    };
    const literal = besideRoot(path.resolve(appDataRoot));
    return keyInside(t, canonKey(literal)) ? literal : besideRoot(realResolve(appDataRoot));
  }
  return path.join(os.homedir() || PROGRAM_ROOT, 'OwlAgent备份');
}

// 每日自动备份**默认关闭**（用户 2026-09-19：桌面版、云端版同一处——一份包常有几十 GB，旧包越攒越占地方；
//   要用就在「设置 → 数据与备份」打开）。已经存过设置的实例照它自己存的值，一个字不改。
//   scripts/startup-check.mjs 的备份读数与此同口径（那边写死的缺省值要跟着这里改）。
const DEFAULTS: BackupSettings = {
  enabled: false,
  hour: 3,
  minute: 17,
  targetDir: '',
  keep: 4,
  overdueDays: 7,
  forceEveryDays: 7,
  repoBundle: true,
  single: false,
};

const EMPTY_STATE: BackupState = {
  lastAt: 0,
  lastPackedAt: 0,
  lastFile: '',
  lastBytes: 0,
  lastFileCount: 0,
  lastError: '',
  lastHash: '',
  lastNotifiedKey: '',
  lastRunDay: '',
  firstSeenAt: 0,
  idRetryDay: '',
  idRetries: 0,
  idRetryAt: 0,
  userDeleted: [],
};

/**
 * 定时那一轮卡在身份文件这一步（多半是安全软件 / 同步盘正占着它）时，当天自动再试几次、隔多久（2026-09-11，known-gaps 第 6 条 D1 细化）。
 * 原先一卡就把「今天」记成跑过了：当天的定时备份就此不打，要等第二天。现在隔 10 分钟再试、当天至多再试 3 次；
 * 每次最多占主线程约 1.3 秒（T93 口径的退避，读的是一个小文件）。试满了才收工、喊一声，明天照常。「立即备份」随时能点，不受影响。
 */
export const ID_RETRY_MAX = 3;
export const ID_RETRY_GAP_MS = 10 * 60_000;

export function settingsFile(appDataRoot: string): string {
  return path.join(appDataRoot, 'backup-settings.json');
}
export function stateFile(appDataRoot: string): string {
  return path.join(appDataRoot, 'backup-state.json');
}
/** 本实例身份里那个一次性随机数的落点（跟 backup-state.json 一样打进包、随恢复回来；清单哈希不算它）。 */
export function identityFile(appDataRoot: string): string {
  return path.join(appDataRoot, 'backup-identity.json');
}

/**
 * 台账读撞「被占用」最多重试 3 次（默认口径下 20→40→80ms，约 0.14s）：一轮要读好几次台账，读不出的代价只是「本轮不认领、不记账」，
 * 等久了反倒卡界面。身份文件不设这个上限，按 T93 口径（默认 6 次、约 1.26s）。
 */
const LEDGER_READ_RETRIES = 3;

/**
 * readJsonSafe，撞「被占用」就按 T93 的节奏退避重试（2026-09-11）。
 * 退避口径只有一份：safe-store 的 retryBusySync / busyBackoff（认 OWLAGENT_RENAME_RETRIES / OWLAGENT_RENAME_BASE_MS）——
 *   这里原先另写了一份，还不认那两个环境变量（核验指出，同日收归）。
 * 读不出≠没有、也≠坏了：身份文件与台账都是小文件，被安全软件扫到的那一下读会失败，文件本身好好的。
 * 重试用尽仍读不出、或撞上的不是「被占用」类错误（盘出错、坏文件的 DataCorruptionError 等，一次都不重试）就原样抛——
 * 由调用方按「读不出」处置，绝不当成「没有」。retries 不传＝T93 口径；传了取两者较小的。
 */
function readJsonBusyRetry<T>(file: string, fallback: T, retries?: number): T {
  return retryBusySync(() => readJsonSafe<T>(file, fallback), retries === undefined ? {} : { retries });
}

/**
 * 取本数据根的一次性随机数；没有就现铸一个。只在真要写备份的那条路上铸，铸一次、以后绝不改写。
 * 只有这几种情形才铸新的（本实例从此算「新实例」，此前打的包不再轮转——照样保留、列表里照样看得见。宁可多留，绝不误删）：
 *  · 文件不在；空了（readJsonSafe 已尽力留证 .empty-*——空文件里本来就没有随机数，留不成也不丢东西）；
 *  · 坏了（不是合法 JSON）——readJsonSafe 把原件留证成 .corrupt-*，**留证真落了盘才铸**；
 *  · 读得出、却不是本模块写的样子（没有合法的随机数）——先把原件原样留证成 .corrupt-*，留证不成就不铸。
 * 「无证据不重生」两条路同一个口径（2026-09-11 核验补齐）：原先「坏了」这条不管留证成没成都照铸——readJsonSafe 留证失败只是
 *   吞掉、照样抛坏文件错误，于是原件被新随机数覆盖、里面那串（兴许还认得回此前的包）就此没了。
 * **读不出不算**（2026-09-11 修）：被占用就按 T93 的节奏退避重试，仍读不出（或没权限、盘出错）就抛——本轮如实报失败、不打包，
 *   身份一个字不改。此前这里把「一时读不出」也当成「没有」：换了身份、还把好好的原件覆盖掉，本实例此前的包从此全成了
 *   没人轮转的孤儿，而且再也认不回来。
 */
export function ensureBackupIdentity(appDataRoot: string): string {
  const file = identityFile(appDataRoot);
  const NONE = {}; // 哨兵：readJsonSafe 在「文件不在 / 空文件（已留证）」时原样还回来的就是它
  let raw: unknown;
  try {
    raw = readJsonBusyRetry<unknown>(file, NONE);
  } catch (e) {
    if (!(e instanceof DataCorruptionError)) {
      throw new Error(`备份身份文件一时读不出（${(e as Error).message}）——本轮不打包；身份一个字不改，此前的包一份不动`);
    }
    if (!fs.existsSync(e.backup)) {
      // 留证不成就不铸：宁可本轮不打包，也绝不无声覆盖（与下面「不是本模块写的样子」那条同一个口径）
      throw new Error(`备份身份文件坏了，原件却留不了证（${e.backup} 没写成）——本轮不打包，身份文件原样不动`);
    }
    log.warn(`备份身份文件坏了（原件已留证：${e.backup}）——换一个新身份：此前打的包一份不删，只是不再自动轮转`);
    raw = NONE;
  }
  const nonce = raw && typeof raw === 'object' ? (raw as { nonce?: unknown }).nonce : undefined;
  if (typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce)) return nonce;
  if (raw !== NONE) {
    const evidence = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.copyFileSync(file, evidence);
    } catch (e) {
      // 留证不成就不铸：宁可本轮不打包，也绝不无声覆盖
      throw new Error(`备份身份文件不是本模块写的样子，原件却留不了证（${(e as Error).message}）——本轮不打包，身份文件原样不动`);
    }
    log.warn(`备份身份文件不是本模块写的样子（原件已留证：${evidence}）——换一个新身份：此前打的包一份不删，只是不再自动轮转`);
  }
  const minted = randomBytes(16).toString('hex');
  writeJsonAtomic(file, { v: 1, nonce: minted, createdAt: Date.now() });
  return minted;
}

/**
 * 本实例标识：sha256(机器标识 ‖ 数据根身份键 ‖ 一次性随机数) 的前 12 位十六进制。
 * 机器标识在 Windows 上就是主机名，与以前逐字相同；macOS / Linux 的主机名会随所连网络变，改用不变的那种（见 core/platform/machine-id.ts），
 * 否则换个网络，此前打的包就全成了没人轮转的孤儿。
 */
export function instanceTag(appDataRoot: string, nonce: string): string {
  return createHash('sha256')
    .update(`${machineId()}\0${canonKey(appDataRoot)}\0${nonce}`)
    .digest('hex')
    .slice(0, 12);
}

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/**
 * 读设置（脏值逐字段夹回默认，绝不因为一个坏字段整份失效）。
 * 一次性数据根（系统临时目录里的）没写的两项另有缺省：目标目录落在它自己的临时目录（见 defaultTargetDir）；
 *   代码快照默认不打——测试后端每起一个就打一份约 120MB 的全仓快照，还会有 git 子进程在测试收尾删目录时占着文件。
 *   设置里明写了的一律照办。真实例的缺省一个字没改。
 */
function loadBackupSettings(appDataRoot: string) {
  const raw = readJsonSafe<Partial<BackupSettings>>(settingsFile(appDataRoot), {});
  // 备份搬到另一种系统上恢复后，这里会是一个用不了的位置（Mac 上的 D:\…）：按没设过处理、落回缺省目录，
  //   否则每天的自动备份都会失败。原值不改写，设置页照样看得到该重新选。
  const savedDir = typeof raw.targetDir === 'string' ? raw.targetDir.trim() : '';
  const chosenDir = savedDir && localPathProblem(savedDir) ? '' : savedDir;
  const settings: BackupSettings = {
    enabled: raw.enabled === undefined ? DEFAULTS.enabled : !!raw.enabled,
    hour: clampInt(raw.hour, 0, 23, DEFAULTS.hour),
    minute: clampInt(raw.minute, 0, 59, DEFAULTS.minute),
    targetDir: chosenDir || defaultTargetDir(appDataRoot),
    keep: clampInt(raw.keep, 1, 999, DEFAULTS.keep),
    overdueDays: clampInt(raw.overdueDays, 1, 90, DEFAULTS.overdueDays),
    forceEveryDays: clampInt(raw.forceEveryDays, 1, 365, DEFAULTS.forceEveryDays),
    repoBundle: raw.repoBundle === undefined ? (isThrowawayDataRoot(appDataRoot) ? false : DEFAULTS.repoBundle) : !!raw.repoBundle,
    single: raw.single === undefined ? DEFAULTS.single : !!raw.single,
  };
  return { settings, targetDirIsDefault: !chosenDir };
}

export function readBackupSettings(appDataRoot: string): BackupSettings {
  return loadBackupSettings(appDataRoot).settings;
}

/** 轮转实际按几份留：唯一备份开着＝1 份，否则照「保留 N 份」。 */
export function effectiveKeep(s: Pick<BackupSettings, 'keep' | 'single'>): number {
  return s.single ? 1 : s.keep;
}

/** 是不是用的默认目录（界面据此明示「D4 未定前的默认位置」）。 */
export function isDefaultTargetDir(appDataRoot: string): boolean {
  return loadBackupSettings(appDataRoot).targetDirIsDefault;
}

export function writeBackupSettings(appDataRoot: string, patch: Partial<BackupSettings>): BackupSettings {
  const { settings: cur, targetDirIsDefault } = loadBackupSettings(appDataRoot);
  const next = { ...cur, ...patch };
  const merged: BackupSettings = {
    enabled: !!next.enabled,
    hour: clampInt(next.hour, 0, 23, cur.hour),
    minute: clampInt(next.minute, 0, 59, cur.minute),
    targetDir: patch.targetDir?.trim() || cur.targetDir,
    keep: clampInt(next.keep, 1, 999, cur.keep),
    overdueDays: clampInt(next.overdueDays, 1, 90, cur.overdueDays),
    forceEveryDays: clampInt(next.forceEveryDays, 1, 365, cur.forceEveryDays),
    repoBundle: !!next.repoBundle,
    single: !!next.single,
  };
  // 只调整定时或保留份数时，不把默认路径误写成管理员指定的路径。
  const keepDefault = targetDirIsDefault && !patch.targetDir?.trim();
  writeJsonAtomic(settingsFile(appDataRoot), keepDefault ? { ...merged, targetDir: undefined } : merged);
  return merged;
}

export function readBackupState(appDataRoot: string): BackupState {
  return { ...EMPTY_STATE, ...readJsonSafe<Partial<BackupState>>(stateFile(appDataRoot), {}) };
}

export function writeBackupState(appDataRoot: string, patch: Partial<BackupState>): BackupState {
  const next = { ...readBackupState(appDataRoot), ...patch };
  writeJsonAtomic(stateFile(appDataRoot), next);
  return next;
}

/**
 * 目标目录校验：必须绝对路径 + 过写红线（密钥凭据 / 系统目录 / 产品自身目录）+ 真能建能写。
 * **刻意不要求它在数据根里**——用户明确要能落另一块盘/网络盘，锁进数据根就是弱化。
 * 返回 null＝可用；否则返回一句人话。
 */
export function validateTargetDir(dir: string): string | null {
  const d = String(dir || '').trim();
  if (!d) return '请先填一个备份目录';
  if (!path.isAbsolute(d)) return `请填完整路径（如 ${platformHints().backupDirExample}），相对路径认不准是哪儿`;
  const red = checkWrite(d);
  if (red) return red;
  try {
    fs.mkdirSync(d, { recursive: true });
    const probe = path.join(d, `.backup-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
  } catch (e) {
    return `这个目录写不进去：${(e as Error).message}`;
  }
  return null;
}

// —— 文件名口径（轮转的护栏一：严格正则，绝不用 startsWith 前缀那种松判据）——
//   2026-09-10 起新写的每个文件名里都带本实例标识（12 位十六进制）；本实例同一分钟（代码快照是同一天）再落一份才加 -2、-3…。
//   别的实例名字里的标识不同，彼此撞不上名。旧格式（不带标识）的名字照样列得出、恢复得了、修得了，只是新代码绝不删它们。
//   新名字对旧版本代码是隐形的：旧正则在 \d{4} / \d{8} 后面紧跟着要 .zip / .bundle / -未提交…，
//   所以还在跑旧代码的实例（旧工作树、没重建的 dist）轮转不到、清扫不到新文件。

/** 旧格式自动包（冻结的原样副本，只用来认旧名字）：OwlAgent自动备份-YYYYMMDD-HHmm.zip。 */
export const AUTO_LEGACY_RE = /^OwlAgent自动备份-\d{8}-\d{4}\.zip$/;
/** 自动包，新旧两种都认（列表归类、修复入口的名字闸、e2e 都用它）：…-HHmm[-<标识>[-n]].zip。 */
export const AUTO_RE = /^OwlAgent自动备份-\d{8}-\d{4}(?:-[0-9a-f]{12}(?:-\d{1,2})?)?\.zip$/;
/** 手动包（管理员点「一键备份」下载的那种）——轮转绝不碰。 */
export const MANUAL_RE = /^OwlAgent备份-\d{8}-\d{4}\.zip$/;
/** 仓库快照三件套，新旧两种都认。 */
export const BUNDLE_RE = /^repo-\d{8}(?:-[0-9a-f]{12}(?:-\d{1,2})?)?\.bundle$/;
export const PATCH_RE = /^repo-\d{8}(?:-[0-9a-f]{12}(?:-\d{1,2})?)?-未提交\.patch$/;
export const UNTRACKED_RE = /^repo-\d{8}(?:-[0-9a-f]{12}(?:-\d{1,2})?)?-未跟踪清单\.txt$/;

/** 本实例会写的四种正式文件。 */
export type OwnKind = 'zip' | 'bundle' | 'patch' | 'untracked';
/** 四种形态，标识位写死成某一个实例的那 12 位（与上面几条同形，只是不再认别人的标识、也不认旧格式）。 */
const OWN_SHAPES: Record<OwnKind, (t: string) => string> = {
  zip: (t) => `^OwlAgent自动备份-\\d{8}-\\d{4}-${t}(?:-\\d{1,2})?\\.zip$`,
  bundle: (t) => `^repo-\\d{8}-${t}(?:-\\d{1,2})?\\.bundle$`,
  patch: (t) => `^repo-\\d{8}-${t}(?:-\\d{1,2})?-未提交\\.patch$`,
  untracked: (t) => `^repo-\\d{8}-${t}(?:-\\d{1,2})?-未跟踪清单\\.txt$`,
};
/** 标识只许是 12 位小写十六进制——它会被拼进正则和文件名，别的字符一个都不放进去。 */
function checkTag(tag: string): string {
  if (!/^[0-9a-f]{12}$/.test(tag)) throw new Error(`实例标识不合法：${String(tag).slice(0, 40)}`);
  return tag;
}
/** 只认本实例名字的正则（轮转、归属判定都用它）。 */
export function ownRe(kind: OwnKind, tag: string): RegExp {
  return new RegExp(OWN_SHAPES[kind](checkTag(tag)));
}

const pad = (n: number): string => String(n).padStart(2, '0');
/** 同名顺延的后缀：第 1 份不带，第 2 份起 -2、-3…（至多 -99）。 */
const sfx = (n: number): string => (n <= 1 ? '' : `-${n}`);
export function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** 本实例的自动包名：OwlAgent自动备份-YYYYMMDD-HHmm-<标识>[-n].zip。标识必填——漏了就是编译错误，绝不悄悄写回旧格式。 */
export function autoBackupName(d: Date, tag: string, n = 1): string {
  return `OwlAgent自动备份-${stampYmd(d)}-${pad(d.getHours())}${pad(d.getMinutes())}-${checkTag(tag)}${sfx(n)}.zip`;
}
/** 本实例的代码快照三件套名：repo-YYYYMMDD-<标识>[-n].bundle / -未提交.patch / -未跟踪清单.txt。 */
export function repoSnapshotName(kind: Exclude<OwnKind, 'zip'>, d: Date, tag: string, n = 1): string {
  const head = `repo-${stampYmd(d)}-${checkTag(tag)}${sfx(n)}`;
  return kind === 'bundle' ? `${head}.bundle` : kind === 'patch' ? `${head}-未提交.patch` : `${head}-未跟踪清单.txt`;
}
function stampYmd(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

// —— 归属台账（放在备份目录里，一个实例一份）——

/** 台账文件：<备份目录>/.OwlAgent备份台账-<标识>.json。点开头、扩展名 .json，列表（只列 zip/bundle/patch/txt）里看不见它。 */
export function ledgerFile(targetDir: string, tag: string): string {
  return path.join(targetDir, `.OwlAgent备份台账-${checkTag(tag)}.json`);
}

export interface LedgerEntry {
  name: string;
  size: number;
  at: number;
}
/** 台账全貌。root / rootKey 给人和绊线看「这是哪个数据根打的」；rootKey 用 canonKey 量。 */
export interface BackupLedger {
  v: 1;
  tag: string;
  host: string;
  root: string;
  rootKey: string;
  files: LedgerEntry[];
}

/**
 * 读本实例台账的条目。三种结果，处置不同：
 *  · 条目数组：读到了（没有台账＝[]）；
 *  · 'fresh'：台账坏了（原件 readJsonSafe 已留证）/ 内容不是本实例的——这一轮一份旧文件都不认、一份都不删，下次记账从空账重记；
 *  · 'unreadable'：一时读不出（被占用重试过了仍不行、没权限、盘出错）——同样一份都不认、一份都不删，**而且记账绝不重写它**：
 *    读不出≠没有，拿空账去覆盖就把此前的归属全抹掉了（2026-09-11 修）。
 */
function readLedgerEntries(targetDir: string, tag: string): LedgerEntry[] | 'fresh' | 'unreadable' {
  let raw: unknown;
  try {
    raw = readJsonBusyRetry<unknown>(ledgerFile(targetDir, tag), {}, LEDGER_READ_RETRIES);
  } catch (e) {
    if (e instanceof DataCorruptionError) {
      log.warn(`备份台账坏了（原件已留证：${e.backup}）——本轮一份旧包都不认领、一份都不删，下次记账从空账重记`);
      return 'fresh';
    }
    log.warn(`备份台账一时读不出（${(e as Error).message}）——本轮一份旧包都不认领、一份都不删，台账一个字不改`);
    return 'unreadable';
  }
  if (!raw || typeof raw !== 'object') return 'fresh';
  const led = raw as { tag?: unknown; files?: unknown };
  if (led.tag !== undefined && led.tag !== tag) return 'fresh'; // 文件名是本实例的、内容却是别人的：不认
  const files: unknown[] = Array.isArray(led.files) ? led.files : [];
  return files.filter((e): e is LedgerEntry => {
    if (!e || typeof e !== 'object') return false;
    const { name, size } = e as { name?: unknown; size?: unknown };
    return typeof name === 'string' && name === path.basename(name) && typeof size === 'number' && Number.isFinite(size);
  });
}

/**
 * 本实例能证明是自己写的名字——四条全中才算：记在本实例台账里 + 名字带本实例标识 + 盘上是普通文件 + 字节数与台账一致。
 * 台账里写着、却不带本实例标识的名字（被人改过、或抄来的台账）一律不认。
 */
export function ownedNames(targetDir: string, tag: string): Set<string> {
  const out = new Set<string>();
  const entries = readLedgerEntries(targetDir, tag);
  if (!Array.isArray(entries)) return out;
  const shapes = (Object.keys(OWN_SHAPES) as OwnKind[]).map((k) => ownRe(k, tag));
  for (const e of entries) {
    if (!shapes.some((re) => re.test(e.name))) continue;
    try {
      const st = fs.statSync(path.join(targetDir, e.name));
      if (st.isFile() && st.size === e.size) out.add(e.name);
    } catch {
      /* 盘上已经没了 */
    }
  }
  return out;
}

/**
 * 记账：把本轮落下的文件并进本实例台账，顺手剔掉盘上已经没了的条目。
 *  · **只有目录列得出来才剔**：网络盘断开、目录一时读不了，就一个字都不写——绝不因此把归属抹掉（那等于把自己的包全变成孤儿）；
 *  · **台账一时读不出也一个字都不写**（2026-09-11 修）：被占用 / 没权限时拿空账去覆盖，同样是把此前的归属全抹掉；
 *    这一轮落下的几份先不记账（照样保留，只是暂不轮转）；
 *  · 台账坏了：这一轮从空账重记（坏的原件 readJsonSafe 已留证）；
 *  · 记账失败只记 WARN、绝不抛：记不上的文件只是不再轮转（照样保留）。宁可多留，绝不误删。
 */
export function recordOwned(
  targetDir: string,
  tag: string,
  appDataRoot: string,
  add: ReadonlyArray<{ name: string; size: number }>,
  atMs: number,
): void {
  let present: Set<string>;
  try {
    present = new Set(fs.readdirSync(targetDir));
  } catch (e) {
    log.warn(`备份目录一时读不了（${(e as Error).message}），本轮不记账——台账原样留着，归属一条不丢`);
    return;
  }
  const read = readLedgerEntries(targetDir, tag);
  if (read === 'unreadable') return; // 读不出≠没有：绝不拿空账覆盖（原因已由 readLedgerEntries 记了 WARN）
  const map = new Map<string, LedgerEntry>((read === 'fresh' ? [] : read).map((e) => [e.name, e]));
  for (const a of add) map.set(a.name, { name: a.name, size: a.size, at: atMs });
  const ledger: BackupLedger = {
    v: 1,
    tag,
    host: os.hostname().toLowerCase(),
    root: path.resolve(appDataRoot),
    rootKey: canonKey(appDataRoot),
    files: [...map.values()].filter((e) => present.has(e.name)),
  };
  try {
    writeJsonAtomic(ledgerFile(targetDir, tag), ledger);
  } catch (e) {
    log.warn(`备份台账写不进去（${(e as Error).message}）——这几份文件先不轮转，照样保留`);
  }
}

/** 文件字节数；探不到按 -1（-1 进台账永远对不上＝那份文件不会被当成自己的去删，只会多留）。 */
function sizeOf(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
}

/**
 * 本轮临时名要是已经在了（只可能是本进程同一时刻上一轮删不掉的那个名字），先把这个**名字**摘掉再写：
 * 它可能是已落位正式件的硬链接，直接以写方式打开会把正式件一起截断。摘名字不动数据；是个目录就摘不掉，交给后面的写入去报错。
 */
function clearOwnTmp(tmp: string): void {
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* 不在（常态）或是个目录 */
  }
}

/**
 * 临时件 → 正式名：**原子认领、绝不覆盖**任何已有文件（2026-09-10）。
 *  · 硬链接占名：名字已存在就 EEXIST，一个字节都不碰；成功再摘掉临时名；
 *  · 名字被占就顺延 -2、-3…（至多 99）。别的实例名字里的标识不同，本来撞不上；会撞的只有本实例同一分钟（同一天）再落一份；
 *  · 盘不支持硬链接（部分 U 盘/网络盘）或被安全软件拦下：独占新建一个占位（'wx'，已存在即失败），再把临时件换到**自己刚建的**占位上；
 *  · replaceOwn：同一实例同一天的代码快照换新——只换本实例台账为证的那个名字，别的一律不换。
 * 放不下就抛：调用方只删自己的临时件，旧文件一份不动、本轮也不轮转。
 */
function placeOwned(
  targetDir: string,
  tmp: string,
  nameAt: (n: number) => string,
  owned: ReadonlySet<string>,
  replaceOwn: boolean,
): { name: string; n: number } {
  for (let n = 1; n <= 99; n += 1) {
    const name = nameAt(n);
    const dest = path.join(targetDir, name);
    if (replaceOwn && owned.has(name)) {
      renameWithRetry(tmp, dest);
      return { name, n };
    }
    try {
      fs.linkSync(tmp, dest);
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 摘不掉的临时名由本实例的残骸清扫收（它只是同一份数据的另一个名字） */
      }
      return { name, n };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') continue;
      if (code === 'ENOENT') throw e; // 临时件没了，没东西可放
      try {
        fs.closeSync(fs.openSync(dest, 'wx'));
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw e2;
      }
      try {
        renameWithRetry(tmp, dest);
        return { name, n };
      } catch (e3) {
        try {
          fs.unlinkSync(dest);
        } catch {
          /* 占位删不掉就留着：0 字节、不进台账，永远不会被当成自己的备份去轮转 */
        }
        throw e3;
      }
    }
  }
  throw new Error('本实例同一时段的同名文件已有 99 份，放不下');
}

// —— 清单哈希 ——

/** targetDir 落在 appDataRoot 里时，返回它相对数据根的 POSIX 前缀（否则 null）。 */
function targetPrefixInside(appDataRoot: string, targetDir: string): string | null {
  const rel = path.relative(appDataRoot, targetDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/') + '/';
}

/**
 * 备份清单（已排除备份目录自身——否则第二次备份会把第一份包也打进去，越滚越大）。
 * **绝不去动 backupExcluded**：它是全局纯函数，一键恢复的落位过滤与交接包收集都共用它，
 * 往里塞动态前缀等于顺手改了那两条链路的行为（那才是真丢数据）。这里只影响自动备份这一条链。
 */
export function backupFileList(appDataRoot: string, targetDir: string): string[] {
  const prefix = targetPrefixInside(appDataRoot, targetDir);
  const all = collectFiles(appDataRoot);
  const kept = prefix ? all.filter((rel) => !rel.startsWith(prefix)) : all;
  // 备份口令（2026-09-16）：设了口令且封存件就是本机这把钥时，明文主钥家族不进包；没设 / 失效照旧全带（恢复能力绝不丢）。
  return filterBackupRels(kept, keyProtectionState(appDataRoot, activeVault()?.kcv() ?? null));
}

/**
 * 清单哈希：逐条「相对路径+大小+修改时间」排序拼接后 sha256——数据一个字没动才会一样。
 * 刻意剔掉本模块**自己的两份台账**（backup-settings.json / backup-state.json）：它们每跑一轮必变，
 * 算进去就等于「永远都算数据变了」，「数据没变则跳过」这条从此形同虚设。剔的只是哈希口径，
 * 这两份文件照样**打进包里**，一个字都不少。
 * 本实例身份文件（backup-identity.json，2026-09-10）同理：第一次备份时才铸出来，算进去会让「铸身份」本身被当成「数据变了」。
 */
const HASH_IGNORE = new Set(['backup-settings.json', 'backup-state.json', 'backup-identity.json']);

export function manifestHash(appDataRoot: string, targetDir: string): string {
  const h = createHash('sha256');
  for (const rel of backupFileList(appDataRoot, targetDir).filter((r) => !HASH_IGNORE.has(r)).sort()) {
    let size = -1;
    let mtime = -1;
    try {
      const st = fs.statSync(path.join(appDataRoot, rel));
      size = st.size;
      mtime = Math.round(st.mtimeMs);
    } catch {
      /* 刚被删掉的文件按 -1 计——照样进哈希，变化能被看见 */
    }
    h.update(`${rel}\0${size}\0${mtime}\n`);
  }
  return h.digest('hex');
}

// —— 目录清点 ——

export interface BackupFileInfo {
  name: string;
  size: number;
  mtimeMs: number;
  kind: 'auto' | 'manual' | 'bundle' | 'other';
  /** 旧缺陷包（EOCD 目录长度为 0）：内容完好、本产品一直读得开，只是外部解压工具打不开。 */
  legacyBroken: boolean;
  note?: string;
}

/** 列目标目录里的包（服务端就地探 EOCD，**零上传**——绝不为读 22 个字节让人上传几 GB）。 */
export function listBackupFiles(targetDir: string): BackupFileInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(targetDir);
  } catch {
    return [];
  }
  const out: BackupFileInfo[] = [];
  for (const name of names) {
    if (!/\.(zip|bundle|patch|txt)$/i.test(name)) continue;
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = fs.statSync(path.join(targetDir, name));
      if (!st.isFile()) continue;
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const kind: BackupFileInfo['kind'] = AUTO_RE.test(name)
      ? 'auto'
      : MANUAL_RE.test(name)
        ? 'manual'
        : BUNDLE_RE.test(name) || PATCH_RE.test(name) || UNTRACKED_RE.test(name)
          ? 'bundle'
          : 'other';
    let legacyBroken = false;
    let note: string | undefined;
    if (/\.zip$/i.test(name)) {
      try {
        legacyBroken = isLegacyBrokenZip(readZipEocdFromFile(path.join(targetDir, name)));
      } catch (e) {
        note = `读不出目录结尾（${(e as Error).message}）`;
      }
    }
    out.push({ name, size, mtimeMs, kind, legacyBroken, note });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 就地修复一份旧缺陷包（外壳：过写红线 + 人话回执）。
 * 老包只坏了 EOCD 里的 4 个字节（cdsize 恒 0），条目数与中央目录偏移全对、包内数据完好，
 * 本产品自己的恢复器一直读得开——所以这里补那 4 个字节，**绝不**退化成「老包没救了、拿今天的数据重打一份顶上」。
 */
export function repairOne(absPath: string): { ok: true; repaired: boolean; before: number; after: number; entries: number; note: string } {
  const red = checkWrite(absPath);
  if (red) throw new Error(red);
  if (!fs.existsSync(absPath)) throw new Error('这个备份包不在了（是不是已经被挪走或删掉？）');
  const r = repairZipEocdSize(absPath);
  return {
    ok: true,
    ...r,
    note: r.repaired
      ? `已就地补好包尾的目录长度（${r.before} → ${r.after} 字节，${r.entries} 个条目），包内数据一字节没动，外部解压工具现在能打开了`
      : '这份包本来就是好的，外部解压工具可以直接打开',
  };
}

/**
 * 轮转：只删自己打的自动包——`re` 命中本实例的名字形态（ownRe），**并且**在 `owned` 里（ownedNames 给的：
 * 本实例台账为证、字节数对得上）；而且**只有在本轮新包确实打成并通过中央目录校验之后**才准动手。
 *  护栏⓪：必须是本实例台账为证的文件（2026-09-10 加：此前只看文件名，测试实例据此把真实例的备份轮转掉了）。
 *        `owned` 是必填参数——漏传是编译错误，绝不悄悄退化成「按名字删」；
 *  护栏①：文件名必须整条命中正则（手动包「OwlAgent备份-」、用户自己改名的包、旧格式的包、别的实例的包一律不碰）；
 *  护栏②：keep 夹到 ≥1，任何情况下至少留 1 份；
 *  护栏③：按 mtime 降序，最新那份**绝不删**（哪怕 keep=1 也只删它以外的）；
 *  护栏④：逐条删除写 INFO（文件名+体积+删完还剩哪几份），删不掉只 WARN、绝不抛。
 * 于是 keep 就是「本实例自己的 N 份」：别的实例（同一台机器上另一套、测试实例）的包既不占名额，也不会被删。
 * 铁律 0：轮转是为了腾磁盘，不是为了丢历史——判据宁可保守。
 */
export function rotateAutoBackups(
  targetDir: string,
  keep: number,
  re: RegExp,
  owned: ReadonlySet<string>,
  beforeUnlink?: (name: string) => void,
): { deleted: string[]; kept: string[] } {
  const k = Math.max(1, Math.round(Number(keep) || 1));
  let names: string[];
  try {
    names = fs.readdirSync(targetDir);
  } catch {
    return { deleted: [], kept: [] };
  }
  const mine = names
    .filter((n) => re.test(n) && owned.has(n))
    .map((n) => {
      try {
        const st = fs.statSync(path.join(targetDir, n));
        return st.isFile() ? { name: n, mtimeMs: st.mtimeMs, size: st.size } : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is { name: string; mtimeMs: number; size: number } => !!x)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const kept = mine.slice(0, k);
  const doomed = mine.slice(k); // 已按 mtime 降序，slice(k) 天然把最新那份留在 kept 里，绝不会删到它
  const deleted: string[] = [];
  for (const f of doomed) {
    try {
      beforeUnlink?.(f.name);
      fs.unlinkSync(path.join(targetDir, f.name));
      deleted.push(f.name);
      log.info(
        `自动备份轮转：删掉 ${f.name}（${Math.round(f.size / 1024 / 1024)}MB），` +
          `还留着 ${kept.map((x) => x.name).join('、')}`,
      );
    } catch (e) {
      log.warn(`自动备份轮转：${f.name} 删不掉（${(e as Error).message}）——留着，绝不因此中断备份`);
    }
  }
  return { deleted, kept: kept.map((x) => x.name) };
}

/** 本产品打的备份文件名（数据包 / 手动包 / 代码快照三件套）——界面删除只认这几种。 */
const BACKUP_FILE_RES: readonly RegExp[] = [AUTO_RE, AUTO_LEGACY_RE, MANUAL_RE, BUNDLE_RE, PATCH_RE, UNTRACKED_RE];

export interface BackupDeleteResult {
  ok: boolean;
  deleted: { name: string; size: number }[];
  rejected: { name: string; reason: string }[];
  freedBytes: number;
  error?: string;
}

/**
 * 界面上的「删除」（用户 2026-09-19：旧备份越攒越大、占地方，要能自己删）。
 * 三条全中才删：整条命中本产品备份文件名（纯文件名，带路径分隔符 / .. 的一律不认）＋ 就在备份目录里 ＋ 盘上是普通文件
 * （目录、符号链接不删）；另过写盘红线。别的名字、别处的文件一个都碰不到。
 * 这是用户亲手点、界面先确认过的删除，所以别的实例 / 旧格式的包也能删；到点轮转仍只动本实例台账为证的那几份。
 * 每删一个先记一笔「亲手删的」（noteUserDeleted），删完把本实例台账里盘上没了的名字剔掉（台账描述的就是这个目录）——
 * 真备份目录绊线靠这两样认出「是主人亲手删的」，否则用户在页面上删一份旧备份，正在跑的质检就会报「有人乱删」（2026-09-19 真撞）。
 */
export function deleteBackupFiles(appDataRoot: string, names: unknown): BackupDeleteResult {
  const none: BackupDeleteResult = { ok: false, deleted: [], rejected: [], freedBytes: 0 };
  if (!Array.isArray(names) || !names.length) return { ...none, error: '请指定要删除的备份文件' };
  const dir = path.resolve(readBackupSettings(appDataRoot).targetDir);
  const out: BackupDeleteResult = { ok: true, deleted: [], rejected: [], freedBytes: 0 };
  for (const raw of [...new Set(names.map((n) => String(n ?? '')))]) {
    const name = raw.trim();
    if (!BACKUP_FILE_RES.some((re) => re.test(name))) {
      out.rejected.push({ name: raw, reason: '不像本产品打的备份文件，为安全起见不删' });
      continue;
    }
    const abs = path.join(dir, name);
    if (path.dirname(abs) !== dir) {
      out.rejected.push({ name, reason: '不在备份目录里，不删' });
      continue;
    }
    const red = checkWrite(abs);
    if (red) {
      out.rejected.push({ name, reason: red });
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      out.rejected.push({ name, reason: '文件已经不在了' });
      continue;
    }
    if (!st.isFile()) {
      out.rejected.push({ name, reason: '不是普通文件，不删' });
      continue;
    }
    try {
      noteUserDeleted(appDataRoot, dir, name);
      retryBusySync(() => fs.unlinkSync(abs));
      out.deleted.push({ name, size: st.size });
      out.freedBytes += st.size;
      log.info(`删除备份文件：${name}（${Math.round(st.size / 1024 / 1024)}MB）`);
    } catch (e) {
      out.rejected.push({ name, reason: `删不掉：${(e as Error).message}` });
    }
  }
  const tag = out.deleted.length ? existingInstanceTag(appDataRoot) : null;
  if (tag) recordOwned(dir, tag, appDataRoot, [], Date.now()); // 台账剔掉盘上没了的
  return out;
}

const USER_DELETED_CAP = 200;

/**
 * 记一笔「用户在界面上亲手删的」：名字 + 所在目录的身份键 + 时刻，只留最近 200 笔（见 BackupState.userDeleted）。
 * **先记后删**：绊线拍照恰好落在「删了、还没记」那一瞬也不会冤红；删不掉的那笔留着也无妨——绊线只拿它解释「没了」的文件。
 * 记不上只记 WARN、绝不抛：绝不因此拦下用户要删的东西。
 */
function noteUserDeleted(appDataRoot: string, dir: string, name: string): void {
  try {
    const cur: unknown = readBackupState(appDataRoot).userDeleted;
    const list = (Array.isArray(cur) ? cur : []).filter(
      (e): e is UserDeletedEntry =>
        !!e && typeof e === 'object' && typeof e.name === 'string' && typeof e.dirKey === 'string' && Number.isFinite(e.at),
    );
    list.push({ name, dirKey: canonKey(dir), at: Date.now() });
    writeBackupState(appDataRoot, { userDeleted: list.slice(-USER_DELETED_CAP) });
  } catch (e) {
    log.warn(`「亲手删除」这一笔没记上（${(e as Error).message}）——照删不误，只是真备份目录绊线认不出是主人删的`);
  }
}

/** 本实例标识（只读·绝不铸新身份）：身份文件在、认得出才给；否则 null——那时本实例一份包都还没打过，也就没有「自己的」旧包。 */
function existingInstanceTag(appDataRoot: string): string | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(identityFile(appDataRoot), 'utf8'));
    const nonce = raw && typeof raw === 'object' ? (raw as { nonce?: unknown }).nonce : undefined;
    return typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce) ? instanceTag(appDataRoot, nonce) : null;
  } catch {
    return null;
  }
}

/**
 * 「唯一备份」打开的那一刻（用户 2026-09-19）：本实例的旧包当场只留最新一份——与每轮备份后的轮转同一套护栏
 * （只删本实例台账为证、字节数对得上的；每种各留最新那一份，绝不删光；别的实例 / 手动包 / 改过名的一律不碰）。
 * 正在备份时不动手：那一轮做完、按唯一备份轮转，自然只留最新一份。
 */
export function keepNewestOnly(appDataRoot: string): { ok: true; deleted: string[]; freedBytes: number; note: string } {
  if (inFlightRun) return { ok: true, deleted: [], freedBytes: 0, note: '正在备份，这一轮做完就会只留最新一份' };
  const tag = existingInstanceTag(appDataRoot);
  if (!tag) return { ok: true, deleted: [], freedBytes: 0, note: '本机还没打过备份，没有旧的要清' };
  const dir = readBackupSettings(appDataRoot).targetDir;
  const owned = ownedNames(dir, tag);
  const sizes = new Map<string, number>();
  for (const n of owned) sizes.set(n, sizeOf(path.join(dir, n)));
  const deleted: string[] = [];
  const note = (n: string) => noteUserDeleted(appDataRoot, dir, n); // 用户点开唯一备份才清的：同样记一笔「亲手删的」
  for (const kind of Object.keys(OWN_SHAPES) as OwnKind[]) deleted.push(...rotateAutoBackups(dir, 1, ownRe(kind, tag), owned, note).deleted);
  if (deleted.length) recordOwned(dir, tag, appDataRoot, [], Date.now()); // 台账剔掉盘上没了的
  const freedBytes = deleted.reduce((a, n) => a + (sizes.get(n) || 0), 0);
  return { ok: true, deleted, freedBytes, note: deleted.length ? '' : '只有最新这一份，不用清' };
}

// —— 到点判定 ——

export function dueNow(s: BackupSettings, st: BackupState, now: Date): boolean {
  if (!s.enabled) return false;
  if (st.lastRunDay === ymd(now)) return false; // 今天跑过了
  if (st.idRetryDay === ymd(now) && now.getTime() < st.idRetryAt) return false; // 身份文件那一步没过，约好的再试时刻还没到
  return now.getHours() * 60 + now.getMinutes() >= s.hour * 60 + s.minute;
}

/** 下一次该跑的时刻（今天该时刻还没到就是今天，否则明天）。 */
export function nextAt(s: BackupSettings, now: Date): number {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), s.hour, s.minute, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export interface BackupStatus extends BackupSettings {
  lastAt: number;
  lastPackedAt: number;
  /** 距上次**真落包**几天；从没备过＝null。 */
  daysAgo: number | null;
  overdue: boolean;
  lastError: string;
  lastFile: string;
  nextAt: number;
  /** 目录是不是「D4 未定前的默认位置」（界面据此明示）。 */
  targetDirIsDefault: boolean;
  /** 备份口令状态：plain＝没设（备份带明文钥匙·界面常驻提醒）/ sealed＝已设 / stale＝设过但本机主钥换了（照旧带明文钥匙并提醒重设）。 */
  keyProtection: KeyProtection;
}

export function backupStatus(appDataRoot: string, now: Date = new Date()): BackupStatus {
  const { settings: s, targetDirIsDefault } = loadBackupSettings(appDataRoot);
  const st = readBackupState(appDataRoot);
  const daysAgo = st.lastPackedAt > 0 ? Math.floor((now.getTime() - st.lastPackedAt) / 86_400_000) : null;
  return {
    ...s,
    lastAt: st.lastAt,
    lastPackedAt: st.lastPackedAt,
    daysAgo,
    overdue: daysAgo === null || daysAgo > s.overdueDays,
    lastError: st.lastError,
    lastFile: st.lastFile,
    nextAt: nextAt(s, now),
    targetDirIsDefault,
    keyProtection: keyProtectionState(appDataRoot, activeVault()?.kcv() ?? null),
  };
}

// —— 通知钩子（T143 告警总线上线后换实现即可，这里就是那个接缝）——

let notifier: ((text: string) => void) | null = null;

/** bootstrap 在 wechatGateway 建好后注入（刻意不动 createAdminRouter 的签名——那一行被安全回归原样钉死）。 */
export function setBackupNotifier(fn: ((text: string) => void) | null): void {
  notifier = fn;
}

function notifyOnce(appDataRoot: string, key: string, text: string): void {
  const st = readBackupState(appDataRoot);
  if (st.lastNotifiedKey === key) return; // 同一发作只喊一次，绝不反复骚扰
  writeBackupState(appDataRoot, { lastNotifiedKey: key });
  log.warn(text);
  try {
    notifier?.(text);
  } catch {
    /* 推送失败绝不影响备份本身（面板徽章仍在，是双保险） */
  }
}

// —— 仓库快照 ——

/** 本模块**唯一一处** execFile（运行资源清单门禁按处数登记；三种 git 调用都走这里）。绝不带任何远端参数。 */
function runGit(args: string[], cwd: string, timeoutMs = 10 * 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? 1 : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 残骸认定的年龄线：超过它还没被动过的 .lock / .tmp 一定不是活的（runGit 超时 10 分钟，留足余量）。 */
export const STALE_BUNDLE_MS = 15 * 60_000;
const STALE_BUNDLE_RE = /^repo-\d{8}\.bundle(?:\.lock|\.tmp-[\w.-]+)$/;

/**
 * 清扫代码快照留下的残骸（2026-09-10 查出来的）：git 打包时先写 `<名>.lock` 再改名成正式文件，
 * 改名那一步一旦失败，整份快照（约 118MB）就作为 .lock 留在原地；而轮转只认 `repo-YYYYMMDD.bundle`，
 * 残骸永远没人收，一天攒一个。这里只清**超过年龄线**的，并逐个记一笔——那是将来逮根因的线索。
 * 返回清掉了几个、共多少字节。
 */
export function sweepStaleBundles(targetDir: string, nowMs: number = Date.now()): { removed: number; bytes: number } {
  let removed = 0;
  let bytes = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(targetDir); } catch { return { removed, bytes }; }
  for (const name of names) {
    if (!STALE_BUNDLE_RE.test(name)) continue;
    const full = path.join(targetDir, name);
    let st: fs.Stats;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile() || nowMs - st.mtimeMs < STALE_BUNDLE_MS) continue; // 年轻的可能还活着，绝不动
    try {
      fs.unlinkSync(full);
      removed += 1;
      bytes += st.size;
      log.warn(`清掉一个代码快照残骸：${name}（${(st.size / 1048576).toFixed(1)}MB，留下于 ${new Date(st.mtimeMs).toISOString()}）`
        + '——打包写完了、却没能改名成正式文件。若频繁出现，拿这个时间去对当时是否在重启或另有一轮备份在跑');
    } catch (e) {
      log.warn(`代码快照残骸清不掉（先留着，下次再试）：${name}——${(e as Error).message}`);
    }
  }
  return { removed, bytes };
}

/** 本实例临时件残骸的形态：带本实例标识的正式名（或本实例台账）后面跟 .tmp-…（git 打包还会自己再加一个 .lock）。 */
function ownResidueRe(tag: string): RegExp {
  const t = checkTag(tag);
  return new RegExp(
    `^(?:OwlAgent自动备份-\\d{8}-\\d{4}-${t}(?:-\\d{1,2})?\\.zip|repo-\\d{8}-${t}(?:-\\d{1,2})?(?:\\.bundle|-未提交\\.patch|-未跟踪清单\\.txt)|\\.OwlAgent备份台账-${t}\\.json)\\.tmp-[\\w.-]+$`,
  );
}

/**
 * 清扫**本实例**的临时件残骸（打包 / 代码快照 / 记账写到一半进程没了留下的；2026-09-10）。
 * 只清超过年龄线的，别的实例的一个不碰——慢网络盘上别的实例可能正写着它自己的临时件，全局清扫会把人家写了一半的活删掉。
 * 旧格式的 .lock 残骸仍归上面的 sweepStaleBundles 管（那一段原样不动）。返回清掉了几个、共多少字节。
 */
export function sweepOwnResidues(targetDir: string, tag: string, nowMs: number = Date.now()): { removed: number; bytes: number } {
  const re = ownResidueRe(tag);
  let removed = 0;
  let bytes = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(targetDir); } catch { return { removed, bytes }; }
  for (const name of names) {
    if (!re.test(name)) continue;
    const full = path.join(targetDir, name);
    let st: fs.Stats;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isFile() || nowMs - st.mtimeMs < STALE_BUNDLE_MS) continue; // 年轻的可能还活着，绝不动
    try {
      fs.unlinkSync(full);
      removed += 1;
      bytes += st.size;
      log.warn(`清掉一个本实例的临时件残骸：${name}（${(st.size / 1048576).toFixed(1)}MB，留下于 ${new Date(st.mtimeMs).toISOString()}）`
        + '——那一轮写到一半进程就没了。若频繁出现，拿这个时间去对当时是否在重启');
    } catch (e) {
      log.warn(`本实例的临时件残骸清不掉（先留着，下次再试）：${name}——${(e as Error).message}`);
    }
  }
  return { removed, bytes };
}

/**
 * 同轮落一份代码仓库快照。`git bundle --all` 只覆盖**已提交**的东西——工作区未提交/未跟踪的改动
 * 一个字都不在里面，那就是个「看起来全、其实缺一截」的快照。所以同轮再落：
 *   · repo-<日期>-<标识>-未提交.patch（git diff HEAD --binary；没有未提交改动就不落）
 *   · repo-<日期>-<标识>-未跟踪清单.txt（git ls-files --others --exclude-standard；空则不写。带 core.quotepath=false + -z：不然中文名会写成八进制转义串，那份清单就白落了）
 * 无 .git（安装包版正常）→ 记 INFO 跳过。任一步失败只记 WARN，**绝不影响数据包的结论**。
 *
 * 归属（2026-09-10）：三件套的名字都带本实例标识，git 只写本轮独有的临时名，落位走 placeOwned——
 *   · 同一实例同一天再跑：换掉**自己**当天那份（仍是「一天一份」，只是按实例算）；
 *   · 别的实例（别的工作树、测试后端）同一天打的：一个字节都不碰。此前 `--output` 直接写共用的正式名，
 *     工作区干净的那一方会先把别人的 .patch 截成 0 字节、再当「没改动」删掉。
 * owner 是必填参数（漏传是编译错误）；owned 由调用方用 ownedNames 现取。返回 placed（名字 + 字节数）交给调用方记账。
 */
export async function makeRepoSnapshot(
  targetDir: string,
  now: Date,
  owner: { repoRoot: string; tag: string; owned: ReadonlySet<string> },
): Promise<{ ok: boolean; files: string[]; placed: Array<{ name: string; size: number }>; note: string }> {
  const { repoRoot, tag, owned } = owner;
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    log.info('未发现代码仓库（安装包版正常），跳过仓库快照');
    return { ok: true, files: [], placed: [], note: '无代码仓库，已跳过' };
  }
  const files: string[] = [];
  const placed: Array<{ name: string; size: number }> = [];
  sweepStaleBundles(targetDir);
  // 先写到本轮独有的临时名，再换到正式名（2026-09-10 修）：直接让 git 写正式名的话，
  //   同一天第二次跑要「改名覆盖已有成品」，那一步在产品里会失败、把整份快照当 .lock 残骸留下，
  //   而且当天之后每一次都被这个残骸挡住。临时名每轮不同，git 内部的 .lock 就绝不会撞上旧残骸；
  //   落位走 placeOwned（换自己的那份仍用 T93 的 renameWithRetry——撞「拒绝访问」退避重试，本仓治这类毛病的唯一真源）。
  const tmpOf = (finalName: string): string => path.join(targetDir, `${finalName}.tmp-${process.pid}-${now.getTime()}`);
  const land = (tmp: string, nameAt: (n: number) => string): number => {
    const p = placeOwned(targetDir, tmp, nameAt, owned, true);
    files.push(p.name);
    placed.push({ name: p.name, size: sizeOf(path.join(targetDir, p.name)) });
    return p.n;
  };
  const bundleTmp = tmpOf(repoSnapshotName('bundle', now, tag));
  clearOwnTmp(bundleTmp);
  const r1 = await runGit(['bundle', 'create', bundleTmp, '--all'], repoRoot);
  if (r1.code !== 0) {
    try { fs.rmSync(bundleTmp, { force: true }); fs.rmSync(bundleTmp + '.lock', { force: true }); } catch { /* 清不掉由本实例的残骸清扫收 */ }
    log.warn('仓库快照失败（不影响数据包）：' + (r1.stderr.trim() || '未知原因'));
    return { ok: false, files, placed, note: r1.stderr.trim() || 'git bundle 失败' };
  }
  let bundleN = 1;
  try {
    bundleN = land(bundleTmp, (n) => repoSnapshotName('bundle', now, tag, n));
  } catch (e) {
    // 放不过去：保住已有的每一份（它们都是完整的），删掉本轮临时件——绝不再留一个 118MB 的残骸。
    try { fs.rmSync(bundleTmp, { force: true }); } catch { /* 清不掉由本实例的残骸清扫收 */ }
    const msg = (e as Error).message;
    log.warn(`仓库快照写好了却放不到正式名（已保住原有那份、清掉临时件；不影响数据包）：${msg}`);
    return { ok: false, files, placed, note: '换名失败：' + msg };
  }
  // 补丁与清单先试跟快照同一个序号（同一轮的三件套名字对得上），被占了再按 1、2、3… 往后找。
  const sameFirst = (n: number): number => (n === 1 ? bundleN : n <= bundleN ? n - 1 : n);
  const patchName = (n: number): string => repoSnapshotName('patch', now, tag, sameFirst(n));
  const patchTmp = tmpOf(patchName(1));
  clearOwnTmp(patchTmp);
  const r2 = await runGit(['diff', 'HEAD', '--binary', '--output', patchTmp], repoRoot);
  if (r2.code === 0) {
    try {
      if (fs.statSync(patchTmp).size > 0) land(patchTmp, patchName);
      else if (owned.has(patchName(1))) {
        // 没有未提交改动：本实例当天那份旧补丁一并删掉（同一实例同一天的语义与此前一致），别的实例的一个不碰。
        fs.unlinkSync(path.join(targetDir, patchName(1)));
      }
    } catch (e) {
      log.warn(`未提交改动那份补丁没落成（不影响数据包与快照）：${(e as Error).message}`);
    }
  }
  try { fs.rmSync(patchTmp, { force: true }); } catch { /* 清不掉由本实例的残骸清扫收 */ }
  // `-c core.quotepath=false` + `-z`：不带这两个开关，含非 ASCII 的路径回来的是 C 转义带引号的形态
  //   （本仓实测有 10 条这样的被跟踪路径，含两支中文名启动器），这份清单是**给人看的**，
  //   写成 `\345\217\214\345\207\273…` 等于没写；`-z` 另管一件事：路径里带空格或换行时按行切会切错。
  //   落盘再把 NUL 换回换行——存进去的仍是一份人能读的 txt。
  const r3 = await runGit(['-c', 'core.quotepath=false', 'ls-files', '-z', '--others', '--exclude-standard'], repoRoot);
  if (r3.code === 0 && r3.stdout.trim()) {
    const listName = (n: number): string => repoSnapshotName('untracked', now, tag, sameFirst(n));
    const listTmp = tmpOf(listName(1));
    clearOwnTmp(listTmp);
    try {
      fs.writeFileSync(listTmp, r3.stdout.split('\0').filter(Boolean).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
      land(listTmp, listName);
    } catch {
      /* 写不下不影响主结论 */
    }
    try { fs.rmSync(listTmp, { force: true }); } catch { /* 清不掉由本实例的残骸清扫收 */ }
  }
  return { ok: true, files, placed, note: '' };
}

// —— 打包（工作线程优先，起不来就地回落主线程）——

/**
 * ★打包一份 zip：**压缩整段在工作线程里做**，主线程照常转（2026-09-20 起一键备份下载与「恢复前快照」也走它）。
 * 起不来工作线程才就地回落主线程（那一次会卡住界面，日志如实说）——能力一点不减，只是慢的那条路留着兜底。
 * 2026-09-19 真机教训：一键备份走的是全同步打包，数据根被一个 72GB 的旧副本撑大后，后端被自己按住 20 分钟、
 * 让事件循环看门狗当成卡死收走，连带正在跑的定时备份也作废。
 */
export async function packZipFile(entries: ZipFileInput[], destPath: string): Promise<{ fileCount: number; totalBytes: number }> {
  try {
    return await packInWorker(entries, destPath);
  } catch (e) {
    log.warn(`打包工作线程用不了（${(e as Error).message}），改在主线程打包——期间界面可能短暂无响应。`);
    return packInMainThread(entries, destPath);
  }
}

async function packInWorker(entries: ZipFileInput[], destPath: string): Promise<{ fileCount: number; totalBytes: number }> {
  const isTs = fileURLToPath(import.meta.url).endsWith('.ts');
  const entry = new URL(isTs ? './backup-worker.ts' : './backup-worker.js', import.meta.url);
  const launch = isTs ? await prepareTsWorkerAsync(entry) : prepareTsWorker(entry, false);
  return new Promise((resolve, reject) => {
    let w: Worker;
    try {
      w = new Worker(launch.url, {
        workerData: { entries, destPath },
        ...(isTs ? { execArgv: [] } : {}),
      });
    } catch (error) {
      launch.cleanup();
      throw error;
    }
    w.once('exit', launch.cleanup);
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      void w.terminate().catch(() => undefined);
      fn();
    };
    w.on('message', (m: { ok: boolean; fileCount?: number; totalBytes?: number; error?: string }) => {
      if (m.ok) done(() => resolve({ fileCount: m.fileCount || 0, totalBytes: m.totalBytes || 0 }));
      else done(() => reject(new Error(m.error || '打包工作线程返回错误')));
    });
    w.on('error', (e) => done(() => reject(e)));
    w.on('exit', (code) => done(() => reject(new Error(`打包工作线程意外退出（码 ${code}）`))));
  });
}

/**
 * 主线程回落版（工作线程起不来时用；同一段打包逻辑，只是这一次会卡住界面——日志如实说）。
 * 打包前先向 T97 的事件循环看门狗声明「这是一件已知的正当重活」——否则大数据根打包十几秒会被当成卡死收走
 * （「每天自动备份一次、顺便被自己杀一次」）。窗口带截止时间，绝不因此让看门狗对真卡死变聋。
 */
async function packInMainThread(entries: ZipFileInput[], destPath: string): Promise<{ fileCount: number; totalBytes: number }> {
  const unmark = markMainThreadBusy(20 * 60_000, '备份打包（工作线程起不来，退回主线程打包）');
  const fd = fs.openSync(destPath, 'w', 0o600); // 与工作线程那份同口径：只许本人读
  try {
    const meta = await zipFileListToChunks(entries, (b) => {
      let off = 0;
      while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off); // 短写补齐，绝不丢字节
    });
    fs.fsyncSync(fd);
    return meta;
  } finally {
    fs.closeSync(fd);
    unmark();
  }
}

// —— 主流程 ——

export interface BackupRunResult {
  ok: boolean;
  skipped?: boolean;
  file?: string;
  bytes?: number;
  fileCount?: number;
  rotated?: string[];
  bundleFiles?: string[];
  error?: string;
  note?: string;
}

/**
 * 跑一次备份。`force`＝管理员点了「立即备份」，跳过「数据未变」那条判据（他点了就打）。
 * 铁律 0 关键处已逐条标注在函数体里。
 */
/** 正在跑的那一轮（同一进程内只许一轮）。 */
let inFlightRun: Promise<BackupRunResult> | null = null;

/**
 * 跑一轮备份。**同一时刻只许一轮**（2026-09-10 加）：此前没有任何防重入，定时器每 60 秒一跳、
 * 手动「立即备份」也能随时进来，一轮没跑完下一轮就可能同时往同一个位置写。
 * 撞上正在跑的那一轮就等它、直接用它的结果——备份照样做成了，不是被拒。
 * `repoRoot` 只是测试接缝（与 now / settings 同类）：代码快照打哪个仓库；生产从不传，一律是程序根。
 */
export function runBackupOnce(
  appDataRoot: string,
  opts: { settings?: BackupSettings; reason: 'schedule' | 'manual'; force?: boolean; now?: Date; repoRoot?: string },
): Promise<BackupRunResult> {
  if (inFlightRun) {
    log.info(`已有一轮备份正在跑（本次由「${opts.reason === 'manual' ? '手动' : '定时'}」发起），等它做完、直接用它的结果`);
    return inFlightRun;
  }
  const p = runBackupOnceInner(appDataRoot, opts);
  inFlightRun = p;
  const clear = () => { if (inFlightRun === p) inFlightRun = null; };
  p.then(clear, clear);
  return p;
}

async function runBackupOnceInner(
  appDataRoot: string,
  opts: { settings?: BackupSettings; reason: 'schedule' | 'manual'; force?: boolean; now?: Date; repoRoot?: string },
): Promise<BackupRunResult> {
  const now = opts.now || new Date();
  const s = opts.settings || readBackupSettings(appDataRoot);
  const day = ymd(now);
  // 整个备份期间往 T97 的在途账上记一笔：看门狗与优雅关停都据此知道「这会儿有活在跑」，
  //   兜住「工作线程起不来、回落主线程」那条路——绝不让自己的备份被自己的看门狗收走。
  const leave = enterInflight('scheduled');
  try {
    const bad = validateTargetDir(s.targetDir);
    if (bad) {
      writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: bad });
      notifyOnce(appDataRoot, `fail:${bad.slice(0, 60)}`, `自动备份没跑成：${bad}（请到「设置 → 数据与备份」改一下备份目录）`);
      return { ok: false, error: bad };
    }
    // 本实例标识（2026-09-10）：随机数只在真要写备份的这条路上铸，铸在清单哈希之前（哈希口径本来就不算它）。
    //   身份文件一时读不出（2026-09-11）：本轮如实报失败、不打包，并像别的「今天没备成」一样喊一声——绝不换个身份硬打。
    let tag: string;
    try {
      tag = instanceTag(appDataRoot, ensureBackupIdentity(appDataRoot));
    } catch (e) {
      const msg = (e as Error).message;
      // 定时那一轮：当天隔一会儿自动再试（见 ID_RETRY_MAX / ID_RETRY_GAP_MS），先不把「今天」记成跑过；试满了才收工、喊一声。
      //   手动那一轮照旧当场如实报失败（人就在跟前，想再点随时能点）。
      if (opts.reason === 'schedule') {
        const st0 = readBackupState(appDataRoot);
        const used = st0.idRetryDay === day ? st0.idRetries : 0;
        if (used < ID_RETRY_MAX) {
          const gapMin = Math.round(ID_RETRY_GAP_MS / 60_000);
          writeBackupState(appDataRoot, {
            lastAt: now.getTime(),
            lastError: `${msg}（${gapMin} 分钟后自动再试，今天第 ${used + 1}/${ID_RETRY_MAX} 次）`,
            idRetryDay: day,
            idRetries: used + 1,
            idRetryAt: now.getTime() + ID_RETRY_GAP_MS,
          });
          log.warn(`自动备份卡在身份文件这一步：${msg}——${gapMin} 分钟后自动再试（今天第 ${used + 1}/${ID_RETRY_MAX} 次）`);
          return { ok: false, error: msg };
        }
        const gaveUp = `${msg}（今天已隔 ${Math.round(ID_RETRY_GAP_MS / 60_000)} 分钟再试了 ${ID_RETRY_MAX} 次，仍不行；明天照常到点再打，或随时点「立即备份」）`;
        writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: gaveUp });
        notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份没跑成：${gaveUp}`);
        return { ok: false, error: msg };
      }
      writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
      notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份没跑成：${msg}`);
      return { ok: false, error: msg };
    }
    // 先收本实例上几轮留下的临时件残骸（别的实例的一个不碰）。年龄按真实时钟算——文件时间也是真实时钟。
    sweepOwnResidues(s.targetDir, tag);
    // 先把防抖窗口里的会话落盘——备份到的必须是最新态，绝不备一份「差最后几句」的数据。
    try {
      flushAllConversations();
    } catch {
      /* 冲刷失败不挡备份（那几句下轮再进包） */
    }

    const st = readBackupState(appDataRoot);
    const hash = manifestHash(appDataRoot, s.targetDir);
    // 「数据没变就跳过」必须三条件同时成立，缺一不可——否则包被人挪走/删掉后就**永远不再备份**，
    //   界面还一脸「上次备份 0 天前」。
    if (!opts.force) {
      const sameHash = hash === st.lastHash && !!st.lastHash;
      let lastOk = false;
      if (sameHash && st.lastFile) {
        try {
          lastOk = readZipEocdFromFile(st.lastFile).count > 0;
        } catch {
          lastOk = false;
        }
      }
      const freshEnough = now.getTime() - st.lastPackedAt < s.forceEveryDays * 86_400_000;
      if (sameHash && lastOk && freshEnough) {
        log.info(
          `自动备份：数据未变（清单哈希一致），跳过本轮；上次真落包 ${new Date(st.lastPackedAt).toLocaleString('sv').replace('T', ' ')}`,
        );
        // 只推进 lastAt/lastRunDay，**绝不动 lastPackedAt**——绝不用「跳过」把超期徽章洗白。
        writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: '' });
        return { ok: true, skipped: true, note: '数据未变，跳过本轮' };
      }
    }

    const rels = backupFileList(appDataRoot, s.targetDir);
    if (keyProtectionState(appDataRoot, activeVault()?.kcv() ?? null) === 'stale') {
      // 备份口令保护失效（本机主钥换过）：这一轮照旧带明文钥匙保住恢复能力，同时如实喊一声请重设（同一发作只喊一次）。
      notifyOnce(appDataRoot, 'key:stale', '备份口令保护失效：本机主钥换过了，这一轮备份照旧带着明文钥匙（恢复能力不丢）——请到「设置 → 数据与备份」重设一次备份口令');
    }
    const entries: ZipFileInput[] = rels.map((rel) => ({ name: rel, abs: path.join(appDataRoot, rel) }));
    // 磁盘余量软预检：不够就不打（把盘写满会连累会话/知识/凭据的所有落盘）。探不到就照打，
    //   绝不因为「探测失败」把本来能做成的备份变成做不成。
    const need = entries.reduce((n, e) => {
      try {
        return n + fs.statSync(e.abs).size;
      } catch {
        return n;
      }
    }, 0);
    // T133：磁盘余量采样归一到 core/disk-monitor.ts 的 sampleDisk（同一逻辑只留一处真源）。
    //   判据与文案一个字没动：软预检、探不到（known=false）照打——绝不因「探测失败」把本来能做成的备份变成做不成。
    const vfs = sampleDisk(s.targetDir);
    if (vfs.known) {
      const free = vfs.freeBytes;
      if (free > 0 && free < need * 1.2) {
        const msg = `目标目录可用空间不足（需约 ${(need * 1.2 / 1e9).toFixed(1)}GB，只剩 ${(free / 1e9).toFixed(1)}GB）——请换个目录或先清理`;
        writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
        notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份没跑成：${msg}`);
        return { ok: false, error: msg };
      }
    }

    // 先打到本轮独有的临时名，自检过了再原子认领正式名（2026-09-10）：此前直接以写方式打开正式名——
    //   两个实例同一分钟会截断对方的包，自检失败时删掉的也是那个共用的名字。临时名随 now 确定（测试接缝）。
    const base = autoBackupName(now, tag);
    const tmp = path.join(s.targetDir, `${base}.tmp-${process.pid}-${now.getTime()}`);
    clearOwnTmp(tmp);
    let meta: { fileCount: number; totalBytes: number };
    try {
      meta = await packZipFile(entries, tmp); // 工作线程优先、起不来回落主线程（同一处真源）
    } catch (e2) {
      try {
        fs.unlinkSync(tmp); // 半截包（本轮自己的临时件）一律删掉，绝不留个打不开的东西冒充备份
      } catch {
        /* 删不掉也就算了（本实例的残骸清扫过了年龄线会收） */
      }
      const msg = (e2 as Error).message;
      writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
      notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份失败：${msg}`);
      return { ok: false, error: msg };
    }

    // 新包自检：中央目录读得出来、条目数对得上，才算「打成了」。
    try {
      const eo = readZipEocdFromFile(tmp);
      if (eo.count !== meta.fileCount) throw new Error(`包里条目 ${eo.count} 个，与实际打进去的 ${meta.fileCount} 个对不上`);
      if (eo.cdSize !== eo.realCdSize) throw new Error('包尾目录长度不对（这份包外部工具打不开）');
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      const msg = `新备份包自检没过：${(e as Error).message}`;
      writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
      notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份失败：${msg}——**旧包一份都没删**`);
      return { ok: false, error: msg }; // 新包没成，一份旧的都不许动
    }

    // 自检过了：原子认领正式名（绝不覆盖任何已有文件；本实例同一分钟已有一份就顺延 -2）。放不下同样一份旧的都不动。
    let name: string;
    try {
      name = placeOwned(s.targetDir, tmp, (n) => autoBackupName(now, tag, n), ownedNames(s.targetDir, tag), false).name;
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* 删不掉也就算了（本实例的残骸清扫过了年龄线会收） */
      }
      const msg = `新备份包放不到正式名：${(e as Error).message}`;
      writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
      notifyOnce(appDataRoot, `fail:${msg.slice(0, 60)}`, `自动备份失败：${msg}——**旧包一份都没删**`);
      return { ok: false, error: msg };
    }
    const dest = path.join(s.targetDir, name);
    recordOwned(s.targetDir, tag, appDataRoot, [{ name, size: sizeOf(dest) }], now.getTime());

    // 到这里新包才算数——现在才准轮转（硬前置），而且只轮本实例台账为证的包。
    const rot = rotateAutoBackups(s.targetDir, effectiveKeep(s), ownRe('zip', tag), ownedNames(s.targetDir, tag));
    let bundleFiles: string[] = [];
    let bundleNote = '';
    if (s.repoBundle) {
      const rs = await makeRepoSnapshot(s.targetDir, now, {
        repoRoot: opts.repoRoot ?? PROGRAM_ROOT,
        tag,
        owned: ownedNames(s.targetDir, tag),
      });
      bundleFiles = rs.files;
      bundleNote = rs.ok ? '' : rs.note;
      recordOwned(s.targetDir, tag, appDataRoot, rs.placed, now.getTime());
      // 三件套也只轮本实例的：没有 .git 的实例（安装包版）一份都没落过，也就一份都不删——此前它会按自己的 keep 修剪开发仓库的快照。
      const own = ownedNames(s.targetDir, tag);
      rotateAutoBackups(s.targetDir, effectiveKeep(s), ownRe('bundle', tag), own);
      rotateAutoBackups(s.targetDir, effectiveKeep(s), ownRe('patch', tag), own);
      rotateAutoBackups(s.targetDir, effectiveKeep(s), ownRe('untracked', tag), own);
    }
    // 把刚轮转走的名字从台账里剔掉（只剔盘上真没了的）。
    recordOwned(s.targetDir, tag, appDataRoot, [], now.getTime());
    writeBackupState(appDataRoot, {
      lastAt: now.getTime(),
      lastPackedAt: now.getTime(),
      lastRunDay: day,
      lastFile: dest,
      lastBytes: meta.totalBytes,
      lastFileCount: meta.fileCount,
      lastHash: hash,
      lastError: bundleNote ? `仓库快照未完成：${bundleNote}（数据包正常）` : '',
      lastNotifiedKey: '', // 备成功＝上一轮的发作结束，下次再出问题要能再喊一次
    });
    log.info(
      `自动备份完成：${name}（${meta.fileCount} 个文件，${Math.round(meta.totalBytes / 1024 / 1024)}MB）` +
        `${rot.deleted.length ? `；轮转删了 ${rot.deleted.length} 份旧包` : ''}` +
        `${bundleFiles.length ? `；仓库快照 ${bundleFiles.join('、')}` : ''}`,
    );
    return { ok: true, file: dest, bytes: meta.totalBytes, fileCount: meta.fileCount, rotated: rot.deleted, bundleFiles, note: bundleNote };
  } catch (e) {
    const msg = (e as Error).message;
    writeBackupState(appDataRoot, { lastAt: now.getTime(), lastRunDay: day, lastError: msg });
    return { ok: false, error: msg };
  } finally {
    leave();
  }
}

/** 60 秒定时器的唯一入口：到点就跑；顺带看一眼「太久没备份」。任何异常都吞在这里，绝不连累别的功能。 */
export async function tickBackup(appDataRoot: string, now: Date = new Date()): Promise<void> {
  try {
    const s = readBackupSettings(appDataRoot);
    const st = readBackupState(appDataRoot);
    if (dueNow(s, st, now)) await runBackupOnce(appDataRoot, { settings: s, reason: 'schedule', now });
    // 超期看护只管**开着自动备份**的实例（2026-09-19 改：自动备份默认关闭之后，关着就是用户的选择——
    //   天天推「已经 N 天没备份」只会打扰人）。开着却久久没备成（悄悄失败）才喊，这才是它要防的事。
    if (!s.enabled) return;
    const status = backupStatus(appDataRoot, now);
    // 「从来没备份过」的提醒从**第一次看到这套看护**起算：刚装好/刚升级就先喊一嗓子纯属打扰
    //   （今晚到点自然就会备一份）。界面上的红徽章照旧当场就红——那是信息，不是骚扰。
    const st2 = readBackupState(appDataRoot);
    let firstSeenAt = st2.firstSeenAt;
    if (!firstSeenAt) {
      firstSeenAt = now.getTime();
      writeBackupState(appDataRoot, { firstSeenAt });
    }
    const neverBackedUpTooLong = now.getTime() - firstSeenAt > s.overdueDays * 86_400_000;
    if (status.overdue && (status.daysAgo !== null || neverBackedUpTooLong)) {
      const key = status.daysAgo === null ? 'overdue:never' : `overdue:${status.daysAgo}`;
      const head = status.daysAgo === null ? '还从来没有自动备份过' : `已经 ${status.daysAgo} 天没有备份了`;
      notifyOnce(
        appDataRoot,
        key,
        `⚠️ OwlAgent 数据备份提醒：${head}。` +
          `建议现在就到「设置 → 数据与备份」点一下「立即备份」；目标目录：${s.targetDir}`,
      );
    }
  } catch (e) {
    log.warn('自动备份轮询出错（不影响其它功能）：' + (e as Error).message);
  }
}
