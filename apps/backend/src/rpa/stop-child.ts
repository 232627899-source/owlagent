/**
 * 停掉一个引擎子进程：先给它一点时间自己收手，再逐级强制。
 *
 * 为什么不能立刻杀：流程可能正按着 Ctrl 或左键（组合键、拖拽做到一半）。Windows 上的强制结束拦不住，
 * 引擎来不及松手，之后用户的每次点击和打字都带着 Ctrl。调用方要先落急停旗，引擎看到旗会当场松键、收尾退出。
 */
import type { ChildProcess } from 'node:child_process';
import { killProcessTree } from '../runtime/engine-pids.js';

function exited(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.off('exit', done); resolve(false); }, ms);
    child.once('exit', done);
  });
}

/** 宽限 graceMs 等它自己退出 → 请它退出，再等 termMs → 强制结束整棵进程树。返回它是不是真的退出了。 */
export async function stopChildGently(child: ChildProcess, graceMs = 400, termMs = 1500): Promise<boolean> {
  if (process.platform === 'win32') {
    if (await exited(child, graceMs)) return true;
    await killProcessTree(child.pid); // 必须趁它还在时整棵收：父进程一没，它拉起的命令就再也找不到归属
    if (!(await exited(child, termMs))) { try { child.kill('SIGKILL'); } catch { /* 刚好退出 */ } }
    return exited(child, termMs);
  }
  if (!(await exited(child, graceMs))) {
    try { child.kill(); } catch { /* 刚好退出 */ } // SIGTERM：引擎会先松键再退
    await exited(child, termMs);
  }
  await killProcessTree(child.pid); // 引擎拉起的命令、转码等还在它的进程组里，一并收掉
  return exited(child, termMs);
}
