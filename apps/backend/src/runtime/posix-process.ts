/**
 * macOS / Linux 的进程事实查询（2026-12-23 跨平台版）：进程身份、端口归属、整棵进程树。
 *
 * 这里是这几件事在非 Windows 上的**唯一真源**：
 *  · 后端 process-guard.ts / engine-pids.ts 直接 import；
 *  · scripts/launcher-state.mjs、scripts/supervisor.mjs、scripts/posix-stop.mjs 从编译产物 dist/runtime/posix-process.js 取
 *    （与 verify-stop.mjs 取 process-guard.js 同一条路），不在脚本里另写一份。
 *
 * 纪律（与 Windows 侧同一把尺）：
 *  · 只报查得到的事实；查不到一律返回 null / 空表，由调用方失败闭合，绝不拿默认值冒充；
 *  · 只用系统自带能力：Linux 读 /proc（精简系统里常常没有 ps / lsof），macOS 用 /bin/ps、/usr/sbin/lsof 与 /usr/sbin/netstat；
 *  · 本文件只依赖 node 内置模块——启动脚本在依赖没装齐时也要能用它。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface PosixProcessIdentity {
  /** 真实可执行文件的绝对路径（已解析符号链接）。 */
  image: string;
  /** 进程创建时刻（Unix 毫秒；macOS 精度 1 秒，Linux 精度 10 毫秒）。 */
  createdAt: number;
  /** 命令行参数。Linux 按原始分隔还原；macOS 的 ps 只给一整行，这里原样放在 commandLine。 */
  commandLine: string;
  argv?: string[];
  /**
   * 不受改系统时间影响的启动标记（仅 Linux：开机标识 + 启动节拍）。
   * 云主机常见「先开机、后校时」：createdAt 会随校时整体平移，这一项不会。
   */
  startMark?: string;
}

const EXEC_TIMEOUT_MS = 5_000;

type Tool = 'ps' | 'lsof' | 'netstat';

/** 这几个命令一律走系统目录里的那一份，不受 PATH 被改动影响。 */
function tool(name: Tool): string {
  const candidates = name === 'ps' ? ['/bin/ps', '/usr/bin/ps'] : [`/usr/sbin/${name}`, `/usr/bin/${name}`, `/bin/${name}`];
  return candidates.find((file) => fs.existsSync(file)) || name;
}

