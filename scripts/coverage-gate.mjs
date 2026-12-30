#!/usr/bin/env node
// RWR-B00 · 覆盖率门禁（2026-08-22 真实化·升级审查「无真实插桩仍返回成功」核验属实收口）：
// 用 Node 内置 V8 插桩（NODE_V8_COVERAGE·零新增依赖）真跑**全量后端套件**，统计
// apps/backend/src/{runtime,storage} 核心模块的行覆盖——任一文件 <90% 即失败（原任务卡阈值口径）。
// 口径诚实声明：tsx 分片先按 source map 还原原始 TS offset；同函数跨分片只认真实正计数，
//   文件内由最内层函数/range 决定原子区间，再把被覆盖原子触及的非空非注释行记为覆盖——仍是行级近似，不是 istanbul 语句级。
// T154（2026-09-06）：同一次插桩多算一份「全部 src/** 按目录行覆盖」写进报告，并立「只涨不降」基线。
//   核心目录那条 90% 硬线一个字没动——全目录统计是**另加**的一套口径，绝不拿它顶掉硬线。
//   另加 --from <分片目录>（离线口·喂桩分片给单测用，不真跑套件）与 --root <仓库副本>（在夹具上跑，不碰工作树）。
import { spawnSync } from 'node:child_process';
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源（自己算一遍就会漏掉规则的下一次调整）
import { classifyFailures, digestTestFailures } from './test-output-digest.mjs';
import { MEASUREMENT_VERSION, normalizeCoverageEntry, mergeCoverageFunctions } from './coverage-ranges.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : '';
};
const selfRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = argOf('--root') ? path.resolve(argOf('--root')) : selfRoot;
const fromDir = argOf('--from') ? path.resolve(argOf('--from')) : '';
const beDir = path.join(root, 'apps', 'backend');
const CORE_DIRS = ['src/runtime', 'src/storage'];
const THRESHOLD = 90; // 行覆盖率下限（%）——原任务卡规则①（语句≥90）的行级近似
// 全目录基线的容差：0.5 个百分点。
//   V8 区间在并发跑下有毫厘抖动（同一份代码两次跑差 0.1~0.3pp 是常态），0 容差＝天天假红、门禁很快就被人关掉；
//   0.5pp 仍然抓得住「删了一支测试 / 砍了一片断言」这种真下降（那一掉都是好几个点起）。
//   ★ 核心目录（runtime/storage）的 90% 硬线**不吃这个容差**，照旧 0 容差——这行注释是给下一个人看的：
//     这个数字是有意设的，不是漏洞；要收紧（往 0 走）随时可以，要放宽必须在这里写清理由。
const TOL_PP = 0.5;
const reportPath = path.join(root, 'scripts', 'coverage-report.json');

const initBaseline = argv.includes('--init-baseline');
const acceptBaseline = argv.includes('--accept-baseline');
const preflightFail = (message) => {
  console.error(`[coverage-gate] ✖ ${message}`);
  process.exit(1);
};
if (initBaseline && acceptBaseline) preflightFail('--init-baseline 与 --accept-baseline 互斥：初始化不是迁移，二者不能混用');
const reportExists = fs.existsSync(reportPath);
if (initBaseline && reportExists) preflightFail('基线已存在，禁止重复 --init-baseline；确需人工迁移才用 --accept-baseline');
if (acceptBaseline && !reportExists) preflightFail('基线不存在时只能用 --init-baseline，--accept-baseline 不能代替初始化');

function validBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (!entries.length) return false;
  return entries.every(([key, row]) => (key === 'src' || /^src\/[^/]+$/.test(key))
    && row && typeof row === 'object' && !Array.isArray(row)
    && typeof row.pct === 'number' && Number.isFinite(row.pct) && row.pct >= 0 && row.pct <= 100);
}

