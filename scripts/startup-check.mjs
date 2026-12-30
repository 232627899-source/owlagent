#!/usr/bin/env node
/**
 * T91 · 启动链断言 + P4 · 数据面断言（两段 · 六项）
 *
 * ── 启动链段（Windows 计划任务形态，SKIP 语义与文案自 T91 起一字未改）──
 *   ① 看护计划任务 OwlAgentWatchdog 在册（schtasks /Query 退出码 0）
 *   ② supervisor.lock 的持锁监督器仍在服务
 *   ③ 锁心跳 < 60s（旧格式锁没有 heartbeatAt ⇒ 按「不报心跳」处理，与 /api/health 同一口径，绝不误判）
 *   ④ GET http://127.0.0.1:<端口>/api/health 返回 200
 *
 * ②的判定统一到 scripts/supervisor-policy.mjs 的 lockVerdict（监督器自己接管用的就是它，同一把尺）——
 * 2026-09-07 真机事故的病根正是这一条各写各的：旧判据只问「这个 pid 还活着吗」。
 * 两把尺各管各的，都留着、都如实报：
 *   · 60 秒＝「心跳新鲜」线（本脚本第③项与 apps/backend/src/runtime/process-guard.ts 的 stale 同值，
 *     后端失联横幅按它亮）。第③项的表达式自 T91 起**一字未改**；
 *   · 120 秒＝lockVerdict 的**接管**线（宁可晚接管几十秒，也绝不误判成两个监督器同时跑），第②项按它判。
 * 唯一一处不跟 lockVerdict 走的是**老格式锁**（锁里没有 heartbeatAt）：lockVerdict 会拿 startedAt 当心跳，
 * 于是「老版监督器跑了 8 小时」会被判成该接管；第②项照 process-guard 的口径不判红（不制造假红），
 * 但四值判定里如实落 unverified、并进软报——那一项**实际没验到**，绝不用绿色冒充。
 * 四值那半的 heartbeat 域**只按 ageMs 判**（2026-09-08 返工）：接管与否是第②项的事，
 * 掺进第③项会印出「hard · 0s 前」这种判定跟读数打架的行。
 *
 * ── 数据面段（P4 新增，**任何平台、任何安装态都算**：备份与磁盘跟计划任务、跟 Windows 毫无关系）──
 *   ⑤ 每日自动备份（读数据根的 backup-settings.json / backup-state.json）
 *   ⑥ 磁盘水位（优先取刚探过的 /api/health 的 disk；探不通退回 statfs 自量）
 *
 * 六项的四值判据都在 scripts/health-domains.mjs 那张注册表里（每域一个 classify 全函数，
 * 没见过的形状一律落 unverified、绝不落 pass）。下面这行 JSON 的**每一个顶层键**都必须在那张表
 * 或它的 CHECK_META_KEYS 里登记；verdicts 的键、soft[].id、hard[].id 同样逐个过 auditJudgement
 * （2026-09-08 返工补的：上一版只审顶层键名，往 soft[] 里塞一条没登记的读数会一路全绿）。
 * 人话报告由 report() 一处生成、emit() 一处打印，--dry 时原样落进 JSON 的 lines 键——
 * 门禁拿它跟真实打印的行逐字比对（详见 health-domains.mjs 文件头写明的覆盖范围与「已知不认」）。
 *
 * ── 诚实收口（不假绿也不冤枉）──
 *   · 非 Windows / 未安装态（既无计划任务也无监督器锁）/ 有意停止旗标（backend.stop）→ 打印 SKIP、退出 0，
 *     并在末行明确标「未验」——**不算绿**，别拿它当通过；SKIP 时数据面段照常算、照常出真值；
 *   · 硬红（机器自己坏了：备份开着却上轮真跑失败 / 磁盘 critical）**即使在 SKIP 路径也判红**；
 *   · 软报（超期、水位低、开关关着、老格式锁）打印 + 落进 JSON，本次不判红；
 *   · OWLAGENT_STARTUP_CHECK_STRICT=1 时 SKIP 一律改判 FAIL；软报**按分级**升红——
 *     config（开关关着/超期）与 signal（磁盘 low、上轮的附带提示）升红，
 *     noise（磁盘 tight＝比率低但绝对量宽裕）与 unverified（压根没验到）不升红。
 *     「不知道」不是「坏了」——把未验升红跟把它当绿一样是错判（判据与分级都在 health-domains.mjs）。
 *
 * --dry 自检模式（单测用）：默认不跑 schtasks、不发 HTTP、不碰真实磁盘，人话报告改走 stderr、
 * stdout 只留一行 JSON：
 *   OWLAGENT_APP_DATA（读那里的真 supervisor.lock 与真备份状态文件）/
 *   OWLAGENT_STARTUP_CHECK_FAKE_TASK=1|0 /
 *   OWLAGENT_STARTUP_CHECK_FAKE_HEALTH=200|0|real（**real 是唯一一处会让 --dry 真发 HTTP 的开关**，
 *     2026-09-08 第 7 轮加的纯加法接缝：只有它才走得到「连不上 ⇒ status 0」那条 catch。
 *     不设 / 设成 200 / 设成 0 时行为与从前逐字相同，现存夹具一个都不受影响）/
 *   OWLAGENT_STARTUP_CHECK_FAKE_BACKUP=ok|overdue|error|warn|off|none（不设＝读数据根里的真文件；
 *     非 --dry 下同样受下面那道「伪造护栏」约束——真备份读数是硬红时伪造一律不被采信）/
 *   OWLAGENT_STARTUP_CHECK_FAKE_DISK=ok|tight|low|critical|unknown（不设＝按「探不到」处理，
 *     绝不在 --dry 里去量真实磁盘——那会让单测跟着开发机的盘走）/
 *   OWLAGENT_STARTUP_CHECK_FAKE_STATFS=zero（只作用在**非 --dry 的 statfs 自量那一支**：
 *     伪造「量到了、但数不成立」的现场，专供那条早退的夹具用。它说不出「档位 ok」，
 *     而且非 --dry 下受「伪造护栏」约束——真盘量出来是 critical 时伪造一律不被采信，
 *     所以它（和同类的 FAKE_DISK）都改不了真机那个 1）/
 *   OWLAGENT_STARTUP_CHECK_REGISTRY=<路径>（**只在 --dry 下认**）：换一张健康域注册表当夹具，
 *     专供「没登记的读数溜进来」那条路做端到端验证——真表下那条路永远跑不到。
 *   FAKE_* 写了**认不得的取值**一律当场报错退出（退出码 2），绝不静默回落成别的档——
 *   静默回落的后果是「以为在验 A、其实在验 B」，那正是假绿的做法。
 *
 * ── 打印通道纪律（2026-09-08 第 3 轮返工）──
 * 人话只准经 emit() 出去，那行机读 JSON 只准经 say(JSON.stringify(…)) 出去。
 * 上一轮的绕过样本 `say('[startup-check] PASS 内存档位 · ok（这条谁也没审）')` 之所以三份门禁全绿：
 * say＝console.log，--dry 下走 **stdout**，而当时的闸只比对 stderr；runDry 又只取 stdout 最后一行当 JSON，
 * 于是插在 JSON 之前的手写行两边都够不着。现在两道闸一起管：
 *   · 运行时：--dry 的 stdout **必须只有一行**（就是那行 JSON）；stderr 的每一行与 JSON 的 lines[] 逐字相同；
 *   · 源码级（AST，见 apps/backend/test/windows/startup-check.test.ts）：console.* 只准出现在
 *     say / emit / fakeValue 三处；say() 的实参只准是 JSON.stringify(…)；emit() 的实参不准是字面量。
 * 仍然认不出的写法写在 scripts/health-domains.mjs 的头注「已知认不出」里，别当成盯住了。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { lockVerdict } from './supervisor-policy.mjs'; // 锁判据唯一真源（监督器接管用的就是它）
import * as baseRegistry from './health-domains.mjs';

const DRY = process.argv.includes('--dry');
const STRICT = process.env.OWLAGENT_STARTUP_CHECK_STRICT === '1';
const TASK_NAME = process.env.OWLAGENT_AUTOSTART_TASK_NAME || 'OwlAgentWatchdog';
const PORT = process.env.OWLAGENT_PORT || '8787';
const DATA = process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
const LOCK = path.join(DATA, 'supervisor.lock');
const STOP = path.join(DATA, 'backend.stop');

/**
 * **只在 --dry 下认**的注册表旁路（真机运行永远读 ./health-domains.mjs，环境变量一个字都不看）。
 * 为什么非要这个接缝：下面 finish() 里那段 strayIds「没登记的读数溜进来就当场多印一行并退 1」，
 * 在真表下**永远跑不到**——判定与审计读的是同一张表，不可能出现表外的 id。
 * 上一轮它就是这么零覆盖的：整段拿掉，三份门禁 44/44 全绿。
 * 现在拿一份「故意少登记一个域」的假表当夹具，那条路才真跑得到（见 startup-check.test.ts）。
 */
