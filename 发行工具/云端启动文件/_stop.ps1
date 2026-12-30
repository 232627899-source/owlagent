# _stop.ps1 —— OwlAgent 包内受控停止（桌面与云端共用模板）。
# verifyStopTarget 核验真实映像/入口/创建时间/令牌后才停后端；任何核验或 helper 故障都失败闭合。
# 先请后端优雅收尾。落旗标的时机看是谁在看护：现在的看护见到旗标会等后端写完，请求一发出就落；
# 旧看护和 HTTPS 代理见到旗标马上就走，等后端退出后再落；老代理无看护布局先落。
# -Quiet / -NoFlag / -ExtraPorts 合同保留。ExtraPorts 只发现监听者，终止前另验包内映像和明确入口。
param([switch]$Quiet, [switch]$NoFlag, [string]$ExtraPorts = "")
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = $PSScriptRoot.TrimEnd('\')
$appRoot = Join-Path $root 'app'
$appData = if ($env:OWLAGENT_APP_DATA) { $env:OWLAGENT_APP_DATA } else { Join-Path $root 'data\app' }
$flagFile = Join-Path $appData 'backend.stop'
$lockFile = Join-Path $appData 'supervisor.lock'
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
$helper = Join-Path $appRoot 'scripts\verify-stop.mjs'
$guardModule = Join-Path $appRoot 'apps\backend\dist\runtime\process-guard.js'
$backendEntry = Join-Path $appRoot 'apps\backend\dist\index.js'
$bundledNode = Join-Path $root 'runtime\node\node.exe'
try { [System.Net.WebRequest]::DefaultWebProxy = $null } catch { }

function Say([string]$message) { if (-not $Quiet) { Write-Host $message } }
function Stop-Failure([string]$message) {
    if (-not $Quiet) { [Console]::Error.WriteLine('   没能停止：' + $message) }
    exit 1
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

$script:flagged = $false
function Set-StopFlag {
    if ($NoFlag -or $script:flagged) { return }
    [void][IO.Directory]::CreateDirectory($appData)
    New-StopFlag 'stop'
    $script:flagged = $true
}
function Get-Proc([int]$pidNum) {
    return Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pidNum) -ErrorAction Stop
}
function Get-TimeMs($value) {
    return [DateTimeOffset]::new(([datetime]$value).ToUniversalTime()).ToUnixTimeMilliseconds()
}
function Test-SameProc([int]$pidNum, $createdMs) {
    $p = Get-Proc $pidNum
    if (-not $p) { return $false }
    if ($null -eq $createdMs -or [double]$createdMs -le 0) { return $false }
    return [math]::Abs((Get-TimeMs $p.CreationDate) - [double]$createdMs) -le 5000
}
function Get-Listeners([int]$portNum) {
    $lines = @(netstat -ano)
    if ($LASTEXITCODE -ne 0) { throw 'netstat failed' }
    return @($lines | Select-String (':' + $portNum + ' ') | Where-Object { $_ -match 'LISTENING' } | ForEach-Object {
        if ($_ -and $_.Line -match '\s(\d+)\s*$') { [int]$matches[1] }
    })
}
# 核对过的后端自己在听的端口，已知的那个排最前。端口改过时这里不一定知道，所以认进程不认端口：
# 关停请求才送得到，令牌也不会交给占着同一个端口的别的程序。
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
function Wait-PortFree([int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Listeners $port)) { return }
        Start-Sleep -Milliseconds 500
    }
}
function Normalize-InstallPath([string]$value) {
    return $value.Replace('/', '\').TrimEnd('\').ToLower()
}
function Test-Ours($proc) {
    if (-not $proc) { return $false }
    $cmd = [string]$proc.CommandLine
    return [bool]($cmd -and (Normalize-InstallPath $cmd).Contains((Normalize-InstallPath ($root + '\'))))
}
function Test-CommandEntry($proc, [string]$entry, [switch]$ProbeOnly) {
    $cmd = [string]$proc.CommandLine
    if (-not $cmd) { return $false }
    $expected = Normalize-InstallPath $entry
    $invalid = [IO.Path]::GetInvalidPathChars()
    foreach ($token in [regex]::Matches($cmd, '"[^"]*"|\S+')) {
        $raw = $token.Value
        if ($raw.Length -ge 2 -and $raw.StartsWith('"') -and $raw.EndsWith('"')) { $raw = $raw.Substring(1, $raw.Length - 2) }
        # 其他 Node 进程的参数可能含引号或管道符。Windows PowerShell 5.1 不能把它们当路径。
        if ($raw.IndexOfAny($invalid) -ge 0) {
            if ($ProbeOnly) { continue }  # 仍要检查后面的参数里有没有本安装的入口。
            return $false  # 核对附加端口时，无法确认入口就不停止。
        }
        if ([IO.Path]::IsPathRooted($raw) -and (Normalize-InstallPath $raw) -eq $expected) { return $true }
    }
    return $false
}
# 看护还在不在。锁读不懂、进程查不清时都按「在」算：多等一会儿不要紧，不能说错。
function Test-SupervisorAlive {
    if (-not (Test-Path -LiteralPath $lockFile)) { return $false }
    try {
        $p = Get-Proc ([int]([IO.File]::ReadAllText($lockFile) | ConvertFrom-Json).pid)
        return [bool]($p -and (-not $p.CommandLine -or ([string]$p.CommandLine) -match 'supervisor\.mjs'))
    } catch { return $true }
}
# 没有档案可以核对时，看本安装的后端是不是真的不在了。占着端口、又查不到命令行的 node 也当成还在。
function Test-BackendGone {
    if (Test-Path -LiteralPath (Join-Path $appData 'backend-guard.json')) { return $false }
    if (Test-SupervisorAlive) { return $false }
    $onPort = @(Get-Listeners $portNumber)
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)) {
        if (Test-CommandEntry $p $backendEntry -ProbeOnly) { return $false }
        if (-not $p.CommandLine -and $onPort -contains [int]$p.ProcessId) { return $false }
    }
    return $true
}

# 优雅关停会先移除运行档案，进程和看护锁可能晚几秒才消失。这里只观察，不能据此强停。
function Wait-BackendExit([int]$originalPid) {
    $guardFile = Join-Path $appData 'backend-guard.json'
    $end = (Get-Date).AddSeconds(15)
    do {
        if (Test-Path -LiteralPath $guardFile) { return $false }
        if (-not (Test-Path -LiteralPath $lockFile) -and -not (Get-Proc $originalPid)) {
            if (-not (Test-BackendGone)) { return $false }
            # 查询进程表和监听者也有耗时，再防一次重启或进程号复用。
            return (-not (Test-Path -LiteralPath $guardFile) -and -not (Test-Path -LiteralPath $lockFile) -and -not (Get-Proc $originalPid))
        }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $end)
    return $false
}

$nodeExe = ''
if ($env:OWLAGENT_NODE) { $nodeExe = $env:OWLAGENT_NODE }
elseif (Test-Path -LiteralPath $bundledNode) { $nodeExe = $bundledNode }
else {
    $programNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path $programNode) { $nodeExe = $programNode }
    else {
        $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($nodeCommand) { $nodeExe = $nodeCommand.Source }
    }
}
if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) { Stop-Failure '找不到 Node.js，没有结束任何程序。请用升级包补一遍程序文件，再试一次。' }
if (-not (Test-Path -LiteralPath $helper)) { Stop-Failure ('程序文件不完整，没有结束任何程序。请用升级包补一遍，再试一次。缺少 ' + $helper) }
if (-not (Test-Path -LiteralPath $guardModule) -or -not (Test-Path -LiteralPath $backendEntry)) {
    Stop-Failure '后台程序文件不完整，没有结束任何程序。请用升级包补一遍，再试一次。'
}
$portNumber = 0
if (-not [int]::TryParse($port, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) {
    Stop-Failure ('端口号无效：' + $port + '。没有结束任何程序。')
}
$extraPortList = @()
foreach ($part in ($ExtraPorts -split ',')) {
    if ([string]::IsNullOrWhiteSpace($part)) { continue }
    $extra = 0
    if (-not [int]::TryParse($part.Trim(), [ref]$extra) -or $extra -lt 1 -or $extra -gt 65535) {
        Stop-Failure ('附加端口无效：' + $part + '。没有结束任何程序。')
    }
    $extraPortList += $extra
}
$extraPortList = @($extraPortList | Select-Object -Unique)

$script:nodeExe = $nodeExe
$script:helper = $helper
$script:appData = $appData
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
        $options.Arguments = @((ConvertTo-NativeArgument $script:helper), (ConvertTo-NativeArgument $script:appData), (ConvertTo-NativeArgument $script:backendEntry)) -join ' '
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

function Stop-VerifiedProcess($verifiedResult) {
    $targetPid = [int]$verifiedResult.pid
    try {
        $target = Get-Process -Id $targetPid -ErrorAction Stop
        $actualStartMs = Get-TimeMs $target.StartTime
    } catch {
        Stop-Failure ('打不开后台进程（进程号 ' + $targetPid + '）：' + $_.Exception.Message)
    }
    if ([math]::Abs($actualStartMs - [double]$verifiedResult.processCreatedAt) -gt 5000) {
        Stop-Failure '后台进程在核对之后换了一个，没有动它。请再试一次。'
    }
    try { Stop-Process -InputObject $target -Force -ErrorAction Stop } catch {
        Stop-Failure ('后台进程结束不了（进程号 ' + $targetPid + '）：' + $_.Exception.Message)
    }
    if (-not ($target.WaitForExit(10000))) { Stop-Failure ('后台进程还没有退出（进程号 ' + $targetPid + '）。请过一会儿再试。') }
}

Say ''
Say '   正在停止 OwlAgent……'
$verified = Invoke-GuardVerification
$backendStopped = $false
if ($verified.Reason -eq 'no-guard-file') {
    if (-not $NoFlag -and (Test-SupervisorAlive)) {
        # 后端一启动就退出时没有档案可核对，看护却一直在重拉。先落旗标请看护停手，再回头核对。
        Say '   没查到后台的运行档案，先让看护程序停手，最多等 40 秒……'
        Set-StopFlag
        $deadline = (Get-Date).AddSeconds(40)
        while ((Get-Date) -lt $deadline -and (Test-SupervisorAlive)) { Start-Sleep -Milliseconds 500 }
        $verified = Invoke-GuardVerification
    }
    if ($verified.Reason -eq 'no-guard-file' -and (Test-BackendGone)) { $verified.AlreadyStopped = $true }
    if (-not $verified.Ok -and -not $verified.AlreadyStopped -and $script:createdStopFlag) {
        # 没停成就收回自己写的旗标，否则启动器会把还在运行的后台当成已经停了。
        Undo-StopFlag
        $script:flagged = $false
    }
}
if ($verified.AlreadyStopped) {
    Say '   后台已经停止。'
    $backendStopped = $true
} elseif (-not $verified.Ok) {
    $why = if ($verified.Reason -eq 'no-guard-file') { 'no-guard-file，找不到或读不了后台的运行档案' } else { $verified.Reason }
    Stop-Failure ('后台进程的身份没有核对通过（' + $why + '），没有结束任何程序。它可能还在运行，重启电脑就能停下。')
}

if ($verified.Ok) {
    $g = $verified.Result
    $gpid = [int]$g.pid
    $gcreated = [double]$g.processCreatedAt
    $graceful = $false

    # 只用于识别看护形态，不代替后端身份核验。
    $ourNodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object { Test-Ours $_ })
    $proxyUp = @($ourNodes | Where-Object { ([string]$_.CommandLine).ToLower().Contains('owlagent-https-proxy.js') }).Count -gt 0
    $supUp = @($ourNodes | Where-Object { ([string]$_.CommandLine).ToLower().Contains('supervisor.mjs') }).Count -gt 0
    if ($proxyUp -and -not $supUp) { Set-StopFlag }
    # 先认出能等待后端收尾的新看护。收到关停回执后就能立即写旗标，不再等文件扫描。
    $earlyFlag = $false
    if ($supUp -and -not $proxyUp -and -not $NoFlag) {
        try { $earlyFlag = [IO.File]::ReadAllText((Join-Path $appRoot 'scripts\supervisor.mjs')).Contains('notifyGracefulStop') } catch { }
    }

    $waitSec = 10
    $running = 0
    $body = '{"mode":"graceful","waitMs":600000}'
    try {
        $ownPorts = @(Get-OwnPorts ([int]$g.pid))
    } catch {
        Undo-StopFlag
        Stop-Failure ('没能核对后台监听端口，没有发送停止请求。' + $_.Exception.Message)
    }
    if ($ownPorts.Count) { $port = $ownPorts[0] }
    foreach ($own in $ownPorts) {
        try {
            $info = Request-LocalShutdown $own $g.token $body
            if (-not $info) {
                Undo-StopFlag
                Stop-Failure '后台没有确认关停，已取消直接结束进程。请稍后重试。'
            }
            $graceful = $true
            if ($earlyFlag) { try { Set-StopFlag } catch { } }
            if ($info.running -gt 0 -and $info.waitMs -gt 0) {
                $running = [int]$info.running
                $waitSec = [int]([math]::Ceiling($info.waitMs / 1000)) + 10
            }
        } catch { }
        if ($graceful) { break }
    }
    if ($graceful) {
        if ($running -gt 0) {
            Say ('   有 ' + $running + ' 个任务还没做完，等它们告一段落就停，最多等 ' + [math]::Max(1, [math]::Round($waitSec / 60)) + ' 分钟。')
            if ($supUp -and -not $script:flagged -and -not $NoFlag) { Say '   等的时候请不要关掉这个窗口，否则做完后它会重新启动。' }
        }
        $begin = Get-Date
        $deadline = $begin.AddSeconds($waitSec)
        $told = 0
        while ((Get-Date) -lt $deadline -and (Test-SameProc $gpid $gcreated)) {
            $minutes = [math]::Floor(((Get-Date) - $begin).TotalMinutes)
            if ($minutes -gt $told) { $told = $minutes; Say ('   还在等任务做完，已经等了 ' + $minutes + ' 分钟……') }
            Start-Sleep -Milliseconds 250
        }
        Set-StopFlag
    }
    if (-not $graceful -and -not $NoFlag) {
        Set-StopFlag
        Wait-PortFree 8
    }

    if (Test-SameProc $gpid $gcreated) {
        Set-StopFlag
        if ($running -gt 0) { Say '   等了很久还没做完，现在直接结束后台。' }
        $again = Invoke-GuardVerification
        if (-not $again.Ok) {
            if (-not $graceful -or $again.Reason -ne 'no-guard-file' -or -not (Wait-BackendExit $gpid)) {
                Stop-Failure ('动手前重新核对没有通过（' + $again.Reason + '），没有结束后台。请再试一次。')
            }
        } else {
            if ([int]$again.Result.pid -ne $gpid -or [string]$again.Result.token -ne [string]$g.token) {
                Stop-Failure '后台进程中途换了一个，没有动它。请再试一次。'
            }
            Stop-VerifiedProcess $again.Result
        }
    }
    if (Test-SameProc $gpid $gcreated) { Stop-Failure ('后台进程还没有退出（进程号 ' + $gpid + '）。请过一会儿再试。') }
    $backendStopped = $true
}

$script:skipped = @()
function Test-AuxiliaryOwned($proc) {
    if (-not $proc -or -not (Test-Path -LiteralPath $bundledNode)) { return $false }
    if (-not $proc.ExecutablePath) { return $false }
    if ((Normalize-InstallPath ([string]$proc.ExecutablePath)) -ne (Normalize-InstallPath $bundledNode)) { return $false }
    foreach ($entry in @((Join-Path $root 'owlagent-https-proxy.js'), (Join-Path $appRoot 'scripts\supervisor.mjs'), $backendEntry)) {
        if (Test-CommandEntry $proc $entry) { return $true }
    }
    return $false
}
function Stop-OwnedListener([int]$pidNum, [int]$portNum) {
    $proc = Get-Proc $pidNum
    if (-not $proc) { return }
    if (-not (Test-AuxiliaryOwned $proc)) {
        if ((Get-Listeners $portNum) -notcontains $pidNum) { return }
        $script:skipped += ('PID ' + $pidNum + '（端口 ' + $portNum + '，不是可核验的本安装入口）')
        return
    }
    try {
        $target = Get-Process -Id $pidNum -ErrorAction Stop
        if ([math]::Abs((Get-TimeMs $target.StartTime) - (Get-TimeMs $proc.CreationDate)) -gt 5000) { throw 'PID creation time changed' }
        # HTTPS 代理每秒检查停止标记，优先让它自行退出，避免与强停抢同一进程。
        if (-not $NoFlag -and $target.WaitForExit(1500)) { return }
        Stop-Process -InputObject $target -Force -ErrorAction Stop
        if (-not ($target.WaitForExit(10000))) { throw 'process is still alive' }
    } catch {
        # 快照之后进程可能已正常退出。只在进程和监听均消失时接受，外层仍复核整个端口。
        if (-not (Get-Proc $pidNum) -and (Get-Listeners $portNum) -notcontains $pidNum) { return }
        $script:skipped += ('PID ' + $pidNum + '（端口 ' + $portNum + '，停止失败：' + $_.Exception.Message + '）')
    }
}

if ($backendStopped) {
    foreach ($extra in $extraPortList) {
        foreach ($listenerPid in (Get-Listeners $extra)) { Stop-OwnedListener $listenerPid $extra }
        if (Get-Listeners $extra) { $script:skipped += ('端口 ' + $extra + ' 仍有监听者') }
    }

    # 引擎回收仍只认 python + owlagent_engine + 本安装命令行，并复核创建时间；失败保留台账且非零。
    $pidsFile = Join-Path $appData 'engine-pids.json'
    if (Test-Path -LiteralPath $pidsFile) {
        try {
            $rec = Get-Content -LiteralPath $pidsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $engineFailed = $false
            foreach ($epid in @($rec.pids)) {
                $ep = Get-Proc ([int]$epid)
                if (-not $ep) { continue }
                if ($ep.Name -match 'python' -and ([string]$ep.CommandLine) -match 'owlagent_engine' -and (Test-Ours $ep)) {
                    $target = Get-Process -Id ([int]$epid) -ErrorAction Stop
                    if ([math]::Abs((Get-TimeMs $target.StartTime) - (Get-TimeMs $ep.CreationDate)) -gt 5000) { throw 'engine PID creation time changed' }
                    & taskkill /T /F /PID ([int]$epid) | Out-Null
                    if ($LASTEXITCODE -ne 0) { throw ('taskkill failed for engine pid=' + $epid) }
                } else {
                    $script:skipped += ('PID ' + $epid + '（引擎登记表里的 PID 不是本安装引擎）')
                    $engineFailed = $true
                }
            }
            if (-not $engineFailed) { Set-Content -LiteralPath $pidsFile -Value '{"pids":[],"at":0}' -Encoding ascii }
        } catch {
            $script:skipped += ('引擎回收失败：' + $_.Exception.Message)
        }
    }
}

Set-StopFlag
$script:skipped = @($script:skipped | Select-Object -Unique)
if ($script:skipped.Count -gt 0) {
    if (-not $Quiet) { [Console]::Error.WriteLine('   没有全部停掉：' + ($script:skipped -join '、')) }
    exit 1
}
Say '   OwlAgent 已停止。'
exit 0
