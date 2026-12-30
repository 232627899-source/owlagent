# RWR-O04 · 受控停止：backend-guard.json + 真实 image / 启动入口 / 创建时间 / token 逐项核验。
# 只停核验通过的本产品 PID；守卫或 helper 不可用时失败闭合，绝不按端口杀未知进程。
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
try { [System.Net.WebRequest]::DefaultWebProxy = $null } catch { } # 发给本机的请求和令牌不经过系统代理
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$app = $env:OWLAGENT_APP_DATA
if (-not $app) {
    $app = Join-Path $env:USERPROFILE '.owlagent\app'
    $base = if ($env:OWLAGENT_HOME) { $env:OWLAGENT_HOME } else { $root }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'app\scripts\supervisor.mjs') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $base 'portable.flag') -PathType Leaf)) {
        $portableApp = Join-Path $base 'data\app'
        if ((Test-Path -LiteralPath (Join-Path $app 'users.json') -PathType Leaf) -and
            -not (Test-Path -LiteralPath (Join-Path $portableApp 'users.json') -PathType Leaf)) {
            [Console]::Error.WriteLine('没能停止。用户目录已有账号，便携目录还没有。请在启动时设置 OWLAGENT_APP_DATA 的同一 PowerShell 窗口运行 .\停止.cmd。没有改动数据或结束进程。')
            exit 1
        }
        $app = $portableApp
    }
}
$flagFile = Join-Path $app 'backend.stop'
$lockFile = Join-Path $app 'supervisor.lock'
# 优先取指定端口。只读安装里启动页写不进时，监督器的锁里也会记一份。
$port = $env:OWLAGENT_PORT
if (-not $port) {
    try {
        $watch = [IO.File]::ReadAllText($lockFile) | ConvertFrom-Json
        $age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [double]$watch.heartbeatAt
        if ($age -ge 0 -and $age -lt 90000 -and [int]$watch.port -ge 1 -and [int]$watch.port -le 65535) { $port = [string]$watch.port }
    } catch { }
}
if (-not $port) { try { if ([IO.File]::ReadAllText((Join-Path $root 'launch-port.js')) -match '__owlPort=(\d{1,5})\b') { $port = $Matches[1] } } catch { } }
if (-not $port) { $port = '8787' }
$env:OWLAGENT_PORT = $port

$packagedRoot = Join-Path $root 'app'
$programRoot = if (Test-Path -LiteralPath (Join-Path $packagedRoot 'apps\backend') -PathType Container) { $packagedRoot } else { $root }
$helper = Join-Path $programRoot 'scripts\verify-stop.mjs'
$guardModule = Join-Path $programRoot 'apps\backend\dist\runtime\process-guard.js'
$backendEntry = Join-Path $programRoot 'apps\backend\dist\index.js'

function Stop-Failure([string]$message) {
    [Console]::Error.WriteLine('没能停止：' + $message)
    exit 1
}

