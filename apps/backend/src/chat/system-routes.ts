import { Router, type Request } from 'express';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import iconv from 'iconv-lite';
import { execFile as nodeExecFile, spawn, spawnSync } from 'node:child_process';
import { requireAuth, getAuth } from '../auth/middleware.js';
import { createLogger, redact } from '../core/logger.js';
import { getSystemProxy, proxyStatus, setUiProxy } from '../core/proxy.js';
import { connectVpn, disconnectVpn, probeVpn, reconnectVpn, setVpnSystemProxy, vpnStatus } from '../net/vpn.js';
import { ProcessGuard, readSupervisorLock, type SupervisorLockState } from '../runtime/process-guard.js';
import { backupStatus, settingsFile, stateFile } from '../admin/backup-scheduler.js';
import { diskSnapshot } from '../core/disk-monitor.js';
import { platformHints } from '../core/platform/hints.js';
import { PROGRAM_ROOT, resolveAgentDataRoot, resolveAppDataRoot } from '../config/paths.js';
import { hasShutdownHandler, requestShutdown } from '../core/runtime-scope.js';
import { ackLastAbnormalExit } from '../runtime/last-exit.js'; // ★T11：上次异常退出的「知道了」
import { isLocalPeer } from '../server/proxy-protocol.js';
import { installFacts } from '../runtime/install-guard.js';
import { registerAutostartProbe } from '../runtime/autostart-probe.js'; // 开机自启状态探针（提醒逻辑经它共用同一处判断）

const log = createLogger('system-routes');

/**
 * 系统路由族（/system/restart-backend 一键重启 + /system/autostart 开机自启开关 + T94 /system/shutdown 本机关停）——
 * 2026-08-22 从 chat/routes.ts 等价拆出（方案 7.7 第六片）：原位挂载（r.use）·注册顺序不变。
 * 重启/自启是仅管理员的机器级动作，自带角色闸（不走 requirePermission）；
 * 关停接口不走登录令牌——它是给停止脚本/监督器用的机器级入口，闸是「回环地址 + 守卫令牌」。
 */

/**
 * T94：关停接口要回答「现在有多少活在跑」（jobs）并在保底路径上冲刷会话（conversations）。
 * 两个依赖都可缺省——老调用方/单元测试不传时按「0 个活」处理，既有行为逐字节零回归。
 */
export interface SystemRouterDeps {
  jobs?: { activeCount(): number };
  conversations?: { flushNow(): void };
  /** 仅供测试：换掉 macOS / Linux 的自启查询，绝不碰真机的登录项。 */
  posixAutostart?: () => Promise<PosixAutostart>;
}

