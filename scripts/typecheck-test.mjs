#!/usr/bin/env node
// 两个测试工程均须零诊断退出。保留真实输入文件清单和配置检查，防止通过缩小范围消掉错误。
// 后端回归会直接导入前端工具，跨目录诊断也要在触发它的编译环境中修复。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_REL = 'scripts/typecheck-test-baseline.json';

/** 两趟检查的定义。cmd 走 npx（裸词），该不该经 shell 起由 scripts/spawn-policy.mjs 那份唯一真源答。 */
const PASSES = [
  { pass: 'backend', cwd: 'apps/backend', bin: 'tsc', label: '后端测试目录类型检查' },
  { pass: 'frontend', cwd: 'apps/frontend', bin: 'vue-tsc', label: '前端测试目录类型检查' },
];

/**
 * 允许测试档与主档不同的编译选项，逐项写理由。**这是唯一的白名单**，其余任何差异都判红。
 * 注意 include/files 不在这里比（测试档的题目就是多收 test/**），它们单独由 include 断言看。
 */
const RELAXATIONS = {
  noEmit: '测试档只做检查不产出（主档要产 dist）',
  noUnusedLocals: '测试里留个未用变量是常态；开着＝为过 typecheck 去改测试语义',
  noUnusedParameters: '同上（桩函数按签名收参数、用不到是常态）',
  rootDir: '后端测试真调 apps/frontend/src/utils 下的纯函数，rootDir 留 src 会把它们判成 TS6059；noEmit 下 rootDir 不影响任何产物布局，也不放宽任何类型规则',
  configFilePath: 'tsc --showConfig 自带的元数据字段，不是编译选项',
};

const DIAG_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

function toRepoRel(root, cwdAbs, file) {
  const abs = path.isAbsolute(file) ? file : path.resolve(cwdAbs, file);
  return path.relative(root, abs).split(path.sep).join('/');
}

/** 一行看着像不像「输入文件清单」那一行（--listFiles 打的是光秃秃的绝对路径）。 */
const isInputListLine = (line) => /^[A-Za-z]:[\\/]|^\//.test(line) && !DIAG_RE.test(line) && /\.(d\.[cm]?ts|[cm]?tsx?|vue|json|[cm]?js)$/i.test(line);

/**
 * 跑一趟，返回 { label, pass, ran, byFile, inputs, raw }。ran=false 表示这趟压根没跑起来。
 * `--listFiles` 与诊断在同一趟里出：**必须是同一趟**，否则「量的那趟」和「判的那趟」可以是两套输入。
 */