const REG_OVERRIDE = DRY ? String(process.env.OWLAGENT_STARTUP_CHECK_REGISTRY || '').trim() : '';
const REG = REG_OVERRIDE ? await import(pathToFileURL(path.resolve(REG_OVERRIDE)).href) : baseRegistry;
const {
  HEALTH_DOMAINS,
  auditJudgement,
  chainAssertDetail,
  chainAssertLabel,
  chainMismatch,
  classifyDomain,
  diskThresholdsFromEnv,
  diskTierOf,
  domainReading,
  softKindOf,
  strictWorthy,
  wouldRedden,
} = REG;

/** 落那一行机读 JSON（只有 --dry 会用）。 */
const say = (s) => console.log(s);
/**
 * 打印人话：**全仓唯一一处**把健康读数写到终端的出口。
 * --dry 下改走 stderr——stdout 要留给那行 JSON，而人话报告照样产出、照样能被门禁读到
 * （门禁拿 stderr 里的行跟 JSON 的 lines 逐字比对：多一行手写的、少一行该有的，都对不上）。
 */
const emit = (s) => (DRY ? console.error(s) : console.log(s));

/**
 * FAKE_* 取值校验：认不得的取值当场报错退出，绝不静默回落。
 * （回落的老毛病：FAKE_BACKUP 写错回落成「读真文件」、FAKE_DISK 写错回落成「探不到」，
 *   用例照样绿，人却以为验的是自己写的那一档。）
 */
