#!/usr/bin/env node
// RWR-B00 · verify 统一编排：--suite required|unit|contract|integration|security|types|build。
// 各脚本只直接调子运行器、绝不相互递归（文档硬约束）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enginePythonExe } from './engine-python.mjs'; // 引擎解释器的唯一真源（venv 优先·缺了回落全局并 WARN·绝不判红）
import { readCountsFiles, SKIP_MARKER_RE, verificationStatus } from './verify-counts.mjs'; // 机器计数与未验标记的唯一判据（纯函数可直接单测）
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源（绝对路径一律不经 shell·见那边的实测记录）
import { snapshotRealBackups, createStageGuard, settleStageTripwire, formatTripwireSummary } from './real-backup-tripwire.mjs'; // 真备份目录绊线的唯一真源（只读快照 + 判据 + 每关之后该做什么）
import { stageTimeoutMs, killStageTree } from './stage-timeout.mjs'; // 每一关的时限、超时后收拾整棵进程树的唯一真源（只抓卡死不抓慢）
import { startupCheckEnvironment } from './verify-startup-env.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const suite = (process.argv.includes('--suite') ? process.argv[process.argv.indexOf('--suite') + 1] : 'required') || 'required';

// ── T61（2026-09-05）：每次根验证把结果落盘 qa_reports/verify-<sha>-<YYYYMMDD-HHmm>.json ──
//   成功失败都写（失败也写＝绝不「一红就失忆」），供发布前对账取证。
//   这是**唯一写入点**：今后新增 suite 只管往下面的 run() 里加，落盘逻辑不必再碰。
const SUITES = []; // [{ label, ms, status: 'passed'|'failed'|'skipped', exitCode? }]
const startedAt = new Date();

// ── 真备份目录绊线（2026-09-10）：开跑前给本机真备份目录拍一张照，之后**每一关**跑完都核一次 ──
//   当天查实：门禁里临时起的实例过了 3:17 就往 ~/OwlAgent备份 里打包，还按文件名把用户唯一的真备份轮转删了；
//   T152 的「生产日志零新增」盯的是真实数据根的日志，损失却落在备份目录上，没人在看。
//   判据全在 scripts/real-backup-tripwire.mjs（只读；只认已知真实数据根的台账与备份状态，不信产品自己的「临时根」判断）；
//   这里只管三件事：每一关之后核一次、红了当场收工、拍不成照片记 skipped（绝不当绿）。
//   「红了记哪几行、落报告、退出；跳过记一行」的判定在 settleStageTripwire（那边有行为级测试），这里只把动作递过去。
const realBackupTally = { ok: 0, red: 0, skipped: 0 }; // 收尾汇总用：全都 skipped 时要明说「这一轮没盯住」
let realBackupSnap0 = null;
try {
  realBackupSnap0 = snapshotRealBackups();
  console.log(`[verify] 真备份目录绊线已布好（只读）：盯着 ${realBackupSnap0.dirs.map((d) => d.dir).join('、')}`);
  for (const n of realBackupSnap0.notes) console.warn(`[verify]   ⓘ ${n}`);
} catch (e) {
  console.warn(`[verify] ⚠ 真备份目录绊线开跑前拍不成照片（${e && e.message ? e.message : String(e)}）——第一关记 skipped，底片从那一关补上`);
}
const realBackupGuard = createStageGuard({
  snapshot0: realBackupSnap0,
  onRed: (_label, lines) => { for (const l of lines) console.error(l); },
  onSkip: (label, why) => console.warn(`[verify] ⚠ 真备份目录绊线：「${label}」之后没核成（${why}）——结果 json 记 skipped，不算绿`),
  onOk: (label, v) => {
    console.log(`[verify] ✓ 真备份目录绊线：「${label}」之后本机真备份目录没有说不清来路的改动${v.explained.length ? `（${v.explained.length} 处改动都记在真实例名下）` : ''}`);
    for (const w of v.warnings) console.warn(`[verify]   ⚠ ${w}`);
  },
});

