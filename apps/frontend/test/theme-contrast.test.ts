import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const css = readFileSync(new URL('../src/styles/theme.css', import.meta.url), 'utf8');
function tokens(block: string): Record<string, string> {
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}
/** 取一段规则的正文。只认行首的选择器，媒体查询里缩进的同名规则不算。 */
function block(selector: string): string {
  const at = css.indexOf('\n' + selector + ' {');
  if (at < 0 && !css.startsWith(selector + ' {')) throw new Error('主题里找不到 ' + selector);
  const start = css.startsWith(selector + ' {') ? 0 : at + 1;
  return css.slice(start, css.indexOf('\n}', start));
}
const dark = tokens(block(':root'));
const light = block(":root[data-theme='light']");
// Resolve aliases after applying each theme's overrides, just as CSS does.
function resolvePalette(values: Record<string, string>) {
  const resolve = (key: string, trail: string[] = []): string => {
    if (trail.includes(key)) throw new Error('循环引用 ' + [...trail, key].join(' → '));
    if (!Object.hasOwn(values, key)) throw new Error('缺少主题变量 ' + key);
    const alias = /^var\(--([\w-]+)\)$/.exec(values[key]);
    return alias ? resolve(alias[1], [...trail, key]) : values[key];
  };
  return Object.fromEntries(Object.keys(values).map(key => [key, resolve(key)]));
}
const palettes = { dark: resolvePalette(dark), light: resolvePalette({ ...dark, ...tokens(light) }) };

