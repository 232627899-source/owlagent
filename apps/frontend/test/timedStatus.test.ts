/* T118 等待秒表文案真源（utils/timedStatus 新增三件）行为测试。
   由来：文案写「已发送，正在等模型应答…」、判定却 startsWith('正在等模型应答')，开头差四个字＝
   永远不匹配，秒表第一个 tick 就自杀，用户看了十天一句一动不动的死文案没人发现。这里把「写 / 认 / 跨阶段」三面钉死。
   注意：utils-core.test.ts 里既有的 8 条 isTimedStatus/fmtElapsed 断言留在原处不动（搬过来＝那一刻覆盖为零）。 */
import { WAITING_STATUS_BASE, isWaitingStatus, waitingStatusText, isTimedStatus } from '../src/utils/timedStatus';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('waitingStatusText：不足 1 秒只给底文案（与 2026-08-24 定下的措辞逐字一致）', () => {
  assert.equal(waitingStatusText(0), '已发送，正在等模型应答…');
  assert.equal(waitingStatusText(999), WAITING_STATUS_BASE);
  assert.ok(!/\d/.test(waitingStatusText(0)), '刚发出去不甩「0.0s」');
});

test('waitingStatusText：1s~120s 带 0.1s 精度秒数（卡片验收：1500ms 含「1.5s」）', () => {
  assert.ok(waitingStatusText(1500).includes('1.5s'), '1500ms 必须显示 1.5s');
  assert.ok(waitingStatusText(1500).startsWith(WAITING_STATUS_BASE), '秒数挂在底文案后面，前缀不许丢');
  assert.ok(waitingStatusText(12_340).includes('12.3s'));
  assert.ok(waitingStatusText(119_900).includes('119.9s'), '119.9s 仍在秒档');
});

test('waitingStatusText：≥120s 换成「仍在等模型应答（已 N 分）」——绝不清零、绝不冻住', () => {
  assert.equal(waitingStatusText(120_000), '仍在等模型应答（已 2 分）');
  assert.equal(waitingStatusText(305_000), '仍在等模型应答（已 5 分）');
  assert.ok(!waitingStatusText(305_000).includes('120.0s'), '旧实现冻在 120.0s 的行为绝不许回潮');
});

test('waitingStatusText：负数/异常夹到 0（时钟回拨也不显示负等待）', () => {
  assert.equal(waitingStatusText(-5000), WAITING_STATUS_BASE);
  assert.equal(waitingStatusText(Number.NaN), WAITING_STATUS_BASE);
});

test('isWaitingStatus：两个阶段都认（跨 120s 那一刻绝不能判定失配把自己清掉）', () => {
  assert.equal(isWaitingStatus(waitingStatusText(0)), true, '底文案要认');
  assert.equal(isWaitingStatus(waitingStatusText(1500)), true, '带秒数要认');
  assert.equal(isWaitingStatus(waitingStatusText(300_000)), true, '超两分钟那句同样要认——这是原坑的同款词序分叉');
  assert.equal(isWaitingStatus(''), false);
  assert.equal(isWaitingStatus(undefined), false);
  assert.equal(isWaitingStatus('正在生成视频…'), false, '别把长阶段文案误认成等待');
});

test('等待文案不得被 isTimedStatus 认作长阶段（否则 elapsedLabel 会把秒数再显示一遍）', () => {
  assert.equal(isTimedStatus(waitingStatusText(0)), false);
  assert.equal(isTimedStatus(waitingStatusText(12_340)), false);
  assert.equal(isTimedStatus(waitingStatusText(300_000)), false);
});