let prevBaselineByDir = {};
if (!initBaseline && !acceptBaseline) {
  if (!reportExists) preflightFail('缺少覆盖率基线：正常模式不会自动初始化；首次建账须显式 --init-baseline');
  let prev;
  try {
    prev = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  } catch {
    preflightFail('坏基线：coverage-report.json 读不到或 JSON 损坏；不会自动重写，须人工审阅后显式迁移');
  }
  if (prev?.measurementVersion !== MEASUREMENT_VERSION) {
    preflightFail(`算法版本不兼容：基线 measurementVersion=${String(prev?.measurementVersion)}，当前=${MEASUREMENT_VERSION}；旧新口径不得直接比较，须人工审阅后显式 --accept-baseline`);
  }
  if (!validBaseline(prev.baselineByDir)) preflightFail('基线结构非法：baselineByDir 必须是非空目录映射，且每项 pct 都是 0~100 的有限数');
  prevBaselineByDir = prev.baselineByDir;
}

let covDir = fromDir;
let covDirIsTemp = false;
/** 第一趟崩了、重跑绿时记在台账里（见下方复验）；其余情形为 null、台账不带这键。 */
let crashRecheck = null;
if (!covDir) {
  covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-covgate-'));
  covDirIsTemp = true;
  // 超时上限（2026-09-10 远端 CI 首跑实测改的）：原先写死 15 分钟，本机 24 核跑这一趟约 8 分半、够用；
  //   可 GitHub 托管机核数少得多，再叠 V8 插桩，18 分钟时被这个上限 SIGTERM 掐断——
  //   套件本身没有一条失败，是**被量具自己杀掉的**，而报文却是「测试套件本身未通过」，指错了方向。
  //   超时只为兜「真卡死」，不是为限制正常跑多久：所以默认放到 30 分钟（本机 3 倍余量，真卡死照样抓得到），
  //   慢机器再用 OWLAGENT_COVGATE_TIMEOUT_MS 往上调（CI 配置里就是这么设的）。这不是放宽判据——
  //   判据是「套件全过、覆盖率达标」，一条都没松；松的只是「允许跑多久」，而那本来就不该卡正常的活。
  const COVGATE_TIMEOUT_MS = Number(process.env.OWLAGENT_COVGATE_TIMEOUT_MS) || 1_800_000;
  // 测试输出落盘（2026-09-11）：原先 stdout 直接 'ignore'，远端 CI 红了只剩一句「套件未通过」、看不到是哪几条。
  //   写文件而不是收进内存：几千条用例的 spec 输出能到好几 MB，spawnSync 的内存缓冲有上限、超了会把子进程杀掉。
  //   位置：OWLAGENT_COVGATE_LOG（相对路径按仓库根解析，CI 用它把日志放进工作区再上传）；缺省放系统临时目录、每次覆盖。
  const outLog = process.env.OWLAGENT_COVGATE_LOG
    ? path.resolve(root, process.env.OWLAGENT_COVGATE_LOG)
    : path.join(os.tmpdir(), 'owlagent-covgate-npm-test.log');
  fs.mkdirSync(path.dirname(outLog), { recursive: true });
  console.log(`[coverage-gate] 全量后端套件 + V8 真实插桩运行中（耗时随机器差别很大：本机约 8~10 分钟，慢机器会更久；上限 ${Math.round(COVGATE_TIMEOUT_MS / 60000)} 分钟）…`);
  console.log(`[coverage-gate] 测试输出全文写在：${outLog}`);
  const runSuite = (dir) => {
    const outFd = fs.openSync(outLog, 'w');
    try {
      // 全量入口从环境读取并发数，npm 追加的选项落在 glob 后会被 Node 当成文件名。
      return spawnSync(spawnCommand('npm'), spawnArguments('npm', ['test']), {
        cwd: beDir,
        shell: needsShell(spawnCommand('npm')),
        env: { ...process.env, NODE_V8_COVERAGE: dir },
        stdio: ['ignore', outFd, 'inherit'],
        timeout: COVGATE_TIMEOUT_MS,
      });
    } finally {
      fs.closeSync(outFd);
    }
  };
  let r = runSuite(covDir);
  // 进程崩溃复验（2026-09-23）：失败**全部**是「进程崩了」的形状（本机高负载下 node 退出偶发 0xC0000409）才整套重跑一趟；
  //   任何一条是真断言失败 → 不重跑、照旧当场红。重跑用干净的分片目录（第一趟半截的分片不掺进来），第一趟输出另存留底。
  if ((r.status !== 0 || r.error || r.signal) && !(r.signal === 'SIGTERM' && r.status === null)) {
    let firstText = '';
    try { firstText = fs.readFileSync(outLog, 'utf8'); } catch { /* 读不回来就不复验：照旧按失败处理 */ }
    const cls = classifyFailures(firstText);
    if (cls.allCrash) {
      const firstLog = outLog.replace(/(\.log)?$/, '.first.log');
      try { fs.writeFileSync(firstLog, firstText); } catch { /* 留底失败不影响复验 */ }
      console.error(`[coverage-gate] ⚠ 第一趟 ${cls.items.length} 处失败全是「进程崩了」的形状（本机高负载下 node 退出偶发 0xC0000409）——整套重跑一趟复验，真回归重跑照样红：`);
      for (const it of cls.items) console.error(`    · ${it.title}（${it.where}）：${it.why}`);
      console.error(`[coverage-gate]   第一趟输出留底：${firstLog}`);
      crashRecheck = { firstRun: cls.items.map(({ title, where, why }) => ({ title, where, why })), rerun: 'passed' };
      if (covDirIsTemp) fs.rmSync(covDir, { recursive: true, force: true });
      covDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-covgate-'));
      r = runSuite(covDir);
      if (r.status === 0 && !r.error && !r.signal) console.error('[coverage-gate] ✓ 整套重跑一趟全绿——记为本机负载间歇（上面已点名，覆盖率台账里记 crashRecheck）');
      else crashRecheck = null;
    }
  }
  /** 失败时把「哪几条挂了」摘出来打印（红了必须看得见红在哪）。 */
  const printFailureDigest = () => {
    let text = '';
    try { text = fs.readFileSync(outLog, 'utf8'); } catch (e) { console.error(`[coverage-gate] 测试输出读不回来：${outLog}——${e.message}`); return; }
    const d = digestTestFailures(text);
    if (d.summary.length) console.error('[coverage-gate] 套件计数：' + d.summary.map((s) => s.trim()).join(' · '));
    if (d.kind === 'empty') { console.error('[coverage-gate] 测试没有任何输出（多半是还没开跑就崩了，看上面 npm 的报错）'); return; }
    console.error(`[coverage-gate] ${d.kind === 'failing-section' ? '失败用例（摘自测试输出收尾的汇总）' : '没找到收尾汇总（套件多半半路崩了）；以下是标了 ✖ 的行与输出末尾'}：`);
    for (const line of d.lines) console.error('  ' + line);
    if (d.omitted) console.error(`  …另有 ${d.omitted} 行，见日志全文 ${outLog}`);
  };
  // 被超时掐断要**说清是超时**，别笼统说「套件未通过」——那会把人引去查一个根本不存在的失败用例。
  if (r.signal === 'SIGTERM' && r.status === null) {
    console.error(`[coverage-gate] ✖ 套件跑满 ${Math.round(COVGATE_TIMEOUT_MS / 60000)} 分钟上限被掐断（信号 SIGTERM）——`
      + '这不等于有用例失败，多半是机器慢。慢机器请设 OWLAGENT_COVGATE_TIMEOUT_MS 调高上限；'
      + '若本机也超时，那才是真卡死，要查。');
    printFailureDigest();
    process.exit(1);
  }
  if (r.status !== 0 || r.error || r.signal) {
    console.error(`[coverage-gate] ✖ 测试套件本身未通过（退出码 ${r.status}${r.signal ? '·信号 ' + r.signal : ''}）——覆盖率在失败套件上无意义，按失败处理`);
    printFailureDigest();
    process.exit(1);
  }
} else {
  console.log(`[coverage-gate] 离线口径：直接读现成分片 ${covDir}（--from·不跑套件）`);
}