function fakeValue(name, allowed) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return '';
  if (!allowed.includes(raw)) {
    console.error(`[startup-check] ${name}=${raw} 不是认得的取值（只认：${allowed.join(' / ')}）——不静默回落，直接退出`);
    process.exit(2);
  }
  return raw;
}

/** 计划任务在不在。**只在两条 skip 判断之后才调**（它要起一次外部子进程，最长 20 秒）。 */
function taskPresent() {
  if (DRY) return process.env.OWLAGENT_STARTUP_CHECK_FAKE_TASK === '1';
  if (process.platform !== 'win32') return false;
  const r = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  return r.status === 0;
}

/** 监督器锁读数（与后端 readSupervisorLock 同口径：旧格式锁 ageMs=-1 表示不报心跳）。rec＝原始记录，喂给 lockVerdict。 */
function readLock() {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  } catch {
    return { exists: fs.existsSync(LOCK), rec: null, pid: null, alive: false, ageMs: -1 };
  }
  const pid = Number.isInteger(rec?.pid) ? rec.pid : null;
  let alive = false;
  if (pid !== null) { try { process.kill(pid, 0); alive = true; } catch { alive = false; } }
  const hb = typeof rec?.heartbeatAt === 'number' ? rec.heartbeatAt : null;
  return { exists: true, rec, pid, alive, ageMs: hb === null ? -1 : Math.max(0, Date.now() - hb) };
}

/**
 * OWLAGENT_STARTUP_CHECK_FAKE_HEALTH 的取值。
 * `real` 是 2026-09-08 第 7 轮返工新加的**纯加法接缝**：--dry 下也真发那一次 HTTP，
 * 好让下面那条 `catch { return { status: 0 } }`（连不上）有夹具走得到。
 * 为什么非要它：上一轮把这条 catch 判成「密闭夹具造不出来」结转，理由是 `if (DRY) return …`
 * 把整条真 fetch 路径短路了；而非 --dry 那一趟要真起 schtasks（复核实测：PATH 里放 schtasks.cmd 桩
 * 不行——Windows 上 spawnSync 不走 PATHEXT；monkeypatch spawnSync 也不行——ESM 具名导入是活绑定）。
 * 挡路的其实只有「FAKE_HEALTH 与走不走真 fetch 被 DRY 一个开关绑死」这一件事，拆开它就够了。
 * 现存所有 --dry 夹具一个都没设 'real'，行为逐字不变；取值写错照旧当场退 2，绝不静默回落。
 */
const FAKE_HEALTH = ['200', '0', 'real'];

/** 健康端点。返回 {status, body}：status 是真实 HTTP 码（连不上记 0），body 供磁盘域直接取后端的读数。 */
async function healthProbe() {
  const fake = fakeValue('OWLAGENT_STARTUP_CHECK_FAKE_HEALTH', FAKE_HEALTH);
  if (DRY && fake !== 'real') return { status: fake === '200' ? 200 : 0, body: null };
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(3000) });
    let body = null;
    try { body = await r.json(); } catch { body = null; } // 体读不出不影响这一项的判据（判据仍是状态码）
    return { status: r.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * 读一份 JSON，分**四态**：
 *   miss  文件不在（还没配过）
 *   empty 文件在、但是 0 字节／全空白——本仓自己定义的「半写事故」现场（磁盘满 / 断电 / 安全软件干预），
 *         见 apps/backend/src/core/safe-store.ts 的 readJsonSafe。它绝不是「没配过」，也绝不是「配好了」。
 *   bad   文件在、读不懂
 *   ok    读到了
 * 「没配过」「半写」「坏了」三件事必须分得开，不然半写事故会被读成健康。
 */
function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { state: e?.code === 'ENOENT' ? 'miss' : 'bad', value: null };
  }
  if (raw.trim() === '') return { state: 'empty', value: null };
  try {
    return { state: 'ok', value: JSON.parse(raw) };
  } catch {
    return { state: 'bad', value: null };
  }
}

const FAKE_BACKUP = {
  ok: { readable: true, enabled: true, overdue: false, daysAgo: 0, overdueDays: 7, lastError: '', packFailed: false },
  overdue: { readable: true, enabled: true, overdue: true, daysAgo: 30, overdueDays: 7, lastError: '', packFailed: false },
  // error＝上一轮真跑失败且**没落成包**（硬红）；warn＝包落成了、只是附带的仓库快照没做完（软报）
  error: { readable: true, enabled: true, overdue: false, daysAgo: 0, overdueDays: 7, lastError: '打包时磁盘写入失败', packFailed: true },
  warn: { readable: true, enabled: true, overdue: false, daysAgo: 0, overdueDays: 7, lastError: '仓库快照未完成（数据包正常）', packFailed: false },
  off: { readable: true, enabled: false, overdue: true, daysAgo: null, overdueDays: 7, lastError: '', packFailed: false },
  none: { readable: false, enabled: null, overdue: null, daysAgo: null, overdueDays: null, lastError: '', packFailed: null },
};

