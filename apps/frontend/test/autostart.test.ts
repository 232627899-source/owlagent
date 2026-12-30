// 开机自启的状态：没查成绝不说成「没开启」，拿不到启动方式时按服务所在的系统说话。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autostartText, canEnableAutostart, canSwitchAutostart, readAutostart, switchedAutostart, type AutostartReply } from '../src/utils/autostart';
import type { HostOs } from '../src/utils/platform';

function read(reply: AutostartReply) {
  const state = readAutostart({ ok: true, supported: true, on: false, ...reply });
  assert.ok(state);
  return state;
}
const show = (reply: AutostartReply, os: HostOs | '') => autostartText(read(reply), os, '本机');

test('Windows 的标题和说明逐字不变', () => {
  assert.deepEqual(show({ on: false, task: false }, 'win32'), {
    title: '登录 Windows 时自动启动', hint: '开启后，登录本机的 Windows 账号时会自动运行 OwlAgent。',
  });
  assert.equal(show({ on: true, task: true }, 'win32').hint, '已开启。计划任务每5分钟检查一次运行状态。');
  assert.equal(show({ on: true, task: false }, 'win32').hint, '已开启登录启动。计划任务未注册，无法定时检查运行状态。');
});

test('出错的回包没带启动方式：按服务所在的系统写标题，原因写在正文里', () => {
  const failed = { supported: false, task: false, taskError: '找不到 posix-autostart.mjs' };
  const titles = { darwin: '登录 Mac 时自动启动', linux: '登录 Linux 时自动启动', '': '登录系统时自动启动' } as const;
  for (const os of ['darwin', 'linux', ''] as const) {
    const text = show(failed, os);
    assert.equal(text.title, titles[os]);
    assert.match(text.hint, /找不到 posix-autostart\.mjs/);
    assert.doesNotMatch(text.title + text.hint + show({}, os).hint, /Windows|计划任务/);
  }
});

test('没查成不说成没开启：写明原因，「开启」和「关闭」都能点', () => {
  const replies: AutostartReply[] = [
    { on: null, mechanism: 'systemd', taskError: '没能查询 systemd 用户服务的状态' },
    { on: null, mechanism: 'systemd', taskError: '没能查询 systemd 用户服务的状态。' },
  ];
  for (const reply of replies) {
    const state = read(reply);
    assert.match(show(reply, 'linux').hint, /^没查到状态：没能查询 systemd 用户服务的状态。[^。]/);
    assert.ok(canSwitchAutostart(state, true) && canSwitchAutostart(state, false));
  }
});

test('只有 on 为 null 才算没查成：on 为 false 时就是没开启', () => {
  const reply = { on: false, mechanism: 'systemd', taskError: '计划任务没能删除' };
  assert.doesNotMatch(show(reply, 'linux').hint, /没查到/);
  assert.deepEqual([canSwitchAutostart(read(reply), true), canSwitchAutostart(read(reply), false)], [true, false]);
});

test('自启是另一份 OwlAgent 开的：写明在哪、去哪关，「开启」停用', () => {
  const other = { on: false, mechanism: 'systemd', foreign: '/opt/另一份/app' };
  const { hint } = show(other, 'linux');
  assert.match(hint, /另一份 OwlAgent（\/opt\/另一份\/app）开的，这一份没有开启.*请先到那一份里关闭/);
  assert.doesNotMatch(hint, /没查到|仍可点/);
  const state = read(other);
  assert.deepEqual([state.on, state.unknown, canEnableAutostart(state)], [false, false, false]);
  assert.deepEqual([canSwitchAutostart(state, true), canSwitchAutostart(state, false)], [false, false]);
  assert.ok(canEnableAutostart(read({ on: false, mechanism: 'systemd' })));
});