// 全部 src/**/*.ts 递归枚举（T154）：目录级统计要的是**全仓源码**，不是只有两个核心目录。
const SKIP = new Set(['node_modules', 'dist', '.git']);
function listTs(dir, base) {
  const out = [];
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of ents) {
    const abs = path.join(dir, d.name);
    if (d.isDirectory()) {
      if (!SKIP.has(d.name)) out.push(...listTs(abs, base));
    } else if (d.isFile() && d.name.endsWith('.ts')) {
      out.push({ rel: path.relative(base, abs).split(path.sep).join('/'), abs });
    }
  }
  return out;
}
const allFiles = listTs(path.join(beDir, 'src'), beDir);
const isCore = (r) => CORE_DIRS.some((d) => r.startsWith(d + '/'));
const measurementFail = (message) => {
  if (covDirIsTemp) fs.rmSync(covDir, { recursive: true, force: true });
  preflightFail(message);
};
const missingCore = CORE_DIRS.filter((dir) => !allFiles.some((file) => file.rel.startsWith(dir + '/')));
if (!allFiles.length || missingCore.length) {
  measurementFail(`核心目录缺失或没有 .ts 模块：${missingCore.join('、') || CORE_DIRS.join('、')}——90% 硬线不得自动停用`);
}

const sourceCache = new Map();
const sourceOf = (file) => {
  if (!sourceCache.has(file.rel)) sourceCache.set(file.rel, fs.readFileSync(file.abs, 'utf8'));
  return sourceCache.get(file.rel);
};
const fileByRel = new Map(allFiles.map((file) => [file.rel, file]));
const directEntryRel = (url) => {
  if (typeof url !== 'string' || !url) return '';
  if (url.startsWith('file://')) {
    try {
      const rel = path.relative(beDir, fileURLToPath(url)).split(path.sep).join('/');
      if (fileByRel.has(rel)) return rel;
    } catch { /* 继续尝试旧式 URL 形态 */ }
  }
  try {
    const decoded = decodeURIComponent(url.replace(/^file:\/\/\/?/, ''));
    const rel = decoded.split('/apps/backend/')[1];
    return fileByRel.has(rel) ? rel : '';
  } catch {
    return '';
  }
};
const resolveFileReference = (value, base) => {
  if (typeof value !== 'string' || !value) return '';
  if (path.isAbsolute(value)) return value;
  try {
    const absolute = new URL(value);
    return absolute.protocol === 'file:' ? fileURLToPath(absolute) : '';
  } catch { /* 相对路径继续按 map URL 解析 */ }
  try {
    const resolved = new URL(value, base);
    return resolved.protocol === 'file:' ? fileURLToPath(resolved) : '';
  } catch {
    return typeof base === 'string' && path.isAbsolute(base) ? path.resolve(path.dirname(base), value) : '';
  }
};
const mappedSourcePath = (source, mapped) => {
  if (typeof source !== 'string' || !source) return '';
  const data = mapped.cache?.data;
  const sourceRoot = typeof data?.sourceRoot === 'string' ? data.sourceRoot : '';
  const hasScheme = /^[A-Za-z][A-Za-z\d+.-]*:/.test(source);
  const rooted = sourceRoot && !path.isAbsolute(source) && !hasScheme
    ? sourceRoot + (sourceRoot.endsWith('/') || sourceRoot.endsWith('\\') || source.startsWith('/') || source.startsWith('\\') ? '' : '/') + source
    : source;
  const mapUrl = typeof mapped.cache?.url === 'string' ? mapped.cache.url : '';
  const mapReference = mapUrl ? resolveFileReference(mapUrl, mapped.generatedUrl) : mapped.generatedUrl;
  return resolveFileReference(rooted, mapReference);
};
const mappedTarget = (source, mapped, sourceIndex) => {
  const abs = mappedSourcePath(source, mapped);
  if (!abs) return null;
  const rel = path.relative(beDir, abs).split(path.sep).join('/');
  return fileByRel.has(rel) ? { rel, sourceIndex } : null;
};
const entryTarget = (url, sourceMaps) => {
  const directRel = directEntryRel(url);
  const mapped = sourceMaps.get(url);
  const sources = mapped?.cache?.data?.sources;
  if (mapped && Array.isArray(sources)) {
    if (directRel) {
      for (let index = 0; index < sources.length; index++) {
        const target = mappedTarget(sources[index], mapped, index);
        if (target?.rel === directRel) return target;
      }
    } else {
      return mappedTarget(sources[0], mapped, 0) || { rel: '' };
    }
  }
  return { rel: directRel };
};