/**
 * 备份读数。**不 import 后端 TS 模块**（本脚本要能跑在还没构建的仓库上），
 * 文件名与缺省语义与 apps/backend/src/admin/backup-scheduler.ts 的 settingsFile/stateFile/EMPTY_STATE 对齐：
 * 设置缺文件＝按默认（开启、超期线 7 天），状态缺文件＝从没真落过包（daysAgo=null ⇒ 超期）。
 * 数据根本身不在、或任一文件是**空文件/坏文件** ⇒ readable=false（如实说「没读到」，不猜）。
 */
function readBackupFacts() {
  const fake = FAKE_BACKUP[fakeValue('OWLAGENT_STARTUP_CHECK_FAKE_BACKUP', Object.keys(FAKE_BACKUP))];
  // 伪造护栏（第 9 轮返工立的，2026-09-09 收官轮**把判据收到一处**）：
  // 非 --dry 下 FAKE_BACKUP 同样不受约束，真机实测能把一条真的备份硬红
  // （开着备份、上轮报错、而且没落成包）压成 PASS，退出码由 1 变 0。
  // 判据用 wouldRedden——**退出码怎么算，这里就怎么问**：
  //   上一版这里写的是 `classifyDomain('backup', real) === 'hard'`，只挡住了硬红那一侧；
  //   而 finish() 的退出码还有 `STRICT && soft.some(strictWorthy)` 那一支，于是复核在真机上实测
  //   「备份 40 天前落的包（soft/config）+ STRICT=1 + FAKE_BACKUP=ok」把 EXIT 由 1 压成了 0。
  //   现在两处护栏（这里与 readDiskFacts）都调同一个 wouldRedden，不再各写各的判据。
  if (fake && !DRY) {
    const real = readBackupFactsReal();
    // 备份那一行的读数只在「读不到」时才印 from，而会判红的读数必然是「读到了」——
    // 所以这里不往 from 里塞一句「伪造未被采信」（那是永远印不出来的死文字）；
    // 真读数原样返回，那一行就是真机那句「HARD 每日自动备份 · 上轮没落成包：…」，本身就看得出没用伪造。
    if (wouldRedden('backup', real, STRICT)) return real;
  }
  if (fake) return { ...fake, from: 'fake' };
  return readBackupFactsReal();
}

/** 备份读数的真读那一支（一个伪造都不掺）。 */
function readBackupFactsReal() {
  const miss = { readable: false, enabled: null, overdue: null, daysAgo: null, overdueDays: null, lastError: '', packFailed: null };
  if (!fs.existsSync(DATA)) return { ...miss, from: '数据根不在' };
  const s = readJson(path.join(DATA, 'backup-settings.json'));
  const st = readJson(path.join(DATA, 'backup-state.json'));
  const broken = [
    ...(s.state === 'empty' || s.state === 'bad' ? [`备份设置${s.state === 'empty' ? '是空文件（半写事故）' : '读不懂'}`] : []),
    ...(st.state === 'empty' || st.state === 'bad' ? [`备份状态${st.state === 'empty' ? '是空文件（半写事故）' : '读不懂'}`] : []),
  ];
  if (broken.length) return { ...miss, from: broken.join('；') };
  const enabled = s.value?.enabled === undefined ? false : !!s.value.enabled; // 与 backup-scheduler 的 DEFAULTS 同口径（2026-09-19 起默认关闭）
  const rawOverdueDays = Math.round(Number(s.value?.overdueDays));
  const overdueDays = Number.isFinite(rawOverdueDays) ? Math.min(90, Math.max(1, rawOverdueDays)) : 7;
  const lastPackedAt = Number(st.value?.lastPackedAt) || 0;
  const lastAt = Number(st.value?.lastAt) || 0;
  const daysAgo = lastPackedAt > 0 ? Math.floor((Date.now() - lastPackedAt) / 86_400_000) : null;
  const lastError = typeof st.value?.lastError === 'string' ? st.value.lastError : '';
  return {
    readable: true,
    enabled,
    overdueDays,
    daysAgo,
    overdue: daysAgo === null || daysAgo > overdueDays,
    lastError,
    // 「上一轮到底落没落成包」＝ backup-scheduler 成功路径把 lastPackedAt 更成本轮的 lastAt，失败路径只更 lastAt。
    // 按这个事实判，不按错误文案的措辞判。
    packFailed: !!lastError && lastPackedAt !== lastAt,
    from: s.state === 'miss' && st.state === 'miss' ? '还没配过备份（按默认口径算）' : '数据根里的备份设置与状态',
  };
}

const FAKE_DISK = ['ok', 'tight', 'low', 'critical', 'unknown'];

/**
 * statfs **自量那一支**的读数伪造（2026-09-08 第 7 轮返工新增的纯加法接缝）：
 *   zero  statfs 回来的数不成立（网络盘 / 容器挂载上 blocks=0 是真见过的现场）
 * 为什么单开一个而不是复用 FAKE_DISK：FAKE_DISK 在 statfs 之前就 return 了，够不到
 * `tier === null` 那条早退——而那条早退正是「量到了、但量到的数不成立」与
 * 「压根量不到（catch）」的分界，兜成一个档位就是拿档位冒充读数。
 * ★ 这个开关说不出「档位 ok」（tier 恒为 null ⇒ known:false ⇒ 未验）；取值写错照旧当场退 2。
 *   **但「说不出绿」不等于「造不出绿」**——2026-09-08 第 8 轮复核实测：本机真盘被门槛造成 critical 时，
 *   设上这个开关能把那条 `HARD 磁盘水位`（EXIT=1）压成 `UNVERIFIED · 量到的数不成立`（**EXIT=0**）。
 *   一个测试夹具的旁路能改变真机退出码，比注释写错严重，所以第 9 轮**先修了实现**：
 *   见下面 readDiskFacts 的「伪造护栏」——非 --dry 下任何 FAKE_* 生效前先真量一把，
 *   真读数**在本次配置下会判红**（硬红，或 STRICT 开着时会升红的软报）就一律以真读数为准。
 *   FAKE_DISK 是同一类开关（它更狠：能直接说出「档位 ok」），同一道护栏一并管住，
 *   不是只补 FAKE_STATFS 这一个实例。
 */
