import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { effectScope, ref } from 'vue';
import type { ToolUnit } from '../src/api/tools';
import { useBatchCatalog } from '../src/components/useBatchCatalog';

const first: ToolUnit = { id: 'read', label: '查看', category: '资料', desc: '只读', risk: 'safe', tools: ['read'] };
const second: ToolUnit = { id: 'edit', label: '修改', category: '资料', desc: '编辑', risk: 'high', tools: ['edit'] };

function fixture(t: TestContext) {
  const active = ref(false);
  const calls: { signal: AbortSignal; finish: (items: ToolUnit[]) => void; fail: () => void }[] = [];
  const scope = effectScope();
  const state = scope.run(() => useBatchCatalog(active, signal => new Promise((resolve, reject) => {
    assert.ok(signal);
    calls.push({ signal, finish: catalog => resolve({ catalog }), fail: () => reject(new Error('offline')) });
  })))!;
  t.after(() => scope.stop());
  active.value = true;
  return { ...state, active, calls, stop: () => scope.stop() };
}

test('批量授权只在清单有效后允许自定义提交，空停用列表必须来自实际全选', async t => {
  const x = fixture(t);
  assert.equal(x.state.value, 'loading');
  assert.equal(x.disabledUnits.value, null);
  await x.retry();
  assert.equal(x.calls.length, 1);
  x.calls[0].fail();
  await Promise.resolve();
  assert.equal(x.state.value, 'failed');
  assert.equal(x.disabledUnits.value, null);
  for (const list of [[], [first, first], [{ ...first, id: ' ' }], [first, { ...second, label: '' }]]) {
    const retried = x.retry();
    x.calls.at(-1)!.finish(list);
    await retried;
    assert.equal(x.state.value, 'failed');
    assert.equal(x.disabledUnits.value, null);
  }
  const success = x.retry();
  x.calls.at(-1)!.finish([first, second]);
  await success;
  assert.deepEqual(x.disabledUnits.value, []);
  x.enabled.value.edit = false;
  assert.deepEqual(x.disabledUnits.value, ['edit']);
  x.setAll(false);
  assert.deepEqual(x.disabledUnits.value, ['read', 'edit']);
  x.setAll(true);
  assert.deepEqual(x.disabledUnits.value, []);
});

test('取消、重新进入或失去管理员身份都会废弃先前的目录请求和勾选', async t => {
  const x = fixture(t);
  x.active.value = false;
  assert.ok(x.calls[0].signal.aborted);
  x.active.value = true;
  x.calls[1].finish([first, second]);
  await Promise.resolve();
  x.enabled.value.edit = false;
  x.calls[0].finish([first]);
  await Promise.resolve();
  assert.deepEqual(x.disabledUnits.value, ['edit']);
  x.active.value = false;
  assert.equal(x.disabledUnits.value, null);
  assert.deepEqual(x.catalog.value, []);
  x.active.value = true;
  x.calls[2].finish([second]);
  await Promise.resolve();
  assert.deepEqual(x.disabledUnits.value, []);
  assert.deepEqual(x.enabled.value, { edit: true });
});

test('超时可重试，旧请求晚到不能让本次读取提前就绪', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = fixture(t);
  t.mock.timers.tick(119_999);
  assert.equal(x.state.value, 'loading');
  t.mock.timers.tick(1);
  assert.ok(x.calls[0].signal.aborted);
  assert.equal(x.state.value, 'failed');
  const current = x.retry();
  x.calls[0].finish([first]);
  await Promise.resolve();
  assert.equal(x.state.value, 'loading');
  assert.equal(x.disabledUnits.value, null);
  x.calls[1].finish([second]);
  await current;
  assert.deepEqual(x.catalog.value, [second]);
  assert.equal(x.state.value, 'ready');
});

test('关闭面板后迟到的失败不显示错误，也不能再次重试', async t => {
  const x = fixture(t);
  x.stop();
  assert.ok(x.calls[0].signal.aborted);
  x.calls[0].fail();
  await x.retry();
  assert.equal(x.state.value, 'idle');
  assert.equal(x.disabledUnits.value, null);
  assert.equal(x.calls.length, 1);
});