function gitSha() {
  try {
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
    const s = (r.stdout || '').trim();
    return /^[0-9a-f]{6,}$/.test(s) ? s : 'nogit';
  } catch { return 'nogit'; }
}
function pyVersion() {
  // C26：这里原本自己又写了一份「venv 优先 + 全局回落」——同一逻辑当时在仓库里有三份各写一半。
  // 现在统一走 scripts/engine-python.mjs（那份的 quiet 关掉 WARN：报告头里打一行版本号而已，不该刷警告）。
  try {
    const r = spawnSync(enginePythonExe(root, { quiet: true }), ['-c', 'import sys;print("%d.%d.%d" % sys.version_info[:3])'], { encoding: 'utf8', timeout: 15_000 });
    return (r.stdout || '').trim() || 'unknown';
  } catch { return 'unknown'; }
}
function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; // 本机本地时间（json 里另有 UTC 的 generatedAt 可对齐）
}
// ── T92：三段计数的机器口径 ──
//   三支运行器各自把这一趟的真数字写进 qa_reports/_counts-<面>.json（走 .gitignore 的 qa_reports/_* 不入库）。
//   开跑前先清一次：不清的话，这一档没跑到的面会把**上一次**的数字当成本次结果写进报告，那就是假账。
const COUNT_FACES = ['backend', 'engine', 'frontend'];
const countsFile = (face) => path.join(root, 'qa_reports', `_counts-${face}.json`);
function clearCountsFiles() {
  // 清不掉不要紧：真正判「这个数是不是本次的」的是 judgeCounts 的 generatedAt 新鲜度，
  // 这一清只是省得盘上堆旧文件。（旧注释写着「清不掉就让下面的读取自己判断新鲜度」，
  // 而当时下面那支**一点新鲜度都不判**——2026-09-07 复核点名的假话，判据现已真的写上。）
  for (const face of COUNT_FACES) {
    try { fs.rmSync(countsFile(face), { force: true }); } catch { /* 见上：清不掉由新鲜度判据兜住 */ }
  }
}
clearCountsFiles();

// 结果落盘：绝不因写盘失败改变根验证结论（附带产物出错不许污染主结论，写不成只 warn 一行）。
function writeReport(status) {
  try {
    const dir = path.join(root, 'qa_reports');
    fs.mkdirSync(dir, { recursive: true });
    const sha = gitSha();
    // required 用规格文件名；其余 suite 追加后缀避免同分钟互相覆盖（仍匹配 verify-<sha>-* 通配）
    const name = suite === 'required'
      ? `verify-${sha}-${stamp(startedAt)}.json`
      : `verify-${sha}-${stamp(startedAt)}-${suite}.json`;
    // T92：三段计数的机器口径。这一档没跑到、或者盘上那份是上一趟留下的（generatedAt 早于本次开跑），
    // 一律留 null——留白是实话，拿旧数顶上是假账。
    const { counts, notes } = readCountsFiles(countsFile, COUNT_FACES, startedAt.getTime(), fs);
    const report = {
      generatedAt: new Date().toISOString(),
      suite,
      status,                       // 'passed' | 'failed' | 'unverified'
      gitSha: sha,
      node: process.version,
      python: pyVersion(),
      platform: `${process.platform}-${process.arch}`,
      totalMs: Date.now() - startedAt.getTime(),
      suites: SUITES,               // 各 run() 的 { label, ms, status }
      counts,
      realBackupTripwire: { ...realBackupTally }, // 绊线核了几关 / 红几关 / 几关没核成（skipped 不算绿）
    };
    fs.writeFileSync(path.join(dir, name), JSON.stringify(report, null, 2));
    console.log(`[verify] 结果已落盘 qa_reports/${name}（status=${status}）`);
    const tw = formatTripwireSummary(realBackupTally);
    if (tw) (tw.level === 'warn' ? console.warn : console.log)(tw.line);
    const c = report.counts;
    // partial＝那一趟没跑完（子进程被杀等）：数字照收，但这里必须标出来，
    // 否则残缺计数会以完整结果的身份被拿去跟提交说明对账。
    const seg = (label, v) => `${label} ${v ? `${v.pass}/${v.total}${v.partial === true ? '（残缺·未跑完）' : ''}` : '—（本档没跑）'}`;
    console.log(`[verify] 本次机器计数：${seg('后端', c.backend)} · ${seg('引擎', c.engine)} · ${seg('前端', c.frontend)}`);
    for (const n of notes) console.log(`[verify]   ⓘ ${n}`);
    console.log(`[verify] 记得把这份留档一起入库：git add qa_reports/${name}`);
  } catch (e) {
    console.warn(`[verify] 结果落盘失败（不影响验证结论）：${e && e.message ? e.message : String(e)}`);
  }
}

