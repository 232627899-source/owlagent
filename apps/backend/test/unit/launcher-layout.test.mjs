// 启动器、监督器和可选组件共用一份布局判据。安装包即使回退到系统 Node，也要找到原来的数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { layoutEnv } from '../../../../scripts/supervisor-policy.mjs';

const scripts = fileURLToPath(new URL('../../../../scripts/', import.meta.url));

function scene(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'Owl 中文 空格 '));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'app');
  const home = path.join(base, '用户 家目录');
  fs.mkdirSync(root);
  return { base, root, home };
}

test('程序名为 app、旁边已有 data 或 portable.flag 是目录，都不能让源码换一份账号', (t) => {
  const { root, home } = scene(t);
  const flag = path.join(root, 'portable.flag');
  const inspect = (stat = fs.statSync) => layoutEnv({
    root, home, platform: process.platform, env: {}, exists: fs.existsSync, stat, ...path,
  });
  const defaults = { OWLAGENT_APP_DATA: path.join(home, '.owlagent/app') };
  fs.mkdirSync(path.join(root, 'data/app'), { recursive: true });
  fs.mkdirSync(flag);
  assert.equal(inspect().packaged, false);
  assert.deepEqual(inspect().env, defaults);
  fs.rmdirSync(flag);
  fs.writeFileSync(flag, '');
  assert.deepEqual(inspect().env, {
    OWLAGENT_APP_DATA: path.join(root, 'data/app'), OWLAGENT_AGENT_DATA: path.join(root, 'data/agent'),
  });
  assert.deepEqual(inspect(() => { throw new Error('EACCES'); }).env, defaults);
  assert.equal(fs.existsSync(home), false);
});

test('随包 Node 缺失时按本平台安装文件识别，目录和其他平台的入口不能冒充安装包', () => {
  for (const [platform, install, markers, foreign] of [
    ['win32', 'D:\\搬迁后 位置', ['启动 OwlAgent.cmd'], ['owlagent.sh', 'owlagent-version.json']],
    ['linux', '/搬迁后 位置', ['owlagent.sh', 'owlagent-version.json'], ['启动 OwlAgent.cmd']],
    ['darwin', '/搬迁后 位置/猫头鹰.app/Contents/Resources', ['owlagent-version.json'], ['启动 OwlAgent.cmd']],
  ]) {
    const p = platform === 'win32' ? path.win32 : path.posix;
    const home = platform === 'win32' ? 'D:\\用户' : '/用户';
    const root = p.join(install, 'app');
    const fsMap = new Map(foreign.map((name) => [p.join(install, name), true]));
    const inspect = (env = {}, program = root) => layoutEnv({
      root: program, home, platform, env, ...p,
      exists: (f) => fsMap.has(f),
      stat: (f) => fsMap.has(f) ? { isFile: () => fsMap.get(f) } : undefined,
    });
    assert.equal(inspect().packaged, false, platform);
    for (const marker of markers) {
      const file = p.join(install, marker);
      fsMap.set(file, false);
      assert.equal(inspect().packaged, false, file);
      fsMap.set(file, true);
    }
    const data = platform === 'darwin' ? p.join(home, '.owlagent') : p.join(install, 'data');
    const result = inspect();
    assert.equal(result.packaged, true, platform);
    assert.equal(result.bundled, platform === 'darwin');
    assert.equal(result.node, '', '不能把缺失的运行时交给调用方');
    assert.deepEqual(result.env, {
      OWLAGENT_HOME: root, OWLAGENT_APP_DATA: p.join(data, 'app'), OWLAGENT_AGENT_DATA: p.join(data, 'agent'),
    });
    assert.equal(inspect({}, p.join(install, '其他源码')).packaged, false);
    const explicit = { OWLAGENT_APP_DATA: p.join(home, '账号'), OWLAGENT_AGENT_DATA: p.join(home, '角色') };
    assert.deepEqual(inspect(explicit).env, { OWLAGENT_HOME: root });
  }
});

test('Windows 系统 Node 接手时，源码提示编译，残缺安装提示重装，完整入口仍可启动', (t) => {
  const { root, base, home } = scene(t);
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const file of ['supervisor-policy.mjs', 'launcher-state.mjs']) {
    fs.copyFileSync(path.join(scripts, file), path.join(root, 'scripts', file));
  }
  // 子进程只走无监听的冷启动判据，系统命令和网络均不实际调用。
  const hook = [
    "import cp from 'node:child_process'; import http from 'node:http'; import { syncBuiltinESMExports } from 'node:module';",
    "Object.defineProperty(process, 'platform', { value: 'win32' });",
    "cp.execFileSync = () => ''; http.get = () => { throw Error('unexpected network access'); }; syncBuiltinESMExports();",
  ].join('\n');
  const state = () => {
    const args = ['--import', 'data:text/javascript,' + encodeURIComponent(hook), path.join(root, 'scripts/launcher-state.mjs')];
    const env = { ...process.env, OWLAGENT_APP_DATA: home, OWLAGENT_PORT: '61234', OWLA_CHECK_START: '1', SystemRoot: process.env.SystemRoot || base };
    delete env.OWLAGENT_FRONTEND_DIST;
    const child = spawnSync(process.execPath, args, { cwd: base, env, windowsHide: true, encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  };
  assert.equal(state(), 'BUILD 0 0');
  fs.writeFileSync(path.join(base, '启动 OwlAgent.cmd'), '@echo off');
  assert.equal(state(), 'INCOMPLETE 0 0');
  for (const file of ['apps/backend/dist/index.js', 'apps/frontend/dist/index.html']) {
    const entry = path.join(root, file);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, 'fixture');
  }
  assert.equal(state(), 'COLD 0 0');
  assert.equal(fs.existsSync(home), false);
});
