// Windows 启停外壳：端口被占时怎么认占用者、路径里有括号和 & 时引号对不对、没停成时窗口会不会留住。
// 真跑 .cmd 的在 test/windows/launcher-judgment.test.ts，停止链真跑在 scripts/test-windows-native.ps1。这里的三个系统都能跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
const STATE = path.join(REPO, 'scripts', 'launcher-state.mjs');
const WIN = process.platform === 'win32';

/** 临时数据目录和一个应答 /api/health 的服务，用完都收掉。 */
async function sandbox(health, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-win-launcher-'));
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(health)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run({ dir, port: server.address().port }); } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function launcherState(args, env, nodeArgs = []) {
  return new Promise((resolve) => {
    execFile(process.execPath, [...nodeArgs, STATE, ...args], { env: { ...process.env, ...env }, timeout: 30_000, windowsHide: true },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

test('端口被占时分清四种占用者，正在停止的自己绝不说成别的程序', async () => {
  for (const [health, guard, stopping, kind] of [
    [{ alive: true, product: 'OwlAgent' }, true, true, 'stopping'],
    [{}, true, false, 'stuck'],
    [{ alive: true, product: 'OwlAgent' }, false, true, 'other'],
    [{ alive: true }, false, false, 'busy'],
  ]) {
    await sandbox(health, async ({ dir, port }) => {
      const pid = 424_242;
      const note = path.join(dir, 'launch-port.js');
      if (guard) fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({ pid }));
      if (stopping) fs.writeFileSync(path.join(dir, 'backend.stop'), 'stop');
      const r = await launcherState(['--explain', String(pid), note], { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port) });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '', '启动器的窗口里只放英文，说明都在启动页');
      const window = {};
      vm.runInNewContext(fs.readFileSync(note, 'utf8'), { window });
      assert.equal(window.__owlPort, port);
      assert.deepEqual({ ...window.__owlNotice }, { kind, port, pid, name: '' });
    });
  }
});

test('说明写不进安装目录时返回非零，启动器就不会打开一张空等的启动页', async () => {
  await sandbox({}, async ({ dir, port }) => {
    const r = await launcherState(['--explain', '4', path.join(dir, '没有这个文件夹', 'launch-port.js')], { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port) });
    assert.notEqual(r.code, 0);
  });
});

// 在别的系统上走 Windows 分支：换掉 process.platform，系统命令换成脚本。真 Windows 上换不了 System32 里的程序。
const asWindows = ['--import', `data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'})`];
function fakeSystem32(dir, commands) {
  const bin = path.join(dir, 'System32');
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(commands)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { SystemRoot: dir };
}

test('Windows 查端口失败时复核本地服务，能用的就复用，不能把别的网页当成首页', async () => {
  for (const [body, verdict] of [
    [{ product: 'OwlAgent', alive: true }, 'HOT 0 0'],
    [{ alive: true }, 'COLD -1 0'],
    [{ product: 'OwlAgent', alive: false }, 'COLD -1 0'],
  ]) {
    await sandbox(body, async ({ dir, port }) => {
      // 临时 SystemRoot 里没有 netstat，也没有 tasklist，模拟两次系统命令都不可用。
      // Windows 自己启动 Node 时仍要用原来的 SystemRoot。
      const nodeArgs = [...(WIN ? [] : asWindows), '--import', 'data:text/javascript,process.env.SystemRoot=process.env.OWLAGENT_APP_DATA'];
      const env = { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port), OWLA_CHECK_START: '1' };
      const r = await launcherState([], env, nodeArgs);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.trim(), verdict);
      fs.writeFileSync(path.join(dir, 'backend.stop'), 'stop');
      const stopped = await launcherState([], env, nodeArgs);
      assert.equal(stopped.stdout.trim(), 'COLD -1 0', '正在停止的服务不能复用');
    });
  }
});

test('netstat 没有应答时不拦启动，后端在跑仍判为正在启动', { skip: WIN }, async () => {
  await sandbox({}, async ({ dir, port }) => {
    const env = { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port), ...fakeSystem32(dir, { 'netstat.exe': 'exit 1', 'tasklist.exe': `echo '"node.exe","1","Console","1","1 K"'` }) };
    const cold = await launcherState([], env, asWindows);
    assert.equal(cold.stdout.trim(), 'COLD 0 0', cold.stderr);
    fs.writeFileSync(path.join(dir, 'supervisor.lock'), JSON.stringify({ pid: process.pid, heartbeatAt: Date.now() }));
    assert.equal((await launcherState([], env, asWindows)).stdout.trim(), 'STARTING 0 0');
  });
});

