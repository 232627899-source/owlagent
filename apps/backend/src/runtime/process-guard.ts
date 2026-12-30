/**
 * RWR-O04 · 进程监督器（ProcessGuard）：以 **PID 所有权**取代按端口强杀。
 *
 * 文档卡铁律：
 *  · 后端启动写入「守卫档案」：PID + 启动随机标记 + 完整映像 + 启动入口 + 创建/心跳时间；
 *  · 重复启动：上一实例仍活着（PID 活、映像吻合、心跳新鲜）→ 拒绝第二个实例；
 *  · 停止只作用于**逐项核对通过**的本产品进程（真实映像、入口、创建时间与令牌均须匹配）；
 *  · 守卫档案被替换/篡改或 PID 复用 → 视为不属本产品，拒绝对其动手，绝不退化为按端口杀；
 *  · 卡死可诊断：心跳超时如实报告「疑似卡死」（交给外层监督器按有界预算重启，本类只判不杀）；
 *  · 分级终止：先优雅关停、后由停止脚本在重新核验后强杀。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tryInstanceLock } from '../../../../scripts/instance-lock.mjs';
import { createLogger } from '../core/logger.js';
import { writeJsonAtomic } from '../core/safe-store.js';
import { ownStartMark, posixListeners, posixProcessIdentity, realPath } from './posix-process.js'; // macOS / Linux 的进程事实查询（唯一真源）

const log = createLogger('process-guard');

function execOutput(command: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv, maxBuffer?: number): string {
  return execFileSync(command, args, { encoding: 'utf8', timeout, windowsHide: true, env, maxBuffer });
}

const PROCESS_TIME_TOLERANCE_MS = 5_000;
const WINDOWS_PROCESS_QUERY = [
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$ErrorActionPreference = 'Stop'",
  'try {',
  "  $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $env:OWLAGENT_QUERY_PID)",
  '  if ($null -eq $p) { exit 3 }',
  '  if ($null -eq $p.CreationDate) { exit 4 }',
  '  [pscustomobject]@{',
  '    executablePath = [string]$p.ExecutablePath',
  "    creationAt = ([datetime]$p.CreationDate).ToUniversalTime().ToString('o')",
  '    commandLine = [string]$p.CommandLine',
  '  } | ConvertTo-Json -Compress',
  '} catch { exit 2 }',
].join('\n');

export interface GuardRecord {
  pid: number;
  token: string;
  image: string;
  startedAt: number;
  heartbeatAt: number;
  port?: number;
  entry?: string;
  cwd?: string;
  processCreatedAt?: number;
  /** 不受改系统时间影响的启动标记（仅 Linux 写入）。云主机常见先开机后校时，只比创建时间会把自己的后端认成别人。 */
  startMark?: string;
}

function sameOwner(a: GuardRecord | null, b: GuardRecord | null): boolean {
  if (!a || !b) return a === b;
  return a.pid === b.pid && a.token === b.token && a.image === b.image && a.port === b.port
    && a.startedAt === b.startedAt && a.entry === b.entry && a.cwd === b.cwd
    && a.processCreatedAt === b.processCreatedAt && a.startMark === b.startMark;
}

interface ProcessIdentity {
  image: string;
  createdAt: number;
  commandLine: string;
  argv?: string[];
  startMark?: string;
}

type IdentityCheck = { ok: true; actual: ProcessIdentity } | { ok: false; reason: string };

function normalizedAbsolute(value: unknown): string {
  let text = String(value || '').trim();
  if (text.startsWith('\\\\?\\')) text = text.slice(4);
  if (!text || !path.isAbsolute(text)) return '';
  const normalized = path.normalize(text);
  // 非 Windows 上同一个文件常有多条路径（macOS 的 /tmp 与 /private/tmp、按版本切换的符号链接），比真实路径。
  return process.platform === 'win32' ? normalized.toLowerCase() : realPath(normalized);
}

function normalizedEntry(value: unknown): string {
  const text = String(value || '').trim();
  return text ? normalizedAbsolute(path.resolve(text)) : '';
}

