#!/usr/bin/env node
// RWR-B00 · 遗留独立检查运行器：显式登记并跑「引擎根 _*test*.py」与「后端根 _*_test.ts」两类历史独立检查
// （不改不动、先接线防漏跑）。默认只跑 ci 级；--level daily 才带上渲染预览类。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STALE } from './legacy-stale.mjs';     // 隔离登记册的唯一真源（收口前这里另存了一份逐字副本）
import { enginePython } from './engine-python.mjs'; // 引擎解释器的唯一真源（收口前这里写死全局 'python'）
import { needsShell, spawnCommand, spawnArguments } from './spawn-policy.mjs'; // 「该不该经 shell 起」的唯一真源（绝对路径一律不经 shell）

const args = process.argv.slice(2);
const root = (() => {
  // --root <dir>：夹具测试专用（把「登记并点名列出失败项」的行为钉进单测；真跑一律不带，root＝仓库根）。
  const i = args.indexOf('--root');
  if (i >= 0 && args[i + 1]) return path.resolve(args[i + 1]);
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
})();
const level = args.includes('--level') ? args[args.indexOf('--level') + 1] : 'ci';
const DAILY = new Set(['_vtest.py']); // 渲染预览类：daily 级，不进必需门禁

// RWR-B00 审计发现：这 7 份历史独立检查的断言曾落后于产品演化（如记忆每类上限 60→现行 200 等）。
// 按文档 5.3-4「不稳定测试先隔离并登记」：标 stale、不进必需门禁、逐项注明归还卡片——
// 随对应任务卡把断言刷新到**现行合同**（不是反过来把产品改回旧断言）。
// C26（2026-09-06）：七份全部刷新完毕并归还，登记册清空但**保留**（见 scripts/legacy-stale.mjs）。
const { exe: PY, isVenv } = enginePython(root);
if (!isVenv) console.log('[legacy] 提示：本趟用全局解释器跑 python 类独立检查（未找到受控 venv）——版本可能与 CI 不同。');

const engineDir = path.join(root, 'engine');
const backendDir = path.join(root, 'apps', 'backend');
const pyChecks = fs.readdirSync(engineDir).filter((n) => /^_.*test.*\.py$/.test(n));
const tsChecks = fs.readdirSync(backendDir).filter((n) => /^_.*_test\.ts$/.test(n));

let failed = 0;
const failedNames = []; // 失败的那一项叫什么必须当场点名（2026-09-13：verify 里红过一次只剩「失败 1 项」四个字，查无可查）
let stale = 0;
for (const f of pyChecks) {
  if (STALE.has(f)) {
    stale++;
    console.log(`\n[legacy] python ${f} → stale（隔离·${STALE.get(f)}）`);
    continue;
  }
  if (level !== 'daily' && DAILY.has(f)) continue;
  console.log(`\n[legacy] python ${f}`);
  // 该不该经 shell 起走 spawn-policy.mjs 那份唯一真源：PY 是受控 venv 里的绝对路径，
  // 仓库路径含中文/空格时经 shell 拼接会被劈开（那边写着端到端实测记录）。
  const r = spawnSync(PY, ['-X', 'utf8', f], { cwd: engineDir, stdio: 'inherit', shell: needsShell(PY), timeout: 600_000 }); // 墙钟 10 分钟（防挂死）
  if (r.status !== 0 || r.error || r.signal) { failed++; failedNames.push(`python ${f}（status=${r.status}${r.signal ? '·信号 ' + r.signal : ''}${r.error ? '·' + r.error.message : ''}）`); }
}
for (const f of tsChecks) {
  if (STALE.has(f)) {
    stale++;
    console.log(`\n[legacy] tsx ${f} → stale（隔离·${STALE.get(f)}）`);
    continue;
  }
  console.log(`\n[legacy] tsx ${f}`);
  const r = spawnSync(spawnCommand('npx'), spawnArguments('npx', ['tsx', f]), { cwd: backendDir, stdio: 'inherit', shell: needsShell(spawnCommand('npx')), timeout: 600_000 }); // 墙钟 10 分钟（防挂死）
  if (r.status !== 0 || r.error || r.signal) { failed++; failedNames.push(`tsx ${f}（status=${r.status}${r.signal ? '·信号 ' + r.signal : ''}${r.error ? '·' + r.error.message : ''}）`); }
}
console.log(`\n[legacy] 完成：登记 ${pyChecks.length + tsChecks.length} 项（stale 隔离 ${stale} 项·已注明归还卡片），失败 ${failed} 项`);
if (failedNames.length) console.log(`[legacy] ✖ 失败的是：\n  · ${failedNames.join('\n  · ')}`);
process.exit(failed ? 1 : 0);
