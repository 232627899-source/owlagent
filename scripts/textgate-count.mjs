#!/usr/bin/env node
// C26（2026-09-06 立·2026-09-07 返工）· 源码文本闸量具（AST 版）
//
// 为什么不用 `grep -c readFileSync apps/backend/test/regression-*.test.ts`：
//   那把尺量的是「readFileSync 这个名字在这个 glob 里出现了几次」，不是「有多少条断言在断源码文本」。
//   它至少有四条零成本绕过路径（今天全都在仓库里真实存在）：
//     ① 把读搬进 test/regression-helpers.ts —— 那份工具件里成批地读源码、又把读源码函数**导出**给别人用，
//        而它压根不匹配 `regression-*.test.ts` 这个 glob，一搬指标当场达标、零行为断言新增；
//        （这里有意**不写死「几处读、几个导出函数」**：那种数在写下的当天就开始漂，正是这张卡要消灭的形状。
//         第一轮注释里写的「38 处读、9 个导出的读源码函数」，第二轮返工复核时实测已是 38 处读、**17 个**导出——
//         读那半没漂，导出那半漂了一倍。要当下的数就跑 `node scripts/textgate-count.mjs` 看它按文件报的账。）
//     ② 换成 fs.promises.readFile / createReadStream / 动态取 fs 模块再读；
//     ③ `import { readFileSync as rd } from 'node:fs'` 改个名；
//     ④ 把 20 次读折成一个 `const rd = (p) => fs.readFileSync(p,'utf8')` 再在循环里调
//        （regression-channels.test.ts 里就是这么写的）——一次计数背后是一整批文本断言。
//
// 本量具的两条属性（返工后逐条实测过，实测结果写在下面「已知会被数到 / 不会被数到」两段）：
//   · **作用域由清单钉住**：SCAN_SPECS 是唯一真源，文本断言账与类型抑制点账**共用同一份**。
//     返工前这两本账各扫各的（文本账只扫 apps/backend/test，抑制点账还扫了 apps/frontend/test 与
//     后端根的 `_*_test.ts`）——于是把读源码断言原样搬进 apps/frontend/test，文本账当场归零、
//     行为账一动不动，闸打印「棘轮通过」。范围不一致的两本账互相看不住对方。
//   · **两半都按数据流走**：读那半看「值能不能追溯到 node:fs 的读内容 API」，
//     断言那半看「这个调用点是不是一条断言」——而「是不是断言」和「是不是读」**共用同一套传播机制**
//     （本地包装函数 / 跨文件 import / re-export 桶，同一张依赖图、同一个不动点）。
//     2026-09-07 第二轮返工前这两半是不对称的：读那半会传播、断言那半只认「本文件直接从 node:assert
//     绑进来的名字」。实测后果是同一份文件本地包一层 `const must = (c) => { assert.ok(c) }`，
//     5 条读源码断言从文本账消失（5 → 0）、行为账反而 +1（3 → 4），闸打印「✓ 棘轮通过」并把这次绕过
//     记成进步。补一个名字只能挡住已经想到的写法，把两半的传播机制拉齐才是把判据对齐。
//
// 已知会被数到的写法（夹具 apps/backend/test/unit/textgate-ratchet.test.ts 里逐条真验过——
// 「逐条」的意思是：摘掉其中任意一种，计数必须正好少 1，少不了就说明那种写法压根没被数到）：
//   · 第一组夹具（十三种读法）：readFileSync 直读 / 改名 import / `fs.readFileSync` 成员调用 /
//     fs.promises.readFile / createReadStream / openAsBlob / 本文件内的包装函数（含在循环里调）/
//     两层包装 / 跨文件从 helper 导入的读源码函数 / 动态取 fs 模块后读 /
//     读完再 .replace() 等链式加工 / 先声明后赋值 / 不落变量直接读在断言参数里；
//   · 第二组夹具（断言绑定与转发，2026-09-07 返工补）：`import assert from 'node:assert/strict'`、
//     `import { ok } from 'node:assert/strict'`、`import * as A from 'node:assert'`、
//     `import a2 from 'node:assert'` 改名、`require('node:assert')`、
//     **经 `export { x } from './y.js'` 桶转发的读源码 helper**、以及 `fs.read`；
//   · 第三组夹具（断言那半的传播，2026-09-07 第二轮返工补）：本地包装函数 `const must = …` /
//     `function must(){}`、跨文件 import 进来的断言 helper、经 re-export 桶转发的断言 helper、
//     `t.assert.*`（node:test 的 TestContext 断言面，按「链上出现 .assert.」这个**形状**认，
//     不是往名字表里补一条）、以及「自己读源码又自己断言」的 helper（每调一次算一处文本闸）。
//   这三组之外的写法**没有**被夹具验过——别把上面这份清单读成「除此之外都覆盖了」。
// 已知**不会**被数到（这是事实清单，不是「除此之外都覆盖了」的保证；每一条都是实测过的）：
//   · 先把内容 push 进数组、最后 assert 那个数组（值的来源在数组里断了链）；
//   · 用子进程 grep / execFileSync 读文件内容；
//   · readdirSync 这类只拿文件名不拿内容的调用（有意不算：它不是「断源码文本」）；
//   · 断言函数本身是从第三方断言库（非 node:assert，且链上也没有 .assert.）绑进来的；
//   · **把读源码 helper 搬到统计范围之外**（如 apps/backend/src）再 import 回来——传播图的宇宙
//     就是统计范围本身（见下面 countTextGates 的理由），追不过去。这类引用每趟都在
//     outOfScope 里报出来（今天 1101 处），不假装算清了。
//   这几类若日后成了绕过口子，往 FS_CONTENT_READERS / ASSERT_MODULES / 传播规则里补，别改判据的方向。
//
// 计数单位是**断言调用点**（一个断言调用记一条），不是「读了几次文件」：循环里一条断言记一条。
// 因此本量具的数与老的 grep 数天生不可比——它是另一把尺，基线也是它自己的基线。
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// node:fs / node:fs/promises 里「返回文件内容」的读 API。这是**已收清单**，不是「Node 全部读 API」：
// 返工前这里写着「全集」，实测就缺 fs.read / FileHandle.read（有 readSync/readv/readvSync 却独缺 read）。
// 现在把 read 补上了，但仍不写「全集」——要加就往这里加，别让读者以为这里已经证完。
const FS_CONTENT_READERS = new Set([
  'readFileSync', 'readFile', 'read', 'readSync', 'readvSync', 'readv',
  'openAsBlob', 'createReadStream',
]);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'graceful-fs']);

