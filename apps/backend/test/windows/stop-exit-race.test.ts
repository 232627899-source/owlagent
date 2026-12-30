// 在独立假安装中验证「已收到关停回执，二次核验时档案先消失」。
// 脚本逐字复制，只替换外部 I/O 和时钟，不修改守卫返回值解析、重查、退出确认或强停控制流。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const mocks = String.raw`
$global:clock = 0
$global:scanned = $false
function Get-Date { [datetime]::new(2026,1,1).AddMilliseconds($global:clock) }
function Start-Sleep([int]$Milliseconds) {
    $global:clock += $Milliseconds
    if ($global:clock -gt 30000) { throw 'unexpected wait' }
    if ($global:clock -eq 19000 -and $env:CASE -ne 'lock') { [IO.File]::Delete($lockFile) }
}
$probe = Set-PSBreakpoint -Command Invoke-GuardVerification -Action {
    [Console]::WriteLine('VERIFY')
    Set-Item -Path Function:script:Get-OwnPorts -Value { if ($env:CASE -ne 'no-confirmation') { return @($portNumber) } }
    Set-Item -Path Function:script:Request-LocalShutdown -Value {
        [Console]::WriteLine('ACK')
        return [pscustomobject]@{ ok = $true; running = 0; waitMs = 0 }
    }
}
function netstat {
    $global:LASTEXITCODE = 0
    if ($env:CASE -eq 'unknown-listener') { '  TCP    127.0.0.1:43952    0.0.0.0:0    LISTENING    2147483646' }
}
function Get-CimInstance($ClassName, $Filter) {
    if ($Filter -eq "Name='node.exe'") {
        if ($global:clock -eq 0) { return }
        $global:scanned = $true
        [Console]::WriteLine('SCAN=' + $global:clock)
        if ($env:CASE -eq 'unknown-listener') { return [pscustomobject]@{ ProcessId = 2147483646; CommandLine = '' } }
        if ($env:CASE -in 'foreign-options', 'replacement-after-options') {
            $cmd = 'node.exe --label="foreign" "x|y" "a>b"'
            if ($env:CASE -eq 'replacement-after-options') { $cmd += ' "' + $backendEntry + '"' }
            return [pscustomobject]@{ ProcessId = 2147483646; CommandLine = $cmd }
        }
        if ($env:CASE -eq 'replacement') { return [pscustomobject]@{ ProcessId = 2147483646; CommandLine = '"' + $backendEntry + '"' } }
        return
    }
    if ($Filter -ne 'ProcessId=2147483647') { throw 'unexpected PID' }
    if ($global:clock -lt 18000 -or $env:CASE -eq 'alive' -or ($env:CASE -eq 'reused' -and $global:scanned)) {
        return [pscustomobject]@{ CreationDate = [DateTimeOffset]::FromUnixTimeMilliseconds(10000).UtcDateTime }
    }
}
function Get-Process { [Console]::WriteLine('UNEXPECTED-OPEN'); throw 'unexpected process open' }
function Stop-Process { [Console]::WriteLine('UNEXPECTED-STOP'); throw 'unexpected kill' }
function taskkill { [Console]::WriteLine('UNEXPECTED-TREE'); throw 'unexpected kill' }
& (Join-Path $PSScriptRoot '_stop.ps1')
exit $LASTEXITCODE
`;

const helper = String.raw`
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2];
const first = !fs.existsSync(path.join(root, 'called'));
fs.appendFileSync(path.join(root, 'called'), '1');
if (first || process.env.CASE === 'token') {
  console.log(JSON.stringify({ ok: true, pid: 2147483647, processCreatedAt: 10000, token: (first ? 'a' : 'b').repeat(24) }));
} else {
  if (process.env.CASE !== 'guard') fs.unlinkSync(path.join(root, 'backend-guard.json'));
  console.log(JSON.stringify({ ok: false, reason: process.env.CASE === 'mismatch' ? 'identity-mismatch' : 'no-guard-file' }));
  process.exitCode = 2;
}
`;

test('优雅关闭时档案早于进程和看护锁消失，只有确认全部退出才能报成功', {
  skip: process.platform !== 'win32', timeout: 120_000,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-stop-race-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  for (const name of ['app/apps/backend/dist/runtime/process-guard.js', 'app/apps/backend/dist/index.js', 'app/scripts/verify-stop.mjs']) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name.endsWith('.mjs') ? helper : '');
  }
  const script = path.join(dir, '_stop.ps1');
  const driver = path.join(dir, 'driver.ps1');
  fs.writeFileSync(driver, mocks);
  for (const [idx, source] of ['发行工具/_stop-template.ps1', '_stop.ps1'].entries()) {
    fs.copyFileSync(new URL('../../../../' + source, import.meta.url), script);
    const cases = ['late-exit', 'alive', 'unknown-listener', ...(idx ? [] : ['lock', 'guard', 'reused', 'replacement', 'foreign-options', 'replacement-after-options', 'mismatch', 'token', 'no-confirmation'])];
    for (const scenario of cases) {
      const data = path.join(dir, String(idx), scenario);
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'backend-guard.json'), '{}');
      fs.writeFileSync(path.join(data, 'supervisor.lock'), '{}');
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver], {
        cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, CASE: scenario, OWLAGENT_NODE: process.execPath, OWLAGENT_APP_DATA: data, OWLAGENT_PORT: '43952' },
      });
      const details = [source, scenario, result.stdout, result.stderr, result.error?.message].join('\n');
      const stopped = scenario === 'late-exit' || scenario === 'foreign-options';
      assert.equal(result.status, stopped ? 0 : 1, details);
      assert.equal(result.stdout.match(/^VERIFY\r?$/gm)?.length, 2, details);
      assert.equal(fs.statSync(path.join(data, 'called')).size, 2, details);
      assert.doesNotMatch(result.stdout, /UNEXPECTED-/, details);
      if (scenario !== 'no-confirmation') assert.match(result.stdout, /ACK/, details);
      if (stopped) assert.match(result.stdout, /SCAN=19000/, details);
      else if (scenario === 'token') assert.match(result.stderr, /中途换了一个/, details);
      else assert.match(result.stderr, scenario === 'mismatch' ? /identity-mismatch/ : /no-guard-file/, details);
    }
  }
});

