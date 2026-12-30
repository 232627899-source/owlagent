#Requires -Version 5.1
[CmdletBinding()]
param([switch]$Remove, [switch]$WhatIfOnly, [switch]$Http)

$ErrorActionPreference = 'Stop'
$TaskName = 'OwlAgentCloudWatchdog'
$root = $PSScriptRoot
$runner = Join-Path $root 'cloud-supervisor.ps1'
if ($Remove) {
  if ($WhatIfOnly) { Write-Host "CLOUD-AUTOSTART-REMOVE task=$TaskName"; exit 0 }
  $task = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq $TaskName }
  if ($task) {
    if (!$task.Actions.Arguments.Contains($runner)) { throw '同名任务属于其他安装目录，已保留该任务。' }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop
  }
  Write-Host "云端自启动任务已移除或未安装 $TaskName"
  exit 0
}
$mode = if ($Http) { 'Http' } else { 'Https' }
if (!(Test-Path -LiteralPath $runner -PathType Leaf)) { throw "缺少启动脚本 $runner" }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $WhatIfOnly -and -not $isAdmin) { throw '安装云端自启动需要管理员身份，请使用“以管理员身份运行”。' }
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$esc = { param([string]$value) [Security.SecurityElement]::Escape($value) }
$xmlPowerShell = & $esc $powershell
$xmlUser = & $esc $user
$xmlRunner = & $esc $runner
$xmlRoot = & $esc $root
$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>OwlAgent 云端服务看护</Description></RegistrationInfo>
  <Triggers><BootTrigger><Enabled>true</Enabled><Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></BootTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>$xmlUser</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><StartWhenAvailable>true</StartWhenAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="Author"><Exec><Command>$xmlPowerShell</Command><Arguments>-NoProfile -ExecutionPolicy Bypass -File &quot;$xmlRunner&quot; -Mode $mode</Arguments><WorkingDirectory>$xmlRoot</WorkingDirectory></Exec></Actions>
</Task>
"@
[xml]$parsed = $xml
if ($parsed.Task.Actions.Exec.WorkingDirectory -ne $root) { throw '计划任务目录解析失败。' }
if ($WhatIfOnly) {
  Write-Host "CLOUD-AUTOSTART-OK task=$TaskName mode=$mode root=$root"
  exit 0
}
$previous = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq $TaskName }
if ($previous -and !$previous.Actions.Arguments.Contains($runner)) { throw '同名任务属于其他安装目录，请先在原目录移除。' }
Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Xml $xml -Force -ErrorAction Stop | Out-Null
$check = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction Stop
if ($check.Actions.Arguments -ne $parsed.Task.Actions.Exec.Arguments) { throw '任务注册后启动参数不一致。' }
Write-Host "云端自启动已安装 $TaskName ($mode)"
