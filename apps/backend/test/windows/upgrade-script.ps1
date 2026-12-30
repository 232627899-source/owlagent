# 一键升级脚本的试跑台，给 upgrade-script.test.ts 用。真正执行的是打包脚本里那段原文，只换掉会碰到系统的几个命令。
#   -Prepare：从 _build-upgrade-package.ps1 取出升级脚本和两个 .cmd，放进 <Dir>，并给 <Dir>\payload 写清单。
#   -Run：    照 <Plan>（json）试跑一次升级或换回，结束时打印安装目录里各启动器是哪一版、端口是多少。
#   -Verify： 从 _verify-upgrade.ps1 取出它的函数，拿 <Dir> 这份升级包真跑里面几组不碰进程的用例。
param([switch]$Prepare, [switch]$Dated, [switch]$Run, [switch]$Verify, [switch]$Cloud, [string]$Dir, [string]$Primary, [string]$Old, [string]$Plan, [switch]$Rollback)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
$repo = $PSScriptRoot
for($i = 0; $i -lt 4; $i++){ $repo = Split-Path $repo -Parent }
$tools = Join-Path $repo '发行工具'

if($Prepare){
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $tools '_build-upgrade-package.ps1'), [ref]$tokens, [ref]$errors)
  $wanted = 'WriteAsciiCmd', 'WriteBom'
  foreach($def in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)){
    if($wanted -contains $def.Name){ . ([scriptblock]::Create($def.Extent.Text)) }
  }
  # 从 $bootCmd 起到写完「换回上一版.cmd」为止，就是打包时生成这三个文件的全部语句，原样执行。
  $UP = $Dir; $PrimaryLauncher = $Primary; $KindLabel = '试跑'
  $on = $false
  foreach($line in $ast.EndBlock.Statements){
    $text = $line.Extent.Text
    if($text.StartsWith('$bootCmd =')){ $on = $true }
    if($text.StartsWith('$noteTemplate =')){ break }
    if($on){ . ([scriptblock]::Create($text)) }
  }
  if($env:OS -ne 'Windows_NT'){    # 别的系统上反斜杠不是分隔符，写出来的文件名里带着它
    foreach($name in '_upgrade.ps1', '一键升级.cmd', '换回上一版.cmd'){ [IO.File]::Move("$UP\$name", "$UP/$name", $true) }
  }
  . (Join-Path $tools '_upgrade-manifest.ps1')
  $made = Write-UpgradeManifest -PayloadDir (Join-Path $Dir 'payload') -OutFile (Join-Path $Dir 'payload-manifest.txt')
  if($Dated){
    $mf = Join-Path $Dir 'payload-manifest.txt'
    $text = [IO.File]::ReadAllText($mf)
    $text = $text -replace '(?m)^builtAt=[^\r\n]*','builtAt=2026-12-29T04:04:10+08:00'
    $text = $text -replace '(?m)^commitTime=[^\r\n]*','commitTime=2026-12-29T03:59:29+08:00'
    WriteBom $mf $text
  }
  'FILES ' + $made.Files
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $Dir '_upgrade.ps1'), [ref]$tokens, [ref]$errors)
  if($errors.Count){ throw $errors[0].Message }
  foreach($name in '一键升级.cmd', '换回上一版.cmd'){
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Dir $name))
    'CMD ' + $name + ' ascii=' + (@($bytes | Where-Object { $_ -gt 127 }).Count -eq 0) + ' rollback=' + ([Text.Encoding]::ASCII.GetString($bytes) -match '_upgrade\.ps1" -Rollback %\*')
  }
  exit 0
}

$global:Trial = [IO.File]::ReadAllText($Plan) | ConvertFrom-Json
$global:Real = $env:OS -eq 'Windows_NT'
# 用 global 前缀认：升级脚本里有同名的小变量，函数会先看到它的。
$global:Copies = 0; $global:Skew = 0; $global:Answers = @($global:Trial.answers | Where-Object { $null -ne $_ }); $global:Procs = @($global:Trial.processes | Where-Object { $_ })