function run(name: Tool, args: string[]): string {
  return execFileSync(tool(name), args, {
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    // 日期格式随语言环境变，所以固定语言；必须是 UTF-8 语言——用 C 时 macOS 的 ps 会把中文路径写成 M-dM-8 这种转义。
    // 时区固定成 UTC：夏令时切换那一小时按本地时间解析会差出整整一小时。
    env: { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', TZ: 'UTC' },
  });
}

/** 合法的单个进程号。0 和负数在 kill(2) 里代表「整组 / 全部进程」，绝不能当 pid 用。 */
export function isSinglePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

export function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

// ── Linux：/proc ────────────────────────────────────────────────────────────

let linuxBoot: { id: string; atMs: number; ticksPerSecond: number } | undefined;

function linuxBootInfo(): { id: string; atMs: number; ticksPerSecond: number } | null {
  try {
    const btime = /^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
    if (!btime) return null;
    // btime 会随校时变化，每次现读；开机标识和节拍数在一次开机内不变。
    const atMs = Number(btime[1]) * 1000;
    if (linuxBoot) return { ...linuxBoot, atMs };
    let id = '';
    try {
      id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      /* 容器里可能不可读：startMark 退成只用节拍，仍可比较 */
    }
    // USER_HZ 在 Linux 用户态接口里固定为 100（内核 ABI），不必起 getconf。
    linuxBoot = { id, atMs, ticksPerSecond: 100 };
    return linuxBoot;
  } catch {
    return null;
  }
}

/** /proc/<pid>/stat 里进程名可含空格与括号，必须从最后一个右括号之后开始切。 */
export function parseProcStat(raw: string): { state: string; ppid: number; pgid: number; startTicks: number } | null {
  const end = raw.lastIndexOf(')');
  if (end < 0) return null;
  const f = raw.slice(end + 1).trim().split(/\s+/);
  const ppid = Number(f[1]);
  const pgid = Number(f[2]);
  const startTicks = Number(f[19]);
  if (!f[0] || ![ppid, pgid, startTicks].every(Number.isFinite)) return null;
  return { state: f[0], ppid, pgid, startTicks };
}

function linuxIdentity(pid: number): PosixProcessIdentity | null {
  try {
    const stat = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    const boot = linuxBootInfo();
    if (!stat || !boot || stat.state === 'Z') return null;
    // 程序升级后旧进程的 exe 会带「 (deleted)」后缀，去掉再比。
    const image = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (argv[argv.length - 1] === '') argv.pop();
    return {
      image,
      createdAt: boot.atMs + (stat.startTicks * 1000) / boot.ticksPerSecond,
      commandLine: argv.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(' '),
      argv,
      startMark: `${boot.id}:${stat.startTicks}`,
    };
  } catch {
    return null;
  }
}

// ── macOS：ps ───────────────────────────────────────────────────────────────

/** 解析 `ps -o stat=,lstart=,command=` 的一行（UTC 时区、英文日期）。 */
export function parseDarwinPs(raw: string): { zombie: boolean; createdAt: number; commandLine: string } | null {
  const m = /^\s*(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+([^\n]*)/.exec(raw);
  const createdAt = m ? Date.parse(`${m[2]} UTC`) : NaN;
  return m && Number.isFinite(createdAt) ? { zombie: m[1].startsWith('Z'), createdAt, commandLine: m[3] } : null;
}

function darwinIdentity(pid: number): PosixProcessIdentity | null {
  try {
    // stat 与 lstart 宽度固定、排在前面；命令行可含空格，必须是最后一列。
    const row = parseDarwinPs(run('ps', ['-ww', '-o', 'stat=,lstart=,command=', '-p', String(pid)]));
    if (!row || row.zombie) return null;
    // ps 的 comm 可能只是启动时写的名字、不是真实路径；lsof 的第一条 txt 才是内核映射的可执行文件。
    const image = /^n(\/.*)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn']))?.[1] || '';
    if (!path.isAbsolute(image)) return null;
    const { createdAt, commandLine } = row;
    return { image: realPath(image), createdAt, commandLine };
  } catch {
    return null;
  }
}

/** 查一个进程的真实身份；进程不在、无权限或字段不全都返回 null。 */
export function posixProcessIdentity(pid: number): PosixProcessIdentity | null {
  if (!isSinglePid(pid)) return null;
  if (process.platform === 'linux') return linuxIdentity(pid);
  if (process.platform === 'darwin') return darwinIdentity(pid);
  return null;
}

/** 本进程的启动标记（仅 Linux 有；别的系统返回 undefined）。 */
export function ownStartMark(): string | undefined {
  return process.platform === 'linux' ? linuxIdentity(process.pid)?.startMark : undefined;
}

// ── 端口归属 ────────────────────────────────────────────────────────────────

/** 解析 /proc/net/tcp、tcp6：取监听状态（0A）那些行的端口与 socket inode。 */
export function parseProcNetTcp(raw: string, loopbackOnly = false): Array<{ port: number; inode: string }> {
  const out: Array<{ port: number; inode: string }> = [];
  for (const line of raw.split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== '0A') continue;
    const [address, hexPort] = f[1].split(':');
    // x64、arm64 的 /proc 按小端字序存地址。只给 127.0.0.1 发请求时不能拿别的网卡或 ::1 作凭据。
    if (loopbackOnly && !/^(?:00000000|0100007F|0000000000000000FFFF00000100007F)$/i.test(address)) continue;
    const port = parseInt(hexPort || '', 16);
    if (port > 0) out.push({ port, inode: f[9] });
  }
  return out;
}

/** 解析 `lsof -F pn` 的逐字段输出。 */
export function parseLsofListeners(raw: string, loopbackOnly = false): Map<number, number> {
  const out = new Map<number, number>();
  let pid = 0;
  for (const line of raw.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && isSinglePid(pid)) {
      if (loopbackOnly && !/^n(?:127\.0\.0\.1|0\.0\.0\.0|\*):/.test(line)) continue;
      const port = Number(line.slice(line.lastIndexOf(':') + 1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (!out.has(port)) out.set(port, pid);
      else if (loopbackOnly && out.get(port) !== pid) out.set(port, 0);
    }
  }
  return out;
}

/** 解析 macOS 的 `netstat -anW -p tcp`：处于监听状态的端口。地址和端口之间是点号，例如 127.0.0.1.8787、*.8787。 */
export function parseNetstatPorts(raw: string): number[] {
  const out: number[] = [];
  for (const line of raw.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (!f[0].startsWith('tcp') || f[f.length - 1] !== 'LISTEN') continue;
    const port = Number(f[3]?.slice(f[3].lastIndexOf('.') + 1));
    if (Number.isInteger(port) && port > 0) out.push(port);
  }
  return out;
}

/** 把 netstat 里有、lsof 没列出的监听端口补进去，进程号记 0：那是别的用户在听。wanted 给了就只看这几个端口。 */
export function addOtherUsers(found: Map<number, number>, netstat: string, wanted?: Set<number>): Map<number, number> {
  for (const port of parseNetstatPorts(netstat)) {
    if (!found.has(port) && (!wanted || wanted.has(port))) found.set(port, 0);
  }
  return found;
}

/** macOS：普通用户的 lsof 看不到别的用户在听的端口，要再问一次 netstat。netstat 查不成就只有 lsof 那部分。 */
function darwinListeners(lsof: string, wanted?: Set<number>): Map<number, number> {
  const found = parseLsofListeners(lsof);
  if (wanted && [...wanted].every((port) => found.has(port))) return found;
  try {
    return addOtherUsers(found, run('netstat', ['-anW', '-p', 'tcp']), wanted);
  } catch {
    return found;
  }
}

/**
 * 本机处于监听状态的 TCP 端口 → 进程号。
 * 端口有人听、但属于别的用户而查不到进程号时，值为 0（「有人占用、不知道是谁」，不等于没人占）。
 * 整体查询失败返回 null——与「一个监听者都没有」必须分得开。
 */
export function posixListeners(ports?: number[], loopbackOnly = false): Map<number, number> | null {
  const wanted = ports && new Set(ports);
  if (process.platform === 'linux') {
    const rows: Array<{ port: number; inode: string }> = [];
    let readable = false;
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        rows.push(...parseProcNetTcp(fs.readFileSync(file, 'utf8'), loopbackOnly));
        readable = true;
      } catch {
        /* 关了 IPv6 的机器没有 tcp6 */
      }
    }
    if (!readable) return null;
    const out = new Map<number, number>();
    const byInode = new Map<string, number>();
    const ambiguous = new Set<number>();
    for (const row of rows) {
      if (wanted && !wanted.has(row.port)) continue;
      if (loopbackOnly && out.has(row.port)) ambiguous.add(row.port);
      if (!out.has(row.port)) out.set(row.port, 0);
      byInode.set(row.inode, row.port);
    }
    if (!byInode.size) return out;
    for (const name of safeReaddir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      for (const fd of safeReaddir(`/proc/${name}/fd`)) {
        let link = '';
        try {
          link = fs.readlinkSync(`/proc/${name}/fd/${fd}`);
        } catch {
          continue;
        }
        const m = /^socket:\[(\d+)\]$/.exec(link);
        const port = m && byInode.get(m[1]);
        if (!port || ambiguous.has(port)) continue;
        const prev = out.get(port);
        if (!prev) out.set(port, Number(name));
        else if (loopbackOnly && prev !== Number(name)) { ambiguous.add(port); out.set(port, 0); }
      }
    }
    return out;
  }
  if (process.platform !== 'darwin') return null;
  try {
    if (loopbackOnly) {
      const output = run('lsof', ['-nP', '-i4TCP', '-sTCP:LISTEN', '-Fpn']);
      const listeners = parseLsofListeners(output, true);
      return wanted ? new Map([...listeners].filter(([p]) => wanted.has(p))) : listeners;
    }
    const spec = ports?.length ? [`-iTCP:${ports.join(',')}`] : ['-iTCP'];
    return darwinListeners(run('lsof', ['-nP', ...spec, '-sTCP:LISTEN', '-Fpn']), wanted);
  } catch (err) {
    // lsof 一条都没命中时退出码是 1、输出为空：那是「自己名下没有人听」，不是查询失败。
    const e = err as { status?: number | null; stdout?: string };
    if (e.status !== 1) return null;
    return loopbackOnly ? new Map() : darwinListeners(String(e.stdout || ''), wanted);
  }
}