/**
 * 跑一关。`opts.retryOnCrash` 给一个判据时，撞上它就**重跑一次**（只重跑一次）。
 *
 * 为什么是「重跑」而不是「判良性放行」：`npm run build` ＝ `前端 && 后端`，前端那一步崩了就短路，
 * **后端压根没构建**——放行会留下过期的 dist，而这一关的题目恰恰是「e2e 打 dist 必须新鲜」。
 * 构建是幂等的、代价三十秒，重跑一次既保住了这一关的保证，也不用拿随机变红去堵所有下游。
 * 判据必须自己写得足够窄；再崩一次照旧当场红。
 */
function run(label, cmd, args, opts = {}) {
  const { retryOnCrash, detectSkip, ...rest } = opts;
  console.log(`\n===== [verify:${suite}] ${label} =====`);
  const t0 = Date.now();
  // 2026-09-15 优化盘点：每一关都有时限（按历次通过耗时留足余量·只抓卡死不抓慢）——此前一关卡住也会「慢慢跑绿」
  //   （留档实测性能基线关跑过 37 分钟照记通过）；托管机更慢，由 OWL_VERIFY_TIMEOUT_SCALE 整体放大，OWL_VERIFY_STAGE_TIMEOUT=0 整体关掉。
  const limitMs = stageTimeoutMs(label);
  const limitOpt = limitMs > 0 ? { timeout: limitMs } : {};
  // detectSkip：这一关允许「环境里没这个工具 -> 如实跳过、退 0」（例：ruff 没装）。
  // 跳过必须**在结果 json 里留痕**（status:'skipped'），绝不冒充绿——照 scripts/startup-check.mjs
  // 那句「打印 SKIP、退出 0，并在末行明确标『未验』——不算绿」。
  const capture = typeof retryOnCrash === 'function' || detectSkip === true;
  // 该不该经 shell 起，交给 scripts/spawn-policy.mjs 那份唯一真源判（绝对路径一律不经 shell——
  // 仓库落在带空格的路径下时，shell 拼接会把命令劈开；那边写着端到端实测记录）。
  const executable = spawnCommand(cmd);
  const useShell = needsShell(executable);
  const once = () => (capture
    ? spawnSync(executable, spawnArguments(cmd, args), { cwd: root, encoding: 'utf8', shell: useShell, ...limitOpt, ...rest })
    : spawnSync(executable, spawnArguments(cmd, args), { cwd: root, stdio: 'inherit', shell: useShell, ...limitOpt, ...rest }));
  let r = once();
  let retried = false;
  if (capture) process.stdout.write(`${r.stdout || ''}${r.stderr || ''}`); // 照旧全量打印，只是晚一步
  if (capture && r.status !== 0 && typeof retryOnCrash === 'function' && retryOnCrash(`${r.stdout || ''}${r.stderr || ''}`, r.status)) {
    retried = true;
    console.warn(`\n[verify] ⚠ ${label} 撞上已知的「干完活之后崩在退出」（退出码 ${r.status}）——重跑一次。`);
    console.warn('[verify]   这不是放行：再崩一次照旧判红。连续复现就说明它不再是偶发，得当真问题查。');
    r = once();
    process.stdout.write(`${r.stdout || ''}${r.stderr || ''}`);
  }
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  if (timedOut) {
    // spawnSync 到点只结束直接子进程（经 shell 起的是外壳）——真干活的孙子进程会留成孤儿，把后面几关一起拖垮，先收拾干净。
    const killed = killStageTree(r.pid, t0);
    console.error(`\n[verify] ✖ ${label} 超过时限 ${Math.round(limitMs / 60000)} 分钟仍没结束——按卡死判红（时限按历次通过耗时留足了余量，只抓卡死不抓慢；托管机可用 OWL_VERIFY_TIMEOUT_SCALE 整体放大）${killed > 0 ? `，已收拾这一关留下的 ${killed} 个进程` : ''}`);
  }
  // 真备份目录绊线：这一关的进程一回来、判它红绿之前先核一次。红＝这一关里有实例往本机真备份目录里写了 / 删了
  //   说不清来路的东西——照 T152 那段当场收工（先落盘再退出），这一关自己的红绿也照记一行（绝不一红就失忆）。
  const tw = realBackupGuard.check(label);
  const twNext = settleStageTripwire(tw, { label, ms: Date.now() - t0, exitCode: r.status, retried }, {
    push: (row) => SUITES.push(row),
    error: (line) => console.error(line),
    writeReport,
    exit: (code) => process.exit(code),
    tally: realBackupTally,
  });
  if (twNext === 'stopped') return;
  if (r.status !== 0) {
    SUITES.push({ label, ms: Date.now() - t0, status: 'failed', exitCode: r.status ?? 1, retried, ...(timedOut ? { timedOut: true, limitMs } : {}) });
    console.error(`\n[verify] ✖ ${label} 失败（退出码 ${r.status}）——根验证失败，后续任务不得继续（文档执行约定）`);
    writeReport('failed'); // 先落盘再退出：失败跑同样要留下可追溯的结果 json
    process.exit(r.status ?? 1);
  }
  const skippedRun = detectSkip === true && SKIP_MARKER_RE.test(`${r.stdout || ''}${r.stderr || ''}`);
  SUITES.push({ label, ms: Date.now() - t0, status: skippedRun ? 'skipped' : 'passed', ...(retried ? { retried: true } : {}) });
  if (skippedRun) console.warn(`[verify] 提示：${label} 本环境未验（结果 json 已记 status=skipped，不算绿）`);
}

