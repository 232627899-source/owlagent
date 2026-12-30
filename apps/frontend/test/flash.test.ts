// 「已保存」这类提示：自己出现、自己消失，消失不靠动画。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectScope } from 'vue';
import { useFlash } from '../src/utils/flash';

test('提示过一会儿自己收走；中途再保存一次，重新计时并重放动画', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = effectScope();
  const { flash, flashKey, showFlash } = scope.run(() => useFlash())!;
  showFlash('已保存');
  assert.equal(flash.value, '已保存');
  t.mock.timers.tick(1800);
  assert.equal(flash.value, '已保存', '淡出动画放完之前不能先收走');
  const first = flashKey.value;
  showFlash('已保存');
  assert.notEqual(flashKey.value, first);
  t.mock.timers.tick(1800);
  assert.equal(flash.value, '已保存', '第一次的定时器不能收走第二次的提示');
  t.mock.timers.tick(1000);
  assert.equal(flash.value, '');
  scope.stop();
});

test('面板关掉以后，定时器跟着取消', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = effectScope();
  const { flash, showFlash } = scope.run(() => useFlash())!;
  showFlash('已保存');
  scope.stop();
  t.mock.timers.tick(10_000);
  assert.equal(flash.value, '已保存');
});