// 断言来源模块。判据是「这个名字是从这些模块绑进来的」，不是「这个名字叫 assert」。
const ASSERT_MODULES = new Set(['assert', 'node:assert', 'assert/strict', 'node:assert/strict']);
// node:assert 的具名导出里**不是断言函数**的那两个（一个是错误类型、一个是调用计数器）。
const ASSERT_NON_FN = new Set(['AssertionError', 'CallTracker']);

const SKIP_DIRS = new Set(['node_modules', 'dist', '__pycache__', '.git']);

// 统计范围的**唯一真源**：文本断言账与类型抑制点账都从这里取文件。
// 每条都写清「为什么它必须在范围内」——加一条 / 减一条都是明摆着的决定，在 diff 里看得见。
// 判据配套见 scripts/textgate-gate.mjs：登记的每条 spec 必须解析出文件（解析到 0 份＝范围漂了），
// 且测试资产清单（scripts/test-manifest.report.json）里登记在跑的非引擎文件必须**全部**落在范围内。
export const SCAN_SPECS = [
  {
    id: 'backend-test',
    dir: ['apps', 'backend', 'test'],
    recurse: true,
    why: '后端测试与门禁的主目录（含 regression-helpers.ts 这类工具件——读源码函数就藏在那里）。',
  },
  {
    id: 'frontend-test',
    dir: ['apps', 'frontend', 'test'],
    recurse: true,
    why: '前端测试与门禁：这里成批地摆着读源码的闸（scoped-style-gate.test.ts 等）。返工前它不在文本账里，'
      + '把读源码断言原样搬进来就能让文本账凭空归零。'
      + '（有意不写死「几份」：第一轮注释写的 6 份，第二轮返工复核时实测已是 5 份——'
      + '这种数在写下的当天就开始漂。要当下的数就看 `node scripts/textgate-count.mjs` 按文件报的账。）',
  },
  {
    id: 'backend-root-legacy',
    dir: ['apps', 'backend'],
    recurse: false,
    match: /^_.*_test\.[cm]?[tj]s$/,
    why: '后端根的历史独立检查（今天 25 份），scripts/run-legacy-tests.mjs 在必跑门禁里真跑它们。',
  },
];

// 进统计的扩展名。.mjs / .cjs / .js 一并收：apps/backend/test 下今天有 86 份 .mjs（e2e / headless 编排与
// 冒烟脚手架），它们同样是「会跑的测试资产」，不收就等于留了一条「把读源码断言搬进 .mjs」的零成本侧门。
const SCAN_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.cjs', '.js']);
// 解析跨文件引用时额外认的扩展名（这些文件本身不进统计，只用来把 taint 接力过去）。
const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.mjs', '.cjs', '.js'];

const scriptKindOf = (p) => (/\.tsx$/.test(p) ? ts.ScriptKind.TSX
  : /\.[cm]?js$/.test(p) ? ts.ScriptKind.JS : ts.ScriptKind.TS);

/** 递归列目录下命中扩展名的文件。 */
function listFiles(dir, { recurse = true, match = null } = {}) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (recurse && !SKIP_DIRS.has(e.name)) out.push(...listFiles(p, { recurse, match }));
      continue;
    }
    if (match ? match.test(e.name) : SCAN_EXTS.has(path.extname(e.name).toLowerCase())) out.push(p);
  }
  return out;
}

/** 清单解析：返回 { files（去重排序的绝对路径）, perSpec（每条 spec 解析到几份） }。 */
export function resolveScope(root = SELF_ROOT) {
  const seen = new Set();
  const perSpec = {};
  for (const spec of SCAN_SPECS) {
    const found = listFiles(path.join(root, ...spec.dir), { recurse: spec.recurse, match: spec.match });
    perSpec[spec.id] = found.length;
    for (const f of found) seen.add(f);
  }
  return { files: [...seen].sort(), perSpec };
}

/** 表达式里「最右一个名字」（fs.promises.readFile → readFile；rd → rd）。 */
/** callee 是不是成员访问（`x.read(...)`），剥壳规则与 calleeName 逐字一致。 */
function isMemberCallee(expr) {
  if (!expr) return false;
  if (ts.isPropertyAccessExpression(expr)) return true;
  if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr) || ts.isNonNullExpression(expr)) {
    return isMemberCallee(expr.expression);
  }
  return false;
}

function calleeName(expr) {
  if (!expr) return null;
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr) || ts.isNonNullExpression(expr)) return calleeName(expr.expression);
  return null;
}