/**
 * 「干完活之后崩在退出」的判据（窄到只认这一种）：Windows 上 Node 的 libuv 清理阶段撞断言
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，退出码 0xC0000409（3221226505）。
 * 与 apps/backend/test/e2e-parallel.mjs 里那条同一把尺：**必须同时看到活真的干完了**
 * （前端构建打出「built in」那一行），少一条就不算，照旧判红。
 * 2026-09-06 实测：一次门禁在这里红了，而同一份代码紧接着连跑三次构建 3/3 干净——是偶发。
 */
const BENIGN_EXIT_CRASH = (out, code) =>
  code === 3221226505 && /UV_HANDLE_CLOSING/.test(out) && /built in /.test(out);

// ── T152 生产日志零新增：门禁全程绝不许往真实数据根写日志（写了＝有验收脚本泄到真机了）──
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(os.homedir(), '.owlagent', 'app');
const todayStamp = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const logLines = (stamp) => { try { return fs.readFileSync(path.join(APP_DATA, 'logs', `app-${stamp}.log`), 'utf8').split('\n').length; } catch { return 0; } };
// 用户本机 8787 常驻：产品自己也在写日志，归因不到门禁头上——探活到就降级为警告（绝不假红）。
async function prodBackendAlive() {
  try { const r = await fetch('http://127.0.0.1:8787/api/health', { signal: AbortSignal.timeout(1500) }); return r.status < 500; } catch { return false; }
}

