/**
 * T94 · 引擎子进程 pid 台账：主进程被强杀（taskkill / 断电 / 崩溃）时，python 引擎子进程会变成孤儿
 * 继续吃内存与模型额度。这里把每个引擎子进程的 pid 落进 <应用数据根>/engine-pids.json，
 * 下次启动**逐项核对后**回收。
 *
 * 铁律：
 *  · 只对「pid 活着 + 映像是 python + 命令行含 owlagent_engine」三项全过的进程动手，核不上一律不碰
 *    （与 ProcessGuard 同一把尺：绝不按名字/端口批量杀未知进程）；
 *  · 台账不可用（目录只读等）时整模块降级为 no-op，绝不影响任何引擎启动；
 *  · 回收异步进行、失败只记日志，绝不拖慢启动、绝不挡主链。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeJsonAtomic, readJsonSafe } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';
import { resolveAppDataRoot } from '../config/paths.js';
import { killPosixTree, posixProcessTable, type PosixProcessRow } from './posix-process.js'; // macOS / Linux 的进程表与整树终止（唯一真源）

const log = createLogger('engine-pids');

interface PidFile {
  pids: number[];
  at: number;
}

/** 台账文件路径（每次现算：测试改 OWLAGENT_APP_DATA 后即刻生效；resolveAppDataRoot 只是一次 path.resolve，成本可忽略）。 */
function pidFile(): string | null {
  try {
    return path.join(resolveAppDataRoot(), 'engine-pids.json');
  } catch {
    return null; // 数据根算不出来 → 整模块降级 no-op
  }
}

/** 本进程当前在跑的引擎子进程 pid（内存真值，台账是它的镜像）。 */
const live = new Set<number>();

function persist(): void {
  const f = pidFile();
  if (!f) return;
  try {
    writeJsonAtomic(f, { pids: [...live], at: Date.now() } satisfies PidFile);
  } catch {
    /* 台账写失败绝不影响引擎运行（最坏就是这次没登记上，回收时少收一个） */
  }
}

/** 登记一个引擎子进程；close/exit/error 任一到来即注销（幂等）。 */
export function trackEngineChild(child: ChildProcess | null | undefined): void {
  try {
    // spawn 失败（如本机无 Python 报 ENOENT）时 pid 为 undefined，但下一拍仍会异步冒出 'error'；
    // 子进程秒退时写 stdin 也会异步冒出管道 'error'。这里统一挂上兜底监听，杜绝 0 监听器触发 uncaughtException 把后端整进程杀掉。
    child?.on?.('error', () => {});
    (child as { stdin?: NodeJS.WritableStream | null } | null | undefined)?.stdin?.on?.('error', () => {});
  } catch {
    /* 子进程对象异常（极端情况）不连累调用方 */
  }
  const pid = child?.pid;
  if (!pid || !Number.isInteger(pid)) return;
  live.add(pid);
  persist();
  const off = (): void => {
    if (!live.delete(pid)) return;
    persist();
  };
  try {
    child.once('close', off);
    child.once('exit', off);
    child.once('error', off);
  } catch {
    /* 子进程对象异常（极端情况）不连累调用方 */
  }
}

/** 手动登记（测试与非 ChildProcess 场景用）。 */
export function registerEnginePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  live.add(pid);
  persist();
}

/** 手动注销。 */
export function unregisterEnginePid(pid: number): void {
  if (live.delete(pid)) persist();
}

/** 当前台账里的 pid（诊断/测试用）。 */
export function trackedEnginePids(): number[] {
  return [...live];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM＝进程在、只是没权限发信号（Windows 上常见）——那也是「活着」，绝不误判成死。
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout || '')),
    );
  });
}