/**
 * 成员访问链里出现过 `.assert.`（后面还跟着点的那一节叫 assert）。
 *
 * 这一条是**按形状认**，不是往名字表里再补一个名字：`t.assert.ok(...)` 是 node:test 自带的
 * TestContext 断言面（Node 官方 API），它的根标识符是 `t`——既不在 assertLocalNames 里，
 * 也不匹配 /^assert$/i 兜底，两本账都数不到。返工前 `import { ok } from 'node:assert/strict'`
 * 那条洞是同一形状：补一个名字只能挡住已经想到的写法。这里改成认链上的那一节，
 * 于是 `t.assert.*` / `this.assert.*` / `ctx.assert.*` 一并进账。
 * 注意只算「后面还跟着点」的那一节：`assert.ok` 里的 ok 是方法名不是链节，不在这条判据里
 * （它由 assertLocalNames 那条认）。
 */
function hasAssertMember(expr) {
  let cur = expr;
  let isCallee = true; // 最外那一节是被调用的方法名（.ok），不算「链上出现 .assert.」
  for (;;) {
    if (!cur) return false;
    if (ts.isPropertyAccessExpression(cur)) {
      if (!isCallee && cur.name.text === 'assert') return true;
      isCallee = false;
      cur = cur.expression;
      continue;
    }
    if (ts.isElementAccessExpression(cur) || ts.isCallExpression(cur) || ts.isNonNullExpression(cur)
      || ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur)) { isCallee = false; cur = cur.expression; continue; }
    return false;
  }
}

/** 表达式最左边的那个标识符（assert.ok → assert；a.b.c() → a）。 */
function rootIdentifier(expr) {
  let cur = expr;
  for (;;) {
    if (!cur) return null;
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)
      || ts.isNonNullExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur)) { cur = cur.expression; continue; }
    return null;
  }
}

function isExportedDecl(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  if (mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return true;
  let p = node.parent;
  while (p && !ts.isSourceFile(p)) {
    if (ts.isVariableStatement(p)) {
      const m = ts.getModifiers(p);
      return !!(m && m.some((x) => x.kind === ts.SyntaxKind.ExportKeyword));
    }
    p = p.parent;
  }
  return false;
}

const isFnLike = (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)
  || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) || ts.isConstructorDeclaration(n);

/** `require('x')` / `import('x')` 里的模块名（不是这两种形态就返回 null）。 */
function moduleOfRequire(node) {
  if (!ts.isCallExpression(node)) return null;
  const isReq = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  if (!isReq && !isDyn) return null;
  const a = node.arguments[0];
  return a && ts.isStringLiteral(a) ? a.text : null;
}

/**
 * 单文件分析（**按作用域**，不是按文件）。
 * 按作用域是关键：`const src = readFileSync(...)` 写在某个 test 块里，只该污染那个块；
 * 早先按文件污染时 regression-media 一份就被算成 3475 条——那是量错了，不是真有那么多文本闸。
 */
