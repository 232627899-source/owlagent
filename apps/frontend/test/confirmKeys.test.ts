// 确认卡片键盘判定（2026-09-15 优化盘点）：焦点在卡片里的按钮上 → 交给原生激活（Tab 到「取消」按回车就是取消）；
//   其余回车照旧＝确认（快捷键一点没少），Esc＝取消。老写法回车一律确认——焦点停在「取消」上也会执行不可逆动作。
import { test } from 'node:test';
import assert from 'node:assert';
import { confirmKeyAction, CARD_INTERACTIVE } from '../src/utils/confirmKeys';

/** 卡片桩：contains 只认登记进来的节点。 */
function mkCard(...inside: unknown[]) {
  const set = new Set<unknown>(inside);
  return { contains: (n: unknown) => set.has(n) };
}
/** 可操作元素桩（按钮/输入框）：closest 命中可操作选择器。 */
const mkInteractive = () => ({ closest: (sel: string) => (sel === CARD_INTERACTIVE ? {} : null) });
/** 不可操作元素桩（标题/说明文字）：closest 什么都找不到。 */
const mkPlain = () => ({ closest: () => null });

test('焦点在卡片里的「取消」按钮上按回车 → 交给按钮自己（绝不再当确认）', () => {
  const cancelBtn = mkInteractive();
  assert.equal(confirmKeyAction('Enter', cancelBtn, mkCard(cancelBtn)), 'native');
});

test('焦点在卡片里的「确认」按钮上按回车 → 同样交给按钮自己（原生点击＝确认，结果与从前一致）', () => {
  const okBtn = mkInteractive();
  assert.equal(confirmKeyAction('Enter', okBtn, mkCard(okBtn)), 'native');
});

test('回车即确认的快捷键照旧：焦点在卡片里的文字上、页面空白处、或卡片背后的输入框里', () => {
  const title = mkPlain();
  assert.equal(confirmKeyAction('Enter', title, mkCard(title)), 'confirm', '卡片里不可操作的元素 → 确认');
  assert.equal(confirmKeyAction('Enter', null, mkCard()), 'confirm', '没有焦点元素 → 确认');
  const chatBox = mkInteractive(); // 卡片背后的输入框：不在卡片里 → 仍是确认（且拦住回车，免得把消息发出去）
  assert.equal(confirmKeyAction('Enter', chatBox, mkCard()), 'confirm');
  assert.equal(confirmKeyAction('Enter', mkInteractive(), null), 'confirm', '卡片还没挂好 → 退回老口径');
});

test('Esc 永远是取消；其它键不管', () => {
  const btn = mkInteractive();
  assert.equal(confirmKeyAction('Escape', btn, mkCard(btn)), 'cancel');
  assert.equal(confirmKeyAction('Escape', null, null), 'cancel');
  assert.equal(confirmKeyAction('Tab', btn, mkCard(btn)), 'none');
  assert.equal(confirmKeyAction('a', null, mkCard()), 'none');
});
