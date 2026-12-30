#Requires -Version 5.1
<#
  OwlAgent 看护计划任务注册器（T91·2026-09-04）
  职责：把「node <程序根>\scripts\supervisor.mjs --launcher task」注册成 Windows 计划任务 OwlAgentWatchdog——
        桌面＝登录触发，云端（-Cloud）＝开机触发 + 最高权限；两者都带**每 5 分钟重复**，
        于是「监督器和后端一起被杀」之后最多 5 分钟就有人把它们拉回来。

  为什么走任务 XML 而不是一行 schtasks：
        schtasks 的 /RI（重复间隔）**不接受** ONSTART / ONLOGON 计划类型（帮助原文明写），
        照「/SC ONLOGON /RI 5」写连任务都注册不上。任务 XML 能同时表达
        「登录/开机触发 + 每 N 分钟无限重复 + 最高权限 + 错过即补跑 + 不因电池/超时被掐」。
        XML 注册失败（组策略/旧系统）才回退 /SC MINUTE /MO N，并在回执里如实标注用的是哪种，绝不假绿。

  纪律：路径**全部**由 $PSScriptRoot 推导，零写死盘符/主机名/用户名；
        既有 Startup 文件夹自启项、_start.ps1、双击看首屏.cmd、run-backend-hidden.vbs 一律保留不动——
        本脚本只**增加**一条拉起路径，绝不删任何既有路径。

  用法：
        注册（桌面）  powershell -NoProfile -ExecutionPolicy Bypass -File .\register-autostart.ps1
        注册（云端）  powershell -NoProfile -ExecutionPolicy Bypass -File .\register-autostart.ps1 -Cloud   （需管理员）
        反注册        powershell -NoProfile -ExecutionPolicy Bypass -File .\register-autostart.ps1 -Remove
        只看不落地    加 -WhatIfOnly

  退出码：0 成功（含「未注册无需删除」）/ 1 两种注册方式都失败 / 2 找不到监督器 / 3 找不到 node / 5 云端需管理员
#>
param(
  [switch]$Cloud,               # 云端：开机触发（BootTrigger）+ 最高权限，需管理员
  [switch]$Remove,              # 反注册
  [string]$TaskName = 'OwlAgentWatchdog',
  [int]$IntervalMinutes = 5,    # 重复间隔（分钟）
  [switch]$WhatIfOnly           # 只打印将要注册的 XML/命令，不落地（自检与排障用）
)

# 注意：这里**故意**不设 ErrorActionPreference='Stop'——PowerShell 5.1 对原生命令做 2>&1 会把 stderr 行包成
# ErrorRecord，Stop 之下会直接抛，schtasks 的正常提示都能把脚本炸掉。一律显式看 $LASTEXITCODE。
$ErrorActionPreference = 'Continue'
function Say([string]$m) { Write-Host "[register-autostart] $m" }

# —— 路径推导：$PSScriptRoot ＝ <程序根>\scripts；父目录即程序根（开发＝仓库根、包内＝<安装根>\app）——
$scriptsDir = $PSScriptRoot
$root = Split-Path -Parent $scriptsDir
$installRoot = Split-Path -Parent $root          # 包内布局：<安装根>（里面有 runtime\node）
$sup = Join-Path $scriptsDir 'supervisor.mjs'

# —— 反注册：任务不在也算成功（幂等）——
if ($Remove) {
  $q = & schtasks.exe /Query /TN $TaskName 2>&1
  if ($LASTEXITCODE -ne 0) { Say "任务 $TaskName 未注册，无需删除。"; exit 0 }
  if ($WhatIfOnly) { Say "WhatIf：将执行 schtasks /Delete /TN $TaskName /F"; exit 0 }
  $out = & schtasks.exe /Delete /TN $TaskName /F 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Error "反注册失败：$out"; exit 1 }
  Say "OK 已反注册 task=$TaskName"
  exit 0
}

if (-not (Test-Path -LiteralPath $sup)) {
  Write-Error "找不到监督器脚本：$sup（本脚本必须与 supervisor.mjs 同目录）"
  exit 2
}

# —— Node 定位（绝不写死）：包内运行时 → 系统安装目录 → PATH ——
$nodeCandidates = @(
  (Join-Path $installRoot 'runtime\node\node.exe'),
  (Join-Path $env:ProgramFiles 'nodejs\node.exe')
)
$node = $null
foreach ($c in $nodeCandidates) { if ($c -and (Test-Path -LiteralPath $c)) { $node = $c; break } }
if (-not $node) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source }
}
if (-not $node) {
  Write-Error "找不到 node.exe（已找过：包内 runtime\node、系统 nodejs 目录、PATH）——请先装 Node 或用带运行时的安装包"
  exit 3
}

