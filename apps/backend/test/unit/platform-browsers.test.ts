/**
 * macOS / Linux 的内置浏览器（2026-12-23）：查找顺序、snap / flatpak、沙箱开关、没有图形桌面、报错说人话、指纹自洽。
 * Windows 的顺序与次数由 test/windows/bundled-chromium.test.ts 钉着，这里不重复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, chromium } from 'playwright';
import { canShowWindow, explainLaunchError, findBrowsers, linuxSandboxBlocker, type BrowserDeps } from '../../src/core/platform/browsers.js';
import { BrowserManager, clearStaleProfileLock, launchBrowserContext, stealthProfile } from '../../src/browser/manager.js';

type Options = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

function find(files: string[], over: Partial<BrowserDeps> = {}) {
  return findBrowsers({
    platform: 'linux', home: '/home/u', env: { PATH: '/usr/bin:/snap/bin' }, bundleRoots: ['/c', '/app'], profile: '/home/u/OwlAgent/data/app/browser-profile',
    isExecutable: (f) => files.includes(f), realpath: (f) => f, readHead: () => '\x7fELF', ...over,
  });
}

test('查找顺序：环境变量 → 组件目录 → 随程序带的 → 系统 Chrome / Edge / Brave / Chromium', () => {
  const files = ['/x/mine', '/c/engines/chromium/chrome-linux64/chrome', '/app/vendor/chromium/chrome', '/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/opt/microsoft/msedge/msedge', '/usr/bin/brave-browser', '/usr/bin/chromium'];
  const r = find(files, { env: { PATH: '/usr/bin', OWLAGENT_BROWSER: '/x/mine' } });
  assert.deepEqual(r.targets.map((t) => t.executablePath), ['/x/mine', '/c/engines/chromium/chrome-linux64/chrome', '/app/vendor/chromium/chrome', '/opt/google/chrome/chrome', '/opt/microsoft/msedge/msedge', '/usr/bin/brave-browser', '/usr/bin/chromium'], '同一种浏览器只取第一个');
  assert.match(find([], { env: { PATH: '', OWLAGENT_BROWSER: '/no' } }).skipped[0], /OWLAGENT_BROWSER/);
});

test('macOS：/Applications 与 ~/Applications 都找', () => {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const edge = '/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  const bundled = '/c/engines/chromium/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const r = find([edge, chrome, bundled], { platform: 'darwin', home: '/Users/u' });
  assert.deepEqual(r.targets.map((t) => t.executablePath), [bundled, chrome, edge]);
});

test('snap 版进不了隐藏目录：资料目录在里面就跳过并说明，在主目录普通位置就照用；Ubuntu 的转接脚本也认得出', () => {
  const wrapper = { readHead: (f: string) => (f === '/usr/bin/chromium-browser' ? '#!/bin/sh\nexec /snap/bin/chromium "$@"\n' : '') };
  for (const [files, over] of [[['/snap/bin/chromium'], { realpath: () => '/usr/bin/snap' }], [['/usr/bin/chromium-browser'], wrapper]] as Array<[string[], Partial<BrowserDeps>]>) {
    const hidden = find(files, { ...over, profile: '/home/u/.owlagent/app/browser-profile' });
    assert.equal(hidden.targets.length, 0);
    assert.match(hidden.skipped.join(), /snap/);
    assert.equal(find(files, over).targets.length, 1);
    assert.equal(find(files, { ...over, profile: '/home/U/OwlAgent' }).targets.length, 0, 'Linux 主目录区分大小写');
  }
  assert.match(find(['/var/lib/flatpak/exports/bin/com.google.Chrome']).skipped.join(), /flatpak/);
});

test('沙箱：root 开不了；自带特权小助手就能开；命名空间关了要说出怎么开', () => {
  const base = { uid: 1000, read: () => '', isSetuidRoot: () => false };
  assert.equal(linuxSandboxBlocker('/opt/google/chrome/chrome', base), null);
  assert.match(String(linuxSandboxBlocker('/opt/google/chrome/chrome', { ...base, uid: 0, isSetuidRoot: () => true })), /root/);
  const off = { ...base, read: (f: string) => (f.endsWith('unprivileged_userns_clone') ? '0' : '') };
  assert.match(String(linuxSandboxBlocker('/x/chrome', off)), /用户命名空间/);
  assert.equal(linuxSandboxBlocker('/x/chrome', { ...off, isSetuidRoot: () => true }), null);
  assert.equal(linuxSandboxBlocker('/opt/c/chrome', { ...off, isSetuidRoot: f => f === '/opt/c/chrome-sandbox' }), null);
  const armor = { ...base, read: (f: string) => (f.includes('apparmor') ? '1' : '') };
  assert.match(String(linuxSandboxBlocker('/home/u/c/chrome', armor)), /AppArmor/);
  assert.equal(linuxSandboxBlocker('/opt/google/chrome/chrome', armor), null);
});

test('缺系统库的原始报错转成人话；没有图形会话时不弹真窗口', () => {
  assert.match(explainLaunchError('x\n/c/chrome: error while loading shared libraries: libnss3.so: cannot open'), /libnss3\.so.*apt install/);
  assert.equal(explainLaunchError('boom\nstack'), 'boom');
  assert.equal(canShowWindow('linux', {}), false);
  assert.equal(canShowWindow('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true);
  assert.equal(canShowWindow('darwin', {}), true);
});

/** 在真的临时目录里放一个假 Chromium，只记录启动参数。 */
async function launch(headed: boolean, fail: (o: Options) => string | null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-browser-'));
  const saved = { c: process.env.OWLAGENT_COMPONENTS_DIR, b: process.env.OWLAGENT_BROWSER };
  process.env.OWLAGENT_COMPONENTS_DIR = path.join(root, 'components');
  const exe = path.join(root, 'fake-browser');
  fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
  process.env.OWLAGENT_BROWSER = exe;
  const calls: Options[] = [];
  const api = {
    async launchPersistentContext(_dir: string, o: Options = {}) {
      calls.push(o);
      const why = fail(o);
      if (why) throw new Error(why);
      return {} as BrowserContext;
    },
  };
  try {
    const err = await launchBrowserContext(api, path.join(root, 'p'), headed, { locale: 'zh-CN' }, root, 'darwin').then(() => null, (e: Error) => e);
    return { exe, calls, err };
  } finally {
    for (const [k, v] of [['OWLAGENT_COMPONENTS_DIR', saved.c], ['OWLAGENT_BROWSER', saved.b]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const POSIX = { skip: process.platform === 'win32' ? '执行位只在 macOS / Linux 上有意义' : false };

test('启动：能开沙箱就开着启动；因沙箱失败才关掉重试；别的失败不白试第二遍', POSIX, async () => {
  const good = await launch(false, () => null);
  assert.deepEqual(good.calls, [{ locale: 'zh-CN', executablePath: good.exe, headless: true, chromiumSandbox: true }]);
  const noSandbox = await launch(false, (o) => (o.chromiumSandbox ? 'No usable sandbox!' : null));
  assert.deepEqual(noSandbox.calls.map((c) => c.chromiumSandbox), [true, false]);
  const broken = await launch(false, (o) => (o.executablePath ? 'boom' : null));
  assert.deepEqual(broken.calls.map((c) => [!!c.executablePath, c.chromiumSandbox]).slice(0, 1), [[true, true]]);
  assert.equal(broken.calls.filter((c) => c.executablePath === broken.exe).length, 1);
  const headed = await launch(true, (o) => (o.headless ? null : 'no window'));
  assert.deepEqual(headed.calls.map((c) => c.headless), [false, true], '真窗口开不了就用同一个浏览器无窗口重试');
});

test('全部失败：报错里带原因', POSIX, async () => {
  const { err } = await launch(false, () => 'error while loading shared libraries: libgbm.so.1: cannot open');
  assert.match(String(err?.message), /libgbm\.so\.1/);
});

test('资料目录里上次留下的占用标记：进程不在了才清，还活着的一个不动', POSIX, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'SingletonLock');
  const there = (): boolean => { try { fs.lstatSync(lock); return true; } catch { return false; } };
  fs.symlinkSync(`old-host.local-${process.pid}`, lock);
  clearStaleProfileLock(dir);
  assert.equal(there(), true);
  fs.unlinkSync(lock);
  fs.symlinkSync('old-host.local-99999999', lock);
  clearStaleProfileLock(dir);
  assert.equal(there(), false);
  assert.doesNotThrow(() => clearStaleProfileLock(path.join(dir, '没有')));
});

test('指纹自洽：平台名、显卡串与所在系统是同一个；Windows 与原来逐字相同', () => {
  assert.deepEqual(stealthProfile('win32', 'x64'), { platform: 'Win32', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', onlySoftware: false });
  for (const arch of ['arm64', 'x64']) {
    const mac = stealthProfile('darwin', arch);
    assert.equal(mac.platform, 'MacIntel');
    assert.match(mac.renderer, /Metal/);
    const linux = stealthProfile('linux', arch);
    assert.match(linux.platform, /^Linux /);
    assert.doesNotMatch(linux.renderer, /Direct3D|Metal/);
  }
});

test('往输入框打字前先清空：全选用随系统变的快捷键（macOS 上 Control+A 只会把光标挪到行首）', async () => {
  const pressed: string[] = [];
  const box = { click: async () => undefined, evaluate: async () => '搜索', count: async () => 1, first() { return this; }, filter() { return this; } };
  const m = new BrowserManager(os.tmpdir());
  Object.assign(m, { page: {
    isClosed: () => false,
    getByPlaceholder: () => box, getByRole: () => box,
    keyboard: { press: async (k: string) => { pressed.push(k); }, insertText: async () => undefined },
    waitForTimeout: async () => undefined,
  } });
  await m.typeText('华为', { into: '搜索' });
  assert.deepEqual(pressed, ['ControlOrMeta+A', 'Delete']);
});
