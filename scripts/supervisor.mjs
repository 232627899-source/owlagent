#!/usr/bin/env node
// OwlAgent 后端监督器（2026-08-27 根解版·替代 VBS）
// 设计铁律（用户「从根解决·问题不该出现」）：
//   单例用「原子锁文件 + PID 存活校验」＝操作系统级确定性，绝不靠 WMI 进程表猜谜（幽灵/自匹配/冷启动误判全消）；
//   自我隐藏分离（windowsHide），调用方（计划任务/启动器）即起即走；纯 node 内置模块·零依赖·随包自带。
// 职责：拉起后端（隐藏·日志全落盘）→ 死了按退避重启 → 75s 宽限后做健康探针（12 连败≈60s 判僵尸杀树）→ 见停止旗标不再重启，等后端退出再释放锁。
import fs from 'node:fs';
import { tryInstanceLock } from './instance-lock.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decideRespawn, holdBlocks, isNativeCrash, lockVerdict, layoutEnv, posixPath, startFileProblem, windowsLoopbackPorts } from './supervisor-policy.mjs'; // T97 归档/重启判据 + 单例锁判据：都抽成纯函数，与单测共用同一把尺
// T11：取证层（目录名/现场首行/小转储注册/致命报告搬移/启动页静态记录）也抽成可单测的函数，IO 全从参数进
import { archiveDirName, sceneHeadline, exitLabel, registerLocalDumps, collectFatalReports, moveFatalReports, lastExitJs } from './supervisor-forensics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // dev=仓库根 / 包=安装根\app
const WIN = process.platform === 'win32';
// 哪条路把监督器拉起来，都指向同一份数据与随包运行时（判据见 supervisor-policy.mjs 的 layoutEnv）；已设过的变量不动。
const LAYOUT = (() => {
  const home = process.env.USERPROFILE || os.homedir();
  const exists = (file) => { try { return fs.existsSync(file); } catch { return false; } };
  const layout = layoutEnv({ root: ROOT, home, platform: process.platform, env: process.env, exists, stat: fs.statSync, ...path });
  Object.assign(process.env, layout.env);
  if (!WIN) process.env.PATH = posixPath({ current: process.env.PATH, home, platform: process.platform, exists });
  return layout;
})();
const DATA = process.env.OWLAGENT_APP_DATA;
const LOGS = path.join(DATA, 'logs');
const LOCK = path.join(DATA, 'supervisor.lock');
const STOP = path.join(DATA, 'backend.stop');
const PORT = process.env.OWLAGENT_PORT || '8787';
const ENTRY = path.join(ROOT, 'apps', 'backend', 'dist', 'index.js');
const HEALTH = `http://127.0.0.1:${PORT}/api/health`;
const COMPILE_CACHE = path.join(DATA, 'compile-cache');
// 云服务器安装没有公开模式、或者用管理员身份替别的账号启动：不往下走。放在建目录、写日志之前——那时写下的文件服务账号读不了。
if (!WIN) {
  const guard = await import(pathToFileURL(path.join(ROOT, 'apps', 'backend', 'dist', 'runtime', 'install-guard.js')).href).catch(() => null);
  const refusal = guard ? guard.startRefusal(guard.installFacts(ROOT, DATA)) : ''; // 取不到＝没编译或包不完整，后端自己也有这道核对
  if (refusal) { console.error(refusal); process.exit(78); }
}
for (const d of [DATA, LOGS, COMPILE_CACHE]) fs.mkdirSync(d, { recursive: true });
const START_AT = Date.now();
const BOOT_AT = START_AT - os.uptime() * 1000; // 本次开机时刻（约数）
const HOLD = path.join(DATA, 'supervisor-hold.json'); // 「重启治不好，已停止自动重拉」的记号，见 holdBlocks
// T11：启动页 starting.html 所在目录——仓库版就是 ROOT，安装包版在 ROOT 的上一层（ROOT=<安装根>\app）。
//   监督器把「上次为什么退出」写成同目录的 last-exit.js，供 file:// 打开的启动页用经典 <script src> 读到。
const STARTING_DIR = (() => {
  for (const d of [ROOT, path.resolve(ROOT, '..')]) {
    try { if (fs.existsSync(path.join(d, 'starting.html'))) return d; } catch { /* 探不到就看下一个 */ }
  }
  return ROOT;
})();

