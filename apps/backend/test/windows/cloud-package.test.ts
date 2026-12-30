import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const windows = process.platform === 'win32';

test('云端打包只带运行文件，自检只读，已部署目录不会被覆盖', { skip: !windows }, () => {
  const parent = fs.realpathSync(os.tmpdir());
  const out = fs.mkdtempSync(path.join(parent, 'owl-cloud-'));
  const source = path.join(out, '桌面 & test');
  const pkg = path.join(out, 'OwlAgent-cloud-server');
  const office = 'app/vendor/libreoffice/';
  const keep = ['_stop.ps1', 'app/scripts/supervisor.mjs', 'app/apps/backend/dist/index.js',
    'app/apps/frontend/dist/index.html', 'runtime/node/node.exe', 'runtime/python/python.exe',
    office + 'program/resource/zh_CN/LC_MESSAGES/sc.mo', office + 'share/config/images_colibre.zip'];
  const omit = ['data/app/users.json', 'cert/privkey.pem', 'runtime/python/__pycache__/old.pyc',
    office + 'setup.msi', office + 'program/resource/fr/LC_MESSAGES/sc.mo', office + 'share/config/images_sifr.zip'];
  const ps = (script: string, ...args: string[]) => spawnSync('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  const build = () => ps(path.join(root, 'scripts/build-cloud-package.ps1'),
    '-Repo', path.resolve(root), '-SourcePackage', source, '-Out', out);
  try {
    for (const file of [...keep, ...omit]) {
      const target = path.join(source, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'fixture');
    }
    const result = build();
    assert.equal(result.status, 0, result.stderr);
    for (const file of keep) assert.ok(fs.existsSync(path.join(pkg, file)), file);
    for (const file of omit) assert.ok(!fs.existsSync(path.join(pkg, file)), file);
    assert.deepEqual(fs.readdirSync(path.join(pkg, 'cert')), ['README.txt']);
    const runner = path.join(pkg, 'cloud-supervisor.ps1');
    for (const mode of ['Https','Http']) {
      const check = ps(runner, '-Mode', mode, '-WhatIfOnly');
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stdout, /CLOUD-AUTOSTART-OK/);
    }
    assert.ok(!fs.existsSync(path.join(pkg, 'data')));
    const launcher = path.join(pkg, '启动 OwlAgent-HTTPS反向代理.cmd');
    const original = fs.readFileSync(launcher, 'ascii');
    fs.writeFileSync(launcher, original.replace('HTTPS_PORT=443', 'HTTPS_PORT=8787'));
    assert.notEqual(ps(runner, '-Mode', 'Https', '-WhatIfOnly').status, 0);
    const flag = path.join(pkg, 'data/app/backend.stop');
    fs.mkdirSync(path.dirname(flag), { recursive: true });
    fs.writeFileSync(flag, 'paused');
    const originalFlag = fs.statSync(flag, { bigint: true });
    assert.equal(ps(runner, '-Mode', 'Http').status, 0);
    assert.notEqual(build().status, 0);
    const currentFlag = fs.statSync(flag, { bigint: true });
    assert.deepEqual([currentFlag.ino, currentFlag.mtimeNs, currentFlag.size], [originalFlag.ino, originalFlag.mtimeNs, 6n]);
  } finally {
    assert.equal(path.dirname(fs.realpathSync(out)), parent);
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('升级或换回未结束时，云服务器手动和计划启动都不得拉起后台或清除停止标记', { skip: !windows }, () => {
  const parent = fs.realpathSync(os.tmpdir());
  const pkg = fs.mkdtempSync(path.join(parent, 'owl-cloud-pause-'));
  const pathOf = (file: string) => path.join(pkg, file);
  const write = (file: string, data: string) => {
    fs.mkdirSync(path.dirname(pathOf(file)), { recursive: true });
    fs.writeFileSync(pathOf(file), data);
  };
  const run = (...args: string[]) => spawnSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', pathOf('cloud-supervisor.ps1'), ...args],
    { windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  const stop = 'data/app/backend.stop';
  const marker = '_upgrade-prev/upgrade-in-progress.txt';
  try {
    fs.copyFileSync(path.join(root, 'scripts/cloud-supervisor.ps1'), pathOf('cloud-supervisor.ps1'));
    fs.mkdirSync(pathOf('runtime/node'), { recursive: true });
    fs.copyFileSync(process.execPath, pathOf('runtime/node/node.exe'));
    write('runtime/python/python.exe', 'fixture');
    write('启动 OwlAgent-云服务器.cmd', 'set "OWLAGENT_PORT=8787"\r\n');
    write('启动 OwlAgent-HTTPS反向代理.cmd', 'set "OWLAGENT_PORT=8787"\r\nset "OWLAGENT_HTTPS_PORT=443"\r\nset "OWLAGENT_HTTP_PORT=0"\r\n');
    for (const file of ['app/scripts/supervisor.mjs', 'owlagent-https-proxy.js']) {
      write(file, "import('node:fs').then(fs => { fs.writeFileSync('spawned', 'yes', { flag: 'wx' }); console.log('OWL_CHILD=' + JSON.stringify({ pid: process.pid })); });\n");
    }
    write('_stop.ps1', "exit 0\r\n");
    write(marker, 'busy');
    for (const mode of ['Http', 'Https']) {
      for (const manual of [true, false]) {
        if (manual) write(stop, 'stop');
        else fs.rmSync(pathOf(stop), { force: true });
        fs.rmSync(pathOf('spawned'), { force: true });
        const s = run('-Mode', mode, ...(manual ? ['-Manual'] : []));
        assert.deepEqual([s.status, fs.existsSync(pathOf(stop)), fs.existsSync(pathOf('spawned'))],
          [1, manual, false], [mode, manual, s.stdout, s.stderr].join(' '));
      }
    }
    assert.equal(run('-StopService').status, 0);
    fs.renameSync(pathOf(marker), pathOf('_upgrade-prev/backup-ok.txt'));
    const resumed = run('-Mode', 'Http', '-Manual');
    assert.equal(resumed.status, 0, resumed.stderr);
    const output = /^OWL_CHILD=(.+)$/m.exec(resumed.stdout);
    assert.ok(output, resumed.stdout);
    const child = JSON.parse(output[1]) as { pid: number };
    assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0 && child.pid !== process.pid);
    assert.equal(fs.statSync(pathOf('spawned')).size, 3);
    assert.equal(fs.existsSync(pathOf(stop)), false);
  } finally {
    assert.equal(path.dirname(fs.realpathSync(pkg)), parent);
    fs.rmSync(pkg, { recursive: true, force: true, maxRetries: 3 });
  }
});
