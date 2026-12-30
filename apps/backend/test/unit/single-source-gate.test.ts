/**
 * C26（2026-09-07 第二轮返工）· 「收口过的规则不许再出现第二份副本」闸的行为测试。
 *
 * 为什么必须有这道闸、也必须有这份测试：C26 两次收口用的都是**枚举式清点**
 * （「原先有六份 / 五处，现在都改成调这里」）。枚举在写下的当天就已经不全——
 * 复核实测：engine-python.mjs 刚把「三份」改成「六份」，同一工作区里还躺着三份逐字相同的副本；
 * spawn-policy.mjs 说「那五处都改成调这里」，scripts/ 下实测仍有四处自己算，
 * 其中一处就是同一张卡自己新写的文件。
 *
 * 这里全部是行为断言：造一份最小仓库、往里**注入一份副本**、真跑闸看它红不红；把副本撤掉再看它转绿。
 * 另有一条在**真仓库**上跑（今天必须一份副本都没有——不然这道闸立完就欠着账）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const GATE = path.join(root, 'scripts', 'single-source-gate.mjs');

type GateOut = { violations: string[]; skipped: string[]; scanned: number; from: string; perRule: Record<string, number> };

function runGate(fixture?: string): { out: GateOut; status: number | null } {
  const args = fixture ? [GATE, '--root', fixture, '--json'] : [GATE, '--json'];
  const r = spawnSync('node', args, { cwd: root, encoding: 'utf8', shell: false, timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
  const text = (r.stdout || '').trim();
  assert.ok(text.startsWith('{'), `闸没输出 json：stdout=${text.slice(0, 200)} stderr=${(r.stderr || '').slice(0, 400)}`);
  return { out: JSON.parse(text) as GateOut, status: r.status };
}

/**
 * 造一份最小仓库：两条规则的真源各放一份桩（真源不在盘上时闸会如实跳过那条规则，
 * 那样就测不到「注入副本当场红」了）。夹具不是 git 仓库，闸会回落到盘上递归——
 * 这一点顺带钉住了「git 不可用时闸不是静默通过，而是换一种方式照扫」。
 */
function makeFixture(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ssg-'));
  const all: Record<string, string> = {
    'scripts/engine-python.mjs': 'export const venvPythonPath = (r) => r;\n',
    'scripts/spawn-policy.mjs': 'export const needsShell = () => false;\n',
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return dir;
}

const cleanup = (d: string): void => fs.rmSync(d, { recursive: true, force: true });

// 副本素材：与被收口掉的那三份测试里一字不差的写法（这就是复核点名的那种「逐字副本」）。
const VENV_COPY = "import path from 'node:path';\n"
  + "const venvPy = path.join(REPO, 'engine', process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python');\n"
  + "export default venvPy;\n";
const VENV_FIXED = "const { enginePythonExe } = await import('../scripts/engine-python.mjs');\n"
  + 'export default enginePythonExe();\n';

test('★注入一份引擎解释器副本 → 当场红并点名文件:行；撤掉 → 转绿', () => {
  const dir = makeFixture({ 'apps/backend/test/unit/probe.test.ts': VENV_COPY });
  try {
    const red = runGate(dir);
    assert.equal(red.status, 1, '注入副本必须非 0 退出');
    assert.ok(red.out.violations.some((v) => v.includes('probe.test.ts') && v.includes(':2') && v.includes('engine-python.mjs')),
      '违例要点名是哪份文件的哪一行、真源是谁：\n' + red.out.violations.join('\n'));
    assert.equal(red.out.perRule['engine-python'], 1, '正好一处副本');
  } finally { cleanup(dir); }

  // 反向：同一份文件改成调真源 → 一条违例都没有（证明上面那条红的是副本本身，不是别的）
  const dir2 = makeFixture({ 'apps/backend/test/unit/probe.test.ts': VENV_FIXED });
  try {
    const green = runGate(dir2);
    assert.deepEqual(green.out.violations, [], '改调真源就该绿：\n' + green.out.violations.join('\n'));
    assert.equal(green.status, 0);
  } finally { cleanup(dir2); }
});

test('★注入一份「该不该经 shell 起」的副本（scripts/ 下）→ 当场红；改调真源 → 转绿', () => {
  const copy = "import { spawnSync } from 'node:child_process';\n"
    + "spawnSync('npm', ['test'], { shell: process.platform === 'win32' });\n";
  const dir = makeFixture({ 'scripts/probe-runner.mjs': copy });
  try {
    const red = runGate(dir);
    assert.equal(red.status, 1);
    assert.ok(red.out.violations.some((v) => v.includes('probe-runner.mjs') && v.includes('spawn-policy.mjs')),
      '违例要点名真源是 spawn-policy.mjs：\n' + red.out.violations.join('\n'));
  } finally { cleanup(dir); }

  const fixed = "import { spawnSync } from 'node:child_process';\n"
    + "import { needsShell } from './spawn-policy.mjs';\n"
    + "spawnSync('npm', ['test'], { shell: needsShell('npm') });\n";
  const dir2 = makeFixture({ 'scripts/probe-runner.mjs': fixed });
  try {
    assert.deepEqual(runGate(dir2).out.violations, [], '改调真源就该绿');
  } finally { cleanup(dir2); }
});

test('整行注释里提到那个形状不算副本（注释不会被执行），前半截是代码的行照样红', () => {
  const dir = makeFixture({
    'apps/backend/test/unit/a.ts': "// 这里原本抄了一份 '.venv/Scripts/python.exe'，现在改调真源了\n",
  });
  try {
    assert.deepEqual(runGate(dir).out.violations, [], '整行注释不该被判成副本：' + runGate(dir).out.violations.join(' | '));
  } finally { cleanup(dir); }

  const dir2 = makeFixture({
    'apps/backend/test/unit/a.ts': "const p = '.venv/Scripts/python.exe'; // 这半截是代码\n",
  });
  try {
    const r = runGate(dir2);
    assert.equal(r.status, 1, '代码行后面挂个注释不该躲过去');
    assert.ok(r.out.violations.some((v) => v.includes('a.ts')), r.out.violations.join('\n'));
  } finally { cleanup(dir2); }
});

test('真源不在盘上 → 如实跳过那条规则，不假装通过', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ssg-bare-'));
  try {
    fs.mkdirSync(path.join(dir, 'apps'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'apps', 'x.mjs'), VENV_COPY, 'utf8');
    const r = runGate(dir);
    assert.equal(r.status, 0, '真源都不在的裁剪副本上不该判红');
    assert.equal(r.out.skipped.length, 2, `两条规则都该如实报跳过：${JSON.stringify(r.out.skipped)}`);
    assert.ok(r.out.skipped.every((s) => /如实跳过/.test(s)), '跳过要说清是「如实跳过」，不是「通过」');
  } finally { cleanup(dir); }
});

