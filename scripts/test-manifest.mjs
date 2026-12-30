#!/usr/bin/env node
// RWR-B00 · 测试资产清单（test-manifest）——消除「单文件通过即代表仓库通过」的假绿。
// 规则：按明确目录/命名发现全部测试资产，每项归属唯一套件；零字节、归属多于一个套件、
// 数量跌破基线、目录里的孤儿（不匹配任何套件规则的测试文件）都判错。
// 产物：scripts/test-manifest.report.json（机器可读）+ 控制台摘要；退出码即结论。
// T154（2026-09-06）三件事：① 后端 test 目录**递归**入册（unit/security/jobs/runtime/storage/contract/windows/fault
//   八个子目录的 .test.ts 此前全在册外＝清单只数了一半）；② 每条加 runner 字段（谁在跑它·两个真源现读），
//   ci 级却映射不到任何运行器＝「登记未接线」判红；③ 基线改棘轮（只涨不降·硬地板仍在）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isParallelCandidate } from '../apps/backend/test/_iso-guard.mjs'; // 「归不归 e2e 并行门禁跑」唯一真源（与编排器同一把尺）
import { isStale } from './legacy-stale.mjs'; // 「哪几份历史独立检查处在隔离态」唯一真源（与 run-legacy-tests.mjs 同一份名单）

// --root <目录>：在仓库副本/夹具上跑（单测验「删一支测试就变红」时用，绝不去动真工作树）。默认＝本仓根。
const selfRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootArg = process.argv.indexOf('--root');
const root = rootArg >= 0 && process.argv[rootArg + 1] ? path.resolve(process.argv[rootArg + 1]) : selfRoot;
const reportPath = path.join(root, 'scripts', 'test-manifest.report.json');
// --report <文件>：这一趟把**产物**写到别处（默认＝仓库里那份）。
//   为什么要有它：仓库那份是共享件（textgate-gate 拿它当分母对账、weekly 也读），
//   而单测在模块顶层 spawn 本脚本去写它——同一趟 npm test 里读的人正开着它，写就挂成
//   `UNKNOWN: unknown error, open …report.json`，报文却是「清单发现问题」，把人往错处引
//   （2026-09-08 实测踩到）。单测各写各的临时文件，npm test 全程就没有写方了。
//   **只挪「往哪写」，不挪「跟谁比」**：下面的棘轮基线照旧读 reportPath 那份仓库报告——
//   若连基线也跟着挪走，测试首跑读不到旧报告就退回硬地板，「只涨不降」那道闸会被悄悄削弱。
const outArg = process.argv.indexOf('--report');
const outPath = outArg >= 0 && process.argv[outArg + 1] ? path.resolve(process.argv[outArg + 1]) : reportPath;

// 硬地板（文档审计值：引擎标准 133 / 引擎独立 7 / 后端根独立 25 / 后端 test 目录 25 / 前端 1）。
// 只把「下降或孤儿」当错误，不把数字当上限——新增测试只会让计数上涨。
// T152：后端 test 目录只数**真测试**；工具件（regression-helpers / _ 前缀的启动器·守卫·探针·冒烟脚手架）
//   归 suite=backend-tool、level=tool 另计——仍登记在册（零字节/丢失照样报错），只是不冒充「一支测试」。
// T154：硬地板一个数字都没动，另叠一层棘轮（见下方 BASELINE）——地板管「历史最低不许破」，棘轮管「今天比昨天不许少」。
const FLOOR = { engineStd: 133, engineLegacy: 6, backendRoot: 25, backendTest: 25, frontend: 1 };

// 棘轮：取「上次入库报告里的 ratchet」与硬地板的较大者。只涨不降——删一支测试当场红。
//   关键顺序：**先读旧报告再写新报告**，否则脚本会先把旧值冲掉、第二次跑就自己给自己降了基线（假绿）。
//   backendTool 有意不设棘轮：工具件改名/合并是正常演化（T146 把 5 支 _smoke_* 改名成 e2e-customers-*，
//   一改就从 10 掉到 5），给它上棘轮＝逼着后人为了过闸而留废文件。
let prevRatchet = {};
try {
  prevRatchet = JSON.parse(fs.readFileSync(reportPath, 'utf8')).ratchet || {};
} catch {
  /* 首次跑 / 报告损坏：退回硬地板，不假红也不假绿 */
}
const BASELINE = Object.fromEntries(Object.keys(FLOOR).map((k) => [k, Math.max(FLOOR[k], Number(prevRatchet[k]) || 0)]));