test('Windows 上自启是另一份开的：那一份可能已经打不开，要给出自己动手关掉的办法；别的系统没有这个文件夹，不提', () => {
  const other = { on: false, task: false, foreign: 'D:\\OwlAgent' };
  const { hint } = autostartText(read(other), 'win32', 'OwlAgent 服务器');
  assert.match(hint, /另一份 OwlAgent（D:\\OwlAgent）开的.*请先到那一份里关闭/);
  assert.match(hint, /那一份打不开的话，可以在OwlAgent 服务器上按 Win\+R，输入 shell:startup，删掉里面的 OwlAgent\.cmd，再重新打开设置/);
  assert.equal(canEnableAutostart(read(other)), false, '前提：「开启」点不了，办法只能写在这里');
  for (const os of ['linux', 'darwin'] as const) {
    assert.doesNotMatch(show({ ...other, mechanism: 'systemd' }, os).hint, /Win\+R|shell:startup/);
  }
});

test('没查成时点「关闭」，发现是另一份开的：提醒要看得见，不变成「开启后……」', () => {
  const before = read({ on: null, mechanism: 'systemd', taskError: '没能查询' });
  const note = '开机自启是另一份 OwlAgent（/opt/b）开的，没有动它。';
  const after = switchedAutostart(before, { ok: true, on: false, task: false, note });
  assert.ok(after && !after.unknown);
  assert.equal(autostartText(after, 'linux', '本机').hint, note);
  const named = switchedAutostart(before, { ok: true, on: false, task: false, note, foreign: '/opt/b' });
  assert.ok(named && !canEnableAutostart(named));
});

test('点过之后以这次的回包为准：旧提醒不留着，没带启动方式就沿用原来的', () => {
  const before = read({ on: true, mechanism: 'systemd', note: '已开启，但要等 owl 登录后才会启动。' });
  const after = switchedAutostart(before, { ok: true, on: false, task: false });
  assert.ok(after);
  assert.deepEqual([after.on, after.note, after.mechanism], [false, undefined, 'systemd']);
  assert.equal(autostartText(after, 'linux', '本机').hint, '开启后，这台电脑开机时会在后台运行 OwlAgent。');
  for (const broken of [undefined, null, {}, { ok: true }, { ok: true, on: null }]) assert.equal(switchedAutostart(before, broken), null);
});

test('查得到状态时，已经是那个状态的按钮不再发请求；不支持时都不发', () => {
  const on = read({ on: true, mechanism: 'launchd' });
  assert.deepEqual([canSwitchAutostart(on, true), canSwitchAutostart(on, false)], [false, true]);
  const off = read({ on: false, mechanism: 'launchd' });
  assert.deepEqual([canSwitchAutostart(off, true), canSwitchAutostart(off, false)], [true, false]);
  const none = read({ supported: false });
  assert.deepEqual([canSwitchAutostart(none, true), canSwitchAutostart(none, false)], [false, false]);
});

test('刷新后仍显示「要等登录后才会启动」这类提醒', () => {
  const note = '已开启，但要等 owl 登录后才会启动。';
  assert.equal(show({ on: true, mechanism: 'systemd', note }, 'linux').hint, note);
  assert.equal(show({ on: true, mechanism: 'systemd' }, 'linux').hint, '已开启。手动停止后不会自动恢复，需要重新启动一次。');
});

test('各种启动方式的标题和说明', () => {
  assert.deepEqual(show({ mechanism: 'launchd' }, 'darwin'), { title: '登录 Mac 时自动启动', hint: '开启后，登录这台 Mac 时会在后台运行 OwlAgent。' });
  assert.deepEqual(show({ mechanism: 'desktop' }, 'linux'), { title: '登录桌面时自动启动', hint: '开启后，登录桌面时会在后台运行 OwlAgent。' });
  assert.deepEqual(show({ mechanism: 'crontab' }, 'linux'), { title: '开机自动启动', hint: '开启后，这台电脑开机时会在后台运行 OwlAgent。' });
});

test('回包不完整时算读取失败，不猜', () => {
  for (const reply of [{}, { ok: true }, { ok: true, supported: true }, { ok: false, supported: true, on: true }]) {
    assert.equal(readAutostart(reply), null);
  }
});