const FAKE_STATFS = ['zero'];

/** statfs 自量那一支（fakeStatfs 传空串＝一个伪造都不掺，真量）。 */
function statfsFacts(fakeStatfs) {
  try {
    const v = fakeStatfs === 'zero' ? { bavail: 0, bsize: 0, blocks: 0 } : fs.statfsSync(path.resolve(DATA));
    const free = Number(v.bavail) * Number(v.bsize);
    const total = Number(v.blocks) * Number(v.bsize);
    const tier = diskTierOf(free, total, diskThresholdsFromEnv());
    if (tier === null) return { known: false, tier: null, from: 'statfs', detail: '量到的数不成立（总量 ≤0 或非有限数）' };
    const gb = (n) => (n / 1e9).toFixed(1);
    return { known: true, tier, from: 'statfs 自量（后端探不通）', detail: `剩 ${gb(free)}GB / ${gb(total)}GB · 档位 ${tier}` };
  } catch {
    return { known: false, tier: null, from: 'statfs', detail: '本机取不到磁盘余量（网络盘 / 容器挂载 / 老内核）' };
  }
}

/** 真读数（一个伪造都不掺）：优先后端刚探回来的 disk，探不通退回 statfs 自量。 */
function realDiskFacts(healthBody, fakeStatfs) {
  const d = healthBody && typeof healthBody === 'object' ? healthBody.disk : null;
  if (d && typeof d === 'object' && d.known === true && typeof d.tier === 'string') {
    return { known: true, tier: d.tier, from: '/api/health 的 disk', detail: `档位 ${d.tier}` };
  }
  return statfsFacts(fakeStatfs);
}

/**
 * 磁盘读数。优先用**刚探过的 /api/health 的 disk**（后端同一把尺，零重复实现）；
 * 后端探不通时退回 statfs 自量，门槛读 OWLAGENT_DISK_* 同名环境变量（见 health-domains.mjs）。
 * --dry 下不设 FAKE_DISK ⇒ 一律按「探不到」处理：单测绝不跟着开发机那块盘走。
 *
 * ── 伪造护栏（2026-09-08 第 9 轮返工立的，2026-09-09 收官轮把判据收到一处）──
 * 这两个开关都不受 --dry 约束（FAKE_DISK 从 HEAD 起就是），于是在生产机上设一个
 * `FAKE_DISK=ok` 或 `FAKE_STATFS=zero`，一块真的 critical 盘就能被说成好盘 / 说成「不知道」，
 * `scripts/verify.mjs` 认的那个退出码**由 1 变 0**。夹具旁路能改真机退出码，是最不该有的一种假绿。
 * 修法不是砍掉开关（那会让 `tier === null` 那条早退、以及「按档位伪造」的四种形态重新没夹具＝弱化能力），
 * 而是**先真量一把再决定认不认伪造**。
 * 判据用 wouldRedden，跟 finish() 的退出码同一把尺——**这一条是收官轮改的**：
 * 上一版这里写的是 `real.tier === 'critical'`，只挡住硬红那一侧；复核在真机非 SKIP 路径上实测
 * 「本机真剩 40.9GB + 门槛调到 80GB ⇒ 档位 low（soft/signal）+ STRICT=1」时，
 * `FAKE_DISK=ok` 与 `FAKE_STATFS=zero` 照旧把 EXIT 由 1 压成 0。
 * 现在的判据是「这条真读数在**本次配置下**会不会判红」：会判红就一律以真读数为准并注明伪造未被采信；
 * 其余情形伪造照旧生效（现存夹具一个都不受影响——它们都不开 STRICT，或真读数本来就不判红）。
 * 代价：只有「非 --dry 且设了 FAKE_*」这一种情形多一次 statfs 系统调用；真机不设开关，零代价。
 */
function readDiskFacts(healthBody) {
  const fake = fakeValue('OWLAGENT_STARTUP_CHECK_FAKE_DISK', FAKE_DISK);
  const fakeStatfs = fakeValue('OWLAGENT_STARTUP_CHECK_FAKE_STATFS', FAKE_STATFS);
  if (!DRY && (fake || fakeStatfs)) {
    const real = realDiskFacts(healthBody, '');
    if (wouldRedden('disk', real, STRICT)) {
      return { ...real, from: `${real.from}·伪造开关未被采信`, detail: `${real.detail}（真读数本次会判红，伪造不许把它压成绿）` };
    }
  }
  if (fake) {
    return fake === 'unknown'
      ? { known: false, tier: null, from: 'fake', detail: '按「探不到」伪造' }
      : { known: true, tier: fake, from: 'fake', detail: `按 ${fake} 伪造` };
  }
  if (DRY) return { known: false, tier: null, from: 'dry', detail: '--dry 不量真实磁盘（要验档位请设 OWLAGENT_STARTUP_CHECK_FAKE_DISK）' };
  return realDiskFacts(healthBody, fakeStatfs);
}

