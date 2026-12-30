import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureProblem, isLoopbackHost, microphoneProblem, microphoneError, systemAudioNote } from '../src/utils/deviceAccess';

test('仅以回环地址提示本机访问，不能误报局域网、云端和相似域名', () => {
  for (const name of ['127.0.0.1', '127.3.0.2', 'localhost', '[::1]', 'dev.localhost']) assert.ok(isLoopbackHost(name));
  for (const name of ['ai.owlagent.com.cn', 'localhost.example.org', '192.168.0.1', '127.0.0.1.example.com']) assert.ok(!isLoopbackHost(name));
});

test('非安全上下文提示 HTTPS，设备占用和找不到设备分别提示', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    Object.defineProperty(globalThis, 'window', { value: { isSecureContext: false }, configurable: true });
    assert.match(microphoneProblem(), /HTTPS/);
    assert.match(microphoneError({name: 'NotFoundError'}), /没有找到/);
    assert.match(microphoneError({name: 'NotReadableError'}), /占用/);
  } finally {
    if (before) Object.defineProperty(globalThis, 'window', before);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('系统没授权和用户点取消分开处理：前者指到系统设置，后者不打扰', () => {
  const bySystem = { name: 'NotAllowedError', message: 'Permission denied by system' };
  const cancelled = { name: 'NotAllowedError', message: 'Permission denied' };
  assert.match(captureProblem(bySystem, 'darwin'), /系统设置 → 隐私与安全性 → 录屏/);
  assert.match(captureProblem(bySystem, 'win32'), /系统的隐私设置/);
  assert.match(microphoneError(bySystem, 'darwin'), /隐私与安全性 → 麦克风/);
  assert.match(microphoneError(cancelled, 'darwin'), /浏览器地址栏/);
  for (const os of ['darwin', 'linux', 'win32', '']) {
    assert.equal(captureProblem(cancelled, os), '');
    assert.equal(captureProblem({ name: 'AbortError' }, os), '');
  }
});

test('其他录屏失败照实说原因，Linux 补充桌面共享要用的组件', () => {
  const failed = { name: 'NotReadableError', message: 'Could not start video source' };
  assert.equal(captureProblem(failed, 'win32'), '无法开始录屏：Could not start video source');
  assert.match(captureProblem(failed, 'linux'), /PipeWire.*xdg-desktop-portal/);
  assert.equal(captureProblem(undefined), '无法开始录屏：未知错误');
  assert.equal(systemAudioNote('win32'), '');
  assert.match(systemAudioNote('darwin'), /macOS.*标签页.*麦克风/);
  assert.match(systemAudioNote('linux'), /Linux/);
});

test('Mac 窗口里没有地址栏：麦克风指到系统设置里的 OwlAgent，录屏指到浏览器', () => {
  const denied = { name: 'NotAllowedError', message: 'The request is not allowed by the user agent' };
  for (const error of [denied, { name: 'NotAllowedError', message: 'Permission denied by system' }, { name: 'AbortError' }]) {
    assert.equal(microphoneError(error, 'darwin', true), '请打开「系统设置 → 隐私与安全性 → 麦克风」，勾选 OwlAgent，再重新打开 OwlAgent。');
    assert.equal(captureProblem(error, 'darwin', true), '这个窗口没能开始录屏，请点「用浏览器打开来录」。');
  }
  // 和授权无关的原因照实说，两边一样
  for (const name of ['NotFoundError', 'NotReadableError']) {
    assert.equal(microphoneError({ name }, 'darwin', true), microphoneError({ name }, 'darwin', false));
  }
  const failed = { name: 'InvalidStateError', message: '页面没有焦点' };
  assert.equal(captureProblem(failed, 'darwin', true), '无法开始录屏：页面没有焦点');
});

test('没有录音接口时，Mac 窗口里让用户转到浏览器，浏览器里让用户检查设置', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
    assert.match(microphoneProblem(true), /「文件」菜单.*「在浏览器中打开」/);
    assert.match(microphoneProblem(false), /检查设备或浏览器设置/);
  } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
