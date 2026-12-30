# P1-25-C · Windows 原生受控停止验收：真实 verifyStopTarget + 真实 _stop.ps1。
# 全部使用一次性中文/空格目录、内核分配的高端口和可核对 PID；绝不探测或停止真实 8787。
param([string]$StopScriptPath = "")
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = Split-Path -Parent $PSScriptRoot
$stopScriptSource = if ($StopScriptPath) { (Resolve-Path -LiteralPath $StopScriptPath -ErrorAction Stop).Path } else { Join-Path $root '_stop.ps1' }
$script:packageTemplate = [bool]$StopScriptPath
$pass = 0
$fail = 0
$script:processes = [System.Collections.Generic.List[object]]::new()
$script:external = $null
$script:checkResults = @{}

function Check($name, $cond, $detail = '') {
    $passed = [bool]$cond
    $script:checkResults[$name] = $passed
    if ($passed) { Write-Output ('[PASS] ' + $name); $script:pass++ }
    else {
        Write-Output ('[FAIL] ' + $name)
        if ($detail) { Write-Output $detail }
        $script:fail++
    }
}

$probeSource = @'
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { ProcessGuard } from './runtime/process-guard.js';
const app = process.argv[2] || process.env.OWLAGENT_APP_DATA; // 由看护拉起时没有命令行参数
const mode = process.argv[3] || 'graceful';
const guard = new ProcessGuard(app, { expectedEntry: fileURLToPath(import.meta.url) });
if (!guard.acquire()) {
  fs.writeFileSync(app + '/yielded', '1');
  process.exit(3);
}
if (mode.includes('static')) clearInterval(guard.timer);
const eventsFile = app + '/events.ndjson';
const record = (event) => fs.appendFileSync(eventsFile, JSON.stringify({ event, at: Date.now() }) + '\n');
let flagSeen = false;
const flagTimer = setInterval(() => {
  if (!flagSeen && fs.existsSync(app + '/backend.stop')) {
    flagSeen = true;
    record('flag');
  }
}, 5);
flagTimer.unref();
process.once('exit', () => { clearInterval(flagTimer); guard.release(); });
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/chat/system/shutdown' && !mode.includes('no-http')) {
    if (!guard.verifyToken(req.headers['x-guard-token'])) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (mode.includes('refuse')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      fs.writeFileSync(app + '/refused', '1');
      return;
    }
    record('shutdown');
    fs.writeFileSync(app + '/graceful-stopped', '1');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const busy = mode.includes('busy');
    res.end(JSON.stringify({ ok: true, running: busy ? 1 : 0, waitMs: busy ? 8000 : 0 }));
    setTimeout(() => {
      if (flagSeen) fs.writeFileSync(app + '/flag-before-exit', '1');
      server.close(() => process.exit(0));
    }, busy ? 2500 : 25);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false }));
});
server.listen(Number(process.env.OWL_PROBE_PORT || 0), '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port };
  fs.writeFileSync(app + '/probe-info.json', JSON.stringify(info));
  console.log('READY ' + info.pid + ' ' + info.port);
});
'@

function Get-ProgramAppRoot($layout) {
    if ($script:packageTemplate) { return Join-Path $layout 'app' }
    return $layout
}
function Get-BackendEntry($layout) { return Join-Path (Get-ProgramAppRoot $layout) 'apps\backend\dist\index.js' }
function Get-GuardModule($layout) { return Join-Path (Get-ProgramAppRoot $layout) 'apps\backend\dist\runtime\process-guard.js' }
function Get-StopHelper($layout) { return Join-Path (Get-ProgramAppRoot $layout) 'scripts\verify-stop.mjs' }
function Get-LayoutNode($layout) {
    $bundled = Join-Path $layout 'runtime\node\node.exe'
    if ($script:packageTemplate -and (Test-Path -LiteralPath $bundled)) { return $bundled }
    return $nodeExe
}

function New-ProductLayout($destination) {
    $appBase = Get-ProgramAppRoot $destination
    New-Item -ItemType Directory -Force -Path (Join-Path $appBase 'scripts') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $appBase 'apps\backend\dist\runtime') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $appBase 'apps\backend\dist\core') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $appBase 'apps\backend\dist\config') | Out-Null
    Copy-Item $stopScriptSource (Join-Path $destination '_stop.ps1') -Force
    Copy-Item (Join-Path $root 'scripts\verify-stop.mjs') (Get-StopHelper $destination) -Force
    Copy-Item (Join-Path $root 'scripts\instance-lock.mjs') (Join-Path $appBase 'scripts\instance-lock.mjs') -Force
    Copy-Item (Join-Path $root 'apps\backend\dist\runtime\process-guard.js') (Get-GuardModule $destination) -Force
    Copy-Item (Join-Path $root 'apps\backend\dist\runtime\posix-process.js') (Join-Path $appBase 'apps\backend\dist\runtime\posix-process.js') -Force
    Copy-Item (Join-Path $root 'apps\backend\dist\core\logger.js') (Join-Path $appBase 'apps\backend\dist\core\logger.js') -Force
    # process-guard imports safe-store, which in turn imports persist-timing.
    # Keep the isolated fixture's dependency graph complete so the native
    # stop test exercises the same code as the built backend.
    Copy-Item (Join-Path $root 'apps\backend\dist\core\safe-store.js') (Join-Path $appBase 'apps\backend\dist\core\safe-store.js') -Force
    Copy-Item (Join-Path $root 'apps\backend\dist\core\persist-timing.js') (Join-Path $appBase 'apps\backend\dist\core\persist-timing.js') -Force
    Copy-Item (Join-Path $root 'apps\backend\dist\config\paths.js') (Join-Path $appBase 'apps\backend\dist\config\paths.js') -Force
    Set-Content -LiteralPath (Get-BackendEntry $destination) -Value $probeSource -Encoding UTF8
    if ($script:packageTemplate) {
        New-Item -ItemType Directory -Force -Path (Join-Path $destination 'runtime\node') | Out-Null
        Copy-Item $nodeExe (Join-Path $destination 'runtime\node\node.exe') -Force
    }
}

function Start-Probe($layout, $name, $mode = 'graceful', $existingApp = '', [switch]$expectYield) {
    $app = if ($existingApp) { $existingApp } else { Join-Path $dataRoot ($name + ' ' + [guid]::NewGuid().ToString('N').Substring(0, 6)) }
    New-Item -ItemType Directory -Force -Path $app | Out-Null
    $entry = Get-BackendEntry $layout
    $arguments = '"' + $entry + '" "' + $app + '" "' + $mode + '"'
    $p = Start-Process -FilePath $nodeExe -ArgumentList $arguments -WorkingDirectory ([Management.Automation.WildcardPattern]::Escape($layout)) `
        -RedirectStandardOutput (Join-Path $app 'out.txt') -RedirectStandardError (Join-Path $app 'err.txt') `
        -PassThru -WindowStyle Hidden
    $script:processes.Add($p) | Out-Null
    if ($expectYield) {
        if (-not $p.WaitForExit(15000)) { throw ('让位探针未及时退出 pid=' + $p.Id) }
        return [pscustomobject]@{ Process = $p; App = $app; Info = $null; Layout = $layout }
    }
    $deadline = (Get-Date).AddSeconds(20)
    $info = $null
    while ((Get-Date) -lt $deadline) {
        $p.Refresh()
        if ($p.HasExited) {
            $err = Get-Content (Join-Path $app 'err.txt') -Raw -ErrorAction SilentlyContinue
            throw ('探针提前退出 pid=' + $p.Id + ': ' + $err)
        }
        $infoFile = Join-Path $app 'probe-info.json'
        if (Test-Path $infoFile) {
            try { $info = Get-Content $infoFile -Raw | ConvertFrom-Json } catch { $info = $null }
            if ($info -and [int]$info.pid -eq $p.Id -and [int]$info.port -gt 1024) { break }
        }
        Start-Sleep -Milliseconds 100
    }
    if (-not $info) { throw ('探针 20 秒未就绪 pid=' + $p.Id) }
    return [pscustomobject]@{ Process = $p; App = $app; Info = $info; Layout = $layout }
}

