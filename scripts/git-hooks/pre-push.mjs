#!/usr/bin/env node
/**
 * T151 · 推送前底线：类型检查 → 后端测试 → 源码门禁，全过才放行推送。
 *
 * 逃生口（两条，都保留）：
 *   · OWL_HOOKS_SKIP=1 git push —— 跳过并在 logs/hooks-bypass.log 留一行（可追溯）；
 *   · git push --no-verify     —— git 自己的开关，钩子根本不被调用，不留痕。
 * 保留逃生口是铁律 0 的要求：门禁不许把「紧急推送」这个既有能力堵死。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
// 「该不该经 shell 起」的唯一真源。钩子一向自包含（少一个 import 少一个炸点），这里破例引一个：
// spawn-policy.mjs 是零依赖纯函数，且钩子万一炸了是**拦下推送**（安全方向）；
// 自己再抄一遍 `shell: process.platform === 'win32'` 才是真风险——规则一调整，这里会静默走老路。
import { needsShell, spawnCommand, spawnArguments } from '../spawn-policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 逃生口留痕：单行、可 grep（与 commit-msg.mjs 同款——钩子各自自包含，少一个 import 少一个炸点）。 */
function logBypass(hook, reason) {
  try {
    const dir = process.env.OWL_HOOKS_LOG_DIR || path.join(root, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    let branch = 'unknown';
    try {
      const r = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
      if (!r.error && r.status === 0 && r.stdout) branch = r.stdout.trim() || 'unknown';
    } catch { /* 取不到分支名不影响留痕 */ }
    let user = 'unknown';
    try { user = os.userInfo().username || 'unknown'; } catch { /* 容器里可能没有用户信息 */ }
    fs.appendFileSync(
      path.join(dir, 'hooks-bypass.log'),
      `${new Date().toISOString()}\t${hook}\tskip=${reason}\tuser=${user}\tbranch=${branch}\n`,
      'utf8',
    );
    return true;
  } catch (e) {
    console.log(`[${hook}] 逃生口留痕失败（不拦推送）：${e && e.message ? e.message : e}`);
    return false;
  }
}

const skip = String(process.env.OWL_HOOKS_SKIP || '').toLowerCase();
if (skip === '1' || skip === 'true' || skip === 'yes') {
  logBypass('pre-push', 'OWL_HOOKS_SKIP');
  console.log('[pre-push] 已按 OWL_HOOKS_SKIP 跳过门禁，已在 logs/hooks-bypass.log 留痕一行。');
  process.exit(0);
}

const STEPS = [
  ['类型检查', 'npm', ['run', 'typecheck']],
  ['后端测试', 'npm', ['run', 'test:backend']],
  ['源码门禁', 'node', ['scripts/source-gates.mjs']],
];

for (const [label, cmd, args] of STEPS) {
  console.log(`\n===== [pre-push] ${label} =====`);
  const r = spawnSync(spawnCommand(cmd), spawnArguments(cmd, args), {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: needsShell(spawnCommand(cmd)),
  });
  if (r.error || r.status !== 0) {
    console.log(`\n[pre-push] ✖ ${label} 未过（退出码 ${r.status ?? '异常'}${r.error ? `：${r.error.message}` : ''}）——推送已拦下。`);
    console.log('[pre-push]   修好再推；确需强推：OWL_HOOKS_SKIP=1 git push（留痕）或 git push --no-verify（不留痕）。');
    process.exit(1);
  }
}

console.log('\n[pre-push] ✓ 类型检查 · 后端测试 · 源码门禁 全过，放行推送。');
