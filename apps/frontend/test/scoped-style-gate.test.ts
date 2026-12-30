// scoped-style-gate · 样式作用域门禁（T171）
//
// 由来：T52 把 ChatHome 8787 行拆成 ChatHome + components/chat/*，模板搬走了、`<style scoped>` 里 15 组规则没搬——
// 编译出来带的是 ChatHome 的 data-v，谁也选不中，于是「工具气泡不再 fixed / 计划步骤不分色 / diff 没红绿底」全是真·可见回归。
// 这条闸就是不让同样的事再发生一次：**每个 `<style scoped>` 里写的类名，必须能在同一个 SFC 里找到出处**。
//
// 判定不是死抠字面——四条合法豁免（都是 Vue 真会命中的情形）+ 一条就地豁免：
//   ① 同 SFC 的模板/脚本里出现过这个词（含 :class 对象键、脚本里的类名表）；
//   ② 字符串拼接前缀（'diff-' + row.type、'hl-' + tok.c）；
//   ③ Transition/TransitionGroup 的 name 派生的 7 个过渡类（含 panels/registry.ts 里配的面板过渡名）；
//   ④ 全仓任一 SFC 的根元素类名——父作用域样式合法命中子组件根元素（ChatHome 的 .overlay 就靠这条，面板根节点都是 class="overlay"）；
//   ⑤ 就地豁免注释 `/* scoped-style-gate: allow <类名…> — <理由> */`（必须写理由）——留给「修饰类由数据驱动、字面量不在本 SFC」
//      这种真活规则（范例：WorkbenchDock 的 .wb-step.doing，模板写的是 :class="s.status"）。
//
// 范围口径（实事求是，别自欺）：
//   chat 链路（views/ChatHome.vue + components/chat/**）**零容忍**，闸里写死不许进基线；
//   其余是 T53 拆分与更早年代的历史死 CSS，入 scoped-style-baseline.json 台账，棘轮只减不增。
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', 'src');
const BASELINE_FILE = path.join(TEST_DIR, 'scoped-style-baseline.json');
/** chat 链路：这些前缀下的 SFC 永远零孤儿，不许靠加基线糊弄 */
const STRICT_PREFIXES = ['src/views/ChatHome.vue', 'src/components/chat/'];
/** Transition 名派生的过渡类后缀（Vue 官方六件套 + move） */
const TRANSITION_SUFFIXES = ['enter-from', 'enter-active', 'enter-to', 'leave-from', 'leave-active', 'leave-to', 'move'];

export interface StyleGateGlobals {
  /** 全仓收集的 Transition/TransitionGroup 名（含面板注册表里配的） */
  transitionNames: Set<string>;
  /** 全仓 SFC 的根元素类名（父作用域样式可以合法命中子组件根元素） */
  rootClasses: Set<string>;
}

/** 递归收全部 .vue */
export function listVueFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listVueFiles(p));
    else if (ent.isFile() && ent.name.endsWith('.vue')) out.push(p);
  }
  return out.sort();
}

/** 取出所有 `<style ... scoped ...>` 的块体；同时给出「去掉全部 style 块之后」的正文（模板+脚本） */
function splitSfc(src: string): { scopedBodies: string[]; rest: string } {
  const scopedBodies: string[] = [];
  const rest = src.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g, (_all, attrs: string, body: string) => {
    if (/\bscoped\b/.test(attrs)) scopedBodies.push(body);
    return '\n';
  });
  return { scopedBodies, rest };
}

/** 从一段选择器文本里摘类名（先剥 :deep()/:global()/属性选择器，免得把子组件的类和属性值当自家类） */
function classesFromSelector(sel: string): string[] {
  const cleaned = sel
    .replace(/:deep\(([^)]*)\)/g, ' ')
    .replace(/::v-deep\(([^)]*)\)/g, ' ')
    .replace(/:global\(([^)]*)\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ');
  return [...cleaned.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]);
}