// —— 事实采集（SKIP 路径也走同一套，数据面段绝不被 SKIP 吞掉）——
// 锁是一次本地文件读（几乎零成本），skip 路径照读、照出真值；
// 计划任务查询是外部子进程（最长 20 秒），**挪到两条 skip 判断之后**——
// 「用户有意停机」这条最该秒退的路，绝不该先等一次 schtasks。
const lock = readLock();
const verdict = lockVerdict(lock.rec, Date.now(), lock.alive, process.pid);
const oldFormatLock = lock.ageMs < 0;
/** null＝本次压根没查（skip 路径）——「没查」与「查了没有」都不是绿，判据在注册表的 autostart 域。 */
let task = null;

// 2026-09-09 收官轮：facts 里多带三样**渲染要用的事实**（taskName / why / port，纯加法）。
// 为什么非带不可：人话行的每一个字现在都由注册表按 fact 现拼（本文件里一句人话字面量都没有了），
// 而「看护计划任务 <名字> 在册」「pid=… · <lockVerdict 的理由>」「GET /api/health（端口 <端口>）返回 200」
// 这三句里的变量原先是从本文件的模块级常量直接插进字面量的——那样注册表就拼不出整句，
// 名字这一维只能退回「前缀对得上就算」，而那正是复核实测 9 条穿过去的那一族。
// 判据（classify / softKind）一个都不看这三样，纯加法。
const chainFacts = () => ({
  autostart: { registered: task, supported: DRY ? true : process.platform === 'win32', taskName: TASK_NAME },
  supervisor: { present: lock.exists, pid: lock.pid, alive: lock.alive, takeover: verdict.take, why: verdict.why },
  heartbeat: { present: lock.exists, ageMs: lock.ageMs, takeover: verdict.take },
});

/** 六域四值判定 + 软报/硬红清单。facts＝{域名: 事实}，chainBooleans＝启动链段那四个旧布尔键。 */
function judge(facts, chainBooleans) {
  const verdicts = {};
  for (const d of HEALTH_DOMAINS) verdicts[d.id] = classifyDomain(d.id, facts[d.id]);
  const soft = [];
  const hard = [];
  const pushSoft = (d, v, note) => soft.push({
    id: d.id,
    kind: softKindOf(d.id, facts[d.id], v) ?? 'signal',
    text: `${d.label}（${note}）：${domainReading(d.id, facts[d.id])}`,
  });
  for (const d of HEALTH_DOMAINS) {
    const v = verdicts[d.id];
    if (d.segment === 'data') {
      if (v === 'hard') hard.push({ id: d.id, text: `${d.label}：${domainReading(d.id, facts[d.id])}` });
      else if (v === 'soft' || v === 'unverified') pushSoft(d, v, v === 'soft' ? '软报' : '未验');
      continue;
    }
    // 启动链段：布尔键的语义自 T91 起一字未改（SKIP 时是 null）。
    // 两份判据对不对得上由 health-domains.mjs 的 chainMismatch 判（**两个方向都查**，
    // 判据是纯函数、在 health-domains.test.ts 上按真值表逐格验）。
    // 这条通用规则不点名任何具体域，日后哪个域出现落差都会被捞出来。
    const note = chainMismatch(chainBooleans?.[d.checkKey], v);
    if (note !== null) pushSoft(d, v, note);
  }
  return { verdicts, soft, hard };
}

/**
 * 人话报告：**每一行健康读数都由 HEALTH_DOMAINS 生成**，一行都不许手写。
 * 返回 [{id, text}]——id 是这行说的哪个域（汇总行 / SKIP 行 id 为 null，它们不是健康读数）。
 * 这是全仓唯一一处造人话行的地方；emit() 是唯一一处打印它们的地方。
 * --dry 时这些 text 会原样进 JSON 的 lines 键，门禁拿它跟真实打印的行逐字比对。
 *
 * ★ 2026-09-09 收官轮：**本文件里一句人话字面量都不再有**（除了汇总行那几句固定括注）。
 *   每个域的名字与读数全部由注册表上的 label / reading / assertLabel / assertDetail 现拼——
 *   包括非 SKIP 启动链段那四行（T91 的断言原话与读数，逐字未改，只是搬进了注册表）。
 *   为什么必须搬：上一版这四行的名字与读数是本文件 chainResults 数组里的**第二份平行文案**，
 *   闸⑧那边只有一条「前缀对得上」的判据够得着，于是复核实测把 FAIL 行的名字写成
 *   「一切正常，无需关注」、把心跳读数写成一句好话，三份门禁 84/84 全绿。
 *   搬进注册表之后，闸⑧拿同一批事实现拼整份报告再逐字比对，这一族整族当场红。
 */
