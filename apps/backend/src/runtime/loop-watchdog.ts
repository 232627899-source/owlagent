/**
 * T97 · 事件循环卡死看门狗（2026-09-05）。
 *
 * 要解决的病：主线程被一段同步代码按住（超大 JSON 同步解析、同步读大文件、死循环…）时，进程还活着、
 * 监听 socket 仍由内核完成三次握手——外层监督器的 TCP 探针**永远是假绿**，用户看到的是「一直转圈」，
 * 日志里一条都没有。谁都抓不到它。
 *
 * 做法（双段，缺一不可）：
 *  · 主线程每 5s 往 SharedArrayBuffer 写一次心跳，并把「在跑几个活 / 日志目录」落进 loop-heartbeat.json；
 *  · 独立工作线程每 1s 读心跳。心跳龄超过 OWLAGENT_LOOP_STALL_MS（默认 30s）→ 落现场 + 举旗 + 写 loop-stall.flag。
 *  · **软段**：主线程只要还能恢复（有限卡死），下一拍就看见旗 → 走 T94 关停链（等活到检查点 → 冲刷会话 →
 *    排空 → 收连接）→ 以专属退出码 86 退出，监督器立刻拉起。比「当场砍死」多冲刷一次会话，绝不丢数据。
 *  · **硬段**：主线程真·永久吊死（宽限期内一次 ack 都不刷）→ 工作线程 process.kill(pid,'SIGKILL') 强杀。
 *
 * 为什么不照卡片字面在 worker 里 `process.exit(86)`：实测（2026-09-05 本机 node）worker 线程里调
 * `process.exit()` **只结束这条线程**，主进程照活、最后还退 0——那等于装了个不会咬人的看门狗。
 * 而 `process.kill(pid,'SIGKILL')` 在 Windows 上走 TerminateProcess，退出码恒为 1、拿不到 86。
 * 所以：专属码 86 由**主线程**在软段给出（验收「45s 忙循环 → 60s 内专属码退出」照样满足），
 * 硬段则改由监督器认 loop-stall.flag 旗标（不认码）。
 *
 * 时间戳一律 BigInt64Array：Int32Array 存相对毫秒 24.8 天就溢出，而本产品要连续跑数周。
 */
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createLogger, getLogDir } from '../core/logger.js';
import { prepareTsWorker } from './ts-worker.js';
import { requestShutdown } from '../core/runtime-scope.js';
import { activeWorkCount, inflightBreakdown } from './inflight.js';

const log = createLogger('loop-watchdog');

/** 共享内存槽位（BigInt64Array·5 槽 40 字节）。 */
export const SLOT = { HEARTBEAT: 0, STALL_AT: 1, ACK: 2, EVIDENCE_SEQ: 3, BLOCK_UNTIL: 4 } as const;

/** 停滞旗标文件名（监督器按它认「上一条命是被看门狗收走的」，不认退出码）。 */
export const STALL_FLAG = 'loop-stall.flag';
/** 主线程每拍落的心跳快照（工作线程落现场时读它——主线程卡死时写不了，只能取最后一次）。 */
export const HEARTBEAT_SNAPSHOT = 'loop-heartbeat.json';

/** 工作线程这一拍该做什么。 */
export type StallAction = 'none' | 'raise' | 'hard-kill';

/**
 * 纯函数：给定心跳龄与旗标时刻，判定工作线程这一拍该做什么。
 *  · 心跳还是 0（主线程还没写下种子）⇒ none，绝不误判；
 *  · 没举旗且心跳龄超阈值 ⇒ raise（落现场 + 举旗）；
 *  · 已举旗：只要主线程还在刷 ack（它可能正在「等在跑的活到检查点」——铁律 0，绝不半路砍掉用户
 *    正在生成的东西）就一直 none；宽限期内一次都不吭声才 hard-kill。
 */
