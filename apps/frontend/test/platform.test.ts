// 平台文案与快捷键：Windows 的说法逐字不变，macOS / Linux 不出现 Windows 才有的东西。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectClientOs, hostTextFor, hotkeyAria, hotkeyLabel, hotkeyParts, isNewChatKey, modPressed } from '../src/utils/platform';
import { backendDownText } from '../src/utils/backendStatus';

test('模拟另一台电脑的输入框和多选时，按页面使用的修饰键', async () => {
  const fixture = new URL('../../../scripts/client-os.mjs', import.meta.url);
  const { modKey }: { modKey(key: string, os: string): string } = await import(fixture.href);
  for (const os of ['mac', 'macapp', 'linux', 'windows']) {
    const apple = os === 'mac' || os === 'macapp';
    const modifier = modKey('', os);
    assert.equal(modifier, apple ? 'Meta' : 'Control');
    assert.equal(modKey('Shift+o', os), modifier + '+Shift+o');
    const event = { key: 'k', ctrlKey: modifier === 'Control', metaKey: modifier === 'Meta' };
    assert.equal(modPressed(event, true, apple), true, os);
  }
  assert.equal(modKey('k', ''), 'ControlOrMeta+k', '没有模拟系统时仍交给 Playwright 判断');
});

test('按浏览器信息认系统，iPad 自称 Mac 也能认出来', () => {
  assert.equal(detectClientOs({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), 'win32');
  assert.equal(detectClientOs({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }), 'darwin');
  assert.equal(detectClientOs({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), 'ios');
  assert.equal(detectClientOs({ platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), 'ios');
  assert.equal(detectClientOs({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux');
  assert.equal(detectClientOs({ platform: 'Linux armv8l', userAgent: 'Mozilla/5.0 (Linux; Android 15)' }), 'android');
  assert.equal(detectClientOs({}), '');
  assert.equal(detectClientOs(undefined), '');
});

test('快捷键显示：苹果键盘用符号并按 ⌃⌥⇧⌘ 排列，其他键盘写 Ctrl+', () => {
  assert.equal(hotkeyLabel('Mod+J', true), '⌘J');
  assert.equal(hotkeyLabel('Mod+Shift+O', true), '⇧⌘O');
  assert.equal(hotkeyLabel('Alt+N', true), '⌥N');
  assert.equal(hotkeyLabel('Mod+J', false), 'Ctrl+J');
  assert.equal(hotkeyLabel('Alt+N', false), 'Alt+N');
  assert.deepEqual(hotkeyParts('Shift+Enter', false), ['Shift', 'Enter']);
  assert.equal(hotkeyAria('Mod+K', true), 'Meta+K');
  assert.equal(hotkeyAria('Mod+K', false), 'Control+K');
});

const key = (over: Partial<KeyboardEvent> & { key: string }) => ({ code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });

test('新建对话：Alt+N、Ctrl+Shift+O、⇧⌘O 都认，Mac 上 Option+N 是死键也认得出', () => {
  assert.ok(isNewChatKey(key({ key: 'n', altKey: true }), false, false));
  assert.ok(isNewChatKey(key({ key: 'O', ctrlKey: true, shiftKey: true }), true, false));
  assert.ok(isNewChatKey(key({ key: 'o', metaKey: true, shiftKey: true }), true, true));
  assert.ok(isNewChatKey(key({ key: 'Dead', code: 'KeyN', altKey: true }), true, true));
  assert.ok(!isNewChatKey(key({ key: 'n' }), false, true));
  assert.ok(!isNewChatKey(key({ key: 'o', metaKey: true }), false, true));
  assert.ok(!isNewChatKey(key({ key: 'n', altKey: true, ctrlKey: true }), false, false), 'AltGr 打出来的字符不算');
});

test('Mac 文本框里的 Ctrl 组合让给系统，其他情况 ⌘ 和 Ctrl 都认', () => {
  assert.ok(!modPressed(key({ key: 'k', ctrlKey: true }), true, true));
  assert.ok(modPressed(key({ key: 'k', ctrlKey: true }), false, true));
  assert.ok(modPressed(key({ key: 'k', metaKey: true }), true, true));
  assert.ok(modPressed(key({ key: 'k', ctrlKey: true }), true, false));
  assert.ok(!modPressed(key({ key: 'k' }), false, true));
});

test('Windows 文案逐字不变', () => {
  assert.deepEqual(hostTextFor('win32'), {
    restart: '请双击安装目录里的「启动 OwlAgent.cmd」重新拉起。',
    autostart: '登录 Windows 时自动启动',
    window: '真 Edge 窗口',
    source: 'C:\\Users\\you\\Desktop\\公司资料',
    output: 'D:\\知识库成品',
    folder: 'D:\\公司资料',
    animation: 'D:\\三维动画',
    backup: 'D:\\OwlAgent备份',
  });
  assert.equal(backendDownText({ os: 'win32', local: true, admin: true }),
    '后端连接中断，正在自动重试…若长时间不恢复，请双击安装目录里的「启动 OwlAgent.cmd」重新拉起。');
});

test('macOS、Linux 和未知系统的文案不出现 Windows 才有的说法', () => {
  const fields = Object.keys(hostTextFor('win32')).sort();
  for (const os of ['darwin', 'linux', ''] as const) {
    const text = hostTextFor(os);
    assert.deepEqual(Object.keys(text).sort(), fields);
    for (const line of Object.values(text)) assert.doesNotMatch(line, /\.cmd|Windows|Edge|计划任务|[A-Z]:\\/, line);
  }
  assert.match(hostTextFor('darwin').folder, /^\/Users\//);
  assert.match(hostTextFor('linux').folder, /^\/home\//);
});

test('断线文案按身份给办法：不在那台电脑前的人不会被要求去双击文件', () => {
  for (const os of ['win32', 'darwin', 'linux', ''] as const) {
    assert.match(backendDownText({ os, local: true, admin: false }), new RegExp(hostTextFor(os).restart.slice(0, 6)));
    const admin = backendDownText({ os, local: false, admin: true });
    const user = backendDownText({ os, local: false, admin: false });
    for (const text of [admin, user]) assert.doesNotMatch(text, /双击|\.cmd|owlagent\.sh|应用程序/);
    assert.match(admin, /服务器上重新启动/);
    assert.match(user, /联系管理员/);
  }
});
