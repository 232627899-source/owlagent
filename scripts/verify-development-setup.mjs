#!/usr/bin/env node
// node --test scripts/verify-development-setup.mjs
// 只用本地 Git、Python 和随 Python 附带的 pip。临时工作区不共享本机账号和依赖缓存。
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { requiresPythonFloor, venvPythonPath } from './engine-python.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'owl-dev 中文-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.equal(fs.realpathSync(dir), dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(PIP_|PYTHON|VIRTUAL_ENV|GIT_|OWLAGENT_)/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    HOME: dir, USERPROFILE: dir, PUBLIC: dir, LOCALAPPDATA: dir, APPDATA: dir,
    TMP: dir, TMPDIR: dir, TEMP: dir, PIP_NO_INDEX: '1', PIP_NO_CACHE_DIR: '1',
    PIP_CONFIG_FILE: process.platform === 'win32' ? 'nul' : os.devNull,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: dir,
  });
  function run(exe, args, expected = 0) {
    const r = spawnSync(exe, args, { cwd: dir, encoding: 'utf8', env, timeout: 120_000 });
    assert.ifError(r.error);
    assert.equal(r.status, expected, (r.stdout + r.stderr).slice(-1200));
    return r.stdout.trim();
  }
  return { dir, env, run };
}

function engineFixture(t) {
  const { dir, env, run } = fixture(t);
  for (const name of ['engine', 'scripts']) fs.mkdirSync(path.join(dir, name));
  for (const script of ['run-engine-tests', 'engine-python', 'engine-shards', 'engine-skip-ratchet', 'sweep-test-temp']) {
    const rel = path.join('scripts', script + '.mjs');
    fs.copyFileSync(path.join(project, rel), path.join(dir, rel));
  }
  const engine = path.join(dir, 'engine');
  fs.copyFileSync(path.join(project, 'engine/pyproject.toml'), path.join(engine, 'pyproject.toml'));
  const lock = path.join(engine, 'requirements.lock');
  const cmd = ['scripts/run-engine-tests.mjs', '--venv-only'];
  return { dir, env, run, engine, lock, cmd, venv: path.join(engine, '.venv') };
}

test('并发首次安装只建一次解释器，按顺序核对依赖并释放安装锁', { timeout: 180_000 }, async (t) => {
  const { dir, env, run, lock, cmd, venv } = engineFixture(t);
  fs.writeFileSync(lock, 'pip\n');
  const start = () => promisify(execFile)(process.execPath, cmd, { cwd: dir, env, timeout: 140_000, windowsHide: true });
  const settled = await Promise.allSettled([start(), start(), start()]);
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  const outputs = settled.map(r => r.value.stdout);
  assert.equal(outputs.filter(s => s.includes('正在创建受控 venv')).length, 1);
  assert.ok(outputs.every(s => s.includes('受控 venv 已备齐')));
  assert.ok(outputs.some(s => s.includes('正在等待本项目')));
  assert.equal(fs.existsSync(path.join(venv, '.owlagent-deps-installing')), false);
  assert.equal(fs.existsSync(path.join(venv, '.owlagent-deps-pending')), false);
  run(venvPythonPath(dir), ['-I', '-m', 'pip', 'check']);
});

test('安装进程退出后回收自己的锁，遇到未知文件保留原状', (t) => {
  const { dir, env, run, cmd, lock, venv } = engineFixture(t);
  const install = path.join(venv, '.owlagent-deps-installing');
  fs.writeFileSync(lock, 'owlagent-unavailable-local-fixture\n');
  fs.mkdirSync(install, { recursive: true });
  const sentinel = path.join(install, '保留.txt');
  fs.writeFileSync(sentinel, 'keep');
  run(process.execPath, cmd, 1);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(fs.existsSync(venvPythonPath(dir)), false);
  fs.unlinkSync(sentinel);
  const finished = spawnSync(process.execPath, ['-e', ''], { cwd: dir, env, windowsHide: true });
  assert.equal(finished.status, 0);
  fs.writeFileSync(path.join(install, 'owner-' + finished.pid + '-12345678-abcd-4321-bbbb-123456789abc'), '');
  run(process.execPath, cmd, 1);
  assert.ok(fs.existsSync(venvPythonPath(dir)));
  assert.ok(fs.existsSync(path.join(venv, '.owlagent-deps-pending')));
  assert.equal(fs.existsSync(install), false, '安装失败也要释放活跃锁，让下次运行可以续装');
  fs.writeFileSync(lock, 'pip\n');
  run(process.execPath, cmd);
  assert.equal(fs.existsSync(install), false);
});