function report({ skipReason, verdicts, soft, hard, facts, chainBooleans, chainPass, chainTotal, dataDomains, dataPass }) {
  const lines = [];
  const push = (id, text) => lines.push({ id, text });

  if (skipReason) {
    push(null, `[startup-check] SKIP：${skipReason}`);
    // 2026-09-08 第 3 轮返工：SKIP 路径也**按注册表逐域印一行**（未验 + 为什么）。
    // 上一版这条路只印两行汇总，lines 的 id 只有 ["backup","disk"]，
    // 而 verdicts 里那四个启动链域都是有判定的——auditPanelIds(lines) 的 missing 有四条没人管。
    // SKIP 是真机上最常走的路（未安装态 / 非 Windows / backend.stop），日志上一个字都没有说不过去。
    for (const d of HEALTH_DOMAINS) {
      if (d.segment !== 'chain') continue;
      push(d.id, `[startup-check] ${String(verdicts[d.id]).toUpperCase()} ${d.label} · ${domainReading(d.id, facts[d.id])}`);
    }
    push(null, `[startup-check] 启动链 未验（${STRICT ? 'STRICT 已开 → 判失败' : '本次跳过·不算绿'}）`);
  } else {
    const chainKeys = Object.keys(chainBooleans);
    for (const d of HEALTH_DOMAINS) {
      if (d.segment !== 'chain') continue;
      const has = !!d.checkKey && chainKeys.includes(d.checkKey);
      const okv = has ? chainBooleans[d.checkKey] : undefined;
      const mark = okv === undefined || okv === null ? 'SKIP' : okv ? 'PASS' : 'FAIL';
      const name = has ? chainAssertLabel(d.id, facts[d.id]) : d.label;
      const detail = has ? chainAssertDetail(d.id, facts[d.id]) : domainReading(d.id, facts[d.id]);
      push(d.id, `[startup-check] ${mark} ${name} · ${detail}`);
    }
    push(null, `[startup-check] 启动链 ${chainPass}/${chainTotal}`);
  }
  // 启动链段登记在册、却没有对应布尔键的（新加了 chain 域却没接进 chainResults）：如实印一行，
  // 免得它只在 verdicts 里露个脸、日志上一个字都没有。
  for (const k of Object.keys(chainBooleans)) {
    if (!HEALTH_DOMAINS.some((d) => d.checkKey === k)) push(k, `[startup-check] ? ${k} · 这个断言键没有对应的健康域（注册表里没登记）`);
  }

  for (const d of dataDomains) {
    push(d.id, `[startup-check] ${verdicts[d.id].toUpperCase()} ${d.label} · ${domainReading(d.id, facts[d.id])}`);
  }
  push(null, `[startup-check] 数据面 ${dataPass}/${dataDomains.length}（任何平台、任何安装态都算）`);
  // 数据面各域上面已逐行打过；这里只补启动链段那些「布尔与四值对不上」的落差
  //   （比如老格式锁：第③项照旧 PASS，但它实际没验到）——否则读日志的人会以为那一项验过了。
  const dataIds = new Set(dataDomains.map((d) => d.id));
  for (const s of soft) if (!dataIds.has(s.id)) push(s.id, `[startup-check] SOFT ${s.text}`);
  push(null, `[startup-check] ${hard.length} 条硬红（机器自己坏了，SKIP 路径下也判红）· ${soft.length} 条软报`
    + `（本次不判红·STRICT=1 时按分级升红：${soft.filter((s) => strictWorthy(s.kind)).length} 条会升）`
    + `${hard.length || soft.length ? '：' + [...hard.map((h) => `硬红 ${h.id}`), ...soft.map((s) => `软报 ${s.id}(${s.kind})`)].join('、') : ''}`);
  return lines;
}

