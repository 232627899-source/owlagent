#Requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('Http','Https')][string]$Mode='Https', [switch]$Manual, [switch]$StopService, [switch]$WhatIfOnly)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
# 看护可能在重试期间碰上升级。保留人工停机标记，允许继续停止，不运行换到一半的文件。
function Confirm-UpgradeFinished {
  if ([IO.File]::Exists((Join-Path $root '_upgrade-prev\upgrade-in-progress.txt'))) {
    Write-Host '升级或换回尚未完成。请等操作结束。如已中断，请从云服务器升级包重跑「一键升级.cmd」或「换回上一版.cmd」，选原安装目录。'
    exit 1
  }
}
if (!$StopService) { Confirm-UpgradeFinished }
$node = Join-Path $root 'runtime\node\node.exe'
$env:OWLAGENT_HOME = Join-Path $root 'app'
$env:OWLAGENT_PYTHON = Join-Path $root 'runtime\python\python.exe'
$env:OWLAGENT_FRONTEND_DIST = Join-Path $root 'app\apps\frontend\dist'
$env:OWLAGENT_APP_DATA = Join-Path $root 'data\app'
$env:OWLAGENT_AGENT_DATA = Join-Path $root 'data\agent'
$env:OWLAGENT_CERT_DIR = Join-Path $root 'cert'
$env:OWLAGENT_PUBLIC_MODE = '1'
$env:OWLAGENT_AUTOSTART_TASK_NAME = 'OwlAgentCloudWatchdog'
$env:OWLAGENT_LAUNCHER = if ($Manual) { 'script' } else { 'task' }
$supervisor = Join-Path $root 'app\scripts\supervisor.mjs'
$proxy = Join-Path $root 'owlagent-https-proxy.js'
$lock = Join-Path $env:OWLAGENT_APP_DATA 'supervisor.lock'
# 写心跳时锁文件会短暂为空，重读一次。无法确认运行模式时禁止跨模式停止。
function Read-SupervisorLock {
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    if (!(Test-Path -LiteralPath $lock -PathType Leaf)) { return }
    try {
      $entry = [IO.File]::ReadAllText($lock) | ConvertFrom-Json
      if ($entry.pid -gt 0) { return $entry }
    } catch { }
    if (!$attempt) { Start-Sleep -Milliseconds 60 }
  }
  if ($StopService) { throw '无法读取运行状态，请稍后再试。' }
}
if ($StopService -and ($record = Read-SupervisorLock)) {
  $Mode = if ($record.launcher -eq 'https') { 'Https' } else { 'Http' }
}
$https = $Mode -eq 'Https'
$cmd = if ($https) { '启动 OwlAgent-HTTPS反向代理.cmd' } else { '启动 OwlAgent-云服务器.cmd' }
foreach ($required in @($node, $supervisor, $proxy, $env:OWLAGENT_PYTHON, (Join-Path $root $cmd))) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "云端启动缺少文件 $required" }
}
# 计划任务也沿用升级器保留的端口。只读十进制端口，不执行启动器内容。
$ports = @{}
foreach ($line in [IO.File]::ReadAllLines((Join-Path $root $cmd))) {
  if ($line -match '^\s*set\s+"(OWLAGENT_(?:HTTPS_|HTTP_)?PORT)=(.*)"\s*$') {
    $key = $Matches[1]
    $value = $Matches[2]
    if ($value -notmatch '^[0-9]{1,5}$' -or [int]$value -gt 65535 -or ([int]$value -eq 0 -and $key -ne 'OWLAGENT_HTTP_PORT')) {
      throw "启动器端口无效 $key"
    }
    $ports[$key] = [int]$value
    [Environment]::SetEnvironmentVariable($key, [string][int]$value)
  }
}
if (!$ports.ContainsKey('OWLAGENT_PORT') -or ($https -and $ports.Count -ne 3) -or
    @($ports.Values | Sort-Object -Unique).Count -ne $ports.Count) { throw "请检查 $cmd 的端口是否缺失或重复。" }
$stop = Join-Path $env:OWLAGENT_APP_DATA 'backend.stop'
if ($WhatIfOnly) {
  Write-Host "CLOUD-AUTOSTART-OK mode=$Mode root=$root port=$($env:OWLAGENT_PORT)"
  exit 0
}
if ($StopService) {
  $extra = if ($https) { (@($ports.OWLAGENT_HTTPS_PORT,$ports.OWLAGENT_HTTP_PORT) | Where-Object { $_ -gt 0 }) -join ',' } else { '' }
  & (Join-Path $root '_stop.ps1') -ExtraPorts $extra
  exit $LASTEXITCODE
}
if (!$Manual -and (Test-Path -LiteralPath $stop)) { exit 0 }

$env:OWLAGENT_HTTPS_REUSE_BACKEND = '0'
$record = Read-SupervisorLock
if ($record) {
  $live = Get-Process -Id ([int]$record.pid) -ErrorAction SilentlyContinue
  $age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$record.heartbeatAt
  if ($live -and $live.Path -eq $node -and $age -ge 0 -and $age -le 120000) {
    if (Test-Path -LiteralPath $stop -PathType Leaf) { throw 'OwlAgent 正在停止，等手上的任务做完就会退出。请过一会儿再启动。' }
    if ($https -ne ($record.launcher -eq 'https')) { throw '请先运行「停止 OwlAgent.cmd」，再切换访问模式。' }
    if (!$https) { Write-Host 'OwlAgent 已在运行。'; exit 0 }
    # 看护和手动启动可同时触发。仅在本安装目录的代理确实监听时复用，代理退出后仍可重新拉起。
    foreach ($row in & "$env:SystemRoot\System32\netstat.exe" -ano -p TCP) {
      if ($row -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[1] -eq $ports.OWLAGENT_HTTPS_PORT) {
        $owner = Get-Process -Id ([int]$Matches[2]) -ErrorAction SilentlyContinue
        if ($owner -and $owner.Path -eq $node -and $owner.Id -ne $live.Id) {
          Write-Host 'OwlAgent HTTPS 已在运行。'
          exit 0
        }
      }
    }
    $env:OWLAGENT_HTTPS_REUSE_BACKEND = '1'
  }
}
Set-Location -LiteralPath $root
if ($https) {
  $env:OWLAGENT_LAUNCHER = 'https'
  # 证书验证通过后才允许人工启动清除停止标志。计划任务始终尊重人工停止。
  $env:OWLAGENT_HTTPS_MANUAL = if ($Manual) { '1' } else { '0' }
  do {
    Confirm-UpgradeFinished
    & $node $proxy
    $result = $LASTEXITCODE
    # 停止脚本核验归属后可先于代理的定时检查关闭监听进程。只认人工停机标志与该退出码的组合。
    if ($result -eq -1 -and (Test-Path -LiteralPath $stop -PathType Leaf)) { exit 0 }
    if ($result -ne 1 -or (Test-Path -LiteralPath $stop)) { exit $result }
    $env:OWLAGENT_HTTPS_MANUAL = '0'
    $env:OWLAGENT_HTTPS_REUSE_BACKEND = '0'
    Start-Sleep -Seconds 3
  } while (!(Test-Path -LiteralPath $stop))
  exit 0
}
Confirm-UpgradeFinished
if ($Manual -and (Test-Path -LiteralPath $stop -PathType Leaf)) { Remove-Item -LiteralPath $stop }
& $node $supervisor
exit $LASTEXITCODE
