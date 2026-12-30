/**
 * T97 单测夹具：起看门狗 → 主线程按 STALL_FOR_MS 同步忙死 → 观察这个进程怎么退。
 * 刻意不引入任何生产测试钩子——要卡的就是真实的主线程，生产代码里绝不留后门。
 *
 * 环境变量：OWLAGENT_APP_DATA（数据根）、STALL_FOR_MS（忙循环毫秒）、KEEPALIVE_MS（收尾保活；0＝不保活）、
 *   OWLAGENT_LOOP_STALL_MS / OWLAGENT_LOOP_STALL_GRACE_MS（看门狗阈值，由 startLoopWatchdog 自己读）。
 */
import { startLoopWatchdog } from '../../../src/runtime/loop-watchdog.js';

startLoopWatchdog({ appDataRoot: process.env.OWLAGENT_APP_DATA, beatMs: 500 });
console.log('STUB-READY ' + process.pid);

const stallFor = Number(process.env.STALL_FOR_MS || 0);
if (stallFor > 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < stallFor) {
    /* 同步忙循环：事件循环彻底转不动，正是要复现的病 */
  }
  console.log('STUB-UNBLOCKED');
}

const keepAlive = Number(process.env.KEEPALIVE_MS || 0);
if (keepAlive > 0) setTimeout(() => console.log('STUB-DONE'), keepAlive);
