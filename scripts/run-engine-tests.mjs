#!/usr/bin/env node
// RWR-B00 · 引擎测试运行器：用仓库内受控 venv（engine/.venv）跑 python -m unittest，杜绝开发机全局环境干扰。
//  · 首次运行自动建 venv 并按 engine/requirements.lock 装锁定的三方库；
//  · 支持文件参数（只跑指定测试）与 --discover（全量发现，默认）；
//  · 退出码透传子进程。
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { venvPythonPath, pythonVersion, meetsFloor, suggestedVersion, requiresPythonFloor, GLOBAL_PYTHON } from './engine-python.mjs';
import { judgeSkips } from './engine-skip-ratchet.mjs'; // 跳过棘轮的判据（纯函数·单测在 test/unit/engine-toolchain.test.ts）
import { sweepBeforeTests } from './sweep-test-temp.mjs'; // 开跑前顺手清过期测试残留（已知问题第 11 条根治）
import { listTestModules, planShards, defaultShardCount, aggregateShards } from './engine-shards.mjs'; // 全量 discover 按模块分片并行（2026-09-23 质检提速·纯函数单测在 test/unit/engine-shards.test.ts）

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
sweepBeforeTests('engine-tests'); // 临时目录攒上万条目会把整台机器拖慢（真机实测：引擎全量 785s→超 1500s）
const engineDir = path.join(root, 'engine');
const venvDir = path.join(engineDir, '.venv');
const lock = path.join(engineDir, 'requirements.lock');
const isWin = process.platform === 'win32';
const py = venvPythonPath(root); // 解释器路径的唯一真源在 scripts/engine-python.mjs
// 硬地板**现读** engine/pyproject.toml 的 requires-python，这里不留第二份数字。
// 手抄一份的后果是「改了 pyproject、守卫还按老数拒人」，而那种漂移只能再加一道自洽闸去追；
// 不产生第二份数，就没有什么要追的。
const FLOOR = requiresPythonFloor(root);

const setupOnly = process.argv.includes('--venv-only');

// 版本探测、安装和测试共用这份环境。保留离线源和镜像，排除父环境的解释器及安装目标。
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(PIP_(TARGET|PREFIX|ROOT|USER|PYTHON)|VIRTUAL_ENV|PYTHON(PATH|HOME))$/i.test(name)) delete env[name];
}
Object.assign(env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PIP_DISABLE_PIP_VERSION_CHECK: '1' });

// -I 会忽略 PYTHONUTF8。旧版 pip 否则会用系统代码页读取带中文注释或路径的 UTF-8 锁文件。
const isolated = ['-I', '-X', 'utf8'];