// —— 拉起来源（T91）：优先环境变量 OWLAGENT_LAUNCHER，其次 --launcher <值> 命令行参数，都没有＝未标注。
//    task=看护计划任务 / script=启动脚本 / backend=后端一键拉起 / shell=工具壳或手工。
//    「后端无声消失」的排障靠它一眼看出这次是谁拉起来的（工具壳拉的会随会话结束一起走）。
const LAUNCHER = (() => {
  const env = String(process.env.OWLAGENT_LAUNCHER || '').trim();
  if (env) return env;
  const i = process.argv.indexOf('--launcher');
  return i > 0 && process.argv[i + 1] ? String(process.argv[i + 1]).trim() : '';
})();
// 谁把它**自动**拉回来的（task / nanny；用户主动启动时为空）。单独一项而不改 LAUNCHER：
//   nanny 继承了原来的 OWLAGENT_LAUNCHER，HTTPS 部署还靠那个值认运行模式；混在一起，日志就看不出发生过「无声消失」。
const REVIVED_BY = (() => {
  // 命令行优先：看护进程继承着上一个监督器留下的环境变量，只有命令行说得清这一次是谁拉的。
  const i = process.argv.indexOf('--launcher');
  const detached = process.env.OWLAGENT_SUP_DETACHED === '1' && process.env.OWLAGENT_REVIVED_BY !== undefined;
  const by = i > 0 ? String(process.argv[i + 1] || '').trim() : detached ? process.env.OWLAGENT_REVIVED_BY : LAUNCHER;
  return by === 'task' || by === 'nanny' ? by : '';
})();
const LAUNCHER_LABEL = REVIVED_BY === 'nanny' ? '由看护进程拉回'
  : { task: '由计划任务拉起', script: '由启动脚本拉起', backend: '由后端一键拉起', https: '由 HTTPS 代理拉起', shell: '由工具壳/手工拉起' }[LAUNCHER] || '拉起来源未标注';

const ts = () => new Date().toLocaleString('sv').replace('T', ' ');
function log(msg) {
  try { fs.appendFileSync(path.join(LOGS, 'supervisor.log'), `${ts()} ${msg}\n`); } catch { /* 绝不因日志炸 */ }
}
// 没权限发信号（EPERM）也说明进程在，不能当成已经退出。
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

// —— 上次升级半路断了电（macOS / Linux 安装版）：先收拾好再往下走，见 posix-upgrade.mjs 的 settleInterrupted。
//    登录项和用户服务直接起监督器，不经过 owlagent.sh：没换完的程序不能就这样跑起来，升级留下的停止标记也只有这里收得走。
if (!WIN && LAYOUT.packaged) {
  const upgrade = await import('./posix-upgrade.mjs').catch(() => null); // 取不到＝包不完整，没法收拾，照常启动
  let restored = false;
  try { restored = !!upgrade?.settleInterrupted(LAYOUT.installRoot, { data: DATA, port: PORT }); }
  catch (e) {
    const why = `上次升级没有完成，现在也没能恢复，没有启动：${e.message}`;
    log(why);
    console.error(why);
    process.exit(78);
  }
  if (restored) {
    log('上次升级没有完成，已经恢复成升级前的程序');
    // 自己还是换掉的那一版。下面分离时重新拉起的就是恢复后的；已经在前台的没有这一步，退出去让系统服务重新拉起。
    if (process.env.OWLAGENT_SUP_DETACHED === '1') process.exit(1);
  }
}

// 桌面启动器以外，看护、计划任务、系统服务也可以直接到这里。先让中断的升级完成恢复，
// 再检查入口；缺文件时不能清掉原有的停拉记号，更不能派生一个每隔 30 秒写一次崩溃现场的进程。
function requireBackend() {
  const problem = startFileProblem({
    root: ROOT, env: process.env, packaged: LAYOUT.packaged, join: path.join, backendOnly: true,
    readText: fs.readFileSync,
    isFile: (file) => { try { const stat = fs.statSync(file); return stat.isFile() && stat.size > 0; } catch { return false; } },
  });
  if (!problem) return;
  log(problem);
  console.error(problem);
  process.exit(78);
}
requireBackend();

// —— 停拉记号：自动拉起的见到就走；用户主动启动则清掉，给一次重新来过的机会。
{
  let hold = null;
  try { hold = JSON.parse(fs.readFileSync(HOLD, 'utf8')); } catch { /* 没有记号 */ }
  if (hold && holdBlocks(hold, REVIVED_BY, BOOT_AT, START_AT)) {
    log(`${LAUNCHER_LABEL}，被停拉记号拦下（${hold.kind}，写于 ${new Date(hold.at).toLocaleString('sv')}），这次不启动。手动启动不受影响`);
    process.exit(0);
  }
  if (hold) try { fs.unlinkSync(HOLD); } catch { /* 删不掉也不挡启动 */ }
}

// —— 自我隐藏分离：调用方同步起我，我立刻以隐藏窗口重拉自己再退出（无黑窗、无 console 闪烁）——
if (process.env.OWLAGENT_SUP_DETACHED !== '1') {
  spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    detached: true, stdio: 'ignore', windowsHide: true,
    // T91：来源随分离一起传下去（argv 的 --launcher 转成环境变量，子进程不必再解析命令行）
    env: { ...process.env, OWLAGENT_SUP_DETACHED: '1', OWLAGENT_LAUNCHER: LAUNCHER || 'shell', OWLAGENT_REVIVED_BY: REVIVED_BY },
  }).unref();
  process.exit(0);
}