export function decideStallAction(args: {
  nowMs: number;
  heartbeatMs: number;
  stallAtMs: number;
  ackMs: number;
  stallMs: number;
  graceMs: number;
  /** 主线程声明的「已知重活窗口」截止时刻（0＝没有）；窗口内一律不判卡死。 */
  blockUntilMs?: number;
  /**
   * 最近一次「整机挂起后恢复」的时刻（0＝没发生过；由工作线程自己判，见 watchdogTick 的 state）。
   * 电脑睡眠/休眠时两条线程一起被冻住，醒来第一拍的心跳龄＝睡了多久——那不是主线程卡死。
   * 心跳龄与宽限期都从这一刻重新起算：真卡死照样在恢复后 stallMs 内被抓到（判据一点没松，只是不把睡眠时长算进去）。
   */
  resumedAtMs?: number;
}): StallAction {
  const { nowMs, heartbeatMs, stallAtMs, ackMs, stallMs, graceMs } = args;
  const resumedAtMs = args.resumedAtMs || 0;
  // 主线程明说了「接下来这段时间我要被一件已知的正当重活按住」（一键备份/恢复打包这类全同步的活）——
  //   看门狗防的是「谁也不知道在卡什么」，不是「我们明知道在干什么」。窗口带截止时间、到点自动失效。
  if ((args.blockUntilMs || 0) > 0 && nowMs <= (args.blockUntilMs || 0)) return 'none';
  if (stallAtMs > 0) {
    const live = Math.max(stallAtMs, ackMs, resumedAtMs);
    return nowMs - live > graceMs ? 'hard-kill' : 'none';
  }
  if (heartbeatMs <= 0) return 'none'; // 种子还没写，别把「刚起来」当成卡死
  return nowMs - Math.max(heartbeatMs, resumedAtMs) > stallMs ? 'raise' : 'none';
}

/** 主线程每拍落的快照形状（工作线程落现场时读回来）。 */
export interface HeartbeatSnapshot {
  at: number;
  busy: number;
  breakdown: Record<string, number>;
  logDir: string | null;
  entry: string;
  /** 主线程自己的内存（2026-09-24 自检 R02）：卡死时工作线程量到的堆是它自己那条线程的，主线程的只能取自最后一次心跳。 */
  mem?: { heapUsedMB: number; externalMB: number; arrayBuffersMB: number };
  /** 主线程声明过的「已知重活」是什么（一键备份打包之类）；窗口到期还没做完就会被判卡死——现场写明是它。 */
  busyReason?: string;
}

/** 纯函数：渲染现场正文（卡片要求的四项一项不少：心跳龄 / 内存样本 / 活跃作业数 / 最近日志路径）。 */
export function renderStallReport(f: {
  ageMs: number;
  stallMs: number;
  pid: number;
  at: number;
  mem: { rssMB: number; heapUsedMB: number; heapLimitMB: number; ratio: number };
  snapshot: HeartbeatSnapshot | null;
}): string {
  const when = new Date(f.at).toLocaleString('sv').replace('T', ' ');
  const snapAge = f.snapshot ? f.at - f.snapshot.at : -1;
  const busyLine = f.snapshot
    ? `- 在跑的活：${f.snapshot.busy} 个（明细 ${JSON.stringify(f.snapshot.breakdown)}）` +
      `　※ 取自最后一次心跳（${snapAge}ms 前）——主线程已卡住，这一刻的实时值取不到，如实说明`
    : '- 在跑的活：取不到（主线程连一次心跳快照都没来得及落）';
  const logLine = f.snapshot?.logDir ? `- 最近日志目录：${f.snapshot.logDir}` : '- 最近日志目录：未开启文件日志';
  return (
    `# 事件循环卡死现场（loop-stall）\n\n` +
    `- 时间：${when}\n` +
    `- 进程：pid=${f.pid}${f.snapshot?.entry ? `，入口 ${f.snapshot.entry}` : ''}\n` +
    `- 心跳龄：${Math.round(f.ageMs / 1000)} 秒（阈值 ${Math.round(f.stallMs / 1000)} 秒）——主线程已经这么久没能跑一行 JS\n` +
    `- 内存样本：整进程常驻 rssMB=${f.mem.rssMB}（实时）；看门狗线程堆 heapUsedMB=${f.mem.heapUsedMB} / 上限 ${f.mem.heapLimitMB}MB（${Math.round(f.mem.ratio * 100)}%）` +
    `——这是看门狗自己那条线程的堆，不是主线程的\n` +
    (f.snapshot?.mem
      ? `- 主线程内存（取自最后一次心跳）：堆已用 ${f.snapshot.mem.heapUsedMB}MB · 堆外 external ${f.snapshot.mem.externalMB}MB · ArrayBuffer ${f.snapshot.mem.arrayBuffersMB}MB` +
        `　※ 常驻远大于这三项之和时，多半是堆外缓冲在涨（大文件整读、写得比读得慢的输出在排队）\n`
      : '') +
    (f.snapshot?.busyReason ? `- 卡住前主线程声明过的已知重活：${f.snapshot.busyReason}（窗口到期仍没做完）\n` : '') +
    `${busyLine}\n` +
    `${logLine}\n\n` +
    `## 这是什么\n` +
    `主线程被一段**同步**代码按住了：进程还活着、端口还在听（所以 TCP 探针一直是绿的），但任何请求都排不上队。\n` +
    `看门狗已经取证；主线程一旦恢复就会走优雅关停链（等在跑的活到检查点 → 冲刷会话 → 排空 → 收连接）以退出码 86 退出，\n` +
    `监督器随即拉起新进程。若它永远醒不过来，工作线程会在宽限期后强杀，并留下 ${STALL_FLAG} 让监督器立刻重启。\n\n` +
    `## 怎么定位\n` +
    `看上面「最近日志目录」里同一时刻的 app-*.log 最后几行——卡住前跑的最后一件事，通常就是元凶。\n`
  );
}

