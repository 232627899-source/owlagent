import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPinia, setActivePinia } from 'pinia';
import { pickReduceMotion, useAppStore } from '../src/stores/app';

test('低线程数设备默认减少动效，未知线程数保持原有默认值', () => {
  for (const threads of [1, 2, 4]) assert.equal(pickReduceMotion(null, false, threads), true);
  for (const threads of [undefined, 0, 5, 8]) assert.equal(pickReduceMotion(null, false, threads), false);
  assert.equal(pickReduceMotion(null, true, 8), true);
});

test('动效偏好保留用户选择', () => {
  assert.equal(pickReduceMotion('0', false, 4), false);
  assert.equal(pickReduceMotion('1', false, 8), true);
});

function openApp(saved: string | null, threads: number) {
  const store = new Map<string, string>();
  if (saved !== null) store.set('owlagent.reduceMotion', saved);
  Object.defineProperty(globalThis, 'localStorage', {
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: threads }, configurable: true });
  setActivePinia(createPinia());
  return useAppStore();
}

test('4 线程的电脑没做过选择：只停装饰动画，不当成用户选了「减少」', () => {
  const app = openApp(null, 4);
  assert.deepEqual([app.reduceMotion, app.reduceMotionChosen], [true, false]);
  app.setReduceMotion(true);
  assert.deepEqual([app.reduceMotion, app.reduceMotionChosen], [true, true]);
  app.setReduceMotion(false);
  assert.deepEqual([app.reduceMotion, app.reduceMotionChosen], [false, false]);
});

test('用户选过的，下次打开照旧', () => {
  assert.equal(openApp('1', 8).reduceMotionChosen, true);
  assert.equal(openApp('0', 4).reduceMotionChosen, false);
});

// 减少动效时可以停住的循环动画。表示「还在进行」的不能放进来，要登记到 theme.css 的 busy-fade 那一条。
const MAY_STOP = [
  '.arcs', '.inner', '.beacon', // 首页的轨道
  '.bubble.ai.gen-pulse', // 生成中气泡的描边，气泡里另有圆点和字数
  '.cdnum', // 开录倒数，数字自己在变
  '.se-ov-glass', '.se-ov-glass-vp', // 剪辑器画面里的成片效果，本来就照常播放
];
/** 去掉伪元素和 :not()，只留用来比对的部分。 */
const plain = (selector: string): string => ' ' + selector.replace(/::(before|after)|:not\([^)]*\)/g, '').trim().replace(/\s+/g, ' ');

/** 样式里会一直循环、减少动效时又会停死的选择器。 */
function frozenLoops(styles: string[]): string[] {
  const rules = styles.flatMap(css => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)])
    .map(([, selector, body]) => ({ selector: selector.trim(), body }))
    .filter(rule => /animation:[^;]*\binfinite\b/.test(rule.body));
  const kept = [...MAY_STOP];
  const loops: string[] = [];
  for (const { selector } of rules) {
    const busy = /^html\[data-motion='reduce'\] :is\(([\s\S]*)\)$/.exec(selector);
    (busy ? kept : loops).push(...(busy?.[1] ?? selector).split(',').map(plain));
  }
  return loops.filter(loop => !kept.some(one => loop.endsWith(plain(one)) || plain(one).endsWith(loop))).map(loop => loop.trim());
}

/** 界面用到的全部样式，每个样式块一份。 */
function allStyles(): string[] {
  const root = fileURLToPath(new URL('../src', import.meta.url));
  const styles: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(vue|css)$/.test(file)) continue;
    const text = readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('.css')) styles.push(text);
    else for (const block of text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) styles.push(block[1]);
  }
  return styles;
}

test('减少动效时，表示「还在进行」的转圈和圆点都改成慢速明暗，没有一个停死', () => {
  const missing: string[] = [];
  for (const selector of frozenLoops(allStyles())) missing.push(selector);
  assert.deepEqual(missing, [], '这些循环动画会停死：表示进行中的登记到 theme.css，纯装饰的登记到 MAY_STOP');
});

test('夹具：没登记的转圈会被抓出来，登记过的不会', () => {
  const spin = '.new-spin { animation: spin .8s linear infinite; }';
  const rule = "html[data-motion='reduce'] :is(.new-spin, .card i) { animation: busy-fade 2.4s ease-in-out infinite !important; }";
  assert.deepEqual(frozenLoops([spin]), ['.new-spin']);
  assert.deepEqual(frozenLoops([rule, `@media (min-width: 1px) { ${spin} } .card i { animation: slide 1s infinite; }`]), []);
  assert.deepEqual(frozenLoops([rule, '.other i { animation: slide 1s infinite; }']), ['.other i']);
});

const rulesIn = (css: string) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector.trim(), body }));
/** 样式里定义的动画，值表示最后一帧是不是透明的。 */
const endings = (css: string) => new Map([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)]
  .map(([, name, frames]) => [name, rulesIn(frames).some(frame => /(?:^|,)\s*(?:100%|to)\s*(?:,|$)/.test(frame.selector) &&
    /(?<![-\w])opacity:\s*0(?:\.0+)?\s*(?:;|!|$)/.test(frame.body))] as const));

/** 播完停在透明的最后一帧、减少动效时又没有另外处理的选择器。动画时长被压到极短，这样的提示一出现就看不见。 */
function vanishing(styles: string[]): string[] {
  const elsewhere = new Set(styles.flatMap(css => [...endings(css)].filter(([, clear]) => clear).map(([name]) => name)));
  const still = styles.flatMap(rulesIn).filter(rule => /(?:^|[;\s])animation:\s*none\b/.test(rule.body))
    .flatMap(rule => /^html\[data-motion='reduce'\] (.+)$/.exec(rule.selector)?.[1].split(',').map(plain) ?? []);
  return styles.flatMap(css => {
    const own = endings(css);
    return rulesIn(css).filter(({ body }) => /animation[\w-]*:[^;]*\b(?:forwards|both)\b/.test(body))
      .filter(({ body }) => [...body.matchAll(/animation(?:-name)?:([^;]*)/g)].flatMap(m => m[1].split(/[\s,]+/))
        .some(name => own.get(name) ?? elsewhere.has(name)))
      .flatMap(({ selector }) => selector.split(',').map(plain));
  }).filter(selector => !still.includes(selector)).map(selector => selector.trim());
}

test('减少动效时，淡出的提示不会一出现就是透明的', () => {
  assert.deepEqual(vanishing(allStyles()), [], '这些提示会看不见：减少动效时改成 animation: none，另用定时器收走');
});

test('夹具：停在透明最后一帧的会被抓出来，另有处理的和淡入的不会', () => {
  const fade = '@keyframes fade { 0% { opacity: 1; } 100% { opacity: 0; } }';
  const toast = '.toast { animation: fade 1.8s ease forwards; }';
  assert.deepEqual(vanishing([fade + toast]), ['.toast']);
  assert.deepEqual(vanishing([fade, toast]), ['.toast'], '动画定义在另一份样式里');
  assert.deepEqual(vanishing([fade + toast + "html[data-motion='reduce'] .toast { animation: none !important; }"]), []);
  assert.deepEqual(vanishing([fade, '@keyframes fade { from { opacity: 0; } to { opacity: 1; } }' + toast]), [], '自己文件里的同名动画优先');
  assert.deepEqual(vanishing([fade + '.dot { animation: fade 1s ease; }']), [], '播完会恢复原样');
});