function analyzeSource(sf, imported) {
  const importedTainted = imported.read;
  const importedAssert = imported.assert;
  const readerLocalNames = new Set(); // 值可追溯到 node:fs 读 API 的本地名（含 as 改名）
  const fsNamespaceNames = new Set(); // node:fs 命名空间/默认导入的本地名（fs / fsp / promises…）
  const assertLocalNames = new Set(); // 从 node:assert 绑进来的本地名（含默认 / 命名空间 / 具名 / 改名）
  const importsFrom = [];             // 跨文件传播用：[{ spec, names: [{ imported, local }] }]
  const reexports = [];               // re-export 桶：[{ spec, star?, names? }]
  const localReexports = [];          // `export { a as b }`（无 from）：[{ from, as }]
  const unresolvedHints = [];         // 相对路径的引用（由调用处判断解析得到解析不到）

  for (const st of sf.statements) {
    // ① import 声明
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const clause = st.importClause;
      if (spec.startsWith('.')) unresolvedHints.push(spec);
      if (!clause) continue;
      const isFsMod = FS_MODULES.has(spec);
      const isAssertMod = ASSERT_MODULES.has(spec);
      if (clause.name) {
        if (isAssertMod) assertLocalNames.add(clause.name.text);
        else if (isFsMod) fsNamespaceNames.add(clause.name.text);  // import fs from 'node:fs'
        else importsFrom.push({ spec, names: [{ imported: 'default', local: clause.name.text }] });
      }
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        if (isAssertMod) assertLocalNames.add(nb.name.text);
        else if (isFsMod) fsNamespaceNames.add(nb.name.text);  // import * as fsp from 'node:fs/promises'
        else importsFrom.push({ spec, names: [{ imported: '*', local: nb.name.text }] });
      }
      if (nb && ts.isNamedImports(nb)) {
        const names = nb.elements.map((el) => ({ imported: (el.propertyName || el.name).text, local: el.name.text }));
        if (isFsMod) { for (const n of names) if (FS_CONTENT_READERS.has(n.imported)) readerLocalNames.add(n.local); }
        else if (isAssertMod) { for (const n of names) if (!ASSERT_NON_FN.has(n.imported)) assertLocalNames.add(n.local); }
        else importsFrom.push({ spec, names });
      }
      continue;
    }
    // ② export … from './x.js'（re-export 桶）与 export { a as b }
    if (ts.isExportDeclaration(st)) {
      const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (spec && spec.startsWith('.')) unresolvedHints.push(spec);
      if (spec) {
        if (!st.exportClause) reexports.push({ spec, star: true });
        else if (ts.isNamedExports(st.exportClause)) {
          reexports.push({ spec, names: st.exportClause.elements.map((el) => ({ imported: (el.propertyName || el.name).text, local: el.name.text })) });
        } else if (ts.isNamespaceExport(st.exportClause)) {
          // `export * as ns from './x.js'`：整包转发，命名空间成员调用照样能读源码。
          reexports.push({ spec, star: true, ns: st.exportClause.name.text });
        }
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) localReexports.push({ from: (el.propertyName || el.name).text, as: el.name.text });
      }
    }
  }

  // 每层作用域两本名字：vars＝值追得到文件内容的名字（读那半）；afns＝调用它就等于下了一条断言的名字
  // （断言那半）。两半用**同一套**作用域链与不动点，就是这一轮要修的「不对称」：
  // 返工前读那半会传播（本地包装函数 / 跨文件 helper / re-export 桶都追得过去），断言那半只认
  // 「本文件直接从 node:assert 绑进来的名字」——于是本地包一层 `const must = (c) => { assert.ok(c) }`
  // 就把 5 条读源码断言从文本账里抹掉、还给行为账 +1（实测：文本 5→0、行为 3→4，闸打印「棘轮通过」）。
  const newScope = (parent) => ({ vars: new Set(), afns: new Set(), parent });
  const lookup = (scope, name, key = 'vars') => { for (let s = scope; s; s = s.parent) if (s[key].has(name)) return true; return false; };

  const isReadCall = (node, scope) => {
    if (!ts.isCallExpression(node)) return false;
    const name = calleeName(node.expression);
    if (!name) return false;
    if (readerLocalNames.has(name)) return true;   // import { readFileSync as rd } from 'node:fs'（含解构、require）
    // ★名字表只对**成员访问**生效（`fs.readFileSync(...)` / `fsx.promises.readFile(...)`）。
    //   裸标识符不许只凭名字算数：FS_CONTENT_READERS 里有 `read` 这种极常见的短名，
    //   一个恰好叫 read 的局部助手就会被当成读文件。真踩过——
    //   unit/system-health-route.test.ts 里 `const read = async (id) => …callHealth(ADMIN)…`
    //   调的是 HTTP 路由、一处文件都不读，整块 19 条行为断言被记成源码文本断言、把棘轮顶红。
    //   裸标识符的正当出处只有两条：从 node:fs 绑进来（上一行），或被污点传播认领（下一行）。
    if (isMemberCallee(node.expression) && FS_CONTENT_READERS.has(name)) return true;
    return lookup(scope, name);                    // 本文件/跨文件的包装函数
  };

  /**
   * 子树里出现任何「文件内容」来源就算脏（读完再 .replace()/String() 照样脏）。
   * 属性名**不下探**：`assert.equal(x.src, 1)` 里的 `src` 是个属性名，不是作用域里那个脏变量
   * （返工前遍历整棵子树、见到同名 Identifier 就判脏，于是作用域里有个 src 时这类行为断言被误记成文本断言）。
   */
  const isTaintedExpr = (node, scope) => {
    let hit = false;
    const walk = (n) => {
      if (hit || !n) return;
      if (ts.isCallExpression(n) && isReadCall(n, scope)) { hit = true; return; }
      if (ts.isIdentifier(n) && lookup(scope, n.text)) { hit = true; return; }
      if (ts.isPropertyAccessExpression(n)) { walk(n.expression); return; }       // 只看被访问的对象，不看属性名
      if (ts.isPropertyAssignment(n)) { walk(n.initializer); return; }            // { src: 1 } 里的键不是变量引用
      if (ts.isQualifiedName(n)) { walk(n.left); return; }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return hit;
  };

  /**
   * 这个调用是不是**一条断言**。四条判据，从窄到宽：
   *   ① 名字从 node:assert 绑进来（默认 / 命名空间 / 具名 / 改名 / require）；
   *   ② 名字在作用域链的 afns 里——本文件的包装函数、跨文件 import 进来的断言 helper、
   *      经 re-export 桶转发的都在这里，与读那半共用同一条传播链；
   *   ③ 成员访问链上出现 `.assert.`（t.assert.ok 这种 TestContext 断言面，按形状认）；
   *   ④ 兜底的 /^assert$/i（断言对象经别处转发时至少还认得出来）。
   */
  const isAssertCall = (node, scope) => {
    if (!ts.isCallExpression(node)) return false;
    const rootName = rootIdentifier(node.expression);
    if (rootName && assertLocalNames.has(rootName)) return true;
    if (rootName && lookup(scope, rootName, 'afns')) return true;
    if (hasAssertMember(node.expression)) return true;
    return !!(rootName && /^assert$/i.test(rootName));
  };

  /**
   * 这个表达式的**值**是不是一个断言函数（不是「调用了断言」，是「它本身就是那个函数」）。
   * 只认两种最直白的形态：
   *   · `assert.ok`——断言对象上的一个成员；
   *   · `assert.ok.bind(x)`——经 bind 转手（call/apply 是当场就调，不返回函数，故不认）。
   * 认不出的一律不猜——猜就又回到白名单了；认不出的那些由「运行期才挑被调对象」那条默认拒绝接住。
   */
  const isAssertValued = (expr, scope) => {
    let e = expr;
    while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))) e = e.expression;
    if (!e) return false;
    if (ts.isPropertyAccessExpression(e)) {
      const r = rootIdentifier(e);
      return !!(r && (assertLocalNames.has(r) || lookup(scope, r, 'afns') || /^assert$/i.test(r)));
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'bind') {
      return isAssertValued(e.expression.expression, scope);
    }
    return false;
  };

  /** 子树里有没有断言调用（用来判断「这个函数一被调用就等于下了一条断言」）。 */
  const containsAssert = (node, scope) => {
    let hit = false;
    const walk = (n) => {
      if (hit || !n) return;
      if (ts.isCallExpression(n) && isAssertCall(n, scope)) { hit = true; return; }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return hit;
  };

  const exportedTainted = new Set();
  const exportedAssert = new Set();
  // 「被调对象是运行期才挑出来的、而且实参带读源码污点」的调用。判据认不出它到底是不是断言，
  //   **所以不猜**——原样报出来让人签字。这就是「认不出所以放过」那一支不存在的落地形式。
  const hidden = [];
  let asserts = 0;
  let allAsserts = 0; // 断言总条数（含行为断言）——文本断言的「分母」，见下面 countTextGates 的双账本说明

  /** 只在**本层**收声明：不下探嵌套函数体（那是下一层的作用域）。 */
  function collectDecls(node, scope, isRoot) {
    if (!isRoot && isFnLike(node)) {
      // 函数**声明本身**属于本层（`export function readSrc(){ return readFileSync(…) }` 让 readSrc
      // 在本层成为一个读源码函数，也是它被别的文件 import 后能继续传播的唯一来源）；
      // 它的函数体属于下一层，这里不下探。
      // 早先这里是无条件 return，于是所有 `export function` 形态的读源码 helper 都没被登记——
      // 而 apps/backend/test/regression-helpers.ts 的九个读源码函数全是这个形态，等于跨文件传播整条断了。
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        if (isTaintedExpr(node.body, scope)) {
          scope.vars.add(node.name.text);
          if (isExportedDecl(node)) exportedTainted.add(node.name.text);
        }
        // 断言那半同款：函数体里下了断言，那这个函数名本身就是一条断言的转发点。
        if (containsAssert(node.body, scope)) {
          scope.afns.add(node.name.text);
          if (isExportedDecl(node)) exportedAssert.add(node.name.text);
        }
      }
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      const body = (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init.body : init;
      // `const assert = require('node:assert')` —— 断言绑定的 CJS 形态。
      const reqMod = moduleOfRequire(init);
      if (reqMod && ASSERT_MODULES.has(reqMod) && ts.isIdentifier(node.name)) assertLocalNames.add(node.name.text);
      if (reqMod && ASSERT_MODULES.has(reqMod) && ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (!ASSERT_NON_FN.has(imported)) assertLocalNames.add(el.name.text);
        }
      }
      // `const fs = require('node:fs')` / `const { readFileSync } = require('fs')` /
      // `const { readFileSync, read: rd } = fs` —— 读 API 的 CJS 与解构形态。
      //   这三条是随「裸标识符不再靠名字表认」一起补的：收紧那一侧之前，先把真的读补齐，
      //   否则收紧就成了弱化（铁律 0）。
      if (reqMod && FS_MODULES.has(reqMod) && ts.isIdentifier(node.name)) fsNamespaceNames.add(node.name.text);
      const fromFsNs = (reqMod && FS_MODULES.has(reqMod))
        || (ts.isIdentifier(init) && fsNamespaceNames.has(init.text))
        || (ts.isPropertyAccessExpression(init) && ts.isIdentifier(init.expression)
            && fsNamespaceNames.has(init.expression.text) && init.name.text === 'promises');
      if (fromFsNs && ts.isIdentifier(node.name)) fsNamespaceNames.add(node.name.text);
      if (fromFsNs && ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (FS_CONTENT_READERS.has(imported)) readerLocalNames.add(el.name.text);
        }
      }
      // `const must = (cond) => { assert.ok(cond); }` —— 断言转发的箭头 / 函数表达式形态。
      if (ts.isIdentifier(node.name) && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        && containsAssert(init.body, scope)) {
        scope.afns.add(node.name.text);
        if (isExportedDecl(node)) exportedAssert.add(node.name.text);
      }
      // `const bound = assert.ok.bind(null)` —— 断言函数被**别名接走**的形态。
      //   上面那条只认「函数体里下了断言」，认不出「这个值本身就是个断言函数」；
      //   于是 bound(SRC.includes(…)) 的被调是个普通名字，形状判据也看不出异常，两边都漏。
      //   2026-09-10 语料实测：这一种是五个漏洞里唯一**没法靠形状**认出来的，只能靠值传播。
      if (ts.isIdentifier(node.name) && isAssertValued(init, scope)) {
        scope.afns.add(node.name.text);
        if (isExportedDecl(node)) exportedAssert.add(node.name.text);
      }
      if (ts.isIdentifier(node.name) && isTaintedExpr(body, scope)) {
        scope.vars.add(node.name.text);
        if (isExportedDecl(node)) exportedTainted.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name) && isTaintedExpr(init, scope)) {
        for (const el of node.name.elements) if (ts.isIdentifier(el.name)) scope.vars.add(el.name.text);
      }
    }
    // let src; … src = readFileSync(…)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(node.left) && isTaintedExpr(node.right, scope)) scope.vars.add(node.left.text);
    ts.forEachChild(node, (c) => collectDecls(c, scope, false));
  }

  /** 进一层作用域：先在本层跑到不动点（声明可能后于使用），再数断言、再下探嵌套函数。 */
  function enterScope(node, parentScope, isSourceRoot) {
    const scope = newScope(parentScope);
    for (let round = 0; round < 4; round++) {
      const before = scope.vars.size + scope.afns.size;
      collectDecls(node, scope, true);
      if (scope.vars.size + scope.afns.size === before) break;
    }
    const walk = (n, isRoot) => {
      if (!n) return;
      if (!isRoot && isFnLike(n)) { enterScope(n.body || n, scope, false); return; }
      if (ts.isCallExpression(n) && isAssertCall(n, scope)) {
        allAsserts += 1;
        // 算「文本断言」的两条路：
        //   · 断言的**入参**追得到文件内容（`assert.ok(SRC.includes(…))`、`must(SRC.includes(…))`）；
        //   · 或者被调用的这个名字**自己既读源码又断言**（`const check = (p) => { assert.ok(readFileSync(p).includes(…)) }`）
        //     ——那样每调一次就是一处源码文本闸，尽管实参只是个路径。
        const rootName = rootIdentifier(n.expression);
        const readerCallee = !!(rootName && lookup(scope, rootName));
        if (readerCallee || n.arguments.some((a) => isTaintedExpr(a, scope))) asserts += 1;
      } else if (ts.isCallExpression(n)) {
        // —— 默认拒绝：被调对象是运行期才挑出来的，判据认不出它是不是断言 ——
        //   四条判据全都落在**被调链的根标识符名字**上，所以旁路必然长这样：
        //   把断言函数藏进容器 / 三元 / 另一个调用的返回值里，再取出来调。
        //   这里不去猜它是不是断言（猜＝回到白名单），只把它连同位置报出来，由人签字。
        //   加「实参带读源码污点」这个条件不是放宽：一条源码文本断言必然要消费读出来的内容，
        //   不带污点的运行期调用（`handlers[k](req)` 这类）跟本闸无关，拖来签字是滥用。
        let callee = n.expression;
        while (ts.isParenthesizedExpression(callee) || ts.isNonNullExpression(callee) || ts.isAsExpression(callee)) {
          callee = callee.expression;
        }
        const runtimePicked = ts.isElementAccessExpression(callee)
          || ts.isConditionalExpression(callee)
          || ts.isCallExpression(callee);
        if (runtimePicked && n.arguments.some((a) => isTaintedExpr(a, scope))) {
          let line = 0;
          try { line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1; } catch { /* 合成节点没有位置 */ }
          let text = '(?)';
          try { text = n.expression.getText(sf).replace(/\s+/g, ' ').slice(0, 80); } catch { /* 同上 */ }
          hidden.push({ line, text });
        }
      }
      ts.forEachChild(n, (c) => walk(c, false));
    };
    walk(node, true);
    return scope;
  }

  const top = newScope(null);
  for (const n of importedTainted) top.vars.add(n);
  for (const n of importedAssert) top.afns.add(n);
  const rootScope = enterScope(sf, top, true);

  // `export { readSrc }` / `export { must }`（无 from）：本层脏就跟着导出，两半各走各的账。
  for (const e of localReexports) {
    if (rootScope.vars.has(e.from) || top.vars.has(e.from)) exportedTainted.add(e.as);
    if (rootScope.afns.has(e.from) || top.afns.has(e.from)) exportedAssert.add(e.as);
  }
  // `export default readFileSync(...)` / `export default readSrc`
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals && isTaintedExpr(st.expression, top)) exportedTainted.add('default');
  }

  return { asserts, allAsserts, hidden, exportedTainted, exportedAssert, importsFrom, reexports, unresolvedHints };
}