/**
 * 落现场目录 + 停滞旗标。返回现场目录路径（任何一步失败都返回 null，绝不抛——
 * 看门狗自己绝不能成为新的崩溃源）。
 */
export function writeStallEvidence(
  appDataRoot: string,
  body: string,
  meta: { pid: number; at: number; ageMs: number },
): string | null {
  try {
    const dir = path.join(appDataRoot, 'diagnostics', `loop-stall-${new Date(meta.at).toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '现场.md'), body, 'utf8');
    try {
      fs.writeFileSync(
        path.join(appDataRoot, STALL_FLAG),
        JSON.stringify({ pid: meta.pid, at: meta.at, ageMs: meta.ageMs, dir }),
        'utf8',
      );
    } catch {
      /* 旗标写不进去只影响监督器的「立刻拉起」判定，现场已经落好了，绝不因此当成失败 */
    }
    return dir;
  } catch {
    return null;
  }
}

/** 读主线程最后一次心跳快照（读不到返回 null）。 */
export function readHeartbeatSnapshot(appDataRoot: string): HeartbeatSnapshot | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(appDataRoot, HEARTBEAT_SNAPSHOT), 'utf8')) as HeartbeatSnapshot;
    return j && typeof j.at === 'number' ? j : null;
  } catch {
    return null;
  }
}

/**
 * 工作线程本地态（不进共享内存）：自己上一拍在什么时候、最近一次整机挂起后在什么时候恢复。
 * 工作线程每 1s 一拍——主线程被同步代码按住**拖不慢它**（两条线程互不相干），所以它自己两拍之间断了档，
 * 只可能是整个进程一起被冻住：电脑睡眠/休眠、被调试器挂起，或系统时钟往前跳了一大截。
 */
export interface WatchdogTickState {
  lastTickMs: number;
  resumedAtMs: number;
  suspendGapMs: number;
}
/** 两拍间隔超过多少毫秒判「整机挂起过」（缺省 10s，OWLAGENT_LOOP_SUSPEND_GAP_MS 可调）。 */
export const SUSPEND_GAP_MS_DEFAULT = 10_000;
export function createTickState(suspendGapMs: number = SUSPEND_GAP_MS_DEFAULT): WatchdogTickState {
  return { lastTickMs: 0, resumedAtMs: 0, suspendGapMs };
}

/**
 * 工作线程每 1s 的一拍（**逻辑全在这里**，工作线程壳只负责按秒调它——这样这一段能被单测直打）。
 * `kill` 可注入：单测用它断言「什么时候该强杀」，绝不真把测试进程杀掉。
 * `state`（工作线程壳必传）：据此认出「整机刚睡醒」——不传＝不做挂起判别（与加这一层之前逐字节同口径）。
 */
export function watchdogTick(
  view: BigInt64Array,
  cfg: { appDataRoot: string; stallMs: number; graceMs: number },
  nowMs: number = Date.now(),
  hooks?: { kill?: () => void; say?: (msg: string) => void },
  state?: WatchdogTickState,
): StallAction {
  const heartbeatMs = Number(Atomics.load(view, SLOT.HEARTBEAT));
  const stallAtMs = Number(Atomics.load(view, SLOT.STALL_AT));
  const ackMs = Number(Atomics.load(view, SLOT.ACK));
  const blockUntilMs = Number(Atomics.load(view, SLOT.BLOCK_UNTIL));
  const say = hooks?.say ?? ((m: string) => console.error(m));
  if (state) {
    const gap = state.lastTickMs > 0 ? nowMs - state.lastTickMs : 0;
    state.lastTickMs = nowMs;
    if (gap > state.suspendGapMs) {
      // 2026-09-15 优化盘点：笔记本合盖 30 秒以上，唤醒第一拍的心跳龄＝睡了多久——旧逻辑据此判「卡死」、取证并以 86 重启后端，
      //   在跑的长任务被打断、长连接全断。整机睡过不是主线程的毛病：计时从醒来这一刻重新起算。
      state.resumedAtMs = nowMs;
      say(`[loop-watchdog] 看门狗自己也停摆了约 ${Math.round(gap / 1000)} 秒——是整机刚从睡眠/休眠恢复（两条线程一起被冻住），不是主线程卡死；心跳计时从现在重新起算。`);
    }
  }
  const resumedAtMs = state?.resumedAtMs || 0;
  const action = decideStallAction({ nowMs, heartbeatMs, stallAtMs, ackMs, stallMs: cfg.stallMs, graceMs: cfg.graceMs, blockUntilMs, resumedAtMs });
  if (action === 'raise') {
    const ageMs = nowMs - Math.max(heartbeatMs, resumedAtMs);
    const mu = process.memoryUsage();
    const hs = v8.getHeapStatistics();
    const MB = 1024 * 1024;
    const body = renderStallReport({
      ageMs,
      stallMs: cfg.stallMs,
      pid: process.pid,
      at: nowMs,
      mem: {
        rssMB: Math.round(mu.rss / MB),
        heapUsedMB: Math.round(mu.heapUsed / MB),
        heapLimitMB: Math.round(hs.heap_size_limit / MB),
        ratio: hs.heap_size_limit > 0 ? mu.heapUsed / hs.heap_size_limit : 0,
      },
      snapshot: readHeartbeatSnapshot(cfg.appDataRoot),
    });
    const dir = writeStallEvidence(cfg.appDataRoot, body, { pid: process.pid, at: nowMs, ageMs });
    Atomics.store(view, SLOT.STALL_AT, BigInt(nowMs));
    Atomics.add(view, SLOT.EVIDENCE_SEQ, 1n);
    say(`[loop-watchdog] 事件循环已卡死约 ${Math.round(ageMs / 1000)} 秒，现场：${dir || '（落盘失败）'}`);
  } else if (action === 'hard-kill') {
    say('[loop-watchdog] 主线程在宽限期内一次都没恢复，判定为永久吊死——强制结束进程，交监督器拉起。');
    if (hooks?.kill) hooks.kill();
    else process.kill(process.pid, 'SIGKILL');
  }
  return action;
}

// —— 以下为主线程侧 ——

let sharedView: BigInt64Array | null = null;
let worker: Worker | null = null;
let beatTimer: NodeJS.Timeout | null = null;
let started = false;
let stallHandled = false;
let cfgSnapshot = { appDataRoot: '', stallMs: 0, graceMs: 0, exitWaitMs: 0 };
let evidenceDirHint: string | null = null;

function envInt(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

/** 主线程每拍落一份「在跑几个活 / 日志目录」快照——主线程卡死时工作线程只能读到这最后一份。 */
function writeHeartbeatSnapshot(appDataRoot: string, at: number): void {
  try {
    // 刻意不走原子写：这份快照每 5 秒重写一次、丢一次无所谓，绝不为它多两次文件系统往返。
    const mu = process.memoryUsage();
    const MB = 1024 * 1024;
    const snap: HeartbeatSnapshot = {
      at,
      busy: activeWorkCount(),
      breakdown: { ...inflightBreakdown() },
      logDir: getLogDir(),
      entry: process.argv[1] || '',
      mem: { heapUsedMB: Math.round(mu.heapUsed / MB), externalMB: Math.round(mu.external / MB), arrayBuffersMB: Math.round(mu.arrayBuffers / MB) },
      ...(knownBlockReason ? { busyReason: knownBlockReason } : {}),
    };
    fs.writeFileSync(path.join(appDataRoot, HEARTBEAT_SNAPSHOT), JSON.stringify(snap), 'utf8');
  } catch {
    /* 快照落不下去绝不影响心跳本身（现场里会如实写「取不到」） */
  }
}

/** 主线程一拍：写心跳 → 落快照 → 看见旗就先刷 ack 保命，再走关停链退 86。 */
function beat(): void {
  if (!sharedView) return;
  const now = Date.now();
  Atomics.store(sharedView, SLOT.HEARTBEAT, BigInt(now));
  writeHeartbeatSnapshot(cfgSnapshot.appDataRoot, now);
  const stallAt = Number(Atomics.load(sharedView, SLOT.STALL_AT));
  if (!stallAt) return;
  // 先刷 ack：这是「我还活着、我在处理」的心跳，工作线程据此不再硬杀（它只杀真的一动不动的进程）。
  Atomics.store(sharedView, SLOT.ACK, BigInt(now));
  if (stallHandled) return;
  stallHandled = true;
  evidenceDirHint = readHeartbeatSnapshotDir(cfgSnapshot.appDataRoot);
  log.warn(
    `事件循环刚才卡死过（已被看门狗取证${evidenceDirHint ? `，现场：${evidenceDirHint}` : ''}）——` +
      `现在走优雅关停：等在跑的活到检查点、冲刷会话、排空、收连接，然后以退出码 86 退出，监督器会立刻拉起新进程。`,
  );
  if (!requestShutdown('graceful', cfgSnapshot.exitWaitMs, 'loop-stall')) {
    // 还没人登记关停实现（后端仍在启动 / 单测桩）：如实退 86，绝不假装已经优雅停过。
    log.warn('关停链尚未就绪，直接以退出码 86 退出。');
    process.exit(86);
  }
}

/** 从旗标里把现场目录取出来（只为日志里报一句路径；读不到就不报）。 */
function readHeartbeatSnapshotDir(appDataRoot: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(appDataRoot, STALL_FLAG), 'utf8')) as { dir?: string };
    return typeof j?.dir === 'string' ? j.dir : null;
  } catch {
    return null;
  }
}

/**
 * 启动看门狗（幂等）。`OWLAGENT_LOOP_WATCHDOG=0` 关掉（打包/排障逃生口）。
 * 工作线程起不来一律降级：记一条 WARN、本次运行不设卡死看护，**绝不抛、绝不挡启动**。
 */
export function startLoopWatchdog(opts?: {
  appDataRoot?: string;
  stallMs?: number;
  graceMs?: number;
  exitWaitMs?: number;
  beatMs?: number;
}): void {
  if (started) return;
  if (process.env.OWLAGENT_LOOP_WATCHDOG === '0') {
    log.info('事件循环看门狗已按 OWLAGENT_LOOP_WATCHDOG=0 关闭（本次运行不设卡死看护）。');
    return;
  }
  const appDataRoot = opts?.appDataRoot || process.env.OWLAGENT_APP_DATA || '';
  if (!appDataRoot) {
    log.warn('事件循环看门狗未启动：拿不到数据根（现场无处可落）。');
    return;
  }
  const stallMs = opts?.stallMs ?? envInt('OWLAGENT_LOOP_STALL_MS', 30_000);
  const graceMs = opts?.graceMs ?? envInt('OWLAGENT_LOOP_STALL_GRACE_MS', 20_000);
  const exitWaitMs = opts?.exitWaitMs ?? envInt('OWLAGENT_LOOP_STALL_EXIT_WAIT_MS', 600_000);
  const beatMs = Math.max(200, opts?.beatMs ?? 5_000);
  cfgSnapshot = { appDataRoot, stallMs, graceMs, exitWaitMs };
  try {
    fs.mkdirSync(appDataRoot, { recursive: true });
    const sab = new SharedArrayBuffer(8 * 5);
    sharedView = new BigInt64Array(sab);
    // 先同步写一次种子：否则工作线程第一拍读到 0 会算出天文数字的心跳龄。
    Atomics.store(sharedView, SLOT.HEARTBEAT, BigInt(Date.now()));
    const here = fileURLToPath(import.meta.url);
    const isTs = here.endsWith('.ts');
    const launch = prepareTsWorker(new URL(isTs ? './loop-watchdog-worker.ts' : './loop-watchdog-worker.js', import.meta.url), isTs);
    let w: Worker;
    try {
      w = new Worker(launch.url, {
        workerData: { sab, appDataRoot, stallMs, graceMs, suspendGapMs: envInt('OWLAGENT_LOOP_SUSPEND_GAP_MS', SUSPEND_GAP_MS_DEFAULT) },
        ...(isTs ? { execArgv: [] } : {}),
      });
    } catch (error) {
      launch.cleanup();
      throw error;
    }
    w.once('exit', launch.cleanup);
    // 绝不因这条线程拖住进程退出。**刻意不挂 'message' 监听**：实测挂了会把 MessagePort 重新 ref 住，
    //   进程再也退不出去（node --test 直接卡到超时）。工作线程单向干活、不回话。
    w.unref();
    w.on('error', (e) => log.warn('事件循环看门狗工作线程出错：' + (e as Error).message));
    w.unref();
    worker = w;
    started = true;
    stallHandled = false;
    beatTimer = setInterval(beat, beatMs);
    beatTimer.unref();
    log.info(
      `事件循环看门狗已启动：主线程每 ${Math.round(beatMs / 1000)}s 写心跳，` +
        `连续 ${Math.round(stallMs / 1000)}s 无更新即判卡死并取证（宽限 ${Math.round(graceMs / 1000)}s 后强制结束）。`,
    );
  } catch (e) {
    sharedView = null;
    started = false;
    log.warn('事件循环看门狗启动失败，本次运行不设卡死看护：' + (e as Error).message);
  }
}

/** 停止看门狗（关停/致命崩退时调；幂等）。 */
export function stopLoopWatchdog(): void {
  if (beatTimer) {
    clearInterval(beatTimer);
    beatTimer = null;
  }
  if (worker) {
    void worker.terminate().catch(() => undefined);
    worker = null;
  }
  sharedView = null;
  started = false;
}

/** 已知重活窗口的最长时限（毫秒）：再长也就 30 分钟——绝不让「忘了释放」把看门狗永久变成聋子。 */
const MAX_KNOWN_BLOCK_MS = 30 * 60_000;
let knownBlockDepth = 0;
let knownBlockReason = '';

/**
 * 声明「接下来这段时间主线程会被一件**已知的、正当的**同步重活按住」——
 * 典型就是「一键备份 / 恢复前快照」那种全同步的打包（readFileSync + writeSync，几百 MB 能焊住十几秒），
 * 以及自动备份在工作线程起不来时的主线程回落路径。
 *
 * 铁律 0 的两全解：既不能因为「怕被看门狗杀」就把这些活砍掉或加上限，也不能让看门狗对真卡死变聋。
 * 所以做成**带截止时间的窗口**：到点自动失效（最长 30 分钟），释放函数幂等、可嵌套，放 finally 里调。
 * 看门狗没起（关掉/起失败）时返回一个空函数，调用方无需分支。
 */
export function markMainThreadBusy(ms: number, reason = ''): () => void {
  if (!sharedView) return () => undefined;
  const view = sharedView;
  const until = Date.now() + Math.min(MAX_KNOWN_BLOCK_MS, Math.max(0, Math.round(ms) || 0));
  knownBlockDepth += 1;
  if (reason) {
    knownBlockReason = String(reason).slice(0, 80);
    if (cfgSnapshot.appDataRoot) writeHeartbeatSnapshot(cfgSnapshot.appDataRoot, Date.now()); // 一按住就落不了快照：原因当场先写下
  }
  const prev = Number(Atomics.load(view, SLOT.BLOCK_UNTIL));
  if (until > prev) Atomics.store(view, SLOT.BLOCK_UNTIL, BigInt(until));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    knownBlockDepth = Math.max(0, knownBlockDepth - 1);
    if (knownBlockDepth === 0) {
      Atomics.store(view, SLOT.BLOCK_UNTIL, 0n);
      knownBlockReason = '';
    }
  };
}

/**
 * 距主线程上一次心跳多久（毫秒）。健康进程恒 ≤ 心跳周期；一个请求若刚好在长卡顿之后被处理，
 * 它会**如实**报出那个大数——那正是它的价值：事后能看出刚才卡过。
 * 看门狗没起（关掉/起失败）返回 -1，绝不用 0 冒充健康。
 */
export function loopHeartbeatAgeMs(): number {
  if (!sharedView) return -1;
  const hb = Number(Atomics.load(sharedView, SLOT.HEARTBEAT));
  return hb > 0 ? Math.max(0, Date.now() - hb) : -1;
}

/** 看门狗状态（供 /api/health 与排障）。 */
export function loopWatchdogStatus(): { on: boolean; stallMs: number; stalledAt: number | null; evidenceDir: string | null } {
  const stallAt = sharedView ? Number(Atomics.load(sharedView, SLOT.STALL_AT)) : 0;
  return { on: started, stallMs: cfgSnapshot.stallMs, stalledAt: stallAt || null, evidenceDir: evidenceDirHint };
}
