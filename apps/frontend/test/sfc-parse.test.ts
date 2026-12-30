// 每个 .vue 都要能解析。同一个属性写了两遍、标签没闭合，打包时会直接失败，这里先指出是哪个文件哪一行。
// 顺带核对模板里的弹窗：点取消选文件时不能把弹窗关掉；声明成模态的层都要归弹层指令管。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withModifiers } from 'vue';
import { parse, type CompilerError, type SFCTemplateBlock } from 'vue/compiler-sfc';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function problems(source: string, filename: string): string[] {
  return parse(source, { filename, sourceMap: false }).errors
    .map(error => `${filename}:${(error as CompilerError).loc?.start.line ?? '?'} ${error.message}`);
}

/** 用 check 检查每个组件，收集它报的问题。 */
function inAllComponents(check: (source: string, filename: string) => string[]): string[] {
  const found: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    if (file.endsWith('.vue')) found.push(...check(readFileSync(path.join(SRC, file), 'utf8'), file));
  }
  return found;
}

type Child = NonNullable<SFCTemplateBlock['ast']>['children'][number];
type Tag = Extract<Child, { tag: string }>;
type TagDirective = Extract<Tag['props'][number], { modifiers: unknown }>;
const directivesOf = (el: Tag): TagDirective[] => el.props.filter((p): p is TagDirective => 'modifiers' in p);
/** 模板里的每个元素，连同它的上级（从外到里）。 */
function tagsIn(nodes: readonly Child[], above: readonly Tag[] = []): { el: Tag; above: readonly Tag[] }[] {
  return nodes.flatMap(node => 'tag' in node ? [{ el: node, above }, ...tagsIn(node.children, [...above, node])] : []);
}
const templateTags = (source: string, filename: string) =>
  tagsIn(parse(source, { filename, sourceMap: false }).descriptor.template?.ast?.children ?? []);

/** 按模板上写的修饰符触发一次 cancel：关闭函数有没有执行，浏览器的默认动作有没有被拦下。 */
function fireCancel(modifiers: string[], from: '弹窗自己' | '里面的文件选择框'): string {
  const dialog = {};
  const done: string[] = [];
  const handler = withModifiers((_: Event) => { done.push('关闭'); }, modifiers as Parameters<typeof withModifiers>[1]);
  handler({ currentTarget: dialog, target: from === '弹窗自己' ? dialog : {}, preventDefault: () => { done.push('拦下'); }, stopPropagation() {} } as unknown as Event);
  return done.join();
}
/** 用户没选文件就关掉选择框时，input 会触发 cancel，而且会冒泡到弹窗上。弹窗只该理会自己的那一次。 */
function dialogProblems(source: string, filename: string): string[] {
  return templateTags(source, filename).filter(({ el }) => el.tag === 'dialog').flatMap(({ el }) => {
    const cancel = directivesOf(el).find(d => d.name === 'on' && d.arg && 'content' in d.arg && d.arg.content === 'cancel');
    const modifiers = cancel?.modifiers.map(m => m.content) ?? [];
    const fine = cancel && fireCancel(modifiers, '弹窗自己') === '拦下,关闭' && fireCancel(modifiers, '里面的文件选择框') === '';
    return fine ? [] : [`${filename}:${el.loc.start.line} <dialog> 要写 @cancel.self.prevent`];
  });
}
/** 只写 @cancel 拦不住连按两次 Esc：浏览器会直接关掉弹窗，里面没保存的内容就看不见了。要交给 useNativeDialog 开关。 */
function openProblems(source: string, filename: string): string[] {
  if (!templateTags(source, filename).some(({ el }) => el.tag === 'dialog')) return [];
  const script = parse(source, { filename, sourceMap: false }).descriptor.scriptSetup?.content ?? '';
  return script.includes('useNativeDialog(') && !script.includes('.showModal(') ? [] : [`${filename} 的 <dialog> 要用 useNativeDialog 打开`];
}
/** 没挂指令的模态层不在弹窗栈里：按一次 Esc 会连下面那层一起关掉，Tab 也会跑到背后的页面。 */
function layerProblems(source: string, filename: string): string[] {
  const managed = (el: Tag) => el.tag === 'dialog' || directivesOf(el).some(d => ['backdrop-close', 'focus-layer'].includes(d.name));
  return templateTags(source, filename)
    .filter(({ el, above }) => el.props.some(p => p.name === 'aria-modal') && ![el, ...above].some(managed))
    .map(({ el }) => `${filename}:${el.loc.start.line} 模态层要挂 v-backdrop-close 或 v-focus-layer`);
}

test('所有组件都能解析', () => {
  assert.deepEqual(inAllComponents(problems), []);
});

test('在弹窗里选文件时点取消，不会把弹窗关掉；弹窗自己的 Esc 照常处理，连按两次也关不掉', () => {
  assert.deepEqual(inAllComponents((source, file) => [...dialogProblems(source, file), ...openProblems(source, file)]), []);
});

test('声明成模态的层都挂了弹层指令', () => {
  assert.deepEqual(inAllComponents(layerProblems), []);
});

test('夹具：少写 .self、顺序写反、没接 cancel 都会被指出来', () => {
  const dialog = (attrs: string) => dialogProblems(`<template>\n  <dialog ${attrs}><input type="file" /></dialog>\n</template>`, '样例.vue');
  for (const attrs of ['@cancel.prevent="close"', '@cancel.prevent.self="close"', '@cancel.self="close"', '']) {
    assert.deepEqual(dialog(attrs), ['样例.vue:2 <dialog> 要写 @cancel.self.prevent'], attrs);
  }
  assert.deepEqual(dialog('@cancel.self.prevent="close"'), []);
});

test('夹具：自己调 showModal 的原生弹窗会被指出来', () => {
  const open = (script: string) => openProblems(`<script setup>\n${script}\n</script>\n<template><dialog /></template>`, '样例.vue');
  assert.deepEqual(open('onMounted(() => dialog.value.showModal());'), ['样例.vue 的 <dialog> 要用 useNativeDialog 打开']);
  assert.deepEqual(open('const { show } = useNativeDialog(dialog, close);\nonMounted(show);'), []);
  assert.deepEqual(openProblems('<template><div /></template>', '样例.vue'), []);
});

test('夹具：没挂指令的模态层会被指出来，挂在自己或外层上都算', () => {
  const layer = (mask: string, card: string) => layerProblems(`<template>\n  <div ${mask}><div role="dialog" ${card}>内容</div></div>\n</template>`, '样例.vue');
  assert.equal(layer('@click.self="close"', 'aria-modal="true"').length, 1);
  assert.deepEqual(layer('v-backdrop-close="close"', 'aria-modal="true"'), []);
  assert.deepEqual(layer('', 'aria-modal="true" v-focus-layer="close"'), []);
  assert.deepEqual(layer('', ''), []);
});

test('夹具：写重的属性会被指出来', () => {
  const twice = problems('<template>\n  <button :aria-expanded="a" :title="b"\n    :aria-expanded="a" />\n</template>', '样例.vue');
  assert.equal(twice.length, 1);
  assert.match(twice[0], /^样例\.vue:3 .*[Dd]uplicate attribute/);
});
