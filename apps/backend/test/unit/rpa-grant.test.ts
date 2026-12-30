/**
 * 门禁：RPA 执行口默认授权面（用户 2026-08-19 真机「RPA 流程自动化要默认全权授权的，否则运行就会失败」）。
 * 钉三件事（纯函数·零网络·零副作用）：
 *  ① 管理员跑 RPA：按流程步骤所需 kind 自动补齐对应授权位（browser→allow_browser、desktop.*→
 *     allow_operate+allow_operate_act、file.read→allow_fs_read、file.write/copy/delete→allow_fs_write、
 *     shell.exec→allow_shell）——录制出的桌面/浏览器步骤不再步步被「未开启或未授权」拦死；
 *  ② 普通用户不越权：仍按角色授权，缺哪项就点名（missing 带中文名，回执据此指路「去哪开」），绝不静默拒；
 *  ③ 被显式授予对应权限的普通用户照常放行（与对话授权口径一致）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRpaGrant } from '../../src/rpa/routes.js';
import { isUnattendedRun } from '../../src/rpa/attendance.js';

const ADMIN = { username: 'admin', workspaceKey: 'ws', role: 'admin' };
const USER = { username: 'u', workspaceKey: 'ws', role: 'user', permissions: {} };
const steps = (...kinds: string[]) => kinds.map((kind) => ({ kind }));

test('管理员按步骤所需 kind 无条件补齐全部授权位', () => {
  const g = computeRpaGrant(ADMIN, steps('browser.navigate', 'desktop.type', 'file.read', 'file.write', 'file.delete', 'shell.exec'));
  assert.equal(g.missing.length, 0, '管理员不该有缺权');
  assert.ok(g.caps.allow_browser && g.caps.allow_operate && g.caps.allow_operate_act
    && g.caps.allow_fs_read && g.caps.allow_fs_write && g.caps.allow_shell, '六类授权位全补齐');
  assert.deepEqual(g.granted, ['浏览器', '操作电脑', '读文件', '写改文件', '跑命令'], '回执标注的中文能力名一个不少');
});

test('没用到的高危能力不白给（只跑浏览器流程就不带 shell/operate 位）', () => {
  const g = computeRpaGrant(ADMIN, steps('browser.navigate'));
  assert.ok(g.caps.allow_browser);
  assert.ok(!g.caps.allow_shell && !g.caps.allow_operate && !g.caps.allow_fs_write, '按需补齐、绝不放开没用的位');
});

test('普通用户缺权点名（中文名·去哪开），绝不静默', () => {
  const g = computeRpaGrant(USER, steps('desktop.click', 'browser.scroll', 'shell.exec'));
  assert.equal(g.caps.allow_browser, undefined, '没权限就绝不补');
  assert.equal(new Set(g.missing).size, 3, '缺哪项点名哪项（浏览器/操作电脑/跑命令各一条·回执据此指路）');
  assert.equal(g.granted.length, 0);
});

test('被显式授予对应权限的普通用户照常放行（与对话口径一致）', () => {
  const g = computeRpaGrant({ ...USER, permissions: { browser: true, operate_computer: true, terminal: true, files: true } },
    steps('browser.click', 'desktop.type', 'file.read', 'file.write', 'shell.exec'));
  assert.equal(g.missing.length, 0);
  assert.ok(g.caps.allow_operate && g.caps.allow_operate_act, '授予 operate_computer 权限即放行操作电脑（只读半+动手半）');
});

test('单步试跑同样吃得下（step 对象直接传，不强制包数组）', () => {
  const g = computeRpaGrant(ADMIN, { kind: 'desktop.hotkey' });
  assert.ok(g.caps.allow_operate && g.caps.allow_operate_act);
});

// —— T109「无人在场更严」：向引擎带不带 unattended 的唯一判定 ——
test('T109 链式自动触发向引擎带 unattended（chain_depth>0 或调用方显式声明）', () => {
  assert.equal(isUnattendedRun({ chainDepth: 1 }), true, '链式第一层就算没人在等确认卡');
  assert.equal(isUnattendedRun({ chainDepth: 3 }), true, '链得再深也是自动触发');
  assert.equal(isUnattendedRun({ unattended: true }), true, '调用方显式声明也算');
});

test('T109 面板手动点跑绝不带 unattended（有人在场·体验零回归）', () => {
  assert.equal(isUnattendedRun({}), false, '手动点跑＝人就在屏幕前');
  assert.equal(isUnattendedRun({ chainDepth: 0 }), false, '链深 0＝不是链式触发');
  assert.equal(isUnattendedRun({ unattended: 'true' }), false, '只认布尔 true：字符串不算，绝不把正常操作误伤成拒绝');
  assert.equal(isUnattendedRun({ unattended: 1 }), false, '数字 1 也不算（宁可判成有人在场）');
});
