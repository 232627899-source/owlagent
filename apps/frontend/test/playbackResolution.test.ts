import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playbackResolution } from '../src/visual/playbackResolution';

test('预览忽略单次编译卡顿、后台页长停顿和重复回调', () => {
  const scale = playbackResolution();
  for (const dt of [740, 33, 105, 80, 3200, 32, NaN, 0, 99, 98]) {
    assert.equal(scale(true, dt, 1000, 650, 2), 1.5);
  }
});

test('连续慢帧降低运动时的绘制量，暂停时恢复清晰，流畅后自动退出', () => {
  const scale = playbackResolution();
  for (let i = 0; i < 3; i++) scale(true, 125, 1000, 600, 1);
  assert.equal(scale(true, 120, 1000, 600, 1), .62);
  assert.equal(scale(false, 0, 1000, 600, 1), 1);
  assert.equal(scale(false, 0, 1000, 600, 2), 1.5);
  assert.equal(scale(true, 0, 600, 1000, 2), .62);
  for (let i = 0; i < 59; i++) assert.equal(scale(true, 34, 600, 1000, 1), .62);
  assert.equal(scale(true, 34, 600, 1000, 1), 1);
});

test('手机和低像素比设备保留可用的最小像素量并且不额外放大', () => {
  const scale = playbackResolution();
  for (let i = 0; i < 4; i++) scale(true, 125, 400, 400, 1);
  assert.equal(scale(true, 130, 300, 480, 3), .8);
  assert.equal(scale(true, 93, 1600, 1000, .5), .5);
});