function checkInstallConfig(pip) {
  // pip.ini / pip.conf 同样能改变安装位置。只报告选项名，配置中的地址或凭据不写入日志。
  const result = spawnSync(py, [...isolated, ...pip, 'config', 'list'], { env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('无法检查虚拟环境的 pip 配置，未安装依赖。');
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(?:global|install|:env:)\.(target|root|prefix|python|dry-run)=(.*)$/i.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    const value = raw.trim().replace(/^['"]|['"]$/g, '');
    if (!value || (key === 'dry-run' && /^(0|false|no|off|n|f)$/i.test(value))) continue;
    throw new Error('pip 设置了 ' + key + '，无法确认依赖会写入本项目。请移除该选项后重试。');
  }
}

// pip check 只检查已经安装的包之间的依赖，空环境也能通过。按锁文件的版本条件逐个检查直接依赖。
const verifyLock = [
  'import sys, re, importlib.metadata as metadata',
  'from pathlib import Path',
  'try: from packaging.requirements import Requirement',
  'except ImportError: from pip._vendor.packaging.requirements import Requirement',
  'bad = []',
  'for line in Path(sys.argv[1]).read_text(encoding="utf-8-sig").splitlines():',
  '    line = re.sub(r"(^|\\s+)#.*", "", line).strip()',
  '    if not line: continue',
  // 离线验收也会用实际 wheel 路径作为一行。wheel 文件名中的项目名和版本已按标准转义。
  '    if line.lower().endswith(".whl") and Path(line).is_file():',
  '        fields = Path(line).stem.split("-")',
  '        line = fields[0] + "==" + fields[1]',
  '    req = Requirement(line)',
  '    if req.marker and not req.marker.evaluate(): continue',
  '    try: dist = metadata.distribution(req.name)',
  '    except metadata.PackageNotFoundError: bad.append(req.name); continue',
  '    here = Path(dist.locate_file("")).resolve().is_relative_to(Path(sys.prefix).resolve())',
  '    if not here or not req.specifier.contains(dist.version, prereleases=True): bad.append(req.name)',
  'if bad: sys.exit("Missing or mismatched virtualenv packages: " + ", ".join(bad))',
].join('\n');

function ensureVenv() {
  const pending = path.join(venvDir, '.owlagent-deps-pending');
  const fresh = !fs.existsSync(py);
  const previous = fs.lstatSync(pending, { throwIfNoEntry: false });
  const sync = fresh || setupOnly || !!previous;
  if (fs.lstatSync(venvDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('虚拟环境目录指向其他位置，已停止自动安装。请检查 ' + venvDir);
  }
  const marker = 'owlagent-engine-install-v1\n';
  if (previous && (!previous.isFile() || previous.nlink !== 1 || previous.size !== marker.length ||
      fs.readFileSync(pending, 'utf8') !== marker)) {
    throw new Error('无法确认上次安装的状态，已保留现场。请检查 ' + pending);
  }
  // 创建解释器后、安装 pip 前也可能中断。先记下未完成状态，下一次普通测试才能自动续装。
  if (fresh) fs.mkdirSync(venvDir, { recursive: true });
  if (sync && !previous) fs.writeFileSync(pending, marker, { flag: 'wx' });
  if (fresh) {
    console.log('[engine-tests] 正在创建受控 venv…');
    const r = spawnSync(GLOBAL_PYTHON, [...isolated, '-m', 'venv', venvDir], { stdio: 'inherit', env });
    if (r.status !== 0) throw new Error('创建 venv 失败，请确认已安装 Python ' + (FLOOR ? FLOOR.text + '+' : '（版本要求见 engine/pyproject.toml）'));
  }
  // 大版本一升就自动拒跑是旧版逐位比较的问题。沿用统一的元组比较，版本不符时不修改依赖。
  const version = pythonVersion(py, { env });
  if (!meetsFloor(version, FLOOR)) {
    throw new Error('venv Python 版本不可用（' + (version ? version.text : '取不到') + '），需要 ' +
      (FLOOR ? FLOOR.text + '+' : '见 engine/pyproject.toml 的 requires-python'));
  }
  if (!sync) return version;

  const run = (args) => spawnSync(py, [...isolated, ...args], { stdio: 'inherit', env }).status;
  const probe = run(['-c', [
    'import importlib.util, os, sys',
    'if sys.prefix == sys.base_prefix or not os.path.samefile(sys.prefix, sys.argv[1]): sys.exit(1)',
    'sys.exit(0 if importlib.util.find_spec("pip") else 2)',
  ].join('\n'), venvDir]);
  if (probe !== 0 && probe !== 2) throw new Error('不是本项目的虚拟环境，未安装依赖。请检查 ' + venvDir);

  if (probe === 2 && run(['-m', 'ensurepip', '--upgrade']) !== 0) {
    throw new Error('此虚拟环境缺少 pip，请为 Python 安装 venv 和 ensurepip 后重试。');
  }
  console.log('[engine-tests] 正在核对并补齐锁定依赖…');
  const pip = ['-m', 'pip', '--require-virtualenv', '--disable-pip-version-check', '--no-input'];
  checkInstallConfig(pip);
  if (run([...pip, 'install', '--quiet', '--no-user', '-r', lock]) !== 0 ||
      run([...pip, 'check']) !== 0 || run(['-c', verifyLock, lock]) !== 0) {
    throw new Error('依赖安装或检查失败。修复上方问题后重新运行 node scripts/run-engine-tests.mjs --venv-only。');
  }
  fs.unlinkSync(pending);
  return version;
}

// The pending file records interrupted work. It cannot also tell whether a
// second setup is still running. Serialize the check and install in this venv
// only, then release the lock before the test suite starts.
async function prepareVenv() {
  if (fs.lstatSync(venvDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('虚拟环境目录指向其他位置，已停止自动安装。请检查 ' + venvDir);
  }
  fs.mkdirSync(venvDir, { recursive: true });
  const dir = path.join(venvDir, '.owlagent-deps-installing');
  const token = 'owner-' + process.pid + '-' + randomUUID();
  const marker = path.join(dir, token);
  const started = performance.now();
  let notified = false;
  function release(file) {
    // Each contender removes only the owner it actually observed. A competing
    // recovery will see ENOENT. Never recursively delete an unknown directory.
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
  for (;;) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    try {
      const info = fs.lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('安装锁路径异常，请检查 ' + dir);
      const entries = fs.readdirSync(dir);
      if (entries.length) {
        const owner = /^owner-([1-9]\d{0,9})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(entries[0]);
        const prior = path.join(dir, entries[0]);
        const stat = fs.lstatSync(prior);
        if (!owner || entries.length !== 1 || !stat.isFile() || stat.nlink !== 1 || stat.size !== 0 ||
            Number(owner[1]) > 2147483647) {
          throw new Error('无法确认安装锁的来源，已保留现场。请检查 ' + dir);
        }
        try {
          process.kill(Number(owner[1]), 0);
        } catch (error) {
          if (error.code === 'ESRCH') {
            release(prior);
            continue;
          }
          if (error.code !== 'EPERM') throw error;
        }
      } else if (Date.now() - info.mtimeMs > 10_000) {
        // The previous process may have stopped just before publishing its PID
        // or after unlinking it. Only an empty directory can be removed here.
        fs.rmdirSync(dir);
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error.code !== 'ENOTEMPTY') throw error;
    }
    if (performance.now() - started > 15 * 60_000) {
      throw new Error('另一进程仍在配置引擎。请等它结束后重试。');
    }
    if (!notified) console.log('[engine-tests] 正在等待本项目的另一项依赖安装完成…');
    notified = true;
    await wait(150);
  }
  try {
    fs.writeFileSync(marker, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    try { fs.rmdirSync(dir); } catch { /* keep unexpected entries */ }
    throw error;
  }
  try {
    // Check again after waiting. The first process may have finished or failed.
    return ensureVenv();
  } finally {
    release(marker);
  }
}

let v;
try {
  v = await prepareVenv();
} catch (e) {
  console.error('[engine-tests] ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
}

if (setupOnly) {
  console.log('[engine-tests] --venv-only：受控 venv 已备齐（' + (v ? v.text : '版本未知') + '）');
  process.exit(0);
}

// 建议版本（engine/.python-version）与本机不一致只 **WARN**，绝不拒跑：
// 硬拒＝本机 3.10 的开发者从此跑不了引擎测试，5900 多条用例整套失联（铁律 0）。
// 从 OwlAgent 终端运行测试时，隔离当前账号、工作区和任务。每个分片由
// test_000_suite_guard 在系统临时目录各自建立数据根，避免并发覆盖或命中旧断点。
for (const key of Object.keys(env)) {
  if (/^OWLAGENT_(APP_DATA|AGENT_DATA|DATA_ROOTS|FS_ROOT|FILES_ROOT|JOB_ID)$/i.test(key)) delete env[key];
}

const sug = suggestedVersion(root);
if (sug && v && (sug.major !== v.major || sug.minor !== v.minor)) {
  console.warn(`[engine-tests] 提示：本机受控 venv 是 ${v.text}，而 engine/.python-version 建议 ${sug.text}（CI 也跑这个）——两把尺不同，本机绿了不代表 CI 绿。`);
}

const args = process.argv.slice(2).filter((a) => a !== '--discover');
const files = args.filter((a) => !a.startsWith('--'));
// ── 机器口径出口（C26）────────────────────────────────────────────────────────
// engine/unittest_json_runner.py 的 CLI 与 `python -m unittest` 完全一致，只是多落一份
// 结果 json（testsRun/failures/errors/skipped 直接取自 unittest 的 TestResult 公开字段）。
// **拿不到它就回落 `-m unittest`**：打包裁剪目录/源码导出副本里这个文件可能不在，
// 照字面「必须走 json 口」会把「引擎测试还能跑」这个能力砍掉（铁律 0）。
const jsonRunner = path.join(engineDir, 'unittest_json_runner.py');
const useJsonRunner = fs.existsSync(jsonRunner);
const resultJson = path.join(os.tmpdir(), `owl-engine-result-${process.pid}-${randomUUID()}.json`);
if (!useJsonRunner) console.warn('[engine-tests] 未找到 engine/unittest_json_runner.py，回落 `-m unittest`（跳过数将按未验处理，不按 0 处理）');
const baseForward = useJsonRunner ? ['-X', 'utf8', jsonRunner] : ['-X', 'utf8', '-m', 'unittest'];
// 文件参数 → 模块名（engine/tests/test_x.py → tests.test_x）；已是模块名（含点且非 .py）则原样直用。
const modsFromFiles = files.map((f) => {
  if (!f.endsWith('.py')) return f;
  const abs = path.resolve(f);
  const relp = path.relative(engineDir, abs).split(path.sep).join('/').replace(/\.py$/, '');
  return relp.replace(/\//g, '.');
});
// 每片独立计时。只有 unittest 确实跑完了用例才刷新，刷日志的卡死测试仍会被终止。
// 不支持机器结果的旧引擎保留原来的总时限。
const timeout = files.length ? 600_000 : 1_500_000;
// ── 分片并行（2026-09-23 质检提速）────────────────────────────────────────────
// 全量 discover 且机器口可用时，按模块分成 N 个解释器进程同时跑，逐片 json 合账后与串行一趟完全相等
// （真机实测 4 路 115s / 串行 361s，6145 条、跳过 1 条一致）。分片数：--shards=N > OWL_ENGINE_SHARDS > 按核数
// （≥8 核给 核数/4、封顶 6；小机器 1 路＝原来的串行）。定向跑（带文件参数）永远单进程。
let plans;
let shardNote = '';
if (!files.length && useJsonRunner) {
  const mods = listTestModules(path.join(engineDir, 'tests'));
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const n = defaultShardCount({ cores, env: process.env, argv: process.argv, moduleCount: mods.length });
  if (n > 1) {
    plans = planShards(mods, n).map((ms) => [...baseForward, ...ms]);
    shardNote = `分片并行 ${plans.length} 路（${mods.length} 个模块按文件大小均衡·--shards=N 或 OWL_ENGINE_SHARDS 可改，1＝串行）`;
    console.log(`[engine-tests] ${shardNote}`);
  }
}
if (!plans) plans = [[...baseForward, ...(files.length ? modsFromFiles : ['discover', '-s', 'tests'])]];

// unittest 把点阵 / 失败详情 /「Ran N tests」全写 stderr。这里 stderr 改 pipe，但**逐块原样透传**到本进程 stderr
// （实时进度一字不少·绝不让全量跑变成黑屏），同时旁路留一份文本用来解析计数。stdout 仍 inherit。
function runOne(forward, idx) {
  const jsonPath = useJsonRunner ? `${resultJson.replace(/\.json$/, '')}-${idx}.json` : null;
  let errText = '';
  const t0 = Date.now();
  const child = spawn(py, forward, {
    cwd: engineDir,
    stdio: ['inherit', 'inherit', 'pipe'],
    env: { ...env, ...(jsonPath ? { OWL_UNITTEST_JSON: jsonPath, OWL_UNITTEST_PROGRESS: jsonPath + '.progress' } : {}) },
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { process.stderr.write(d); errText += d; });
  let killedByTimeout = false;
  const timer = setTimeout(() => { killedByTimeout = true; try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, timeout);
  let reported = 0;
  const probe = jsonPath && setInterval(() => {
    try {
      const size = fs.statSync(jsonPath + '.progress', { throwIfNoEntry: false })?.size ?? 0;
      if (size > reported && !killedByTimeout) {
        reported = size;
        timer.refresh();
      }
    } catch { /* 进度读取失败时保留现有计时 */ }
  }, 5_000);
  return new Promise((resolve) => {
    const done = (code, signal, spawnErr) => {
      clearTimeout(timer);
      if (probe) clearInterval(probe);
      let json = null;
      if (jsonPath) {
        try { fs.rmSync(jsonPath + '.progress', { force: true }); } catch { /* 临时文件 */ }
        try { json = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch { /* 没落成（子进程崩在跑之前等）就回落解析，绝不因此判红 */ }
        try { fs.rmSync(jsonPath, { force: true }); } catch { /* 清不掉无妨，落在临时目录 */ }
      }
      resolve({ code, signal, spawnErr, killedByTimeout, errText, json, ms: Date.now() - t0 });
    };
    child.on('error', (e) => done(null, null, e));
    child.on('close', (c, sg) => done(c, sg, null));
  });
}
const runs = await Promise.all(plans.map((fwd, i) => runOne(fwd, i)));
const killedByTimeout = runs.some((r) => r.killedByTimeout);
const signal = (runs.find((r) => r.signal) || {}).signal || null;
const spawnErr = (runs.find((r) => r.spawnErr) || {}).spawnErr || null;
const code = runs.every((r) => r.code === 0) ? 0 : ((runs.find((r) => r.code !== 0) || {}).code ?? 1);
// ── 计数：优先走机器口，回落解析人话 ─────────────────────────────────────
// 机器口＝ engine/unittest_json_runner.py 落的 json，数直接取自 unittest 的 TestResult
// （testsRun / failures / errors / skipped）。回落＝老的正则解析，只在 json 拿不到时用。
// 分片时逐片合账（aggregateShards）：任一片没有 json 整体按文本口径记、任一片跳过数未量到整体记未验（null≠0）。
//
// 为什么必须有机器口：老的正则只累加 failures 与 errors，`OK (skipped=281)` 这种尾行里的
// 跳过数**一条都没被扣**，也没被报出来——于是「引擎 N/N」把 281 处条件跳过算作跑过了。
// 这里不改 pass 的口径（pass ＝ 没失败也没报错的条数，仍是 unittest 的标准含义，
// 改了会让「5959/5959」凭空变成看着像失败的「5678/5959」），而是**把跳过数摆到台面上**：
// 控制台报、counts json 记、并对全量跑设只降不升的棘轮。
const agg = aggregateShards(runs.map((r) => ({ json: r.json, errText: r.errText })));
const measured = agg.measured;
const total = agg.total;
const bad = agg.bad;
const skipped = agg.skipped; // null ＝ 没量到（未验），与「量到 0」是两回事
const detail = agg.detail;
if (plans.length > 1) {
  runs.forEach((r, i) => {
    const one = aggregateShards([{ json: r.json, errText: r.errText }]);
    console.log(`[engine-tests] 分片 ${i + 1}/${plans.length}：${one.total} 条 · 失败 ${one.bad} · 跳过 ${one.skipped === null ? '未量到' : one.skipped} · ${(r.ms / 1000).toFixed(1)}s · 退出码 ${r.code ?? '—'}${r.killedByTimeout ? '（超时被杀）' : ''}`);
  });
}
const passed = Math.max(total - bad, 0);
const skipNote = skipped === null ? '跳过数未量到' : `其中条件跳过 ${skipped} 条，扣除跳过后通过 ${Math.max(passed - skipped, 0)} 条`;
if (total) console.log(`[engine-tests] 引擎 ${passed}/${total}（${skipNote}·计数口径 ${measured === 'json' ? '机器口' : '文本解析'}）`);
else console.log('[engine-tests] 引擎 0/0（没解析到「Ran N tests」——按未验处理）');
// T92 计数旁路：把这一趟的真数字落一份 json（供 verify 报告与提交说明三段对账）。
//   写盘失败只 warn、绝不改退出码——附带产物出错不许污染主结论（与 verify.mjs 落盘同一纪律）。
try {
  fs.mkdirSync(path.join(root, 'qa_reports'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'qa_reports', '_counts-engine.json'),
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      pass: passed,
      total,
      failed: bad,
      skipped,                 // null ＝ 这趟没量到跳过数（未验），不是「跳过 0 条」
      // 保留整份名单，方便和其他平台逐条核对。分片回落到文本时拿不到的 ID 不能当作已核对。
      skippedIds: skipped === detail.length && detail.every(d => d.id) ? detail.map(d => d.id).sort() : null,
      // 这一支的 pass ＝ testsRun − 失败 − 错误，而 unittest 的 testsRun **含跳过**，
      // 所以跳过在这里是被算进通过的。后端/前端走 node 运行器，那边跳过不算通过（passCountsSkipped:false）。
      // 两个数进的是同一个 counts.<面>.pass 字段，钩子按这个标记两种读法都对一遍。
      passCountsSkipped: true,
      measured,                // 'json'＝机器口（TestResult 字段）·'text'＝回落解析尾行
      ...(total ? {} : { partial: true }), // 没解析到「Ran N tests」＝这趟没量准，标出来别当完整结果用
    }, null, 2)}\n`,
    'utf8',
  );
} catch (e) {
  console.warn(`[engine-tests] 计数落盘失败（不影响测试结论）：${e && e.message ? e.message : e}`);
}

// ── 跳过数棘轮（C26）─────────────────────────────────────────────────────────
// 只在**全量 discover** 那条分支比基线：定向跑（带文件参数）天然只跑一小撮，
// 拿它的跳过数去比全量基线＝天天假红（方案里点名的坑）。定向跑只打印。
//
// 「只许降」而不是「必须等于」：修好一个条件跳过是好事，不该逼人回来改基线才准绿。
// 涨了要红，并把**新变成跳过的那几条**逐条打出来——只报一个总数的话，红了也只能靠猜。
//
// 2026-09-07 返工：判据不只比条数，还**比 id 集合**。只比条数时「修好一条 + 新跳一条」＝总数不变＝绿，
// 而且一个字都不打印（复核实测：基线那条是 test_symlink_escape_caught_by_realpath 这样的安全用例，
// 换成别的照样绿）。现在这一趟跳过的每个 id 都必须已在基线名单里，不在的逐条点名；
// 两边有一边拿不到 id（老基线没记 / 文本回落解析给不出明细）时只比条数，并在结论里**如实写明**没比 id。
// 每个系统一份：只在 Windows 上成立的用例到了 macOS / Linux 必然跳过，反过来也一样，共用一份就只能放宽。
const SKIP_BASELINE_REL = `scripts/engine-skip-baseline${process.platform === 'win32' ? '' : `.${process.platform}`}.json`;
if (!files.length && !killedByTimeout && !signal && !spawnErr) {
  if (skipped === null) {
    console.warn(`[engine-tests] 跳过数未量到，本趟不与 ${SKIP_BASELINE_REL} 比对（未验，不冒充通过也不判红）`);
  } else if (process.argv.includes('--write-skip-baseline')) {
    fs.writeFileSync(
      path.join(root, SKIP_BASELINE_REL),
      `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        note: '引擎全量 discover 的**条件跳过**基线（C26）。只许降不许涨：新增条件跳过＝悄悄少跑一批用例，'
          + '而尾行「OK (skipped=N)」在旧的文本解析下是被算成通过的。定向跑不与本基线比对。'
          + '刷新：node scripts/run-engine-tests.mjs --write-skip-baseline。',
        total,
        skipped,
        skippedIds: detail.map((d) => d.id).sort(),
        reasons: Object.fromEntries([...detail].sort((a, b) => (a.id < b.id ? -1 : 1)).map((d) => [d.id, d.reason])),
      }, null, 2)}\n`,
      'utf8',
    );
    console.log(`[engine-tests] 跳过基线已写入 ${SKIP_BASELINE_REL}：${skipped} 条（共 ${total} 条用例）`);
  } else {
    let base = null;
    try { base = JSON.parse(fs.readFileSync(path.join(root, SKIP_BASELINE_REL), 'utf8')); } catch { /* 没有基线就只打印 */ }
    const verdict = judgeSkips({ skipped, detail }, base);
    if (verdict.status === 'grew') {
      console.error(`[engine-tests] ✖ ${verdict.message}`);
      for (const d of verdict.fresh.slice(0, 40)) console.error(`    新跳过：${d.id} —— ${d.reason}`);
      if (verdict.fresh.length > 40) console.error(`    …另有 ${verdict.fresh.length - 40} 条`);
      console.error('    真该跳的就更新基线并写清理由：node scripts/run-engine-tests.mjs --write-skip-baseline');
      process.exit(1);
    }
    console.log(`[engine-tests] ${verdict.status === 'ok' ? '✓ ' : ''}${verdict.message}`);
  }
}
if (killedByTimeout || signal || spawnErr) {
  console.error(`[engine-tests] ✖ 子进程异常终止${signal ? `（信号 ${signal}）` : ''}${spawnErr ? `：${spawnErr.message}` : ''}${killedByTimeout ? `——无用例完成超过 ${Math.round(timeout / 1000)}s 被杀` : ''}（按失败处理，绝不假绿）`);
  process.exit(1);
}
process.exit(code ?? 1);