/** 关停等待上限（毫秒）：默认 10 分钟，可配 OWLAGENT_SHUTDOWN_WAIT_MS（0＝不等，立刻冲刷退出）。 */
function shutdownWaitMsFromEnv(): number {
  const v = Number(process.env.OWLAGENT_SHUTDOWN_WAIT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 600_000;
}

// ══════ P4 · 本机健康读数（GET /system/health 用）══════

interface HealthDomainMeta { id: string; label: string; segment: string; source: string; why: string }
interface HealthRegistry {
  domains: HealthDomainMeta[];
  classify: ((id: string, fact: unknown) => string) | null;
  lockVerdict: ((prev: unknown, nowMs: number, alive: boolean, selfPid: number) => { take: boolean; why: string }) | null;
  error: string;
}

/**
 * 健康域注册表的唯一真源是 `scripts/health-domains.mjs`：启动链断言脚本
 * （scripts/startup-check.mjs）必须能跑在**还没构建**的仓库上，判据只能落在 .mjs 里。
 * 后端这一侧按 PROGRAM_ROOT 运行时动态加载**同一份**，绝不在这里另抄一份判据。
 * （tsconfig 的 rootDir 是 src，静态 import 跨不出去，所以用 import(file://…)。）
 * 加载不到＝这一整块读数没验到：如实把原因交出去、各域落 unverified，绝不崩、也绝不假绿。
 */
let registryCache: HealthRegistry | null = null;
/**
 * 程序根。`OWLAGENT_HOME` 的解析口径与 src/config/paths.ts 逐字相同，
 * 只是**在调用时读**而不是在 import 时读——这样「程序根指到别处」（打包版漏拷 health-domains.mjs、
 * 安装包布局 <安装根>\app）才有办法被用例真跑到。生产上环境变量不会在运行中变，两种读法结果相同。
 * 本文件里凡要「程序根」的地方（健康域注册表、找启动器）都走这一处，别再各写一份。
 */
function programRootNow(): string {
  const home = process.env.OWLAGENT_HOME;
  return home ? path.resolve(home) : PROGRAM_ROOT;
}
/** 注册表文件位置（程序根口径见 programRootNow）。 */
function healthRegistryFile(): string {
  return path.join(programRootNow(), 'scripts', 'health-domains.mjs');
}
async function loadHealthRegistry(): Promise<HealthRegistry> {
  if (registryCache) return registryCache;
  const file = healthRegistryFile();
  // 报错文案里**只给相对路径**（scripts/health-domains.mjs），绝对路径一律不出这个接口；
  // 异常原文（Cannot find module 'C:\…' imported from D:\…）再过一道 scrubPaths。
  const rel = 'scripts/health-domains.mjs';
  try {
    const mod = (await import(pathToFileURL(file).href)) as {
      HEALTH_DOMAINS?: HealthDomainMeta[];
      classifyDomain?: (id: string, fact: unknown) => string;
      lockVerdict?: (prev: unknown, nowMs: number, alive: boolean, selfPid: number) => { take: boolean; why: string };
    };
    if (!Array.isArray(mod.HEALTH_DOMAINS) || typeof mod.classifyDomain !== 'function') {
      registryCache = { domains: [], classify: null, lockVerdict: null, error: `健康域注册表形状不对：${rel}` };
      return registryCache;
    }
    registryCache = {
      domains: mod.HEALTH_DOMAINS,
      classify: mod.classifyDomain,
      lockVerdict: typeof mod.lockVerdict === 'function' ? mod.lockVerdict : null,
      error: '',
    };
  } catch (e) {
    registryCache = {
      domains: [],
      classify: null,
      lockVerdict: null,
      error: `读不到健康域注册表（${rel}）：${scrubPaths((e as Error).message).slice(0, 200)}`,
    };
  }
  return registryCache;
}

/** 仅供测试：清掉注册表缓存（换 PROGRAM_ROOT 夹具时用）。 */
export function __resetHealthRegistryForTest(): void {
  registryCache = null;
}

/**
 * schtasks 子进程调用的**可注入接缝**（默认＝真的 execFile，生产路径一个字节没变）。
 * 为什么要它：taskStateAsync 里那条 `resolve(null)`（5 秒超时被掐断 ⇒ 没查成 ⇒ unverified）
 * 真机上要计划任务服务真卡住才碰得到。上一轮实测把它改成 `resolve(false)`（＝「查了，没有」）→ 44/44 全绿，
 * 也就是说「超时 → 未验、不冒充『没装』」这句回执当时只靠读代码、没有行为证据。
 *
 * ★ 这个可换的槽位**仍旧叫 execFile**（真实现从 node:child_process 以 nodeExecFile 引进来）：
 *   test/regression-packaging.test.ts 的「运行资源清单门禁」按字面量 `execFile(` 数子进程资源点，
 *   改名成 execFileImpl 会让这一处子进程**从清单里消失**（实测：登记 3 处 → 实测 2 处，当场红）。
 *   这里是真会起子进程的地方，就该让那份清单继续数得到它。
 */
type SchtasksExec = (
  cmd: string,
  args: string[],
  opts: { timeout: number; windowsHide: boolean },
  cb: (err: unknown) => void,
) => void;
let execFile: SchtasksExec = nodeExecFile as unknown as SchtasksExec;
/** 仅供测试：换掉 schtasks 的子进程调用（传 null 还原成真的 execFile）。 */
export function __setSchtasksExecForTest(fn: SchtasksExec | null): void {
  execFile = fn ?? (nodeExecFile as unknown as SchtasksExec);
}

/**
 * 持锁监督器还在不在服务：判据走 scripts/supervisor-policy.mjs 的 lockVerdict（与监督器自己接管用的同一把尺）。
 * 已知口径差（如实写明，不含糊）：readSupervisorLock 的返回里只有 heartbeatAt、没有 startedAt，
 * 所以**老格式锁**（T91 之前、锁里没有 heartbeatAt）在这里一律判「该接管」；
 * 启动链脚本读得到 startedAt，对老格式锁按 startedAt 算。当前监督器每 10 秒写一次 heartbeatAt，
 * 两边对**带 heartbeatAt 的锁**判定相同——差别只在老格式锁这一种上。
 * 注册表加载不到时返回 null＝没判成（调用方按 unverified 处理，绝不默认成「在服务」）。
 */
function lockTakeover(reg: HealthRegistry, lock: SupervisorLockState, nowMs: number): boolean | null {
  if (!reg.lockVerdict) return null;
  return reg.lockVerdict({ pid: lock.pid, heartbeatAt: lock.heartbeatAt }, nowMs, lock.alive, process.pid).take;
}

/**
 * 路径脱敏：绝对路径不进这个接口的回体。判据是**按形态**的，不是「某几个目录名的白名单」。
 *
 * 语料从**产品真会产出什么**倒推：backup-scheduler.ts 里所有会写进 lastError 的分支
 * （validateTargetDir 的每一支、path-guard 的三条写红线、fs 各类 errno 的 message、
 *  打包/快照失败的原文）逐条抄进 apps/backend/test/unit/system-health-route.test.ts 的 PATH_CORPUS。
 *
 * 五条规则（2026-09-08 第 3 轮补齐①③④；第 4 轮把①的前置排除收回来、并补了②'）：
 *   ① 双分隔符起头：`\\NAS\share`、`\\?\C:\…`、以及**正斜杠 UNC** `//NAS/share`
 *      （第 2 轮漏的：`EPERM: open //NAS-P4/owl备份/2026.zip` 整条出接口）。
 *      前置排除**只有 ASCII 冒号**（防 `http://` 这类协议头被拦腰砍）——第 3 轮这里跟③共用了
 *      「字母/数字/点/连字符/下划线/斜杠也排除」的前置条件，于是 `dir\\NAS\share`、`3\\NAS\share`、
 *      `v1.\\NAS\share`、`-\\NAS\share`、`_\\NAS\share`、`备份目录abc\\NAS\owl\x.zip` 六种
 *      「紧贴前一个词」的 UNC **整条出接口**（第 4 轮复核真跑路由逐条实测），是**覆盖面变小**、违铁律 0；
 *   ②  Windows 盘符：<字母>:\ 或 <字母>:/；前面是字母的不算——那是 http:// 这类协议头；
 *   ②' **反斜杠多段路径**（第 4 轮新增，前置**无任何排除**）：`\NAS\share`、`目标目录:\NAS\备份`、
 *      `dir\NAS\share`、`备份目录abc\NAS\owl\x.zip`。
 *      为什么它敢不设前置排除：反斜杠在人话里几乎不出现（`读/写`、`3/4`、`账号/会话` 这些误伤全是**正**斜杠），
 *      所以「两段反斜杠」这个形态本身就足以判定是路径。③ 的前置排除只保护正斜杠那一侧；
 *   ③ **多段**正斜杠/单反斜杠绝对路径：以 / 或 \ 开头、至少两段。
 *      紧贴在字母/数字/冒号/点/斜杠/连字符后面的不算——那是 URL 的路径部分或 and/or 这类词。
 *   ④ **单段**绝对路径：`/backups`、`/data`、`/Volumes`、`\backups`。
 *      第 2 轮的 POSIX 规则要求「至少两段」，于是 validateTargetDir 的原话
 *      `这个目录写不进去：EACCES: permission denied, mkdir '/backups'` 整条出接口。
 *      单段的门槛更严：**前面必须是行首或一个停止符**（空白 / 引号 / 中文全角标点）。
 *      不这么收紧的话，`读/写权限不足`、`3/4` 这类人话会被拦腰替换掉——那是另一种能力弱化。
 * ①②②'③都允许**路径中间含空格**（Program Files、Application Support 是真实存在的目录名）：
 * 空格只在「后面那一段还带路径分隔符」时才吃进去；不带就说明路径已经结束、后面是人话，原样留着。
 * 单段那条不吃空格（一个段就是一个词，吃空格必然把后面的人话一起吞掉）。
 * 收尾字符：引号、中文全角标点、行尾。
 *
 * **已知会多替换（宁可多替换、绝不漏路径；2026-09-08 真跑路由验过）**：
 *   · 空格后面跟一个斜杠开头的词，一律按单段绝对路径替换——命令行开关 `schtasks /Query`、
 *     `powershell -File /x` 里的 `/Query`、`/x` 都会变成 `<路径已隐去>`。
 *     所以本接口沿途的**静态文案**里别写 `/开关` 形态（health-domains.mjs 的 autostart.source 为此改过一次）；
 *   · 中文后面跟「两段及以上」的斜杠词组也会被替换——path-guard.ts 的原话
 *     `这是本产品的账号/会话/凭据库文件…` 实测变成 `这是本产品的账号<路径已隐去>…`。
 *     它跟必须认出来的 `目录/srv/owl/backup.zip` 形态完全一样，判据分不开。
 *     **这条不是这一轮引入的**：第 2 轮的两段式判据同样会替换它。语料见
 *     system-health-route.test.ts 的 OVER_REDACT_CORPUS（那里把当前行为逐条钉住了）。
 * **已知认不出（第 4 轮真跑路由逐条测过，确实认不出）**：
 *   · ③ 的前置排除集是为了不误伤 URL，代价是**正斜杠**多段路径紧贴在字母/数字/冒号/点/斜杠/连字符
 *     后面时会被放过——实测两条：`目录:/srv/owl/backup.zip`、`dir/srv/owl/backup.zip` 原样留在回体里。
 *     紧贴在中文后面的（`目录/srv/owl/backup.zip`）认得出，因为中文不在那个前置排除集里。
 *     反斜杠那一侧（`dir\NAS\share`）由②'管，不受这条限制；
 *   · 单段路径**紧贴在非停止符后面**（`目录/backups`、`见/data`）同样放过——那是为了不误伤 `读/写`
 *     付的代价，两者共用同一条前置条件，不可能只留一半。
 */
const PATH_STOP = String.raw`\s"'（）【】《》，。：；！？、`;
/** 路径体：一段段非停止符；段间空格只在「下一段还带 \ 或 /」时才吃。 */
const PATH_BODY = String.raw`(?:[^${PATH_STOP}]+(?: (?=[^${PATH_STOP}]*[\\/]))?)*`;
/** 单个路径段：既不含分隔符，也不含停止符。 */
const PATH_SEG = String.raw`[^${PATH_STOP}\\/]+`;
/** 「前面不是这些字符」＝不在 URL 的路径部分里、不在别的路径中间（只给正斜杠那一侧的③用）。 */
const NOT_INSIDE = String.raw`(?<![A-Za-z0-9:._\\/-])`;
/** 「前面是行首或一个停止符」——单段绝对路径的严格门槛（见上面「已知会多替换」）。 */
const AFTER_STOP = String.raw`(?<![^${PATH_STOP}])`;
/** 双分隔符 UNC：前置只排除 ASCII 冒号（`http://`），别的一律照抓（第 4 轮把覆盖面收回来）。 */
const UNC_RE = new RegExp(String.raw`(?<!:)[\\/]{2}` + PATH_BODY, 'g');
const WIN_RE = new RegExp(String.raw`(?<![A-Za-z])[A-Za-z]:[\\/]` + PATH_BODY, 'g');
/** 反斜杠多段路径：**前置无排除**（反斜杠不出现在人话里，见上面②'）。 */
const BACKSLASH_RE = new RegExp(String.raw`[\\]+` + PATH_SEG + String.raw`[\\/]` + PATH_BODY, 'g');
const MULTI_RE = new RegExp(NOT_INSIDE + String.raw`[\\/]` + PATH_SEG + String.raw`[\\/]` + PATH_BODY, 'g');
const SINGLE_RE = new RegExp(AFTER_STOP + String.raw`[\\/]` + PATH_SEG, 'g');
function scrubPaths(text: string): string {
  // 顺序要紧：先吃掉长的（双分隔符 → 盘符 → 反斜杠多段 → 正斜杠多段），剩下的才交给单段那条，
  // 否则单段会把 `//NAS/share` 的第二个斜杠当成自己的起点、只替换一半。
  // 盘符排在反斜杠多段前面：`C:\Program Files\OwlAgent\data` 要连盘符一起吃掉，不留一个孤零零的 `C:`。
  return String(text)
    .replace(UNC_RE, '<路径已隐去>')
    .replace(WIN_RE, '<路径已隐去>')
    .replace(BACKSLASH_RE, '<路径已隐去>')
    .replace(MULTI_RE, '<路径已隐去>')
    .replace(SINGLE_RE, '<路径已隐去>');
}

/**
 * 一份 JSON 文件此刻的状态，**四态分开**：
 *   miss  还没有这个文件（没配过）
 *   empty 文件在、内容是 0 字节／全空白——本仓自己定义的「半写事故」现场（磁盘满 / 断电 / 安全软件干预）
 *   bad   文件在、读不懂
 *   ok    读到了
 * 刻意**不经 core/safe-store.ts 的 readJsonSafe**，两个理由：
 *   ① 那条路对空文件是「留证 + 回退默认值、不抛」，于是半写事故会被这个接口读成健康
 *      （2026-09-08 实测：backup-settings.json 写成 0 字节 → 本接口 backup 域 verdict=pass、
 *      读数「已开启·0 天前落过包」，而同目录同时刻 scripts/startup-check.mjs --dry 给的是 unverified）；
 *   ② 它每读一次空文件就往数据根写一个 `.empty-<时间戳>` 留证件——这是个**只读**接口，
 *      管理员每刷新一次面板就丢下两个文件（settings 被 backupStatus 与 isDefaultTargetDir 各读一次），
 *      而这块面板存在的意义之一正是诊断磁盘紧张。这里只读不写。
 */
type JsonFileState = 'miss' | 'empty' | 'bad' | 'ok';
function jsonFileState(file: string): JsonFileState {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'miss' : 'bad';
  }
  if (raw.trim() === '') return 'empty';
  try {
    JSON.parse(raw);
    return 'ok';
  } catch {
    return 'bad';
  }
}

/**
 * 备份事实（口径与 scripts/health-domains.mjs 的 backup 域对齐；targetDir / lastFile 一律不出这个接口）。
 *
 * `status` 是**可注入依赖**（默认＝真的 backupStatus）：下面那个 catch 是「读备份状态时自己炸了」的现场，
 * 真机上要靠 settings 里塞个非字符串 targetDir 之类的怪值才碰得到，没夹具就等于零覆盖。
 * 上一轮实测：把这个 catch 改成 `return { readable:true, overdue:false }`（坏了→报健康）→ 44/44 全绿。
 */