let shards = [];
try {
  shards = fs.readdirSync(covDir).filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(covDir, name), 'utf8'));
      return data && Array.isArray(data.result) ? [data] : [];
    } catch {
      return [];
    }
  });
} catch {
  shards = [];
}
const coverageByFile = new Map();
let validV8Functions = 0;
for (const shard of shards) {
  const sourceMaps = new Map();
  for (const [url, cache] of Object.entries(shard['source-map-cache'] || {})) {
    const mapped = { cache, generatedUrl: url };
    sourceMaps.set(url, mapped);
    for (const source of cache?.data?.sources || []) {
      if (typeof source === 'string' && !sourceMaps.has(source)) sourceMaps.set(source, mapped);
    }
  }
  for (const entry of shard.result) {
    const target = entryTarget(entry?.url, sourceMaps);
    if (!target.rel) continue;
    const file = fileByRel.get(target.rel);
    const cache = shard['source-map-cache']?.[entry.url] || sourceMaps.get(entry.url)?.cache;
    const functions = normalizeCoverageEntry(entry, cache, sourceOf(file), target.sourceIndex);
    if (!functions.length) continue;
    const list = coverageByFile.get(target.rel) || [];
    list.push(...functions);
    coverageByFile.set(target.rel, list);
    validV8Functions += functions.length;
  }
}
if (!validV8Functions) measurementFail('无有效 V8 分片：没有任何可映射到当前 src 源码且结构有效的函数 range；本次没有测量结果');

