/* 2026-10-21 真机（批量查电话两次「中途暂停」）：收尾时仍在飞的工具要把事实说清楚。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { interruptedToolsNote } from '../../src/chat/interrupted-tools.js';

test('没有在飞工具 → null（正常收尾不多嘴）', () => {
  assert.equal(interruptedToolsNote(undefined, 1000), null);
  assert.equal(interruptedToolsNote(new Map(), 1000), null);
});

test('有在飞工具 → 指名 + 已等秒数（真机那次是 find_kp_contacts 64 秒）', () => {
  const note = interruptedToolsNote(new Map([['find_kp_contacts', 1000]]), 65_000);
  assert.ok(note && note.includes('find_kp_contacts'), '要指名工具');
  assert.ok(note && note.includes('64 秒'), '要写清等了多久（实得 ' + note + '）');
});

test('多个工具 / 时钟回拨都不崩', () => {
  const note = interruptedToolsNote(new Map([['a', 5000], ['b', 3000]]), 10_000);
  assert.ok(note && note.includes('a') && note.includes('b'));
  const back = interruptedToolsNote(new Map([['x', 10_000]]), 5000);
  assert.ok(back && back.includes('0 秒'), '时钟回拨按 0 秒算，绝不出现负数');
});