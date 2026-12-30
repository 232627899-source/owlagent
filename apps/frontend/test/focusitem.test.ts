// focusitem「滚进视野+高亮 2.5s」工厂行为测试（kbcompileops.focusKbTask 与 ChatlogBody.focusNewTask 双头归一）：
// 无 id 不动·设高亮 ref·nextTick 后按 DOM 前缀滚锚·2.5s 后只清自己那盏（被别人抢先点亮就不灭）。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { createFocusHighlight } from '../src/utils/focusitem';

/** 最小 DOM 桩：记录 scrollIntoView 调用。 */
function mkDom() {
  const calls: Array<{ id: string; arg: unknown }> = [];
  const el = { scrollIntoView(arg: unknown) { calls.push({ id: el._id, arg }); }, _id: '' };
  (globalThis as { document?: unknown }).document = {
    getElementById(id: string) { el._id = id; return el; },
  };
  (globalThis as { window?: unknown }).window = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) };
  return calls;
}

test('聚焦器：无 id 不动；有 id 设高亮+按前缀滚锚+2.5s 后灭灯', async () => {
  const calls = mkDom();
  const highlightId = ref<string | null>(null);
  const focus = createFocusHighlight(highlightId, 'kb-task-');
  focus(undefined);
  assert.equal(highlightId.value, null, '无 id 不设高亮');
  focus('t42');
  assert.equal(highlightId.value, 't42', '立刻点亮');
  await new Promise((r) => setTimeout(r, 0)); // nextTick
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'kb-task-t42', '按注入的 DOM 前缀找锚');
  assert.deepEqual(calls[0].arg, { behavior: 'smooth', block: 'center' });
  await new Promise((r) => setTimeout(r, 2600));
  assert.equal(highlightId.value, null, '2.5s 后灭灯');
});

test('聚焦器：灭灯只灭自己那盏（2.5s 内又点亮别人，旧定时器不误灭新灯）', async () => {
  mkDom();
  const highlightId = ref<string | null>(null);
  const focus = createFocusHighlight(highlightId, 'clg-task-');
  focus('a');
  await new Promise((r) => setTimeout(r, 100));
  focus('b'); // 100ms 后又发起一条
  await new Promise((r) => setTimeout(r, 2450)); // a 的定时器到点（b 的还差 50ms 才到）
  assert.equal(highlightId.value, 'b', '旧定时器绝不误灭新灯');
});