function Read-Host($prompt){
  Write-Host ('ASK ' + $prompt)
  if($global:Trial.hold){ [IO.File]::WriteAllText($global:Trial.hold, ''); while(Test-Path -LiteralPath $global:Trial.hold){ [Threading.Thread]::Sleep(100) } }
  if($global:Answers.Count -eq 0){ throw '没有准备这一问的回答' }
  $a = $global:Answers[0]; $global:Answers = @($global:Answers | Select-Object -Skip 1)
  return $a
}
# 时钟跟着 Start-Sleep 走，等 15 秒不用真等。
function Start-Sleep { param($Seconds = 0, $Milliseconds = 0) $global:Skew += $Seconds + $Milliseconds / 1000 }
function Get-Date { return [DateTime]::Now.AddSeconds($global:Skew) }
function netstat { }
function Get-CimInstance { return $global:Procs }
function taskkill {
  $id = $args[-1]
  Write-Host ('KILL ' + $id + ' 停止标记=' + (Test-Path -LiteralPath (Join-Path $Old 'data\app\backend.stop')))
  $global:Procs = @($global:Procs | Where-Object { $_.ProcessId -ne $id })
  if($global:Trial.respawn){ $global:Procs += $global:Trial.respawn; $global:Trial.respawn = $null }
}
function New-Object {
  if($null -ne $global:Trial.freeMB -and $args[0] -eq 'System.IO.DriveInfo'){ return [pscustomobject]@{ AvailableFreeSpace = [int64]$global:Trial.freeMB * 1MB } }
  return Microsoft.PowerShell.Utility\New-Object @args
}
# 第几次复制出事：failCopy＝只复制到一半、返回 8；dieAtCopy＝复制到一半进程就没了（断电、关窗口）。
function robocopy {
  $global:Copies++
  if($global:Trial.holdLauncherAtCopy -eq $global:Copies){ $global:LauncherHandle = [IO.File]::OpenRead((Join-Path $Old '启动 OwlAgent.cmd')) }
  if($global:Copies -eq $global:Trial.holdBusyAtCopy){
    $global:BusyHandle = [IO.File]::OpenRead((Join-Path $Old '_upgrade-prev/upgrade-in-progress.txt'))
  }
  $bad = $global:Copies -eq $global:Trial.failCopy -or $global:Copies -eq $global:Trial.dieAtCopy
  $corrupt = $global:Trial.corruptBackup -and $global:Copies -eq 2
  if($global:Real -and -not $bad -and -not $corrupt){ & robocopy.exe @args; return }
  $src, $dst = $args[0], $args[1]
  $skip = @(); $flags = @(); $xd = $false
  foreach($a in @($args | Select-Object -Skip 2)){
    if([string]$a -match '^/[A-Z]+(:\d+)?$'){ $xd = $a -eq '/XD'; $flags += $a } elseif($xd){ $skip += $a.TrimEnd('/', '\') }
  }
  $files = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force | Sort-Object FullName)
  if($bad){ $files = @($files | Select-Object -First 1) }
  foreach($f in $files){
    if(@($skip | Where-Object { $f.FullName.StartsWith($_ + [IO.Path]::DirectorySeparatorChar) }).Count){ continue }
    $to = Join-Path $dst $f.FullName.Substring($src.Length + 1)
    if($flags -contains '/XC' -and (Test-Path -LiteralPath $to)){ continue }
    New-Item -ItemType Directory -Force -Path (Split-Path $to -Parent) | Out-Null
    Copy-Item -LiteralPath $f.FullName -Destination $to -Force
  }
  if($flags -contains '/MIR'){
    foreach($f in @(Get-ChildItem -LiteralPath $dst -Recurse -File -Force)){
      if(@($skip | Where-Object { $f.FullName.StartsWith($_ + [IO.Path]::DirectorySeparatorChar) }).Count){ continue }
      if(-not (Test-Path -LiteralPath (Join-Path $src $f.FullName.Substring($dst.Length + 1)))){ Remove-Item -LiteralPath $f.FullName -Force }
    }
  }
  if($corrupt){
    $target = Join-Path $dst 'node/node.exe'
    $data = [IO.File]::ReadAllBytes($target)
    $data[0] = $data[0] -bxor 1
    [IO.File]::WriteAllBytes($target, $data)
  }
  if($global:Copies -eq $global:Trial.dieAtCopy){ [Environment]::Exit(99) }
  $global:LASTEXITCODE = if($bad){ 8 } else { 1 }
}

if($Verify){
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $tools '_verify-upgrade.ps1'), [ref]$tokens, [ref]$errors)
  foreach($def in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)){ . ([scriptblock]::Create($def.Extent.Text)) }
  . (Join-Path $tools '_upgrade-manifest.ps1')
  $Up = $Dir; $pass = 0; $fail = 0
  # 只换掉双击那一下：直接跑 .cmd 拉起的脚本，收下它的退出码和输出。
  function Invoke-Upgrader([string]$upDir, [string]$oldDir, [string]$logDir, [hashtable]$extraEnv, [string]$Entry = '一键升级.cmd'){
    if($global:Trial.broken){ throw '试跑台故意出错' }
    if(-not $global:Real -and [IO.File]::Exists("$upDir\payload-manifest.txt")){ [IO.File]::Move("$upDir\payload-manifest.txt", "$upDir/payload-manifest.txt", $true) }
    $envs = @{ OWLAGENT_UPGRADE_YES = '1'; OWLAGENT_UPGRADE_NOSTOP = '1' } + $extraEnv
    foreach($k in $envs.Keys){ Set-Item -Path ('Env:' + $k) -Value $envs[$k] }
    $text = @(& (Join-Path $upDir '_upgrade.ps1') -Old $oldDir -Rollback:($Entry -eq '换回上一版.cmd') 6>&1 | ForEach-Object { "$_" }) -join "`n"
    $code = $LASTEXITCODE
    foreach($k in $envs.Keys){ Remove-Item -Path ('Env:' + $k) }
    return @{ Code = $code; Out = $text }
  }
  foreach($case in $global:Trial.cases){ & $case }
  'VERIFY 通过 ' + $pass + ' 失败 ' + $fail
  exit $(if($fail){ 1 } else { 0 })
}

try {
  if($global:Trial.holdLauncherAtCopy -eq 0){ $global:LauncherHandle = [IO.File]::OpenRead((Join-Path $Old '启动 OwlAgent.cmd')) }
  & (Join-Path $Dir '_upgrade.ps1') -Old $Old -Rollback:$Rollback
  $code = $LASTEXITCODE
} finally {
  if($global:BusyHandle){ $global:BusyHandle.Dispose() }
  if($global:LauncherHandle){ $global:LauncherHandle.Dispose() }
}
foreach($f in @(Get-ChildItem -LiteralPath $Old -File -Filter '*.cmd' | Sort-Object Name)){
  'LAUNCHER ' + $f.Name + ' ' + (@([IO.File]::ReadAllLines($f.FullName) | Where-Object { $_ -match '^rem |PORT=' }) -join ' ')
}
exit $code
