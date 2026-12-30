/* 2026-10-18 审查（P1-3）：chat/ppt、chat/misc 里的引擎封装原先「stderr 吞掉 + 无超时」——
   引擎卡住则 HTTP 请求永不结束、真报错一字不进日志。guardEngineChild 把两件事收成一处，本闸钉：
   stderr 可见、到点杀进程并回调一次、dispose 之后不再触发。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { guardEngineChild } from '../../src/core/engine-run.js';

function fakeChild() {
  const stderr = new EventEmitter();
  const c = { stderr, killed: false, pid: process.pid, kill: () => { c.killed = true; } }; // killProcessTree 对自身 pid 是空操作，测试里绝不真去 taskkill
  return c;
}

test('stderr 有输出就记日志（不再是空函数吞掉）', () => {
  const child = fakeChild();
  const lines: string[] = [];
  const dispose = guardEngineChild(child, { label: 't', timeoutMs: 10_000, onTimeout: () => {}, log: (l) => lines.push(l) });
  child.stderr.emit('data', Buffer.from('Traceback: boom\n'));
  dispose();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Traceback: boom/);
});

test('到点超时：回调一次、杀进程、并自动解除', async () => {
  const child = fakeChild();
  let fired = 0;
  let msg = '';
  guardEngineChild(child, { label: 'ppt-edit', timeoutMs: 30, onTimeout: (m) => { fired += 1; msg = m; } });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fired, 1, '只回调一次');
  assert.match(msg, /超时/);
  assert.equal(child.killed, true, '必须 kill 子进程');
});

test('dispose 之后不再触发超时（收尾路径清干净）', async () => {
  const child = fakeChild();
  let fired = 0;
  const dispose = guardEngineChild(child, { label: 't', timeoutMs: 30, onTimeout: () => { fired += 1; } });
  dispose();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fired, 0);
});
