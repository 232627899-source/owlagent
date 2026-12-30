// 真实执行 Windows 源码启动器。临时目录中的状态查询、守卫和页面窗口都是离线替身。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const win = process.platform === 'win32';
const state = `import { layoutEnv } from './supervisor-policy.mjs';
import path from 'node:path'; import fs from 'node:fs';
const env = process.env;
const defaults = layoutEnv({ root: process.cwd(), home: env.USERPROFILE, platform: 'win32', env, exists: fs.existsSync, ...path }).env;
const result = [env.OWLAGENT_APP_DATA, env.OWLAGENT_AGENT_DATA || defaults.OWLAGENT_AGENT_DATA];
console.log((env.OWLA_CHECK_START ? env.MOCK_STATE || 'COLD' : Buffer.from(JSON.stringify(result)).toString('base64url')) + ' 0 0');`;
const page = String.raw`import fs from 'node:fs'; import vm from 'node:vm'; import path from 'node:path';
const file = process.argv[2], text = {};
const w = { location: { search: '' }, performance, URLSearchParams, setTimeout() {}, clearTimeout() {},
  Image: class { set src(value) { text.textContent = 'loading'; } },
  document: { getElementById: () => text, querySelector: () => ({ style: {} }), createElement: () => ({ remove() {} }),
    head: { appendChild(script) {
      // 页面会在每轮读取之前清空上次结果，按真实插入脚本的顺序加载当前回执。
      if (!script.src.startsWith('launch-port.js?')) throw new Error('未预期的启动脚本');
      vm.runInContext(fs.readFileSync(path.join(path.dirname(file), 'launch-port.js'), 'utf8'), w);
      script.onload();
    } } } };
w.window = w;
vm.createContext(w);
vm.runInContext(/<script>([\s\S]*)<\/script>/.exec(fs.readFileSync(file, 'utf8'))[1], w);
console.log('NOTICE=' + Buffer.from(text.textContent).toString('base64url'));`;