function Start-WatchdogDouble($layout, $app, $note = '') {
    $appBase = Get-ProgramAppRoot $layout
    $entry = Join-Path $appBase 'scripts\watchdog-double.mjs'
    $supervisorEntry = Join-Path $appBase 'scripts\supervisor.mjs'
    $source = @'
import fs from 'node:fs';
const app = process.argv[2];
const timer = setInterval(() => {
  if (fs.existsSync(app + '/backend.stop')) {
    clearInterval(timer);
    fs.appendFileSync(app + '/events.ndjson', JSON.stringify({ event: 'flag', at: Date.now() }) + '\n');
    fs.writeFileSync(app + '/watchdog-exited', '1');
    process.exit(0);
  }
}, 10);
'@
    Set-Content -Path $entry -Value $source -Encoding UTF8
    Set-Content -Path $supervisorEntry -Value ('// 仅作看护命令行身份，不执行真实 supervisor。' + $note) -Encoding UTF8
    $arguments = '"' + $entry + '" "' + $app + '" "' + $supervisorEntry + '"'
    $p = Start-Process -FilePath (Get-LayoutNode $layout) -ArgumentList $arguments -WorkingDirectory $layout `
        -RedirectStandardOutput (Join-Path $app 'watchdog-out.txt') -RedirectStandardError (Join-Path $app 'watchdog-err.txt') `
        -PassThru -WindowStyle Hidden
    $script:processes.Add($p) | Out-Null
    Start-Sleep -Milliseconds 300
    $p.Refresh()
    if ($p.HasExited) { throw '看护替身提前退出' }
    return $p
}

