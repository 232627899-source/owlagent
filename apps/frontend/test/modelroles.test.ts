// 模型页「指定还有效吗」（2026-09-25 自检 F-01）：从 ModelManager.vue 下沉的纯函数，行为级钉死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roleIsLive } from '../src/utils/modelroles';

const own = [{ id: 'p1' }];
const shared = [{ providers: [{ id: 's1' }] }];

test('roleIsLive：自己的 / 别人共享给我的服务商还在、本机哨兵 → 有效', () => {
  assert.equal(roleIsLive({ providerId: 'p1' }, own, shared), true);
  assert.equal(roleIsLive({ providerId: 's1' }, own, shared), true, '共享给我的也算');
  assert.equal(roleIsLive({ providerId: 'local' }, [], []), true, '本机语音合成哨兵');
});

test('roleIsLive：服务商已不在（删了 / 共享被收回）→ 悬空；没指定 → 不算有效', () => {
  assert.equal(roleIsLive({ providerId: 'ghost' }, own, shared), false);
  assert.equal(roleIsLive({ providerId: 's1' }, own, []), false, '共享被收回');
  assert.equal(roleIsLive(undefined, own, shared), false);
});

test('服务商仍在但指定的型号已移除，需重新选择', () => {
  const ref = { providerId: 'a', model: 'removed' };
  assert.equal(roleIsLive(ref, [{id:'a',models:['other']}], []), false);
  assert.equal(roleIsLive(ref, [], [{providers:[{id:'a', models:['removed']}]}]), true);
});