// —— 单例：原子锁文件（'wx' 独占创建）+ 持有者**存活且心跳新鲜**校验。 ——
const lockRecord = () => JSON.stringify({
  pid: process.pid, startedAt: START_AT, heartbeatAt: Date.now(), port: Number(PORT),
  launcher: LAUNCHER || '', ppid: process.ppid, ...(REVIVED_BY ? { revivedBy: REVIVED_BY } : {}),
});
/** 读锁。写锁的一方换文件时，别的进程可能正好读到空内容：隔一小会儿重读几次，不把它当坏锁抢走。 */
function readLock() {
  for (let i = 0; ; i++) {
    try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (e) {
      if (e.code === 'ENOENT' || i >= 3) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
    }
  }
}
// 过期记录的判断、接管、心跳和退出必须互斥。单用 wx 只能保护首次创建，
// 两个进程先读同一份旧记录再删除时，较晚的一方还会删掉刚写好的新记录。
const ownsLock = (rec) => rec?.pid === process.pid && rec.startedAt === START_AT;
function beginLockUpdate() {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 25; i++) {
    const unlock = tryInstanceLock(LOCK);
    if (unlock) return unlock;
    Atomics.wait(pause, 0, 0, 25);
  }
  return null;
}
function replaceLock() {
  const tmp = `${LOCK}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, lockRecord());
    fs.renameSync(tmp, LOCK);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 没有临时文件 */ }
    throw err;
  }
}
function acquireLock() {
  const unlock = beginLockUpdate();
  if (!unlock) {
    log('singleton: another supervisor is updating the lock - handing off & exiting');
    return false;
  }
  try {
    try {
      fs.writeFileSync(LOCK, lockRecord(), { flag: 'wx' });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    let prev;
    try { prev = readLock(); } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
    const alive = Number.isInteger(prev?.pid) && prev.pid > 0 && pidAlive(prev.pid);
    const v = lockVerdict(prev, Date.now(), alive, process.pid, BOOT_AT);
    if (!v.take) {
      log(`singleton: lock held by live pid=${prev.pid} - handing off & exiting（${v.why}）`);
      return false;
    }
    let lastBeat = '';
    try { lastBeat = ' · 上次心跳停在 ' + new Date(fs.statSync(LOCK).mtimeMs).toISOString(); } catch { /* 读不到就算了 */ }
    log(`singleton: stale lock - taking over（${v.why}${lastBeat}）`);
    replaceLock();
    return true;
  } finally { unlock(); }
}

// 与后端守卫同节奏，每 10 秒续一次。写入失败保留上一份完整心跳，下一轮重试。
let lockTimer;
function writeLock() {
  try {
    const unlock = tryInstanceLock(LOCK);
    if (!unlock) return;
    let cur;
    try {
      try { cur = readLock(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (!cur || ownsLock(cur)) return replaceLock();
    } finally { unlock(); }
    if (Number.isInteger(cur?.pid) && cur.pid > 0) yieldTo(cur);
  } catch { /* 心跳写失败绝不炸监督器 */ }
}
function releaseLock() {
  const unlock = beginLockUpdate();
  if (!unlock) return;
  try {
    // 读锁文件期间可能暂时不准删除。只重试短暂占用，每次重新核对归属。
    for (let attempt = 0; ; attempt++) {
      if (!ownsLock(readLock())) return;
      try {
        fs.unlinkSync(LOCK);
        return;
      } catch (err) {
        const busy = err.code === 'EBUSY' || (WIN && (err.code === 'EPERM' || err.code === 'EACCES'));
        if (!busy || attempt >= 8) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  } finally { unlock(); }
}

/**
 * 锁已经归另一个活着的监督器：手上没有后端就退出，免得两个一起看护、轮流拉起后端。
 * macOS / Linux 上手里有后端也退：后端不随我结束，对方会按守卫档案把它接过去（adoptBackend）。
 * Windows 上未分离的子进程会随监督器一起结束，所以那边维持原样、继续看着手里这个后端。
 */
function yieldTo(cur) {
  const fresh = Date.now() - Number(cur.heartbeatAt || 0) < 30_000;
  if (!fresh || !pidAlive(cur.pid) || (activeChild && WIN)) return;
  log(`--- 锁已由另一个监督器 pid=${cur.pid} 持有，本进程让位退出`);
  clearInterval(lockTimer);
  process.exit(0);
}

/** 父进程名/PID（取不到就报未知——排障用，绝不因此影响启动）。 */
function parentDesc() {
  const ppid = process.ppid;
  let name = '未知';
  if (!WIN) {
    try {
      name = process.platform === 'linux'
        ? fs.readFileSync(`/proc/${ppid}/comm`, 'utf8').trim()
        : path.basename(execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(ppid)], { encoding: 'utf8', timeout: 3000 }).trim());
    } catch { /* 取不到名字不影响启动 */ }
  }
  if (WIN) {
    try {
      const csv = execFileSync('tasklist', ['/FI', `PID eq ${ppid}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      const m = csv.match(/^"([^"]+)"/);
      if (m) name = m[1];
    } catch { /* 取不到名字不影响启动 */ }
  }
  return `${name}/${ppid}`;
}

let stopSignal = '';
let activeChild;
if (!acquireLock()) process.exit(0);
lockTimer = setInterval(writeLock, 10_000);
lockTimer.unref?.();
// 端口改过时告诉启动页（它是 file:// 打开的静态页，拿不到环境变量）；用缺省端口就把上回留下的清掉。
if (WIN) try {
  const note = path.join(STARTING_DIR, 'launch-port.js');
  if (PORT === '8787') fs.rmSync(note, { force: true });
  else fs.writeFileSync(note, `window.__owlPort=${Number(PORT)};\n`);
} catch { /* 目录只读：启动页照旧探缺省端口 */ }
log(`--- supervisor start, port=${PORT}, entry=${path.relative(ROOT, ENTRY)}, pid=${process.pid}, ppid=${process.ppid}, ${LAUNCHER_LABEL}`);