export function backupFacts(appDataRoot: string, status: typeof backupStatus = backupStatus): Record<string, unknown> {
  // 先自己看一眼两个文件的状态：半写/坏文件 ⇒ 这一整块读数就是**没读到**，如实落 unverified。
  // 「两个都还没有」是 miss，不是读不到——那是「没配过」，按 backup-scheduler 的缺省口径照常算。
  const broken = ([
    ['备份设置', jsonFileState(settingsFile(appDataRoot))],
    ['备份状态', jsonFileState(stateFile(appDataRoot))],
  ] as [string, JsonFileState][])
    .filter(([, st]) => st === 'empty' || st === 'bad')
    .map(([name, st]) => `${name}${st === 'empty' ? '是空文件（半写事故）' : '读不懂'}`);
  if (broken.length) return { readable: false, reason: broken.join('；') };
  try {
    const s = status(appDataRoot);
    const err = String(s.lastError || '');
    return {
      readable: true,
      enabled: s.enabled,
      overdue: s.overdue,
      daysAgo: s.daysAgo,
      overdueDays: s.overdueDays,
      lastPackedAt: s.lastPackedAt,
      nextAt: s.nextAt,
      targetDirIsDefault: s.targetDirIsDefault,
      lastError: err,
      // 上一轮到底落没落成包：成功路径会把 lastPackedAt 更成本轮 lastAt，失败路径只更 lastAt。
      packFailed: !!err && s.lastPackedAt !== s.lastAt,
      // 原文不出：只给「有没有失败」+ 一段经路径脱敏的摘要（ENOENT/EPERM 一类必带完整路径）。
      lastErrorPresent: !!err,
      lastErrorBrief: err ? scrubPaths(err).slice(0, 80) : '',
    };
  } catch (e) {
    return { readable: false, reason: scrubPaths((e as Error).message).slice(0, 120) };
  }
}

/**
 * 磁盘快照的**可注入接缝**（默认＝真的 diskSnapshot，生产路径一个字节没变）。
 * 为什么要它：`diskReading` 里那条 `if (f.known !== true) return '本机取不到磁盘余量…'`
 * 在路由这条路上真机永远走不到（开发机的盘都采得到）。上一轮实测把它关成 `if (false)`
 * → 三份门禁 59/59 全绿，也就是「探不到时面板说什么」这句回执当时没有任何行为证据。
 * 现在夹具直接喂一份 `known:false` 的快照，把那条路真跑一遍（见 system-health-route.test.ts）。
 */
let diskSnapshotImpl: typeof diskSnapshot = diskSnapshot;
/** 仅供测试：换掉磁盘快照来源（传 null 还原成真的 diskSnapshot）。 */
export function __setDiskSnapshotForTest(fn: typeof diskSnapshot | null): void {
  diskSnapshotImpl = fn ?? diskSnapshot;
}

/**
 * 磁盘事实：只出档位与最紧张那块盘的余量数字，**目录与卷标一律不出**（那是绝对路径）。
 * `snapshot` 是**可注入依赖**（默认＝上面那个可换的槽位）：catch 是「探磁盘时自己炸了」的现场，
 * 真机上要网络盘/容器挂载才碰得到。上一轮实测：把这个 catch 改成 `known:true, tier:'ok'`
 * （坏了→报健康）→ 44/44 全绿。
 *
 * ★ 同一逻辑的第二份实现（如实登记，2026-09-08 第 4 轮）：
 *   apps/backend/src/core/disk-monitor.ts:277 有一个 `worstSample`，口径是「**档位**最差的；同档取可用量最小的」。
 *   它**没有 export**，而 disk-monitor.ts 不在本卡的硬文件范围里，所以这一轮没能直接复用（不是不想）。
 *   两份口径的差别是有意的、也是**能对得上账**的：面板这一行的档位取自 `snap.tier`
 *   （mergeSamples 已经按「最差档」合过），这里只负责挑**数字**给那个档位配读数，
 *   所以按「可用量最小」挑就够了，而且更贴合「最紧张那块盘还剩多少」这句话。
 *   比较方向由 system-health-route.test.ts 的「两根盘（一满一空）」注入用例钉住：
 *   把 `<` 写成 `>`，面板就会拿**最宽裕**那块盘的数字冒充最紧张那块——那条用例当场红。
 */
export function diskFacts(snapshot: typeof diskSnapshot = diskSnapshotImpl): Record<string, unknown> {
  try {
    const snap = snapshot();
    const known = snap.samples.filter((s) => s.known);
    let worst: { freeBytes: number; totalBytes: number; ratio: number } | null = null;
    for (const s of known) if (!worst || s.freeBytes < worst.freeBytes) worst = { freeBytes: s.freeBytes, totalBytes: s.totalBytes, ratio: s.ratio };
    return { known: snap.known, low: snap.low, tier: snap.tier, roots: snap.samples.length, worst };
  } catch (e) {
    return { known: false, tier: null, reason: scrubPaths((e as Error).message).slice(0, 120) };
  }
}

const gbText = (n: unknown): string => `${(Number(n) / 1e9).toFixed(1)}GB`;

/** 备份读数的人话（面板直接显示；不含目录、不含文件名）。 */
function backupReading(f: Record<string, unknown>): string {
  if (f.readable !== true) return `读不到备份状态（${String(f.reason || '原因不明')}）`;
  const head = `${f.enabled ? '已开启' : '开关关着'}·${f.daysAgo === null ? '从没真落过包' : `${String(f.daysAgo)} 天前落过包`}·超期线 ${String(f.overdueDays)} 天`;
  if (!f.lastErrorPresent) return head;
  return `${head}·上轮${f.packFailed ? '没落成包' : '落成了包但有附带提示'}：${String(f.lastErrorBrief)}`;
}

/** 磁盘读数的人话。 */
function diskReading(f: Record<string, unknown>): string {
  if (f.known !== true) return `本机取不到磁盘余量${f.reason ? `（${String(f.reason)}）` : '（网络盘 / 容器挂载 / 老内核）'}`;
  const w = f.worst as { freeBytes: number; totalBytes: number; ratio: number } | null;
  const num = w ? `剩 ${gbText(w.freeBytes)} / ${gbText(w.totalBytes)}（${Math.round(w.ratio * 1000) / 10}%）·` : '';
  return `${num}档位 ${String(f.tier)}`;
}

/** scripts/posix-autostart.mjs 的接口。on 为 null＝没查成，不等于没开启。foreign：自启是另一份安装开的，它在哪里。note：要告诉用户的提醒。 */
export interface PosixAutostart {
  status(): Promise<{ on: boolean | null; mechanism: string; detail: string; foreign?: string; note?: string }>;
  enable(): Promise<PosixAutostartDone>;
  disable(): Promise<PosixAutostartDone>;
}
interface PosixAutostartDone { ok: boolean; mechanism: string; foreign?: string; note?: string; error?: string }

// ══════ 启动器布局（一键重启 + 开机自启共用）══════

/**
 * 各部署形态的「停止脚本 + 启动器」文件名——**唯一真源**：一键重启（找得到这一对＝有看护会把后端拉回来）
 * 与开机自启（打包版把启动项指到安装根里的启动器）共用这一份。
 * 2026-09-10 打包审查第 11/20 条：一键重启原先只认桌面启动器名，而自启名单里又列了云服务器版——两份名单各漏一截，
 * 云端包的「一键重启后端生效」因此**永远** 500。云端两种启动器其实都会在后端退出后把它拉回来：
 *   IP 直连版＝后台 vbs 看护（退出即按退避重拉）；HTTPS 域名版＝前台窗口的自动重启环（后端退出 → 前置代理退出 → 启动器重跑）。
 * packaged：true＝安装包的启动器（安装根下还同时有随包 node：runtime\node）；false＝仓库 / 开发版。
 * 包启动器的先后＝开机自启时挑哪一支：桌面 → 云端 IP 直连 → 云端 HTTPS 域名版
 * （云端包里两支都在时照旧挑 IP 直连版，与改动前逐字相同）。
 */
export const LAUNCHER_PAIRS: ReadonlyArray<{ readonly stop: string; readonly start: string; readonly packaged: boolean }> = [
  { stop: '停止.cmd', start: '双击看首屏.cmd', packaged: false },
  { stop: '停止 OwlAgent.cmd', start: '启动 OwlAgent.cmd', packaged: true },
  // 云端包的启动器现在叫这两个名字（见 scripts/build-cloud-package.ps1）；后面两行是旧包的名字，已装出去的还在用。
  { stop: '停止 OwlAgent.cmd', start: '启动 OwlAgent-云服务器.cmd', packaged: true },
  { stop: '停止 OwlAgent.cmd', start: '启动 OwlAgent-HTTPS反向代理.cmd', packaged: true },
  { stop: '停止 OwlAgent.cmd', start: '启动 OwlAgent-云服务器版.cmd', packaged: true },
  { stop: '停止 OwlAgent.cmd', start: '启动 OwlAgent-HTTPS域名版.cmd', packaged: true },
];