$nodeExe = ''
if ($env:OWLAGENT_NODE) {
    $nodeExe = $env:OWLAGENT_NODE
} else {
    $bundledNode = Join-Path $root 'runtime\node\node.exe'
    $programNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path -LiteralPath $bundledNode -PathType Leaf) { $nodeExe = $bundledNode }
    elseif (Test-Path -LiteralPath $programNode -PathType Leaf) { $nodeExe = $programNode }
    else {
        $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($nodeCommand) { $nodeExe = $nodeCommand.Source }
    }
}
if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { Stop-Failure '找不到 Node.js，没有结束任何程序。' }
if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { Stop-Failure ('程序文件不完整，没有结束任何程序。缺少 ' + $helper) }
if (-not (Test-Path -LiteralPath $guardModule -PathType Leaf) -or -not (Test-Path -LiteralPath $backendEntry -PathType Leaf)) {
    Stop-Failure '后端还没有编译，没有结束任何程序。请先运行 npm run build。'
}
$portNumber = 0
if (-not [int]::TryParse($port, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) {
    Stop-Failure ('端口号无效：' + $port + '。没有结束任何程序。')
}

$script:nodeExe = $nodeExe
$script:helper = $helper
$script:app = $app
$script:backendEntry = $backendEntry

function ConvertTo-NativeArgument([string]$value) {
    if ($value.Contains('"')) { throw 'Native argument contains a quote.' }
    return '"' + ($value -replace '\\+$', '$&$&') + '"'
}

function Invoke-GuardVerification {
    # 临时目录名可能含有方括号。直接读取子进程的输出，不把守卫回执写到临时文件。
    $helperProcess = [Diagnostics.Process]::new()
    $started = $false
    try {
        $options = $helperProcess.StartInfo
        $options.FileName = $script:nodeExe
        $options.Arguments = @((ConvertTo-NativeArgument $script:helper), (ConvertTo-NativeArgument $script:app), (ConvertTo-NativeArgument $script:backendEntry)) -join ' '
        $options.UseShellExecute = $false
        $options.CreateNoWindow = $true
        $options.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
        $options.RedirectStandardOutput = $true
        $options.RedirectStandardError = $true
        $options.StandardOutputEncoding = [Text.Encoding]::UTF8
        # 身份查询本身最多12秒。启动、运行和收完两条管道合计最多等40秒。
        $limit = 40000
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $started = $helperProcess.Start()
        if (-not $started) { throw 'Guard helper did not start.' }
        $stdout = $helperProcess.StandardOutput.ReadToEndAsync()
        $stderr = $helperProcess.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $exited = $helperProcess.WaitForExit([int][math]::Max(0L, $limit - $watch.ElapsedMilliseconds))
        $remaining = [int][math]::Max(0L, $limit - $watch.ElapsedMilliseconds)
        if (-not $exited -or -not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), $remaining)) {
            return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-timeout（核验进程超过40秒未完成）'; Result = $null }
        }
        $output = $stdout.GetAwaiter().GetResult()
        $code = $helperProcess.ExitCode
    } catch {
        return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-invocation-failed'; Result = $null }
    } finally {
        # 只回收本次创建的核验子进程。未核验成功时绝不按端口或档案里的进程号结束程序。
        if ($started) {
            try {
                if (-not $helperProcess.HasExited) {
                    $helperProcess.Kill()
                    [void]$helperProcess.WaitForExit(1000)
                }
            } catch { }
        }
        $helperProcess.Dispose()
    }
    try { $v = $output.Trim() | ConvertFrom-Json } catch {
        return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-output-invalid'; Result = $null }
    }
    if ($null -eq $v -or $null -eq $v.ok -or [string]::IsNullOrEmpty([string]$v.reason) -and $v.ok -ne $true) {
        return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-contract-invalid'; Result = $null }
    }
    if ($v.ok -eq $true) {
        $pidNumber = 0.0
        $validPid = [double]::TryParse([string]$v.pid, [ref]$pidNumber) -and $pidNumber -gt 0 -and $pidNumber -le 2147483647 -and [math]::Floor($pidNumber) -eq $pidNumber
        $validToken = [regex]::IsMatch([string]$v.token, '^[0-9a-f]{24}$')
        $createdNumber = 0.0
        $validCreated = [double]::TryParse([string]$v.processCreatedAt, [ref]$createdNumber) -and $createdNumber -gt 0
        if ($code -ne 0 -or -not $validPid -or -not $validToken -or -not $validCreated) {
            return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-contract-invalid'; Result = $null }
        }
        return [pscustomobject]@{ Ok = $true; AlreadyStopped = $false; Reason = ''; Result = $v }
    }
    if ([string]$v.reason -eq 'pid-not-alive' -and $code -eq 0) {
        return [pscustomobject]@{ Ok = $false; AlreadyStopped = $true; Reason = 'pid-not-alive'; Result = $v }
    }
    if ($code -eq 0) {
        return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = 'helper-contract-invalid'; Result = $null }
    }
    return [pscustomobject]@{ Ok = $false; AlreadyStopped = $false; Reason = [string]$v.reason; Result = $v }
}

function Test-TargetAlive([int]$targetPid) {
    try {
        $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $targetPid) -ErrorAction Stop
        return ($null -ne $p)
    } catch {
        Stop-Failure ('查不到进程 ' + $targetPid + ' 的状态，没有再做别的。')
    }
}

