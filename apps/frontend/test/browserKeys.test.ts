// 内置浏览器的按键转发：眼前的键盘和网页所在的电脑可能不是同一种系统。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardedKey } from '../src/utils/browserKeys';

const press = (key: string, over: object = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });
const plain = { shift: false, alt: false, ctrl: false, meta: false };

test('主修饰键换算成网页所在系统的那一个', () => {
  assert.deepEqual(forwardedKey(press('a', { metaKey: true }), true, 'win32'), { key: 'a', ...plain, ctrl: true });
  assert.deepEqual(forwardedKey(press('a', { metaKey: true }), true, 'linux'), { key: 'a', ...plain, ctrl: true });
  assert.deepEqual(forwardedKey(press('a', { metaKey: true }), true, 'darwin'), { key: 'a', ...plain, meta: true });
  assert.deepEqual(forwardedKey(press('a', { ctrlKey: true }), false, 'darwin'), { key: 'a', ...plain, meta: true });
  assert.deepEqual(forwardedKey(press('a', { ctrlKey: true }), false, 'win32'), { key: 'a', ...plain, ctrl: true });
});

test('还不知道网页在哪种系统上时，按眼前的键盘送', () => {
  assert.equal(forwardedKey(press('a', { metaKey: true }), true, '')?.meta, true);
  assert.equal(forwardedKey(press('a', { ctrlKey: true }), false, '')?.ctrl, true);
});

test('粘贴不拦，用的是本机剪贴板；复制照常转发', () => {
  assert.equal(forwardedKey(press('v', { ctrlKey: true }), false, 'win32'), null);
  assert.equal(forwardedKey(press('V', { metaKey: true, shiftKey: true }), true, 'win32'), null);
  assert.equal(forwardedKey(press('c', { ctrlKey: true }), false, 'win32')?.key, 'c');
  assert.equal(forwardedKey(press('v', { ctrlKey: true }), true, 'darwin')?.ctrl, true, 'Mac 上的 Ctrl+V 是翻页，不是粘贴');
});

test('打字、符号和单独的修饰键留给输入框，功能键连同 Shift 一起转发', () => {
  for (const key of ['a', '中', ' ', 'Shift', 'Control', 'Alt', 'Meta', 'Dead']) assert.equal(forwardedKey(press(key), false, 'win32'), null, key);
  assert.equal(forwardedKey(press('å', { altKey: true }), true, 'darwin'), null, 'Option 打出来的符号');
  assert.equal(forwardedKey(press('@', { ctrlKey: true, altKey: true, getModifierState: (k: string) => k === 'AltGraph' }), false, 'win32'), null, 'AltGr 打出来的符号');
  assert.deepEqual(forwardedKey(press('Tab', { shiftKey: true }), false, 'win32'), { key: 'Tab', ...plain, shift: true });
});