function commandLineHasEntry(actual: ProcessIdentity, expectedEntry: string, recordedCwd?: string, recordedEntry?: string): boolean {
  const { commandLine } = actual;
  if (!commandLine || !expectedEntry) return false;
  // macOS 的 ps 只给一整行、参数之间不带引号：入口路径里有空格时按空白切必然切碎，
  // 所以那里改认「整段入口路径作为一个完整参数出现」（前后是空白或行首行尾）。
  if (process.platform === 'darwin') {
    const candidates = new Set([expectedEntry, String(recordedEntry || '')].filter(Boolean));
    for (const entry of candidates) {
      for (let at = commandLine.indexOf(entry); at >= 0; at = commandLine.indexOf(entry, at + 1)) {
        const before = at === 0 || /\s/.test(commandLine[at - 1]);
        const end = at + entry.length;
        if (before && (end === commandLine.length || /\s/.test(commandLine[end]))) return true;
      }
    }
  }
  const tokens = actual.argv || commandLine.match(/"[^"]*"|\S+/g) || [];
  return tokens.some((token) => {
    const raw = token.length >= 2 && token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
    const candidate = path.isAbsolute(raw) ? normalizedAbsolute(raw) : recordedCwd ? normalizedAbsolute(path.resolve(recordedCwd, raw)) : '';
    return candidate === expectedEntry;
  });
}

export class ProcessGuard {
  private readonly file: string;
  private readonly port: number;
  private readonly expectedEntry: string;
  private own?: GuardRecord;
  private timer?: NodeJS.Timeout;

  /** `port` 只用于 acquire 的端口归属核对；expectedEntry 让独立停止 helper 锚定本副本后端。 */
  constructor(appDataRoot: string, opts?: { port?: number; expectedEntry?: string }) {
    this.file = path.join(appDataRoot, 'backend-guard.json');
    this.port = opts?.port ?? Number(process.env.OWLAGENT_PORT || 8787);
    this.expectedEntry = normalizedEntry(opts?.expectedEntry ?? process.argv[1] ?? '');
  }

  /**
   * T97 · 端口归属核对：本产品端口上的 LISTENING 者是不是 `pid`。
   * Windows 走 netstat，macOS / Linux 走 posix-process。查不到归属返回 null，不能与端口空闲混为一谈。
   */
  private portOwnedBy(pid: number, port = this.port): boolean | null {
    if (process.platform !== 'win32') {
      const listeners = posixListeners([port]);
      if (!listeners || listeners.get(port) === 0) return null;
      return listeners.get(port) === pid;
    }
    try {
      const out = execOutput('netstat', ['-ano'], 3000);
      for (const line of out.split('\n')) {
        if (!/LISTENING/.test(line)) continue;
        const cols = line.trim().split(/\s+/);
        if (cols.length < 5) continue;
        const local = cols[1] || '';
        const owner = Number(cols[cols.length - 1]);
        const colon = local.lastIndexOf(':');
        if (colon < 0) continue;
        if (Number(local.slice(colon + 1)) === port && owner === pid) return true;
      }
    } catch {
      return null;
    }
    return false;
  }