/** './regression-helpers.js' → 同目录的真身（.ts / .mts / .mjs / index.*）。解析不到返回 null。 */
function resolveLocal(fromDir, spec) {
  const base = path.resolve(fromDir, spec);
  const stripped = base.replace(/\.[cm]?js$/, '');
  const cands = [];
  for (const ext of RESOLVE_EXTS) { cands.push(stripped + ext); cands.push(base + ext); }
  cands.push(base);
  for (const ext of RESOLVE_EXTS) cands.push(path.join(base, 'index' + ext));
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* 下一个候选 */ }
  }
  return null;
}

/**
 * 全量统计。root＝仓库根（夹具跑用 --root 指到临时目录）。
 *
 * 跨文件传播跑**不动点**而不是固定两轮：返工前是「先算各文件导出、再重算一遍」的两轮，
 * 于是 `export { readSrc } from './deep.js'` 这种 re-export 桶整条断链——实测经桶写的 3 条读源码断言
 * 不但没进文本账，还被记进了「只许涨」的行为分母（等于给绕过路径发奖励）。现在桶也参与传播，
 * 读那半与断言那半**共用这同一张图**（exportsByFile 每份文件记 read / assert 两本导出）。
 * 传播图的宇宙**不外扩到统计范围之外**——理由见下面 universe 那段；「把 helper 搬去 src/ 再 import 回来」
 * 这条路量具确实跟不过去，如实记在 outOfScope 里报出来，别把这句读成「外扩了也接得上」。
 *
 * 返回**双账本**：total（文本断言）与 behavior（断言总数 − 文本断言）。
 * 为什么必须两本一起报：单看「文本断言只许降」这一本，最省事的降法是把断言整条删掉——
 * 那不是「转成行为断言」，那是拆门禁。两本账一起看，删断言会让 behavior 也掉下去，当场露馅。
 * 两本账的**统计范围必须一致**（都取 SCAN_SPECS），否则「搬出范围」这条比删更省事的路没人看着。
 */
