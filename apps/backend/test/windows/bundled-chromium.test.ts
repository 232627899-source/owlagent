import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserContext, chromium } from 'playwright';
import { BrowserManager, launchBrowserContext } from '../../src/browser/manager.js';

type Options = NonNullable<Parameters<typeof chromium.launchPersistentContext>[1]>;

function setup(t: TestContext, fail = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '浏览器 便携 & '));
  const browser = path.join(root, 'vendor', 'chromium', 'chrome.exe');
  const profile = path.join(root, 'data', 'browser-profile');
  const calls: Options[] = [];
  const context = {} as BrowserContext;
  const api = {
    async launchPersistentContext(dir: string, options: Options = {}) {
      assert.equal(dir, profile);
      assert.equal(options.locale, 'zh-CN');
      calls.push(options);
      if (calls.length <= fail) throw new Error('模拟当前浏览器不可用');
      return context;
    },
  };
  // 平台写明 win32：这份用例钉的是 Windows 的查找顺序，在哪台机器上跑都是同样的断言（macOS / Linux 的见 unit/platform-browsers.test.ts）
  const run = (headed: boolean) => launchBrowserContext(api, profile, headed, { locale: 'zh-CN' }, root, 'win32');
  fs.mkdirSync(path.dirname(browser), { recursive: true });
  fs.writeFileSync(browser, '');
  t.after(() => {
    fs.rmSync(browser, { force: true });
    fs.rmdirSync(path.dirname(browser));
    fs.rmdirSync(path.join(root, 'vendor'));
    fs.rmdirSync(root);
  });
  return { browser, run, calls, context };
}

test('便携浏览器在真窗口与无窗口下都先用安装目录，不查系统 Edge 或缓存', async t => {
  const f = setup(t);
  for (const headed of [false, true]) {
    assert.equal(await f.run(headed), f.context);
    assert.deepEqual(f.calls.at(-1), { locale: 'zh-CN', executablePath: f.browser, headless: !headed });
  }
  assert.equal(f.calls.length, 2);
});

test('云服务器没有桌面时优先用同一内核无窗口重试', async t => {
  const f = setup(t, 1);
  await f.run(true);
  assert.deepEqual(f.calls.map(c => [c.executablePath, c.headless]), [[f.browser, false], [f.browser, true]]);
});

test('旧版安装没有内置浏览器时，依次试系统 Edge、系统 Chrome、本机缓存，各一次无窗口', async t => {
  for (const [fail, tried] of [[0, 1], [1, 2], [2, 3]]) {
    const f = setup(t, fail);
    fs.unlinkSync(f.browser);
    await f.run(false);
    assert.deepEqual(f.calls, [
      { locale: 'zh-CN', channel: 'msedge', headless: true },
      { locale: 'zh-CN', channel: 'chrome', headless: true },
      { locale: 'zh-CN', headless: true },
    ].slice(0, tried), '有 Edge 的电脑照旧用 Edge');
  }
});

test('浏览器损坏且回退全部失败时，提供安装目录检查提示，也说装一个浏览器就行', async t => {
  const f = setup(t, 99);
  await assert.rejects(f.run(false), /完整解压.*安装 Microsoft Edge、Google Chrome 其中一个/);
  assert.equal(f.calls.length, 4);
});

test('网页脚本无论成功还是立即报错，都回收等待计时器', async t => {
  const m = new BrowserManager(os.tmpdir());
  Object.assign(m, { page: {
    isClosed: () => false,
    evaluate: async (code: string) => {
      if (code === 'fail') throw new Error('test rejection');
      return 'ok';
    },
  } });
  const start = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  assert.equal((await m.evalJs('ok', 45678)).ok, true);
  assert.equal((await m.evalJs('fail', 45678)).ok, false);
  const timers = start.mock.calls.filter(c => c.arguments[1] === 45678);
  assert.equal(timers.length, 2);
  for (const timer of timers) assert.ok(cancel.mock.calls.some(c => c.arguments[0] === timer.result));
});

test('可选组件中的 Chromium 优先于传统 vendor，损坏时仍能回退旧版', async t => {
  for (const fail of [0, 1]) {
    const f = setup(t, fail);
    const dir = path.dirname(path.dirname(path.dirname(f.browser)));
    const engines = path.join(dir, '本地多模态/engines/chromium');
    const modular = path.join(engines, 'chrome.exe');
    fs.mkdirSync(engines, { recursive: true });
    fs.writeFileSync(modular, 'test');
    try {
      assert.equal(await f.run(false), f.context);
      assert.deepEqual(f.calls.map(call => call.executablePath), fail ? [modular, f.browser] : [modular]);
    } finally {
      fs.unlinkSync(modular);
      fs.rmdirSync(engines);
      fs.rmdirSync(path.dirname(engines));
      fs.rmdirSync(path.dirname(path.dirname(engines)));
    }
  }
});
