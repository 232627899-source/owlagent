// Mac 窗口里拖动窗口的判断：顶栏空白处能拖，按钮、输入框照常点。从窗口转到浏览器时，直接进要用的面板。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PANEL_PLUGINS } from '../src/panels/registry';
import { dragsWindow, panelFromUrl, tellShell } from '../src/utils/macShell';

/** 模拟一个元素：祖先链上有哪些选择器命中。 */
const el = (...hits: string[]) => ({ closest: (selector: string) => selector.split(',').some((s) => hits.includes(s.trim())) || null });

test('顶栏空白处和标题能拖，按钮、输入框、链接和标了不拖的地方不能', () => {
  assert.equal(dragsWindow(el('[data-drag]')), true);
  for (const hold of ['button', 'input', 'a', 'textarea', 'select', '[role="button"]', '[data-no-drag]']) {
    assert.equal(dragsWindow(el('[data-drag]', hold)), false, hold);
  }
  assert.equal(dragsWindow(el()), false, '正文里按住鼠标是选字，不是拖窗口');
  assert.equal(dragsWindow(null), false);
});

test('在浏览器里不给窗口程序发消息，也不报错', () => {
  assert.doesNotThrow(() => tellShell({ type: 'theme', value: 'auto' }));
  const sent: unknown[] = [];
  const owl = { postMessage: (message: unknown) => { sent.push(message); } };
  Object.defineProperty(globalThis, 'window', { value: { webkit: { messageHandlers: { owl } } }, configurable: true });
  try {
    tellShell({ type: 'browser', path: '/' });
    assert.deepEqual(sent, [], '别的程序的网页里碰巧有同名接口，也不能发');
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

test('网址里写了 open=面板名就打开那个面板，参数只用一次', () => {
  const studio = 'http://127.0.0.1:8787/?open=studio#/'; // 录屏创作里「用浏览器打开来录」给的就是它
  assert.deepEqual(panelFromUrl(studio, PANEL_PLUGINS), { key: 'studio', href: 'http://127.0.0.1:8787/#/' });
  assert.deepEqual(panelFromUrl('http://127.0.0.1:8787/?a=1&open=studio&b=2#/', PANEL_PLUGINS),
    { key: 'studio', href: 'http://127.0.0.1:8787/?a=1&b=2#/' }, '别的参数留着');
  assert.equal(panelFromUrl('http://127.0.0.1:8787/#/', PANEL_PLUGINS), null, '没写就不动网址');
});

test('没有这个面板、或没有权限用，就当没写，参数照样去掉', () => {
  const allowed = PANEL_PLUGINS.filter(p => p.perm !== 'studio');
  assert.deepEqual(panelFromUrl('http://127.0.0.1:8787/?open=studio#/', allowed), { key: '', href: 'http://127.0.0.1:8787/#/' });
  for (const name of ['', 'nothing', 'clearAll', 'act:logout']) {
    assert.deepEqual(panelFromUrl(`http://127.0.0.1:8787/?open=${name}#/`, PANEL_PLUGINS), { key: '', href: 'http://127.0.0.1:8787/#/' }, name);
  }
});