export function runPass(root, def) {
  const cwdAbs = path.join(root, def.cwd);
  const r = spawnSync(spawnCommand('npx'), spawnArguments('npx', [def.bin, '-p', 'tsconfig.test.json', '--noEmit', '--listFiles']), {
    cwd: cwdAbs, encoding: 'utf8', shell: needsShell(spawnCommand('npx')), timeout: 900_000, maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const byFile = {};
  const inputSet = new Set();
  let malformed = 0;        // 没有文件名的诊断（如 TS18003 没有输入文件）——一定是配置出问题了
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    const m = DIAG_RE.exec(line);
    if (!m) {
      if (/error TS\d+/.test(line) && !/^\s/.test(raw)) { malformed += 1; continue; }
      // 输入文件清单：只留仓库自己的文件（node_modules 里的 lib.d.ts / 依赖声明不是「覆盖面」）。
      if (isInputListLine(line)) {
        const rel = toRepoRel(root, cwdAbs, line);
        if (!rel.startsWith('..') && !/(^|\/)node_modules\//.test(rel)) inputSet.add(rel);
      }
      continue;
    }
    const rel = toRepoRel(root, cwdAbs, m[1]);
    byFile[rel] = (byFile[rel] || 0) + 1;
  }
  // spawn 起不来（npx 缺失 / 超时被杀）与「有错」要分开：前者是未验，绝不能当成 0 错。
  const ran = !r.error && r.status !== null;
  return { label: def.label, pass: def.pass, ran, exitCode: r.status, byFile, inputs: [...inputSet].sort(), malformed, raw: out };
}

/**
 * 把 include / exclude 里的**绝对路径折成仓库相对路径**再入台账、再对账。
 *
 * 为什么必须折（2026-09-07 第二轮返工·端到端实测）：apps/backend/tsconfig.json 里根本没写 exclude，
 * 是 tsc 由 outDir **自动补**的，而 `tsc --showConfig` 把它解析成「以工程所在位置为锚的绝对路径」——
 * 台账里于是钉进了 `D:/AI项目/owlagent/apps/backend/dist` 这个**本机绝对路径**。
 * 把同一份 tsconfig 原样复制到另一个路径下跑同一句 tsc --showConfig，exclude 变成那个路径，
 * include 一字不差。后果：这道闸（以及跑它的 npm run typecheck / npm run verify）在**任何不是
 * D:/AI项目/owlagent 的位置**都会红——干净克隆、CI、打包验证目录、本仓当前挂着的 8 个 worktree。
 * 而且无解：闸给的修法是 --write 立新账，那只会把那台机器的路径写死进去，两个位置永远不可能同时绿。
 * 这是收口引入的路径相关能力弱化（铁律 0）。折成仓库相对路径后，同一份台账在任何路径下都对得上，
 * 「输入集被改小」这条判据一点没松。
 *
 * 仓库之外的绝对路径**原样保留**：那种写法本来就是机器相关的，折不动，也不该假装折得动。
 */
export function relativizeConfigPaths(root, list) {
  const rootAbs = path.resolve(root);
  return (list || []).map((v) => {
    if (typeof v !== 'string' || !path.isAbsolute(v)) return v;
    const rel = path.relative(rootAbs, path.resolve(v)).split(path.sep).join('/');
    return (!rel || rel.startsWith('..')) ? v : rel;
  });
}

/** 读一趟的解析后配置（tsc --showConfig）。 */
export function showConfig(root, cwdRel, file) {
  const r = spawnSync(spawnCommand('npx'), spawnArguments('npx', ['tsc', '-p', file, '--showConfig']), {
    cwd: path.join(root, cwdRel), encoding: 'utf8', shell: needsShell(spawnCommand('npx')), timeout: 300_000,
  });
  if (r.status !== 0) return { error: `${r.stdout || ''}${r.stderr || ''}`.trim().slice(0, 400) };
  try { return { config: JSON.parse(r.stdout || '{}') }; } catch (e) { return { error: String(e && e.message) }; }
}

/** 测试档相对主档的编译选项差异；白名单外任何一处不同都是违例。 */
export function compareConfigs(root, cwdRel) {
  const main = showConfig(root, cwdRel, 'tsconfig.json');
  const test = showConfig(root, cwdRel, 'tsconfig.test.json');
  if (main.error || test.error) return [`${cwdRel}：读不到 tsc --showConfig 的结果（${main.error || test.error}）——读不到就不能声称「没有放宽」`];
  const a = main.config.compilerOptions || {};
  const b = test.config.compilerOptions || {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const bad = [];
  for (const k of keys) {
    if (k in RELAXATIONS) continue;
    const va = JSON.stringify(a[k]);
    const vb = JSON.stringify(b[k]);
    if (va !== vb) bad.push(`${cwdRel}/tsconfig.test.json 的 ${k}=${vb} 与主档 ${va} 不同——测试档只许在写明理由的那几项上与主档不同（默认拒绝一切放宽）`);
  }
  return bad;
}

/**
 * 输入集那半：include / exclude 钉进台账，改了当场红。
 * 为什么不像编译选项那样「与主档比对」：测试档的题目就是要多收 test/**，与主档不同是**应该的**；
 * 能判的只有「与上次登记的不同」。真判据是 checkAll 里那条按**实际输入文件**对账的棘轮，
 * 这一条是它的快速前哨（改档当场红，不必等 tsc 跑完）。
 */
export function compareInputKeys(root, cwdRel, baseline) {
  const reg = ((baseline && baseline.configs) || {})[cwdRel];
  if (!reg) return []; // 台账里没登记（首次立账 / 夹具）：如实不判，别拿「没登记」当「通过」
  const test = showConfig(root, cwdRel, 'tsconfig.test.json');
  if (test.error) return [`${cwdRel}：读不到 tsc --showConfig 的结果（${test.error}）——读不到就不能声称输入集没被改小`];
  const bad = [];
  for (const key of ['include', 'exclude']) {
    // 两边都折成仓库相对路径再比：台账里可能还留着老格式的绝对路径（旧账兼容），现跑的也一样折。
    const now = JSON.stringify(relativizeConfigPaths(root, test.config[key] || []));
    const was = JSON.stringify(relativizeConfigPaths(root, reg[key] || []));
    if (now !== was) bad.push(`${cwdRel}/tsconfig.test.json 的 ${key} 变了：台账 ${was} → 现在 ${now}。`
      + '改输入集就是改覆盖面——真要改，跑 node scripts/typecheck-test.mjs --write 立新账，让这次改动在 diff 里看得见。');
  }
  return bad;
}

export function readBaseline(root = SELF_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, BASELINE_REL), 'utf8'));
}

/**
 * 输入集棘轮：台账里记过、今天还在盘上的输入文件，必须仍是那一趟的输入。
 * 这是本闸的**分母**——没有它，「把 224 条诊断从输入里摘掉」和「把 224 条诊断修好」是同一个结果。
 * 文件真被删了（盘上不在）不在这里判：那由测试资产清单那道只涨不降的棘轮管，两处各管各的，别互相冒充。
 */
