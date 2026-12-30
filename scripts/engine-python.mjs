#!/usr/bin/env node
// C26（2026-09-06）· 引擎 Python 解释器的**唯一真源**。
//
// 收口前，「引擎跑在哪个解释器上」这件事被各写一半地抄在好些地方：有的只认 venv、有的写死全局
// 'python'、有的是「venv 优先 + OWLAGENT_PYTHON + 'python'」的逐字副本。同一条命令在不同入口
// 能得到不同答案；venv 路径约定一变，收口过的那几处会跟着变、抄来的那几份不会，而静默走到
// 错误的解释器上比报错更糟。本文件把它并成一处。
//
// **这里不再列「原先有几份、分别在哪」**——2026-09-07 第一轮返工把「三份」改成「六份」，
// 而那句话在写下的当天就已经不全：同一工作区里还躺着三份逐字相同的副本（C16 新加的三份测试）。
// 枚举式清点是这张卡自己要消灭的形态。现在由 scripts/single-source-gate.mjs 按**形状**盯着：
// 全仓再出现一处自己拼 `.venv/Scripts/python.exe` / `.venv/bin/python` 的写法，当场红并点名文件:行。
// 想知道今天有没有副本，跑 `node scripts/single-source-gate.mjs`，别读注释里的数。
//
// 收口时把 OWLAGENT_PYTHON 这一层**补进了真源**（原来只有那三份测试和产品代码认它）：
// 少了它，收口就等于把「用环境变量指定解释器」这个能力从那三处砍掉——那是弱化（铁律 0）。
// 顺序：受控 venv > OWLAGENT_PYTHON > 全局默认名。venv 排最前，是因为它是本仓自己装的、版本可控。
//
// 铁律 0：**找不到受控 venv 一律回落全局 python，绝不判红**。照字面「必须走 venv」会把
// 「刚 clone 的仓库连 compileall 都能跑」这个能力砍掉（干净克隆、打包验证目录、无网环境都没有 venv）。
// 回落时打一行 WARN 说清「这趟没用受控 venv，版本可能与 CI 不同」——降级要看得见，但不拦路。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 受控 venv 里的解释器绝对路径（不保证存在——存在与否由调用处判断）。 */
export function venvPythonPath(root = SELF_ROOT) {
  return path.join(root, 'engine', process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');
}

/**
 * 校验受控 venv 在当前机器上是否真能启动：
 * 直接把仓库/目录拷贝到同事电脑时，`.venv/Scripts/python.exe` 启动壳仍在盘上，
 * 但 `pyvenv.cfg` 里的 `home` / `executable` 指向原电脑的用户目录，一拉起就会报 106 秒退。
 * 没有 `pyvenv.cfg`（如单测合成桩）默认放行；有 `pyvenv.cfg` 且宿主目录/解释器不存在则判不可用。
 */
export function isVenvUsable(venvExe) {
  try {
    if (!fs.existsSync(venvExe)) return false;
    const cfgPath = path.resolve(path.dirname(venvExe), '..', 'pyvenv.cfg');
    if (!fs.existsSync(cfgPath)) return true;
    const cfg = fs.readFileSync(cfgPath, 'utf8');
    const home = /^\s*home\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1];
    if (home && !fs.existsSync(home)) return false;
    const targetExe = /^\s*executable\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1];
    if (targetExe && !fs.existsSync(targetExe)) return false;
    return true;
  } catch {
    return false;
  }
}

/** 随包便携 Python 路径（<root>/runtime/python 或安装包 <root>/../runtime/python）。找不到返回 null。 */
export function bundledPythonPath(root = SELF_ROOT) {
  const rel = process.platform === 'win32' ? path.join('runtime', 'python', 'python.exe') : path.join('runtime', 'python', 'bin', 'python3');
  const candidates = [path.join(root, rel)];
  if (path.basename(root).toLowerCase() === 'app') candidates.push(path.join(path.dirname(root), rel));
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* 探不到就看下一个 */ }
  }
  return null;
}

/** 回落用的全局解释器名。Windows 上 `python3` 常常是应用商店的转发桩，所以那边用 `python`。 */
export const GLOBAL_PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/** 环境变量指定的解释器（产品代码与三份平价/桩测试一直认它）。没设或空串返回 null。 */
export const envPython = () => {
  const v = (process.env.OWLAGENT_PYTHON || '').trim();
  return v || null;
};

let warned = false;
let warnedForeignVenv = false;

/**
 * 拿引擎该用的解释器。顺序：本机可用的受控 venv > OWLAGENT_PYTHON > 随包便携 runtime/python > 全局默认名。
 * @returns {{ exe: string, isVenv: boolean, from: 'venv'|'env'|'bundled'|'global' }}
 *          exe 可直接交给 spawn；isVenv 说明这趟是不是受控环境；from 说明这个答案是哪一层给的。
 * 只在**首次**回落时打 WARN（一趟 verify 里会调好几次，别刷屏）。`quiet:true` 完全不打。
 */
