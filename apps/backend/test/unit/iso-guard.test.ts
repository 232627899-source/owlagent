// T152 · 无头脚本隔离守卫单测：守卫必须「拦得住、放得开、零写盘」，且 39 支 headless 一支不漏。
//   拦：不给隔离环境直接跑「要外部 UI 基址」的验收脚本 → 退 2 + 三行指路，且工作树零新文件；
//   放：--live / OWL_ALLOW_LIVE=1 / 已设基址 / 已设数据根 四条逃生口任一命中都照跑（能力一条不减）；
//   自足脚本（不读外部基址）裸跑照旧通过——守卫绝不误伤。
// 放行路径用 fixtures/ 下的夹具断言：拿真脚本验「放行」会连不存在的服务、最终也退 2，断言会自相矛盾。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // apps/backend/test
const BACKEND = path.resolve(TEST_DIR, '..'); // apps/backend
const FIXTURES = path.join(TEST_DIR, 'fixtures');

/** 干净环境：把四个逃生口环境变量全摘掉，模拟「用户直接双击跑」的裸环境 */
function bareEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env } as Record<string, string | undefined>;
  delete env.OWL_UI_BASE;
  delete env.OWLAGENT_APP_DATA;
  delete env.OWL_ALLOW_LIVE;
  delete env.OWL_TEST_ARTIFACTS;
  return { ...env, ...extra } as NodeJS.ProcessEnv;
}
const runNode = (args: string[], env: NodeJS.ProcessEnv, cwd = BACKEND) =>
  spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60_000 });

