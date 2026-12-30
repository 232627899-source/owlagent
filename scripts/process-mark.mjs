// 锁文件里「是哪个进程占着」的记法，升级脚本和组件安装器共用。
// 只记进程号不够：断电重启之后，同一个号码会被别的程序用上，锁就永远解不开。所以同时记启动标记。
// 刻意不用后端编译产物里的那份进程工具：升级换到一半时，那份产物可能正好不在原处。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const ps = (pid, column) => {
  try {
    return execFileSync('/bin/ps', ['-ww', '-o', `${column}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C', TZ: 'UTC' } }).trim();
  } catch { return ''; }
};

/** 进程的启动标记：Linux 是开机标识加启动节拍，macOS 是启动时刻。查不到返回空串。 */
export function startMark(pid) {
  if (process.platform !== 'linux') return ps(pid, 'lstart');
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]; // 进程名里可能有空格和括号，从最后一个右括号后面数
    return `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
  } catch { return ''; }
}

function commandLine(pid) {
  if (process.platform !== 'linux') return ps(pid, 'command');
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return ''; }
}

/** 本进程要写进锁文件的内容。 */
export const ownRecord = (extra = {}) => JSON.stringify({ pid: process.pid, mark: startMark(process.pid), ...extra });

/**
 * 锁文件里记的那个进程还在跑就返回它的进程号；已经不在、或者号码被别的程序用上了，返回 0。
 * 记录里没有启动标记（旧格式只有一个数字）时，看命令行认不认得 pattern。
 */
export function holder(text, pattern) {
  let record;
  try { record = JSON.parse(text); } catch { return 0; }
  const pid = Number(record?.pid ?? record);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return 0;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return 0; }
  const now = record?.mark ? startMark(pid) : '';
  return (now ? now === record.mark : pattern.test(commandLine(pid))) ? pid : 0;
}
