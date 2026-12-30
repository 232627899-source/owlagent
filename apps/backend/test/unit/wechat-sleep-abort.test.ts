/* 2026-10-18 审查（P1-6）：微信网关的退避 sleep 每次等待都在 AbortSignal 上留一个 'abort' 监听，
   正常超时返回时不摘（once 只在 abort 触发时才摘）。断网整夜（约每 2 秒一次重试）会积数万闭包。
   这里钉三条：正常超时后不残留监听、中途 abort 立即返回且摘净、已 abort 的 signal 不白等。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { sleepAbortable } from '../../src/channels/wechat-gateway.js';

test('sleepAbortable：正常超时后不留 abort 监听（连续 50 次也不累积）', async () => {
  const ac = new AbortController();
  for (let i = 0; i < 50; i++) await sleepAbortable(1, ac.signal);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '正常超时必须把监听摘干净');
});

test('sleepAbortable：中途 abort 立即醒来并摘净监听', async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const p = sleepAbortable(5000, ac.signal);
  setTimeout(() => ac.abort(), 10);
  await p;
  const ms = Date.now() - t0;
  assert.ok(ms < 1000, `abort 后应立刻醒（实测 ${ms}ms）`);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('sleepAbortable：已 abort 的 signal 直接返回，不白等一个周期', async () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  await sleepAbortable(5000, ac.signal);
  assert.ok(Date.now() - t0 < 200);
});