test('依赖安装中断后再次核对锁文件，补齐后才能通过', (t) => {
  const { dir, env, run, engine, lock, cmd } = engineFixture(t);
  const broken = 'owlagent-unavailable-local-fixture\n';
  const sentinel = path.join(engine, '保留.txt');
  const pending = path.join(engine, '.venv/.owlagent-deps-pending');
  fs.writeFileSync(sentinel, 'keep');
  env.PIP_TARGET = path.join(dir, 'outer');
  fs.writeFileSync(lock, broken);
  run(process.execPath, cmd, 1);
  assert.ok(fs.existsSync(venvPythonPath(dir)), '已建立解释器，尚未装完依赖');
  run(process.execPath, cmd, 1);
  fs.writeFileSync(lock, 'pip\n');
  run(process.execPath, cmd);
  run(venvPythonPath(dir), ['-I', '-m', 'pip', 'check']);
  fs.writeFileSync(lock, broken);
  run(process.execPath, cmd, 1);
  fs.writeFileSync(lock, 'pip\n');
  run(process.execPath, cmd);
  assert.equal(fs.existsSync(pending), false);
  // pip check 对空环境返回成功。构造一个完全离线的小 wheel，实测安装位置和版本。
  const py = venvPythonPath(dir);
  run(py, ['-I', '-c', [
    'import zipfile',
    'with zipfile.ZipFile("owl_qa_fixture-1.0-py3-none-any.whl", "w") as z:',
    '    prefix = "owl_qa_fixture-1.0.dist-info/"',
    '    z.writestr("owl_qa_fixture.py", "version = 1")',
    '    z.writestr(prefix+"WHEEL", "Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
    '    z.writestr(prefix+"METADATA", "Metadata-Version: 2.1\\nName: owl-qa-fixture\\nVersion: 1.0\\n")',
    '    z.writestr(prefix+"RECORD", "")',
  ].join('\n')]);
  const floor = requiresPythonFloor(dir);
  assert.ok(floor, '测试项目应声明最低 Python 版本');
  fs.writeFileSync(lock, [
    'owl-qa-fixture==1.0  # offline',
    `missing-for-test; python_version < '${floor.text}'`,
    '',
  ].join('\n'));
  const ini = path.join(dir, 'pip.ini');
  const outside = path.join(dir, 'redirect');
  env.PIP_CONFIG_FILE = ini;
  env.PIP_DRY_RUN = '1';
  fs.writeFileSync(ini, '[install]\n');
  run(process.execPath, cmd, 1);
  assert.ok(fs.existsSync(pending));
  delete env.PIP_DRY_RUN;
  for (const option of ['dry-run = yes', 'target = ' + outside, 'prefix = ' + outside, 'root = ' + outside]) {
    fs.writeFileSync(ini, '[install]\n' + option + '\n');
    run(process.execPath, cmd, 1);
    assert.ok(fs.existsSync(pending));
    assert.equal(fs.existsSync(outside), false);
  }
  env.PYTHONHOME = path.join(dir, 'unrelated-python');
  env.PIP_DRY_RUN = 'false';
  // 仅用当前工作区的源码和 wheel。相对目录可包含空格和中文。
  fs.writeFileSync(ini, '[install]\nfind-links = .\n');
  run(process.execPath, cmd);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(run(py, ['-I', '-c', 'import owl_qa_fixture; print(owl_qa_fixture.version)']), '1');
  fs.writeFileSync(lock, path.join(dir, 'owl_qa_fixture-1.0-py3-none-any.whl') + '\n');
  run(process.execPath, cmd);
  assert.equal(fs.existsSync(env.PIP_TARGET), false);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

if (process.platform === 'win32') {
  test('Windows 升级清单兼容无 Git、空仓库和已有提交的开发目录', (t) => {
    const { dir, env, run } = fixture(t);
    const payload = path.join(dir, 'payload');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    fs.mkdirSync(payload);
    fs.writeFileSync(path.join(payload, 'tiny.txt'), 'abc');
    env.OWL_TEST_LIB = path.join(project, '发行工具/_upgrade-manifest.ps1');
    env.OWL_TEST_REPO = repo;
    env.OWL_TEST_PAYLOAD = payload;
    const writeManifest = (index) => {
      env.OWL_TEST_OUT = path.join(dir, index + '.txt');
      run('powershell.exe', ['-NoLogo', '-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
        "$ErrorActionPreference='Stop'; . $env:OWL_TEST_LIB; " +
        'Write-UpgradeManifest -Repo $env:OWL_TEST_REPO -PayloadDir $env:OWL_TEST_PAYLOAD -OutFile $env:OWL_TEST_OUT']);
      const rows = fs.readFileSync(env.OWL_TEST_OUT, 'utf8').split(/\r?\n/);
      assert.ok(rows.includes('files=1') && rows.includes('bytes=3'));
      const value = (key) => rows.find((line) => line.startsWith(key + '=')).slice(key.length + 1);
      return [value('commit'), value('commitTime')];
    };
    const git = (...args) => run('git', ['-C', repo, ...args]);
    assert.deepEqual(writeManifest(1), ['', '']);
    git('init', '--quiet');
    assert.deepEqual(writeManifest(2), ['', '']);
    git('-c', 'user.name=LocalTest', '-c', 'user.email=local@example.invalid', 'commit', '--allow-empty', '-m', 'test');
    assert.deepEqual(writeManifest(3), [git('rev-parse', '--short', 'HEAD'), git('log', '-1', '--format=%cI')]);
  });
}
