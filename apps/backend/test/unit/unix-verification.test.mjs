import versions from '../../../../发行工具/unix-runtimes.json' with { type: 'json' };
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { PTH, stagePortableCommand } from '../../../../发行工具/build-unix.mjs';
import { enginePythonExe } from '../../../../scripts/engine-python.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sameBuild, readyService, assetName, requiredFiles, TARGETS } from '../../../../发行工具/unix-lib.mjs';

test('Mac 便携包具有独立文件名和入口，原生应用与 Linux 仍按各自的要求验收', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-入口 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const arch of ['arm64', 'x64']) {
    const target = 'darwin-' + arch;
    const portable = { portable: true };
    assert.equal(assetName(target, portable), 'OwlAgent-public-macos-' + arch + '.tar.gz');
    assert.equal(assetName(target), 'OwlAgent-public-macos-' + arch + '.dmg');
    assert.equal(assetName('linux-' + arch), 'OwlAgent-public-linux-' + arch + '.tar.gz');
    const apple = requiredFiles(TARGETS[target]);
    const kit = requiredFiles(TARGETS[target], portable);
    const linux = requiredFiles(TARGETS['linux-' + arch]);
    assert.ok(apple.includes('OwlAgent.icns') && !kit.includes('OwlAgent.icns'));
    assert.ok(linux.includes('owlagent.sh') && !kit.includes('owlagent.sh'));
    assert.deepEqual(kit.filter((file) => !file.endsWith('.command')), apple.filter((file) => !file.endsWith('.icns')));
    for (const name of ['OwlAgent.command', 'OwlAgent-server.command', 'Install-components.command', 'Verify-on-macOS.command']) {
      assert.ok(kit.includes(name) && !apple.includes(name) && !linux.includes(name));
      const file = new URL('../../../../发行工具/macos/portable/' + name, import.meta.url);
      const dest = path.join(root, arch + '-' + name);
      stagePortableCommand(file, dest);
      assert.equal(fs.statSync(dest).size, fs.statSync(file).size);
      if (process.platform !== 'win32') assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
      assert.throws(() => stagePortableCommand(file, dest), { code: 'EEXIST' });
    }
  }
});

test('拒绝 Finder 无法直接启动的脚本，校验失败时不留下入口', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-command '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'input'), dest = path.join(root, 'run.command');
  for (const body of ['\ufeff#!/bin/bash\nexit', '#!/bin/bash\r\nexit', '#!/bin/bash\nexit\r\n', 'exit\n', '#!/bin/bash\n', '#!/bin/bash\nexit\0']) {
    fs.writeFileSync(source, body);
    assert.throws(() => stagePortableCommand(source, dest), /Invalid portable launcher/);
    assert.equal(fs.existsSync(dest), false);
  }
});

test('Mac 和 Linux 验收必须收到本产品的成功响应，且进程和服务都已就绪', () => {
  const json = { product: 'OwlAgent', alive: true, ready: true };
  assert.ok(readyService({ status: 200, json }));
  assert.ok(!readyService({ status: 503, json }));
  assert.ok(!readyService(null));
  for (const changed of [{ product: 'other' }, { alive: false }, { ready: false }, { ready: 'false' }]) {
    assert.ok(!readyService({ status: 200, json: { ...json, ...changed } }));
  }
});

test('没有提交号的导出包也要核对产品、版本和构建时间，不能把失败的请求当作匹配', () => {
  const pack = { product: 'OwlAgent', version: '0.1.0', builtAt: '2026-12-25T00:00:00.000Z', commit: '' };
  const json = { product: pack.product, version: pack.version, buildAt: pack.builtAt };
  assert.ok(sameBuild({ status: 200, json }, pack));
  assert.ok(!sameBuild({ status: 503, json }, pack));
  assert.ok(!sameBuild(null, pack));
  assert.ok(!sameBuild({ status: 200 }, pack));
  for (const changed of [{ product: 'other' }, { version: '0.0.1' }, { buildAt: '' }, { buildAt: '2026-12-24T00:00:00.000Z' }, { commit: 'abc1234' }]) {
    assert.ok(!sameBuild({ status: 200, json: { ...json, ...changed } }, pack));
  }
  const committed = { ...pack, commit: '1234abc' };
  assert.ok(!sameBuild({ status: 200, json }, committed));
  assert.ok(sameBuild({ status: 200, json: { ...json, commit: committed.commit } }, committed));
});

test('随包 Python 和组件安装器按相同目录读取插件，允许主目录和带空格的目录名', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-组件 '));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const plugin = 'python' + versions.python.version.split('.').slice(0, 2).join('') + '-plugins';
  const site = path.join(base, 'site'), home = path.join(base, '个人 目录');
  fs.mkdirSync(site);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(site, 'owlagent.pth'), PTH);
  const source = [
    'import sys, site, os, json',
    'site.addsitedir(sys.argv[1])',
    'print(json.dumps([os.path.normcase(os.path.abspath(p)) for p in sys.path if p.endswith("-plugins")]))',
  ].join('\n');
  const python = enginePythonExe(undefined, { quiet: true });
  for (const [value, root] of [
    ['  ~/我的 组件  ', path.join(home, '我的 组件')],
    ['~', home],
    [path.join(base, '指定 组件'), path.join(base, '指定 组件')],
    ['  ', path.join(base, '数据', 'components')],
  ]) {
    const env = { ...process.env, HOME: home, USERPROFILE: home, OWLAGENT_COMPONENTS_DIR: value, OWLAGENT_APP_DATA: path.join(base, '数据', 'app') + path.sep };
    const expected = path.join(root, 'engines', plugin);
    fs.mkdirSync(expected, { recursive: true });
    const raw = execFileSync(python, ['-I', '-B', '-S', '-X', 'utf8', '-c', source, site], { env, encoding: 'utf8', cwd: base, windowsHide: true });
    assert.deepEqual(JSON.parse(raw), [process.platform === 'win32' ? expected.toLowerCase() : expected], value);
  }
});