test('便携源码启动和停止使用同一数据根，遇到另一套账号先说明选择，显式配置优先', { skip: !win }, t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-portable-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, '源码 (1) & 甲');
  const home = path.join(base, 'profile');
  const legacy = path.join(home, '.owlagent/app');
  const local = path.join(base, 'local');
  const app = path.join(root, 'data/app');
  const agent = path.join(root, 'data/agent');
  const flag = path.join(root, 'portable.flag');
  const oldUsers = path.join(legacy, 'users.json');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: local, TEMP: base, TMP: base,
    OWLAGENT_NODE: process.execPath, OWLAGENT_PORT: '43210' };
  for (const key of ['OWLAGENT_APP_DATA', 'OWLAGENT_AGENT_DATA', 'OWLAGENT_HOME']) delete env[key];
  const options = { cwd: root, env, windowsHide: true, encoding: 'utf8' as const, timeout: 20_000 };
  const put = (rel: string, text = '') => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const inspect = () => {
    const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'launch.cmd', '--dry-run'], options);
    assert.equal(r.status, 0, r.stderr);
    const token = /LAUNCH-JUDGE=([\w-]+)/.exec(r.stdout)?.[1];
    assert.ok(token, r.stdout);
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  };
  // 守卫桩把收到的根作为拒绝原因交回来。绝不授权发送停止请求或触碰任何进程。
  const stop = () => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', '_stop.ps1'], options);
    assert.equal(r.status, 1, r.stderr);
    return r.stderr;
  };
  fs.mkdirSync(legacy, { recursive: true });
  fs.mkdirSync(agent, { recursive: true });
  put('scripts/launcher-state.mjs', state);
  put('scripts/supervisor.mjs', "throw Error('unexpected supervisor')");
  put('scripts/verify-stop.mjs', "console.log(JSON.stringify({ok:false,reason:'ROOT-'+Buffer.from(process.argv[2]).toString('base64url')}));process.exitCode=2;");
  put('apps/backend/dist/index.js');
  put('apps/backend/dist/runtime/process-guard.js');
  for (const name of ['scripts/supervisor-policy.mjs', '_stop.ps1', 'starting.html']) fs.copyFileSync(path.join(repo, name), path.join(root, name));
  fs.copyFileSync(path.join(repo, '双击看首屏.cmd'), path.join(root, 'launch.cmd'));
  assert.deepEqual(inspect(), [legacy, null], '仅有 data 目录不能选便携模式');
  fs.mkdirSync(flag);
  assert.deepEqual(inspect(), [legacy, path.join(local, 'OwlAgent/agent')], '同名目录不能充当标记文件');
  fs.rmdirSync(flag);
  fs.writeFileSync(flag, '');
  assert.deepEqual(inspect(), [app, agent]);
  fs.writeFileSync(oldUsers, 'fixture');
  const before = fs.statSync(oldUsers, { bigint: true });
  assert.deepEqual(inspect(), [app, agent]);
  assert.equal(fs.existsSync(app), false);
  assert.equal(fs.existsSync(path.join(root, 'launch-port.js')), false);
  assert.match(stop(), /OWLAGENT_APP_DATA/);
  // 把打开浏览器换成运行同一份页面脚本；错误提示不需要在测试里停留一分钟。
  put('browser.mjs', page);
  put('click.cmd', fs.readFileSync(path.join(root, 'launch.cmd'), 'ascii')
    .replaceAll('start "" ', '"%OWLA_NODE%" "%~dp0browser.mjs" ').replaceAll('timeout /t 60', 'rem'));
  const click = () => spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'click.cmd'], options);
  const result = click();
  assert.equal(result.status, 1, result.stderr);
  const notice = /NOTICE=([\w-]+)/.exec(result.stdout)?.[1];
  assert.ok(notice, result.stdout + result.stderr);
  const message = Buffer.from(notice, 'base64url').toString('utf8');
  assert.match(message, /没有移动数据/);
  assert.match(message, /任选一条/);
  assert.ok(message.includes('$env:OWLAGENT_APP_DATA = "$env:USERPROFILE\\.owlagent\\app"'));
  assert.ok(message.includes('$env:OWLAGENT_APP_DATA = "$PWD\\data\\app"'));
  assert.equal(fs.existsSync(app), false);
  env.MOCK_STATE = 'HOT';
  const opens = () => {
    const r = click();
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('NOTICE=' + Buffer.from('loading').toString('base64url')));
  };
  env.OWLAGENT_APP_DATA = legacy;
  assert.deepEqual(inspect(), [legacy, agent]);
  opens();
  assert.ok(stop().includes('ROOT-' + Buffer.from(legacy).toString('base64url')));
  env.OWLAGENT_APP_DATA = app;
  assert.deepEqual(inspect(), [app, agent]);
  opens();
  delete env.OWLAGENT_APP_DATA;
  put('data/app/users.json', 'separate account');
  env.OWLAGENT_AGENT_DATA = path.join(base, 'elsewhere');
  assert.deepEqual(inspect(), [app, env.OWLAGENT_AGENT_DATA]);
  opens();
  assert.ok(stop().includes('ROOT-' + Buffer.from(app).toString('base64url')));
  assert.equal(fs.statSync(oldUsers, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.equal(fs.existsSync(path.join(legacy, 'backend.stop')), false);
  assert.equal(fs.existsSync(path.join(app, 'backend.stop')), false);
  // 安装包靠 app/scripts 识别，不需要 portable.flag，也不能被用户目录已有的账号改变。
  delete env.OWLAGENT_AGENT_DATA;
  fs.unlinkSync(flag);
  put('app/scripts/supervisor.mjs');
  put('app/scripts/launcher-state.mjs', state);
  fs.copyFileSync(path.join(repo, 'scripts/supervisor-policy.mjs'), path.join(root, 'app/scripts/supervisor-policy.mjs'));
  assert.deepEqual(inspect(), [app, agent]);
});
