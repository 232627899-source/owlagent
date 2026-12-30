// 离线回归测试：utils/rpaRecView.ts（2026-09-10 从 RpaPanel.vue 拆出的「把一条动作讲成人话」）——
// 录制预览行的图标/目标文字/窗口名/对比徽标，以及操作说明手册的三段文本（步骤卡→一行、录制事件→一行、
// 若干行→Markdown 全文）。真调函数看返回值：目标文字的四级回退一级都不许少、打字类必须带那句「先点一下输入框」。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import {
  recIcon, recTargetText, recTargetWindow, recCmpBadgeText,
  cardToManualRow, recEventToManualRow, buildManualMarkdown, clickVerb, withLabel, recNoteOf, recSecretTag,
} from '../src/utils/rpaRecView';

test('事件图标：四类各有其形，认不出的用中性圆点', () => {
  assert.equal(recIcon('click'), '🖱');
  assert.equal(recIcon('input'), '⌨');
  assert.equal(recIcon('hotkey'), '↵');
  assert.equal(recIcon('navigate'), '⇥');
  assert.equal(recIcon('未来新类型'), '•');
  assert.equal(recIcon(undefined), '•');
});

test('目标文字：字符串型 target 按 target→value→window 回退', () => {
  assert.equal(recTargetText({ target: '登录按钮' }), '登录按钮');
  assert.equal(recTargetText({ target: '', value: '张三' }), '张三');
  assert.equal(recTargetText({ target: '', value: '', window: '记事本' }), '记事本');
  assert.equal(recTargetText({}), '');
});

test('目标文字：对象型 target 按 label→value→target.window→window 回退', () => {
  assert.equal(recTargetText({ target: { label: '发送' } }), '发送');
  assert.equal(recTargetText({ target: {}, value: '打的字' }), '打的字');
  assert.equal(recTargetText({ target: { window: '窗口A' }, window: '窗口B' }), '窗口A');
  assert.equal(recTargetText({ target: {}, window: '窗口B' }), '窗口B');
});

test('窗口名：只有对象型 target 才带；字符串型一律空', () => {
  assert.equal(recTargetWindow({ target: { window: '记事本' } }), '记事本');
  assert.equal(recTargetWindow({ target: '按钮', window: '记事本' }), '');
  assert.equal(recTargetWindow({}), '');
});

test('对比徽标：五档各有一句人话，认不出的归「动作对不上」', () => {
  assert.equal(recCmpBadgeText('stable'), '稳定');
  assert.match(recCmpBadgeText('taken'), /更稳/);
  assert.match(recCmpBadgeText('both-abs'), /AI 认元素/);
  assert.equal(recCmpBadgeText('diff'), '两版定位不同');
  assert.equal(recCmpBadgeText('mismatch'), '动作对不上');
});

test('步骤卡→手册一行：定位器即「在哪做」，没定位就明说按上一步的现场', () => {
  const row = cardToManualRow({
    kind: 'browser.click', label: '点击元素', risk: 'low',
    values: { 'locator.label': '提交', text: '你好' },
  });
  assert.equal(row.where, '提交');
  assert.match(row.what, /^点击元素（/);
  assert.equal(row.note, '按常规执行即可');
  const bare = cardToManualRow({ kind: 'x', label: 'X', risk: 'low', values: {} });
  assert.equal(bare.where, '（无特定位置，按上一步的现场）');
  assert.equal(bare.what, 'X', '一个参数都没有就不带括号');
});

test('步骤卡→手册一行：原定位器打底（表单没覆盖也能说出在哪做）、最多摘 3 个参数', () => {
  const row = cardToManualRow({
    kind: 'x', label: 'X', risk: 'low',
    values: { a: '1', b: '2', c: '3', d: '4' },
    origLocator: { label: '老定位' },
  });
  assert.equal(row.where, '老定位');
  assert.equal(row.what.split('；').length, 3, '最多摘 3 个参数');
});

test('步骤卡→手册一行：高危/禁用/两种暂停/子流程五条注记都点名，且禁用键不进参数摘要', () => {
  const row = cardToManualRow({ kind: 'approval.request', label: '人工审批', risk: 'high', values: { __disabled: 'true', reason: '确认' } });
  assert.match(row.note, /高危操作/);
  assert.match(row.note, /禁用状态/);
  assert.match(row.note, /等人审批后才继续/);
  assert.ok(!row.what.includes('__disabled'), '内部禁用键绝不进给人看的说明');
  assert.match(cardToManualRow({ kind: 'input.request', label: '补输入', risk: 'low', values: {} }).note, /等补输入后才继续/);
  assert.match(cardToManualRow({ kind: 'subprocess.call', label: '调子流程', risk: 'low', values: {} }).note, /另一个子流程/);
  assert.match(cardToManualRow({ kind: 'x', label: 'X', risk: 'irreversible', values: {} }).note, /高危操作/);
});