  private read(strict = false): GuardRecord | null {
    try {
      const raw = fs.readFileSync(this.file, 'utf-8').replace(/^\uFEFF/, '');
      const r = JSON.parse(raw) as GuardRecord;
      return r && typeof r.pid === 'number' && typeof r.token === 'string' ? r : null;
    } catch (err) {
      // 读权限不足、磁盘错误不能当成「没有人持有」而覆盖档案。
      if (strict && !(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return null;
    }
  }

  /** 耗时的进程查询在锁外做，提交之前在锁内重新核对。心跳、退出也必须走同一把锁。 */
  private updateGuard(commit: () => boolean): boolean {
    const unlock = tryInstanceLock(this.file);
    if (!unlock) return false;
    try { return commit(); } finally { unlock(); }
  }

  private isAlive(pid: number): boolean {
    // 0 和负数在 kill(2) 里是「整组 / 全部进程」，不是某一个进程。
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /** 查询记录 PID 的真实身份；查不到完整信息时返回 null，由调用方失败闭合。 */
  private queryProcess(pid: number): ProcessIdentity | null {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    // 本进程的身份直接从运行时取得，避免每次启动都依赖 Windows 管理服务。
    if (pid === process.pid) {
      return {
        image: process.execPath,
        createdAt: Date.now() - process.uptime() * 1000,
        commandLine: process.argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' '),
        argv: [...process.argv],
        startMark: ownStartMark(),
      };
    }
    if (process.platform !== 'win32') return posixProcessIdentity(pid);
    try {
      const out = execOutput(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_PROCESS_QUERY],
        12_000,
        { ...process.env, OWLAGENT_QUERY_PID: String(pid) },
        1024 * 1024,
      );
      const raw = JSON.parse(out.replace(/^\uFEFF/, '').trim()) as {
        executablePath?: unknown;
        creationAt?: unknown;
        commandLine?: unknown;
      };
      const createdAt = Date.parse(String(raw.creationAt || ''));
      const image = String(raw.executablePath || '');
      if (!normalizedAbsolute(image) || !Number.isFinite(createdAt)) return null;
      return { image, createdAt, commandLine: String(raw.commandLine || '') };
    } catch {
      return null;
    }
  }

  private targetIdentity(rec: GuardRecord): IdentityCheck {
    const actual = this.queryProcess(rec.pid);
    if (!actual) return { ok: false, reason: 'image-query-failed（无法读取目标 PID 的真实映像和创建时间）' };
    if (!normalizedAbsolute(rec.image) || normalizedAbsolute(rec.image) !== normalizedAbsolute(actual.image)) {
      return { ok: false, reason: 'image-mismatch（守卫档案被替换或 PID 复用——绝不对其动手）' };
    }
    if (rec.startMark && actual.startMark) {
      if (rec.startMark !== actual.startMark) {
        return { ok: false, reason: 'process-start-mismatch（目标进程启动标记与守卫档案不符）' };
      }
    } else if (rec.processCreatedAt !== undefined) {
      if (!Number.isFinite(rec.processCreatedAt) || Math.abs(actual.createdAt - rec.processCreatedAt) > PROCESS_TIME_TOLERANCE_MS) {
        return { ok: false, reason: 'process-start-mismatch（目标进程创建时间与守卫档案不符）' };
      }
    } else if (!Number.isFinite(rec.startedAt) || actual.createdAt > rec.startedAt + PROCESS_TIME_TOLERANCE_MS) {
      // 旧格式的 startedAt 是 acquire 时刻，必晚于进程创建；晚得太多即可能是 PID 复用。
      return { ok: false, reason: 'process-start-mismatch（旧守卫档案的启动时间与目标 PID 不符）' };
    }
    return { ok: true, actual };
  }

  /** 映像核对读取目标 PID 的真实完整路径，并校验创建时间；不再拿 helper 自己的 basename 顶替。 */
  imageMatches(rec: GuardRecord): boolean {
    return this.targetIdentity(rec).ok;
  }

  /**
   * 启动时获取单实例锁：上一实例「活着且映像吻合且心跳新鲜（<60s）」→ 拒绝（false）；
   * 心跳超时仍核对原实例端口，确认端口空闲时快速接管。端口不明时保留进程身份核验。
   */
  acquire(): boolean {
    if (this.own) return false;
    const prev = this.read(true);
    if (prev && this.isAlive(prev.pid)) {
      const staleMs = Date.now() - (prev.heartbeatAt || 0);
      const port = typeof prev.port === 'number' && Number.isInteger(prev.port) && prev.port > 0 && prev.port <= 65535 ? prev.port : this.port;
      // 关机后残留的档案常遇到 PID 被复用。端口明确空闲时跳过 5~12 秒的 PowerShell 查询。
      const listening = staleMs < 60_000 ? null : this.portOwnedBy(prev.pid, port);
      if (listening !== false) {
        const identity = this.targetIdentity(prev);
        // 心跳新鲜、进程仍在监听或端口查询暂时不可用时，身份不明就让位。
        if (identity.ok || identity.reason.startsWith('image-query-failed')) {
          if (listening) log.warn(
            `上一实例（pid=${prev.pid}）心跳已 ${Math.round(staleMs / 1000)}s 无更新，但端口 ${port} 仍由它占用——` +
              `本次不接管守卫档案、干净让位。要停它请用「停止.cmd」，要换新进程请用「一键重启」；` +
              `若它真的卡死，进程内的事件循环看门狗会自己取证退出，监督器随即拉起新的。`,
          );
          else log.warn(`已有实例在跑（pid=${prev.pid}，心跳 ${Math.round(staleMs / 1000)}s 前）——本次启动让位退出（单实例锁）。`);
          return false;
        }
      }
    }
    const now = Date.now();
    const own: GuardRecord = {
      pid: process.pid,
      port: this.port,
      token: randomBytes(12).toString('hex'),
      image: process.execPath,
      startedAt: now,
      heartbeatAt: now,
      processCreatedAt: now - process.uptime() * 1000,
      startMark: ownStartMark(),
      cwd: process.cwd(),
      ...(this.expectedEntry ? { entry: this.expectedEntry } : {}),
    };
    const acquired = this.updateGuard(() => {
      const latest = this.read(true);
      if (!sameOwner(latest, prev) || latest?.heartbeatAt !== prev?.heartbeatAt) return false;
      if (!latest && !fs.existsSync(this.file)) {
        try {
          fs.writeFileSync(this.file, JSON.stringify(own), { flag: 'wx', mode: 0o600 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw err;
        }
      } else writeJsonAtomic(this.file, own, { secret: true });
      return true;
    });
    if (!acquired) return false;
    this.own = own;
    let missing = 0;
    this.timer = setInterval(() => {
      if (!this.own) return;
      const current = this.read();
      if (!current) {
        // 短暂不可读时跳过本次写入。连着两拍都不在、端口也确实还是自己的，说明档案被误删了：
        // 不补回来，这个后端从此停不掉、也无法优雅重启。
        missing = fs.existsSync(this.file) ? 0 : missing + 1;
        if (missing < 2 || !this.portOwnedBy(this.own.pid)) return;
      }
      missing = 0;
      if (current && (current.token !== own.token || current.pid !== own.pid)) {
        clearInterval(this.timer);
        return;
      }
      this.writeOwn(!current);
    }, 10_000);
    this.timer.unref?.();
    // 令牌只落守卫档案（本机文件权限即门槛），**绝不进日志**——日志会被打进诊断材料、被人转发（与 verifyToken 头注同一条红线）。
    log.info(`进程守卫就绪：pid=${this.own.pid}`);
    return true;
  }

  private writeOwn(restore: boolean): void {
    const own = this.own;
    if (!own) return;
    try {
      this.updateGuard(() => {
        const cur = this.read(true);
        // 有档案时须核对完整身份。仅凭 PID 和令牌写回会抹去入口、映像等冲突，
        // 让本应拒绝的停止请求恰好在一次心跳后变成通过。误删档案仍走上面的单独补写路径。
        if (cur ? !sameOwner(cur, own) : !restore || fs.existsSync(this.file)) return false;
        own.heartbeatAt = Date.now();
        writeJsonAtomic(this.file, own, { secret: true });
        if (!cur) log.warn('守卫档案不见了，已按本进程的身份补写');
        return true;
      });
    } catch (e) {
      log.warn('守卫档案写失败（不影响运行，但受控停止会失败闭合）：' + (e as Error).message);
    }
  }

  /** 退出时释放（删档案，别让下次启动误判）。 */
  release(): void {
    if (this.timer) clearInterval(this.timer);
    const own = this.own;
    if (!own) return;
    try {
      this.updateGuard(() => {
        const cur = this.read();
        if (!sameOwner(cur, own)) return false;
        fs.unlinkSync(this.file);
        return true;
      });
    } catch { /* 退出时释放失败，下次仍可按死 PID 接管 */ }
    this.own = undefined;
  }

  /**
   * 停止前逐项核对：档案、PID、真实完整映像、启动入口、创建时间与令牌全部通过才可停。
   * 成功结果中的 token 只交给本机停止调用方，严禁写日志、命令行或 URL。
   */
  verifyStopTarget(): { ok: true; pid: number; token: string; processCreatedAt: number; heartbeatStaleMs: number } | { ok: false; reason: string } {
    const rec = this.read();
    if (!rec) return { ok: false, reason: 'no-guard-file' };
    if (!Number.isInteger(rec.pid) || rec.pid <= 0) return { ok: false, reason: 'invalid-pid' };
    if (!this.isAlive(rec.pid)) return { ok: false, reason: 'pid-not-alive' };
    if (this.own && rec.pid === this.own.pid && rec.token !== this.own.token) {
      return { ok: false, reason: 'token-mismatch（守卫令牌已被替换）' };
    }
    const target = this.targetIdentity(rec);
    if (!target.ok) {
      if (target.reason.startsWith('image-query-failed') && !this.isAlive(rec.pid)) return { ok: false, reason: 'pid-not-alive' };
      return target;
    }
    if (!this.expectedEntry) return { ok: false, reason: 'entry-unavailable（无法确认本产品启动入口）' };
    if (rec.entry !== undefined && normalizedEntry(rec.entry) !== this.expectedEntry) {
      return { ok: false, reason: 'entry-mismatch（守卫入口与本产品入口不符）' };
    }
    if (rec.pid !== process.pid && !commandLineHasEntry(target.actual, this.expectedEntry, rec.cwd, rec.entry)) {
      return { ok: false, reason: 'entry-mismatch（目标 PID 不是本副本后端入口）' };
    }
    if (!/^[0-9a-f]{24}$/i.test(rec.token)) return { ok: false, reason: 'token-invalid（守卫令牌格式无效）' };
    const current = this.read();
    if (!sameOwner(current, rec) || !this.verifyToken(rec.token)) {
      return { ok: false, reason: 'token-mismatch（核验期间守卫档案或令牌被替换）' };
    }
    return {
      ok: true,
      pid: rec.pid,
      token: rec.token,
      processCreatedAt: target.actual.createdAt,
      heartbeatStaleMs: Date.now() - (rec.heartbeatAt || 0),
    };
  }

  /**
   * T94 · 校验调用方出示的守卫令牌（本机专用关停接口用）：与守卫档案里的 token 定长比较。
   * 令牌只写在 <应用数据根>/backend-guard.json（本机文件权限即门槛），**绝不进日志、绝不进 URL**。
   * 无档案 / 空令牌 / 长度不符 / 值不符一律 false（拒绝时不透露任何长度以外的信息）。
   */
  verifyToken(t: unknown): boolean {
    const want = this.read()?.token;
    if (this.own && this.own.token !== want) return false;
    const got = typeof t === 'string' ? t : '';
    if (!want || !got || want.length !== got.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  }
}

/**
 * T91 · 外层监督器（scripts/supervisor.mjs）的锁文件读数。纯函数、无副作用、可单测。
 * 判定口径（铁律 0 · 绝不新增误报）：
 *  · 锁文件不存在 ⇒ exists=false，由 supervisorMissing 判为「不失联」——这套环境**没部署监督器**
 *    （开发直跑、全部 e2e、干净环境验证都是这样），不该被打扰；
 *  · 锁在但 pid 已死 ⇒ alive=false（监督器被强杀了、锁没人收）；
 *  · 锁在、pid 活、心跳超 60s ⇒ stale=true（监督器卡死）；
 *  · 旧格式锁（升级前的监督器写的，只有 startedAt 没有 heartbeatAt）⇒ ageMs=-1 且 stale=false，
 *    只按 pid 存活判——回退 startedAt 算 age 会把「起了 8 小时的健康监督器」误报成「已 8 小时无心跳」。
 */
export interface SupervisorLockState {
  exists: boolean;
  pid: number | null;
  heartbeatAt: number | null;
  alive: boolean;
  stale: boolean;
  ageMs: number; // -1 = 未知（旧格式锁 / 无锁 / 锁读不懂）
  launcher: string; // '' = 未标注
}

export function readSupervisorLock(appDataRoot: string, now = Date.now()): SupervisorLockState {
  const empty: SupervisorLockState = { exists: false, pid: null, heartbeatAt: null, alive: false, stale: false, ageMs: -1, launcher: '' };
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(appDataRoot, 'supervisor.lock'), 'utf-8');
  } catch {
    return empty; // 没锁＝没部署监督器
  }
  let rec: { pid?: unknown; heartbeatAt?: unknown; launcher?: unknown };
  try {
    rec = JSON.parse(raw) as typeof rec;
  } catch {
    return { ...empty, exists: true }; // 锁在但读不懂＝当它在、但一无所知（不判死也不判活）
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { ...empty, exists: true };
  const pid = typeof rec.pid === 'number' && Number.isInteger(rec.pid) ? rec.pid : null;
  let alive = false;
  if (pid !== null && pid > 0) {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === 'EPERM'; // 没权限发信号＝进程在
    }
  }
  const hb = typeof rec.heartbeatAt === 'number' ? rec.heartbeatAt : null;
  const ageMs = hb === null ? -1 : Math.max(0, now - hb);
  return {
    exists: true,
    pid,
    heartbeatAt: hb,
    alive,
    stale: ageMs > 60_000,
    ageMs,
    launcher: typeof rec.launcher === 'string' ? rec.launcher : '',
  };
}

/** 「监督器失联」判定（/api/health 与 30s 看护定时器共用·同一处真源）。 */
export function supervisorMissing(s: SupervisorLockState): boolean {
  if (!s.exists) return false; // 未部署监督器：不误报
  if (s.pid === null) return false; // 锁读不懂：不冤枉
  return !s.alive || s.stale;
}