export function countTextGates(root = SELF_ROOT) {
  const scope = resolveScope(root);

  // 传播图的宇宙 = **统计范围内的文件本身**，不外扩。
  // 为什么不顺着相对引用一路扩到 apps/backend/src：那边的「读文件」多半是产品自己在读它自己写的
  // 数据文件（配置/存档/缓存），拿它去断结果是**正经的行为断言**。实测外扩一次，50 份测试的计数
  // 集体上跳（backup-scheduler 0→47、mcp-http-client 0→30…），那是把行为断言误判成文本断言。
  // 代价是「把读源码 helper 搬去 src/ 再 import 回来」这条路量具跟不过去——如实记在 outOfScope 里报出来，
  // 不假装算清了。
  const parsed = new Map();   // abs -> ts.SourceFile
  const unresolved = [];      // 相对引用在盘上找不到对应文件（如实报出来）
  const outOfScope = [];      // 相对引用指向统计范围之外（taint 追不过去，如实报出来）
  const parse = (abs) => {
    if (parsed.has(abs)) return parsed.get(abs);
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { parsed.set(abs, null); return null; }
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, scriptKindOf(abs));
    parsed.set(abs, sf);
    return sf;
  };

  const NO_IMPORTS = { read: new Set(), assert: new Set() };
  const universe = new Set(scope.files);
  for (const f of scope.files) {
    const sf = parse(f);
    if (!sf) continue;
    for (const spec of analyzeSource(sf, NO_IMPORTS).unresolvedHints) {
      const target = resolveLocal(path.dirname(f), spec);
      const rel = path.relative(root, f).split(path.sep).join('/');
      if (!target) { unresolved.push({ file: rel, spec }); continue; }
      if (!universe.has(target)) outOfScope.push({ file: rel, spec });
    }
  }

  // 不动点：谁的入边变了就重算谁（re-export 桶让链路可以任意长，固定轮数会算不完）。
  // 每份文件的导出记**两本**：read＝读源码的名字，assert＝调用它就等于下一条断言的名字。
  // 两本共用同一张传播图（同一套 import / re-export 边），这就是「让断言那半复用读那半的传播机制」。
  const exportsByFile = new Map([...universe].map((f) => [f, { read: new Set(), assert: new Set() }]));
  const dependents = new Map(); // target -> Set(依赖它的文件)
  const depsOf = new Map();     // file -> [{ target, kind:'import'|'reexport', names?, star? }]
  for (const f of universe) {
    const sf = parse(f);
    if (!sf) { depsOf.set(f, []); continue; }
    const a = analyzeSource(sf, NO_IMPORTS);
    const list = [];
    for (const im of a.importsFrom) {
      if (!im.spec.startsWith('.')) continue;
      const target = resolveLocal(path.dirname(f), im.spec);
      if (target && universe.has(target)) list.push({ target, kind: 'import', names: im.names });
    }
    for (const re of a.reexports) {
      const target = resolveLocal(path.dirname(f), re.spec);
      if (target && universe.has(target)) list.push({ target, kind: 'reexport', names: re.names, star: re.star });
    }
    depsOf.set(f, list);
    for (const d of list) {
      if (!dependents.has(d.target)) dependents.set(d.target, new Set());
      dependents.get(d.target).add(f);
    }
  }

  const EMPTY_EXPORTS = { read: new Set(), assert: new Set() };
  const knownOf = (f) => {
    const known = { read: new Set(), assert: new Set() };
    for (const d of depsOf.get(f) || []) {
      if (d.kind !== 'import') continue;
      const exp = exportsByFile.get(d.target) || EMPTY_EXPORTS;
      for (const kind of ['read', 'assert']) {
        for (const n of d.names) if (exp[kind].has(n.imported) || (n.imported === '*' && exp[kind].size)) known[kind].add(n.local);
      }
    }
    return known;
  };
  const exportsOf = (f) => {
    const sf = parse(f);
    if (!sf) return { read: new Set(), assert: new Set() };
    const a = analyzeSource(sf, knownOf(f));
    const exp = { read: new Set(a.exportedTainted), assert: new Set(a.exportedAssert) };
    for (const d of depsOf.get(f) || []) {
      if (d.kind !== 'reexport') continue;
      const upstream = exportsByFile.get(d.target) || EMPTY_EXPORTS;
      for (const kind of ['read', 'assert']) {
        if (d.star) { for (const n of upstream[kind]) exp[kind].add(n); continue; }
        for (const n of d.names || []) if (upstream[kind].has(n.imported)) exp[kind].add(n.local);
      }
    }
    return exp;
  };

  const sameExports = (a, b) => ['read', 'assert'].every((k) => a[k].size === b[k].size && [...a[k]].every((n) => b[k].has(n)));
  let work = new Set(universe);
  for (let round = 0; round < 64 && work.size; round++) {
    const next = new Set();
    for (const f of work) {
      const exp = exportsOf(f);
      if (sameExports(exp, exportsByFile.get(f))) continue;
      exportsByFile.set(f, exp);
      for (const dep of dependents.get(f) || []) next.add(dep);
    }
    work = next;
  }

  const byFile = {};
  const hiddenList = [];   // 「被调对象运行期才挑、实参带污点」的调用，逐条报出来等签字
  let total = 0;
  let allAsserts = 0;
  for (const f of scope.files) {
    const sf = parse(f);
    if (!sf) continue;
    const r = analyzeSource(sf, knownOf(f));
    const rel = path.relative(root, f).split(path.sep).join('/');
    allAsserts += r.allAsserts;
    if (r.asserts > 0) { byFile[rel] = r.asserts; total += r.asserts; }
    for (const h of r.hidden || []) hiddenList.push({ file: rel, line: h.line, text: h.text });
  }
  hiddenList.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return {
    scannedFiles: scope.files.length,
    perSpec: scope.perSpec,
    total,
    byFile,
    allAsserts,
    hiddenList,
    behavior: allAsserts - total,
    unresolved,
    outOfScope: outOfScope.length,
    scannedList: scope.files.map((f) => path.relative(root, f).split(path.sep).join('/')),
    universeFiles: universe.size,
  };
}