# 关停只走本机，禁止重定向。直接读取小段 JSON 回执，避免旧版 PowerShell 的网页解析阻塞收尾。
function Request-LocalShutdown([int]$listenPort, [string]$guardToken, [string]$payload) {
    $req = [Net.HttpWebRequest]::CreateHttp('http://127.0.0.1:' + $listenPort + '/api/chat/system/shutdown')
    $req.Method = 'POST'
    $req.Proxy = $null
    $req.AllowAutoRedirect = $false
    $req.Timeout = 10000
    $req.ReadWriteTimeout = 10000
    # 不等 100 Continue，后端会在应答后立即准备退出。
    $req.ServicePoint.Expect100Continue = $false
    $req.ContentType = 'application/json'
    $req.Headers['X-Guard-Token'] = $guardToken
    $buf = [Text.Encoding]::UTF8.GetBytes($payload)
    $req.ContentLength = $buf.Length
    $stream = $req.GetRequestStream()
    try { $stream.Write($buf, 0, $buf.Length) } finally { $stream.Dispose() }
    try { $response = $req.GetResponse() } catch {
        $errorResponse = $_.Exception.GetBaseException().Response
        if (-not $errorResponse) { throw }
        $status = [int]$errorResponse.StatusCode
        $errorResponse.Dispose()
        if ($status -in 401, 403) { return $null }
        throw
    }
    try {
        if ([int]$response.StatusCode -ne 200) { return $null }
        $reader = [IO.StreamReader]::new($response.GetResponseStream(), [Text.Encoding]::UTF8)
        try { $result = $reader.ReadToEnd() | ConvertFrom-Json } catch { return $null } finally { $reader.Dispose() }
        if ($result.ok -isnot [bool] -or -not $result.ok) { return $null }
        return $result
    } finally { $response.Dispose() }
}

# 进程自己在听的端口，已知的那个排最前。端口改过时这里不一定知道，所以认进程不认端口：
# 关停请求才送得到，令牌也不会交给占着同一个端口的别的程序。
function Get-OwnPorts([int]$pidNum) {
    # 只向确认属于目标进程的 IPv4 回环地址发令牌。查询失败、端口换人或归属不明时不猜端口。
    $lines = @(& (Join-Path $env:SystemRoot 'System32\netstat.exe') -ano -p TCP)
    if ($LASTEXITCODE -ne 0) { throw '没能核对本机监听端口，请稍后重试。' }
    $listeners = @{}
    foreach ($line in $lines) {
        if ($line -match '^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$') {
            $num = [int]$Matches[1]
            $owner = [int]$Matches[2]
            if ($listeners.ContainsKey($num) -and $listeners[$num] -ne $owner) { $owner = 0 }
            $listeners[$num] = $owner
        }
    }
    $own = @($listeners.Keys | Where-Object { $listeners[$_] -eq $pidNum })
    return @($own | Where-Object { $_ -eq $portNumber }) + @($own | Where-Object { $_ -ne $portNumber })
}

# 看护还在不在。锁读不懂、进程查不清时都按「在」算：多等一会儿不要紧，不能说错。
function Test-SupervisorAlive {
    if (-not (Test-Path -LiteralPath $lockFile)) { return $false }
    try {
        $lockPid = [int]([IO.File]::ReadAllText($lockFile) | ConvertFrom-Json).pid
        $p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $lockPid) -ErrorAction Stop
        return [bool]($p -and (-not $p.CommandLine -or ([string]$p.CommandLine) -match 'supervisor\.mjs'))
    } catch { return $true }
}

# 核对不过的进程一个都不碰。看护认得自己起的后端，见到旗标会请它写完再退，这里只等。
function Wait-SupervisorGone {
    $limit = (Get-Date).AddSeconds(620)
    $end = (Get-Date).AddSeconds(30)
    $told = $false
    Write-Host '正在等看护程序自己停下……'
    while ((Test-SupervisorAlive) -and (Get-Date) -lt $end -and (Get-Date) -lt $limit) {
        $busy = 0
        try {
            $backendPid = [int]([IO.File]::ReadAllText((Join-Path $app 'backend-guard.json')) | ConvertFrom-Json).pid
            foreach ($own in @(Get-OwnPorts $backendPid)) {
                try { $busy = [int](Invoke-RestMethod -Uri ('http://127.0.0.1:' + $own + '/api/health') -TimeoutSec 3).busy; break } catch { }
            }
        } catch { }
        if ($busy -gt 0) {
            $end = (Get-Date).AddSeconds(30)
            if (-not $told) { Write-Host ('有 ' + $busy + ' 个任务还没做完，等它们告一段落就停，最多等 10 分钟。') }
            $told = $true
        }
        Start-Sleep -Seconds 1
    }
    return -not (Test-SupervisorAlive)
}