/** 只返回可以向该进程发本地请求的端口。首选端口归别人或无法核对时，不把令牌送过去。 */
export function posixLoopbackPorts(pid: number, preferred?: number): number[] | null {
  if (!isSinglePid(pid)) return [];
  const listeners = posixListeners(undefined, true);
  if (!listeners) return null;
  const ports: number[] = [];
  for (const [port, owner] of listeners) {
    if (owner !== pid) continue;
    if (port === preferred) ports.unshift(port);
    else ports.push(port);
  }
  return ports;
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// ── 进程表与整棵树 ──────────────────────────────────────────────────────────

export interface PosixProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

/** 解析 `ps -axww -o pid=,ppid=,pgid=,command=`。 */
export function parsePsTable(raw: string): PosixProcessRow[] {
  const out: PosixProcessRow[] = [];
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] });
  }
  return out;
}

/** 全机进程表；查不到返回 null。 */
export function posixProcessTable(): PosixProcessRow[] | null {
  if (process.platform === 'linux') {
    const names = safeReaddir('/proc').filter((name) => /^\d+$/.test(name));
    if (!names.length) return null;
    const out: PosixProcessRow[] = [];
    for (const name of names) {
      try {
        const stat = parseProcStat(fs.readFileSync(`/proc/${name}/stat`, 'utf8'));
        if (!stat || stat.state === 'Z') continue;
        const command = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
        out.push({ pid: Number(name), ppid: stat.ppid, pgid: stat.pgid, command });
      } catch {
        /* 查表期间退出的进程 */
      }
    }
    return out;
  }
  try {
    return parsePsTable(run('ps', ['-axww', '-o', 'pid=,ppid=,pgid=,command=']));
  } catch {
    return null;
  }
}

