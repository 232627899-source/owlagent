// Windows 的「对比度主题」会抹掉网页自己写的底色和阴影。开关、弹层的边线、键盘停在哪一行，平时全靠这两样画，
// 所以每一处都要另外补边框、系统色或轮廓。这里逐条查样式源码，新写的漏了会报出来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hotkeyLabel } from '../src/utils/platform';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const read = (file: string): string => readFileSync(path.join(SRC, file), 'utf8');
const FILES = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/')).filter(file => /\.(vue|css|ts)$/.test(file));

interface Rule { file: string; forced: boolean; selectors: string[]; body: string }

/** 按最外层的逗号拆开，:is(a, b) 里面的不动。 */
function splitTop(text: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const c of text) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && !depth) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts.map(part => part.trim().replace(/\s+/g, ' ')).filter(Boolean);
}
function rulesOf(file: string, source: string): Rule[] {
  const css = file.endsWith('.vue') ? [...source.matchAll(/^<style[^>]*>([\s\S]*?)<\/style>/gm)].map(m => m[1]).join('\n') : source;
  const rules: Rule[] = [];
  const heads: string[] = [];
  let text = '';
  for (const c of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (c === '{') { heads.push(text.trim()); text = ''; }
    else if (c === '}') {
      const head = heads.pop() ?? '';
      if (head && !head.startsWith('@')) rules.push({ file, forced: heads.some(h => /forced-colors:\s*active/.test(h)), selectors: splitTop(head), body: text });
      text = '';
    } else text += c;
  }
  return rules;
}
const value = (rule: Rule, prop: string): string => new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(rule.body)?.[1].trim() ?? '';
const styles = (file: string): Rule[] => rulesOf(file, read(file));
const RULES = FILES.filter(file => !file.endsWith('.ts')).flatMap(styles);
const forcedHas = (rules: Rule[], selector: string, prop: string, want: string): boolean =>
  rules.some(rule => rule.forced && rule.selectors.some(s => s.replace('[type=checkbox]', '') === selector) && value(rule, prop) === want);

/** 开着时用 --switch-on 上色的都是开关：勾选框做的要换回系统样子，用元素画的要有边框和系统色。 */
function switchProblems(rules: Rule[]): string[] {
  const forced = rules.filter(rule => rule.forced);
  return rules.filter(rule => !rule.forced && value(rule, 'background') === 'var(--switch-on)').flatMap(rule => rule.selectors.filter(on => {
    if (on.endsWith('input:checked')) {
      const box = on.replace(/:checked$/, '');
      return !(forcedHas(rules, box, 'appearance', 'auto') && forcedHas(rules, box + '::before', 'content', 'none'));
    }
    return !(forcedHas(rules, on, 'background', 'Highlight') && forced.some(r => value(r, 'border') === '1px solid ButtonText')
      && forced.some(r => value(r, 'background') === 'ButtonText'));
  }).map(on => `${rule.file} ${on}`));
}

test('高对比度模式下，每个开关都看得见，也看得出开没开', () => {
  const files = [...new Set(RULES.filter(rule => value(rule, 'background') === 'var(--switch-on)').map(rule => rule.file))];
  assert.ok(files.length >= 12, `只找到 ${files.length} 个带开关的文件，多半是没认出来`);
  assert.deepEqual(files.flatMap(file => switchProblems(RULES.filter(rule => rule.file === file))), []);
});

test('工作区菜单：停在开着的那一行时，开关的颜色也换成系统色', () => {
  const rules = styles('components/chat/WorkspaceMenu.vue');
  const on = rules.filter(rule => !rule.forced && value(rule, 'background')).flatMap(rule => rule.selectors)
    .filter(s => s.includes('[aria-pressed=true]') && /\.switch(::after)?$/.test(s));
  assert.equal(on.length, 3);
  for (const s of on) assert.ok(forcedHas(rules, s, 'background', s.endsWith('::after') ? 'ButtonText' : 'Highlight'), s);
});

/** 选择器最后落在哪个元素上。 */
const target = (selector: string): string => selector.split(/[\s>+~]+/).pop() ?? '';
/** 边线画在阴影里的弹层，有没有在 surfaces.css 登记过。 */
function edgeProblems(rules: Rule[], listed: string[]): string[] {
  return rules.filter(rule => !rule.forced && /var\(--(menu|ui)-shadow\)/.test(value(rule, 'box-shadow'))).flatMap(rule => rule.selectors
    .filter(s => !listed.some(one => target(one) === target(s) || target(one).startsWith(target(s) + '.')))
    .map(s => `${rule.file} ${s}`));
}
const edge = RULES.find(rule => rule.file === 'styles/surfaces.css' && rule.forced && value(rule, 'border') === '1px solid CanvasText');
const listed = splitTop(/^:root :is\((.*)\)$/.exec(edge?.selectors[0] ?? '')?.[1] ?? '');