// ── 类型抑制点台账（C26·随测试目录类型检查一起立）────────────────────────────────
// 为什么和文本闸量具放在同一份文件里：两者共用同一套「列文件 + 过 TS 的词法/语法」的底子，
// 也共用同一份基线（scripts/textgate-baseline.json），**更共用同一份 SCAN_SPECS 范围**。
// 分两份产物＝两处各更新一半、必失同步；两个范围＝两本账互相看不住对方（返工前正是这个病）。
//
// 只给 `@ts-expect-error` 上棘轮＝封了一扇门开了另一扇：仓库今天 test 目录已有几十处 `as any`，
// 在那个基数上再加十条谁也看不见。所以这里把**能让类型检查闭嘴的几种常见写法**放进同一本账：
//   · 注释指令：@ts-expect-error / @ts-ignore / @ts-nocheck（用 TS 自己的扫描器认注释 token，
//     不是 grep——写在字符串字面量里的同名文字不算数，写在 /* */ 里的算数）；
//   · 断言表达式：`x as any`（含 `<any>x` 旧式）与 `x as unknown as T`（绕开不兼容检查的标准手法）。
// 已知**不在**本账里（这是事实清单，不是「除此之外都覆盖了」）：把参数/返回值直接标注成 any 的声明、
// 用 `satisfies` 放宽、以及「干脆删掉那条报错的断言」——前两者由 tsconfig 的 noImplicitAny/strict 管，
// 最后一条由文本断言与行为断言的条数棘轮管（删断言会让那两个数掉下去，掉下去要更新基线、更新要写理由）。