/** 落一行 JSON / 打印人话，然后按退出码收口。skipReason 非空＝走 SKIP 路径。 */
function finish({ skipReason, chainResults, probeFact, backupFact, diskFact }) {
  const chainBooleans = {};
  for (const [k, okv] of chainResults) chainBooleans[k] = okv;
  const facts = { ...chainFacts(), probe: probeFact, backup: backupFact, disk: diskFact };
  const { verdicts, soft, hard } = judge(facts, chainBooleans);
  const chainPass = chainResults.filter(([, okv]) => okv === true).length;
  const chainTotal = chainResults.length;
  const dataDomains = HEALTH_DOMAINS.filter((d) => d.segment === 'data');
  const dataPass = dataDomains.filter((d) => verdicts[d.id] === 'pass').length;

  const lines = report({ skipReason, verdicts, soft, hard, facts, chainBooleans, chainPass, chainTotal, dataDomains, dataPass });

  // 运行时默认拒绝断言：判定里出现的每个 id（verdicts 的键 / soft[].id / hard[].id / 报告行的 id）
  // 都必须在注册表里登记。没登记的读数溜进来 ⇒ 当场多印一行并判红，不等门禁下次跑。
  const strayIds = auditJudgement({
    verdicts,
    soft: [...soft, ...lines.filter((l) => l.id).map((l) => ({ id: l.id }))],
    hard,
  }).unknown;
  if (strayIds.length) {
    lines.push({ id: null, text: `[startup-check] 判定里出现了注册表没登记的读数：${strayIds.join('、')}——新加健康读数必须先在 scripts/health-domains.mjs 表态` });
  }

  for (const l of lines) emit(l.text);
  if (DRY) {
    say(JSON.stringify({
      // 启动链段的四个布尔键与 pass/total：自 T91 起语义一字未改（SKIP 时 pass:0 / total:4）——
      // 只看退出码或只读这几个键的调用方，判据一点没变。新读数一律走下面的新键，纯加法。
      task: chainBooleans.task ?? null,
      lockPid: chainBooleans.lockPid ?? null,
      heartbeat: chainBooleans.heartbeat ?? null,
      health: chainBooleans.health ?? null,
      pass: chainPass,
      total: chainTotal,
      chainPass,
      chainTotal,
      backup: verdicts.backup,
      disk: verdicts.disk,
      dataPass,
      dataTotal: dataDomains.length,
      verdicts,
      soft,
      hard,
      skip: skipReason ?? null,
      // 打印出来的每一行原话 + 它说的是哪个域（汇总/SKIP 行 id 为 null）。
      // 门禁拿 text 跟脚本真实打印的行逐字比对，拿 id 过注册表——手写一行冒充读数，两处都对不上。
      lines,
      // 2026-09-09 收官轮新增的两样**对账真值**（纯加法，只在 --dry 这一行 JSON 里）：
      //   facts   本次采到的六域原始事实——闸⑧拿它把「这一趟本该打印的每一行」现拼一遍再逐字比对。
      //           没有它，闸⑧就只能退回「逐维认形状」，而没列到的维度就是静默放行。
      //   strict  STRICT 开没开——SKIP 汇总行那句括注有两副面孔，没它就核对不了印的是哪一副。
      // 两个键都已在 health-domains.mjs 的 CHECK_META_KEYS 里登记（闸①按名单默认拒绝）。
      facts,
      strict: STRICT,
    }));
  }

  // STRICT 只把「该盯的」软报升红：config / signal 升，noise（磁盘 tight）与 unverified（压根没验到）不升。
  const softRed = STRICT && soft.some((s) => strictWorthy(s.kind));
  if (strayIds.length) process.exit(1);
  if (skipReason) process.exit(hard.length || STRICT ? 1 : 0);
  process.exit(chainPass === chainTotal && hard.length === 0 && !softRed ? 0 : 1);
}

/** SKIP 收口：启动链段不判，数据面段照常算（备份/磁盘跟计划任务、跟 Windows 毫无关系，绝不被一起吞掉）。 */
function skip(reason) {
  const backupFact = readBackupFacts();
  finish({
    skipReason: reason,
    chainResults: [['task', null], ['lockPid', null], ['heartbeat', null], ['health', null]],
    probeFact: { status: null, port: PORT },
    backupFact,
    diskFact: readDiskFacts(null),
  });
}

if (!DRY && process.platform !== 'win32') skip('非 Windows（计划任务/监督器为 Windows 形态）');
if (fs.existsSync(STOP)) skip('检测到有意停止旗标（backend.stop），跳过启动链断言');

// 到这儿才去查计划任务（上面两条 skip 都不需要它，别为它等一次外部子进程）
task = taskPresent();

// 看护计划任务没注册 ⇒ 这条启动链根本还没装上（本机没跑过设置页「开机自启」或 register-autostart.ps1，
//   云端还等 D5 的管理员授权）——如实标「未验」而不是判红；STRICT=1 时改判失败，装完即可当硬门禁用。
if (!task) {
  skip(lock.exists
    ? `未安装态（看护计划任务 ${TASK_NAME} 未注册，本机只有监督器锁——设置页开「开机自启」或跑 scripts/register-autostart.ps1；见 docs/upgrade-plan.md D5）`
    : `未安装态（既无看护计划任务 ${TASK_NAME} 也无监督器锁——见 docs/upgrade-plan.md D5）`);
}

// ②：判定统一到 lockVerdict（take＝该接管＝持锁者已不在服务）。老格式锁是唯一一处例外，见文件头。
const lockPidOk = oldFormatLock ? lock.alive : !verdict.take;
// ③：**一字未改**——仍是 60 秒新鲜线。它比 lockVerdict 的 120 秒接管线更紧；
//    lockVerdict 多出来的那些接管理由（pid 不在 / 锁里没 pid / 老格式）本就是第②项的事，
//    压进这一项只会让「FAIL 锁心跳 · 0s 前」这种自相矛盾的输出冒出来。
//    两条断言各报各的事实，判「算不算过」的尺子写在注册表的 heartbeat 域里。
const heartbeatOk = lock.ageMs < 0 ? true : lock.ageMs < 60_000;
const probe = await healthProbe();
const health = probe.status === 200;
// chainResults 只剩「断言键 + 布尔」两列。
// 2026-09-09 收官轮把原先那两列（label / detail）搬进了注册表的 assertLabel / assertDetail：
// 文字**一字未改**，只是不再有第二份平行文案——留着它就等于把 T91 那四句话在仓库里写两遍，
// 而闸⑧只够得着其中一份（复核实测穿过去的 9 条全在这一族）。
const chainResults = [
  ['task', task],
  ['lockPid', lockPidOk],
  ['heartbeat', heartbeatOk],
  ['health', health],
];

finish({
  skipReason: null,
  chainResults,
  probeFact: { status: probe.status, port: PORT },
  backupFact: readBackupFacts(),
  diskFact: readDiskFacts(probe.body),
});
