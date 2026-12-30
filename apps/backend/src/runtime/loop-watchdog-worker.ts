/**
 * T97 · 事件循环看门狗的工作线程壳（极薄）。
 *
 * 判定/取证/强杀的**逻辑全在 loop-watchdog.ts 的 watchdogTick 里**（那样才能被单测直打）；
 * 这里只负责「每秒叫它一次」。定时器**刻意不 unref**——unref 了这条线程的事件循环会空掉、
 * 线程立刻退出＝看门狗自杀；它随主线程的 worker.terminate() 一起释放。
 */
import { workerData } from 'node:worker_threads';
import { watchdogTick, createTickState } from './loop-watchdog.js';

const { sab, appDataRoot, stallMs, graceMs, suspendGapMs } = workerData as {
  sab: SharedArrayBuffer;
  appDataRoot: string;
  stallMs: number;
  graceMs: number;
  suspendGapMs?: number;
};
const view = new BigInt64Array(sab);
const cfg = { appDataRoot, stallMs, graceMs };
// 本线程自己的节拍账：两拍断档＝整机睡过（睡眠/休眠），醒来那一拍绝不把睡眠时长当成主线程卡死（判别逻辑在 watchdogTick）。
const tickState = createTickState(suspendGapMs);

setInterval(() => {
  try {
    watchdogTick(view, cfg, Date.now(), undefined, tickState);
  } catch {
    /* 看门狗自己绝不能成为新的崩溃源：这一拍出错就等下一拍 */
  }
}, 1000);
