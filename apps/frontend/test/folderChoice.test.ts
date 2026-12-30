// 选文件夹：系统窗口能用就用，用不了改用应用内选择框，取消不算失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useFolderChoice } from '../src/utils/folderChoice';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('系统窗口选好了直接用，点取消得到空值，都不弹应用内选择框', async () => {
  const picked = useFolderChoice(async () => ({ path: '/Users/me/资料' }), true);
  assert.equal(await picked.choose(), '/Users/me/资料');
  const cancelled = useFolderChoice(async () => ({ path: '' }), true);
  assert.equal(await cancelled.choose(), '');
  assert.equal(cancelled.request.value, null);
});

test('系统窗口打不开就改用应用内选择框，带上原因和起始位置，选中后收起', async () => {
  for (const system of [async () => ({ path: '', error: '没有图形会话' }), async () => { throw new Error('没有图形会话'); }]) {
    const { request, choose } = useFolderChoice(system, true);
    const result = choose('/home/me');
    await settle();
    assert.equal(request.value?.start, '/home/me');
    assert.match(request.value?.note ?? '', /没有图形会话/);
    request.value?.done('/home/me/资料');
    assert.equal(await result, '/home/me/资料');
    assert.equal(request.value, null);
  }
});

test('人不在那台电脑前时不弹系统窗口；再次打开会先收掉上一次', async () => {
  let asked = 0;
  const { request, choose } = useFolderChoice(async () => { asked++; return { path: '' }; }, false);
  const first = choose();
  const second = choose('/data');
  assert.equal(await first, '');
  assert.equal(request.value?.start, '/data');
  request.value?.done('/data/a');
  assert.equal(await second, '/data/a');
  assert.equal(asked, 0);
});
