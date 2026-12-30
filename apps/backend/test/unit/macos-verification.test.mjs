import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { enginePythonExe } from '../../../../scripts/engine-python.mjs';
import { listTree, sha256File } from '../../../../scripts/package-manifest.mjs';
import * as lib from '../../../../发行工具/unix-lib.mjs';
import { checkBundleResources, checkRuntimeSources, countNativeCases, reportDirectory } from '../../../../发行工具/macos/verify-vm.mjs';

function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl mac 验收 (测试) ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function fixture(t) {
  const root = workspace(t);
  const repo = path.join(root, '源码'), app = path.join(root, '安装 位置', 'OwlAgent.app', 'Contents/Resources/app');
  const put = (folder, name, data) => {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  const scripts = new Set([...lib.RUNTIME_SCRIPTS, 'posix-launcher.mjs', 'components-v2.json', 'helper.mjs']);
  for (const dir of [app, repo]) {
    const eol = dir === repo ? '\r\n' : '\n';
    for (const name of scripts) {
      const text = name === 'posix-launcher.mjs' ? 'import "./helper.mjs";' : name.endsWith('.json') ? '{}' : 'export {};';
      put(dir, 'scripts/' + name, text + eol);
    }
    for (const name of lib.SPEECH_FILES) put(dir, '本地多模态/engines/' + name, 'pass' + eol);
    put(dir, 'engine/owlagent_engine/cli.py', 'raise RuntimeError("do not import this file")' + eol);
    put(dir, 'engine/owlagent_engine/__init__.py', '');
    put(dir, 'engine/owlagent_engine/图片.png', Buffer.from([0x89, 0x0a, 0xff]));
    put(dir, 'engine/requirements.lock', '# test' + eol);
  }
  put(repo, 'engine/tests/test_sample.py', 'pass');
  const python = enginePythonExe(undefined, { quiet: true });
  const compile = [
    'from pathlib import Path',
    'import py_compile',
    'for src in Path("app/engine").rglob("*.py"):',
    '    py_compile.compile(str(src), dfile=src.as_posix(), doraise=True, invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)',
  ].join('\n');
  execFileSync(python, ['-I', '-B', '-S', '-X', 'utf8', '-c', compile],
    { cwd: path.dirname(app), timeout: 30_000, windowsHide: true });
  return { repo, app, scripts, put, verify: () => checkRuntimeSources(repo, app, lib, listTree, python) };
}

test('Mac 验收核对安装包根目录的首屏和菜单帮助，拒绝旧版、缺失和空文件', (t) => {
  const root = workspace(t);
  const resources = path.join(root, 'OwlAgent.app/Contents/Resources');
  const repo = path.join(root, '源码');
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(path.join(repo, '发行工具/macos'), { recursive: true });
  const samples = [
    ['starting.html', 'starting.html', '<p>升级仍在进行</p>'],
    ['使用说明.txt', '发行工具/macos/使用说明.txt', '点菜单里的帮助'],
  ];
  for (const [name, original, text] of samples) {
    fs.writeFileSync(path.join(repo, original), text + '\r\n');
    fs.writeFileSync(path.join(resources, name), text + '\n');
  }
  const verify = () => checkBundleResources(repo, resources);
  assert.deepEqual(verify(), ['starting.html', '使用说明.txt']);
  for (const [name, , text] of samples) {
    const file = path.join(resources, name);
    for (const data of ['旧版内容\n', '', null]) {
      if (data === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, data);
      assert.throws(verify, (err) => err.message.includes(name));
    }
    fs.writeFileSync(file, text + '\n');
  }
  assert.deepEqual(verify(), ['starting.html', '使用说明.txt']);
});

test('Mac 验收逐项核对打包文件，允许文本换行差异和有对应源码的预编译缓存', (t) => {
  const { verify, scripts } = fixture(t);
  assert.deepEqual(verify(), { launchScripts: [...scripts].sort(), engineFiles: 4, engineCaches: 2, speechFiles: lib.SPEECH_FILES.length });
});

test('Mac 验收拒绝旧引擎、缺失的脚本依赖、额外文件、过期组件清单和语音入口', (t) => {
  const { repo, app, put, verify } = fixture(t);
  for (const [name, data] of [
    ['engine/owlagent_engine/cli.py', 'old\n'],
    ['engine/owlagent_engine/图片.png', Buffer.from([0x89, 0x0d, 0x0a, 0xff])],
    ['scripts/components-v2.json', '{"version":"old"}\n'],
    ['本地多模态/engines/' + lib.SPEECH_FILES[0], 'old\n'],
    ['scripts/helper.mjs', null],
  ]) {
    const file = path.join(app, name);
    const before = fs.readFileSync(file);
    if (data === null) fs.unlinkSync(file);
    else put(app, name, data);
    assert.throws(verify, (err) => err.message.includes(name));
    put(app, name, before);
  }
  for (const name of ['engine/obsolete.py', 'scripts/old.mjs']) {
    const file = put(app, name, 'sample');
    assert.throws(verify, (err) => err.message.includes(name));
    fs.unlinkSync(file);
  }
  assert.equal(verify().engineFiles, 4);
  fs.unlinkSync(path.join(repo, 'scripts/helper.mjs'));
  assert.throws(verify, /缺少启动依赖/);
});

test('Mac 验收拦下缺失、额外、失效和内容与源码不符的缓存，原文件保持不变', (t) => {
  const { app, verify } = fixture(t);
  const dir = path.join(app, 'engine/owlagent_engine/__pycache__');
  const [init, cli] = fs.readdirSync(dir).sort().map((name) => path.join(dir, name));
  const saved = fs.readFileSync(cli);
  const valid = sha256File(cli);
  const extra = path.join(dir, 'old.pyc');
  fs.copyFileSync(cli, extra);
  assert.throws(verify, /缓存清单/);
  fs.unlinkSync(extra);
  fs.unlinkSync(cli);
  assert.throws(verify, /缓存清单/);
  const wrongBody = Buffer.concat([saved.subarray(0, 16), fs.readFileSync(init).subarray(16)]);
  for (const data of [saved.subarray(0, 6), wrongBody, Buffer.concat([saved, Buffer.from('junk')]),
    ...[0, 4, 8].map((offset) => { const b = Buffer.from(saved); b[offset] ^= 1; return b; })]) {
    fs.writeFileSync(cli, data);
    const checksum = sha256File(cli);
    const mtime = fs.statSync(cli, { bigint: true }).mtimeNs;
    assert.notEqual(checksum, valid);
    assert.throws(verify, /预编译缓存/);
    assert.equal(sha256File(cli), checksum);
    assert.equal(fs.statSync(cli, { bigint: true }).mtimeNs, mtime);
  }
  fs.writeFileSync(cli, saved);
  assert.equal(verify().engineCaches, 2);
});

test('Mac 验收逐条对应场景和完整计时，拒绝缺失、重复、截断、跳过和失败', () => {
  const names = ['启动', '启动（重试）'];
  const [a, b] = names.map((name) => 'PASS ' + name + '（1.5 秒）');
  const log = a + '\r\n' + b + '\r\n';
  assert.equal(countNativeCases(names, log), 2);
  assert.throws(() => countNativeCases([], ''));
  assert.throws(() => countNativeCases([names[0], names[0]], a + '\n' + a));
  for (const bad of [a, b + '\n' + b, a + '\nPASS 启动（重试）（未完成）', log + a, log + 'SKIP 其他', log + '  FAIL 失败']) {
    assert.throws(() => countNativeCases(names, bad));
  }
});

test('Mac 验收报告与临时目录不能落进应用或个人数据，检查实际路径和大小写', (t) => {
  const root = workspace(t);
  const folder = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const ok = folder('备份.app.copy/报告');
  assert.equal(reportDirectory(ok), ok);
  const app = folder('OwlAgent.APP/Contents/Resources');
  for (const denied of [app, folder('.OwlAgent/logs')]) assert.throws(() => reportDirectory(denied));
  const alias = path.join(root, '报告');
  fs.symlinkSync(app, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try { assert.throws(() => reportDirectory(alias)); } finally { fs.unlinkSync(alias); }
  assert.deepEqual(fs.readdirSync(app), []);
});