// —— T11 崩溃小转储（Windows 错误报告 LocalDumps）：原生层崩溃（fail-fast 3221226505）连日志都来不及写，
//    只有转储说得清是谁崩的。HKCU 级（绝不动机器级设置）、DumpType=1 小转储、DumpCount=5 自封顶。
//    注册失败只记一行**绝不阻断启动**（其余取证照常，只是原生层崩溃时少一份 .dmp）；
//    该设置影响当前用户的所有 node.exe，Windows 也只在显式设置 OWLAGENT_WER_DUMPS=1 时写入。
//    reg add /f 本身幂等，每次监督器启动写一遍即可。
const DUMP_DIR = path.join(DATA, 'diagnostics', 'dumps');
try { fs.mkdirSync(DUMP_DIR, { recursive: true }); } catch { /* 建不了也不挡启动 */ }
setImmediate(() => {
  log(`supervisor 父进程=${parentDesc()}`);
  const r = registerLocalDumps({ dumpDir: DUMP_DIR, platform: process.platform, env: process.env, execFile: execFileSync });
  // 如实说（2026-09-20 真机复核：9/06 起 7 次 0xC0000409，转储目录一份没有、Windows 错误报告里也一条 node 记录都没有）：
  //   node 启动时会自己 SetErrorMode(0x8003) 把 Windows 错误报告关掉（断案见 docs/known-gaps.md 第 7 条「7 续三」），
  //   这个登记对 node 自己的原生快速失败**等不到调用**——日志绝不能再说「已注册」，让人以为崩了会有 .dmp 可查。
  if (r.skipped) {
    if (WIN) log('已跳过小转储登记（' + r.reason + '），其余取证照常');
    return;
  }
  if (r.ok) log(`已登记崩溃小转储目录：${DUMP_DIR}——但 node 启动时会关掉 Windows 错误报告，原生快速失败（0xC0000409）这类崩溃目前留不下 .dmp，现场以归档目录里的 现场.md 为准`);
  else log(`未能注册小转储（${r.reason}）——其余取证照常（现场以归档目录里的 现场.md 为准）`);
});

const stopFlagged = () => !!stopSignal || fs.existsSync(STOP);
// macOS / Linux 的进程查询只有一份真源：后端编译产物里的 posix-process.js（与 verify-stop.mjs 取守卫模块同一条路）。
//   取不到（没编译 / 包不完整）返回 null，由调用处按「查不清就不动手」处理。
const posixTools = () => import(pathToFileURL(path.join(ROOT, 'apps', 'backend', 'dist', 'runtime', 'posix-process.js')).href).catch(() => null);
const killTree = (pid) => WIN
  ? spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
  : posixTools().then((tools) => {
    if (tools) return tools.killPosixTree(pid);
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
    return true;
  });
// 启动输出（backend-boot.out）体量封顶（2026-09-20 真机：用户这台从 8/29 起一路涨到 10.8MB 还在涨——
//   应用日志 app-*.log 早有「超 3MB 就留尾 2MB」的轮转，这一份漏了；通道断线刷屏那阵子一天能涨 1MB）。
//   只在**要拉起新后端那一刻**做：上一个后端已经退出、没人占着这个句柄，Windows 上截断才安全。
//   与 core/logger.ts 同一口径；截断从第一个换行起，绝不把一行从中间劈开；失败一律不挡启动。
const BOOT_OUT_MAX = 3 * 1024 * 1024;
const BOOT_OUT_KEEP = 2 * 1024 * 1024;
function rotateBootOut() {
  const f = path.join(LOGS, 'backend-boot.out');
  try {
    const size = fs.statSync(f).size;
    if (size <= BOOT_OUT_MAX) return;
    const fd = fs.openSync(f, 'r');
    let kept;
    try {
      const buf = Buffer.alloc(BOOT_OUT_KEEP);
      const n = fs.readSync(fd, buf, 0, BOOT_OUT_KEEP, size - BOOT_OUT_KEEP);
      const nl = buf.indexOf(0x0a);
      kept = buf.subarray(nl >= 0 && nl + 1 < n ? nl + 1 : 0, n);
    } finally {
      fs.closeSync(fd);
    }
    const head = Buffer.from(`--- 启动输出超过 ${Math.round(BOOT_OUT_MAX / 1024 / 1024)}MB，已保留最近约 ${Math.round(BOOT_OUT_KEEP / 1024 / 1024)}MB（更早的按体量封顶清掉，与 app-*.log 同口径）：${ts()} ---\n`, 'utf8');
    fs.writeFileSync(f, Buffer.concat([head, kept]));
    log(`启动输出已轮转：${Math.round(size / 1024 / 1024)}MB → 约 ${Math.round((head.length + kept.length) / 1024 / 1024)}MB（留最近一段）`);
  } catch {
    /* 轮转失败绝不挡启动：大不了这一份继续长，日志里有 supervisor.log 兜底 */
  }
}
const bootOut = () => {
  rotateBootOut();
  return fs.openSync(path.join(LOGS, 'backend-boot.out'), 'a');
};
// （冷启动排障期的逐模块秒表 mod-timing.mjs 已随排查收官退役——2026-08-30 真机体检：残留注入让 module-timing.log 攒到 28MB 且每 4 秒追加；
//   同日 [image-size] 诊断同款收口：排查完成即退役。要再用从 git 历史取回放进 apps/backend/ 即可。）