// suite=types（`npm run typecheck` 走的就是它）**必须仍然三档全跑**——它是开发者「不构建就想验类型」的
// 独立入口，也是本仓最高频的自证方式；照卡面字面「只留引擎 compileall」＝把一条本来能用的路打死（铁律 0）。
const TYPES = () => {
  run('后端类型检查', 'npx', ['tsc', '--noEmit'], { cwd: path.join(root, 'apps/backend') });
  run('前端类型检查', 'npx', ['vue-tsc', '--noEmit'], { cwd: path.join(root, 'apps/frontend') });
  // C26：测试目录是**另加一趟**，上面主档那两行一个字不动（生产源码的严格档照跑）。
  //   七万多行测试代码此前从没进过类型检查；这一趟连带把「测试档不许偷偷放宽编译选项」一并比对了。
  run('测试目录类型检查（两端）', 'node', ['scripts/typecheck-test.mjs']);
  run('引擎静态检查（致命档）', 'node', ['scripts/engine-lint.mjs'], { detectSkip: true });
  // 2026-09-24 随本机与随包 Python 升级加严：-f 强制全部重编（.pyc 新鲜的文件原先会被跳过、查不到）、测试目录一并编、
  //   SyntaxWarning 当错误（3.12 起「无效转义」等是 SyntaxWarning，以后的版本直接报错——现在就拦下）。
  run('引擎编译检查', enginePythonExe(root), ['-X', 'utf8', '-W', 'error::SyntaxWarning', '-m', 'compileall', '-q', '-f', 'owlagent_engine', 'tests'], { cwd: path.join(root, 'engine') });
};

// required 专用（T154 去重）：这一档跑在 `npm run build` **之后**，而 build 已经真编译过两端
//   （apps/backend: `tsc -p tsconfig.json`；apps/frontend: `vue-tsc --noEmit && vite build`），
//   再跑一遍 tsc/vue-tsc 是纯重复（实测 4.9s + 8.3s）。引擎没进 build，所以 compileall 留着。
//   ★ 去掉的是「同一件事做两遍」的第二遍，不是一道检查：类型错误照样会在 build 那步当场红。
const TYPES_AFTER_BUILD = () => {
  // C26：build 跑的是 `tsc -p tsconfig.json`，只编 src —— 测试目录一次都没被编过，
  //   所以这两行不是「同一件事做两遍」，是 build 覆盖不到的那一半。
  run('测试目录类型检查（两端）', 'node', ['scripts/typecheck-test.mjs']);
  run('引擎静态检查（致命档）', 'node', ['scripts/engine-lint.mjs'], { detectSkip: true });
  // 2026-09-24 随本机与随包 Python 升级加严：-f 强制全部重编（.pyc 新鲜的文件原先会被跳过、查不到）、测试目录一并编、
  //   SyntaxWarning 当错误（3.12 起「无效转义」等是 SyntaxWarning，以后的版本直接报错——现在就拦下）。
  run('引擎编译检查', enginePythonExe(root), ['-X', 'utf8', '-W', 'error::SyntaxWarning', '-m', 'compileall', '-q', '-f', 'owlagent_engine', 'tests'], { cwd: path.join(root, 'engine') });
};

