/* 2026-10-21：看护的看护——什么时候该拉、拉什么、测试里绝不拉。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nannyPlan, resolveNannyScript } from '../../src/core/nanny-spawn.js';

const HERE = new URL(import.meta.url);

test('该拉的情况：脚本在、不是测试进程、没被显式关掉 → 给出 node <script> 计划', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-plan-'));
  try {
    const script = path.join(dir, 'nanny.mjs');
    fs.writeFileSync(script, '// x', 'utf8');
    const plan = nannyPlan({ env: { OWLAGENT_LAUNCHER: 'shell' }, script, execPath: 'node.exe' });
    assert.deepEqual(plan, { cmd: 'node.exe', args: [script], script });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不该拉：测试进程 / 显式关闭 / 脚本不存在', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-nanny-plan2-'));
  try {
    const script = path.join(dir, 'nanny.mjs');
    fs.writeFileSync(script, '// x', 'utf8');
    assert.equal(nannyPlan({ env: { NODE_TEST_CONTEXT: 'child-v8' }, script }), null, '测试里绝不拉（否则每次跑测试留野进程）');
    assert.equal(nannyPlan({ env: { OWLAGENT_LAUNCHER: 'shell', OWLAGENT_NO_NANNY: '1' }, script }), null, '显式关闭');
    assert.equal(nannyPlan({ env: {}, script }), null, '没有监督器（直起的后端）不拉——否则测试里会抢端口');
    assert.ok(nannyPlan({ env: { OWLAGENT_NANNY: '1' }, script }), '显式开则允许');
    assert.equal(nannyPlan({ env: { OWLAGENT_LAUNCHER: 'shell' }, script: path.join(dir, 'missing.mjs') }), null, '脚本不在就静默跳过');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('脚本路径推导：指向同目录的 nanny-main.js（编译产物随包发布，不依赖 scripts/）', () => {
  const p = resolveNannyScript(HERE.href);
  assert.match(p, /nanny-main\.js$/);
  assert.equal(path.dirname(p), path.dirname(fileURLToPath(HERE)));
});