/**
 * 找启动器的候选目录（按先后、去重）：程序根 → 程序根的上一层 → 当前工作目录往上三层（原有口径原样保留）。
 * ★ 为什么不能只看 process.cwd()（打包审查第 3/14 条）：桌面包改走 Node 监督器后，监督器起后端用的是
 *   cwd＝ROOT＝<安装根>\app，而启动器、runtime\node 都在 <安装根>。于是「cwd 下有没有启动器」永远答「没有」，
 *   开机自启把安装包判成开发版，写出一条指向 <安装根>\app\run-backend-hidden.vbs（不存在）的启动项——
 *   设置页照样显示「已开」，重启后后端却没人拉起。程序根由模块位置 / OWLAGENT_HOME 反推，不随 cwd 漂，
 *   所以先看它和它的上一层（与 scripts/supervisor.mjs 找 starting.html 的 STARTING_DIR 同一个思路）。
 */
export function launcherSearchRoots(): string[] {
  const home = programRootNow();
  const cwd = process.cwd();
  const list = [home, path.dirname(home), cwd, path.resolve(cwd, '..'), path.resolve(cwd, '../..'), path.resolve(cwd, '../../..')];
  return [...new Set(list.map((p) => path.resolve(p)))];
}

/** 一键重启的前提：候选目录里有**成对**的停止脚本 + 启动器（任一形态）。一对都没有返回 null。 */
export function findRestartLaunchers(
  roots: readonly string[] = launcherSearchRoots(),
): { dir: string; stop: string; start: string } | null {
  for (const dir of roots) {
    for (const pr of LAUNCHER_PAIRS) {
      if (fs.existsSync(path.join(dir, pr.stop)) && fs.existsSync(path.join(dir, pr.start))) {
        return { dir, stop: pr.stop, start: pr.start };
      }
    }
  }
  return null;
}

/**
 * 安装包布局：某个候选目录下**同时**有随包 node（runtime\node）和一支包启动器——两样都在才算安装根。
 * 返回那支启动器的完整路径；不是安装包布局返回 null（仓库里没有 runtime\node，开发版永远走不到这里）。
 */
export function findPackagedLauncher(roots: readonly string[] = launcherSearchRoots()): string | null {
  for (const root of roots) {
    if (!fs.existsSync(path.join(root, 'runtime', 'node'))) continue;
    for (const pr of LAUNCHER_PAIRS) {
      if (!pr.packaged) continue;
      const f = path.join(root, pr.start);
      if (fs.existsSync(f)) return f;
    }
  }
  return null;
}

/**
 * 开发 / 回落分支要从**当前实例身上**带进登录自启项的环境变量（打包审查第 3/14 条）：
 * 登录时没有启动器替后端设这几样。缺了 OWLAGENT_PYTHON，引擎就按 PATH 去找 python——
 * 同事电脑多半没装，对话、出文档等引擎能力整片挂掉，而双击启动器起的后端却是好的，极难排查。
 * 只带当前实例**真带着**的：没带的不编一个值出来（开发机本来就靠默认口径跑）。
 */
const STARTUP_CARRY_ENV = ['OWLAGENT_HOME', 'OWLAGENT_PYTHON', 'OWLAGENT_FRONTEND_DIST'] as const;

/**
 * 安装包的登录自启项全文。点过「停止」就不叫起：启动器是给人双击用的，见到停止标记会删掉它照常启动，所以要在这里先看。
 * 停止标记的位置按启动器所在目录算，与启动器自己设的数据目录是同一处。
 */
function packagedStartupCmd(launcher: string, legacy = false): string {
  const stop = path.join(path.dirname(launcher), 'data', 'app', 'backend.stop');
  // 普通路径保持原样。目录名里的 %变量% 和 !变量! 不能指向另一份安装。
  // 批处理先还原字面百分号。子命令只取一次完整路径，不再用 call 二次展开。
  const lines = !legacy && /[%!]/.test(launcher) ? [
    'setlocal DisableDelayedExpansion',
    `if exist "${stop.replaceAll('%', '%%')}" exit /b 0`,
    `set "OWLAGENT_LOGIN_CMD=${launcher.replaceAll('%', '%%')}"`,
    'start "" /min cmd /d /v:off /s /c ""%%OWLAGENT_LOGIN_CMD%%""',
  ] : [
    `if exist "${stop}" exit /b 0`,
    `start "" /min cmd /d /c call "${launcher}"`,
  ];
  return [
    '@echo off',
    'rem OwlAgent logon autostart (turned on in Settings): wake the launcher in the install root.',
    'rem The launcher sets up the bundled runtime itself and decides hot / starting / cold start.',
    'rem Stop was pressed - stay stopped until the user starts OwlAgent again.',
    ...lines,
    '',
  ].join('\r\n');
}

/**
 * 登录自启项（写进 Windows 启动文件夹的 OwlAgent.cmd）的全文。
 * 按 GBK + CRLF 写盘（由调用方 iconv 编码）：cmd 在中文 Windows 按 GBK 解读，而启动器文件名本身就是中文、
 * 安装路径也常带中文——**路径里的中文是躲不掉的**；除路径以外一律纯 ASCII（注释也是），
 * 不带 BOM、不切码页、没有标签与跳转（脚本外壳规矩，见 scripts/script-shell-gate.mjs 文件头）。
 * @param supervisorMjs 监督器脚本位置（与看护计划任务共用 createSystemRouter 里那一处真源）
 */
export function startupCmdFor(supervisorMjs: string): string {
  // 安装包：自启项只唤起安装根里的启动器——随包 node / python / 前端产物的环境变量、
  // 「在跑 / 正在起 / 冷启动」的判定、开首屏，全在启动器里（与同事双击启动器是同一条链），这里一样都不另写。
  // ★ 唤起写成 `cmd /d /c call "<启动器>"`，不写成 `start "" /min "<启动器>"`：后者对 .cmd 实际跑的是
  //   `cmd.exe /K "<启动器>"`（2026-09-10 本机实测进程命令行），而仓库那份单一模板启动器以 `exit /b 0` 收尾，
  //   /K 下窗口不关——每次登录任务栏里都会留一个最小化的黑窗口。/c 跑完即关。
  //   `call` 放在最前：/c 后面的串若以引号开头，路径里带 & ( ) 时 cmd 会把首尾引号剥掉、路径当场断开
  //   （本机实测 `A&B (x86) 中文 安装根\启动 OwlAgent.cmd` 这种路径照样唤起成功、窗口照样关掉）。
  //   `cmd` 这个词由 start 换成 %COMSPEC%，不会捡到启动文件夹里冒名的 cmd.exe；/d 不跑注册表里的自动运行命令。
  const pkgLauncher = findPackagedLauncher();
  if (pkgLauncher) return packagedStartupCmd(pkgLauncher);
  // 仓库 / 开发版：直接拉起监督器（带数据根环境变量），不开浏览器（开发者自己开）。
  const vbs = launcherSearchRoots()
    .map((d) => path.join(d, 'run-backend-hidden.vbs'))
    .find((p) => fs.existsSync(p)) ?? path.join(process.cwd(), 'run-backend-hidden.vbs');
  const nodeExe = process.execPath; // 用当前实例的 node，绝不赌登录时 PATH 里恰好有 node
  // 两个数据根都问同一处真源：自己拼一份会和当前实例用的对不上（智能体数据缺省在 %LOCALAPPDATA%，不在用户目录下），
  //   开机自启后看到的就是另一套空数据。
  const appData = resolveAppDataRoot();
  const agentData = resolveAgentDataRoot();
  const port = String(process.env.OWLAGENT_PORT || '8787'); // 跟当前实例实际端口走（不写死）
  const carry = STARTUP_CARRY_ENV.flatMap((k) => {
    const v = process.env[k];
    return v ? [`set "${k}=${v}"`] : [];
  });
  return [
    '@echo off',
    'rem OwlAgent logon autostart (turned on in Settings): start the supervisor only when nothing listens yet',
    'rem and Stop was not pressed - a stopped backend is never revived by this item.',
    'rem Main path = Node supervisor scripts\\supervisor.mjs (kernel singleton, crash forensics, backoff restart);',
    'rem only folders without that script fall back to the vbs guard in the else branch.',
    `set "APP=${appData}"`,
    'if exist "%APP%\\backend.stop" exit /b 0',
    `netstat -ano | findstr ":${port}" | findstr "LISTENING" >nul && exit /b 0`,
    `set "OWLAGENT_APP_DATA=%APP%"`,
    `set "OWLAGENT_AGENT_DATA=${agentData}"`,
    `set "OWLAGENT_PORT=${port}"`,
    ...carry,
    'set "OWLAGENT_LAUNCHER=script"',
    `if exist "${supervisorMjs}" (start "" /min "${nodeExe}" "${supervisorMjs}") else (start "" wscript.exe "${vbs}")`,
    '',
  ].join('\r\n');
}

const VBS_GUARD = 'run-backend-hidden.vbs';

/** 两个 Windows 路径是不是同一个地方：不分大小写和斜杠方向；都在盘上时按真实位置比，换了盘符映射也认得出。 */
function sameWinPath(a: string, b: string): boolean {
  const flat = (p: string): string => {
    let real = p;
    try { real = fs.realpathSync.native(p); } catch { /* 不在这台机器上：按字面比 */ }
    return path.win32.normalize(real).replace(/\\+$/, '').toLowerCase();
  };
  return flat(a) === flat(b);
}

