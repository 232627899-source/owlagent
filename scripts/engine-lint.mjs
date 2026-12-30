#!/usr/bin/env node
// C26（2026-09-06）· 引擎静态检查（ruff 致命档）。
//
// 只选致命档 E9 / F63 / F7 / F82（语法错、恒假的比较、错误的 except 形态、未定义名）。
// 为什么不选全档：本仓引擎源码从没跑过 lint，全档 = 几千条历史告警，唯一现实的「修法」是
// 全局 noqa —— 那是把闸做成假的。致命档挑的是「跑起来必炸」的那几类，条条都是真 bug。
//
// 铁律 0：**ruff 没装就如实跳过、退 0**。判红会让干净克隆、打包验证目录、无网环境从此跑不了
// verify —— 用「拒绝」替代「本来能完成的活」正是铁律 0 点名的反例。
// 但跳过绝不冒充绿：打印 [verify-skip] 机器标记，verify.mjs 据此在结果 json 里记 status:'skipped'，
// 末行明确写「未验」（照 scripts/startup-check.mjs 立的诚实范式）。
//
// 2026-09-07 返工换掉的是**分母**：见下面「检查范围」那段。原先是一个魔数 + 一条针对已知那处
// 忽略规则的点名补漏；现在是「盘上 engine/ 下每一份 .py 都得进这一趟」的逐份对账，
// 差集自动补进命令行、补不上的逐份点名判红，每趟把「盘上 N / 发现 M / 补进 K / 实扫 S」打出来。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enginePython } from './engine-python.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineDir = path.join(root, 'engine');

// 与 engine/pyproject.toml 的 [tool.ruff.lint] select 保持同一档。这里显式传参而不是只靠配置文件：
// 配置被人改宽了（select 加成全档、或整段删掉）时，命令行这份仍然把致命档钉死。
export const FATAL_RULES = ['E9', 'F63', 'F7', 'F82'];

// --python <exe>：指定解释器。给单测用（喂一个跑不起来的解释器，验「跑不了就如实 SKIP、退 0」这条腿），
// 也给 CI 换解释器用。不给就走唯一真源 enginePython()。
const pyArg = process.argv.indexOf('--python');
const picked = pyArg >= 0 && process.argv[pyArg + 1] ? { exe: process.argv[pyArg + 1], isVenv: false } : enginePython(root);
const { exe, isVenv } = picked;
// 并发回归时控制每个检查进程占用的线程数。目录枚举与正式检查使用相同选项。
const checkOpts = {
  cwd: engineDir, timeout: 600_000, shell: false, windowsHide: true,
  env: { ...process.env, RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || '3' },
};
const checkArgs = ['-m', 'ruff', 'check', '--no-cache', '--select', FATAL_RULES.join(',')];

const ver = spawnSync(exe, ['-m', 'ruff', '--version'], { encoding: 'utf8', timeout: 60_000, shell: false });
// status !== 0 或 error（解释器本身跑不起来）——两种都是「这个环境里跑不了静态检查」，一律如实跳过。
// 判红会让干净克隆、打包验证目录、无网环境从此跑不了 verify：用拒绝替代本来能完成的活（铁律 0）。
if (ver.error || ver.status !== 0) {
  console.log(`[engine-lint] [verify-skip] SKIP（本环境跑不了 ruff${ver.error ? `：解释器不可用 ${exe}` : isVenv ? '：受控 venv 里没装' : '：未装，且未用受控 venv'}）`);
  console.log('[engine-lint]   装法：engine/.venv 里 pip install -r engine/requirements.lock（lock 已锁定 ruff 版本）。');
  console.log('[engine-lint] 本次未验——不是通过。');
  process.exit(0);
}

