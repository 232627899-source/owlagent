// 离线回归测试：utils/rpaDesktop.ts —— 桌面能力说明卡给用户看什么、快捷键在 Mac 上怎么显示、哪个是删除键。
import { test } from 'node:test';
import assert from 'node:assert';
import { desktopCard, isDeleteKey, keyLabel, type DesktopStatus } from '../src/utils/rpaDesktop';

const perm = (id: string, granted: boolean) => ({ id, label: id, affects: '…', granted });
const ok = { ok: true, reason: '' };

test('能用：不列任何问题', () => {
  const c = desktopCard({ platform: 'win', ready: { record: ok, act: ok }, permissions: [] });
  assert.equal(c.ready, true);
  assert.deepEqual([c.lines, c.missing], [[], []]);
});

test('缺授权：列出缺的那几项，权限说明不念两遍', () => {
  const why = { ok: false, reason: 'macOS 还没有给「OwlAgent」开“辅助功能”权限，所以…' };
  const st: DesktopStatus = { platform: 'mac', ready: { record: why, act: why }, permissions: [perm('accessibility', false), perm('screen', true)] };
  const c = desktopCard(st);
  assert.equal(c.ready, false);
  assert.deepEqual(c.missing.map((p) => p.id), ['accessibility']);
  assert.deepEqual(c.lines, []);
});

test('会话不支持 / 锁屏：原因原样念出来，同一句只念一次', () => {
  const why = { ok: false, reason: '现在登录的是 Wayland 会话…' };
  assert.deepEqual(desktopCard({ platform: 'linux', ready: { record: why, act: why }, permissions: [] }).lines, [why.reason]);
  const locked = { ok: false, reason: '屏幕现在锁着…' };
  const c = desktopCard({ platform: 'mac', ready: { record: locked, act: locked }, permissions: [perm('screen', false)] });
  assert.deepEqual(c.lines, [locked.reason], '缺权限的同时锁着屏，两件事都要说');
});

test('状态没取到：不能说「可以用了」', () => {
  assert.equal(desktopCard(null).ready, false);
});

test('快捷键显示：Mac 用 ⌘⇧，其余系统原样', () => {
  assert.equal(keyLabel('Ctrl+Shift+Z', true), '⇧⌘Z');
  assert.equal(keyLabel('Ctrl+S', true), '⌘S');
  assert.equal(keyLabel('Delete', true), '⌫');
  assert.equal(keyLabel('Ctrl+Shift+Z', false), 'Ctrl+Shift+Z');
});

test('删除键：Mac 键盘上的 delete 报的是 Backspace；别的系统的退格不算删除步骤', () => {
  assert.ok(isDeleteKey('Delete', false) && isDeleteKey('Delete', true) && isDeleteKey('Backspace', true));
  assert.ok(!isDeleteKey('Backspace', false));
});