function Start-ProxyDouble($layout, $name) {
    $app = Join-Path $dataRoot ($name + ' ' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    New-Item -ItemType Directory -Force -Path $app | Out-Null
    $entry = Join-Path $layout 'owlagent-https-proxy.js'
    $source = @'
import fs from 'node:fs';
import http from 'node:http';
const app = process.argv[2];
const server = http.createServer((req, res) => { fs.appendFileSync(app + '/hits', req.url + '\n'); res.writeHead(200); res.end('proxy-double'); });
server.listen(0, '127.0.0.1', () => {
  const info = { pid: process.pid, port: server.address().port };
  fs.writeFileSync(app + '/proxy-info.json', JSON.stringify(info));
});
'@
    Set-Content -Path $entry -Value $source -Encoding UTF8
    $arguments = '"' + $entry + '" "' + $app + '"'
    $p = Start-Process -FilePath (Get-LayoutNode $layout) -ArgumentList $arguments -WorkingDirectory $layout `
        -RedirectStandardOutput (Join-Path $app 'out.txt') -RedirectStandardError (Join-Path $app 'err.txt') `
        -PassThru -WindowStyle Hidden
    $script:processes.Add($p) | Out-Null
    $deadline = (Get-Date).AddSeconds(20)
    $info = $null
    while ((Get-Date) -lt $deadline) {
        $p.Refresh()
        if ($p.HasExited) { throw ('代理替身提前退出 pid=' + $p.Id) }
        $infoFile = Join-Path $app 'proxy-info.json'
        if (Test-Path $infoFile) {
            try { $info = Get-Content $infoFile -Raw | ConvertFrom-Json } catch { $info = $null }
            if ($info -and [int]$info.pid -eq $p.Id -and [int]$info.port -gt 1024) { break }
        }
        Start-Sleep -Milliseconds 100
    }
    if (-not $info) { throw ('代理替身 20 秒未就绪 pid=' + $p.Id) }
    return [pscustomobject]@{ Process = $p; App = $app; Info = $info; Layout = $layout }
}

# 真实看护程序。$entrySource 换掉后端入口，用来造「一启动就退出」。
function Start-RealSupervisor($layout, $name, $entrySource = '', [int]$configuredPort = 0) {
    $app = Join-Path $dataRoot ($name + ' ' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    New-Item -ItemType Directory -Force -Path $app | Out-Null
    $scripts = Join-Path (Get-ProgramAppRoot $layout) 'scripts'
    foreach ($file in @('supervisor.mjs', 'supervisor-policy.mjs', 'supervisor-forensics.mjs', 'instance-lock.mjs')) {
        Copy-Item (Join-Path $root ('scripts\' + $file)) (Join-Path $scripts $file) -Force
    }
    if ($entrySource) { Set-Content -Path (Get-BackendEntry $layout) -Value $entrySource -Encoding UTF8 }
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    if (-not $configuredPort) { $configuredPort = $port }
    $vars = @{ OWLAGENT_APP_DATA = $app; OWLAGENT_PORT = [string]$configuredPort; OWL_PROBE_PORT = [string]$port; OWLAGENT_SUP_DETACHED = '1'; OWLAGENT_WER_DUMPS = '0' }
    $old = @{}
    foreach ($key in $vars.Keys) { $old[$key] = [Environment]::GetEnvironmentVariable($key, 'Process'); [Environment]::SetEnvironmentVariable($key, $vars[$key], 'Process') }
    try {
        $p = Start-Process -FilePath $nodeExe -ArgumentList ('"' + (Join-Path $scripts 'supervisor.mjs') + '"') -WorkingDirectory $layout `
            -RedirectStandardOutput (Join-Path $app 'sup-out.txt') -RedirectStandardError (Join-Path $app 'sup-err.txt') -PassThru -WindowStyle Hidden
    } finally {
        foreach ($key in $vars.Keys) { [Environment]::SetEnvironmentVariable($key, $old[$key], 'Process') }
    }
    $script:processes.Add($p) | Out-Null
    # 换了入口的等到看护排上重拉，没换的等到后端就绪。
    $ready = if ($entrySource) { Join-Path $app 'logs\supervisor.log' } else { Join-Path $app 'probe-info.json' }
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        if ((Test-Path $ready) -and (-not $entrySource -or (Select-String -LiteralPath $ready -Pattern 'respawn in' -SimpleMatch -Quiet))) {
            return [pscustomobject]@{ Process = $p; App = $app; Port = $port }
        }
        Start-Sleep -Milliseconds 100
    }
    throw ('看护 20 秒未就绪 pid=' + $p.Id)
}

function Invoke-DirectVerify($layout, $app) {
    $helper = Get-StopHelper $layout
    $entry = Get-BackendEntry $layout
    $output = @(& $nodeExe $helper $app $entry 2>&1)
    $code = $LASTEXITCODE
    $result = $null
    try { $result = ($output -join "`n").Trim() | ConvertFrom-Json } catch { }
    return [pscustomobject]@{ Code = $code; Result = $result }
}

function Invoke-ControlledStop($layout, $app, $port, $nodeOverride = '', [string[]]$stopArgs = @()) {
    $names = 'OWLAGENT_APP_DATA', 'OWLAGENT_PORT', 'OWLAGENT_NODE'
    $old = @{}
    foreach ($name in $names) { $old[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
    $oldPreference = $ErrorActionPreference
    try {
        $env:OWLAGENT_APP_DATA = $app
        $env:OWLAGENT_PORT = [string]$port
        if ($nodeOverride) { $env:OWLAGENT_NODE = $nodeOverride }
        else { [Environment]::SetEnvironmentVariable('OWLAGENT_NODE', $null, 'Process') }
        $ErrorActionPreference = 'Continue'
        $output = @(& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $layout '_stop.ps1') @stopArgs 2>&1)
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldPreference
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $old[$name], 'Process') }
    }
    $externalAlive = $true
    if ($script:external) {
        $script:external.Refresh()
        $externalAlive = -not $script:external.HasExited
    }
    return [pscustomobject]@{ Code = $code; Output = $output; ExternalAlive = $externalAlive }
}

function Invoke-GracefulScenario($layout, $name, $existingProbe = $null) {
    $probe = if ($existingProbe) { $existingProbe } else { Start-Probe $layout $name 'graceful' }
    $direct = Invoke-DirectVerify $layout $probe.App
    $stop = Invoke-ControlledStop $layout $probe.App $probe.Info.port
    if ($stop.Code -eq 0) { [void]$probe.Process.WaitForExit(8000) }
    $probe.Process.Refresh()
    $alive = -not $probe.Process.HasExited
    $helperOk = $direct.Code -eq 0 -and $direct.Result -and $direct.Result.ok -eq $true -and [int]$direct.Result.pid -eq $probe.Process.Id
    $success = $helperOk -and $stop.Code -eq 0 -and -not $alive -and (Test-Path (Join-Path $probe.App 'graceful-stopped')) -and $stop.ExternalAlive
    return [pscustomobject]@{
        Success = $success; StopCode = $stop.Code; TargetAlive = $alive; HelperOk = $helperOk
        ExternalAlive = $stop.ExternalAlive; Output = $stop.Output; Probe = $probe
    }
}

function Invoke-RefusedScenario($name, $expectedReason, $mutation) {
    $probe = Start-Probe $fixtureRoot $name 'no-http-static'
    & $mutation $probe | Out-Null
    $direct = Invoke-DirectVerify $fixtureRoot $probe.App
    $stop = Invoke-ControlledStop $fixtureRoot $probe.App $probe.Info.port
    $probe.Process.Refresh()
    $reasonOk = $direct.Code -ne 0 -and $direct.Result -and ([string]$direct.Result.reason -match $expectedReason)
    Check $name ($reasonOk -and $stop.Code -ne 0 -and -not $probe.Process.HasExited -and $stop.ExternalAlive) ('reason=' + [string]$direct.Result.reason + "`n" + ($stop.Output -join "`n"))
}

function Get-EventNames($app) {
    $file = Join-Path $app 'events.ndjson'
    if (-not (Test-Path -LiteralPath $file)) { return @() }
    return @(Get-Content -LiteralPath $file -Encoding UTF8 | ForEach-Object { ($_ | ConvertFrom-Json).event })
}

$tmp = Join-Path $env:TEMP ('OwlAgent 原生停止 ' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$fixtureRoot = Join-Path $tmp '程序 副本'
$dataRoot = Join-Path $tmp '运行 数据'
New-Item -ItemType Directory -Force -Path $fixtureRoot | Out-Null
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source

try {
    foreach ($required in @('apps\backend\dist\runtime\process-guard.js', 'apps\backend\dist\runtime\posix-process.js', 'apps\backend\dist\core\logger.js', 'apps\backend\dist\config\paths.js', 'scripts\verify-stop.mjs', '_stop.ps1')) {
        if (-not (Test-Path (Join-Path $root $required))) { throw ('缺少验收输入：' + $required + '（先构建后端）') }
    }
    New-ProductLayout $fixtureRoot

    # 与产品无关的外部 Node 对照：全程不得被任何停止/拒停场景碰到。
    $externalEntry = Join-Path $tmp '外部 进程.mjs'
    Set-Content -Path $externalEntry -Encoding UTF8 -Value "import fs from 'node:fs'; fs.writeFileSync(process.argv[2] + '/ready', String(process.pid)); setInterval(() => {}, 1 << 30);"
    $externalApp = Join-Path $dataRoot '外部 对照'
    New-Item -ItemType Directory -Force -Path $externalApp | Out-Null
    $script:external = Start-Process -FilePath $nodeExe -ArgumentList ('"' + $externalEntry + '" "' + $externalApp + '"') `
        -WorkingDirectory $tmp -RedirectStandardOutput (Join-Path $externalApp 'out.txt') `
        -RedirectStandardError (Join-Path $externalApp 'err.txt') -PassThru -WindowStyle Hidden
    $script:processes.Add($script:external) | Out-Null
    $externalDeadline = (Get-Date).AddSeconds(10)
    while (-not (Test-Path (Join-Path $externalApp 'ready')) -and (Get-Date) -lt $externalDeadline) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path (Join-Path $externalApp 'ready'))) { throw '外部 Node 对照未就绪' }
    Check '中文/空格路径下真实外部 Node 对照已启动' (-not $script:external.HasExited)

    if ($script:packageTemplate) {
        $normalProbe = Start-Probe $fixtureRoot '正常 优雅停止'
        $watchdog = Start-WatchdogDouble $fixtureRoot $normalProbe.App
        $normal = Invoke-GracefulScenario $fixtureRoot '正常 优雅停止' $normalProbe
    } else {
        $normal = Invoke-GracefulScenario $fixtureRoot '正常 优雅停止'
    }
    Check 'verifyStopTarget 真调用 + _stop.ps1 真调用 + 令牌优雅退出' $normal.Success ($normal.Output -join "`n")
    if ($script:packageTemplate) {
        [void]$watchdog.WaitForExit(5000)
        $watchdog.Refresh()
        $events = @(Get-EventNames $normal.Probe.App)
        $shutdownIndex = [Array]::IndexOf($events, 'shutdown')
        $flagIndex = [Array]::IndexOf($events, 'flag')
        Check '模板 有看护时先优雅收尾，再落旗标并让看护退出' ($normal.Success -and $shutdownIndex -ge 0 -and $flagIndex -gt $shutdownIndex -and (Test-Path (Join-Path $normal.Probe.App 'backend.stop')) -and $watchdog.HasExited -and (Test-Path (Join-Path $normal.Probe.App 'watchdog-exited'))) ('events=' + ($events -join ','))
    }

    # 正常停止会删掉档案。没有档案也没有进程时，再停一次仍应成功。
    $again = Invoke-ControlledStop $fixtureRoot $normal.Probe.App $normal.Probe.Info.port
    Check '正常退出删除档案后再次停止仍然成功' ($again.Code -eq 0 -and ($again.Output -join [Environment]::NewLine) -match '已经停止' -and $again.ExternalAlive) ($again.Output -join [Environment]::NewLine)

    if (-not $script:packageTemplate) {
        # 目录名带方括号时，启动薄壳、受控停止和引擎记录都必须使用原路径。
        $markedRoot = Join-Path $tmp '程序 [版本]'
        New-ProductLayout $markedRoot
        foreach ($file in @('_start.ps1', '双击看首屏.cmd', 'scripts\launcher-state.mjs')) {
            Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $markedRoot $file)
        }
        $markedProbe = Start-Probe $markedRoot '启动路径'
        $savedApp, $savedPort, $preference = $env:OWLAGENT_APP_DATA, $env:OWLAGENT_PORT, $ErrorActionPreference
        try {
            $env:OWLAGENT_APP_DATA = $markedProbe.App
            $env:OWLAGENT_PORT = [string]$markedProbe.Info.port
            $ErrorActionPreference = 'Continue'
            $launch = @(& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $markedRoot '_start.ps1') -DryRun 2>&1)
            $launched = $LASTEXITCODE -eq 0 -and ($launch -match '^LAUNCH-JUDGE=STARTING$')
        } finally {
            $ErrorActionPreference = $preference
            $env:OWLAGENT_APP_DATA, $env:OWLAGENT_PORT = $savedApp, $savedPort
        }
        Check '程序目录含方括号时能识别原进程' $launched ($launch -join [Environment]::NewLine)
        $markedStop = Invoke-GracefulScenario $markedRoot '启动路径' $markedProbe
        Check '程序目录含方括号时能验证身份并正常停止' $markedStop.Success ($markedStop.Output -join [Environment]::NewLine)

        # 两份记录都不含进程号，用时间值区分。若误用通配符，邻居的文件就会被覆盖。
        $markedApp = Join-Path $dataRoot '数据 [本机]'
        $sibling = Join-Path $dataRoot '数据 本'
        foreach ($folder in @($markedApp, $sibling)) { [void][IO.Directory]::CreateDirectory($folder) }
        $targetFile = Join-Path $markedApp 'engine-pids.json'
        $siblingFile = Join-Path $sibling 'engine-pids.json'
        [IO.File]::WriteAllText($targetFile, '{"pids":[],"at":99}')
        $sentinel = '{"pids":[],"at":77}'
        [IO.File]::WriteAllText($siblingFile, $sentinel)
        $dataStop = Invoke-ControlledStop $fixtureRoot $markedApp $normal.Probe.Info.port
        $cleared = ([IO.File]::ReadAllText($targetFile) | ConvertFrom-Json).at -eq 0
        Check '只清理指定数据目录的引擎记录，不改相邻目录' ($dataStop.Code -eq 0 -and $dataStop.ExternalAlive -and $cleared -and [IO.File]::ReadAllText($siblingFile) -ceq $sentinel) ($dataStop.Output -join [Environment]::NewLine)
    }

    # 普通双击保留提示。后台调用时，即使 timeout 不能读取控制台，也要把停止脚本的结果交回调用方。
    $shellDir = Join-Path $tmp '停止 [入口]'
    [void][IO.Directory]::CreateDirectory($shellDir)
    $shellFile = Join-Path $shellDir 'stop.cmd'
    if ($script:packageTemplate) {
        $builder = [IO.File]::ReadAllText((Join-Path $root '发行工具\_build-package.ps1'))
        $body = [regex]::Match($builder, '(?s)\$stopCmd = @"\r?\n(.*?)\r?\n"@')
        if (-not $body.Success) { throw '没有找到打包时写入的停止命令' }
        [IO.File]::WriteAllText($shellFile, $body.Groups[1].Value + [Environment]::NewLine, [Text.Encoding]::ASCII)
    } else {
        [IO.File]::Copy((Join-Path $root '停止.cmd'), $shellFile)
    }
    $driver = Join-Path $shellDir 'caller.cmd'
    [IO.File]::WriteAllLines($driver, [string[]]@('@echo off', 'call "%~dp0stop.cmd" <nul 2>nul', 'echo RETURN=%errorlevel%'), [Text.Encoding]::ASCII)
    foreach ($status in @(0, 7)) {
        [IO.File]::WriteAllText((Join-Path $shellDir '_stop.ps1'), "exit $status", [Text.Encoding]::ASCII)
        $reply = @(& $env:ComSpec /d /c $driver 2>&1)
        Check ("停止命令在无控制台输入时交回原状态码 $status") ($reply -contains "RETURN=$status") ($reply -join [Environment]::NewLine)
    }

    # 单实例锁：第二个同数据根探针必须让位，第一个仍由真实 _stop.ps1 停掉。
    $first = Start-Probe $fixtureRoot '单实例 第一'
    $second = Start-Probe $fixtureRoot '单实例 第二' 'graceful' $first.App -expectYield
    $first.Process.Refresh()
    Check '多进程重复 acquire 让位且原实例存活' ($second.Process.HasExited -and (Test-Path (Join-Path $first.App 'yielded')) -and -not $first.Process.HasExited) ('exited=' + $second.Process.HasExited + ' yielded=' + (Test-Path (Join-Path $first.App 'yielded')) + ' firstAlive=' + (-not $first.Process.HasExited))
    $stopFirst = Invoke-ControlledStop $fixtureRoot $first.App $first.Info.port
    [void]$first.Process.WaitForExit(8000)
    $first.Process.Refresh()
    Check '单实例原进程仍可由受控停止正常退出' ($stopFirst.Code -eq 0 -and $first.Process.HasExited -and $stopFirst.ExternalAlive) ($stopFirst.Output -join "`n")

    # 多进程只停档案指定者，另一个同入口产品探针和外部 Node 都必须存活。
    $multiA = Start-Probe $fixtureRoot '多进程 A'
    $multiB = Start-Probe $fixtureRoot '多进程 B'
    $stopA = Invoke-ControlledStop $fixtureRoot $multiA.App $multiA.Info.port
    [void]$multiA.Process.WaitForExit(8000)
    $multiA.Process.Refresh(); $multiB.Process.Refresh()
    Check '多进程只停目标，其他产品进程和外部进程存活' ($stopA.Code -eq 0 -and $multiA.Process.HasExited -and -not $multiB.Process.HasExited -and $stopA.ExternalAlive)
    $stopB = Invoke-ControlledStop $fixtureRoot $multiB.App $multiB.Info.port
    [void]$multiB.Process.WaitForExit(8000)
    $multiB.Process.Refresh()
    Check '多进程第二目标仍可独立优雅停止' ($stopB.Code -eq 0 -and $multiB.Process.HasExited -and $stopB.ExternalAlive)

    Invoke-RefusedScenario 'guard 缺失：非零且目标存活' 'no-guard-file' { param($probe) Remove-Item (Join-Path $probe.App 'backend-guard.json') -Force }
    Invoke-RefusedScenario 'guard 损坏：非零且目标存活' 'no-guard-file' { param($probe) Set-Content -Path (Join-Path $probe.App 'backend-guard.json') -Value '{broken' -Encoding UTF8 }
    Invoke-RefusedScenario '创建时间不符（PID 复用反例）：非零且目标存活' 'process-start-mismatch' {
        param($probe)
        $file = Join-Path $probe.App 'backend-guard.json'
        $rec = Get-Content $file -Raw | ConvertFrom-Json
        $rec.processCreatedAt = [double]$rec.processCreatedAt + 60000
        $rec | ConvertTo-Json | Set-Content -Path $file -Encoding UTF8
    }

    # 停止脚本拿到一个已经不用的端口，后台换了端口且档案丢失。只看端口就会把活进程当成已停止。
    $lostRoot = Join-Path $tmp '档案和端口均丢失'
    New-ProductLayout $lostRoot
    $lost = Start-Probe $lostRoot '无档案 非默认端口' 'no-http-static'
    Remove-Item -LiteralPath (Join-Path $lost.App 'backend-guard.json') -Force
    $wrongPort = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $wrongPort.Start()
    $oldPort = $wrongPort.LocalEndpoint.Port
    $wrongPort.Stop()
    $lostStop = Invoke-ControlledStop $lostRoot $lost.App $oldPort
    $lost.Process.Refresh()
    Check '运行档案缺失且端口已变时不能误报已停止' ($lostStop.Code -ne 0 -and -not $lost.Process.HasExited -and -not (Test-Path -LiteralPath (Join-Path $lost.App 'backend.stop')) -and $lostStop.ExternalAlive) ($lostStop.Output -join [Environment]::NewLine)

    # 同一 Node 外部进程：basename 冒充先被完整映像拒绝；补全真实映像/时间后仍被入口拒绝。
    $externalCim = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $script:external.Id) -ErrorAction Stop
    $createdMs = [DateTimeOffset]::new(([datetime]$externalCim.CreationDate).ToUniversalTime()).ToUnixTimeMilliseconds()
    $spoofApp = Join-Path $dataRoot '伪造 外部目标'
    New-Item -ItemType Directory -Force -Path $spoofApp | Out-Null
    $spoofFile = Join-Path $spoofApp 'backend-guard.json'
    $spoof = [pscustomobject]@{
        pid = $script:external.Id; token = 'aaaaaaaaaaaaaaaaaaaaaaaa'; image = 'node.exe'
        startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); heartbeatAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        entry = (Join-Path $fixtureRoot 'apps\backend\dist\index.js'); processCreatedAt = $createdMs
    }
    $spoof | ConvertTo-Json | Set-Content -Path $spoofFile -Encoding UTF8
    $basenameCheck = Invoke-DirectVerify $fixtureRoot $spoofApp
    Check 'basename node.exe 不能冒充目标真实完整映像' ($basenameCheck.Code -ne 0 -and $basenameCheck.Result -and ([string]$basenameCheck.Result.reason -match 'image-mismatch')) ('reason=' + [string]$basenameCheck.Result.reason)
    $spoof.image = [string]$externalCim.ExecutablePath
    $spoof | ConvertTo-Json | Set-Content -Path $spoofFile -Encoding UTF8
    $entryCheck = Invoke-DirectVerify $fixtureRoot $spoofApp
    Check '相同 Node 完整映像也不能冒充其他入口进程' ($entryCheck.Code -ne 0 -and $entryCheck.Result -and ([string]$entryCheck.Result.reason -match 'entry-mismatch')) ('reason=' + [string]$entryCheck.Result.reason)
    $stopSpoof = Invoke-ControlledStop $fixtureRoot $spoofApp $normal.Probe.Info.port
    $script:external.Refresh()
    Check '没停成时不留下停止旗标' (-not (Test-Path (Join-Path $spoofApp 'backend.stop'))) ($stopSpoof.Output -join "`n")
    Check '_stop.ps1 拒验后不按端口杀，外部 Node 仍活' ($stopSpoof.Code -ne 0 -and -not $script:external.HasExited -and $stopSpoof.ExternalAlive) ($stopSpoof.Output -join "`n")

    $missingHelperRoot = Join-Path $tmp '缺 helper 副本'
    New-ProductLayout $missingHelperRoot
    $missingHelperProbe = Start-Probe $missingHelperRoot '缺 helper' 'no-http-static'
    Remove-Item (Get-StopHelper $missingHelperRoot) -Force
    $missingHelperStop = Invoke-ControlledStop $missingHelperRoot $missingHelperProbe.App $missingHelperProbe.Info.port
    $missingHelperProbe.Process.Refresh()
    Check 'helper 缺失：非零且目标存活' ($missingHelperStop.Code -ne 0 -and -not $missingHelperProbe.Process.HasExited -and $missingHelperStop.ExternalAlive)

    $missingDistRoot = Join-Path $tmp '缺 dist 副本'
    New-ProductLayout $missingDistRoot
    $missingDistProbe = Start-Probe $missingDistRoot '缺 dist' 'no-http-static'
    Remove-Item (Get-GuardModule $missingDistRoot) -Force
    $missingDistStop = Invoke-ControlledStop $missingDistRoot $missingDistProbe.App $missingDistProbe.Info.port
    $missingDistProbe.Process.Refresh()
    Check 'dist 缺失：非零且目标存活' ($missingDistStop.Code -ne 0 -and -not $missingDistProbe.Process.HasExited -and $missingDistStop.ExternalAlive)

    $missingNodeProbe = Start-Probe $fixtureRoot '缺 Node' 'no-http-static'
    $missingNodeStop = Invoke-ControlledStop $fixtureRoot $missingNodeProbe.App $missingNodeProbe.Info.port (Join-Path $tmp '不存在\node.exe')
    $missingNodeProbe.Process.Refresh()
    Check 'Node 缺失：非零且目标存活' ($missingNodeStop.Code -ne 0 -and -not $missingNodeProbe.Process.HasExited -and $missingNodeStop.ExternalAlive)

    $refusing = Start-Probe $fixtureRoot '后台明确拒绝' 'refuse'
    $denied = Invoke-ControlledStop $fixtureRoot $refusing.App $refusing.Info.port
    $refusing.Process.Refresh()
    Check '后台明确拒绝时不转强停也不留下停止旗标' ($denied.Code -ne 0 -and (Test-Path -LiteralPath (Join-Path $refusing.App 'refused')) -and -not $refusing.Process.HasExited -and -not (Test-Path -LiteralPath (Join-Path $refusing.App 'backend.stop')) -and $denied.ExternalAlive) ($denied.Output -join [Environment]::NewLine)

    # 优雅端点不可用时仍能强停，但必须再次通过产品核验。
    $forced = Start-Probe $fixtureRoot '强停 正向' 'no-http'
    $forcedStop = Invoke-ControlledStop $fixtureRoot $forced.App $forced.Info.port
    [void]$forced.Process.WaitForExit(8000)
    $forced.Process.Refresh()
    Check '优雅端点不可用时，重新核验后强停正常可用' ($forcedStop.Code -eq 0 -and $forced.Process.HasExited -and -not (Test-Path (Join-Path $forced.App 'graceful-stopped')) -and $forcedStop.ExternalAlive) ($forcedStop.Output -join "`n")

    # 端口在启动脚本里改过、停止脚本不知道：原来的端口上是别的程序，请求和令牌都不能发给它。
    $moved = Start-Probe $fixtureRoot '改过端口'
    $squatter = Start-ProxyDouble $tmp '占着原端口的程序'
    $movedStop = Invoke-ControlledStop $fixtureRoot $moved.App $squatter.Info.port
    [void]$moved.Process.WaitForExit(8000)
    $moved.Process.Refresh(); $squatter.Process.Refresh()
    Check '端口对不上时仍按进程找到后端优雅停止，不碰占着原端口的程序' ($movedStop.Code -eq 0 -and $moved.Process.HasExited -and (Test-Path (Join-Path $moved.App 'graceful-stopped')) -and -not $squatter.Process.HasExited -and -not (Test-Path (Join-Path $squatter.App 'hits')) -and $movedStop.ExternalAlive) ($movedStop.Output -join "`n")

    # 只落停止标记时，看护也得查实际监听端口，绝不能把令牌交给占着旧端口的程序。
    $oldPortRoot = Join-Path $tmp '看护收到旧端口'
    New-ProductLayout $oldPortRoot
    $shifted = Start-RealSupervisor $oldPortRoot '看护的端口变更' '' $squatter.Info.port
    [IO.File]::WriteAllText((Join-Path $shifted.App 'backend.stop'), 'stop')
    $ended = $shifted.Process.WaitForExit(30000)
    $squatter.Process.Refresh()
    $shiftedOk = $ended -and (Test-Path -LiteralPath (Join-Path $shifted.App 'graceful-stopped')) -and -not $squatter.Process.HasExited -and -not (Test-Path -LiteralPath (Join-Path $squatter.App 'hits'))
    Check '看护按后端进程找到新端口，不向旧端口发送请求' $shiftedOk
    if (-not $ended) { [void](Invoke-ControlledStop $oldPortRoot $shifted.App $shifted.Port) }

    # 后端一启动就以 70 退出，看护一直在重拉：没有守卫档案可核对，也必须停得下来。
    $crashRoot = Join-Path $tmp '起不来 副本'
    New-ProductLayout $crashRoot
    $crash = Start-RealSupervisor $crashRoot '起不来' 'process.exit(70);'
    $crashStop = Invoke-ControlledStop $crashRoot $crash.App $crash.Port
    [void]$crash.Process.WaitForExit(3000)
    $crash.Process.Refresh()
    Check '后端反复起不来时也能停下看护' ($crashStop.Code -eq 0 -and $crash.Process.HasExited -and -not (Test-Path (Join-Path $crash.App 'supervisor.lock')) -and (Test-Path (Join-Path $crash.App 'backend.stop')) -and $crashStop.ExternalAlive) ($crashStop.Output -join "`n")

    if (-not $script:packageTemplate) {
        # 两份源码共用一份数据：核对不过的不动手，对方的看护见到旗标自己停了，就得说停了。
        $otherRoot = Join-Path $tmp '另一份 源码'
        New-ProductLayout $otherRoot
        $other = Start-RealSupervisor $otherRoot '另一份'
        # 前面的拒停用例故意保留了同入口的活进程，不能和这里两份共用数据的源码混在一起。
        $requestRoot = Join-Path $tmp '发起停止的源码'
        New-ProductLayout $requestRoot
        # 确定性复现慢机器上的竞态。保留 helper 的真实返回值，在它打印结果后等另一份看护自行退出，
        # 再让停止脚本取回这次（已过时的）核对结果。不接触产品文件，也不模拟停止。
        Add-Content -LiteralPath (Get-StopHelper $requestRoot) -Encoding UTF8 -Value @'

import fs from 'node:fs';
const lock = path.join(process.argv[2], 'supervisor.lock');
const timeout = Date.now() + 15000;
while (process.exitCode === 2 && fs.existsSync(lock) && Date.now() < timeout) {
  await new Promise(done => setTimeout(done, 100));
}
'@
        $otherStop = Invoke-ControlledStop $requestRoot $other.App $other.Port
        [void]$other.Process.WaitForExit(3000)
        $other.Process.Refresh()
        Check '另一份源码的看护自己停下后，如实报已停止' ($otherStop.Code -eq 0 -and $other.Process.HasExited -and (Test-Path (Join-Path $other.App 'graceful-stopped')) -and (Test-Path (Join-Path $other.App 'backend.stop')) -and $otherStop.ExternalAlive) ($otherStop.Output -join "`n")
    }

    # 旧格式没有 entry/cwd/processCreatedAt：helper 用本副本预期入口和 startedAt 兼容核验，优雅能力不削弱。
    # 新版探针每隔 10 秒会把档案补回新字段。在慢机器上核验到一半就换了档案，
    # 没有测到旧格式。固定这份测试档案，仍用真实的进程、入口、令牌和 HTTP 收尾。
    $legacy = Start-Probe $fixtureRoot '旧格式 守卫' 'graceful-static'
    $legacyFile = Join-Path $legacy.App 'backend-guard.json'
    $legacyRec = Get-Content $legacyFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $legacyRec.PSObject.Properties.Remove('entry')
    $legacyRec.PSObject.Properties.Remove('cwd')
    $legacyRec.PSObject.Properties.Remove('processCreatedAt')
    $legacyRec | ConvertTo-Json | Set-Content -Path $legacyFile -Encoding UTF8
    $legacyDirect = Invoke-DirectVerify $fixtureRoot $legacy.App
    $storedLegacy = Get-Content -LiteralPath $legacyFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $stillLegacy = ($null -eq $storedLegacy.entry -and $null -eq $storedLegacy.cwd -and $null -eq $storedLegacy.processCreatedAt)
    $legacyStop = Invoke-ControlledStop $fixtureRoot $legacy.App $legacy.Info.port
    [void]$legacy.Process.WaitForExit(8000)
    $legacy.Process.Refresh()
    Check '旧格式守卫仍可核验并优雅停止' ($stillLegacy -and $legacyDirect.Code -eq 0 -and $legacyDirect.Result.ok -and $legacyStop.Code -eq 0 -and $legacy.Process.HasExited -and (Test-Path (Join-Path $legacy.App 'graceful-stopped')) -and $legacyStop.ExternalAlive) ($legacyStop.Output -join "`n")

    # 仅准备“PID 已死”状态时使用测试拥有的 Process 对象；实际幂等结论仍由 helper + _stop.ps1 给出。
    $dead = Start-Probe $fixtureRoot '已停止 PID' 'no-http-static'
    Stop-Process -Id $dead.Process.Id -Force -ErrorAction Stop
    [void]$dead.Process.WaitForExit(8000)
    $deadStop = Invoke-ControlledStop $fixtureRoot $dead.App $dead.Info.port
    Check 'PID 已死是明确幂等停止，不误报新停止' ($deadStop.Code -eq 0 -and ($deadStop.Output -join "`n") -match '已经停止' -and $deadStop.ExternalAlive) ($deadStop.Output -join "`n")

    $helperRoot = Join-Path $tmp 'helper 诊断输出 副本'
    New-ProductLayout $helperRoot
    $helperApp = Join-Path $dataRoot 'helper 诊断输出'
    New-Item -ItemType Directory -Force -Path $helperApp | Out-Null
    $helperSource = @'
