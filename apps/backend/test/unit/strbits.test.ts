// strbits 字符串/标识小件原语（全后端同款归一）行为测试：
// clampStr 裁剪（非字符串→空·去空白·截上限）、newId 形态与唯一性、sha256 标准摘要、isAlive 探针（活 pid 真·死 pid 假·非法不炸）。
import { test } from 'node:test';
import assert from 'node:assert';
import { clampStr, newId, sha256, isAlive } from '../../src/core/strbits.js';

test('clampStr：非字符串→空、去首尾空白、截到上限', () => {
  assert.equal(clampStr('  你好  ', 10), '你好');
  assert.equal(clampStr('abcdef', 3), 'abc');
  assert.equal(clampStr(undefined, 5), '', 'undefined→空串');
  assert.equal(clampStr(null, 5), '', 'null→空串');
  assert.equal(clampStr(123, 5), '', '非字符串一律→空串（不会 String 强转的变体刻意留在 bigdata/routes 本地）');
  assert.equal(clampStr('', 5), '');
});

test('newId：形态（时刻 base36+6 位随机）·连发不撞', () => {
  const a = newId();
  assert.ok(/^[0-9a-z]+$/.test(a), '全小写 base36');
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) seen.add(newId());
  assert.ok(seen.size >= 1999, `2000 连发撞了 ${2000 - seen.size} 次（应≤1）`);
});

test('sha256：标准 hex 摘要（与 node crypto 同值）', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('isAlive：当前进程真·夸张大 pid 假·负值不炸', () => {
  assert.equal(isAlive(process.pid), true, '本进程必活');
  assert.equal(isAlive(4194303), false, '不存在的 pid 必假（Linux pid_max 边缘）');
  assert.equal(isAlive(-1), false, '非法 pid 回 false 不抛（杀了全组的语义绝不能放出来）');
});