test('占用者的程序名按控制台的编码读，中文不乱码，读不出就只给进程号', { skip: WIN }, async () => {
  // 后两种是「微信.exe」的 GBK 和 UTF-8 字节
  for (const [bytes, name] of [['Foo.exe', 'Foo.exe'], ['\\316\\242\\320\\305.exe', '微信.exe'], ['\\345\\276\\256\\344\\277\\241.exe', '微信.exe'], [null, '']]) {
    await sandbox({}, async ({ dir, port }) => {
      const note = path.join(dir, 'note.js');
      const tasklist = bytes ? `printf '"${bytes}","77","Console","1","1 K"\\r\\n'` : `echo 'INFO: No tasks are running which match the specified criteria.'`;
      const r = await launcherState(['--explain', '77', note], { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port), ...fakeSystem32(dir, { 'tasklist.exe': tasklist }) }, asWindows);
      assert.equal(r.code, 0, r.stderr);
      const window = {};
      vm.runInNewContext(fs.readFileSync(note, 'utf8'), { window });
      assert.equal(window.__owlNotice.name, name);
    });
  }
});

/** 按 cmd 的规矩去掉引号里的内容：引号一开一合，引号外的 ^ 让后一个字符只当普通字符。 */
function outsideQuotes(text) {
  let quoted = false;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (!quoted && text[i] === '^') { i++; continue; }
    if (text[i] === '"') quoted = !quoted; else if (!quoted) out += text[i];
  }
  return out;
}

test('启动器取状态那一行，两段路径都在引号里：文件夹名带右括号或 & 也不会断开', () => {
  const line = read('双击看首屏.cmd').split('\n').find((l) => l.startsWith('for /f'));
  const command = /in \('(.*)'\) do \($/.exec(line)[1];
  assert.equal(outsideQuotes(command).trim(), '', '引号外还露着东西');
  assert.equal(command.replaceAll('^"', '"'), '""%%OWLA_NODE%%" "%%OWLA_ROOT%%scripts\\launcher-state.mjs""', '子命令首尾各多一个引号，路径变量只在子命令里展开');
  assert.notEqual(outsideQuotes(command.replaceAll('^"', '"')).trim(), '', '去掉 ^ 就该查得出来');
});

test('停在半路的启动都有交代：窗口留一会儿，页面写原因，自检时不等也不写', () => {
  const cmd = read('双击看首屏.cmd');
  const busy = cmd.slice(cmd.indexOf('LAUNCH-PORT-BUSY-FOREIGN'));
  assert.match(busy, /--explain %PBUSY% "%OWLA_NOTE%" 2>nul && start "" "%OWLA_SPLASH%"\n  timeout \/t 60/);
  assert.ok(!/Close it before/.test(cmd), '占着端口的可能就是正在停止的自己，不能一律叫人关掉它');
  const steps = ['if not defined JUDGE if defined DRY exit /b 1', 'if defined DRY exit /b 0', "__owlNotice={kind:'check'}",
    '(echo %OWLA_SAY%>"%OWLA_NOTE%") 2>nul || set "OWLA_LOST=1"', 'copy /y "%OWLA_SPLASH%" "%OWLA_TEMP%starting.html"',
    '(echo %OWLA_SAY%>"%OWLA_TEMP%launch-port.js")', 'if not defined OWLA_LOST start "" "%OWLA_SPLASH%"', 'if not "%JUDGE%"=="COLD" start'].map((step) => cmd.indexOf(step));
  assert.ok(steps[0] >= 0 && steps.every((at, i) => i === 0 || at > steps[i - 1]), `顺序要是：自检先退出（它是只读的）→ 写说明 → 写不进去就换到临时文件夹 → 打开页面：${steps}`);
});

test('真实启动才读取活跃监督器的端口，过期的锁和非法端口不能覆盖启动页', async () => {
  await sandbox({}, async ({ dir, port }) => {
    const env = { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port), OWLA_CHECK_START: '1' };
    const lock = path.join(dir, 'supervisor.lock');
    if (!WIN) Object.assign(env, fakeSystem32(dir, { 'netstat.exe': 'exit 1', 'tasklist.exe': `echo '"node.exe","1","Console","1","1 K"'` }));
    for (const [reported, expected] of [[8989, '8989'], [0, ''], [65536, ''], ['bad', '']]) {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, heartbeatAt: Date.now(), port: reported }));
      const r = await launcherState([], env, WIN ? [] : asWindows);
      assert.equal(r.code, 0, r.stderr);
      const [state, , , actual = ''] = r.stdout.trim().split(' ');
      assert.equal(state, 'STARTING');
      assert.equal(actual, expected);
    }
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, heartbeatAt: 1, port: 8989 }));
    const r = await launcherState([], env, WIN ? [] : asWindows);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim().split(' ').length, 3);
    assert.notEqual(r.stdout.split(' ')[0], 'STARTING');
  });
});