const reason = process.env.OWL_TEST_STOP_REASON || 'pid-not-alive';
process.stdout.write(JSON.stringify({ ok: false, reason }));
process.stderr.write('synthetic diagnostic only; not JSON\n');
process.exitCode = reason === 'pid-not-alive' ? 0 : 2;
'@
    Set-Content -Path (Get-StopHelper $helperRoot) -Value $helperSource -Encoding UTF8
    $oldStopReason = $env:OWL_TEST_STOP_REASON
    try {
        $env:OWL_TEST_STOP_REASON = 'pid-not-alive'
        $diagnosticDeadStop = Invoke-ControlledStop $helperRoot ($helperApp + '\') 65534
        Check 'helper 诊断 stderr 不污染已停止判定' ($diagnosticDeadStop.Code -eq 0 -and ($diagnosticDeadStop.Output -join "`n") -notmatch 'helper-output-invalid' -and $diagnosticDeadStop.ExternalAlive) ($diagnosticDeadStop.Output -join "`n")
        $env:OWL_TEST_STOP_REASON = 'image-query-failed'
        $diagnosticRefusedStop = Invoke-ControlledStop $helperRoot $helperApp 65534
        Check 'helper 诊断 stderr 不掩盖真实拒停原因' ($diagnosticRefusedStop.Code -ne 0 -and ($diagnosticRefusedStop.Output -join "`n") -match 'image-query-failed' -and ($diagnosticRefusedStop.Output -join "`n") -notmatch 'helper-output-invalid' -and $diagnosticRefusedStop.ExternalAlive) ($diagnosticRefusedStop.Output -join "`n")
    } finally {
        [Environment]::SetEnvironmentVariable('OWL_TEST_STOP_REASON', $oldStopReason, 'Process')
    }

    if ($script:packageTemplate) {
        # 现在的看护见到旗标会等后端写完：请求一发出就落旗标，等的时候关掉窗口也不会被重新拉起来。
        $busyProbe = Start-Probe $fixtureRoot '模板 有任务' 'busy'
        $busyWatchdog = Start-WatchdogDouble $fixtureRoot $busyProbe.App 'notifyGracefulStop'
        $busyStop = Invoke-ControlledStop $fixtureRoot $busyProbe.App $busyProbe.Info.port
        [void]$busyProbe.Process.WaitForExit(8000); [void]$busyWatchdog.WaitForExit(5000)
        $busyProbe.Process.Refresh()
        $busyDetails = @(
            '退出码=' + $busyStop.Code + '，后端退出=' + $busyProbe.Process.HasExited + '，外部进程还在=' + $busyStop.ExternalAlive
            '收尾时已见停止旗标=' + (Test-Path -LiteralPath (Join-Path $busyProbe.App 'flag-before-exit'))
            if (Test-Path -LiteralPath (Join-Path $busyProbe.App 'events.ndjson')) { Get-Content -Encoding UTF8 -LiteralPath (Join-Path $busyProbe.App 'events.ndjson') }
            $busyStop.Output
        )
        Check '模板 有任务时等它做完，等的时候旗标已经落下' ($busyStop.Code -eq 0 -and $busyProbe.Process.HasExited -and (Test-Path (Join-Path $busyProbe.App 'flag-before-exit')) -and ($busyStop.Output -join "`n") -match '1 个任务' -and $busyStop.ExternalAlive) ($busyDetails -join "`n")

        $quietProbe = Start-Probe $fixtureRoot '模板 Quiet'
        $quietStop = Invoke-ControlledStop $fixtureRoot $quietProbe.App $quietProbe.Info.port '' @('-Quiet')
        [void]$quietProbe.Process.WaitForExit(8000)
        $quietProbe.Process.Refresh()
        Check '模板 -Quiet 静默成功但仍落旗标' ($quietStop.Code -eq 0 -and $quietProbe.Process.HasExited -and ($quietStop.Output -join "`n").Trim().Length -eq 0 -and (Test-Path (Join-Path $quietProbe.App 'backend.stop')) -and $quietStop.ExternalAlive) ($quietStop.Output -join "`n")

        $noFlagProbe = Start-Probe $fixtureRoot '模板 NoFlag'
        $noFlagStop = Invoke-ControlledStop $fixtureRoot $noFlagProbe.App $noFlagProbe.Info.port '' @('-NoFlag')
        [void]$noFlagProbe.Process.WaitForExit(8000)
        $noFlagProbe.Process.Refresh()
        Check '模板 -NoFlag 正常停止且绝不落旗标' ($noFlagStop.Code -eq 0 -and $noFlagProbe.Process.HasExited -and -not (Test-Path (Join-Path $noFlagProbe.App 'backend.stop')) -and $noFlagStop.ExternalAlive) ($noFlagStop.Output -join "`n")

        $legacyOrderProbe = Start-Probe $fixtureRoot '模板 老代理顺序'
        $legacyOrderProxy = Start-ProxyDouble $fixtureRoot '模板 老布局代理'
        $legacyOrderStop = Invoke-ControlledStop $fixtureRoot $legacyOrderProbe.App $legacyOrderProbe.Info.port
        [void]$legacyOrderProbe.Process.WaitForExit(8000)
        $legacyOrderProbe.Process.Refresh(); $legacyOrderProxy.Process.Refresh()
        $legacyEvents = @(Get-EventNames $legacyOrderProbe.App)
        $legacyShutdown = [Array]::IndexOf($legacyEvents, 'shutdown')
        $legacyFlag = [Array]::IndexOf($legacyEvents, 'flag')
        Check '模板 老代理无看护布局保留先旗标顺序' ($legacyOrderStop.Code -eq 0 -and $legacyOrderProbe.Process.HasExited -and $legacyFlag -ge 0 -and $legacyShutdown -gt $legacyFlag -and -not $legacyOrderProxy.Process.HasExited -and $legacyOrderStop.ExternalAlive) ('events=' + ($legacyEvents -join ','))

        $extraOwnedProbe = Start-Probe $fixtureRoot '模板 ExtraPorts 合法'
        $extraOwnedProxy = Start-ProxyDouble $fixtureRoot '模板 ExtraPorts 合法代理'
        $extraOwnedStop = Invoke-ControlledStop $fixtureRoot $extraOwnedProbe.App $extraOwnedProbe.Info.port '' @('-ExtraPorts', [string]$extraOwnedProxy.Info.port)
        [void]$extraOwnedProbe.Process.WaitForExit(8000); [void]$extraOwnedProxy.Process.WaitForExit(8000)
        $extraOwnedProbe.Process.Refresh(); $extraOwnedProxy.Process.Refresh()
        Check '模板 -ExtraPorts 只停已核验包内代理' ($extraOwnedStop.Code -eq 0 -and $extraOwnedProbe.Process.HasExited -and $extraOwnedProxy.Process.HasExited -and $extraOwnedStop.ExternalAlive) ($extraOwnedStop.Output -join "`n")

        $extraForeignProbe = Start-Probe $fixtureRoot '模板 ExtraPorts 外部'
        $extraForeignListener = Start-ProxyDouble $tmp '模板 ExtraPorts 外部监听'
        $extraForeignStop = Invoke-ControlledStop $fixtureRoot $extraForeignProbe.App $extraForeignProbe.Info.port '' @('-ExtraPorts', [string]$extraForeignListener.Info.port)
        [void]$extraForeignProbe.Process.WaitForExit(8000)
        $extraForeignProbe.Process.Refresh(); $extraForeignListener.Process.Refresh()
        Check '模板 -ExtraPorts 外部监听者不动且结果非零' ($extraForeignStop.Code -ne 0 -and $extraForeignProbe.Process.HasExited -and -not $extraForeignListener.Process.HasExited -and $extraForeignStop.ExternalAlive) ($extraForeignStop.Output -join "`n")
    }

    # 必败变异只在临时副本：同一个正常场景函数必须返回失败，且 _stop.ps1 非零、目标存活。
    $mutationRoot = Join-Path $tmp '必败 变异副本'
    New-ProductLayout $mutationRoot
    $mutationFile = Get-GuardModule $mutationRoot
    $mutationSource = Get-Content $mutationFile -Raw -Encoding UTF8
    $needle = 'verifyStopTarget() {'
    if (-not $mutationSource.Contains($needle)) { throw '必败探针找不到 verifyStopTarget 注入点' }
    $mutatedSource = $mutationSource.Replace($needle, $needle + " return { ok: false, reason: 'mutation-probe' };")
    [IO.File]::WriteAllText($mutationFile, $mutatedSource, [Text.UTF8Encoding]::new($false))
    & $nodeExe --check $mutationFile
    if ($LASTEXITCODE -ne 0) { throw '必败探针注入产生了无效 JavaScript' }
    $mutation = Invoke-GracefulScenario $mutationRoot '必败 探针'
    Check '产品 verifyStopTarget 必败时，同一验收场景变红且目标存活' (-not $mutation.Success -and -not $mutation.HelperOk -and $mutation.StopCode -ne 0 -and $mutation.TargetAlive -and $mutation.ExternalAlive) ($mutation.Output -join "`n")

    # 10/10 是十组不同行为：直接取上面真实场景的结果，不重复跑同一条来凑数。
    $behaviorGroups = @(
        [pscustomobject]@{ Name = '中文/空格与 verifyStopTarget 优雅停止'; Checks = @('中文/空格路径下真实外部 Node 对照已启动', 'verifyStopTarget 真调用 + _stop.ps1 真调用 + 令牌优雅退出') },
        [pscustomobject]@{ Name = '单实例让位与原实例可停'; Checks = @('多进程重复 acquire 让位且原实例存活', '单实例原进程仍可由受控停止正常退出') },
        [pscustomobject]@{ Name = '多进程选择性停止'; Checks = @('多进程只停目标，其他产品进程和外部进程存活', '多进程第二目标仍可独立优雅停止') },
        [pscustomobject]@{ Name = 'guard 缺失与损坏失败闭合'; Checks = @('guard 缺失：非零且目标存活', 'guard 损坏：非零且目标存活', '运行档案缺失且端口已变时不能误报已停止', '正常退出删除档案后再次停止仍然成功') },
        [pscustomobject]@{ Name = 'PID 创建时间与复用防护'; Checks = @('创建时间不符（PID 复用反例）：非零且目标存活') },
        [pscustomobject]@{ Name = '真实完整映像与入口防伪'; Checks = @('basename node.exe 不能冒充目标真实完整映像', '相同 Node 完整映像也不能冒充其他入口进程') },
        [pscustomobject]@{ Name = '拒验后无端口杀且外部存活'; Checks = @('_stop.ps1 拒验后不按端口杀，外部 Node 仍活') },
        [pscustomobject]@{ Name = 'helper/Node/dist 缺失失败闭合'; Checks = @('helper 缺失：非零且目标存活', 'dist 缺失：非零且目标存活', 'Node 缺失：非零且目标存活') },
        [pscustomobject]@{ Name = '强停、旧格式与已死幂等能力保留'; Checks = @('优雅端点不可用时，重新核验后强停正常可用', '旧格式守卫仍可核验并优雅停止', 'PID 已死是明确幂等停止，不误报新停止') },
        [pscustomobject]@{ Name = '必败变异使同一场景变红'; Checks = @('产品 verifyStopTarget 必败时，同一验收场景变红且目标存活') }
    )
    $behaviorGroups[6].Checks += @('没停成时不留下停止旗标', '后台明确拒绝时不转强停也不留下停止旗标', '端口对不上时仍按进程找到后端优雅停止，不碰占着原端口的程序', '看护按后端进程找到新端口，不向旧端口发送请求')
    $behaviorGroups[8].Checks += @('helper 诊断 stderr 不污染已停止判定', 'helper 诊断 stderr 不掩盖真实拒停原因', '后端反复起不来时也能停下看护')
    if (-not $script:packageTemplate) { $behaviorGroups[2].Checks += '另一份源码的看护自己停下后，如实报已停止' }
    if ($script:packageTemplate) {
        $behaviorGroups[0].Checks += @('模板 有看护时先优雅收尾，再落旗标并让看护退出', '模板 有任务时等它做完，等的时候旗标已经落下')
        $behaviorGroups[6].Checks += '模板 -ExtraPorts 外部监听者不动且结果非零'
        $behaviorGroups[8].Checks += @('模板 -Quiet 静默成功但仍落旗标', '模板 -NoFlag 正常停止且绝不落旗标', '模板 老代理无看护布局保留先旗标顺序', '模板 -ExtraPorts 只停已核验包内代理')
    }
    $behaviorPassed = 0
    foreach ($behavior in $behaviorGroups) {
        $ok = $true
        foreach ($checkName in $behavior.Checks) {
            if (-not $script:checkResults.ContainsKey($checkName) -or -not $script:checkResults[$checkName]) { $ok = $false }
        }
        if ($ok) { $behaviorPassed++ }
        $status = if ($ok) { 'PASS' } else { 'FAIL' }
        Write-Output ('[BEHAVIOR ' + $status + '] ' + $behavior.Name)
    }
    Write-Output ('controlled-stop-chain: ' + $behaviorPassed + '/10')
    Check '隔离受控停止链 10/10（十组不同行为）' ($behaviorGroups.Count -eq 10 -and $behaviorPassed -eq 10)
} catch {
    Check '原生验收执行异常' $false $_.Exception.ToString()
} finally {
    foreach ($p in $script:processes) {
        try {
            $p.Refresh()
            if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
        } catch { }
    }
    if (-not $env:O04_KEEP) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    else { Write-Output ('O04_KEEP 验收目录：' + $tmp) }
}
Write-Output ('windows-native: pass=' + $pass + ' fail=' + $fail)
if ($fail -gt 0) { exit 1 } else { exit 0 }