/** 一个文件的行覆盖：返回 { covered, lines, pct, uncovered }。口径与原来逐字一致（非空非注释行为可执行行）。
 *  ★known-gaps #9（2026-09-13）：uncovered＝没盖到的可执行行号（1 基）——目录跌破基线时逐文件倒出来，
 *  让「间歇 87 行」这类赛跑下次自己报家门，不再靠猜（原先只有目录级数字，查根因两眼一抹黑）。 */
function measure(file) {
  const src = sourceOf(file);
  const lineStarts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (off) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const lines = src.split('\n');
  const executable = new Set();
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') && t !== '*/') executable.add(i);
  });
  const covered = new Set();
  for (const { startOffset: s, endOffset: e } of mergeCoverageFunctions(coverageByFile.get(file.rel) || [], src)) {
    for (let li = lineOf(s); li <= lineOf(Math.max(s, e - 1)); li++) covered.add(li);
  }
  const cov = [...executable].filter((i) => covered.has(i)).length;
  // 没盖到的行（1 基）——只在跌破时打印，平时纯记账不输出
  const uncovered = [...executable].filter((i) => !covered.has(i)).map((i) => i + 1);
  return { covered: cov, lines: executable.size, pct: executable.size ? Math.round((cov / executable.size) * 1000) / 10 : 100, uncovered };
}