test('Windows 双击优先打开本目录已在运行的端口，另一份健康的 OwlAgent 不能把窗口带走', async () => {
  const healthy = { product: 'OwlAgent', alive: true, ready: true };
  await sandbox(healthy, async ({ dir, port }) => sandbox(healthy, async ({ port: ownPort }) => {
    const env = { OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port), OWLA_CHECK_START: '1' };
    const lock = path.join(dir, 'supervisor.lock');
    const guard = path.join(dir, 'backend-guard.json');
    const record = { pid: process.pid, port: ownPort, heartbeatAt: Date.now() };
    fs.writeFileSync(lock, JSON.stringify(record));
    fs.writeFileSync(guard, JSON.stringify(record));
    if (!WIN) Object.assign(env, fakeSystem32(dir, {
      'tasklist.exe': `echo '"node.exe","1","Console","1","1 K"'`,
      'netstat.exe': `echo '  TCP  127.0.0.1:${port}  0.0.0.0:0  LISTENING  ${process.pid}'`,
    }));
    const offline = 'import cp from "node:child_process"; import {syncBuiltinESMExports} from "node:module";' +
      'const exec=cp.execFileSync;cp.execFileSync=(p,...a)=>{if(p.endsWith("netstat.exe"))throw Error("timeout");return exec(p,...a)};syncBuiltinESMExports()';
    for (const prefix of [[], ['--import', 'data:text/javascript,' + encodeURIComponent(offline)]]) {
      const args = [...(WIN ? [] : asWindows), ...prefix];
      const r = await launcherState([], env, args);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.trim().split(' ')[3], String(ownPort), r.stdout);
      const dry = await launcherState([], { ...env, OWLA_CHECK_START: '' }, args);
      assert.equal(dry.stdout.trim().split(' ')[0], 'HOT', '状态查询仍针对指定端口');
    }
    fs.unlinkSync(guard);
    fs.unlinkSync(lock);
    const other = await launcherState([], env, WIN ? [] : asWindows);
    assert.equal(other.stdout.trim().split(' ')[0], 'COLD', '没有本目录记录时不能把另一份当成本目录启动');
    assert.notEqual(other.stdout.trim().split(' ')[1], '0', '仍要明确报告占用');
  }));
});

test('没停成时停止窗口要留住，云端静态那份与打包脚本写出的一致', () => {
  const desktop = /\$stopCmd = @"\n([\s\S]*?)\n"@/.exec(read('发行工具', '_build-package.ps1'))[1];
  assert.match(desktop, /_stop\.ps1"\nset "RC=%errorlevel%"\nif not "%RC%"=="0" pause\nif not "%RC%"=="0" exit \/b %RC%\n/);
  const cloud = /\$stop = @'\n([\s\S]*?)\n'@/.exec(read('scripts', 'build-cloud-package.ps1'))[1];
  assert.match(cloud, /-StopService\nset "rc=%errorlevel%"\nif not "%rc%"=="0" if "%~1"=="" pause\nexit \/b %rc%$/);
  assert.equal(read('发行工具', '云端启动文件', '停止 OwlAgent.cmd'), cloud);
  for (const name of ['install-cloud-autostart.cmd', 'remove-cloud-autostart.cmd']) {
    assert.match(read('scripts', name), /\nset "rc=%errorlevel%"\nif "%~1"=="" pause\nexit \/b %rc%\n$/, name);
  }
});

test('桌面包和云端包用的是同一份停止脚本，桌面包带使用说明', () => {
  const template = fs.readFileSync(path.join(REPO, '发行工具', '_stop-template.ps1'));
  assert.ok(template.equals(fs.readFileSync(path.join(REPO, '发行工具', '云端启动文件', '_stop.ps1'))));
  const build = read('发行工具', '_build-package.ps1');
  assert.match(build, /\$pkgRootKeep = @\([^)]*'使用说明\.txt'/);
  assert.match(build, /WriteCmd "\$PKG\\使用说明\.txt"/);
  const guide = read('发行工具', 'windows', '使用说明.txt');
  for (const name of ['启动 OwlAgent.cmd', '停止 OwlAgent.cmd', '一键升级.cmd']) assert.ok(guide.includes(name), name);
  const cloud = read('发行工具', '云端启动文件', '云服务器部署说明.txt');
  const cloudBuild = read('scripts', 'build-cloud-package.ps1');
  assert.equal(/\$guide = @'\n([\s\S]*?)\n'@/.exec(cloudBuild)?.[1], cloud, '云端包内说明应与打包模板一致');
  for (const text of [guide, cloud]) {
    assert.ok(text.includes('OwlAgent-public-windows-dependencies.zip'));
    assert.ok(text.includes('一键安装依赖.cmd'));
    assert.doesNotMatch(text, /OwlAgent-components\.zip|一键配置\.exe/);
  }
});