// ── T154：入库的三份门禁报告若太旧，说明有人改了代码没重跑门禁就提交。开跑前先看一眼（此刻还是上次入库的内容）。
//   **只警告不拦**：刚 clone 的干净仓库、打包验证目录、源码导出副本里报告一定是旧的，拦了＝这些环境跑不了 verify。
const warnStaleReports = () => {
  for (const relPath of ['scripts/test-manifest.report.json', 'scripts/coverage-report.json', 'scripts/perf-baseline.json',
    'scripts/textgate-baseline.json', 'scripts/source-families-baseline.json']) {
    let days = null;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'));
      days = (Date.now() - Date.parse(j.generatedAt)) / 86400000;
    } catch { days = null; }
    if (days === null || !Number.isFinite(days)) console.warn(`[verify] ⚠ ${relPath} 读不到或没有 generatedAt（首跑会补上）`);
    else if (days > 7) console.warn(`[verify] ⚠ ${relPath} 是 ${Math.round(days)} 天前的（超 7 天）——入库的门禁证据已过期，本次跑完记得把新报告一起提交`);
    else console.log(`[verify] ⓘ ${relPath} 生成于 ${Math.round(days * 24)} 小时前`);
  }
};

if (suite === 'types') {
  TYPES();
} else if (suite === 'build') {
  run('构建（前端+后端）', 'npm', ['run', 'build']);
} else if (suite === 'unit') {
  run('清单', 'node', ['scripts/test-manifest.mjs']);
  // 标签里刻意不写死项数：门禁自己每趟打印 N/N，回执再写死一个数字迟早又对不上（这里原先写着「五项」，实际早已不是五项）。
  run('源码门禁（T151·grep 级秒跑·项数见脚本自报）', 'node', ['scripts/source-gates.mjs']);
  // P9（2026-09-07）：这两道**秒跑**的闸此前只在 required 档随后端 npm test 间接跑到
  //   （textgate 那道由 apps/backend/test/unit/textgate-ratchet.test.ts 的「闸·真仓库」spawn 起来），
  //   unit 快档一条都没有。快档就是给「不想等四十分钟、先自查一遍」用的，把它们补进来。
  run('文本闸棘轮（文本只降·行为只涨·范围只扩）', 'node', ['scripts/textgate-gate.mjs']);
  run('合并读家族（无孤儿·无死路径·台账没漂）', 'node', ['scripts/source-families-gate.mjs']);
  run('后端单元', 'node', ['scripts/run-backend-tests.mjs', 'apps/backend/test/unit/test-manifest.test.ts']);
  run('前端单元', 'node', ['scripts/run-frontend-tests.mjs']);
} else if (suite === 'contract' || suite === 'integration') {
  // B00 阶段这两层暂由既有回归套件承载（合同/集成用例随 S01/D05… 任务卡拆入专属目录后再分流）。
  console.log(`[verify:${suite}] B00 阶段＝既有回归套件承载（后续任务卡拆分专属目录）`);
  run('后端回归', 'node', ['scripts/run-backend-tests.mjs']);
} else if (suite === 'security') {
  // RWR-S01 起：安全套件＝专属 test/security/** + 既有回归（安全负测绝不缺席必需门禁）。
  const secDir = path.join(root, 'apps/backend/test/security');
  const files = fs.existsSync(secDir) ? fs.readdirSync(secDir).filter((f) => /\.test\.ts$/.test(f)).map((f) => path.join('apps/backend/test/security', f)) : [];
  console.log(`[verify:security] 安全专属用例 ${files.length} 项`);
  if (files.length) run('安全专属', 'node', ['scripts/run-backend-tests.mjs', ...files]);
  run('后端回归', 'node', ['scripts/run-backend-tests.mjs']);
} else {
  // required：全量
  // 黑盒报告（2026-08-18 发布门禁缺口）：RPA/安全 e2e 必须进 required——且先构建（e2e 打的是 dist，不构建就是拿旧 dist 自欺）。
  const backend = path.join(root, 'apps/backend');
  const stamp0 = todayStamp();
  const lines0 = logLines(stamp0); // T152：开跑前先记生产日志行数

  warnStaleReports(); // T154：先看一眼入库报告的新鲜度（此刻还是上次入库的内容，下面的门禁才会重写它们）

  run('清单', 'node', ['scripts/test-manifest.mjs']);
  run('源码门禁（T151·grep 级秒跑·项数见脚本自报）', 'node', ['scripts/source-gates.mjs']);
  run('构建（前端+后端·e2e 打 dist 必须新鲜）', 'npm', ['run', 'build'], { retryOnCrash: BENIGN_EXIT_CRASH });
  // P1-25-C：真实 verifyStopTarget + _stop.ps1 必须进 Windows required；其他平台如实未验，绝不冒充 passed。
  if (process.platform === 'win32') {
    run('Windows 原生受控停止', 'powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/test-windows-native.ps1']);
  } else {
    console.warn('[verify] [verify-skip] SKIP：Windows 原生受控停止只能在 Windows 真验');
    SUITES.push({ label: 'Windows 原生受控停止', ms: 0, status: 'skipped' });
    run('macOS / Linux 启动链真机验收', 'node', ['scripts/test-posix-native.mjs']);
  }
  // 性能基线放在**构建之后、重活之前**：机器最凉、数字最可复现（跑完 20 分钟重活再量，噪声吃掉信号）
  run('性能基线（五项·只许改善）', 'node', ['scripts/perf-baseline.mjs']);
  // 【T154 去重】原来这里是 run('后端', …)＝`npm test`，而下面覆盖率门禁里的 spawnSync('npm', ['test'])
  //   跑的是**同一套**，只是带 V8 插桩。同一套跑两遍是纯重复——合成一趟，并挪到原「后端」的位置
  //   （早失败早收工，不再排在 20 分钟重活之后）。后端套件红了照样当场红，一条断言都没少跑。
  //   要单跑不带插桩的后端全量：node scripts/run-backend-tests.mjs
  run('后端全量套件 + 覆盖率门禁（同一趟 npm test·带 V8 插桩）', 'node', ['scripts/coverage-gate.mjs']);
  // 【T154 去重】RPA 端到端 / 安全负向端到端 / 新手引导端到端 三支已由下方「e2e 并行门禁」逐字同样地跑
  //   （三支源码均不读外部 UI 基址＝自足，编排器对它们的调用就是 node test/<file>，与这里原来那行一模一样）。
  //   摘掉的是重复的那一遍，不是一道真验；「去重不缩面」由 regression-packaging.test.ts 逐支钉死。
  //   要单跑：node test/e2e-rpa.mjs / test/e2e-security-p0.mjs / test/e2e-onboarding.mjs
  run('前端', 'node', ['scripts/run-frontend-tests.mjs']);
  run('引擎', 'node', ['scripts/run-engine-tests.mjs']);
  run('遗留独立检查', 'node', ['scripts/run-legacy-tests.mjs']);
  TYPES_AFTER_BUILD(); // T154：build 已真编译两端，这里只补引擎 compileall（npm run typecheck 那条路仍三档全跑）
  run('故障注入（真独立故障目录 test/fault）', 'node', ['scripts/fault-tests.mjs']); // 2026-08-22 进必需门禁；T154：storage/jobs 两组已被上面那趟 npm test 覆盖，改为 --group 点名复跑

  // ── T152：把「注册了却从不被必跑」的几道真验收进 required（并行 e2e 是大头，见下方耗时提示）──
  //   T154 去重已落地：三支自足 e2e 与 4 支 parity 不再在上面单跑一遍，全部交给这道并行门禁跑（逐字等价）。
  console.log('\n[verify] ⓘ 接下来是并行 e2e 门禁：test/ 下全部 e2e-*/headless-* 验收脚本一支不漏（当前 78 件·并发按核数：≥8 核 2 路、否则 1 路·并发档单件 480s、串行档 900s），\n            含 RPA / 安全负向 / 新手引导 / 四支界面对照 / 三宽响应式体检 / 五支客户交接冒烟，这一整段预计 40~70 分钟。\n            别中途打断当失败——件数与耗时可先用 `node test/e2e-parallel.mjs --list` 核对。');
  run('e2e 并行门禁（含串行档·含界面对照 4 支）', 'node', ['test/e2e-parallel.mjs'], { cwd: backend });
  // 【T154 去重】界面对照门禁（npm run e2e:parity）＝ `node test/_run-rpa-isolated.mjs headless-*-parity.mjs` 四连，
  //   而这四支都读外部 UI 基址＝「要基址」型，并行门禁对它们的调用正是同一句 _run-rpa-isolated 包装——逐字相同。
  //   摘掉重复的那一遍。要单跑：cd apps/backend && npm run e2e:parity
  // 客户交接 5 支冒烟（T146 若把它们改名成 e2e-customers-*.mjs 收进并行门禁，这里自动跳过、绝不重复跑）
  for (const f of ['_smoke_t81.mjs', '_smoke_t81b.mjs', '_smoke_t82.mjs', '_smoke_t82b.mjs', '_smoke_t83.mjs']) {
    if (fs.existsSync(path.join(backend, 'test', f))) run('客户交接冒烟 ' + f, 'node', ['test/' + f], { cwd: backend });
  }

  // T91 启动链段：计划任务在册·监督器锁仍在服务（判据＝supervisor-policy.lockVerdict）·心跳 <60s·/api/health 200
  //   （非 Windows/未安装态打印 SKIP 退 0 并标「未验」，不算绿）
  // P4 数据面段（任何平台、任何安装态都算）：每日备份 + 磁盘水位。
  //   硬红只给「机器自己坏了」——备份开着却上轮没落成包、磁盘 critical，这两条即使在 SKIP 路径也判红；
  //   超期/低水位/开关关着只打软报、退 0（OWLAGENT_STARTUP_CHECK_STRICT=1 时软报升红）。
  run('启动链断言', 'node', ['scripts/startup-check.mjs'], { detectSkip: true, env: startupCheckEnvironment(process.env) });

  // ── T152：生产日志零新增（门禁跑完，真实数据根当日日志一行都不该多）──
  const stamp1 = todayStamp();
  if (stamp1 !== stamp0) {
    console.log(`\n[verify] ⓘ 生产日志核对跳过：门禁跨了零点（${stamp0} → ${stamp1}），当日文件已换，如实不判。`);
  } else {
    const lines1 = logLines(stamp1);
    if (lines1 === lines0) {
      console.log(`\n[verify] ✓ 生产日志零新增（${APP_DATA}/logs/app-${stamp1}.log 行数 ${lines0} 未变）——没有一支验收脚本泄到真实数据根`);
    } else if (await prodBackendAlive()) {
      console.log(`\n[verify] ⚠ 生产日志 +${lines1 - lines0} 行，但本机 8787 生产实例正在运行（它自己也在写日志，上面的启动链断言也刚探过它的健康），归因不到门禁头上——按不判红处理。要硬判请先停掉 8787 再跑。`);
    } else {
      console.error(`\n[verify] ✖ 生产日志被写脏：${APP_DATA}/logs/app-${stamp1}.log 从 ${lines0} 行涨到 ${lines1} 行，且本机没有生产实例在跑`);
      console.error('  ⇒ 有验收脚本绕过隔离写到了真实数据根。查最近改动的 headless-*/e2e-* 脚本是否漏了 _iso-guard、或漏走 _run-rpa-isolated。');
      SUITES.push({ label: '生产日志零新增', ms: 0, status: 'failed', exitCode: 1 });
      writeReport('failed'); // T61：这条也是「失败跑」，同样先落盘再退出
      process.exit(1);
    }
  }
}
const finalStatus = verificationStatus(SUITES);
writeReport(finalStatus);
if (finalStatus === 'passed') console.log(`\n[verify] ✓ suite=${suite} 全部通过`);
else console.warn(`\n[verify] ◐ suite=${suite} ${finalStatus === 'unverified' ? '有未验项（不是全部通过）' : '未通过'}`);