// 目录键：src/<一级目录>；直接挂在 src 根下的文件归 'src'
const dirKeyOf = (r) => {
  const seg = r.split('/');
  return seg.length > 2 ? `${seg[0]}/${seg[1]}` : 'src';
};
const byDirAcc = {};
const perFile = [];
const perFileAll = []; // #9：全量文件的未覆盖行号（跌破时倒明细用；平时不进报告、不占版面）
let totalLines = 0;
let totalCovered = 0;
for (const f of allFiles) {
  const m = measure(f);
  const k = dirKeyOf(f.rel);
  const acc = (byDirAcc[k] = byDirAcc[k] || { covered: 0, lines: 0 });
  acc.covered += m.covered;
  acc.lines += m.lines;
  if (m.uncovered.length) perFileAll.push({ file: f.rel, uncovered: m.uncovered });
  if (isCore(f.rel)) {
    perFile.push({ file: f.rel, covered: m.covered, lines: m.lines, pct: m.pct });
    totalLines += m.lines;
    totalCovered += m.covered;
  }
}
const byDir = Object.fromEntries(
  Object.entries(byDirAcc)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => [k, { covered: v.covered, lines: v.lines, pct: v.lines ? Math.round((v.covered / v.lines) * 1000) / 10 : 100 }]),
);
const keepCoverage = argv.includes('--keep-coverage');

// ── 只涨不降：正常模式任一目录跌破「上次入库基线 − 容差」即红 ─────────────────────
const regressions = [];
const vanished = [];
const newBelow = [];
if (!acceptBaseline) {
  for (const [k, base] of Object.entries(prevBaselineByDir)) {
    const cur = byDir[k];
    if (!cur) {
      vanished.push(k);
      continue;
    }
    if (cur.pct < base.pct - TOL_PP) regressions.push({ dir: k, was: base.pct, now: cur.pct });
  }
  for (const [k, cur] of Object.entries(byDir)) {
    if (!Object.prototype.hasOwnProperty.call(prevBaselineByDir, k) && cur.pct < THRESHOLD) newBelow.push({ dir: k, now: cur.pct });
  }
}

const totalPct = totalLines ? Math.round((totalCovered / totalLines) * 1000) / 10 : 100;
const below = perFile.filter((f) => f.pct < THRESHOLD);
const failed = below.length > 0 || regressions.length > 0 || vanished.length > 0 || newBelow.length > 0;
const baselineByDir = {};
if (acceptBaseline || initBaseline) {
  for (const [k, cur] of Object.entries(byDir)) baselineByDir[k] = { pct: cur.pct };
} else if (failed) {
  Object.assign(baselineByDir, prevBaselineByDir);
} else {
  for (const k of new Set([...Object.keys(prevBaselineByDir), ...Object.keys(byDir)])) {
    const was = prevBaselineByDir[k]?.pct || 0;
    const now = byDir[k] ? byDir[k].pct : was;
    baselineByDir[k] = { pct: Math.max(was, now) };
  }
}
const report = {
  generatedAt: new Date().toISOString(),
  measurementVersion: MEASUREMENT_VERSION,
  tool: 'node-v8-innermost-range-line-coverage（真实插桩·source map 还原·最内层 range·行级近似）',
  rules: {
    coreModules: { pattern: 'apps/backend/src/{runtime,storage}/**', linePctMin: THRESHOLD, active: true, tolerancePp: 0 },
    repoTotal: { policy: 'monotonic-non-decreasing', current: totalPct },
    byDir: { pattern: 'apps/backend/src/**', policy: 'monotonic-non-decreasing', tolerancePp: TOL_PP, newDirLinePctMin: THRESHOLD },
  },
  files: perFile,
  total: { covered: totalCovered, lines: totalLines, pct: totalPct },
  byDir,
  baselineByDir,
  coverageShards: { directory: covDir, retained: covDirIsTemp ? keepCoverage || failed : true },
  ...(crashRecheck ? { crashRecheck } : {}),
  ...(regressions.length ? {
    regressionDetail: regressions.map((r) => ({
      dir: r.dir,
      files: perFileAll.filter((f) => dirKeyOf(f.file) === r.dir).map((f) => ({ file: f.file, uncovered: f.uncovered })),
    })),
  } : {}),
};
if (covDirIsTemp && !keepCoverage && !failed) fs.rmSync(covDir, { recursive: true, force: true });
if (covDirIsTemp && (keepCoverage || failed)) {
  console.log(`[coverage-gate] 原始 V8 分片保留：${covDir}（${failed ? '失败复核' : '--keep-coverage'}）`);
}
// 正常模式即使判红也保留实测明细，但 baselineByDir 原样冻结；显式迁移/初始化失败则绝不写基线。
if ((!initBaseline && !acceptBaseline) || !failed) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
}
for (const f of perFile) console.log(`[coverage-gate] ${f.file}  ${f.covered}/${f.lines} 行  ${f.pct}%`);
console.log(`[coverage-gate] 核心目录总计 ${totalCovered}/${totalLines} 行 = ${totalPct}%（下限 ${THRESHOLD}%）`);
console.log(`[coverage-gate] 全目录统计：${Object.keys(byDir).length} 个目录（容差 ${TOL_PP}pp·只涨不降·新增目录下限 ${THRESHOLD}%）`);