/**
 * 扫一段 scoped 样式里写到的全部类名。
 * 用花括号深度扫，而不是「看命中点前最近的括号」——后者会把 @media 里嵌套的规则整块误判成声明块（.topbar 之类会被漏掉）。
 */
export function scopedClassNames(styleBody: string): string[] {
  const s = styleBody
    .replace(/\/\*[\s\S]*?\*\//g, ' ') // 去 CSS 注释：注释里的 .vue/.css 不是类名
    .replace(/@keyframes\s+[\w-]+/g, '@keyframes'); // keyframes 名不是类名
  const out = new Set<string>();
  let buf = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (c === '{') {
      const sel = buf.trim();
      buf = '';
      if (sel && !sel.startsWith('@')) for (const n of classesFromSelector(sel)) out.add(n);
    } else if (c === '}') {
      buf = '';
    } else {
      buf += c;
    }
  }
  return [...out];
}

/** 取 SFC 根元素上的类名（class= 与 :class= 都算） */
export function rootElementClasses(src: string): string[] {
  const m = /<template[^>]*>/.exec(src);
  if (!m) return [];
  const after = src.slice(m.index + m[0].length).replace(/<!--[\s\S]*?-->/g, ' ');
  const tag = /<([A-Za-z][\w.-]*)((?:[^>'"]|"[^"]*"|'[^']*')*)>/.exec(after);
  if (!tag) return [];
  const attrs = tag[2] || '';
  const names: string[] = [];
  for (const a of attrs.matchAll(/(?::)?class="([^"]*)"/g)) names.push(...(a[1].match(/[\w-]+/g) || []));
  return names;
}

/** 全仓口径的豁免面：Transition 名 + 根元素类名 */
export function collectGlobals(sources: string[], extraTransitionNames: string[] = []): StyleGateGlobals {
  const transitionNames = new Set<string>(extraTransitionNames);
  const rootClasses = new Set<string>();
  for (const src of sources) {
    for (const m of src.matchAll(/<[Tt]ransition(?:Group)?[^>]*\sname="([\w-]+)"/g)) transitionNames.add(m[1]);
    for (const c of rootElementClasses(src)) rootClasses.add(c);
  }
  return { transitionNames, rootClasses };
}

/** 就地豁免注释：`/* scoped-style-gate: allow a b — 理由 *\/`；没写理由算格式错（宁可红，也别开无理由后门） */
function readPragmas(styleBody: string): { allow: Set<string>; bad: string[] } {
  const allow = new Set<string>();
  const bad: string[] = [];
  for (const m of styleBody.matchAll(/scoped-style-gate:\s*allow\b([^*]*)/g)) {
    const raw = m[1];
    const cut = /(—|--|:)/.exec(raw);
    const names = (cut ? raw.slice(0, cut.index) : raw).match(/[A-Za-z_][\w-]*/g) || [];
    const reason = cut ? raw.slice(cut.index + cut[0].length).trim() : '';
    if (!names.length || !reason) { bad.push(m[0].trim()); continue; }
    for (const n of names) allow.add(n);
  }
  return { allow, bad };
}

/**
 * 单个 SFC 的孤儿类名（纯函数，夹具与全仓扫描共用同一份实现）。
 * globals 省略时按「本文件自成一仓」推导——夹具用例就走这条。
 */
export function findOrphans(src: string, globals?: StyleGateGlobals): string[] {
  const g = globals || collectGlobals([src]);
  const { scopedBodies, rest } = splitSfc(src);
  if (!scopedBodies.length) return [];
  const words = new Set<string>(rest.match(/[\w-]+/g) || []);
  const prefixes = [...rest.matchAll(/['"`]([\w-]*-)['"`]\s*\+/g)].map((m) => m[1]);
  const transitionClasses = new Set<string>();
  for (const n of g.transitionNames) for (const suf of TRANSITION_SUFFIXES) transitionClasses.add(`${n}-${suf}`);
  const allowPragma = new Set<string>();
  const badPragmas: string[] = [];
  for (const body of scopedBodies) {
    const p = readPragmas(body);
    for (const n of p.allow) allowPragma.add(n);
    badPragmas.push(...p.bad);
  }
  const orphans = new Set<string>();
  for (const b of badPragmas) orphans.add(`⚠豁免注释缺理由：${b}`);
  for (const body of scopedBodies) {
    for (const name of scopedClassNames(body)) {
      if (words.has(name)) continue;
      if (transitionClasses.has(name)) continue;
      if (g.rootClasses.has(name)) continue;
      if (allowPragma.has(name)) continue;
      if (prefixes.some((p) => name.startsWith(p))) continue;
      orphans.add(name);
    }
  }
  return [...orphans].sort();
}

/** 扫全仓：返回 { <src 相对路径>: [孤儿类名…] } */
export function scanRepo(): Record<string, string[]> {
  const files = listVueFiles(SRC_DIR);
  const sources = files.map((f) => fs.readFileSync(f, 'utf8'));
  // 面板注册表里配的过渡名（browser-expand 之类由 ChatHome 的 <Transition :name="p.transition"> 施加到面板根元素）
  const registryFile = path.join(SRC_DIR, 'panels', 'registry.ts');
  const extraTransitions: string[] = [];
  if (fs.existsSync(registryFile)) {
    const reg = fs.readFileSync(registryFile, 'utf8');
    for (const m of reg.matchAll(/transition:\s*['"]([\w-]+)['"]/g)) extraTransitions.push(m[1]);
  }
  const globals = collectGlobals(sources, extraTransitions);
  const result: Record<string, string[]> = {};
  files.forEach((f, i) => {
    const rel = path.relative(path.resolve(SRC_DIR, '..'), f).split(path.sep).join('/');
    const orphans = findOrphans(sources[i], globals);
    if (orphans.length) result[rel] = orphans;
  });
  return result;
}

function readBaseline(): Record<string, string[]> {
  const raw = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) as Record<string, unknown>;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith('__')) continue; // __说明 之类的抬头，不是台账条目
    out[k] = (v as string[]).slice().sort();
  }
  return out;
}

const isStrict = (rel: string) => STRICT_PREFIXES.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

// 生成/刷新基线用：OWL_SCOPED_BASELINE=print node scripts/run-frontend-tests.mjs apps/frontend/test/scoped-style-gate.test.ts
if (process.env.OWL_SCOPED_BASELINE === 'print') {
  const cur = scanRepo();
  console.log('---SCOPED-STYLE-ORPHANS-BEGIN---');
  console.log(JSON.stringify(cur, null, 2));
  console.log('---SCOPED-STYLE-ORPHANS-END---');
}

test('样式作用域闸①：chat 链路（ChatHome + components/chat/**）零孤儿类', () => {
  const cur = scanRepo();
  const bad = Object.entries(cur).filter(([rel]) => isStrict(rel));
  assert.deepStrictEqual(
    bad.map(([rel, names]) => `${rel}: ${names.join(', ')}`),
    [],
    'chat 链路的 scoped 样式里出现了模板/脚本找不到出处的类名——样式搬家漏了？还是死码？（活规则请加 /* scoped-style-gate: allow <类名> — <理由> */）',
  );
});

test('样式作用域闸②：基线台账不许收 chat 链路（防以后靠加基线糊弄）', () => {
  const base = readBaseline();
  const sneaked = Object.keys(base).filter(isStrict);
  assert.deepStrictEqual(sneaked, [], 'chat 链路永远零容忍，不许写进 scoped-style-baseline.json');
});

test('样式作用域闸③：不许新增孤儿（当前孤儿 ⊆ 基线）', () => {
  const cur = scanRepo();
  const base = readBaseline();
  const added: string[] = [];
  for (const [rel, names] of Object.entries(cur)) {
    const known = new Set(base[rel] || []);
    for (const n of names) if (!known.has(n)) added.push(`${rel} → .${n}`);
  }
  assert.deepStrictEqual(
    added,
    [],
    '新孤儿：类名没出现在同 SFC 的模板/脚本里——样式搬家漏了还是死码？确属数据驱动的活规则请加 /* scoped-style-gate: allow <类名> — <理由> */',
  );
});

test('样式作用域闸④·棘轮：清干净的条目必须从基线里删掉（只准变少）', () => {
  const cur = scanRepo();
  const base = readBaseline();
  const stale: string[] = [];
  for (const [rel, names] of Object.entries(base)) {
    const now = new Set(cur[rel] || []);
    for (const n of names) if (!now.has(n)) stale.push(`${rel} → .${n}`);
  }
  assert.deepStrictEqual(stale, [], '这些条目已经不是孤儿了，请从 scoped-style-baseline.json 里删掉（台账只准变少，别让它烂掉）');
});

test('样式作用域闸⑤·夹具：闸自己会红，也不会冤枉四条合法豁免', () => {
  // 阳性：.zz-ghost 在模板里没有出处 → 必须被抓出来
  const positive = '<template><div class="a"><span class="a"></span></div></template>\n<style scoped>.a{color:red}\n.zz-ghost{color:blue}</style>';
  assert.deepStrictEqual(findOrphans(positive), ['zz-ghost'], '阳性夹具：未引用的类必须被闸抓住');

  // 阴性①：:class 对象键
  const objKey = '<template><div class="a" :class="{ ok: x }"></div></template>\n<style scoped>.a.ok{color:red}</style>';
  assert.deepStrictEqual(findOrphans(objKey), [], ':class 对象键算引用');

  // 阴性②：字符串拼接前缀
  const prefix = '<template><div class="a"><i :class="\'pf-\' + t"></i></div></template>\n<style scoped>.a{color:red}\n.pf-warn{color:blue}</style>';
  assert.deepStrictEqual(findOrphans(prefix), [], "字符串拼接前缀（'pf-' + t）算引用");

  // 阴性③：Transition name 派生类
  const trans = '<template><div class="a"><Transition name="fx"><p v-if="x"></p></Transition></div></template>\n<style scoped>.a{color:red}\n.fx-enter-active,\n.fx-leave-active{transition:opacity .2s}\n.fx-enter-from{opacity:0}</style>';
  assert.deepStrictEqual(findOrphans(trans), [], 'Transition name 派生的过渡类算引用');

  // 阴性④：子组件根元素类名（父作用域样式合法命中）
  const childRoot = '<template><div class="wrap"></div></template>\n<style scoped>.wrap{display:flex}</style>';
  const parent = '<template><div class="host"><Child /></div></template>\n<style scoped>.host{color:red}\n.wrap{z-index:9}</style>';
  const globals = collectGlobals([childRoot, parent]);
  assert.deepStrictEqual(findOrphans(parent, globals), [], '子组件根元素的类名算引用（.overlay 就靠这条）');

  // 阴性⑤：就地豁免注释（带理由）
  const pragma = '<template><div class="a" :class="s.status"></div></template>\n<style scoped>.a{color:red}\n/* scoped-style-gate: allow doing — 状态由数据给，本 SFC 无字面量 */\n.a.doing{color:blue}</style>';
  assert.deepStrictEqual(findOrphans(pragma), [], '带理由的就地豁免注释放行');

  // 阳性②：豁免注释不写理由 → 也要红（不许开无理由后门）
  const noReason = '<template><div class="a"></div></template>\n<style scoped>.a{color:red}\n/* scoped-style-gate: allow doing */\n.a.doing{color:blue}</style>';
  assert.ok(findOrphans(noReason).some((x) => x.includes('缺理由')), '豁免注释不写理由必须红');

  // 阴性⑥：@media 里嵌套的规则不能被当成声明块漏扫（也不能误报）
  const media = '<template><div class="a"><i class="b"></i></div></template>\n<style scoped>.a{color:red}\n@media (max-width: 700px){\n.b{padding:0}\n.zz-media-ghost{padding:1px}\n}</style>';
  assert.deepStrictEqual(findOrphans(media), ['zz-media-ghost'], '@media 里的规则照样扫得到');
});