test('拦：裸环境跑 headless-rpa-hardening.mjs → 退出码 2 + 三行指路，且 apps/backend 下零新文件', () => {
  const before = new Set(fs.readdirSync(BACKEND));
  const r = runNode([path.join('test', 'headless-rpa-hardening.mjs')], bareEnv());
  assert.equal(r.status, 2, `期望退出码 2（隔离守卫拦下），实得 ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  const err = String(r.stderr || '');
  assert.ok(err.includes('隔离守卫'), '必须自报家门是隔离守卫拦的：' + err);
  assert.ok(err.includes('_run-rpa-isolated.mjs headless-rpa-hardening.mjs'), '必须指出隔离跑法（可直接复制的整条命令）：' + err);
  assert.ok(err.includes('--live'), '必须给出真机逃生口 --live（能力一条不减）：' + err);
  assert.ok(err.includes('OWLAGENT_APP_DATA'), '必须给出自带环境这条路：' + err);
  const after = new Set(fs.readdirSync(BACKEND));
  const added = [...after].filter((n) => !before.has(n));
  assert.deepEqual(added, [], '守卫拦下必须零写盘，实际多出：' + added.join('、'));
});

test('拦：夹具（源码读外部基址）裸跑同样退 2', () => {
  const r = runNode([path.join('fixtures', 'headless-isoguard-guarded.mjs')], bareEnv(), TEST_DIR);
  assert.equal(r.status, 2, `期望 2，实得 ${r.status}：${r.stderr}`);
  assert.ok(!String(r.stdout).includes('GUARD_PASSED'), '被拦下的脚本模块体一行都不该跑到');
});

test('放：--live 明示打真机 → 放行（退 0）', () => {
  const r = runNode([path.join('fixtures', 'headless-isoguard-guarded.mjs'), '--live'], bareEnv(), TEST_DIR);
  assert.equal(r.status, 0, `--live 必须放行，实得 ${r.status}：${r.stderr}`);
  assert.ok(String(r.stdout).includes('GUARD_PASSED'), '脚本本体必须真跑到：' + r.stdout);
});

test('放：OWL_ALLOW_LIVE=1 → 放行（退 0）', () => {
  const r = runNode([path.join('fixtures', 'headless-isoguard-guarded.mjs')], bareEnv({ OWL_ALLOW_LIVE: '1' }), TEST_DIR);
  assert.equal(r.status, 0, `OWL_ALLOW_LIVE=1 必须放行，实得 ${r.status}：${r.stderr}`);
  assert.ok(String(r.stdout).includes('GUARD_PASSED'));
});

test('放：自带外部 UI 基址 → 放行（退 0·且脚本读到的就是那个基址）', () => {
  const r = runNode([path.join('fixtures', 'headless-isoguard-guarded.mjs')], bareEnv({ OWL_UI_BASE: 'http://127.0.0.1:9' }), TEST_DIR);
  assert.equal(r.status, 0, `设了基址必须放行，实得 ${r.status}：${r.stderr}`);
  assert.ok(String(r.stdout).includes('GUARD_PASSED http://127.0.0.1:9'), '基址要原样传到脚本里：' + r.stdout);
});

test('放：自带隔离数据根 OWLAGENT_APP_DATA → 放行（退 0）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-isoguard-'));
  try {
    const r = runNode([path.join('fixtures', 'headless-isoguard-guarded.mjs')], bareEnv({ OWLAGENT_APP_DATA: tmp }), TEST_DIR);
    assert.equal(r.status, 0, `设了数据根必须放行，实得 ${r.status}：${r.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('不误伤：自足脚本（不读外部基址）裸跑照旧通过', () => {
  const r = runNode([path.join('fixtures', 'headless-isoguard-selfhosted.mjs')], bareEnv(), TEST_DIR);
  assert.equal(r.status, 0, `自足脚本绝不该被拦，实得 ${r.status}：${r.stderr}`);
  assert.ok(String(r.stdout).includes('SELFHOSTED_PASSED'));
});

test('不误伤：编排器 e2e-parallel.mjs 干跑不被自己的守卫拦（清单 ≥69 件·排除表为空）', () => {
  const r = runNode([path.join('test', 'e2e-parallel.mjs'), '--list'], bareEnv());
  assert.equal(r.status, 0, `编排器干跑必须退 0，实得 ${r.status}：${r.stderr}`);
  const m = String(r.stdout).match(/并行 e2e (\d+) 件/);
  assert.ok(m, '首行必须报「并行 e2e N 件」：' + String(r.stdout).slice(0, 300));
  assert.ok(Number(m![1]) >= 69, `并行门禁件数不得少于 69（实测 ${m![1]}）——收编进来的真验不许再掉出去`);
  assert.ok(String(r.stdout).includes('排除 0 件'), '排除表默认必须为空（一支不漏）：' + String(r.stdout).slice(-200));
});

test('artifactsDir：默认落系统临时目录，OWL_TEST_ARTIFACTS 可换根，且真把目录建出来', async () => {
  const mod = await import('../_iso-guard.mjs');
  const d1 = mod.artifactsDir('headless-demo.mjs');
  assert.equal(d1, path.join(os.tmpdir(), 'owl-test-artifacts', 'headless-demo'), '默认根＝<tmp>/owl-test-artifacts/<脚本名>');
  assert.ok(fs.existsSync(d1), 'artifactsDir 必须把目录建出来（调用方直接写盘）');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-artroot-'));
  try {
    process.env.OWL_TEST_ARTIFACTS = root;
    const d2 = mod.artifactsDir('headless-demo2.mjs');
    assert.equal(d2, path.join(root, 'headless-demo2'), 'OWL_TEST_ARTIFACTS 必须能换根（要留证时用）');
    assert.ok(fs.existsSync(d2));
  } finally {
    delete process.env.OWL_TEST_ARTIFACTS;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('needsUiBase：读外部基址判是、不读判否（守卫与并行编排器共用这把尺）', async () => {
  const mod = await import('../_iso-guard.mjs');
  assert.equal(mod.needsUiBase("const BASE = process.env.OWL_UI" + "_BASE || 'x';"), true);
  assert.equal(mod.needsUiBase('const BASE = DIST_ENTRY;'), false);
  assert.equal(mod.needsUiBase(''), false);
  assert.equal(mod.needsUiBase(undefined), false);
});

test('一支不漏：全部 headless-*.mjs 的第一条 import 就是隔离守卫', () => {
  const files = fs.readdirSync(TEST_DIR).filter((f) => /^headless-.+\.mjs$/.test(f)).sort();
  assert.ok(files.length >= 39, `headless 验收脚本不得少于 39 支（实测 ${files.length}）`);
  const bad: string[] = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(TEST_DIR, f), 'utf8');
    const first = src.search(/^\s*import\b/m);
    const guard = src.search(/^\s*import\s+(?:\{[^}]*\}\s+from\s+)?'\.\/_iso-guard\.mjs'/m);
    if (guard < 0) bad.push(f + '（没引守卫）');
    else if (first !== guard) bad.push(f + '（守卫不是第一条 import·会被脚本模块体抢先写盘）');
  }
  assert.deepEqual(bad, [], '这些脚本漏了隔离守卫：\n  ' + bad.join('\n  '));
});