/** 自启项里写着的启动脚本（启动器、监督器或 vbs 看护），和它所在的安装目录。 */
function startupTargets(text: string): Array<{ file: string; home: string }> {
  // start 后面那个空标题 "" 也要配成一对，不然引号会错位
  return [...text.matchAll(/"([^"\r\n]*)"/g)].flatMap(([, quoted]) => {
    // 只还原新启动项里的转义。旧路径本身也可能含有两个连续的百分号。
    const stored = /^OWLAGENT_LOGIN_CMD=(.+)$/i.exec(quoted);
    const file = stored ? stored[1].replaceAll('%%', '%') : quoted;
    const flat = path.win32.normalize(file);
    const dir = path.win32.dirname(file);
    if (/\\scripts\\supervisor\.mjs$/i.test(flat)) return [{ file, home: path.win32.dirname(dir) }];
    return /\\(?:启动 OwlAgent[^\\]*\.cmd|run-backend-hidden\.vbs)$/i.test(flat) ? [{ file, home: dir }] : [];
  });
}

/**
 * 启动文件夹里的自启项是不是另一份**还在**的安装开的，是就返回那一份的位置。自启项的文件名是固定的，两份安装会撞在一起。
 * 与 scripts/posix-autostart.mjs 同一个约定：别人的不抢、不删、不当成自己开启了；那一份已经删掉的不算，认不出来的照旧当自己的。
 * own＝当前安装的目录（安装根和程序根）。
 */
export function foreignStartupHome(text: string, own: readonly string[], exists: (file: string) => boolean = fs.existsSync): string {
  const targets = startupTargets(text);
  if (targets.some((t) => own.some((dir) => sameWinPath(t.home, dir)))) return '';
  return targets.find((t) => exists(t.file))?.home ?? '';
}

/** 一段命令行或脚本里提到的，是不是这份安装的 vbs 看护（早期版本用的，它不写 supervisor.lock）。 */
export function mentionsVbsGuard(text: string, roots: readonly string[] = launcherSearchRoots()): boolean {
  const flat = text.replaceAll('/', '\\').toLowerCase();
  return roots.some((root) => flat.includes(path.win32.join(root, VBS_GUARD).toLowerCase()));
}

/**
 * 启动文件夹里的 OwlAgent.cmd 是不是早期版本写的旧式：直接跑这份安装的 vbs 看护，不经过监督器。
 * 还要确认它用的就是当前这份数据：没写数据目录的旧式用的是缺省位置。对不上的（例如临时数据起的测试实例）一律不碰。
 */
export function isLegacyStartupItem(text: string, appData: string, home: string, roots?: readonly string[]): boolean {
  if (/supervisor\.mjs/i.test(text) || !mentionsVbsGuard(text, roots)) return false;
  const written = [...text.matchAll(/^\s*set\s+"?(?:OWLAGENT_APP_DATA|APP)=([^"\r\n]+)/gim)].map((m) => m[1].trim()).find((v) => !/^%APP%$/i.test(v));
  const fallback = path.win32.join(home, '.owlagent', 'app');
  return sameWinPath(written ? written.replace(/%USERPROFILE%/gi, () => home) : fallback, appData);
}

/**
 * 启动时要不要把已有的自启项换成现在的写法：要换就返回新的全文，不用换返回 null。只换这份安装自己的旧写法：
 *  · 直接跑 vbs 看护的（见 isLegacyStartupItem），换完下次登录起只有一套看护；
 *  · 安装包的启动项里没有看停止标记，或旧模板会展开安装路径的。照原来那支启动器写，不改选别的：云端包里两支启动器的运行方式不一样。
 */
export function refreshedStartupItem(text: string, supervisorMjs: string, appData: string, home: string): string | null {
  if (isLegacyStartupItem(text, appData, home)) return startupCmdFor(supervisorMjs);
  const own = findPackagedLauncher();
  if (!own) return null;
  const launcher = startupTargets(text).find((t) => /\.cmd$/i.test(t.file) && sameWinPath(t.home, path.dirname(own)))?.file;
  if (!launcher || !fs.existsSync(launcher)) return null;
  // 已有停止检查的，只替换本安装原样生成、路径会被展开的旧版本。保留用户改写的命令。
  if (/backend\.stop/i.test(text) && (!/[%!]/.test(launcher) || text !== packagedStartupCmd(launcher, true))) return null;
  return packagedStartupCmd(launcher);
}

/**
 * 一键重启之前要不要先拉起监督器。锁不在、进程已经不在、锁读不懂、心跳过期，都说明没有监督器在看着。
 * 早期版本的 vbs 看护不写锁也不清锁，它在就照旧由它把后端拉起来：再起一个监督器，两边会抢着拉。
 * vbsGuard 要起一次系统查询，锁还有效时不去问它。
 */
export function needsSupervisor(lock: Pick<SupervisorLockState, 'alive' | 'stale'>, vbsGuard: () => boolean): boolean {
  return (!lock.alive || lock.stale) && !vbsGuard();
}

