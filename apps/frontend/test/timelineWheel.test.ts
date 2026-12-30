// 时间线滚轮：鼠标手感不变，触控板横滑交还浏览器，捏合按位移缩放。Safari 和 Mac 窗口的捏合另走手势事件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pinchSteps, timelineWheel } from '../src/utils/timelineWheel';

const wheel = (over: object) => ({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, ...over });
const zoom = (over: object) => {
  const action = timelineWheel(wheel(over));
  assert.ok(action && 'zoom' in action);
  return action.zoom;
};

test('按住 Ctrl 或 ⌘ 滚鼠标一格仍是 1.15 倍', () => {
  for (const deltaY of [-100, -120]) assert.equal(zoom({ deltaY, ctrlKey: true }), 1.15);
  for (const deltaY of [100, 120]) assert.equal(zoom({ deltaY, metaKey: true }), 1 / 1.15);
  assert.equal(zoom({ deltaY: -3, deltaMode: 1, ctrlKey: true }), 1.15, '按行上报的鼠标先折算成像素');
});

test('双指捏合每一小步只缩放一点，方向正确', () => {
  assert.ok(Math.abs(zoom({ deltaY: -2, ctrlKey: true }) - 1.02) < .001);
  assert.ok(Math.abs(zoom({ deltaY: 2, ctrlKey: true }) - .98) < .001);
});

test('横滑占多数时交给浏览器，纵向滚轮转成横向滚动', () => {
  assert.equal(timelineWheel(wheel({ deltaX: 40, deltaY: 6 })), null);
  assert.equal(timelineWheel(wheel({ deltaX: -20, deltaY: 20 })), null);
  assert.equal(timelineWheel(wheel({ deltaX: 12 })), null);
  assert.deepEqual(timelineWheel(wheel({ deltaX: 3, deltaY: 60 })), { scroll: 60 });
  assert.deepEqual(timelineWheel(wheel({ deltaY: -3, deltaMode: 1 })), { scroll: -48 });
});

test('Safari 和 Mac 窗口的捏合：总倍数换算成每一步的倍数，连乘起来正好是总倍数', () => {
  const step = pinchSteps();
  assert.equal(step('gesturestart', 1), 1);
  const factors = [1.1, 1.32, 1.2].map(scale => step('gesturechange', scale));
  assert.ok(factors[0] > 1 && factors[1] > 1 && factors[2] < 1, '放大再收回一点，方向要跟着手指');
  assert.ok(Math.abs(factors.reduce((a, b) => a * b) - 1.2) < 1e-9);
  assert.equal(step('gestureend', 1.2), 1, '松手时不再缩放');
  step('gesturestart', 1);
  assert.equal(step('gesturechange', 2), 2, '第二次捏合从头算');
  for (const bad of [0, NaN]) assert.equal(step('gesturechange', bad), 1);
  assert.equal(step('gesturechange', 2), 1, '坏数据不影响下一步');
});
