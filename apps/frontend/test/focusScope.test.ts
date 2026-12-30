// 弹层焦点规则的纯判定：Tab 在弹层里首尾相接，中间的移动交给浏览器。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { returnFocus, tabTarget } from '../src/utils/focusScope';

test('Tab 走到最后一项回到第一项，Shift+Tab 反过来', () => {
  const items = ['关闭', '搜索', '保存'];
  assert.equal(tabTarget(items, '保存', false), '关闭');
  assert.equal(tabTarget(items, '关闭', true), '保存');
  assert.equal(tabTarget(items, '搜索', false), null);
  assert.equal(tabTarget(items, '搜索', true), null);
});

test('焦点不在任何一项上时进到首项或末项，只有一项时留在原处', () => {
  assert.equal(tabTarget(['关闭', '保存'], null, false), '关闭');
  assert.equal(tabTarget(['关闭', '保存'], '背后的输入框', true), '保存');
  assert.equal(tabTarget(['关闭'], '关闭', false), '关闭');
  assert.equal(tabTarget([], null, false), null);
});

test('关闭后归还焦点：原控件已卸载或别处接管了焦点就不动', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const body = {};
  const page = { body, activeElement: body as object | null };
  Object.defineProperty(globalThis, 'document', { value: page, configurable: true });
  let focused = 0;
  const opener = (isConnected: boolean) => ({ isConnected, focus: () => { focused++; } }) as unknown as HTMLElement;
  try {
    returnFocus(opener(true));
    assert.equal(focused, 1);
    returnFocus(opener(false));
    returnFocus(null);
    assert.equal(focused, 1);
    page.activeElement = { 输入框: true };
    returnFocus(opener(true));
    assert.equal(focused, 1);
  } finally {
    if (before) Object.defineProperty(globalThis, 'document', before);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