export function enginePython(root = SELF_ROOT, opts = {}) {
  const venv = venvPythonPath(root);
  if (isVenvUsable(venv)) return { exe: venv, isVenv: true, from: 'venv' };
  if (fs.existsSync(venv) && !warnedForeignVenv && !opts.quiet) {
    warnedForeignVenv = true;
    console.warn(`[engine-python] 检测到 engine/.venv 来自其他电脑（pyvenv.cfg 指向的 Python 在本机不存在），已自动跳过。`);
  }
  const env = envPython();
  if (env) return { exe: env, isVenv: false, from: 'env' };
  const bundled = bundledPythonPath(root);
  if (bundled) return { exe: bundled, isVenv: false, from: 'bundled' };
  if (!warned && !opts.quiet) {
    warned = true;
    console.warn(`[engine-python] 未找到受控 venv（${path.relative(root, venv).split(path.sep).join('/')}），回落全局 ${GLOBAL_PYTHON}——版本可能与 CI 不同。建 venv：npm run test:engine 首跑会自动建。`);
  }
  return { exe: GLOBAL_PYTHON, isVenv: false, from: 'global' };
}

/** 只要那个可执行路径（绝大多数调用处只需要它）。 */
export const enginePythonExe = (root = SELF_ROOT, opts = {}) => enginePython(root, opts).exe;

/**
 * 解释器的 (major, minor, patch)。取不到返回 null——**取不到就是取不到**，
 * 绝不拿 0 或 'unknown' 冒充一个能参与比较的版本号（那会让下面的守卫把未知当成不合格或合格）。
 */
export function pythonVersion(exe, opts = {}) {
  try {
    const r = spawnSync(exe, ['-c', 'import sys;print("%d.%d.%d" % sys.version_info[:3])'], {
      encoding: 'utf8', timeout: opts.timeout ?? 15_000, shell: false, env: opts.env,
    });
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec((r.stdout || '').trim());
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), text: `${m[1]}.${m[2]}.${m[3]}` };
  } catch { return null; }
}

/**
 * 版本地板判定。**按 (major, minor) 元组比**，不是两个位各比各的。
 * 收口前 run-engine-tests.mjs 写的是「大版本位小于 3 或 小版本位小于地板」——那条式子会把
 * Python 4.0 判成不可用（大版本位过了，小版本位 0 触发），即「大版本一升就自动拒跑」。
 *
 * floor 为 null（读不到 pyproject）＝**不知道地板在哪 → 放行**：不知道就不判，
 * 而不是拿「不知道」当「不合格」去拒跑（铁律 0）。v 取不到才是真的没法判，返回 false。
 */
export function meetsFloor(v, floor) {
  if (!floor) return true;
  if (!v) return false;
  return v.major > floor.major || (v.major === floor.major && v.minor >= floor.minor);
}

/**
 * 硬地板：引擎**能跑**的最低版本，真源是 engine/pyproject.toml 的 requires-python。
 * 现读而不是在各处手抄一份——手抄就会出现「改了 pyproject、守卫还按老数拒人」这类漂移，
 * 而那种漂移只能靠再加一道自洽闸去追。这里直接不产生第二份数，就没有什么要追的。
 *
 * 读不到（pyproject 缺失/被改坏）时返回 **null ＝ 不知道地板在哪**，绝不就地编一个数：
 *   · 编一个数就等于又造了第二份口径，正是本函数要消灭的东西；
 *   · 而「不知道地板」的正确处置是**放行 + WARN**（见 meetsFloor），不是拒跑——
 *     读不到一份 toml 就让引擎五千多条用例整套失联，那是用拒绝替代本来能完成的活（铁律 0）。
 */
export function requiresPythonFloor(root = SELF_ROOT) {
  try {
    const t = fs.readFileSync(path.join(root, 'engine', 'pyproject.toml'), 'utf8');
    const m = /^\s*requires-python\s*=\s*"[^"\d]*(\d+)\.(\d+)/m.exec(t);
    if (m) return { major: Number(m[1]), minor: Number(m[2]), text: `${m[1]}.${m[2]}` };
  } catch { /* 落到下面 */ }
  console.warn('[engine-python] 读不到 engine/pyproject.toml 的 requires-python——本趟不做版本地板判定（放行，不拒跑）。');
  return null;
}

/** engine/.python-version 里写的**建议**版本（不是硬地板）。读不到返回 null。 */
export function suggestedVersion(root = SELF_ROOT) {
  try {
    const t = fs.readFileSync(path.join(root, 'engine', '.python-version'), 'utf8').trim();
    const m = /^(\d+)\.(\d+)/.exec(t);
    return m ? { major: Number(m[1]), minor: Number(m[2]), text: `${m[1]}.${m[2]}` } : null;
  } catch { return null; }
}

if (process.argv[1] && process.argv[1].endsWith('engine-python.mjs') && process.argv[2] === '--run') {
  // 给 PowerShell 用：直接代跑。把路径打印出去再让它读，5.1 会按本机代码页解码，目录名有中文就错。
  const r = spawnSync(enginePythonExe(SELF_ROOT, { quiet: true }), process.argv.slice(3), { stdio: 'inherit', shell: false });
  if (r.error) console.error(`[engine-python] 起不来：${r.error.message}`);
  process.exit(r.status ?? 1);
} else if (process.argv[1] && process.argv[1].endsWith('engine-python.mjs')) {
  const { exe, isVenv } = enginePython();
  const v = pythonVersion(exe);
  console.log(`${exe}\n受控 venv：${isVenv ? '是' : '否（已回落全局）'}\n版本：${v ? v.text : '取不到'}`);
}