# 没有档案可以核对时，看后端是不是真的不在了。占着端口的 node 说不清是谁的，也当成还在。
function Test-BackendGone {
    if (Test-Path -LiteralPath (Join-Path $app 'backend-guard.json')) { return $false }
    if (Test-SupervisorAlive) { return $false }
    $onPort = @(netstat -ano | ForEach-Object { if ($_ -match ('^\s*TCP\s+\S+:' + $portNumber + '\s+\S+\s+LISTENING\s+(\d+)\s*$')) { [int]$Matches[1] } })
    if ($LASTEXITCODE -ne 0) { throw 'netstat failed' }
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)) {
        if (([string]$p.CommandLine).Replace('/', '\').ToLower().Contains($backendEntry.Replace('/', '\').ToLower())) { return $false }
        if ($onPort -contains [int]$p.ProcessId) { return $false }
    }
    return $true
}

# 优雅关停会先移除运行档案，进程和看护锁可能晚几秒才消失。这里只观察，不能据此强停。
function Wait-BackendExit([int]$originalPid) {
    $guardFile = Join-Path $app 'backend-guard.json'
    $end = (Get-Date).AddSeconds(15)
    do {
        if (Test-Path -LiteralPath $guardFile) { return $false }
        if (-not (Test-Path -LiteralPath $lockFile) -and -not (Test-TargetAlive $originalPid)) {
            if (-not (Test-BackendGone)) { return $false }
            # 查询进程表和监听者也有耗时，再防一次重启或进程号复用。
            return (-not (Test-Path -LiteralPath $guardFile) -and -not (Test-Path -LiteralPath $lockFile) -and -not (Test-TargetAlive $originalPid))
        }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $end)
    return $false
}

# 只撤销本次新建的停止标记。已有标记保留原内容和时间，包括另一条停止命令刚写的。
$script:createdStopFlag = $false
function New-StopFlag([string]$value) {
    if ([IO.File]::Exists($flagFile)) { return }
    try { $stream = [IO.File]::Open($flagFile, 'CreateNew', 'Write', 'Read') } catch [IO.IOException] {
        if ([IO.File]::Exists($flagFile)) { return }
        throw
    }
    $script:createdStopFlag = $true
    try {
        try {
            $bytes = [Text.Encoding]::ASCII.GetBytes($value)
            $stream.Write($bytes, 0, $bytes.Length)
        } finally { $stream.Dispose() }
    } catch {
        Undo-StopFlag
        throw
    }
}
function Undo-StopFlag {
    if ($script:createdStopFlag) {
        try { [IO.File]::Delete($flagFile) } catch {
            Stop-Failure ('没能收回停止标记，请检查文件权限。' + $_.Exception.Message)
        }
        $script:createdStopFlag = $false
    }
}

# 先通知监督器别再自动重启；旗标必须先于任何进程终止。
$hadSupervisor = Test-Path -LiteralPath $lockFile
New-Item -ItemType Directory -Force -Path $app | Out-Null
New-StopFlag ("stop" + [Environment]::NewLine)

$verified = Invoke-GuardVerification
$backendStopped = $false
if (-not $verified.Ok -and -not $verified.AlreadyStopped) {
    $why = $verified.Reason
    # 看护可能在首次核验开始后、结果送达前自行退出，锁和档案随之消失。
    # 只把复核用于判断是否已经停止，不能把第一次被拒的目标换成后来新启动的进程。
    if (($hadSupervisor -or (Test-SupervisorAlive)) -and (Wait-SupervisorGone)) {
        $fresh = Invoke-GuardVerification
        if ($fresh.AlreadyStopped -or $fresh.Reason -eq 'no-guard-file') { $verified = $fresh }
    }
    if ($verified.Reason -eq 'no-guard-file' -and (Test-BackendGone)) { $verified.AlreadyStopped = $true }
    if (-not $verified.Ok -and -not $verified.AlreadyStopped) {
        # 没停成就收回自己写的旗标，否则看护过几秒照样会停掉后端，开机自启也不再管它。
        Undo-StopFlag
        Stop-Failure ('后台进程的身份没有核对通过（' + $why + '），没有结束任何程序。它可能还在运行。')
    }
}
if ($verified.AlreadyStopped) {
    Write-Output '后台已经停止。'
    $backendStopped = $true
}

if ($verified.Ok) {
    $g = $verified.Result
    $targetPid = [int]$g.pid

    # 先走既有优雅关停：等待作业、冲刷会话、排空并关闭服务；失败才进入重新核验后的强杀。
    $waitSec = 10
    $graceful = $false
    $refused = '后台没有在听端口'
    $body = '{"mode":"graceful","waitMs":600000}'
    try {
        $ownPorts = @(Get-OwnPorts ([int]$g.pid))
    } catch {
        Undo-StopFlag
        Stop-Failure ('没能核对后台监听端口，没有发送停止请求。' + $_.Exception.Message)
    }
    foreach ($own in $ownPorts) {
        try {
            $info = Request-LocalShutdown $own $g.token $body
            if (-not $info) {
                Undo-StopFlag
                Stop-Failure '后台没有确认关停，已取消直接结束进程。请稍后重试。'
            }
            $graceful = $true
            if ($info.running -gt 0 -and $info.waitMs -gt 0) {
                $waitSec = [int]([math]::Ceiling($info.waitMs / 1000)) + 10
                Write-Output ('有 ' + $info.running + ' 个任务还没做完，等它们告一段落就停，最多等 ' + [math]::Max(1, [math]::Round($waitSec / 60)) + ' 分钟。')
            }
            break
        } catch { $refused = $_.Exception.Message }
    }
    if (-not $graceful) { Write-Warning ('后台没有接受停止请求，改为直接结束它：' + $refused) }

    if ($graceful) {
        $deadline = (Get-Date).AddSeconds($waitSec)
        while ((Get-Date) -lt $deadline -and (Test-TargetAlive $targetPid)) {
            Start-Sleep -Milliseconds 250
        }
    }

    if (-not (Test-TargetAlive $targetPid)) {
        Write-Output ('OwlAgent 已停止（进程号 ' + $targetPid + '）。')
        $backendStopped = $true
    } else {
        # 等待期间可能退出并发生 PID 复用：强杀前必须重查真实身份，并保证还是同一令牌。
        $again = Invoke-GuardVerification
        if (-not $again.Ok) {
            if (-not $graceful -or $again.Reason -ne 'no-guard-file' -or -not (Wait-BackendExit $targetPid)) {
                Stop-Failure ('动手前重新核对没有通过（' + $again.Reason + '），没有结束后台。请再试一次。')
            }
        } else {
            if ([int]$again.Result.pid -ne $targetPid -or [string]$again.Result.token -ne [string]$g.token) {
                Stop-Failure '后台进程中途换了一个，没有动它。请再试一次。'
            }
            $targetProcess = $null
            try {
                $targetProcess = Get-Process -Id $targetPid -ErrorAction Stop
                $actualStartMs = [DateTimeOffset]::new($targetProcess.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
            } catch {
                Stop-Failure ('打不开后台进程（进程号 ' + $targetPid + '）：' + $_.Exception.Message)
            }
            if ([math]::Abs($actualStartMs - [double]$again.Result.processCreatedAt) -gt 5000) {
                Stop-Failure '后台进程在核对之后换了一个，没有动它。请再试一次。'
            }
            # 用已核对创建时间的 Process 对象终止，不在最后一步重新按 PID 解析（防复用竞态）。
            try { Stop-Process -InputObject $targetProcess -Force -ErrorAction Stop } catch {
                Stop-Failure ('后台进程结束不了（进程号 ' + $targetPid + '）：' + $_.Exception.Message)
            }
            if (-not ($targetProcess.WaitForExit(10000))) {
                Stop-Failure ('后台进程还没有退出（进程号 ' + $targetPid + '）。请过一会儿再试。')
            }
        }
        Write-Output ('OwlAgent 已停止（进程号 ' + $targetPid + '）。')
        $backendStopped = $true
    }
}

# 后端确认停止后，仍按既有记录回收引擎子进程；只认 python + owlagent_engine 的真实 CIM 身份。
$engineFailed = $false
if ($backendStopped) {
    $pidsFile = Join-Path $app 'engine-pids.json'
    if (Test-Path -LiteralPath $pidsFile -PathType Leaf) {
        try {
            $rec = Get-Content -LiteralPath $pidsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($epid in @($rec.pids)) {
                $ep = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$epid) -ErrorAction Stop
                if ($ep -and $ep.Name -match 'python' -and $ep.CommandLine -match 'owlagent_engine') {
                    Write-Output ('正在清理遗留的引擎进程 ' + $epid)
                    & taskkill /T /F /PID $epid | Out-Null
                    if ($LASTEXITCODE -ne 0) { throw ('taskkill failed for engine pid=' + $epid) }
                }
            }
            Set-Content -LiteralPath $pidsFile -Value '{"pids":[],"at":0}' -Encoding ascii
        } catch {
            $engineFailed = $true
            Write-Warning ('遗留的引擎进程没有清理干净：' + $_.Exception.Message)
        }
    }
}
if ($engineFailed) { exit 1 }
exit 0
