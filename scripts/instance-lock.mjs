// 只在读、比对、提交一份守卫档案期间持有。改名不能覆盖非空目录，三个平台用同一种方式互斥。
// 先把标记写进私有目录，再一起公布。崩溃时要么看不到锁，要么看得到完整持有者。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Windows 另一进程恰好正在读目录、或者刚把它删除时，会短暂返回 EPERM。
const transient = (err) => ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
const pause = (attempt) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 << attempt);
function retry(run) {
  for (let i = 0; ; i++) {
    try { return run(); } catch (err) {
      if (i >= 3 || !transient(err)) throw err;
      pause(i);
    }
  }
}

function drop(dir, marker) {
  // 只能删除刚才确认过的那一个随机文件名。另一进程已经接管时，绝不能把它的标记一起删除。
  if (marker) {
    try { retry(() => fs.unlinkSync(path.join(dir, marker))); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try { retry(() => fs.rmdirSync(dir)); } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function held(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error('实例锁路径不是目录：' + dir);
  let names;
  try { names = fs.readdirSync(dir); } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (!names.length) {
    drop(dir); // 持有者已删标记，可能在删空目录前退出
    return false;
  }
  const owner = names.length === 1 && /^([1-9]\d{0,9})\.(\d+)\.([0-9a-f]{24})$/.exec(names[0]);
  if (!owner) throw new Error('实例锁标记无法识别：' + dir);
  // 只凭进程已退出，或系统运行时间倒退（已重启）回收。绝不因写盘慢、心跳迟到或系统校时抢锁。
  if (os.uptime() + 2 >= Number(owner[2])) {
    try {
      process.kill(Number(owner[1]), 0);
      return true;
    } catch (err) {
      if (err.code === 'EPERM') return true;
      if (err.code !== 'ESRCH') throw err;
    }
  }
  drop(dir, names[0]);
  return false;
}

/** 传完整档案路径。已有写入者返回 null，取得后必须在 finally 中调用返回的释放函数。 */
export function tryInstanceLock(file) {
  const dir = file + '.lck';
  const marker = [process.pid, Math.floor(os.uptime()), randomBytes(12).toString('hex')].join('.');
  const stage = fs.mkdtempSync(dir + '-');
  let acquired = false;
  try {
    fs.writeFileSync(path.join(stage, marker), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(stage, dir);
        acquired = true;
        return () => {
          if (!acquired) return;
          drop(dir, marker);
          acquired = false;
        };
      } catch (err) {
        // Windows 的目标目录已存在通常报 EPERM，macOS / Linux 通常报 ENOTEMPTY 或 EEXIST。
        if (!['EEXIST', 'ENOTEMPTY'].includes(err.code) && !transient(err)) throw err;
        if (retry(() => held(dir))) return null;
        if (attempt >= 3) throw err;
        if (transient(err)) pause(attempt);
      }
    }
  } finally {
    if (!acquired) drop(stage, marker);
  }
}