export function createSystemRouter(deps: SystemRouterDeps = {}): Router {
  const r = Router();

  /** 当前有多少活在跑（拿不到就按 0 报——绝不因为探针出错就把关停卡住）。 */
  const runningNow = (): number => {
    try {
      return deps.jobs?.activeCount() ?? 0;
    } catch {
      return 0;
    }
  };

  /** ★ T94 · 本机专用关停接口：只受理**回环地址**且携带守卫令牌（backend-guard.json 里的 token）的请求。
   *  它不是「给用户点的按钮」，是给 _stop.ps1 / 监督器用的——所以不走登录令牌，走机器级令牌。
   *  body {mode:'graceful'|'now', waitMs}：graceful（默认）＝等在跑的活到检查点（最多 waitMs，默认 10 分钟、
   *  可配 OWLAGENT_SHUTDOWN_WAIT_MS）再冲刷→排空→收连接→退出；now＝立刻冲刷退出（调用方明确要求马上停）。 */
  //   「是不是本机」只此一处真源（server/proxy-protocol.ts）：域名版经代理进来的外网请求按真实来源判，不再被当成本机。
  const localOnly = (req: Request): boolean => isLocalPeer(req);
  r.post('/system/shutdown', (req, res) => {
    if (!localOnly(req)) {
      res.status(403).json({ error: '关停接口只受理本机回环请求' });
      return;
    }
    if (!new ProcessGuard(resolveAppDataRoot()).verifyToken(req.header('X-Guard-Token'))) {
      res.status(403).json({ error: '守卫令牌不对——关停请求已拒绝' });
      return;
    }
    const body = (req.body ?? {}) as { mode?: unknown; waitMs?: unknown };
    const mode: 'graceful' | 'now' = body.mode === 'now' ? 'now' : 'graceful';
    const asked = Number(body.waitMs);
    const waitMs = Number.isFinite(asked) && asked >= 0 ? asked : shutdownWaitMsFromEnv();
    const running = runningNow();
    log.info(
      `收到本机关停请求（${mode}${mode === 'graceful' ? `·最多等 ${Math.round(waitMs / 1000)}s` : ''}）：当前 ${running} 个作业在跑`,
    );
    // 先如实回执、再真发起关停：绝不让「排空→收连接」赶在应答落地之前（问一句 hasShutdownHandler 不会把进程停了）。
    const ready = hasShutdownHandler();
    res.json({
      ok: ready,
      running,
      mode,
      waitMs: mode === 'now' ? 0 : waitMs,
      note: ready
        ? running
          ? `${running} 个作业在跑，${mode === 'now' ? '按要求立即停' : '等它们到检查点后退出'}`
          : '正在优雅关停…'
        : '关停编排尚未就绪（后端可能仍在启动）——请稍后重试',
    });
    if (!ready) return;
    setTimeout(() => requestShutdown(mode, mode === 'now' ? 0 : waitMs, 'shutdown-api'), 50).unref();
    // 保险：关停实现万一没接上（登记被覆盖等），几秒后至少把会话冲刷一次，绝不让「停不掉」顺带丢数据。
    setTimeout(() => {
      try {
        deps.conversations?.flushNow();
      } catch {
        /* 保险冲刷失败不做任何动静 */
      }
    }, 4_000).unref();
  });

  /** ★ 一键重启后端（自进化闭环最后一步·用户 2026-08-01）：自修改代码改完→真跑测试→
   *  一键重启让改动生效（不用手动双击 cmd）。仅管理员；先应答再延迟停起（自杀式重启经外部 cmd 完成）。
   *  环境自适应：仓库版（停止.cmd + 双击看首屏.cmd）/ 桌面安装包（停止 OwlAgent.cmd + 启动 OwlAgent.cmd）/
   *  云端安装包（停止 OwlAgent.cmd + 云服务器版或 HTTPS 域名版启动器）——名单与找法见上面 LAUNCHER_PAIRS / findRestartLaunchers。 */
  r.post('/system/restart-backend', requireAuth, (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') {
      res.status(403).json({ error: '仅管理员可重启后端' });
      return;
    }
    const found = process.platform === 'win32' ? findRestartLaunchers() : fs.existsSync(SUPERVISOR_MJS) && { start: SUPERVISOR_MJS };
    if (!found) {
      res.status(500).json({ error: platformHints().restartScriptMissing });
      return;
    }
    try {
      // 重启靠监督器把退出的后端拉起来。监督器不在时退出就等于停机，所以先把它拉回来；拉不起来就不退。
      //   macOS / Linux 上新监督器会接管本进程；Windows 上它拉起的新后端会让位，随后按退避重试到本进程退出为止。
      if (needsSupervisor(readSupervisorLock(resolveAppDataRoot()), watchedByVbs)) {
        if (!fs.existsSync(SUPERVISOR_MJS)) {
          res.status(500).json({ error: '后台看护没有在运行，现在重启会变成停机。请手动停止后重新启动。' });
          return;
        }
        launchSupervisor();
      }
      // ★ 2026-08-18 真机五连坑终解：自 spawn 停起链全灭（start 标题坑/引号粉碎/ASCII 写中文路径乱码/
      //   detached 空转秒退/非 detached 父进程被杀连坐）——改用**监督器自愈环路**：先应答、再退出非 0，
      //   vbs 监督器（崩溃自愈同款路径）发现后端退出即按新代码拉起。没有监督器的环境（found 为空已在上面拦了）不会走到这。
      // T94：重启也先走与关停接口**同一条**流程（等在跑的活到检查点 → 冲刷会话 → 排空 → 收连接），
      //   再以退出码 71（T11 一键重启专属码）退出交监督器拉起——绝不再"点了就砍"，也绝不改成 exit(0)
      //   （那样监督器不拉起＝一键停机）。71 归档但不告警：取证照留、绝不让用户按一次重启收一条「异常退出」。
      const mode: 'graceful' | 'now' = (req.body as { mode?: unknown } | undefined)?.mode === 'now' ? 'now' : 'graceful';
      const running = runningNow();
      log.info(`管理员 ${a.username} 触发一键重启后端（${mode}·${running} 个作业在跑·经监督器自愈环路·${found.start}）`);
      res.json({
        ok: true,
        running,
        note: running
          ? `后端正在重启：先等 ${running} 个在跑的作业到检查点，再重启（本页会自动重连）`
          : '后端正在重启：约 15~25 秒后回来（本页会自动重连，必要时刷新一次）',
      });
      setTimeout(() => {
        // 关停编排没登记上（极早期/单测装配）→ 保底走老路直接退，绝不让「点了没反应」。
        if (!requestShutdown(mode, mode === 'now' ? 0 : shutdownWaitMsFromEnv(), 'restart-backend')) process.exit(71); // T11：保底路径也走同一个专属码
      }, 800).unref(); // 先让应答发完再退（监督器随即拉起新进程）
    } catch (e) {
      res.status(500).json({ error: '重启没能发起：' + (e as Error).message });
    }
  });

  /** ★T11：上次异常退出的「知道了」。/api/health 在确认之前一直带 lastAbnormalExit（谁探都看得见，
   *  绝不被某个探针先读走），确认之后不再带。seenAt 落盘＝换个浏览器、刷新一次都不重复弹。
   *  仅需登录（不限管理员）：这是「让用户别再被同一条提示打扰」的动作，不是机器级操作。 */
  r.post('/system/last-exit/ack', requireAuth, (_req, res) => {
    ackLastAbnormalExit(resolveAppDataRoot());
    res.json({ ok: true });
  });

  // 监督器脚本路径（T95：声明上移到登录自启之前——登录自启项与看护计划任务共用这一处真源，
  //   const 有 TDZ，写在下面 startupCmdContent 里就引用不到）。
  const SUPERVISOR_MJS = path.join(PROGRAM_ROOT, 'scripts', 'supervisor.mjs');
  /** 拉起监督器（一键拉起与一键重启共用）。监督器自带单例锁，重复拉是幂等的。 */
  const launchSupervisor = (): void => {
    // ★ 必须把 OWLAGENT_SUP_DETACHED 从继承的环境里清掉：后端自己可能带着它，
    //   原样继承会让监督器以为「我已是分离态」而不再自隐藏重拉，于是随后端一起被杀。
    const env: NodeJS.ProcessEnv = { ...process.env, OWLAGENT_LAUNCHER: 'backend' };
    // HTTPS 部署靠锁里的 launcher 认运行模式，改掉它，看护和停止脚本就会按错误的模式处理。
    if (process.env.OWLAGENT_LAUNCHER === 'https') env.OWLAGENT_LAUNCHER = 'https';
    delete env.OWLAGENT_SUP_DETACHED;
    delete env.OWLAGENT_REVIVED_BY;
    spawn(process.execPath, [SUPERVISOR_MJS], { detached: true, stdio: 'ignore', windowsHide: true, env }).unref();
  };
  /** ★ 开机自启开关（2026-08-21·用户真机「机器重启后后端没人拉起、卡在启动页」的产品化）：
   *  设置里一键开/关——开＝往 Windows 启动文件夹写一个登录自启项（重启/关机后自动把后端拉回来），
   *  关＝删除该项。尊重「有意停止」：点过「停止」的自启项绝不复活（旗标校验）。
   *  仅 Windows 支持（别的系统如实报不支持）；仅管理员（机器级动作）。仅本机/桌面环境有意义（云端走服务化部署）。 */
  const STARTUP_DIR = process.env.OWLAGENT_STARTUP_DIR
    || path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  const STARTUP_FILE = path.join(STARTUP_DIR, 'OwlAgent.cmd');
  // 打包版（安装根里有 runtime\node + 包启动器）：自启项调安装根的启动器（完整链：查占用→起监督器→开浏览器）；
  // 仓库/开发版：直接拉起监督器（带数据根与当前实例的程序根 / Python / 前端产物环境变量）。全文见 startupCmdFor。
  // 每次开启时现算（不在建路由时算死）：判定看的是「此刻」的安装布局。
  const startupCmdContent = (): string => startupCmdFor(SUPERVISOR_MJS);
  const readStartupItem = (): string => (fs.existsSync(STARTUP_FILE) ? iconv.decode(fs.readFileSync(STARTUP_FILE), 'gbk') : '');
  /** 自启项是另一份安装开的，就返回那一份的位置。读不出来的照旧当自己的。 */
  const foreignStartup = (): string => {
    const pkg = findPackagedLauncher();
    try { return foreignStartupHome(readStartupItem(), [PROGRAM_ROOT, ...(pkg ? [path.dirname(pkg)] : [])]); } catch { return ''; }
  };
  // —— 看护计划任务（T91）：注册/反注册交给 scripts/register-autostart.ps1（唯一真源），后端只调它并如实回报 ——
  //   ★ 铁律 0：计划任务是**增强**，不是前置条件。schtasks 不可用（非管理员 / 组策略禁用 / 非 Windows）时，
  //     Startup 启动项照写照删——绝不因为「新功能装不上」把用户原本能用的开机自启也一并弄没。
  const TASK_NAME = process.env.OWLAGENT_AUTOSTART_TASK_NAME || 'OwlAgentWatchdog';
  const REG_PS1 = path.join(PROGRAM_ROOT, 'scripts', 'register-autostart.ps1');
  // SUPERVISOR_MJS 见上（T95 上移·登录自启与计划任务共用一处真源）
  /** 隔离验收态：不碰真机计划任务，把「本该注册的任务参数」原样落盘供逐字段核对。 */
  const dryRunFile = (): string => path.join(process.env.OWLAGENT_APP_DATA || '', 'autostart-task.json');
  const isDryRun = (): boolean => process.env.OWLAGENT_AUTOSTART_DRYRUN === '1';
  /** 云服务器安装（install.sh --server）的开机启动由 systemd 负责，安装时就开好了。自启脚本查不到它，也不该去改服务账号的 crontab。 */
  const bySystemd = (): boolean => process.platform !== 'win32' && installFacts(programRootNow(), resolveAppDataRoot()).serverInstall;
  /** macOS / Linux 的自启全在 scripts/posix-autostart.mjs（与命令行 owlagent.sh autostart 同一份），这里只调它并如实回报。 */
  const posixAutostart = async (): Promise<PosixAutostart> => {
    if (bySystemd()) throw new Error('这里装的是系统服务，开机启动由 systemd 负责。查看状态请用：sudo owlagentctl status');
    if (deps.posixAutostart) return deps.posixAutostart();
    const load = async <T,>(name: string): Promise<T> => await import(pathToFileURL(path.join(PROGRAM_ROOT, 'scripts', name)).href) as T;
    const { layoutEnv } = await load<{ layoutEnv: (o: object) => object }>('supervisor-policy.mjs');
    const { createAutostart } = await load<{ createAutostart: (o: object) => PosixAutostart }>('posix-autostart.mjs');
    const layout = layoutEnv({ root: PROGRAM_ROOT, home: os.homedir(), platform: process.platform, env: process.env, exists: fs.existsSync, ...path });
    return createAutostart({ root: PROGRAM_ROOT, layout, node: process.execPath, env: { ...process.env, OWLAGENT_APP_DATA: resolveAppDataRoot(), OWLAGENT_AGENT_DATA: resolveAgentDataRoot() } });
  };
  /** 唯一一处同步子进程入口（数组参数·绝不经 shell——命令注入红线由安全门禁盯着）。 */
  const runSync = (cmd: string, args: string[], timeout = 30_000): { code: number; out: string } => {
    const rr = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true });
    return { code: rr.status ?? -1, out: `${rr.stdout || ''}${rr.stderr || ''}`.trim() };
  };
  /**
   * 本进程是不是由早期版本的 vbs 看护管着。监督器拉起的后端一定带着 OWLAGENT_SUP_DETACHED=1，带了就不用查；
   * 没带的才查一次正在跑的 wscript。查不成按「没有」算，照常拉起监督器，免得重启变成停机。
   */
  const watchedByVbs = (): boolean => {
    if (process.platform !== 'win32' || process.env.OWLAGENT_SUP_DETACHED === '1') return false;
    const r = runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" | ForEach-Object { $_.CommandLine }"], 12_000);
    return r.code === 0 && mentionsVbsGuard(r.out);
  };
  /** 计划任务当前在不在（查不到/不支持一律 false，绝不假绿）。 */
  const taskState = (): boolean => {
    if (isDryRun()) return fs.existsSync(dryRunFile());
    if (process.platform !== 'win32') return false;
    return runSync('schtasks', ['/Query', '/TN', TASK_NAME]).code === 0;
  };
  /**
   * 计划任务在不在（**异步版**，只给 GET /system/health 用）。
   * 为什么不复用上面那个同步版：spawnSync 带 30 秒超时，跑在 async handler 里会把事件循环
   * 一路堵到 30 秒，而本仓的事件循环看门狗 OWLAGENT_LOOP_STALL_MS 默认就是 30 秒
   * （apps/backend/src/index.ts 与 runtime/loop-watchdog.ts）——超过即落现场、举 loop-stall.flag、
   * 退 86 让监督器重启。计划任务服务本身卡住正是这块面板要诊断的故障之一，
   * 管理员点开健康页反而可能把后端整个弄重启。
   * 所以这里走 execFile + 5 秒超时；超时/被掐断 ⇒ 返回 null＝**没查成**，交注册表落 unverified，
   * 绝不拿 false（「查了，没有」）去冒充。
   */
  const taskStateAsync = (): Promise<boolean | null> => {
    if (isDryRun()) return Promise.resolve(fs.existsSync(dryRunFile()));
    if (process.platform !== 'win32') return posixAutostart().then((a) => a.status()).then((s) => s.on).catch(() => null);
    return new Promise((resolve) => {
      execFile('schtasks', ['/Query', '/TN', TASK_NAME], { timeout: 5_000, windowsHide: true }, (err) => {
        const e = err as (Error & { killed?: boolean; code?: number | string; signal?: string }) | null;
        if (e && (e.killed === true || e.signal != null || e.code === 'ETIMEDOUT')) { resolve(null); return; }
        resolve(!e);
      });
    });
  };
  // 提醒问的是「关机后会不会自己回来」：启动文件夹里那一项也算数。只看计划任务的话，
  //   安装包用户明明打开了自启（包里没带注册脚本，计划任务必然装不上），还会反复被提醒去打开它。
  //   另一份安装开的不算：重启后回来的是那一份。计划任务的名字也是固定的，这时查到有，也说不清是谁的，按没查成算。
  registerAutostartProbe(async () => {
    if (process.platform !== 'win32' || isDryRun() || !fs.existsSync(STARTUP_FILE)) return taskStateAsync();
    if (!foreignStartup()) return true;
    return (await taskStateAsync()) === false ? false : null;
  });
  /** 注册/反注册看护计划任务。失败绝不抛，返回 {ok,error} 交调用方如实回报。 */
  const setTask = (on: boolean): { ok: boolean; error?: string } => {
    if (process.platform !== 'win32') return { ok: false, error: '非 Windows：计划任务不适用' };
    if (isDryRun()) {
      try {
        if (on) {
          fs.writeFileSync(dryRunFile(), JSON.stringify({
            task: TASK_NAME, ps1: REG_PS1, node: process.execPath, supervisor: SUPERVISOR_MJS, launcher: 'task', at: Date.now(),
          }, null, 1), 'utf8');
        } else {
          fs.rmSync(dryRunFile(), { force: true });
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    }
    if (!fs.existsSync(REG_PS1)) return { ok: false, error: `找不到注册脚本 ${REG_PS1}` };
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', REG_PS1, '-TaskName', TASK_NAME, ...(on ? [] : ['-Remove'])];
    const rr = runSync('powershell.exe', args);
    return rr.code === 0 ? { ok: true } : { ok: false, error: rr.out.slice(0, 400) || `退出码 ${rr.code}` };
  };

  // 已经开着自启的，盘上还是当时的写法：旧写法在这里换成现在的，不用关掉再开一次。
  if (process.platform === 'win32' && !isDryRun() && !process.env.NODE_TEST_CONTEXT && fs.existsSync(SUPERVISOR_MJS)) {
    try {
      const now = refreshedStartupItem(readStartupItem(), SUPERVISOR_MJS, resolveAppDataRoot(), os.homedir());
      if (now) {
        fs.writeFileSync(STARTUP_FILE, iconv.encode(now, 'gbk'));
        log.info(`开机自启项是早期版本的写法，已换成现在的：${STARTUP_FILE}`);
      }
    } catch (e) {
      log.warn(`没能更新早期版本的开机自启项（不影响使用）：${(e as Error).message}`);
    }
  }

  r.get('/system/autostart', requireAuth, async (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可设置开机自启' }); return; }
    if (process.platform !== 'win32') {
      // 回包约定（前端照此显示）：on 为 null 只表示没查成，这时一定带 taskError；
      //   foreign 是开着自启的另一份安装的位置，有它时 on 为 false，这是查清楚了的，不带 taskError；note 是给用户的提醒。
      try {
        const s = await (await posixAutostart()).status();
        res.json({
          ok: true, supported: true, on: s.on, task: s.on === true, mechanism: s.mechanism,
          ...(s.on === null ? { taskError: s.detail || '没能查到开机自启的状态' } : {}),
          ...(s.foreign ? { foreign: s.foreign } : {}),
          ...(s.note ? { note: s.note } : {}),
        });
      } catch (e) {
        res.json({ ok: true, supported: false, on: null, task: false, taskError: (e as Error).message });
      }
      return;
    }
    const foreign = foreignStartup();
    res.json(foreign
      ? { ok: true, supported: true, on: false, task: false, foreign }
      : { ok: true, supported: true, on: fs.existsSync(STARTUP_FILE), task: taskState() });
  });
  r.put('/system/autostart', requireAuth, async (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可设置开机自启' }); return; }
    const on = !!(req.body as { on?: unknown })?.on;
    if (process.platform !== 'win32') {
      try {
        const auto = await posixAutostart();
        const done = await (on ? auto.enable() : auto.disable());
        if (!done.ok) { res.status(500).json({ error: done.error || '设置没写成' }); return; }
        log.info(`管理员 ${a.username} ${on ? '开启' : '关闭'}开机自启（${done.mechanism}${done.note ? `：${done.note}` : ''}）`);
        res.json({ ok: true, on, task: on, mechanism: done.mechanism, ...(done.foreign ? { foreign: done.foreign } : {}), ...(done.note ? { note: done.note } : {}) });
      } catch (e) {
        res.status(500).json({ error: '设置没写成：' + (e as Error).message });
      }
      return;
    }
    // 另一份安装开着的：不覆盖、不删，也不碰计划任务——任务的名字是固定的，关闭会把那一份的看护一起删掉
    const foreign = foreignStartup();
    if (foreign && on) {
      res.status(500).json({ error: `另一份 OwlAgent（${foreign}）已经开启了开机自启，请先在那一份里关闭。也可以按 Win+R，输入 shell:startup，删掉里面的 OwlAgent.cmd。` });
      return;
    }
    if (foreign) {
      res.json({ ok: true, on: false, task: false, foreign, note: `开机自启是另一份 OwlAgent（${foreign}）开的，没有动它。` });
      return;
    }
    // ① Startup 启动项：**先写、永远写**（这是原本就能用的能力，绝不让新增的计划任务把它连累掉）
    try {
      if (on) {
        fs.mkdirSync(STARTUP_DIR, { recursive: true });
        // GBK+CRLF 写盘（cmd 在中文 Windows 按 GBK 解读；路径含中文时必须如此，血泪编码坑）
        fs.writeFileSync(STARTUP_FILE, iconv.encode(startupCmdContent(), 'gbk'));
      } else {
        fs.rmSync(STARTUP_FILE, { force: true });
      }
    } catch (e) {
      res.status(500).json({ error: '设置没写成：' + (e as Error).message });
      return;
    }
    // ② 看护计划任务：尽力而为的增强，成败都不推翻上面已生效的启动项，如实回报（诚实收口：装不上就说装不上）
    const t = setTask(on);
    log.info(`管理员 ${a.username} ${on ? '开启' : '关闭'}开机自启（启动项：${STARTUP_FILE}；看护计划任务 ${TASK_NAME}：${t.ok ? '已' + (on ? '注册' : '反注册') : '未生效·' + (t.error || '')}）`);
    res.json({ ok: true, on, task: on ? t.ok : false, ...(t.ok ? {} : { taskError: t.error }) });
  });

  /** ★ 本机一键拉起监督器（T91）：面板发现「监督器失联」时点一下就把看护拉回来。仅管理员（机器级动作）。
   *  detached + 隐藏窗口起 node scripts/supervisor.mjs；监督器自带内核级单例锁——重复点是幂等的（已有活实例即让位退出）。 */
  r.post('/system/supervisor/launch', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可拉起监督器' }); return; }
    if (!fs.existsSync(SUPERVISOR_MJS)) { res.status(500).json({ error: `找不到监督器脚本：${SUPERVISOR_MJS}` }); return; }
    if (watchedByVbs()) { // 和一键重启同一个道理：两套看护会抢着拉后端
      res.json({ ok: true, note: '后台正由早期版本的看护程序看着，退出后会自动拉起，不用再拉起监督器' });
      return;
    }
    try {
      launchSupervisor();
      log.info(`管理员 ${a.username} 一键拉起监督器（${SUPERVISOR_MJS}）`);
      res.json({ ok: true, note: '监督器已拉起（若本就在跑，会自动让位、不会重复起）' });
    } catch (e) {
      res.status(500).json({ error: '监督器没能拉起：' + (e as Error).message });
    }
  });

  /** ★P4 · 本机健康一页读数（仅管理员）：自启 / 监督器 / 锁心跳 / 探针 / 备份 / 磁盘六域一次给全。
   *  每域给的是**这一刻采到的事实 + 采样时刻 + 这条读数是从哪来的**；判定全部交给
   *  scripts/health-domains.mjs 那张注册表（本文件里没有第二份判据）。
   *  采不到 / 没查成一律 unverified，绝不用绿色冒充——包括**探针这一行**：
   *  本请求就是后端自己应答的，那是同进程自证、不是独立探活，所以它在这里永远是 unverified
   *  （2026-09-08 返工前这里写死 {status:200}，面板上永远有一行绿的「后端探针」，
   *   读者会以为外部真探过；真正的探针在 scripts/startup-check.mjs 那边发 HTTP）。
   *  自启这一域**刻意不进 /api/health**：查计划任务要起一次 schtasks 子进程，而 /api/health 是被
   *  前端轮询 + 监督器 + 启动页一起打的公开探针，塞进去就是性能倒退。这条接口只在有人来问时才算，
   *  不挂在任何定时轮询上（它是「打开面板 / 点重新检测」这类动作的服务端，本卡只做到服务端这一层）。 */
  r.get('/system/health', requireAuth, async (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可查看本机健康读数' }); return; }
    const at = Date.now();
    const appData = resolveAppDataRoot();
    const reg = await loadHealthRegistry();

    // —— 六域事实（只采、不判；判交给注册表里的 classify）——
    const lock = readSupervisorLock(appData, at);
    const takeover = lockTakeover(reg, lock, at); // null＝判据模块没加载上，按「没判成」处理
    const registered = await taskStateAsync(); // null＝查询超时被掐断，没查成
    const facts: Record<string, Record<string, unknown>> = {
      // supported 在隔离验收态（OWLAGENT_AUTOSTART_DRYRUN=1）记 true——与 scripts/startup-check.mjs
      // 的 `DRY ? true : win32` 逐字对齐。两个消费方共用一张注册表，口径漂了就会各判各的。
      autostart: { registered, supported: isDryRun() || ['win32', 'darwin', 'linux'].includes(process.platform) },
      supervisor: { present: lock.exists, pid: lock.pid, alive: lock.alive, takeover },
      // 心跳这一行只报 heartbeatAt 的年龄；「持锁者在不在」是上面 supervisor 那一行的事（注册表里两条判据分开）
      heartbeat: { present: lock.exists, ageMs: lock.ageMs },
      // 探针：本请求由后端本进程应答＝同进程自证，**不是**独立探针。status 落 null＝没探到，
      // 注册表据此判 unverified；读数里把「谁在应答」如实说清楚。
      probe: { status: null, selfEvidence: true },
      backup: backupFacts(appData),
      disk: diskFacts(),
    };
    const readings: Record<string, string> = {
      autostart: registered === null
        ? process.platform === 'win32' ? `查计划任务 ${TASK_NAME} 没查成（5 秒内没回，已掐断）` : bySystemd() ? '这里装的是系统服务，开机启动由 systemd 负责' : '开机自启的状态没查成'
        : registered && process.platform !== 'win32' && !isDryRun() ? '开机自启已开启'
        : registered
          ? `看护计划任务 ${TASK_NAME} 在册${isDryRun() ? '（隔离验收态：读 autostart-task.json）' : ''}`
          : process.platform === 'win32' ? `查不到看护计划任务 ${TASK_NAME}（未安装态）` : '开机自启没有开启',
      supervisor: lock.exists
        ? `pid=${lock.pid ?? '?'}${lock.alive ? ' 存活' : ' 已不在'}`
        : '数据根里没有 supervisor.lock（没部署监督器，不等于失联）',
      heartbeat: !lock.exists ? '数据根里没有 supervisor.lock'
        : lock.ageMs < 0 ? '旧格式锁·不报心跳（这一项实际未验）'
          : `${Math.round(lock.ageMs / 1000)}s 前`,
      probe: '本进程正在应答本请求（同进程自证，不是独立探活）',
      backup: backupReading(facts.backup),
      disk: diskReading(facts.disk),
    };

    const domains = (reg.domains ?? []).map((d) => ({
      id: d.id,
      label: d.label,
      // ★ `reg.classify ? … : 'unverified'` 里的 else 支是**不可达的冗余兜底**（2026-09-08 第 4 轮查证）：
      //   loadHealthRegistry 只在 `typeof mod.classifyDomain === 'function'` 时才把 domains 填上，
      //   classify 为 null 的两条路（形状不对 / import 失败）都同时把 domains 置成 []，
      //   于是 map 压根不跑。变异实测：把 else 支改成 `: 'pass'` → 三份门禁 59/59 全绿。
      //   留着是为了别让类型收窄逼出一个 `!` 断言，也为了万一日后有人拆开那两处赋值时不至于当场 TypeError。
      //   这条已如实登记在本轮报告的 notDone 里（与 health-domains.mjs 的 softKindOf 快路径一致处理）。
      verdict: reg.classify ? reg.classify(d.id, facts[d.id]) : 'unverified',
      reading: readings[d.id] ?? '（注册表里新加了域，这里还没补读数）',
      source: d.source,
      why: d.why,
      at,
    }));
    // 注册表读不到（打包版漏拷 scripts/health-domains.mjs 就是这条路）⇒ domains 是空的。
    // 这时候 ok **必须是 false**：一张空表加一个 ok:true，调用方读到的就是「问过了、没毛病」。
    // 原因照给（路径已脱敏），让面板显示「未验 + 为什么」，绝不静默出一张空表当健康。
    const registryOk = !reg.error && domains.length > 0;
    res.json({
      ok: registryOk,
      at,
      registry: registryOk
        ? { ok: true, count: domains.length }
        : { ok: false, error: reg.error || '健康域注册表里一个域都没有——这一整块读数都没验到' },
      domains,
    });
  });

  r.get('/system/proxy', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可查看代理设置' }); return; }
    res.json({ ok: true, ...proxyStatus() });
  });
  r.put('/system/proxy', requireAuth, (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可设置代理' }); return; }
    const v = (req.body as { proxy?: unknown } | undefined)?.proxy;
    if (typeof v !== 'string') {
      res.status(400).json({ error: '缺少代理地址。清除代理时请提交空字符串。' });
      return;
    }
    if (v.trim() && !/^\S+:\d{1,5}$|^https?:\/\/\S+/i.test(v.trim())) {
      res.status(400).json({ error: '代理地址格式不对——形如 http://127.0.0.1:7890 或 127.0.0.1:7890' });
      return;
    }
    const cur = setUiProxy(v);
    // ★T108：代理串可能带账号口令（user:pass@），落日志前先去掉——用 logger 的同一把尺，不另写规则。
    //   （res.json 里的 proxy 照旧回显原值：那是管理员自己填的、要拿去核对的。）
    log.info(`管理员 ${a.username} ${cur ? `设置网络代理：${redact(cur)}` : '清除了网络代理设置'}`);
    res.json({ ok: true, proxy: cur, effective: getSystemProxy() });
  });

  // —— VPN 直连（2026-09-01·用户「扫码直连 VPN 不用开 Karing」）：vless 最简模式（纯 TCP 无加密）——
  r.get('/system/vpn', requireAuth, (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可查看 VPN 状态' }); return; }
    res.json({ ok: true, ...vpnStatus() });
  });
  r.post('/system/vpn/connect', requireAuth, async (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可配置 VPN' }); return; }
    const uri = String((req.body as { vless?: unknown })?.vless ?? '').trim();
    try {
      if (uri) {
        await connectVpn(uri);
        log.info(`管理员 ${a.username} 连接 VPN 直连`);
      } else {
        await reconnectVpn(); // 空配置＝一键重连存档节点（Karing 式随时开关不用重配）
        log.info(`管理员 ${a.username} 一键重连 VPN 直连`);
      }
      res.json({ ok: true, ...vpnStatus() });
    } catch (e) {
      res.status(400).json({ error: 'VPN 连接失败：' + (e as Error).message });
    }
  });
  r.post('/system/vpn/disconnect', requireAuth, async (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可配置 VPN' }); return; }
    await disconnectVpn();
    log.info(`管理员 ${a.username} 断开 VPN 直连`);
    res.json({ ok: true, ...vpnStatus() });
  });
  // 连通性真探针（2026-09-02 用户「怎么看 VPN 是否连通了」）：经回环桥真发一次海外请求拿出口 IP，绝不只看桥活着就说通。
  r.post('/system/vpn/test', requireAuth, async (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可测试 VPN' }); return; }
    const r2 = await probeVpn();
    log.info(`管理员 ${a.username} 测试 VPN 连通：${r2.ok ? `通·出口 ${r2.exitIp}·${r2.ms}ms` : `不通·${r2.error}`}`);
    res.json(r2);
  });
  // 整机出海（2026-09-02 用户「浏览器里 google/chatgpt 打不开」）：Windows 系统代理指向回环桥/还原原样。
  r.post('/system/vpn/system-proxy', requireAuth, async (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') { res.status(403).json({ error: '仅管理员可配置整机出海' }); return; }
    const on = !!(req.body as { on?: unknown })?.on;
    try {
      await setVpnSystemProxy(on);
      log.info(`管理员 ${a.username} ${on ? '开启' : '关闭'}整机出海`);
      res.json({ ok: true, ...vpnStatus() });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  return r;
}