export function checkInputs(results, baseline, root) {
  const out = [];
  const reg = (baseline && baseline.inputs) || {};
  for (const r of results) {
    if (!r.ran) continue;
    if (!r.inputs.length) {
      out.push(`${r.label} 的实际输入文件是 0 份——这趟什么都没收，全绿也是空转（tsc --listFiles 一行都没打出来）`);
      continue;
    }
    const registered = reg[r.pass];
    if (!Array.isArray(registered)) continue; // 首次立账 / 夹具：如实不判
    const now = new Set(r.inputs);
    const dropped = registered.filter((f) => !now.has(f) && fs.existsSync(path.join(root, f)));
    if (dropped.length) {
      out.push(`${r.label}：这 ${dropped.length} 份文件还在盘上，却不再是这趟检查的输入（覆盖面被砍＝诊断数凭空变好）：\n    · `
        + dropped.slice(0, 20).join('\n    · ') + (dropped.length > 20 ? `\n    · …另有 ${dropped.length - 20} 份` : '')
        + '\n    真该移出去就跑 node scripts/typecheck-test.mjs --write 立新账，让这次缩范围在 diff 里看得见。');
    }
  }
  return out;
}

export function checkAll(root = SELF_ROOT, baseline = readBaseline(root)) {
  const violations = [];
  const results = PASSES.map((d) => runPass(root, d));
  const byFile = {};
  for (const r of results) {
    if (!r.ran) {
      violations.push(`${r.label} 没跑起来（未验，不是 0 错）：${r.raw.trim().slice(0, 300)}`);
      continue;
    }
    if (r.malformed) violations.push(`${r.label} 出现 ${r.malformed} 条无文件名的诊断（多半是 tsconfig.test.json 配错、一个输入都没收到）：${r.raw.trim().slice(0, 300)}`);
    if (r.exitCode !== 0 && !r.malformed && !Object.keys(r.byFile).length) {
      violations.push(`${r.label} 异常退出（${r.exitCode}）${r.raw.trim().slice(0, 300)}`);
    }
    for (const [file, n] of Object.entries(r.byFile)) byFile[file] = (byFile[file] || 0) + n;
  }
  for (const cwdRel of ['apps/backend', 'apps/frontend']) {
    violations.push(...compareConfigs(root, cwdRel));
    violations.push(...compareInputKeys(root, cwdRel, baseline));
  }
  violations.push(...checkInputs(results, baseline, root));

  for (const [file, n] of Object.entries(byFile)) violations.push(`${file} 有 ${n} 处类型错误`);
  const total = Object.values(byFile).reduce((a, b) => a + b, 0);
  return { violations, byFile, total, results };
}

export function buildBaseline(root = SELF_ROOT) {
  const results = PASSES.map((d) => runPass(root, d));
  for (const r of results) {
    if (!r.ran || r.exitCode !== 0 || r.malformed || Object.keys(r.byFile).length || !r.inputs.length) {
      throw new Error(`${r.label}未通过，不能更新输入清单。${r.raw.slice(0, 500)}`);
    }
  }
  const inputs = {};
  for (const r of results) if (r.ran) inputs[r.pass] = r.inputs;
  const configs = {};
  for (const cwdRel of ['apps/backend', 'apps/frontend']) {
    const c = showConfig(root, cwdRel, 'tsconfig.test.json');
    if (c.config) {
      configs[cwdRel] = {
        include: relativizeConfigPaths(root, c.config.include || []),
        exclude: relativizeConfigPaths(root, c.config.exclude || []),
      };
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    note: '两端类型检查必须零错误。记录实际输入清单及编译配置，防止缩小检查范围。',
    total: 0,
    passes: results.map((r) => ({ pass: r.pass, ran: r.ran, exitCode: r.exitCode, inputFiles: r.inputs.length })),
    configs,
    byFile: {},
    inputs,
  };
}

if (process.argv[1] && process.argv[1].endsWith('typecheck-test.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  if (process.argv.includes('--write')) {
    const b = buildBaseline(root);
    fs.writeFileSync(path.join(root, BASELINE_REL), JSON.stringify(b, null, 2) + '\n');
    console.log(`[typecheck-test] 台账已写入 ${BASELINE_REL}：${b.total} 处存量类型错，分布在 ${Object.keys(b.byFile).length} 份文件`);
  } else {
    const r = checkAll(root);
    for (const p of r.results) {
      console.log(`[typecheck-test] ${p.label}：输入 ${p.inputs.length} 份，诊断 ${Object.values(p.byFile).reduce((a, b) => a + b, 0)} 处，退出码 ${p.exitCode}`);
    }
    console.log(`[typecheck-test] 合计 ${r.total} 处，要求 0 处`);
    if (process.argv.includes('--json')) console.log(JSON.stringify({ violations: r.violations, total: r.total, byFile: r.byFile }, null, 2));
    if (r.violations.length) {
      console.error('\n[typecheck-test] ✖ 测试目录类型检查未过：\n  · ' + r.violations.join('\n  · '));
      process.exit(1);
    }
    console.log('[typecheck-test] ✓ 通过');
  }
}
