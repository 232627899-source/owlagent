// 在独立的假安装中执行停止流程。守卫、进程表均用桩，端口查询指向不存在的临时 System32。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// 在停止脚本外模拟 helper 的回执。实际脚本逐字复制，保留参数解析、端口查询和回滚。
const driver = String.raw`
param([switch]$NoFlag)
$ErrorActionPreference = 'Stop'
$flag = Join-Path $env:OWLAGENT_APP_DATA 'backend.stop'
function Get-CimInstance { [pscustomobject]@{ CommandLine = (Join-Path $PSScriptRoot 'owlagent-https-proxy.js') } }
function Get-Process { throw 'Unexpected process query' }
function Stop-Process { throw 'Unexpected process stop' }
$probe = Set-PSBreakpoint -Command Get-OwnPorts -Action {
    $env:SystemRoot = $PSScriptRoot
    [Console]::Out.WriteLine('BEFORE-QUERY=' + [IO.File]::Exists($flag))
}
$stop = Join-Path $PSScriptRoot '_stop.ps1'
if ($NoFlag) { & $stop -NoFlag } else { & $stop }
$rc = $LASTEXITCODE
if ([IO.File]::Exists((Join-Path $env:OWLAGENT_APP_DATA 'guard-called'))) { [Console]::Out.WriteLine('GUARD-DOUBLE') }
if ([IO.File]::Exists($flag)) { [Console]::Out.WriteLine('PRESERVED=' + [IO.File]::ReadAllText($flag)) }
exit $rc
`;

test('查询监听端口失败只撤销本次新建的停止标记，原有标记原样保留', { skip: process.platform !== 'win32' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stop-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = net.createServer().listen(0, '127.0.0.1');
  t.after(() => { socket.close(); });
  await once(socket, 'listening');
  const port = (socket.address() as net.AddressInfo).port;
  const data = path.join(dir, 'data/app');
  const flag = path.join(data, 'backend.stop');
  const script = path.join(dir, '_stop.ps1');
  const harness = path.join(dir, 'driver.ps1');
  fs.writeFileSync(harness, driver);
  fs.mkdirSync(data, { recursive: true });
  const temp = path.join(dir, '临时 [测试]');
  fs.mkdirSync(temp);
  const called = path.join(data, 'guard-called');
  for (const rel of ['app/scripts/verify-stop.mjs', 'app/apps/backend/dist/runtime/process-guard.js', 'app/apps/backend/dist/index.js']) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  // 让两个脚本都实际启动 Node。诊断输出超过管道缓冲区，仍须单独读出完整回执。
  fs.writeFileSync(path.join(dir, 'app/scripts/verify-stop.mjs'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "if (process.argv[2] !== process.env.OWLAGENT_APP_DATA || !fs.statSync(process.argv[3]).isFile()) process.exit(2);",
    "fs.writeFileSync(path.join(process.argv[2], 'guard-called'), '1');",
    "process.stderr.write('x'.repeat(256 * 1024));",
    "console.log(JSON.stringify({ ok: true, pid: 2147483647, token: 'a'.repeat(24), processCreatedAt: 1 }));",
  ].join('\n'));
  for (const name of ['_stop.ps1', '发行工具/_stop-template.ps1']) {
    fs.copyFileSync(new URL('../../../../' + name, import.meta.url), script);
    for (const mode of ['new', 'existing', ...(name === '_stop.ps1' ? [] : ['no-flag'])]) {
      fs.rmSync(flag, { force: true });
      fs.rmSync(called, { force: true });
      if (mode === 'existing') fs.writeFileSync(flag, 'paused by another stop');
      const before = fs.statSync(flag, { bigint: true, throwIfNoEntry: false });
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', harness, ...(mode === 'no-flag' ? ['-NoFlag'] : [])], {
        cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, TEMP: temp, TMP: temp, OWLAGENT_NODE: process.execPath, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: String(port) },
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /没能核对后台监听端口/);
      assert.match(result.stdout, /^GUARD-DOUBLE\r?$/m);
      assert.match(result.stdout, mode === 'no-flag' ? /^BEFORE-QUERY=False\r?$/m : /^BEFORE-QUERY=True\r?$/m);
      if (before) {
        assert.match(result.stdout, /^PRESERVED=paused by another stop\r?$/m);
        assert.equal(fs.statSync(flag, { bigint: true }).mtimeNs, before.mtimeNs);
      } else assert.equal(fs.existsSync(flag), false, name + ' ' + mode);
    }
  }
});

test('核验子进程不退出时如实报超时，收回本次标记且不访问占用端口的程序', {
  skip: process.platform !== 'win32', timeout: 70_000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stop-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  let requests = 0;
  const server = net.createServer(socket => { requests++; socket.destroy(); }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  await Promise.all(['_stop.ps1', '发行工具/_stop-template.ps1'].map(async (name, idx) => {
    const dir = path.join(root, String(idx));
    const data = path.join(dir, 'data/app');
    const script = path.join(dir, '_stop.ps1');
    fs.mkdirSync(data, { recursive: true });
    fs.copyFileSync(new URL('../../../../' + name, import.meta.url), script);
    for (const rel of ['app/apps/backend/dist/runtime/process-guard.js', 'app/apps/backend/dist/index.js']) {
      const file = path.join(dir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    const helper = path.join(dir, 'app/scripts/verify-stop.mjs');
    fs.mkdirSync(path.dirname(helper), { recursive: true });
    fs.writeFileSync(helper, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "fs.writeFileSync(path.join(process.argv[2], 'started'), '1');",
      "process.stderr.write('x'.repeat(256 * 1024));",
      "process.stdout.write(JSON.stringify({ ok: false, reason: 'test-helper-late' }));",
      "setTimeout(() => { process.exitCode = 2; }, 50000);",
    ].join('\n'));
    const result = await new Promise<{code: string | number | null | undefined, stderr: string}>(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 60_000,
          env: { ...process.env, OWLAGENT_NODE: process.execPath, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: String(port) } },
        (error, _out, stderr) => resolve({ code: error?.code, stderr }));
    });
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /helper-timeout/);
    assert.ok(fs.existsSync(path.join(data, 'started')), name);
    assert.equal(fs.existsSync(path.join(data, 'backend.stop')), false, name);
  }));
  assert.equal(requests, 0);
});