test('★防空转：每条规则的形状必须命中自己的样例、且不命中反例（判据被改坏时当场红）', async () => {
  const mod = await import(new URL('../../../../scripts/single-source-gate.mjs', import.meta.url).href) as {
    RULES: Array<{ id: string; shape: RegExp; canary: string; antiCanary?: string }>;
  };
  assert.ok(mod.RULES.length >= 2, '登记册至少两条规则');
  for (const rule of mod.RULES) {
    assert.ok(rule.shape.test(rule.canary), `规则 ${rule.id} 的形状连自己的样例都不命中——判据坏了`);
    assert.equal(rule.shape.test(rule.antiCanary || ''), false, `规则 ${rule.id} 的形状把反例也算进来了——判据过宽`);
  }
});

test('★真仓库：今天一份副本都没有（这道闸立完不许当场欠着账）', () => {
  const { out, status } = runGate();
  assert.deepEqual(out.violations, [], '本仓仍有收口规则的副本：\n' + out.violations.join('\n'));
  assert.equal(status, 0);
  assert.ok(out.scanned >= 500, `只扫到 ${out.scanned} 份文本文件——扫不到就是这道闸在空转`);
  const tree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8', timeout: 10_000 });
  if (fs.existsSync(path.join(root, '.git')) || tree.stdout?.trim() === 'true') {
    assert.equal(out.from, 'git', '在 Git 工作树里必须使用 git 文件清单');
  } else {
    assert.equal(out.from, 'walk', '导出的源码必须按磁盘实际内容检查');
  }
});

test('导出源码和 Git 工作树都查出未跟踪的中文路径里的副本', () => {
  const file = 'apps/backend/test/unit/中文 探针.test.ts';
  const dir = makeFixture({ [file]: VENV_FIXED });
  const keys = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES'];
  const saved = keys.map(key => [key, process.env[key]] as const);
  try {
    for (const key of keys) delete process.env[key];
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
      assert.equal(r.status, 0, r.error?.message ?? r.stderr);
    };
    let scanned = 0;
    for (const mode of ['walk', 'git']) {
      if (mode === 'git') {
        git('init', '-q');
        git('add', '--', 'scripts');
      }
      fs.writeFileSync(path.join(dir, file), VENV_FIXED);
      const green = runGate(dir);
      assert.equal(green.status, 0);
      assert.equal(green.out.from, mode);
      assert.deepEqual(green.out.skipped, []);
      assert.deepEqual(green.out.violations, []);
      assert.ok(green.out.scanned >= 3);
      if (scanned) assert.equal(green.out.scanned, scanned);
      scanned = green.out.scanned;
      fs.writeFileSync(path.join(dir, file), VENV_COPY);
      const red = runGate(dir);
      assert.equal(red.status, 1);
      assert.equal(red.out.from, mode);
      assert.ok(red.out.violations.some(v => v.includes(file)), JSON.stringify(red.out));
    }
  } finally {
    for (const [key, v] of saved) {
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    cleanup(dir);
  }
});