test('高对比度模式下，弹窗、菜单和提示条都有边线', () => {
  // 贴边的两个抽屉自己有一条边线，不用登记。
  const own: Record<string, string> = { 'components/ConversationSidebar.vue .cs-panel.drawer': 'border-right', 'components/chat/WorkbenchDock.vue .wb-panel': 'border-left' };
  for (const [name, side] of Object.entries(own)) {
    const [file, selector] = name.split(' ');
    assert.ok(styles(file).some(rule => rule.selectors.includes(selector.replace('.drawer', '')) && value(rule, side).startsWith('1px solid')), name);
  }
  assert.deepEqual(edgeProblems(RULES, listed).filter(name => !(name in own)), []);
  // 组件里的 border: 0 带着作用域标记，相当于两级。名单里要有写了两级的，加上 :root 才压得过。
  assert.ok(listed.some(one => (one.match(/[.[]/g) ?? []).length >= 2));
});

test('高对比度模式下，看得出键盘停在哪一行', () => {
  const lost = RULES.filter(rule => /^(none|0)$/.test(value(rule, 'outline'))).flatMap(rule => rule.selectors.filter(s => s.includes(':focus-visible')).map(s => `${rule.file} ${s}`));
  assert.deepEqual(lost, [], '底色会被抹掉，outline 不能关，写成 2px solid transparent');
  // 焦点留在输入框里、只用底色标出当前行的列表。
  for (const [file, selector] of [
    ['components/models/ModelSelect.vue', '.model-option.current'],
    ['components/chat/ChatComposer.vue', '.assist-item.active'],
    ['components/chat/ModelCatalog.vue', '.mc-row.kb'],
    ['styles/navigation-dialog.css', '.category[aria-current]'],
  ]) assert.ok(styles(file).some(rule => rule.selectors.includes(selector) && value(rule, 'outline') === '2px solid transparent'), selector);
});

test('夹具：漏写的开关、弹层都会被报出来', () => {
  const box = '.a input:checked { background: var(--switch-on); }';
  const drawn = '.b.on { background: var(--switch-on); }';
  const forced = (css: string) => `@media (forced-colors: active) { ${css} }`;
  assert.deepEqual(switchProblems(rulesOf('x.css', box + drawn)), ['x.css .a input:checked', 'x.css .b.on']);
  assert.deepEqual(switchProblems(rulesOf('x.css', box + forced('.a input { appearance: auto; }'))), ['x.css .a input:checked'], '圆钮还留着');
  assert.deepEqual(switchProblems(rulesOf('x.css', box + drawn + forced('.a input { appearance: auto; } .a input::before { content: none; }'
    + '.b { border: 1px solid ButtonText; } .b.on { background: Highlight; } .b i { background: ButtonText; }'))), []);
  assert.deepEqual(edgeProblems(rulesOf('x.css', '.new-pop, .menu-surface { box-shadow: var(--menu-shadow); }'), listed), ['x.css .new-pop']);
});

test('快捷键提示不写成「Ctrl/⌘」，由 hotkeyLabel 按系统给出', () => {
  assert.deepEqual(['Mod', 'Mod+Z', 'Mod+Shift+Z'].map(keys => hotkeyLabel(keys, false)), ['Ctrl', 'Ctrl+Z', 'Ctrl+Shift+Z']);
  assert.deepEqual(['Mod', 'Mod+Z', 'Mod+Shift+Z'].map(keys => hotkeyLabel(keys, true)), ['⌘', '⌘Z', '⇧⌘Z']);
  const both = FILES.flatMap(file => read(file).replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/.*/g, '').split('\n')
    .filter(line => /Ctrl\s*[/／（(]\s*(Mac\s*)?⌘|⌘\s*[/／]\s*Ctrl/.test(line)).map(line => `${file} ${line.trim()}`));
  assert.deepEqual(both, []);
});

test('剪辑器让人去配模型时，指的是真有的入口', () => {
  assert.match(read('components/chat/WorkspaceMenu.vue'), /<\/span>模型配置\s*</);
  for (const file of FILES.filter(name => name === 'components/StudioEditor.vue' || name.startsWith('components/studio/'))) {
    assert.doesNotMatch(read(file), /左上角「模型/, `${file}：剪辑器左上角是退出按钮`);
  }
  assert.equal(read('components/StudioEditor.vue').match(/先退出剪辑器，在左下角的「模型配置」里/g)?.length, 2);
});

test('三个聊天页的滚动条两侧留一样宽，消息列和输入框对齐', () => {
  for (const [file, selector] of [['components/chat/ChatThread.vue', '.thread'], ['components/GroupChatRoom.vue', '.gr-body'], ['components/ChannelRecordsView.vue', '.cr-body']]) {
    const rules = styles(file).filter(rule => rule.selectors.includes(selector));
    assert.ok(rules.some(rule => value(rule, 'scrollbar-gutter') === 'stable both-edges'), selector);
    assert.ok(rules.every(rule => !value(rule, 'scrollbar-width')), `${selector} 写了 scrollbar-width，Edge 的滑块会变粗`);
  }
});

test('高对比度模式下，看得出选中了哪个页签；颜色本身就是内容的照原样显示', () => {
  const forced = styles('styles/surfaces.css').filter(rule => rule.forced);
  const chosen = forced.find(rule => value(rule, 'outline') === '2px solid Highlight')?.selectors[0] ?? '';
  for (const part of ['[role="tab"]', '[aria-selected="true"]', '[aria-pressed="true"]', '[aria-checked="true"]', ':focus-visible']) assert.ok(chosen.includes(part), part);
  const kept = forced.find(rule => value(rule, 'forced-color-adjust') === 'none')?.selectors[0] ?? '';
  for (const part of ['.sample', '.se-subtitle', '.dp-page']) assert.ok(kept.includes(part), part);
});