/** 全量抑制点统计。返回 { scannedFiles, totals, byFile }（byFile 只收非零项）。 */
export function countSuppressions(root = SELF_ROOT) {
  const scope = resolveScope(root);
  const totals = { expectError: 0, tsIgnore: 0, tsNocheck: 0, asAny: 0, asUnknownAs: 0 };
  const byFile = {};
  for (const f of scope.files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const c = countSuppressionsInFile(f, text);
    const sum = Object.values(c).reduce((a, b) => a + b, 0);
    if (!sum) continue;
    byFile[path.relative(root, f).split(path.sep).join('/')] = c;
    for (const k of Object.keys(totals)) totals[k] += c[k];
  }
  return { scannedFiles: scope.files.length, perSpec: scope.perSpec, totals, byFile };
}

function countSuppressionsInFile(absPath, srcText) {
  const out = { expectError: 0, tsIgnore: 0, tsNocheck: 0, asAny: 0, asUnknownAs: 0 };
  // ① 注释指令：走 TS 扫描器，只认真正的注释 token。
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, ts.LanguageVariant.Standard, srcText);
  for (;;) {
    const kind = scanner.scan();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    const text = scanner.getTokenText();
    if (/@ts-expect-error/.test(text)) out.expectError += 1;
    if (/@ts-ignore/.test(text)) out.tsIgnore += 1;
    if (/@ts-nocheck/.test(text)) out.tsNocheck += 1;
  }
  // ② 断言表达式：走 AST，字符串里写着 "as any" 的不算。
  const sf = ts.createSourceFile(absPath, srcText, ts.ScriptTarget.Latest, true, scriptKindOf(absPath));
  const isAnyType = (t) => t && t.kind === ts.SyntaxKind.AnyKeyword;
  const isUnknownType = (t) => t && t.kind === ts.SyntaxKind.UnknownKeyword;
  const walk = (n) => {
    if (!n) return;
    if (ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)) {
      if (isAnyType(n.type)) out.asAny += 1;
      // `x as unknown as T`：外层那个 as 的表达式本身是「as unknown」
      const inner = n.expression;
      if ((ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) && isUnknownType(inner.type)) out.asUnknownAs += 1;
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

if (process.argv[1] && process.argv[1].endsWith('textgate-count.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  const r = countTextGates(root);
  const s = countSuppressions(root);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ...r, suppressions: s }, null, 2));
  else {
    for (const [f, n] of Object.entries(r.byFile).sort((a, b) => b[1] - a[1])) console.log(String(n).padStart(5), f);
    console.log(`\n扫描 ${r.scannedFiles} 份（范围 ${Object.entries(r.perSpec).map(([k, v]) => `${k}=${v}`).join(' · ')}）`);
    console.log(`断言合计 ${r.allAsserts} 条＝文本断言 ${r.total} + 行为断言 ${r.behavior}`);
    console.log(`传播图 ${r.universeFiles} 份 · 相对引用解析不到 ${r.unresolved.length} 处 · 指向范围外 ${r.outOfScope} 处`);
    console.log(`类型抑制点（同一范围 ${s.scannedFiles} 份）：` + Object.entries(s.totals).map(([k, v]) => `${k}=${v}`).join(' · '));
  }
}