/** root 及其全部后代（含 root），父在前子在后。 */
export function descendantsOf(rows: PosixProcessRow[], root: number): number[] {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list) list.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const out: number[] = [];
  const queue = [root];
  const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) || []));
  }
  return out;
}

function signal(target: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(target, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * 强制结束一整棵进程树（等价于 Windows 的 taskkill /T /F）。
 *  · 先拍下后代名单再动手——父进程一死，子进程就改挂到 1 号进程名下，再也认不出来；
 *  · pid 自己是组长时把整组也收掉：父进程已先退出、子孙还在组里的情形只有这条路收得到；
 *  · 绝不碰本进程，也绝不对本进程所在的进程组发信号。
 * 返回是否至少有一个信号发送成功。
 */
export function killPosixTree(pid: number, sig: NodeJS.Signals = 'SIGKILL'): boolean {
  if (!isSinglePid(pid) || pid === process.pid || pid === 1) return false;
  const rows = posixProcessTable();
  const own = rows?.find((row) => row.pid === process.pid);
  const members = rows ? descendantsOf(rows, pid) : [pid];
  let sent = false;
  const leadsGroup = rows ? rows.some((row) => row.pgid === pid) : false;
  if (leadsGroup && own && own.pgid !== pid) sent = signal(-pid, sig) || sent;
  for (const target of members.reverse()) {
    if (target === process.pid || target === 1) continue;
    sent = signal(target, sig) || sent;
  }
  return sent;
}