test('录制事件→手册一行：四类各有句式，打字类必须提醒先点输入框', () => {
  assert.equal(recEventToManualRow({ type: 'click', target: '登录' }).what, '点击「登录」');
  const typed = recEventToManualRow({ type: 'input', value: '张三', window: '记事本' });
  assert.equal(typed.what, '输入文字：张三');
  assert.equal(typed.where, '记事本');
  assert.match(typed.note, /先点一下目标输入框再打字/);
  assert.equal(recEventToManualRow({ type: 'hotkey', value: 'Enter' }).what, '按键：Enter');
  assert.equal(recEventToManualRow({ type: 'navigate', target: '首页' }).what, '切换到页面：首页');
  const unknown = recEventToManualRow({ type: 'scroll' });
  assert.equal(unknown.what, 'scroll', '认不出的类型如实回显，不编造');
  assert.equal(unknown.where, '（当前窗口）');
});

test('手册 Markdown：标题/免责一句/步数/逐步三行齐全，没有变量行就不硬插', () => {
  const md = buildManualMarkdown('发周报', [
    { what: '打开网页', where: '浏览器', note: '按常规执行即可' },
    { what: '点击提交', where: '提交按钮', note: '高危操作——执行前看清目标' },
  ], '需要先准备：账号（登录用）。');
  const lines = md.split('\n');
  assert.equal(lines[0], '# 发周报·操作说明');
  assert.match(md, /它不是给机器执行的流程文件/);
  assert.match(md, /需要先准备：账号（登录用）。/);
  assert.match(md, /共 2 步。/);
  assert.match(md, /## 第 1 步·打开网页/);
  assert.match(md, /- 在哪做：提交按钮/);
  assert.match(md, /- 注意什么：高危操作/);
  const noVars = buildManualMarkdown('X', [], '');
  assert.ok(!noVars.includes('需要先准备'), '没有变量行就不该凭空多一行');
  assert.match(noVars, /共 0 步。/);
});

test('AI 认元素：只换名字，坐标、按键、窗口都留着（丢了坐标，回放时名字找不到就没得点）', () => {
  const t = { label: '旧名', x: 390, y: 306, window: '设置', button: 'right' };
  assert.deepEqual(withLabel(t, '确定'), { ...t, label: '确定' });
  assert.equal(t.label, '旧名', '不改入参');
  assert.deepEqual(withLabel('#login', '登录'), { label: '登录' });
  assert.deepEqual(withLabel(undefined, '登录'), { label: '登录' });
});

test('右键、中键不能说成普通点击', () => {
  assert.equal(clickVerb({ type: 'click', target: { button: 'right' } }), '右键点击');
  assert.equal(clickVerb({ type: 'click', target: { button: 'middle' } }), '中键点击');
  assert.equal(clickVerb({ type: 'click', target: '#a' }), '点击');
  assert.match(recEventToManualRow({ type: 'click', target: { label: '文件', button: 'right' } }).what, /^右键点击/);
});

test('按密码处理的标签：没看清是不是密码框的单独说明，不说成就是密码；看清了的照旧', () => {
  const sure = recSecretTag({ type: 'input', value: '***', secret: true, secret_len: 6 });
  assert.deepEqual([sure?.text, sure?.unsure], ['🔒 密码·未落盘·6 位', false]);
  assert.match(sure?.title ?? '', /这一步打的是密码/);
  const unsure = recSecretTag({ type: 'input', value: '***', secret: true, secret_len: 6, unsure: true });
  assert.deepEqual([unsure?.text, unsure?.unsure], ['🔒 没看清是不是密码框，按密码处理·6 位', true]);
  assert.match(unsure?.title ?? '', /没有落盘.*是密码的话.*填参卡.*不是的话.*改成要打的字/);
  assert.doesNotMatch(unsure?.title ?? '', /这一步打的是密码/);
  assert.equal(recSecretTag({ type: 'input', secret: true, unsure: true })?.text, '🔒 没看清是不是密码框，按密码处理', '不知道几位就不写');
  assert.equal(recSecretTag({ type: 'input', value: '张三' }), null);
  assert.equal(recSecretTag({ type: 'click', secret: true }), null);
  const page = readFileSync(new URL('../src/components/rpa/RpaOverlays.vue', import.meta.url), 'utf8');
  assert.match(page, /v-if="recSecretTag\(ev\)"[^\n]*recSecretTag\(ev\)\?\.text/, '预览要用这个标签');
  assert.doesNotMatch(page, /ev\.secret\b/, '页面上不许另写一份说法');
});

test('预览顶上的说明：录不到的只说原因；去掉过停止那一下、有截图没显示的都要说；没什么可说就空着', () => {
  const shown = { type: 'click', shot: 'a.png', shot_url: 'data:' };
  const bare = { type: 'click', shot: 'b.png' };
  assert.equal(recNoteOf({ preview: [shown, { type: 'input' }] }), '');
  assert.equal(recNoteOf({ preview: [], error: '没有权限', stopClickRemoved: true }), '没有权限');
  assert.match(recNoteOf({ preview: [shown, bare, bare], stopClickRemoved: true }), /去掉.*停止.*2 个动作的截图没有显示.*不影响生成/);
});
