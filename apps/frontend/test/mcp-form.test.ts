import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMcpArgs, parseMcpArgs, parseMcpPairs } from '../src/utils/mcpForm';

test('带空格的 Windows 路径、引号与 JSON 对象编辑后原样传入', () => {
  const args = ['-y', 'D:\\客户 文档\\file.txt', 'O\'Neil', '{"a": "b"}', '[123]'];
  assert.deepEqual(parseMcpArgs(formatMcpArgs(args)), args);
  assert.deepEqual(parseMcpArgs('-y "D:\\客户 文档\\file.txt"'), args.slice(0, 2));
  assert.deepEqual(parseMcpArgs("  a 'b c' d  "), ['a', 'b c', 'd']);
  assert.deepEqual(parseMcpArgs(''), []);
  for (const bad of ['"半个引号', '["a", 3]', '[""]', 'x'.repeat(301), 'a '.repeat(51)]) {
    assert.throws(() => parseMcpArgs(bad));
  }
});

test('环境变量和请求头出现半行错误、重复或超长时整组拒绝，不将值带入报错', () => {
  assert.deepEqual({ ...parseMcpPairs(' A =x=y=\r\n\nB=b ') }, { A: 'x=y=', B: 'b' });
  for (const bad of ['K=secret\nbroken', 'K=secret\nK=v', 'K=secret\n=2', 'intro secret=', 'K=' + 'x'.repeat(4001)]) {
    assert.throws(() => parseMcpPairs(bad), (e: Error) => /第 \d+ 行/.test(e.message) && !e.message.includes('secret'));
  }
  assert.throws(() => parseMcpPairs('X-Name=a\nx-name=b', true), /重复/);
  assert.throws(() => parseMcpPairs('X:Name=b', true), /格式/);
});