/** 逐项核对一批 pid：只返回其中「映像是 python 且命令行含 owlagent_engine」的那些（核不上一律不返回＝绝不动手）。 */
export async function verifyEnginePids(pids: number[]): Promise<number[]> {
  const cand = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid && alive(p));
  if (!cand.length) return [];
  if (process.platform !== 'win32') {
    const wanted = new Set(cand);
    return (posixProcessTable() || []).filter((row) => wanted.has(row.pid) && isEngineCommand(row.command)).map((row) => row.pid);
  }
  const filter = cand.map((p) => `ProcessId=${p}`).join(' or ');
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`;
  const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]).catch(() => '');
  return rowsToEnginePids(out);
}

/**
 * 这一行命令是不是本产品的 Python 引擎。认「python 可执行文件 + owlagent_engine 模块名」同时出现，
 * 不按第一个空格切程序名——解释器装在带空格的目录里时，切出来的只是半截路径，遗留进程就永远收不掉。
 */
export function isEngineCommand(command: string): boolean {
  const at = command.indexOf('owlagent_engine');
  return at > 0 && /python[\w.]*(?:"|\s|$)/i.test(command.slice(0, at));
}

/** 把 PowerShell 的 Win32_Process JSON 结果筛成「确实是引擎」的 pid 列（解析失败一律回空＝不动手）。 */
function rowsToEnginePids(out: string): number[] {
  try {
    const parsed = JSON.parse(out.trim() || '[]') as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const hit: number[] = [];
    for (const row of rows) {
      const r = row as { ProcessId?: unknown; Name?: unknown; CommandLine?: unknown } | null;
      if (!r) continue;
      if (!/python/i.test(String(r.Name || ''))) continue;
      if (!String(r.CommandLine || '').includes('owlagent_engine')) continue;
      const pid = Number(r.ProcessId);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) hit.push(pid);
    }
    return hit;
  } catch {
    return [];
  }
}

async function killOne(pid: number): Promise<boolean> {
  try {
    if (process.platform === 'win32') await run('taskkill', ['/T', '/F', '/PID', String(pid)]);
    else if (!killPosixTree(pid)) throw new Error('进程已不在或无权结束');
    log.info(`回收上次遗留的引擎子进程 pid=${pid}`);
    return true;
  } catch (e) {
    log.warn(`回收引擎子进程 pid=${pid} 失败（不影响启动）：${(e as Error).message}`);
    return false;
  }
}

/** ★S-03（2026-09-12 审查发现）：按 pid 杀**整棵进程树**（Windows=taskkill /T /F，macOS / Linux=进程组 + 全部后代，见 posix-process.ts）。
 *  与台账回收器同一把刀（taskkill /T 就收净孙进程）——引擎超时杀进程必须走这里：
 *  只杀直子（child.kill()）会让引擎拉起的 ffmpeg 孙进程成孤儿、继续跑还锁着临时目录。
 *  fire-and-forget 设计：永不抛错（拿不准就当作没杀成，调用方照旧收尾）。""" */
export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0 || pid === process.pid) return;
  try {
    if (process.platform === 'win32') await run('taskkill', ['/T', '/F', '/PID', String(pid)]);
    else killPosixTree(pid);
  } catch {
    /* 杀不掉不拦收尾（进程可能已自行退出） */
  }
}

/**
 * 孤儿兜底扫描：仓库里 spawn 引擎的入口有三十多处，台账只覆盖主链的十几处——
 * 剩下那些（语音/PPT/素材/知识库整理/聊天记录…）的子进程被强杀后同样会变孤儿。
 * 这里只回收**父进程已经不在**的 owlagent_engine 进程：Windows 不做重父，父死即孤儿；
 * 开发者在终端手跑的引擎，其父 shell 还活着，绝不会被误碰。
 * macOS / Linux 会重父：父死后子进程改挂到 1 号进程（或用户级 systemd）名下，按这个事实认孤儿（见 posixOrphanEngines）。
 * 关闭开关：OWLAGENT_ENGINE_ORPHAN_SWEEP=0。
 */
async function sweepOrphanEngines(skip: Set<number>): Promise<number> {
  if (process.env.OWLAGENT_ENGINE_ORPHAN_SWEEP === '0') return 0;
  if (process.platform !== 'win32') {
    let reclaimed = 0;
    for (const pid of posixOrphanEngines(posixProcessTable() || [], skip)) if (await killOne(pid)) reclaimed += 1;
    return reclaimed;
  }
  const script =
    'Get-CimInstance Win32_Process -Filter "CommandLine LIKE \'%owlagent_engine%\'" ' +
    '| Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress';
  const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]).catch(() => '');
  let rows: Array<{ ProcessId?: unknown; ParentProcessId?: unknown; Name?: unknown; CommandLine?: unknown }> = [];
  try {
    const parsed = JSON.parse(out.trim() || '[]') as unknown;
    rows = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as typeof rows;
  } catch {
    return 0; // 查不动/解析不了 → 一个都不碰
  }
  let n = 0;
  for (const r of rows) {
    const pid = Number(r.ProcessId);
    const ppid = Number(r.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || skip.has(pid)) continue;
    if (!/python/i.test(String(r.Name || ''))) continue;
    if (!String(r.CommandLine || '').includes('owlagent_engine')) continue;
    if (Number.isInteger(ppid) && ppid > 0 && alive(ppid)) continue; // 父还活着＝有人在管它，绝不碰
    if (await killOne(pid)) n += 1;
  }
  return n;
}

/** 从进程表里挑出父进程已经不在的引擎（纯函数·可单测）。selfPid 是 1 号进程时（容器里直接跑后端），挂在 1 号名下的是自己的活儿，不算孤儿。 */
export function posixOrphanEngines(rows: PosixProcessRow[], skip: ReadonlySet<number>, selfPid = process.pid): number[] {
  const reapers = new Set(rows.filter((row) => /(?:^|\/)systemd\s+--user\b/.test(row.command)).map((row) => row.pid));
  reapers.add(1);
  reapers.delete(selfPid);
  return rows
    .filter((row) => row.pid !== selfPid && !skip.has(row.pid) && reapers.has(row.ppid) && isEngineCommand(row.command))
    .map((row) => row.pid);
}

/** 读台账里记的 pid（读不到 / 坏了就当没有——绝不据坏账动手）。 */
function readLedger(f: string): number[] {
  try {
    if (!fs.existsSync(f)) return [];
    const rec = readJsonSafe<PidFile>(f, { pids: [], at: 0 });
    return Array.isArray(rec?.pids) ? rec.pids.filter((pid) => Number.isInteger(pid) && pid > 0) : [];
  } catch {
    return [];
  }
}

/**
 * 启动那一刻把「上一条命留下的台账」读出来留着（同步、只读一个小文件、不起任何进程）。
 * 为什么要先读：台账与本进程在跑的子进程是同一份文件——本进程一登记新的引擎子进程，文件就被改写成「现在在跑的」。
 * 回收延后 10 秒才做（避开开机高峰），那时再读，读到的就是**自己刚起的子进程**：
 * 2026-11-24 端到端门禁实录——启动后 10 秒内发起的那一轮对话，引擎被自己的后端当成「上次遗留」杀掉，
 * 用户看到「处理程序中途退出了」；而真正的遗留 pid 反倒已被改写掉、一个也收不到。
 */
export function snapshotOrphanLedger(appDataRoot?: string): number[] {
  const f = appDataRoot ? path.join(appDataRoot, 'engine-pids.json') : pidFile();
  return f ? readLedger(f).filter((pid) => !live.has(pid)) : [];
}

/**
 * 回收上一条命遗留的引擎子进程：台账里的逐项核对 → 杀 → 台账改写成当前在跑的；再做一次孤儿兜底扫描。
 * 必须在 ProcessGuard.acquire() 成功之后调用（那时才能确定本机没有第二个后端在跑）。
 * recordedAtBoot＝启动那一刻读出来的台账（见 snapshotOrphanLedger）；不给就现读（调用时本进程还没起过子进程才安全）。
 * **本进程自己在跑的子进程任何情况下都不碰**：动手前、核对回来后各筛一遍（核对要起进程、有等待，这期间可能又起了新的）。
 * 返回真正被回收的进程数。
 */
export async function reclaimOrphanEngines(appDataRoot?: string, recordedAtBoot?: number[]): Promise<number> {
  const f = appDataRoot ? path.join(appDataRoot, 'engine-pids.json') : pidFile();
  if (!f) return 0;
  const recorded = (recordedAtBoot ?? readLedger(f)).filter((pid) => !live.has(pid));
  let killed = 0;
  const handled = new Set<number>();
  try {
    for (const pid of await verifyEnginePids(recorded)) {
      if (live.has(pid)) continue; // 等核对的这一会儿，这个号被本进程新起的子进程占了——那是自己的，不碰
      handled.add(pid);
      if (await killOne(pid)) killed += 1;
    }
  } catch (e) {
    log.warn(`核对遗留引擎子进程失败（跳过台账回收，不影响启动）：${(e as Error).message}`);
  }
  try {
    writeJsonAtomic(f, { pids: [...live], at: Date.now() } satisfies PidFile);
  } catch {
    /* 清账失败不影响启动 */
  }
  try {
    killed += await sweepOrphanEngines(new Set([...handled, ...live]));
  } catch (e) {
    log.warn(`孤儿引擎兜底扫描失败（不影响启动）：${(e as Error).message}`);
  }
  if (killed) log.info(`共回收 ${killed} 个遗留引擎子进程`);
  return killed;
}