const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'dist', '.git']);
/**
 * 列目录里的文件。recursive:true 时下探子目录（跳过 SKIP_DIRS）。
 * filter 只判**文件名**——目录名不套 filter，否则子目录一律进不去。
 */
function listDir(dir, filter, { recursive = false } = {}) {
  try {
    const out = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isFile()) {
        if (filter(d.name)) out.push(p);
      } else if (recursive && d.isDirectory() && !SKIP_DIRS.has(d.name)) {
        out.push(...listDir(p, filter, { recursive }));
      }
    }
    return out;
  } catch {
    return [];
  }
}
const rel = (p) => path.relative(root, p).split(path.sep).join('/');
const sizeOf = (p) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
};

const engineStd = listDir(path.join(root, 'engine/tests'), (n) => /^test_.*\.py$/.test(n));
const engineLegacy = listDir(path.join(root, 'engine'), (n) => /^_.*test.*\.py$/.test(n));
const backendRoot = listDir(path.join(root, 'apps/backend'), (n) => /^_.*_test\.ts$/.test(n));
// T154：递归。子目录的 .test.ts（unit/security/jobs/runtime/storage/contract/windows/fault）此前一个都没入册。
const backendTestAll = listDir(path.join(root, 'apps/backend/test'), (n) => /\.(ts|mjs)$/.test(n), { recursive: true });
// 工具件≠测试：共享 helper、隔离启动器/守卫（_ 前缀）、探针 _probe_*、冒烟脚手架 _smoke_* 都不是「一支测试」，
// 计进 backendTest 会把基线撑成假数（「登记了 88 支测试」其实只有 81 支真断言）。
// 限定「不以 .test.ts 结尾」——防有人拿 _ 前缀把真测试藏成工具件。
// T154 追加目录条款（同一把尺，只是从顶层扩到子目录）：test/**/fixtures/**（被测试当素材用的桩件）与
//   test/manual/**（要真密钥的手动测速探针）一律 tool——它们不是「一支测试」，计进 backendTest 同样是假数。
const isToolFile = (p) => {
  const n = path.basename(p);
  const relp = rel(p);
  if (/\/fixtures\//.test(relp) || /\/test\/manual\//.test(relp)) return true;
  return n === 'regression-helpers.ts' || (n.startsWith('_') && !n.endsWith('.test.ts'));
};
const backendTest = backendTestAll.filter((p) => !isToolFile(p));
const backendTools = backendTestAll.filter(isToolFile);
const frontendTest = listDir(path.join(root, 'apps/frontend/test'), (n) => /\.test\.ts$/.test(n));

// 孤儿检测：engine/tests 里既非 test_*.py 的 .py 会被 unittest discover 漏掉——判错防漏跑。
const engineOrphans = listDir(path.join(root, 'engine/tests'), (n) => n.endsWith('.py') && !/^test_.*\.py$/.test(n) && !n.startsWith('__'));

// 引擎独立检查里「临时渲染预览」类脚本登记为 daily（不进必需门禁，进每日/候选发布环境）。
const ENGINE_LEGACY_DAILY = new Set(['_vtest.py']);

// RWR-B00 审计：断言已落后于产品演化的历史独立检查——登记为 stale（隔离+注明归还卡片）。
// C26（2026-09-06）：这张表原本在本文件与 scripts/run-legacy-tests.mjs 里**各存一份**（逐字重复），
// 归还时改一处必漏另一处。现在收成唯一真源 scripts/legacy-stale.mjs，两处都 import 它。
// （真源没有放进本文件导出：本文件是顶层就跑活、跑完还会 process.exit 的脚本，
//   谁 import 它谁就顺带跑一遍全量清单——真源必须是一个「只有数据、没有副作用」的模块。）

// ── T154 runner 映射：一条测试到底谁在跑它。**两个真源现读**，绝不在这里手抄一份清单（抄了必漂）：
//   ① 后端 npm test 的 glob —— 现读 apps/backend/package.json 的 scripts.test；
//   ② e2e 并行门禁的发现规则 —— 现用 test/_iso-guard.mjs 导出的 isParallelCandidate（与编排器同一把尺）。
const beGlobs = (() => {
  let raw = '';
  for (const base of [root, selfRoot]) {
    try {
      raw = String(JSON.parse(fs.readFileSync(path.join(base, 'apps/backend/package.json'), 'utf8')).scripts?.test || '');
      if (raw) break;
    } catch {
      /* 夹具里没带 package.json 就退回本仓的真 glob，绝不因此把全仓判成「没人跑」 */
    }
  }
  return raw
    .split(/\s+/)
    .slice(1) // 去掉开头的 tsx
    .map((s) => s.replace(/^"|"$/g, ''))
    .filter((s) => s.startsWith('test/'))
    .map((g) => new RegExp('^apps/backend/' + g.replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*') + '$'));
})();
const inBackendGlob = (p) => beGlobs.some((re) => re.test(p));

/** 一条 entry 归谁跑。返回 'none' 表示没有任何运行器会碰它。 */
function runnerOf(e) {
  if (e.path === 'scripts/test-windows-native.ps1') return 'windows-native'; // verify required 在 Windows 构建后真跑
  if (e.suite === 'engine') return 'engine-discover'; // scripts/run-engine-tests.mjs（unittest discover）
  if (e.suite === 'engine-legacy' || e.suite === 'backend-legacy') return e.level === 'ci' ? 'legacy' : 'none'; // scripts/run-legacy-tests.mjs
  if (e.suite === 'frontend') return 'frontend'; // scripts/run-frontend-tests.mjs
  if (e.level === 'tool') return 'none'; // 工具件本就不该被谁「跑」
  if (e.suite === 'backend') {
    if (path.basename(e.path) === 'e2e-parallel.mjs') return 'verify'; // 编排器本体：verify required 直调 node test/e2e-parallel.mjs
    if (inBackendGlob(e.path)) return 'npm-test-glob'; // apps/backend 的 npm test
    if (e.path.startsWith('apps/backend/test/fault/')) return 'fault-tests'; // scripts/fault-tests.mjs
    if (isParallelCandidate(path.basename(e.path))) return 'e2e-parallel'; // apps/backend/test/e2e-parallel.mjs
    if (/^e2e-customers-t8|^_smoke_t8/.test(path.basename(e.path))) return 'verify'; // 客户交接冒烟被 verify 逐支点名直调（改名前的兜底）
  }
  return 'none';
}

const entries = [
  ...engineStd.map((p) => ({ path: rel(p), suite: 'engine', level: 'ci', platform: 'any', timeoutMs: 600_000, module: 'engine' })),
  ...engineLegacy.map((p) => ({
    path: rel(p),
    suite: 'engine-legacy',
    level: isStale(path.basename(p)) ? 'stale' : ENGINE_LEGACY_DAILY.has(path.basename(p)) ? 'daily' : 'ci',
    platform: 'any',
    timeoutMs: 300_000,
    module: 'engine',
  })),
  ...backendRoot.map((p) => ({
    path: rel(p),
    suite: 'backend-legacy',
    level: isStale(path.basename(p)) ? 'stale' : 'ci',
    platform: 'any',
    timeoutMs: 300_000,
    module: 'backend',
  })),
  ...backendTest.map((p) => ({ path: rel(p), suite: 'backend', level: 'ci', platform: 'any', timeoutMs: 900_000, module: 'backend' })),
  // 工具件：登记在册但不计测试（level=tool 不进任何跑测清单，只受零字节/丢失校验）
  ...backendTools.map((p) => ({ path: rel(p), suite: 'backend-tool', level: 'tool', platform: 'any', timeoutMs: 0, module: 'backend' })),
  ...frontendTest.map((p) => ({ path: rel(p), suite: 'frontend', level: 'ci', platform: 'any', timeoutMs: 120_000, module: 'frontend' })),
  { path: 'scripts/test-windows-native.ps1', suite: 'windows-native', level: 'ci', platform: 'win32', timeoutMs: 900_000, module: 'backend' },
];
for (const e of entries) e.runner = runnerOf(e);

// 必跑门禁真正跑得到的运行器（verify required 一趟下来会调起的那几个）。
const REQUIRED_RUNNERS = ['npm-test-glob', 'fault-tests', 'e2e-parallel', 'verify', 'engine-discover', 'legacy', 'frontend', 'windows-native'];

const counts = {
  engineStd: engineStd.length,
  engineLegacy: engineLegacy.length,
  backendRoot: backendRoot.length,
  backendTest: backendTest.length,
  backendTool: backendTools.length, // 工具件另计，不混进测试数（T152）
  frontend: frontendTest.length,
};

const errors = [];
const seen = new Map();
for (const e of entries) {
  const sz = sizeOf(path.join(root, e.path));
  if (sz === 0) errors.push(`零字节测试文件：${e.path}`);
  if (sz < 0) errors.push(`清单指向不存在的文件：${e.path}`);
  if (seen.has(e.path)) errors.push(`文件被登记进多个套件：${e.path}（${seen.get(e.path)} 与 ${e.suite}）`);
  else seen.set(e.path, e.suite);
}
for (const p of engineOrphans) errors.push(`engine/tests 孤儿（不匹配 test_*.py，unittest discover 会漏掉它）：${rel(p)}`);
for (const [k, min] of Object.entries(BASELINE)) {
  if (counts[k] < min) errors.push(`套件 ${k} 数量跌破基线（${counts[k]} < ${min}）——测试被删或未登记`);
}
// T154 登记未接线：ci 级却没有任何运行器会跑它＝「在册的假绿」。
//   stale / daily / tool 一律豁免——它们各有白纸黑字的理由（scripts/legacy-stale.mjs 的登记册、ENGINE_LEGACY_DAILY、工具件），
//   不分档地判红只会一上来就是几十条假红。
for (const e of entries) {
  if (e.level === 'ci' && e.runner === 'none') {
    errors.push(`登记未接线：${e.path} 在册却没有任何运行器会跑它（要么接进某个 runner，要么按 stale/daily/tool 如实降档并写清理由）`);
  }
}

const byRunner = entries.reduce((a, e) => ((a[e.runner] = (a[e.runner] || 0) + 1), a), {});
const report = {
  generatedAt: new Date().toISOString(),
  baseline: BASELINE,
  floor: FLOOR,
  // 棘轮写回：只涨不降；**失败跑一律不许把棘轮往下写**（否则「删了测试→红→再跑一次就绿」）。
  ratchet: Object.fromEntries(Object.keys(FLOOR).map((k) => [k, Math.max(BASELINE[k], errors.length ? 0 : counts[k])])),
  counts,
  total: entries.length,
  byLevel: entries.reduce((a, e) => ((a[e.level] = (a[e.level] || 0) + 1), a), {}),
  byRunner,
  // 「必跑门禁到底覆盖了哪些测试文件」的量具：去重前后各跑一次、对拍这个数组，丢一条都看得见。
  coveredByRequired: entries.filter((e) => REQUIRED_RUNNERS.includes(e.runner)).map((e) => e.path).sort(),
  errors,
  entries: entries.sort((a, b) => a.path.localeCompare(b.path)),
};
// 落盘＝先写临时件再改名：改名是原子的，读的人要么拿到旧的一整份、要么拿到新的一整份，
//   永远拿不到半份；写方也不必为了写去打开目标文件，别人正读着也挂不掉这一趟。
//   这一层管的是仓库那份**仍会被写**的场合（verify 的「清单」那一步、npm run test:inventory 手跑）——
//   半份 JSON 最坏的地方不是这里报错，是 textgate-gate 那条「拿清单当分母」的判据
//   把读裹在 try/catch 里，撞上半份就**整条一声不响地跳过**，闸照样打印通过。
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const tmpOut = outPath + '.tmp-' + process.pid;
fs.writeFileSync(tmpOut, JSON.stringify(report, null, 2));
try {
  fs.renameSync(tmpOut, outPath);
} catch (e) {
  try { fs.unlinkSync(tmpOut); } catch { /* 临时件已不在：无所谓，别拿它盖住真正的错 */ }
  throw e;
}

console.log(
  `[test-manifest] 共 ${entries.length} 项：engine=${counts.engineStd} engine-legacy=${counts.engineLegacy} backend-root=${counts.backendRoot} backend=${counts.backendTest} backend-tool=${counts.backendTool} frontend=${counts.frontend}（ci=${report.byLevel.ci || 0} daily=${report.byLevel.daily || 0} tool=${report.byLevel.tool || 0}）`,
);
console.log(
  `[test-manifest] 运行器归属：${Object.entries(byRunner).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' ')}（必跑门禁覆盖 ${report.coveredByRequired.length} 个文件）`,
);
if (errors.length) {
  console.error(`[test-manifest] ✖ ${errors.length} 个问题：`);
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
console.log('[test-manifest] ✓ 清单完整，无零字节/孤儿/重复登记/基线下降/登记未接线');
