/* 静默容错计数器（2026-10-19 审查 P2-5 窄版）：只记原因/次数/最后一次的短原因，不记堆栈与用户数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { swallow, swallowStats, swallowedTotal, resetSwallowStats } from '../../src/core/swallow.js';

test('swallow：计数、按次数排序、带上最后一次的短原因', () => {
  resetSwallowStats();
  swallow('a:one', new Error('第一次失败'));
  swallow('a:one', new Error('第二次失败'));
  swallow('b:two');
  assert.equal(swallowedTotal(), 3, '总数如实累计');
  const st = swallowStats(5);
  assert.equal(st[0].reason, 'a:one', '次数多的排前面');
  assert.equal(st[0].count, 2);
  assert.equal(st[0].last, '第二次失败', '记最后一次的原因（现场温度计）');
  assert.equal(st[1].reason, 'b:two');
  assert.equal(st[1].last, undefined, '没给错误就不编一个原因');
  assert.equal(swallowStats(1).length, 1, 'limit 生效');
});

test('swallow：超长原因截断、空原因不覆盖已有；reset 清空', () => {
  resetSwallowStats();
  swallow('c:long', new Error('x'.repeat(500)));
  assert.ok(swallowStats(5)[0].last!.length <= 160, '短原因封顶 160 字，别把整段响应塞进健康接口');
  swallow('c:long', new Error('   '));
  assert.equal(swallowStats(5)[0].last, 'x'.repeat(160), '空原因不覆盖上一次的真原因');
  resetSwallowStats();
  assert.equal(swallowedTotal(), 0, 'reset 之后清零');
  assert.deepEqual(swallowStats(5), []);
});