// ── 检查范围：**盘上 engine/ 下的每一份 .py**，一份都不许少 ──────────────────────
//
// 2026-09-07 返工换掉的两样东西（复核点名的两条假绿）：
//   ① 原先的防空转是个魔数 `MIN_SCANNED = 200`，而实测扫到 399 份——意味着范围漂掉一半都不会红。
//      魔数当分母，量的是「够不够多」，不是「该扫的都扫到了吗」。
//   ② 原先补漏的写法是**点名 engine 根的 `_*.py`**：ruff 走 .gitignore，而 .gitignore 里
//      `engine/_*.py` 那一条让根下 10 份检查全部隐身。点名补上的是**已知的那一处**——
//      将来任何一条新的忽略规则（比如 `engine/local_*.py`）都会静悄悄再摘掉一批。
// 现在的分母是**事实**：自己走一遍盘上的 engine/，列出所有 .py（跳开依赖树与缓存目录），
// 拿它跟 ruff 实际会扫的清单对账；差集**自动补进命令行**（显式路径参数会压过忽略规则），
// 补完还差的逐份点名判红。这样「谁把文件加进 .gitignore」和「谁把文件删了」长得不一样，
// 而且不必有人记得回来加一行。
const SKIP_DIRS = new Set([
  '.venv', 'venv', '__pycache__', '.git', 'node_modules',       // 依赖树 / 版本库内部
  '.ruff_cache', '.mypy_cache', '.pytest_cache', '.tox',        // 工具缓存
]);
/** 盘上 engine/ 下所有 .py 的相对路径（正斜杠）。列不出目录**有意不吞异常**——那是这趟根本没量准。 */
function listDiskPy(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) out.push(...listDiskPy(path.join(dir, e.name), r)); continue; }
    if (e.name.endsWith('.py')) out.push(r);
  }
  return out;
}
const diskPy = listDiskPy(engineDir).sort();
if (!diskPy.length) {
  console.error('[engine-lint] 门禁空转：engine/ 下一份 .py 都没列到——范围出问题了，不是「没有问题」。');
  process.exit(1);
}

/** 跑一次 --show-files，返回 ruff 这一趟会扫到的相对路径集合。 */
function showFiles(targets) {
  const listed = spawnSync(exe, [...checkArgs, ...targets, '--show-files'], {
    ...checkOpts, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (listed.error || listed.status !== 0) {
    console.error('[engine-lint] ruff 未能列出文件', listed.status, listed.error?.message || listed.stderr || listed.signal);
    process.exit(1);
  }
  const set = new Set();
  for (const line of (listed.stdout || '').split(/\r?\n/)) {
    const s = line.trim();
    // 只收 .py：--show-files 还会把 pyproject.toml（配置来源）打进来，那不是被检查的源码，
    // 混进来会让下面「实扫 N 份」多报一份——数字得是真的。
    if (!s || !s.toLowerCase().endsWith('.py')) continue;
    const abs = path.isAbsolute(s) ? s : path.resolve(engineDir, s);
    set.add(path.relative(engineDir, abs).split(path.sep).join('/'));
  }
  return set;
}

// ① ruff 自己会发现哪些；② 盘上有、它没发现的，显式补进命令行（显式参数压过忽略规则）。
const discovered = showFiles(['.']);
const hidden = diskPy.filter((f) => !discovered.has(f));
const targets = ['.', ...hidden];
const finalSet = hidden.length ? showFiles(targets) : discovered;
const stillMissing = diskPy.filter((f) => !finalSet.has(f));
if (stillMissing.length) {
  console.error(`[engine-lint] 门禁空转：盘上这 ${stillMissing.length} 份 .py 无论如何都没进这一趟检查——范围出问题了，不是「没有问题」：`);
  for (const f of stillMissing.slice(0, 30)) console.error(`    · engine/${f}`);
  if (stillMissing.length > 30) console.error(`    · …另有 ${stillMissing.length - 30} 份`);
  process.exit(1);
}
const scanned = finalSet.size;
console.log(`[engine-lint] 范围对账：盘上 ${diskPy.length} 份 .py，ruff 自己发现 ${discovered.size} 份，`
  + `显式补进 ${hidden.length} 份（多半是被忽略规则挡住的），本趟实扫 ${scanned} 份——盘上的一份不少。`);

const r = spawnSync(exe, [...checkArgs, ...targets], { ...checkOpts, stdio: 'inherit' });
if (r.error || r.status === null) {
  // 起不来/被杀 ≠ 没问题：如实判红（这与「没装」是两回事，没装是环境缺件，起不来是这趟没跑成）。
  console.error(`[engine-lint] 未能跑完 ruff（${r.error ? r.error.message : '子进程异常终止'}）——按未验处理并判红，绝不假绿。`);
  process.exit(1);
}
if (r.status !== 0) {
  console.error('[engine-lint] 引擎静态检查未通过，ruff 退出码', r.status, '规则', FATAL_RULES.join(','));
  process.exit(r.status);
}
console.log(`[engine-lint] 引擎静态检查通过（致命档 ${FATAL_RULES.join(',')}·解释器 ${isVenv ? '受控 venv' : '全局回落'}）`);
