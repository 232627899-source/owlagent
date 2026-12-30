/* 2026-10-18 审查（P1-8）：RPA 子进程的 stdout/stderr 原先全量拼字符串——长流程几十~几百 MB 常驻内存。
   现在只留尾部（stdout 2MB / stderr 200KB）：步骤判定与最终 result 都在尾部，能力不减、内存有界。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCapped, RPA_ERR_CAP } from '../../src/rpa/output-cap.js';

test('appendCapped：没超上限就原样拼（逐字节零回归）', () => {
  assert.equal(appendCapped('abc', 'def', 100), 'abcdef');
  assert.equal(appendCapped('', 'x', 1), 'x');
});

test('appendCapped：超上限只留尾部，且截断点落在行中时丢掉前半行', () => {
  const tail = appendCapped('a'.repeat(90) + '\n', 'b'.repeat(50), 100);
  assert.ok(tail.length <= 100, '长度受控');
  assert.ok(tail.endsWith('b'), '尾部内容保留');
  assert.equal(tail.includes('\n'), false, '截断点落在行中 → 前半行丢掉（半行本来也解析不了）');
  // 连续追加也不会无限涨
  let buf = '';
  for (let i = 0; i < 200; i++) buf = appendCapped(buf, 'line-' + i + '\n', 500);
  assert.ok(buf.length <= 500);
  assert.ok(buf.includes('line-199'), '最后一次输出必须在');
});

test('stderr 上限与 chat/jobs 同口径（200KB）', () => {
  assert.equal(RPA_ERR_CAP, 200 * 1024);
});