if (below.length) {
  console.error(`[coverage-gate] ✖ ${below.length} 个核心模块低于 ${THRESHOLD}%：${below.map((f) => `${f.file}=${f.pct}%`).join('、')}——补测试或说明原因`);
}
if (vanished.length) {
  console.error(`[coverage-gate] ✖ ${vanished.length} 个旧目录本次消失：${vanished.join('、')}——目录改名/合并须人工审阅后显式 --accept-baseline`);
}
if (newBelow.length) {
  console.error(`[coverage-gate] ✖ ${newBelow.length} 个新增目录低于默认 ${THRESHOLD}% 底线：${newBelow.map((r) => `${r.dir}=${r.now}%`).join('、')}——补测试，或人工审阅后显式 --accept-baseline`);
}
if (regressions.length) {
  console.error(`[coverage-gate] ✖ ${regressions.length} 个目录覆盖率跌破基线（容差 ${TOL_PP}pp）：`);
  for (const r of regressions) console.error(`  - ${r.dir}：基线 ${r.was}% → 本次 ${r.now}%（跌 ${Math.round((r.was - r.now) * 10) / 10}pp）`);
  const range = (nums) => {
    const seg = [];
    let s = null;
    let prev = null;
    for (const n of nums) {
      if (s === null) { s = n; prev = n; continue; }
      if (n === prev + 1) { prev = n; continue; }
      seg.push(s === prev ? `${s}` : `${s}-${prev}`);
      s = n; prev = n;
    }
    if (s !== null) seg.push(s === prev ? `${s}` : `${s}-${prev}`);
    return seg.join(', ');
  };
  for (const r of regressions) {
    const inDir = perFileAll.filter((f) => dirKeyOf(f.file) === r.dir);
    for (const f of inDir) console.error(`    ${f.file} 未覆盖 ${f.uncovered.length} 行：${range(f.uncovered)}`);
  }
}
if (failed) process.exit(1);
if (initBaseline) console.log('[coverage-gate] ✓ 首次基线已显式初始化（measurementVersion=' + MEASUREMENT_VERSION + '）');
else if (acceptBaseline) console.log('[coverage-gate] ✓ 已按人工显式迁移重建基线（measurementVersion=' + MEASUREMENT_VERSION + '）');
else console.log('[coverage-gate] ✓ 核心模块达标 + 全目录无跌破（真实插桩·绝无伪造数字）');