// T94：先请后端自己优雅关停（等在跑的活到检查点上限 5s → 冲刷会话 → 排空 → 收连接），等它自己走；
//   不成再 killTree。绝不为了「快」直接砍——砍掉的是用户正在生成的东西和还没落盘的最后几秒对话。
async function notifyGracefulStop(pid, waitMs) {
  try {
    const preferred = Number(PORT);
    const ports = WIN
      ? windowsLoopbackPorts(execFileSync(path.join(process.env.SystemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP'],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 8 << 20, windowsHide: true }), pid, preferred)
      : (await posixTools())?.posixLoopbackPorts(pid, preferred);
    // 接管旧后端时端口可能已经改过。多个候选都不是原端口，就不能确定哪个才是关停接口。
    if (!ports?.length || (ports.length > 1 && ports[0] !== preferred) || activeChild?.pid !== pid) return false;
    const guard = JSON.parse(fs.readFileSync(path.join(DATA, 'backend-guard.json'), 'utf8'));
    if (guard?.pid !== pid || !guard.token) return false;
    const r = await fetch(`http://127.0.0.1:${ports[0]}/api/chat/system/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Guard-Token': guard.token },
      body: JSON.stringify({ mode: 'graceful', waitMs }),
      redirect: 'error',
      signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
    });
    if (r.status !== 200 || (await r.json())?.ok !== true) return false;
    log(`graceful shutdown requested (pid=${pid})`);
    return true;
  } catch { return false; }
}

async function requestGracefulStop(pid) {
  if (!await notifyGracefulStop(pid, 5000)) return false;
  for (let i = 0; i < 40; i++) {
    if (!pidAlive(pid)) return true;
    await new Promise((res) => setTimeout(res, 250));
  }
  return !pidAlive(pid);
}

// 2026-10-21：监督器自己的死因也要留痕——没有这几行，被杀/异常退出时日志里一片空白（真机已发生一次）。
process.on('exit', (code) => { try { log(`--- supervisor os-exit code=${code}`); } catch { /* 最后一行打不出来也无能为力 */ } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  try {
    process.on(sig, () => {
      log(`--- supervisor got ${sig}`);
      const child = activeChild;
      // macOS / Linux 上后端不随监督器结束：自己走之前必须把它也请走，否则留下一个没人看护、还占着端口的后端。
      const terminate = () => { if (!WIN && child) try { process.kill(child.pid, 'SIGTERM'); } catch { /* 已退出 */ } };
      if (stopSignal || !child) { terminate(); return supervisorExit(sig); }
      stopSignal = sig;
      // Windows 会连带结束未分离的子进程。一次信号先让后端写完数据，重复信号仍可立即退出。
      void notifyGracefulStop(child.pid, 5000).then((ok) => { if (!ok) terminate(); }); // 冷启动中守卫还没就绪：退回直接发信号
      setTimeout(async () => {
        if (!WIN && child === activeChild) await killTree(child.pid);
        supervisorExit(sig + ' timeout');
      }, 20_000).unref();
    });
  } catch { /* 平台不支持 */ }
}
try { process.on('uncaughtException', (e) => { try { log(`--- supervisor uncaught: ${e && e.message ? e.message : e}`); } catch { /* 同上 */ } process.exit(1); }); } catch { /* 同上 */ }
try { process.on('unhandledRejection', (e) => { try { log(`--- supervisor unhandledRejection: ${e && e.message ? e.message : e}`); } catch { /* 同上 */ } }); } catch { /* 同上 */ }

function supervisorExit(reason) {
  log(`--- supervisor exit (${reason})`);
  if (lockTimer) clearInterval(lockTimer); // T91：先停心跳再删锁（绝不在锁已删后又被心跳写回来）
  try { releaseLock(); } catch { /* 接管或清理已发生，不能跨过所有权核对删除 */ }
  process.exit(0);
}

let backoff = 2;
// X-02（2026-09-13）：fail-fast 瞬崩连续计数（内存态即可——监督器自身重启时清零重来，口径保守不冤枉）：
//   同签名连死两次且每次存活不足 5 秒 → 判「重启治不好」（系统在下线/原生依赖坏），停拉留现场（照 78 先例）。
let immediateCrashStreak = 0;
// —— 探针（2026-09-01 云端真机「health probe failing 刷屏但后端活得好好的」）：主探针改为 TCP 直连端口——
//   「进程在+端口在听」即视为活（这是看护的真正职责）；HTTP ready 只作参考、不再决定生死。
//   原 HTTP 探针在部分 Windows Server 上对本机回环 fetch 间歇性失败（真后端却在正常服务），误报吓人且可能误杀。
import net from 'node:net';
function tcpAlive(port) {
  return new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 3000 });
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('timeout', () => { s.destroy(); res(false); });
    s.once('error', () => { s.destroy(); res(false); });
  });
}

// —— T97 停滞旗标握手：后端进程内的事件循环看门狗强杀自己之前，会在数据根落一份 loop-stall.flag。
//    Windows 上强杀的退出码恒为 1（TerminateProcess），与「一键重启」撞码——所以监督器**认旗不认码**。
//    与 backend-guard.json 同一个 DATA 目录（同源，不引入新的路径假设）；读后即删，绝不让一次卡死影响下一轮判定。
function readStallFlag(dataDir, pid) {
  try {
    const f = path.join(dataDir, 'loop-stall.flag');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    try { fs.unlinkSync(f); } catch { }
    if (!j || j.pid !== pid) return null;                       // 不是这个孩子留下的旗，不认
    if (Date.now() - Number(j.at || 0) > 120000) return null;   // 过期旗不认
    return j;                                                   // { pid, at, ageMs, dir }
  } catch { return null; }
}

// 端口上到底有没有人在听（netstat 取证；查不出来一律当「有人听」＝不确定就不杀，绝不误杀）。
async function portHasListener(port) {
  if (!WIN) {
    const listeners = (await posixTools())?.posixListeners([port]);
    return listeners ? listeners.has(port) : true;
  }
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    return out.split('\n').some((l) => {
      if (!/\bLISTEN(?:ING)?\b/.test(l)) return false;
      const local = l.trim().split(/\s+/)[1] || '';
      const i = local.lastIndexOf(':');
      return i >= 0 && Number(local.slice(i + 1)) === port;
    });
  } catch { return true; }
}

function spawnBackend() {
  const outFd = bootOut();
  let child;
  try {
    child = spawn(process.execPath, [
      '--max-old-space-size=4096',
      '--report-on-fatalerror', `--report-directory=${LOGS}`,
      ENTRY,
    ], { cwd: ROOT, stdio: ['ignore', outFd, outFd], windowsHide: true, detached: false,
      env: { ...process.env, NODE_COMPILE_CACHE: COMPILE_CACHE } }); // 编译缓存提速冷启动
  } finally {
    try { fs.closeSync(outFd); } catch { /* 子进程已继承副本，监督器立即释放句柄以防锁住轮转 */ }
  }

  log(`spawn: node ${path.relative(ROOT, ENTRY)} -> pid=${child.pid}`);
  return superviseChild(child, Date.now(), new Promise((res) => child.once('exit', (code, signal) => res({ code, signal }))));
}

/**
 * macOS / Linux：上一个监督器没了、它拉起的后端还活着（不随父进程结束）——接过来看护，而不是再起一个。
 * 再起的那个会因单实例锁让位退出，监督器就会每隔几十秒空转一次，真后端却始终没人看着。
 * 只接「守卫档案逐项核验通过、心跳新鲜」的那一个；核不上就返回 null，照常拉起新的。
 */
async function adoptBackend() {
  if (WIN) return null;
  let target;
  try {
    const { ProcessGuard } = await import(pathToFileURL(path.join(ROOT, 'apps', 'backend', 'dist', 'runtime', 'process-guard.js')).href);
    target = new ProcessGuard(DATA, { port: Number(PORT), expectedEntry: ENTRY }).verifyStopTarget();
  } catch { return null; }
  if (!target.ok || target.heartbeatStaleMs > 60_000) return null;
  const { pid } = target;
  log(`接管仍在运行的后端 pid=${pid}（上一个监督器已不在）`);
  const exited = new Promise((res) => {
    const timer = setInterval(() => {
      if (pidAlive(pid)) return;
      clearInterval(timer);
      // 不是自己的子进程，拿不到退出码：后端正常关停前会留一张字条；没有字条就按异常退出处理。
      let code = 1;
      try {
        const note = JSON.parse(fs.readFileSync(path.join(DATA, 'exit-intent.json'), 'utf8'));
        if (note.pid === pid && Number.isInteger(note.code)) code = note.code;
      } catch { /* 没留字条 */ }
      res({ code, signal: null });
    }, 1000);
  });
  return superviseChild({ pid }, target.processCreatedAt, exited);
}

function superviseChild(child, t0, exit) {
  let fails = 0;
  activeChild = child;
  const exited = exit.then((result) => { activeChild = undefined; return result; });
  (function watch() {
    if (child !== activeChild) return;
    setTimeout(() => {
      if (child !== activeChild) return;
      if (stopFlagged()) {
        // 兼容只写停止旗标的启动器。只通知本轮子进程，等待它写完再释放锁。
        // 此处提前退出监督器会让 Windows 连带终止尚在写盘的后端。
        if (!stopSignal) void notifyGracefulStop(child.pid, 600_000).then(ok => {
          if (!ok) watch(); // 冷启动中守卫或 HTTP 可能尚未就绪
        });
        return;
      }
      const ran = (Date.now() - t0) / 1000;
      if (ran > 75) { // 与 vbs 同口径：宽限内不探；探针超时≠死，12 连败（≈60s）才是僵尸
        tcpAlive(Number(PORT)).then((alive) => {
          if (child !== activeChild || stopFlagged()) return;
          if (alive) { fails = 0; return; }
          // T97：探针降为软信号。12 连败（≈60s）只写 WARN，**不再杀**——「事件循环卡死」这一路本来就
          //   抓不到（内核照样完成三次握手，探针恒绿），现已交给进程内的看门狗专办。
          //   但「进程活着、端口没人听」是另一种真病（listen 失败没退 / server 被关掉），那条自愈路绝不砍：
          //   再等 ~60s（24 连败）后跑一次 netstat 取证——端口确实没人在听才动手，有人在听就只再 WARN 一次。
          if (++fails === 12) log(`health probe failing (pid=${child.pid}) ~60s - WARN only, 卡死交给进程内看门狗`);
          if (fails >= 24 && fails % 12 === 0) {
            void portHasListener(Number(PORT)).then((listening) => {
              if (child !== activeChild || stopFlagged()) return;
              if (listening) {
                log(`health probe still failing (pid=${child.pid}) but port ${PORT} HAS a listener - 探针抖动，绝不误杀`);
              } else {
                log(`ZOMBIE: alive but port ${PORT} not listening ~120s (监听表取证) -> graceful first, then kill tree pid=${child.pid}`);
                requestGracefulStop(child.pid).then((gone) => { if (!gone && child === activeChild && !stopFlagged()) killTree(child.pid); });
              }
            });
          }
        }).finally(() => { watch(); });
        return;
      }
      watch();
    }, 5000);
  })();
  // T11：把这一轮的起跑时刻一并回传——搬 report.*.json 时靠它筛出「本轮产出的」，绝不把上一轮的旧报告混进现场
  return exited.then(({ code, signal }) => ({ code, signal, ran: (Date.now() - t0) / 1000, pid: child.pid, startedAt: t0 }));
}

(async function loop() {
  for (;;) {
    if (stopFlagged()) break;
    const { code, signal, ran, pid, startedAt } = await (await adoptBackend() || spawnBackend());
    if (stopFlagged()) break;
    log(`backend run ended after ${Math.round(ran)}s (exit=${code}${signal ? `, signal=${signal}` : ''})`);
    const stall = readStallFlag(DATA, pid);
    const decision = decideRespawn({ code, ran, stall: !!stall, prevBackoff: backoff, prevImmediateCrash: immediateCrashStreak, signal });
    if (isNativeCrash(code, signal) && ran < 5) immediateCrashStreak += 1; else immediateCrashStreak = 0;
    // —— 崩溃取证（T11·2026-09-03 首轮 / 2026-09-05 补全）：**只要不是干净退出就当场归档现场**，
    //    绝不留「无留痕消失」悬案。目录名与现场首行按码分档（fatal 70 / restart 71 / config 78 /
    //    loop-stall 86 / fail-fast 3221226505），一眼看出这次是哪一档。归档失败绝不影响重启主流程。
    if (decision.archive) {
      try {
        const DIAG = path.join(DATA, 'diagnostics');
        const dir = path.join(DIAG, archiveDirName(code, decision.archiveKind, Date.now(), signal));
        fs.mkdirSync(dir, { recursive: true });
        const tail = (file, n) => { try { const L = fs.readFileSync(file, 'utf8').split('\n'); return L.slice(-n).join('\n'); } catch { return `（读不到 ${file}）`; } };
        const today = ts().slice(0, 10);
        // T11：本目录里可能躺着 .dmp 崩溃转储（进程内存快照）——转交前让人心里有数。
        //   （它与致命错误报告都已在 core/zip.ts 的备份排除表里，机器上一个不删、但绝不出本机。）
        const dumpNote = `
> 本目录若含 .dmp 崩溃转储，它可能含运行期内存快照——发给技术支持前请先确认内容。转储与 report.*.json 都不会进任何备份包或交接包。
`;
        fs.writeFileSync(path.join(dir, '现场.md'),
          `${sceneHeadline(code, decision.archiveKind, signal)}\n\n${stall ? `> **事件循环卡死**：进程内看门狗已取证，心跳龄约 ${Math.round((stall.ageMs || 0) / 1000)} 秒，现场目录 ${stall.dir}\n\n` : ''}${decision.archiveKind === 'fatal-config' ? '> **配置错误（退出码 78）**：重启治不好，监督器已停止自动重拉——请按下面的原因改完配置再手动启动。\n\n' : ''}${!decision.respawn && decision.archiveKind === 'fail-fast' ? '> **fail-fast 二连瞬崩（每次存活不足 5 秒）**：重启治不好这类毛病，监督器已停止自动重拉——很可能是系统正在关机/注销、或原生依赖损坏；确认环境后手动启动即可（监督器拉起的新进程不受影响）。\n\n' : ''}- 时间：${ts()}，本次存活 ${Math.round(ran)} 秒\n- 退出码：${code}${signal ? `（被信号 ${signal} 结束${isNativeCrash(code, signal) ? '，多为原生层崩溃' : ''}）` : ''}${code === 3221226505 ? '（0xC0000409 fail-fast：栈保护触发/主动快速失败，多为原生层崩溃）' : ''}${dumpNote}\n\n## supervisor.log 尾部\n${'```'}\n${tail(path.join(LOGS, 'supervisor.log'), 40)}\n${'```'}\n\n## 后端应用日志尾部（app-${today}.log 最后 500 行）\n${'```'}\n${tail(path.join(LOGS, `app-${today}.log`), 500)}\n${'```'}\n\n## 启动输出尾部（backend-boot.out 最后 200 行）\n${'```'}\n${tail(path.join(LOGS, 'backend-boot.out'), 200)}\n${'```'}\n`);
        try {
          const tools = WIN ? null : await posixTools();
          if (tools) {
            const rows = [...(tools.posixListeners() || [])].map(([port, pid]) => `LISTEN ${port} pid=${pid || '?'}`);
            fs.writeFileSync(path.join(dir, 'netstat.txt'), rows.slice(0, 200).join('\n'));
          } else fs.writeFileSync(path.join(dir, 'netstat.txt'),
            execFileSync('netstat', ['-ano'], { encoding: 'utf8', timeout: 10000 }).split('\n').filter((l) => new RegExp(`${PORT}|17890|LISTENING`).test(l)).slice(0, 200).join('\n'));
        } catch { /* netstat 失败不影响 */ }
        // T11：--report-on-fatalerror 产出的诊断报告（spawnBackend 已把 --report-directory 指到 LOGS）一并收进本目录——
        //   一次崩溃的所有证据待在同一个文件夹里，发技术支持时不用东拼西凑。搬不动只少一份材料，绝不影响归档主流程。
        try {
          const moved = moveFatalReports({ fs, path, files: collectFatalReports({ fs, logsDir: LOGS, sinceMs: startedAt }), destDir: dir });
          if (moved) log(`已收入 ${moved} 份致命错误报告（report.*.json）`);
        } catch { /* 搬报告失败绝不影响归档主流程 */ }
        log(`已归档崩溃现场：${dir}`);
        // T11：最近一次异常退出的机读记录（后端 /api/health 与启动页据此给用户看得懂的提示）。
        //   刻意**不写 seenAt**——后端按「没有 seenAt ＝还没人确认过」判，用户点过「知道了」才补上这一格。
        //   被信号结束时没有退出码：按惯例记 128＋信号号，绝不写 null——读的一侧会把 null 当成 0（干净退出），提示就丢了。
        const exitCode = code ?? 128 + (os.constants.signals[signal] || 0);
        const lastExit = { code: exitCode, at: Date.now(), ranSec: Math.round(ran), dir, kind: decision.archiveKind, label: exitLabel(code, signal), ...(signal ? { signal } : {}) };
        try { fs.writeFileSync(path.join(DATA, 'diagnostics', 'last-exit.json'), JSON.stringify(lastExit)); } catch { }
        // T11：再给 file:// 打开的启动页留一份**静态可读**的副本——那个页面 fetch 不到 json（浏览器对 file:// 一律拒绝），
        //   只有经典 <script src> 读得到。目录只读或写不进去一律忽略，绝不影响重启。
        //   macOS / Linux 的启动器等后端就绪后直接打开网页、不用这一页，也绝不往安装目录（可能是签过名的应用程序包）里写东西。
        if (WIN) try { fs.writeFileSync(path.join(STARTING_DIR, 'last-exit.js'), lastExitJs(lastExit), 'utf8'); } catch { }
        // T143：给后端留一条告警队列记录——后端下次启动即消费上报（监督器自己没有通道，绝不在这里发消息）。
        //   T11：只在 notify 档才排队——一键重启(71) 是用户自己按的，取证照留、绝不当「异常退出」去打扰人。
        //   T11：后半句按**这次到底拉没拉起**如实写——配置错(78) 明明已经停手不再重拉，
        //   却照旧报「已自动重启」，用户就会一直等一个永远不会来的后端（诚实收口）。
        if (decision.notify) try {
          const tail = decision.respawn
            ? '已自动重启。'
            : '已停止自动重拉（重启治不好这类毛病）——原因与手动启动路径都写在归档现场的 现场.md 里。';
          fs.appendFileSync(path.join(LOGS, 'alerts-queue.ndjson'),
            JSON.stringify({ key: 'crash', level: 'error', at: Date.now(), fp: String(exitCode),
              text: `⚠️ 后端${exitLabel(code, signal)}（退出码 ${exitCode}，本次存活 ${Math.round(ran)} 秒），${tail}崩溃现场已归档：${dir}` }) + '\n', 'utf8');
        } catch { /* 绝不因写告警队列影响重启 */ }
      } catch (e) { log(`崩溃现场归档失败：${e?.message ?? e}`); }
    }
    if (!decision.respawn) {
      // 先留记号再退出：看护进程和计划任务见到它就不再自动拉回来（用户主动启动时清掉）。
      try { fs.writeFileSync(HOLD, JSON.stringify({ kind: decision.archiveKind, code, at: Date.now() })); } catch { /* 写不了就退回原来的样子 */ }
      log(decision.note);
      supervisorExit(decision.archiveKind || 'no-respawn');
      return;
    }
    backoff = decision.delaySec; // 判据在 supervisor-policy.mjs：卡死立刻拉起；其余与 vbs 同口径（短命快崩→退避翻倍；长跑后死→立即重启）
    if (decision.note) log(decision.note);
    log(`respawn in ${backoff}s`);
    for (let i = 0; i < backoff; i++) {
      if (stopFlagged()) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  supervisorExit(stopSignal || 'stop flag');
})();