function rgb(hex: string): number[] {
  if (!/^#[a-f\d]{6}([a-f\d]{2})?$/i.test(hex)) throw new Error('不是六位或八位的颜色：' + hex);
  return hex.slice(1).match(/../g)!.map((s) => parseInt(s, 16));
}
function mix(top: number[], background: number[], alpha = (top[3] ?? 255) / 255) {
  return background.slice(0, 3).map((v, i) => top[i] * alpha + v * (1 - alpha));
}
function luminance(c: number[]) {
  return c.slice(0, 3).reduce((total, value, i) => {
    const v = value / 255;
    return total + [0.2126, 0.7152, 0.0722][i] * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  }, 0);
}
function contrast(text: number[], surface: number[]) {
  const a = luminance(text), b = luminance(surface);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

for (const [mode, theme] of Object.entries(palettes)) {
  test(mode + ' 主题的正文、按钮、说明文字和状态色在常用表面达到 4.5:1', () => {
    const low: string[] = []; // 攒齐了一次报，改配色时不用一条一条试
    const need = (least: number, ratio: number, ...where: string[]) => { if (!(ratio >= least)) low.push([...where, ratio.toFixed(2), '要到', least].join(' ')); };
    const dialog = rgb(theme['dialog-surface']);
    const surfaces = {
      dialog, card: mix(rgb(theme['card-surface']), dialog),
      editor: rgb(theme['composer-surface']), base: rgb(theme.bg),
      highlight: mix(rgb(theme.accent), dialog, .13),
      // 侧栏、菜单和灰底胶囊按钮。菜单是半透明的，按压在页面底色上算。
      rail: rgb(theme['rail-bg']), menu: mix(rgb(theme.material), rgb(theme['page-bg'])),
    };
    for (const under of ['dialog-surface', 'page-bg', 'tile-bg']) {
      for (const pill of ['chip-bg', 'chip-hover']) {
        need(7, contrast(rgb(theme.fg), mix(rgb(theme[pill]), rgb(theme[under]))), pill, under);
      }
    }
    for (const [name, bg] of Object.entries(surfaces)) {
      for (const key of ['fg', 'fg-dim', 'fg-faint', 'accent', 'action-ink', 'accent-text', 'text-gold', 'text-amber', 'text-blue', 'text-green', 'ok', 'danger']) {
        need(4.5, contrast(rgb(theme[key]), bg), name, key);
      }
    }
    for (const key of ['primary-fill', 'primary-hover', 'danger-fill']) {
      need(4.5, contrast(rgb('#ffffff'), rgb(theme[key])), '白字压在', key);
    }
    assert.deepEqual([low, theme['accent-text-shadow']], [[], 'none']);
  });
}

// —— 文字颜色不许引用「全仓都没定义」的主题变量（2026-12-16）——
// 主题改版后留下一批 var(--success / --text-soft / --fg-main / --muted …)：变量没定义，
// 带兜底色的在浅色或深色下对比度不足，没兜底的整条声明失效（文字悄悄变成父级颜色）。
// 只管文字颜色：背景、描边不在此列（它们失效时多半只是少一层底色，不至于看不见字）。
interface StyleSource { name: string; text: string }

function listStyleSources(dir: string): StyleSource[] {
  const out: StyleSource[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listStyleSources(p));
    else if (/\.(vue|css)$/.test(ent.name)) out.push({ name: path.relative(SRC_DIR, p).split(path.sep).join('/'), text: readFileSync(p, 'utf8') });
  }
  return out;
}

/** 注释换成等长空白：行号不偏，注释里的「定义」和「用法」都不算数。 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
}

/** 返回「文字颜色引用了、但全仓没有任何地方定义」的变量：<文件>:<行> --变量 */
export function undefinedTextColorTokens(sources: StyleSource[]): string[] {
  const defined = new Set<string>();
  for (const s of sources) {
    const css = stripComments(s.text);
    for (const m of css.matchAll(/--([\w-]+)\s*:/g)) defined.add(m[1]);
    for (const m of css.matchAll(/setProperty\(\s*['"]--([\w-]+)['"]/g)) defined.add(m[1]);
  }
  const bad: string[] = [];
  for (const s of sources) {
    const css = stripComments(s.text);
    for (const m of css.matchAll(/(?:^|[;{\s])color\s*:\s*[^;{}]*?var\(\s*--([\w-]+)/g)) {
      if (!defined.has(m[1])) bad.push(`${s.name}:${css.slice(0, m.index).split('\n').length} --${m[1]}`);
    }
  }
  return bad;
}

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));

test('界面文字颜色不许引用全仓都没定义的主题变量', () => {
  const sources = listStyleSources(SRC_DIR);
  if (!sources.length) throw new Error('没读到任何样式源文件，门禁不能空跑');
  assert.deepStrictEqual(
    undefinedTextColorTokens(sources),
    [],
    '这些文字颜色引用了没定义的变量：带兜底色的请换成 theme.css 里达标的变量（--ok / --danger / --fg-dim …），没兜底的同样处理',
  );
});

test('文字颜色变量门禁·夹具：闸会红，也不冤枉合法写法', () => {
  const defined = [{ name: 'a.css', text: ':root{--brand:#123456}\n.ok{color:var(--brand)}\n' }];
  assert.deepStrictEqual(undefinedTextColorTokens(defined), [], '本文件里定义过的变量不算');

  const global = [
    { name: 'theme.css', text: ':root{--ok:#166744}' },
    { name: 'b.vue', text: '<style>\n.a{color:var(--ok)}\n.b{background:var(--nope,#fff)}\n</style>' },
  ];
  assert.deepStrictEqual(undefinedTextColorTokens(global), [], '别的文件里定义的变量不算；背景色不在门禁范围');

  const ghost = [{ name: 'c.vue', text: '<style>\n/* .x{color:var(--ghost)} */\n.c{color:var(--ghost,#d5d8e2)}\n.d{color:var(--ghost)}\n</style>' }];
  assert.deepStrictEqual(undefinedTextColorTokens(ghost), ['c.vue:3 --ghost', 'c.vue:4 --ghost'], '没定义的变量必须被抓出来（带不带兜底色都算）；注释里的写法不算');

  const property = [{ name: 'd.css', text: '.a{background-color:var(--nope);border-color:var(--nope2)}' }];
  assert.deepStrictEqual(undefinedTextColorTokens(property), [], 'background-color / border-color 不是文字颜色');
});