# —— 云端（开机触发 + 最高权限）需要管理员：如实报错，绝不静默降级成登录触发假装成功（对应 D5）——
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Cloud -and -not $isAdmin) {
  Write-Error "云端注册（开机触发 + 最高权限）需要管理员身份，请以管理员身份重跑本脚本"
  exit 5
}

$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$interval = "PT${IntervalMinutes}M"
# 云端用 S4U（不存口令也能在无人登录时跑）并保住「以本账号身份运行」——数据根照旧跟着本账号，绝不漂到系统账户去。
$trigger = if ($Cloud) { 'Boot' } else { 'Logon' }
$logonType = if ($Cloud) { 'S4U' } else { 'InteractiveToken' }
$runLevel = if ($Cloud) { 'HighestAvailable' } else { 'LeastPrivilege' }
$triggerXml = if ($Cloud) {
  "    <BootTrigger>`r`n      <Enabled>true</Enabled>`r`n      <Repetition><Interval>$interval</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>`r`n    </BootTrigger>"
} else {
  "    <LogonTrigger>`r`n      <Enabled>true</Enabled>`r`n      <Repetition><Interval>$interval</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>`r`n    </LogonTrigger>"
}

function Esc([string]$s) { [System.Security.SecurityElement]::Escape($s) }
$actionArgs = '"' + $sup + '" --launcher task'
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>OwlAgent 后端看护监督器：$trigger 触发拉起，并每 $IntervalMinutes 分钟看一眼（监督器自带单例锁，已在跑就自动让位）。</Description>
    <URI>\$(Esc $TaskName)</URI>
  </RegistrationInfo>
  <Triggers>
$triggerXml
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$(Esc $me)</UserId>
      <LogonType>$logonType</LogonType>
      <RunLevel>$runLevel</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$(Esc $node)</Command>
      <Arguments>$(Esc $actionArgs)</Arguments>
      <WorkingDirectory>$(Esc $root)</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@

if ($WhatIfOnly) {
  Say "WhatIf：任务 $TaskName / 触发=$trigger / 重复=$IntervalMinutes 分钟 / node=$node / 监督器=$sup"
  Write-Output $xml
  exit 0
}

# —— 主路径：任务 XML 注册（XML 必须 UTF-16LE 带 BOM 写盘，schtasks 对编码挑剔）——
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("owlagent-watchdog-" + [Guid]::NewGuid().ToString('N') + ".xml")
$mode = ''
$xmlErr = ''
try {
  Set-Content -LiteralPath $tmp -Value $xml -Encoding Unicode -ErrorAction Stop
  $out = & schtasks.exe /Create /TN $TaskName /XML $tmp /F 2>&1
  if ($LASTEXITCODE -eq 0) {
    $mode = 'xml'
  } else {
    $xmlErr = ($out | Out-String).Trim()
  }
} catch {
  $xmlErr = $_.Exception.Message
} finally {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}

# —— 兜底：XML 注册不成（组策略/旧系统）→ /SC MINUTE /MO N（MINUTE 支持 /MO，语义＝每 N 分钟看一眼）——
if (-not $mode) {
  Say "回退：XML 注册失败（$xmlErr），改用 MINUTE/$IntervalMinutes 模式"
  $tr = '"' + $node + '" "' + $sup + '" --launcher task'
  $fbArgs = @('/Create', '/F', '/TN', $TaskName, '/SC', 'MINUTE', '/MO', "$IntervalMinutes", '/TR', $tr)
  if ($Cloud) { $fbArgs += @('/RL', 'HIGHEST') }
  $out2 = & schtasks.exe @fbArgs 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Error "注册失败（XML 与 MINUTE 两种都不成）：XML=$xmlErr ；MINUTE=$(($out2 | Out-String).Trim())"
    exit 1
  }
  $mode = 'minute-fallback'
}

# —— 自证：查一次确认真在册（查不到就当失败，绝不报假绿）——
$verify = & schtasks.exe /Query /TN $TaskName 2>&1
if ($LASTEXITCODE -ne 0) {
  Write-Error "注册后自查不到任务 $TaskName：$(($verify | Out-String).Trim())"
  exit 1
}
Say "OK task=$TaskName mode=$mode trigger=$($trigger.ToLower()) interval=${IntervalMinutes}m node=$node"
if ($Cloud) { Say "提示：云端任务以本账号（$me）身份在开机后运行，数据根照旧跟随该账号；若安装时改过 OWLAGENT_APP_DATA，请把它设成该账号的用户级环境变量。" }
exit 0
