# OwlAgent · 升级包打包脚本（桌面版 / 云服务器版通用）
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File _build-upgrade-package.ps1 -Pkg <完整包文件夹> [-Name <升级包名>] [-PrimaryLauncher <主启动器名>] [-KindLabel <桌面版/云服务器版>] [-Cloud] [-SkipVerify] [-WithReferenceMedia] [-Repo <仓库>]
# 产物： <Out>\<Name>\  与 <Out>\<Name>.zip —— 只含程序（app + runtime + 启动器），绝不含 data / cert。
#        内置「一键升级.cmd」：就地覆盖程序、原样保留 data（全部数据/配置）与 cert（HTTPS 证书），
#        并沿用用户在旧启动器里改过的端口（发现 28）。另有「换回上一版.cmd」，用升级前的备份换回旧版。
# 闸门： 升级包造完先真跑 _verify-upgrade.ps1（数据/证书 SHA256 分毫不变等），通过才打 zip；
#        不通过就不打 zip、把旧的同名 zip 改名成 .stale-时间戳（不删、可找回），并以非零码结束（发现 49）。
# 铁律： 只写 app / runtime / 根级程序文件三处，结构上碰不到 data 与 cert；就地覆盖同一安装根、绝不改数据路径约定
#        （%~dp0data\app）——否则数据还在却被系统当成丢了（用户 2026-07-13 特别叮嘱：路径别搞错）。
#        data 里只动一个文件：停止标记 data\app\backend.stop（与双击「停止 OwlAgent.cmd」写的是同一个）。
#        停服务时由 _stop.ps1 写，它没写成就由升级器补上，免得看护在换文件的途中把程序拉起来；结束时恢复成升级前的样子。
#        除此之外 data 一概不碰（发现 57）。
param(
  [string]$Pkg = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')) 'owlagent终极版安装包\OwlAgent' -ErrorAction Stop),
  [string]$Out = '',
  [string]$Name = '',
  [string]$PrimaryLauncher = '启动 OwlAgent.cmd',
  [string]$KindLabel = '桌面版',
  # 发现 49：升级验证分桌面/云端两种跑（云端多验 cert 证书分毫不变）。可显式传 -Cloud；不传时按完整包里
  #   有没有 cert\ 或 HTTPS 代理脚本自动判定——两个现有调用方（桌面/云端打包脚本）一个参数都不用改。
  [switch]$Cloud,
  # 与另两个打包脚本同口径的显式开关：只有明确传 -SkipVerify 才跳过升级验证（仍打 zip，黄字提醒发前自查）；默认一律验证。
  [switch]$SkipVerify,
  # 默认排除示例官方参考媒体，升级包保持轻量。需要时显式传 -WithReferenceMedia.
  [switch]$WithReferenceMedia,
  # 仓库位置：只用来让升级验证找到仓库里的「真备份目录绊线」脚本（scripts\real-backup-tripwire.mjs）。
  #   与 _build-package.ps1 / _verify-upgrade.ps1 同口径；桌面打包脚本会把它自己的 -Repo 传下来。
  [string]$Repo = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
# 清单生成件、升级验证、装箱脚本都在本脚本旁边：按所在位置取，与 _build-package.ps1 同口径。
$BASE = $PSScriptRoot
# 云服务器打包脚本提示直接用 -Cloud。没有显式指定启动器、版本名时要沿用该包的入口。
$cloudLauncher = '启动 OwlAgent-云服务器.cmd'
if($Cloud -or (Test-Path -LiteralPath (Join-Path $Pkg $cloudLauncher) -PathType Leaf)){
  if(-not $PSBoundParameters.ContainsKey('PrimaryLauncher')){ $PrimaryLauncher = $cloudLauncher }
  if(-not $PSBoundParameters.ContainsKey('KindLabel')){ $KindLabel = '云服务器版' }
}
if(-not $Out){ $Out = Split-Path $Pkg -Parent }
if(-not $Name){ $Name = (Split-Path $Pkg -Leaf) + '-升级包' }

function Step($m){ Write-Host "`n==== $m ====" -ForegroundColor Cyan }
# 「一键升级.cmd」必须写成「纯 ASCII·无 BOM」：cmd.exe 逐字节读批处理，UTF-8+BOM+满屏中文会让它算错命令偏移、
# 从中间截断命令、最后在 goto/标签区找不到标签直接关窗（用户 2026-07-13 云端真机踩坑）。无 BOM 纯 ASCII 根治。
function WriteAsciiCmd($path,$text){ $t=($text -replace "`r`n","`n") -replace "`n","`r`n"; [IO.File]::WriteAllText($path,$t,(New-Object Text.UTF8Encoding $false)) }
# 「_upgrade.ps1」承载全部中文与逻辑，必须 UTF-8 带 BOM：Windows PowerShell 5.1 只有见到 BOM 才把脚本按 UTF-8 读，
# 否则按系统 ANSI（中文机＝GBK）解，脚本里的中文会当场乱码。.txt 同理带 BOM 让记事本正确显示。
function WriteBom($path,$text){ $t=($text -replace "`r`n","`n") -replace "`n","`r`n"; [IO.File]::WriteAllText($path,$t,(New-Object Text.UTF8Encoding $true)) }
function WriteTxt($path,$text){ WriteBom $path $text }
function RC($src,$dst,[string[]]$extra){ $a=@($src,$dst,'/E','/MT:6','/XJ','/NP','/NFL','/NDL','/NJH','/NJS','/R:1','/W:1'); if($extra){ $a+=$extra }; $ErrorActionPreference='Continue'; & robocopy @a | Out-Null; $code=$LASTEXITCODE; $ErrorActionPreference='Stop'; if($code -ge 8){ throw "robocopy 失败 ($src -> $dst, exit=$code)" } }

# ---- 校验来源完整包（不完整就绝不产升级包，免得升坏别人）----
if(-not (Test-Path -LiteralPath "$Pkg\app")){ throw "完整包缺 app：$Pkg" }
if(-not (Test-Path -LiteralPath "$Pkg\runtime")){ throw "完整包缺 runtime：$Pkg" }
if(-not (Test-Path -LiteralPath "$Pkg\$PrimaryLauncher")){ throw "完整包缺主启动器「$PrimaryLauncher」：$Pkg" }

# 旧的便携版可能把个人数据放在 app 内。打包时只接受干净的程序目录。
function Assert-CleanUpgradeSource([string]$base) {
  foreach($entry in [IO.Directory]::EnumerateFileSystemEntries((Join-Path $base 'app'))){
    if([IO.Path]::GetFileName($entry) -in 'portable.flag','data'){
      throw '发现 app\portable.flag 或 app\data。请从未使用过的完整包制作升级文件，避免打入便携数据。'
    }
  }
}
Assert-CleanUpgradeSource $Pkg

# 升级输出会整目录重建。只接受独立的单层目录，不能删除来源或已安装的程序。
if($Name -in '.','..' -or $Name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or $Name.TrimEnd(' ','.') -ne $Name){
  throw "升级包名称须为单个文件夹名：$Name"
}
$UP = Join-Path $Out $Name
$sourcePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Pkg).TrimEnd('\') + '\'
$upgradePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($UP).TrimEnd('\') + '\'
if($sourcePath.StartsWith($upgradePath,[StringComparison]::OrdinalIgnoreCase) -or $upgradePath.StartsWith($sourcePath,[StringComparison]::OrdinalIgnoreCase)){
  throw "升级输出和完整包路径重叠：$UP"
}
if(Test-Path -LiteralPath $UP){
  if((Get-Item -LiteralPath $UP -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){ throw "升级输出是链接：$UP" }
  foreach($marker in 'data','cert','_upgrade-prev','app','runtime'){
    if(Test-Path -LiteralPath (Join-Path $UP $marker)){ throw "升级输出疑似安装目录：$UP" }
  }
  if(-not $PSBoundParameters.ContainsKey('Out') -and !(Test-Path -LiteralPath "$UP\payload" -PathType Container) -and
      (Get-ChildItem -LiteralPath $UP -Force | Select-Object -First 1)){
    throw "默认升级目录已有其他内容，请用 -Out 指定独立目录：$UP"
  }
}
Step "1/5 组装升级包（只程序：app + runtime + 启动器；绝不含 data / cert）"
if(Test-Path -LiteralPath $UP){ Remove-Item -LiteralPath $UP -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$UP\payload" | Out-Null
$appCopyArgs = @('/XD','__pycache__','/XF','*.pyc')
RC "$Pkg\app" "$UP\payload\app" $appCopyArgs
Assert-CleanUpgradeSource (Join-Path $UP 'payload')
if(-not $WithReferenceMedia){
  # Keep the optional reference media out even when robocopy does not honor an
  # absolute /XD entry on a particular Windows version.
  $referenceTarget = [IO.Path]::GetFullPath((Join-Path $UP 'payload\app\engine\owlagent_engine\plugins\showcase_promo\references')).TrimEnd('\')
  $upgradeRoot = [IO.Path]::GetFullPath($UP).TrimEnd('\')
  if(-not $referenceTarget.StartsWith($upgradeRoot + '\', [StringComparison]::OrdinalIgnoreCase)){
    throw "参考媒体目标越出升级包目录，拒绝删除：$referenceTarget"
  }
  if(Test-Path -LiteralPath $referenceTarget){ Remove-Item -LiteralPath $referenceTarget -Recurse -Force }
}
RC "$Pkg\runtime" "$UP\payload\runtime" $appCopyArgs
# 根级「文件」＝启动器 / vbs / js / txt（都是程序本体）；data、cert 是「目录」，-File 天然不会带上。
# 除了监督器运行时写给启动页的两份小文件：那是这台机器跑出来的，不是程序。
Get-ChildItem -LiteralPath $Pkg -File | Where-Object { $_.Name -notin @('launch-port.js', 'last-exit.js') } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination "$UP\payload\" -Force }

# 防呆铁闸：payload 里绝不能出现 data / cert（否则一键升级会连用户数据/证书一起覆盖）。
if(Test-Path -LiteralPath "$UP\payload\data"){ throw "内部错误：payload 里混进了 data，已中止（绝不能把用户数据打进升级包）。" }
if(Test-Path -LiteralPath "$UP\payload\cert"){ throw "内部错误：payload 里混进了 cert，已中止（绝不能把用户证书打进升级包）。" }
if(-not (Test-Path -LiteralPath "$UP\payload\$PrimaryLauncher")){ throw "内部错误：升级包 payload 里缺主启动器「$PrimaryLauncher」，已中止。" }
# 发现 17/57：一键升级的「停服务」改为调用 _stop.ps1（所有权核验 + 优雅关停），不再按 8787 端口闭眼强杀。
#   _stop.ps1 按「脚本所在目录」认本安装，升级器会先把 payload 里这份放进旧安装根再执行，所以 payload 里应当有它。
#   两个完整包打包脚本都会写 _stop.ps1；万一来源是更早的完整包（没有它），不拦出包、只黄字提醒——届时升级器
#   退而用旧安装自带的那份，两处都没有就如实请用户先手动停止，绝不回退到按端口闭眼杀。
if(-not (Test-Path -LiteralPath "$UP\payload\_stop.ps1")){ Write-Host "[提醒] 完整包里没有 _stop.ps1：旧安装里也没有它时，这个升级包无法替用户自动停服务（会如实请用户先手动停止）。" -ForegroundColor Yellow }
# 2026-09-16 升级器三道保险：造好 payload 就生成文件清单（每个文件的大小 + 关键文件指纹 + 版本），
#   一键升级在停旧版、动任何文件之前逐个核对它；生成逻辑与升级验证共用 _upgrade-manifest.ps1 这一份（唯一真源）。
$manifestLib = Join-Path $BASE '_upgrade-manifest.ps1'
if(-not (Test-Path -LiteralPath $manifestLib)){ throw "找不到升级包清单生成件：$manifestLib（与本脚本同目录）" }
. $manifestLib
$mf = Write-UpgradeManifest -PayloadDir "$UP\payload" -OutFile "$UP\payload-manifest.txt" -Repo $Repo -Critical @('app\apps\backend\dist\index.js', 'app\scripts\supervisor.mjs', 'runtime\node\node.exe', 'runtime\python\python.exe', 'app\scripts\launcher-state.mjs', '_stop.ps1', 'owlagent-https-proxy.js', 'cloud-supervisor.ps1', 'install-cloud-autostart.ps1', '启动 OwlAgent-HTTPS反向代理.cmd', $PrimaryLauncher)
Write-Host ("升级包文件清单：" + $mf.Files + " 个文件 · " + [math]::Round($mf.Bytes / 1MB) + " MB · 版本 " + $mf.Commit + " @ " + $mf.CommitTime)

Step "2/5 写「一键升级.cmd」(纯 ASCII 引导壳) + 「_upgrade.ps1」(承载全部中文与升级逻辑)"
# ★根因修复（用户 2026-07-13 云端真机踩坑：双击一键升级、选完文件夹命令行「毫无提示直接关闭」）。
#   旧「一键升级.cmd」＝UTF-8+BOM+chcp 65001＋满屏中文。cmd.exe 逐字节读批处理、按字节数算下一条命令的文件偏移；
#   UTF-8 多字节中文让它把偏移算错、命令被从中间截断（用户截图里出现乱码「◆◆…」被当命令执行），偏移错乱累积到
#   选完文件夹后的 goto/标签区，cmd 找不到标签就直接终止、关窗、毫无提示。
#   根治＝「一键升级.cmd」只留纯 ASCII 引导壳，负责拉起 PowerShell 脚本「_upgrade.ps1」；所有中文界面与升级逻辑
#   都搬进 _upgrade.ps1（PowerShell 原生正确读 UTF-8/中文，没有偏移 bug，也不挑系统语言）。引导壳末尾恒 pause
#   （无人值守 YES 模式除外），窗口永不再「静默关闭」。

# (a) 纯 ASCII 引导壳（无 BOM、整段不含任何非 ASCII 字节；两种包完全一致、无占位符）。
#     仓库脚本外壳闸 B3：切码页（chcp）与标签/跳转绝不同处一个壳（本项目真机踩过的静默闪退组合）。
#     旧版末尾用「跳转 + 标签」收尾、与 chcp 同处一壳，违了这条；现改成顺序执行的条件行
#     （无人值守直接带退出码结束，否则停住等按键），行为与旧版完全一致。
$bootCmd = @'
@echo off
chcp 65001 >nul
setlocal enableextensions DisableDelayedExpansion
cd /d "%~dp0"

rem OwlAgent one-click upgrade launcher (pure ASCII on purpose).
rem It only starts the Windows PowerShell helper "_upgrade.ps1", which carries all
rem the Chinese UI and the real upgrade logic. A UTF-8 + chcp 65001 batch file full
rem of Chinese makes cmd.exe mis-parse (offset drift) and the window closes with no
rem message; pure-ASCII + PowerShell avoids that on every Windows locale.
rem Shell rule: a code-page switch must never share a file with labels or jumps
rem (that mix is the old silent-exit bug), so this file runs strictly top to bottom.

set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0_upgrade.ps1" %*
set "RC=%ERRORLEVEL%"

rem Never let the window vanish silently: hold it open unless running unattended.
if /i "%OWLAGENT_UPGRADE_YES%"=="1" exit /b %RC%
echo.
pause
exit /b %RC%
'@

# (b) 承载全部中文与逻辑的 PowerShell 脚本（UTF-8 BOM；@@PRIMARY@@ / @@KINDLABEL@@ 事后替换）。
$upgPs = @'
# OwlAgent 一键升级助手（@@KINDLABEL@@）——全部界面文字与升级逻辑都在这里。
# 由纯 ASCII 的「一键升级.cmd」拉起。PowerShell 原生正确读 UTF-8/中文，没有 cmd 的偏移 bug，
# 因此窗口不会再「选完文件夹就静默关闭」。
# 带 -Rollback（由「换回上一版.cmd」传入）时不装新版，用上次升级前的备份换回旧版；选目录、停服务、换文件走同一套代码。
param([string]$Old = '', [switch]$Rollback)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}

$Primary   = '@@PRIMARY@@'
$KindLabel = '@@KINDLABEL@@'
$Root   = Split-Path -Parent $MyInvocation.MyCommand.Path
$Yes    = ($env:OWLAGENT_UPGRADE_YES -eq '1')
$NoStop = ($env:OWLAGENT_UPGRADE_NOSTOP -eq '1')
function L($s){ Write-Host $s }
$Act = if($Rollback){ '换回旧版' } else { '升级' }

L ''
if($Rollback){
  L "    ============ OwlAgent $KindLabel · 换回上一版 ============"
  L ''
  L '    用上次升级前留下的备份，把程序换回旧版。你的数据和证书不动。'
} else {
  L "    ============ OwlAgent $KindLabel · 一键升级 ============"
  L ''
  L '    本升级只更新 OwlAgent 程序本身；你已经配置好的大模型、知识库、'
  L '    记忆、技能、外部通道（已扫码/已配置的），以及全部对话记录和数据，'
  L '    升级后都会「原样保留」，无需重新配置。'
}
L ''

# 1) 定位「已安装的 OwlAgent」文件夹：优先命令行参数（可把安装夹拖到 cmd 图标上），或环境变量
#    OWLAGENT_UPGRADE_DIR（无人值守/脚本化）；都没有才弹窗让用户选。
if(-not $Old){ $Old = $env:OWLAGENT_UPGRADE_DIR }
if(-not $Old){
  L '    请在弹出的窗口里，选择你「已经安装好的 OwlAgent」文件夹……'
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    $dlg.Description = '选择平时启动 OwlAgent 的安装目录，不要选择升级包、payload 或备份目录。'
    $dlg.ShowNewFolderButton = $false
    if($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){ $Old = $dlg.SelectedPath }
  } catch {
    L "    [提示] 无法弹出选择窗口：$($_.Exception.Message)"
    L ('    你也可以把安装文件夹直接拖到「' + $(if($Rollback){ '换回上一版.cmd' } else { '一键升级.cmd' }) + '」图标上重试。')
  }
}
if(-not $Old){ L '    [已取消] 没有选择文件夹，未做任何改动。'; exit 0 }
# 镜像后用文件的绝对路径减去安装目录来逐项核对。先统一相对路径和含「..」的路径。
# 盘符根目录要保留反斜杠。C:\ 和 C: 指向的可能是两个位置。
try {
  $Old = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Old))
  if($Old.Length -gt [IO.Path]::GetPathRoot($Old).Length){ $Old = $Old.TrimEnd('\') }
} catch { L '    [选错了] 安装目录路径无效，未做任何改动。'; exit 2 }

# 2) 校验是不是正确的安装目录（选错就拒绝，防「数据被当丢」）
$PayloadDir = Join-Path $Root 'payload'
# 两边都可能是完整程序。先检查目录边界，再拿互斥量、停服务或写备份。
# 普通路径按目录分隔符比较，避免将 OwlAgent 与 OwlAgent-升级包误判为嵌套。
function Test-UpgradeOverlap([string]$left, [string]$right){
  $sep = [IO.Path]::DirectorySeparatorChar
  $a = [IO.Path]::GetFullPath($left).TrimEnd($sep) + $sep
  $b = [IO.Path]::GetFullPath($right).TrimEnd($sep) + $sep
  $comparison = if($sep -eq '\'){ [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  return $a.StartsWith($b, $comparison) -or $b.StartsWith($a, $comparison)
}
# Resolve-Path 不会展开 Windows 目录联接。逐级核对父目录，从每个链接目标继续解析。
function Get-UpgradeDirectory([string]$path){
  for($hop = 0; $hop -lt 32; $hop++){
    $dir = [IO.DirectoryInfo]::new($path)
    if(-not $dir.Exists){ throw '找不到目录' }
    $suffix = ''
    while($dir -and -not ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){
      $suffix = [IO.Path]::Combine($dir.Name, $suffix)
      $dir = $dir.Parent
    }
    if(-not $dir){ return [IO.Path]::GetFullPath($path) }
    $targets = @((Get-Item -LiteralPath $dir.FullName -Force).Target)
    if(-not $dir.Parent -or $targets.Count -ne 1 -or -not $targets[0]){ throw '不能确定目录联接的目标' }
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($dir.Parent.FullName, $targets[0], $suffix))
  }
  throw '目录联接层数过多'
}
function Test-UpgradeCopy([string]$path){
  for($dir = [IO.DirectoryInfo]::new($path); $dir; $dir = $dir.Parent){
    if($dir.Name -eq '_upgrade-prev'){ return $true }
    $here = $dir.FullName
    if([IO.File]::Exists([IO.Path]::Combine($here, 'backup-ok.txt')) -and
       [IO.Directory]::Exists([IO.Path]::Combine($here, 'root'))){ return $true }
    # 也识别其它版本或改过名字的升级包。普通安装目录可以恰好叫 payload。
    if([IO.Directory]::Exists([IO.Path]::Combine($here, 'payload')) -and
       ([IO.File]::Exists([IO.Path]::Combine($here, '_upgrade.ps1')) -or
        [IO.File]::Exists([IO.Path]::Combine($here, 'payload-manifest.txt')))){ return $true }
  }
  return $false
}
try {
  $conflict = (Test-UpgradeOverlap $Old $Root) -or (Test-UpgradeCopy $Old)
  if(-not $conflict){
    $installPath = Get-UpgradeDirectory $Old
    $packagePath = Get-UpgradeDirectory $Root
    $conflict = (Test-UpgradeOverlap $installPath $packagePath) -or (Test-UpgradeCopy $installPath)
    # 升级包可能是经目录联接打开的，payload 也可能单独指向安装目录。
    if(-not $conflict -and [IO.Directory]::Exists($PayloadDir)){
      $conflict = Test-UpgradeOverlap $installPath (Get-UpgradeDirectory $PayloadDir)
    }
  }
} catch {
  L '    [选错了] 无法核对安装目录和升级包的位置。请确认两个文件夹都存在，并选择实际路径。未做任何改动。'
  exit 2
}
if($conflict){
  L '    [选错了] 请将升级包完整解压到安装目录以外的独立文件夹。两个文件夹不能相同，也不能相互包含。'
  L '    请选择平时启动 OwlAgent 的原安装目录，勿选升级包、payload 或 _upgrade-prev 内的程序副本。未做任何改动。'
  exit 2
}
# 误留了另一版的启动器时，不能仅凭名称就让两种包相互覆盖。允许桌面版有自己的 cert 目录。
$desktopFound = [IO.File]::Exists((Join-Path $Old '启动 OwlAgent.cmd'))
$cloudFound = $false
foreach($name in '启动 OwlAgent-云服务器.cmd', '启动 OwlAgent-云服务器版.cmd', '启动 OwlAgent-HTTPS反向代理.cmd', '启动 OwlAgent-HTTPS域名版.cmd', 'cloud-supervisor.ps1', 'owlagent-https-proxy.js'){
  if([IO.File]::Exists((Join-Path $Old $name))){ $cloudFound = $true; break }
}
if($desktopFound -and $cloudFound){
  L '    [选错了] 这个文件夹同时有桌面版和云服务器版的启动文件。请核对原安装目录和升级包版本，未做任何改动。'
  exit 2
}
# 云端包的启动器改过名，已经装出去的还是旧名字：旧名字 → 新名字。
#   只认新名字在本升级包里的，否则桌面版升级包会把云端安装当成自己的，盖上桌面版的程序。
$RenamedFrom = [ordered]@{ '启动 OwlAgent-云服务器版.cmd' = '启动 OwlAgent-云服务器.cmd'; '启动 OwlAgent-HTTPS域名版.cmd' = '启动 OwlAgent-HTTPS反向代理.cmd' }
foreach($n in @($RenamedFrom.Keys)){ if(-not (Test-Path -LiteralPath (Join-Path $PayloadDir $RenamedFrom[$n]))){ $RenamedFrom.Remove($n) } }
$StartNames = @($Primary) + @($RenamedFrom.Keys | Where-Object { $RenamedFrom[$_] -eq $Primary })
function Get-StartName { return ($StartNames | Where-Object { Test-Path -LiteralPath (Join-Path $Old $_) -PathType Leaf } | Select-Object -First 1) }
function Show-OwlStartHint([switch]$Cancelled) {
  $name = Get-StartName
  if($Primary -eq '启动 OwlAgent-云服务器.cmd'){
    if($Cancelled){ L '    如果服务已停止，需要重新启动时请先核对原访问方式。' }
    L '    请沿用原访问方式。'
    $secure = '启动 OwlAgent-HTTPS反向代理.cmd', '启动 OwlAgent-HTTPS域名版.cmd' |
      Where-Object { Test-Path -LiteralPath (Join-Path $Old $_) -PathType Leaf } | Select-Object -First 1
    if($secure){ L ('    HTTPS 请双击「' + $secure + '」启动。') }
    else { L '    HTTPS 用户请先核对原 HTTPS 入口，请勿改用明文 HTTP。' }
    L ('    明文 HTTP 仅限可信隔离网络。原来使用明文 HTTP 时，双击「' + $name + '」启动。')
  } elseif($Cancelled){
    L ('    它也可能已经停下了。想接着用但打不开时，双击「' + $name + '」启动。')
  } else {
    L ('    现在可以像平时一样，双击「' + $name + '」启动使用。')
  }
}
# 中断可能恰好发生在写启动器时。先认目录，再核对中断记录和完整备份，不能单凭目录名放行。
$missingStart = -not (Get-StartName)
$otherKind = if($Primary -eq '启动 OwlAgent.cmd'){ $cloudFound } else { $desktopFound }
$canRecoverStart = $missingStart -and -not $otherKind -and [IO.File]::Exists((Join-Path $Old '_upgrade-prev\upgrade-in-progress.txt'))
$okInstall = (Test-Path -LiteralPath (Join-Path $Old 'app') -PathType Container) -and (Test-Path -LiteralPath (Join-Path $Old 'runtime') -PathType Container) -and (-not $missingStart -or $canRecoverStart)
if(-not $okInstall){
  L ''
  L "    [选错了] 这个文件夹不像「$KindLabel OwlAgent」的安装目录："
  L "        $Old"
  L "    正确的安装目录里应同时有：app、runtime 和「$Primary」"
  L '    （就是你平时双击启动 OwlAgent 的那个文件夹）。'
  L '    请重新运行并选对文件夹。未做任何改动。'
  exit 2
}

L "    已找到安装目录："
L "        $Old"
L ''

# 2.1) 同一个安装目录一次只许一个窗口在换。两份一起跑会互相占文件，还会把换到一半的程序当成旧版备份下来。
#   互斥量随进程结束由系统收走，不留文件。上一份被强行关掉的（Abandoned）算拿到了；别的账号建的（拒绝访问）算正被占用；
#   其余原因说明互斥量在这台机器上用不了，不因此挡住升级。
$OldFull = $Old.TrimEnd('\')
$gotLock = $true
try {
  $sha = [Security.Cryptography.SHA256]::Create()
  $lockId = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($installPath.TrimEnd('\').ToLowerInvariant()))).Replace('-', '')
  $UpgradeLock = New-Object System.Threading.Mutex($false, ('Global\OwlAgent-Upgrade-' + $lockId))
  $gotLock = $UpgradeLock.WaitOne(0)
} catch {
  $why = $_.Exception; while($why.InnerException){ $why = $why.InnerException }
  $gotLock = -not ($why -is [System.UnauthorizedAccessException])
}
if(-not $gotLock){
  L '    [已停下] 另一个窗口正在升级这个文件夹，请等它结束。这个窗口没有做任何改动。'
  exit 5
}

# 2.15) 升级前的程序备份在 _upgrade-prev，旁边有两份小记录：
#   backup-ok.txt            备份是完整的，写着是哪一版。备份开始前先删、全部做完才写；「换回上一版」只认它。
#   upgrade-in-progress.txt  正在换程序文件。下次运行时它还在，说明上次没换完，现在的程序可能一半新一半旧，不能拿去备份。
$PrevDir    = Join-Path $Old '_upgrade-prev'
$BackupMark = Join-Path $PrevDir 'backup-ok.txt'
$RetiredMark = Join-Path $PrevDir 'backup-retired.txt'
$BusyFile   = Join-Path $PrevDir 'upgrade-in-progress.txt'
function Read-Note([string]$path){
  $note = @{}
  try { foreach($ln in @(Get-Content -LiteralPath $path -Encoding UTF8)){ $eq = ([string]$ln).IndexOf('='); if($eq -gt 0){ $note[$ln.Substring(0, $eq)] = $ln.Substring($eq + 1) } } } catch {}
  return $note
}
function Write-AtomicFile([string]$path, [byte[]]$bytes){
  # 先在同目录写完再替换。中断时不能把版本记录、备份归属和停止标记截成半行。
  $tmp = $path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $created = $false
  try {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    $file = [IO.File]::Open($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $created = $true
    try {
      $file.Write($bytes, 0, $bytes.Length)
      $file.Flush($true)
    } finally { $file.Dispose() }
    if([IO.File]::Exists($path)){
      [IO.File]::Replace($tmp, $path, [System.Management.Automation.Language.NullString]::Value)
    } else { [IO.File]::Move($tmp, $path) }
    return $true
  } catch { return $false }
  finally { if($created){ try { [IO.File]::Delete($tmp) } catch {} } }
}
function Write-Note([string]$path, $pairs){
  $body = (@($pairs.Keys | ForEach-Object { $_ + '=' + $pairs[$_] }) -join "`r`n") + "`r`n"
  return Write-AtomicFile $path ([Text.Encoding]::UTF8.GetBytes([char]0xFEFF + $body))
}
function Remove-Note([string]$path){
  try { if(Test-Path -LiteralPath $path){ Remove-Item -LiteralPath $path -Force }; return $true } catch { return $false }
}
# 启动器和云端看护都尊重中断标记。短时占用先重试，仍未收走时保留停止标记和重试入口。
function Clear-UpgradeMarker {
  for($attempt = 0; $attempt -lt 3; $attempt++){
    if(Remove-Note $BusyFile){ return }
    if($attempt -lt 2){ Start-Sleep -Milliseconds 150 }
  }
  L ('    [已停下] 无法清除升级中断标记。请检查文件夹权限或占用情况，重新运行「' + $(if($Rollback){ '换回上一版.cmd' } else { '一键升级.cmd' }) + '」后再启动。')
  exit 1
}
# Keep separately installed components out of backup, mirror and rollback.
$componentFolders = @('本地多模态','vendor','engine\owlagent_engine\plugins\showcase_promo\fonts')
function Get-ComponentExclusions($src,$dst) {
  foreach($folder in $componentFolders) { Join-Path $src $folder; Join-Path $dst $folder }
}
# app 与 runtime 里每个程序文件的大小（不含可选组件）：相对路径 → 字节。
function Get-ProgramSizes([string]$dir, [switch]$Required){
  $onError = if($Required){ 'Stop' } else { 'SilentlyContinue' }
  $sizes = @{}
  $optionalRoots = @($componentFolders | ForEach-Object { (Join-Path $dir ('app\' + $_)) + [IO.Path]::DirectorySeparatorChar })
  foreach($sub in @('app', 'runtime')){
    foreach($f in @(Get-ChildItem -LiteralPath (Join-Path $dir $sub) -Recurse -File -Force -ErrorAction $onError)){
      $optional = $false
      foreach($prefix in $optionalRoots){ if($f.FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)){ $optional = $true; break } }
      if(-not $optional){ $sizes[$f.FullName.Substring($dir.TrimEnd('\').Length + 1).Replace('\', '/')] = $f.Length }
    }
  }
  return $sizes
}
function Get-TotalBytes($sizes){ return [int64]($sizes.Values | Measure-Object -Sum).Sum }
# 时区必须写明。先限定语法，防止 .NET 按本机习惯补时区、修正文本或舍入额外的小数位。
function ConvertTo-When($text){
  if($text -isnot [string] -or $text -cnotmatch '\A[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,7})?(?:[Zz]|[+-][0-9]{2}:[0-5][0-9])\z'){ return $null }
  $d = [DateTimeOffset]::MinValue
  if([DateTimeOffset]::TryParseExact($text.ToUpperInvariant(), "yyyy-MM-dd'T'HH:mm:ss.FFFFFFFK",
      [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$d)){ return $d }
  return $null
}
function Get-VersionTimes($meta, [switch]$LegacyCommit){
  $commit = $null
  if($meta.ContainsKey('commitTime')){
    $value = $meta['commitTime']
    if($value -isnot [string]){ throw 'commitTime 类型错误' }
    # 按长度识别空字符串，避免字符串比较时把零宽字符当成空值。
    if($value.Length){
      $commit = ConvertTo-When $value
      if($null -eq $commit){ throw 'commitTime 无效' }
    }
  }
  $built = ConvertTo-When $meta['builtAt']
  # 早期安装记录可能只写提交时间。带有显式 builtAt 的记录一律要核实该值。
  if($null -eq $built -and -not ($LegacyCommit -and $commit -and -not $meta.ContainsKey('builtAt'))){ throw 'builtAt 无效或缺失' }
  return @{ builtAt = $built; commitTime = $commit; commit = $meta['commit'] }
}
function Read-VersionTimes([string]$path, [switch]$LegacyCommit){
  try { $attr = [IO.File]::GetAttributes($path) }
  catch [IO.FileNotFoundException] { return $null }
  catch [IO.DirectoryNotFoundException] { return $null }
  if($attr -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)){ throw '版本记录应为普通文件' }
  # PowerShell 7 的 ConvertFrom-Json 会把时间字符串变成 DateTime，再转文本会丢失时区与小数。
  # .NET 的 JSON 读取器保留原值和类型，也能识别重复字段。在 Windows PowerShell 5.1 中先加载系统程序集。
  if(-not ('System.Runtime.Serialization.Json.JsonReaderWriterFactory' -as [type])){ Add-Type -AssemblyName System.Runtime.Serialization -ErrorAction Stop }
  $raw = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false, $true))
  # 先检查整份记录，防止读取器把相邻的两个对象拼成一个。日期不用此处的自动转换值。
  [void](ConvertFrom-Json -InputObject $raw -ErrorAction Stop)
  $reader = [System.Runtime.Serialization.Json.JsonReaderWriterFactory]::CreateJsonReader(
    [Text.Encoding]::UTF8.GetBytes($raw), [Xml.XmlDictionaryReaderQuotas]::new())
  try { $doc = [Xml.XmlDocument]::new(); $doc.Load($reader) } finally { $reader.Dispose() }
  if($doc.DocumentElement.GetAttribute('type') -ne 'object'){ throw '版本记录格式错误' }
  $meta = @{}
  foreach($entry in $doc.SelectNodes('/root/*')){
    $name = $entry.LocalName
    if($name -in 'builtAt','commitTime'){
      if($meta.ContainsKey($name) -or $entry.GetAttribute('type') -ne 'string'){ throw '时间字段重复或类型错误' }
      $meta[$name] = $entry.InnerText
    } elseif($name -eq 'commit' -and $entry.GetAttribute('type') -eq 'string'){
      $meta['commit'] = $entry.InnerText
    }
  }
  return Get-VersionTimes $meta -LegacyCommit:$LegacyCommit
}
function Test-VersionMatchesBuild($stamp, $build){
  if(-not $stamp -or -not $build){ return $false }
  # 正式包的打包时间可能比程序编译时间晚几分钟。两边都有提交号时以提交号为准。
  if(-not [string]::IsNullOrWhiteSpace($stamp.commit) -and -not [string]::IsNullOrWhiteSpace($build.commit)){
    return $stamp.commit -ceq $build.commit
  }
  return $stamp.builtAt -and $stamp.builtAt.UtcTicks -eq $build.builtAt.UtcTicks
}
function Get-Downgrade($installed, $incoming){
  if(-not $incoming -or -not $installed){ return $null }
  $oldTime = $installed.commitTime
  $newTime = $incoming.commitTime
  if(-not $oldTime -or -not $newTime -or ($oldTime.UtcTicks -eq $newTime.UtcTicks -and $installed.builtAt)){
    if(-not $installed.builtAt){ return $null }
    $oldTime = $installed.builtAt
    $newTime = $incoming.builtAt
  }
  if($newTime.UtcTicks -ge $oldTime.UtcTicks){ return $null }
  $pattern = 'yyyy-MM-dd HH:mm:ss.FFFFFFF zzz'
  $locale = [Globalization.CultureInfo]::InvariantCulture
  return '升级包是 ' + $newTime.ToString($pattern, $locale) + ' 的版本，你装的是 ' + $oldTime.ToString($pattern, $locale) + ' 的版本'
}
# 目录里的程序是哪一版：看后端的构建记录，没有就看主程序文件的打包时间。
function Get-VersionLabel([string]$dir){
  $when = $null; $commit = ''
  try {
    $bi = Read-VersionTimes (Join-Path $dir 'app\apps\backend\dist\build-info.json')
    if($bi){ $commit = [string]$bi.commit; $when = $bi.builtAt }
  } catch {}
  if(-not $when){ try { $when = [DateTimeOffset](Get-Item -LiteralPath (Join-Path $dir 'app\apps\backend\dist\index.js')).LastWriteTime } catch {} }
  if(-not $when){ return '版本不详' }
  return ($when.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss.fff') + ' 打包的版本' + $(if($commit){ '（' + $commit + '）' } else { '' }))
}
# 备份核对包括程序、运行时、根目录启动文件和换回时需要移除的文件名。
function Get-ProgramHash($sha, [string]$path){
  $file = [IO.File]::OpenRead($path)
  try { return [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') }
  finally { $file.Dispose() }
}
function Get-BackupDigest($sizes, [string]$added, [string]$folder = $PrevDir, [switch]$CompareSource){
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $root = Join-Path $folder 'root'
    [string[]]$names = @($sizes.Keys) + @(Get-ChildItem -LiteralPath $root -File -Force | ForEach-Object { 'root/' + $_.Name })
    [Array]::Sort($names, [StringComparer]::Ordinal)
    $index = [Text.StringBuilder]::new()
    [void]$index.Append($added).Append([char]10)
    foreach($name in $names){
      $hash = Get-ProgramHash $sha ([IO.Path]::Combine($folder, $name))
      if($CompareSource){
        $rel = if($name.StartsWith('root/')){ $name.Substring(5) } else { $name }
        if($hash -ne (Get-ProgramHash $sha ([IO.Path]::Combine($Old, $rel)))){ throw "备份与原件不一致 $rel" }
      }
      [void]$index.Append($hash).Append(' ').Append($name).Append([char]10)
    }
    return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($index.ToString()))).Replace('-', '')
  } finally { $sha.Dispose() }
}
function Test-Backup {
  if($Interrupted -and $BusyNote['hasBackup'] -eq '0'){ return $false }
  if(-not $BackupNote['version'] -or $BackupNote['files'] -ne [string]$PrevSizes.Count -or
     $BackupNote['bytes'] -ne [string](Get-TotalBytes $PrevSizes)){ return $false }
  $root = Join-Path $PrevDir 'root'
  if(-not @($StartNames | Where-Object { [IO.File]::Exists([IO.Path]::Combine($root, $_)) }).Count){ return $false }
  # 兼容早期格式。它没有内容摘要，仍要核对文件数、字节总数和启动器。
  if(-not $BackupNote.ContainsKey('format') -and -not $BackupNote.ContainsKey('digest')){ return $true }
  if($BackupNote['format'] -ne 'owlagent-backup-v2' -or $BackupNote['digest'] -notmatch '^[A-Fa-f0-9]{64}$'){ return $false }
  try { return $BackupNote['digest'] -eq (Get-BackupDigest $PrevSizes $BackupNote['added']) }
  catch { return $false }
}
# 不能把链接到用户目录的 app、runtime 或备份目录当成可替换的程序目录。
foreach($part in @('app','runtime','_upgrade-prev','_upgrade-prev/app','_upgrade-prev/runtime','_upgrade-prev/root')){
  $item = Get-Item -LiteralPath ([IO.Path]::Combine($Old, $part)) -Force -ErrorAction SilentlyContinue
  if($item -and (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))){
    L "    [已停下] 程序或备份目录是链接或已被其他文件占用，请检查 $part。未替换程序。"
    exit 1
  }
}
# /MIR 会移除来源中没有的条目。先核对当前程序、早期备份和升级来源。
# 只列 app 的直接子项，识别空文件、隐藏目录与链接，避免访问个人资料。
function Assert-NoPortableData([string]$base) {
  $appPath = Join-Path $base 'app'
  if(-not [IO.Directory]::Exists($appPath)){ return }
  foreach($entry in [IO.Directory]::EnumerateFileSystemEntries($appPath)){
    if([IO.Path]::GetFileName($entry) -in 'portable.flag','data'){
      throw "发现便携标记或数据：$entry。请先备份当前安装和上一版，核对并迁移资料。不要直接删除。"
    }
  }
}
function Confirm-ProgramFolders {
  try {
    Assert-NoPortableData $Old
    Assert-NoPortableData $PrevDir
    if(-not $Rollback){ Assert-NoPortableData $PayloadDir }
  } catch {
    L ('    [已停下] ' + $_.Exception.Message)
    exit 1
  }
}
Confirm-ProgramFolders
$BackupNote  = Read-Note $BackupMark
$PrevSizes   = Get-ProgramSizes $PrevDir
$Interrupted = Test-Path -LiteralPath $BusyFile
$BusyNote    = Read-Note $BusyFile
$BackupGood  = Test-Backup
if($missingStart){
  if(-not $Interrupted -or $BusyNote['hasBackup'] -ne '1' -or -not $BackupGood -or $BackupNote['format'] -ne 'owlagent-backup-v2'){
    L '    [选错了] 安装目录缺少主启动器，无法核实中断记录和对应版本的完整备份。未做任何改动。'
    exit 2
  }
  L '    [提示] 上次操作中断，主启动器缺失。已核对备份，将从备份中读取原来的端口设置。'
}

# 2.2) 三道保险（2026-09-16）之一·先核对升级包本身：停旧版、动任何文件之前，逐个核对 payload 与打包时的清单
#   （升级包根目录的 payload-manifest.txt·打包时由 _upgrade-manifest.ps1 生成）。解压没完、被杀毒软件删了文件、下载截断，
#   都在这里拦下——否则镜像会把「升级包里缺的文件」在你的安装里也删掉，程序就坏了。
#   缺清单本身也算不完整：绝不因为清单不见了就跳过核对（那样删掉清单就能绕过这道闸）。
$ManifestFile = Join-Path $Root 'payload-manifest.txt'
function Read-UpgradeManifest([string]$path){
  $m = @{ Meta = @{}; Sizes = @{}; Sha = @{} }
  foreach($ln in @(Get-Content -LiteralPath $path -Encoding UTF8)){
    if(-not $ln -or $ln.StartsWith('#')){ continue }
    $tab = $ln.IndexOf("`t")
    if($ln.StartsWith('size=') -and $tab -gt 5){
      $rel = $ln.Substring($tab + 1)
      if($m.Sizes.ContainsKey($rel)){ throw "重复的文件条目 $rel" }
      $m.Sizes[$rel] = [int64]$ln.Substring(5, $tab - 5)
      continue
    }
    if($ln.StartsWith('sha256=') -and $tab -gt 7){
      $rel = $ln.Substring($tab + 1)
      if($m.Sha.ContainsKey($rel)){ throw "重复的文件摘要 $rel" }
      $m.Sha[$rel] = $ln.Substring(7, $tab - 7)
      continue
    }
    $eq = $ln.IndexOf('=')
    if($eq -le 0 -or $m.Meta.ContainsKey($ln.Substring(0, $eq))){ throw '清单条目不完整或重复' }
    $m.Meta[$ln.Substring(0, $eq)] = $ln.Substring($eq + 1)
  }
  return $m
}
function Get-PayloadProblems($m){
  $probs = New-Object System.Collections.Generic.List[string]
  # 文件未解压完整时，清单的后半截也可能恰好少了。先对总数和必要入口，再核对实际目录。
  if($m.Meta['files'] -ne [string]$m.Sizes.Count -or $m.Meta['bytes'] -ne [string](Get-TotalBytes $m.Sizes)){
    $probs.Add('清单里的文件数或字节总数不符')
  }
  foreach($entry in @($Primary, 'app/apps/backend/dist/index.js', 'runtime/node/node.exe')){
    if(-not $m.Sizes.ContainsKey($entry)){ $probs.Add('清单缺少必要文件 ' + $entry) }
  }
  $have = @{}
  foreach($f in @(Get-ChildItem -LiteralPath $PayloadDir -Recurse -File -Force -ErrorAction SilentlyContinue)){
    $have[$f.FullName.Substring($PayloadDir.Length + 1).Replace('\', '/')] = $f.Length
  }
  foreach($rel in $have.Keys){
    if(-not $m.Sizes.ContainsKey($rel)){ $probs.Add('升级包中有清单以外的文件 ' + $rel) }
  }
  foreach($rel in @($m.Sizes.Keys)){
    if(-not $have.ContainsKey($rel)){ $probs.Add('缺文件：' + $rel) }
    elseif([int64]$have[$rel] -ne [int64]$m.Sizes[$rel]){ $probs.Add('大小不对：' + $rel) }
  }
  foreach($rel in @($m.Sha.Keys)){
    if(-not $m.Sizes.ContainsKey($rel) -or -not $have.ContainsKey($rel)){
      $probs.Add('找不到摘要对应的文件 ' + $rel)
      continue
    }
    $p = Join-Path $PayloadDir ($rel.Replace('/', '\'))
    if((Test-Path -LiteralPath $p -PathType Leaf) -and ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash -ne $m.Sha[$rel])){ $probs.Add('内容不对：' + $rel) }
  }
  return ,$probs
}
$Manifest = $null
if($Rollback){
  if(-not $BackupGood){
    L '    [不能换回] 没有找到完整的旧版备份，没有做任何改动。'
    L '    上次升级没有做备份、备份没做完，或者备份被动过，都会这样。请保留原安装目录，不要用完整包覆盖。'
    L '    若上次升级中断，可用同一版本的「一键升级.cmd」补齐新版。这不能恢复没有备份的旧版。'
    L '    需要重新安装时，请先停止程序并另存 data 和 cert（如有），再把完整包解压到新的空文件夹。'
    exit 1
  }
  if(-not $BackupNote.ContainsKey('digest')){ L '    [提示] 此早期备份没有内容摘要。已核对程序文件数、字节总数和启动器是否存在。' }
  # 换完照备份里的文件逐个核对，和升级走同一段。
  $Manifest = @{ Meta = @{}; Sizes = $PrevSizes; Sha = @{} }
} else {
  L '    [检查] 正在核对升级包是否完整（动你的安装之前先查）……'
  $PayloadProblems = New-Object System.Collections.Generic.List[string]
  if(-not (Test-Path -LiteralPath $ManifestFile)){
    $PayloadProblems.Add('升级包里缺文件清单 payload-manifest.txt')
  } else {
    try { $Manifest = Read-UpgradeManifest $ManifestFile } catch { $PayloadProblems.Add('文件清单读不出来：' + $_.Exception.Message) }
    if($Manifest){
      if($Manifest.Meta['format'] -ne 'owlagent-upgrade-manifest-v1' -or $Manifest.Sizes.Count -eq 0){ $PayloadProblems.Add('文件清单格式不对') }
      else { foreach($x in (Get-PayloadProblems $Manifest)){ $PayloadProblems.Add($x) } }
    }
  }
  if($PayloadProblems.Count -gt 0){
    L ''
    L ('    [升级包不完整] 发现 ' + $PayloadProblems.Count + ' 处问题，已停下（你的安装一个文件都没动）：')
    foreach($x in @($PayloadProblems | Select-Object -First 8)){ L ('        · ' + $x) }
    if($PayloadProblems.Count -gt 8){ L ('        · ……另有 ' + ($PayloadProblems.Count - 8) + ' 处') }
    L '    多半是压缩包没解压完整、或被杀毒软件删了文件。请重新下载升级包，完整解压到一个新文件夹后再运行。'
    exit 3
  }
  L ('    [OK] 升级包完整（' + $Manifest.Sizes.Count + ' 个文件逐个核对过）。')
}

# 2.3) 三道保险之二·认版本、防误降级：把新版装成旧版多半是拿错了升级包——默认停下问清楚。
#   升级清单和已安装的版本记录先比提交时间，两边不全或相同时再比打包时间。
#   写入升级记录可能失败，还要交叉核对两份程序自己的构建时间。只有缺少相应元数据才沿用主文件时间判断。
$InstalledVerFile = Join-Path $Old 'owlagent-version.json'
$Downgrade = $null
$Uncertain = $false
if(-not $Rollback){
  $buildInfo = 'app\apps\backend\dist\build-info.json'
  try {
    $incoming = Get-VersionTimes $Manifest.Meta
    $payloadBuild = Read-VersionTimes (Join-Path $PayloadDir $buildInfo)
  } catch {
    L '    [升级包不完整] 版本时间缺失或无效。请重新下载完整的升级包，未做任何改动。'
    exit 3
  }
  try {
    $installed = Read-VersionTimes $InstalledVerFile -LegacyCommit
    try { $installedBuild = Read-VersionTimes (Join-Path $Old $buildInfo) } catch {
      # 断电时构建记录也可能只复制了一半。只有通过核对的旧版备份才可用于恢复判断。
      if(-not ($Interrupted -and $BackupGood)){ throw }
      $installedBuild = Read-VersionTimes (Join-Path $PrevDir $buildInfo)
      if(-not $installedBuild){ throw }
    }
  } catch {
    L '    [已停下] 无法核对已安装的版本时间。请保留程序和备份，核对 owlagent-version.json 和后端 build-info.json，未做任何改动。'
    exit 4
  }
  $Downgrade = Get-Downgrade $installed $incoming
  $haveBuilds = $installedBuild -and $payloadBuild
  if(-not $Downgrade -and $haveBuilds){
    # 提交先后明确且两份记录都对应实际程序时，不让反向的编译时间推翻提交顺序。
    $knownOrder = $installed -and $installed.commitTime -and $incoming.commitTime -and
      $installed.commitTime.UtcTicks -ne $incoming.commitTime.UtcTicks -and
      (Test-VersionMatchesBuild $installed $installedBuild) -and (Test-VersionMatchesBuild $incoming $payloadBuild)
    if(-not $knownOrder){ $Downgrade = Get-Downgrade $installedBuild $payloadBuild }
  }
  if($installed -and -not $installed.builtAt -and -not $incoming.commitTime -and -not $haveBuilds){
    # 早期记录若只有提交时间，不能与打包时间混比，也不能默认同意一次可能的降级。
    $Uncertain = $true
    $Downgrade = '现有记录仅有提交时间，升级包只有打包时间，无法确认版本先后'
  }
  if(-not $installed -and -not $haveBuilds){
    $newMain = Join-Path $PayloadDir 'app\apps\backend\dist\index.js'
    $oldMain = Join-Path $Old 'app\apps\backend\dist\index.js'
    if((Test-Path -LiteralPath $newMain) -and (Test-Path -LiteralPath $oldMain)){
      $tNew = (Get-Item -LiteralPath $newMain).LastWriteTimeUtc
      $tOld = (Get-Item -LiteralPath $oldMain).LastWriteTimeUtc
      if(($tOld - $tNew).TotalHours -gt 1){
        $Downgrade = '升级包里的程序打包于 ' + $tNew.ToLocalTime().ToString('yyyy-MM-dd HH:mm') + '，比你装的（' + $tOld.ToLocalTime().ToString('yyyy-MM-dd HH:mm') + '）还旧'
      }
    }
  }
}
if($Downgrade){
  L ''
  if($Uncertain){ L ('    [注意·可能降级] ' + $Downgrade + '。继续可能换回旧版。') }
  else { L ('    [注意·这是降级] ' + $Downgrade + '。继续会把程序换回旧版。') }
  if($env:OWLAGENT_UPGRADE_ALLOW_DOWNGRADE -eq '1'){
    L '    已按 OWLAGENT_UPGRADE_ALLOW_DOWNGRADE=1 继续降级（你的数据照样原样保留）。'
  } elseif(-not $Yes){
    $ans = Read-Host '    确认要降级请输入 DOWNGRADE 后回车；直接回车＝不升级（什么都不改）'
    if($ans -cne 'DOWNGRADE'){ L '    [已取消] 没有降级，未做任何改动。多半是拿错了升级包——请下载最新的升级包。'; exit 4 }
  } else {
    L '    [已停下] 无人值守模式不自动降级，未做任何改动。确需降级请设置 OWLAGENT_UPGRADE_ALLOW_DOWNGRADE=1 后重跑。'
    exit 4
  }
}

# 2.5) 读出旧启动器里的端口设置（只读，不改任何文件）。
#   【发现 28】云端部署说明第六/七节教用户在启动器里改 OWLAGENT_PORT / OWLAGENT_HTTPS_PORT / OWLAGENT_HTTP_PORT；
#   第 4 步却要把启动器整份换成新版——不先记下来，用户的端口就被悄悄改回出厂默认：IP 版外网连不上，
#   HTTPS 版（多半因 443 被别的服务占着才改）起不来、窗口里无限自动重启，而升级提示还说「无需重新配置」。
#   这里记两样：① 会被新版覆盖的启动器里「合法且与出厂默认不同」的端口 → 第 4 步写回新启动器（其余内容一律新版）；
#   ② 所有旧启动器里出现过的端口 → 第 3 步按用户真实端口去停服务（发现 17：端口从已安装的启动器里读，不再写死 8787）。
#   只认数字端口 1-65535（HTTP 跳转端口另允许 0＝关闭）；rem / :: 注释行与 echo 行不算；同一变量以最后一次 set 为准（与 cmd 一致）。
#   按 Latin1「一字节一字符」读写：启动器是 UTF-8 带/不带 BOM、还是被记事本另存成 ANSI，那几行 ASCII 都原样读得出；
#   写回时除了那几个数字，其余字节（BOM、中文、CRLF）分毫不动。
$PortDefaults = [ordered]@{ 'OWLAGENT_PORT' = '8787'; 'OWLAGENT_HTTPS_PORT' = '443'; 'OWLAGENT_HTTP_PORT' = '80' }
$Latin1       = [Text.Encoding]::GetEncoding(28591)
function Test-PortValue([string]$var, [string]$val){
  if($val -notmatch '^\d{1,5}$'){ return $false }
  $n = [int]$val
  if($n -gt 65535){ return $false }
  if($n -eq 0){ return ($var -eq 'OWLAGENT_HTTP_PORT') }
  return $true
}
function Read-LauncherPorts([string]$path){
  $last = @{}
  try { $text = $Latin1.GetString([IO.File]::ReadAllBytes($path)) } catch { return $last }
  foreach($ln in ($text -split "`n")){
    $t = $ln.Trim().TrimStart('@').Trim()
    if($t -match '(?i)^(rem(\s|$)|::|echo(\s|\.|:|$))'){ continue }
    # 桌面启动器只在复用已有进程时采用它的端口。升级和换回旧版都要读取上面的固定配置。
    if($t -match '^if\s+defined\s+START_PORT\s+set\s+"?OWLAGENT_PORT=%START_PORT%"?$'){ continue }
    foreach($var in $PortDefaults.Keys){
      $m = [regex]::Match($t, '(?i)(^|[\s&(])set\s+"?' + $var + '=([^"&|<>)]*)')
      if($m.Success){ $last[$var] = $m.Groups[2].Value.Trim() }
    }
  }
  return $last
}
$NewRoot      = if($Rollback){ Join-Path $PrevDir 'root' } else { $PayloadDir }    # 第 4.5 步从这里取根目录的程序文件
$Renamed      = if($Rollback){ @{} } else { $RenamedFrom }                          # 换回旧版时，旧名字的启动器原样放回去
# Copy-Item 遇到同名目录会往里面写。先查每个目标，也要检查换回时会收走的新增文件。
function Assert-RootFile([string]$path, [switch]$Probe){
  try { $attr = [IO.File]::GetAttributes($path) }
  catch [IO.FileNotFoundException] { return }
  catch [IO.DirectoryNotFoundException] { return }
  if($attr -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)){ throw "同名目录或链接：$path" }
  if($Probe){
    $handle = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $handle.Dispose()
  }
}
$RootFiles = @(Get-ChildItem -LiteralPath $NewRoot -File -Force)
$RootNames = @($RootFiles | ForEach-Object { $_.Name }) + @($Renamed.Keys)
function Confirm-RootFiles {
  try {
    foreach($f in $RootFiles){ Assert-RootFile $f.FullName }
    $names = $RootNames
    if($Rollback){ $names += @(([string]$BackupNote['added']) -split '\|') + @('owlagent-version.json') }
    foreach($name in $names){
      if(-not $name){ continue }
      if([IO.Path]::GetFileName($name) -ne $name -or $name.TrimEnd(' ','.') -ne $name -or $name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0){ throw '备份中的根文件名无效' }
      Assert-RootFile (Join-Path $Old $name) -Probe
    }
  } catch {
    L ('    [已停下] 无法替换根目录程序文件。请检查同名目录、链接、权限和文件占用，未替换程序。' + $_.Exception.Message)
    exit 1
  }
}
Confirm-RootFiles
$Custom       = @{}    # 文件名（按新名字）→ { 变量 = 用户值 }：只收「会被新版覆盖、合法、且与出厂默认不同」的
$CustomList   = @()    # 给用户看的清单
$BadPorts     = @()    # 旧值不是合法端口：不写回（写回会让新启动器坏掉），结尾如实提醒
$BackendPorts = @()    # 各旧启动器里的后端端口（停服务用）
$SeenPorts    = @()    # 各旧启动器里出现过的全部合法端口（停服务用；0＝关闭，不算）
$MainPort     = $null  # 主启动器里的后端端口
$portFiles = @(Get-ChildItem -LiteralPath $Old -File -Force)
if($missingStart){
  $portFiles += @(Get-ChildItem -LiteralPath (Join-Path $PrevDir 'root') -File -Force | Where-Object { $_.Name -in $StartNames })
}
foreach($f in $portFiles){
  if($f.Extension -ne '.cmd'){ continue }
  $vals = Read-LauncherPorts $f.FullName
  # 改过名的启动器，端口记到新名字上：云端看护只从新名字那份里读端口。新旧两份都在时以新的为准。
  $asName = if($Renamed.Contains($f.Name)){ $Renamed[$f.Name] } else { $f.Name }
  $outdated = $asName -ne $f.Name -and (Test-Path -LiteralPath (Join-Path $Old $asName))
  $willReplace = -not $outdated -and (Test-Path -LiteralPath (Join-Path $NewRoot $asName))
  foreach($var in $PortDefaults.Keys){
    if(-not $vals.ContainsKey($var)){ continue }
    $v = [string]$vals[$var]
    if(-not (Test-PortValue $var $v)){
      if($willReplace){ $BadPorts += ('「' + $f.Name + '」里 ' + $var + '=' + $v) }
      continue
    }
    $n = [string][int]$v
    if($n -ne '0' -and $SeenPorts -notcontains $n){ $SeenPorts += $n }
    if($var -eq 'OWLAGENT_PORT'){
      if($BackendPorts -notcontains $n){ $BackendPorts += $n }
      if($asName -eq $Primary -and -not $outdated){ $MainPort = $n }
    }
    if($willReplace -and $n -ne $PortDefaults[$var]){
      if(-not $Custom.ContainsKey($asName)){ $Custom[$asName] = [ordered]@{} }
      $Custom[$asName][$var] = $n
      $CustomList += ('「' + $f.Name + '」' + $var + '=' + $n)
    }
  }
}
if(-not $MainPort){ $MainPort = if($BackendPorts.Count -gt 0){ $BackendPorts[0] } else { $PortDefaults['OWLAGENT_PORT'] } }

L ('    ' + $Act + '步骤：先停止正在运行的 OwlAgent → 覆盖更新程序文件 →')
L '    你的 data（全部数据/配置）与 cert（HTTPS 证书）原样不动。'
if($CustomList.Count -gt 0){ L ('    你在启动脚本里改过的端口，' + $Act + '后自动沿用：' + ($CustomList -join '；')) }
# 2.8) 三道保险之三·升级前备份程序（先算够不够地方，真正复制等停掉旧版之后再做）：
#   覆盖程序时一旦出错（多半是文件被占用）、或复制完核对不上，就自动还原到升级前的版本，不会停在「一半新一半旧」。
#   只备份程序（app、runtime、根目录会被换掉的启动器等），绝不含 data 与 cert，也不含 app\本地多模态（用户自下的模型升级只增不删、用不着备份）。
#   备份留在安装目录的 _upgrade-prev 里（下次装别的版本时覆盖成那时的旧版）；新版若有问题，双击升级包里的「换回上一版.cmd」。
#   磁盘不够备份时不拒绝升级：如实说明、问一句要不要不带备份继续（无人值守则直接继续并记一句）——多了保险不能反倒升不了。
#   只有连新版本身都装不下时才停下：那样一定会写满磁盘，程序停在一半，重跑也一样。
$DoBackup = $true
$oldBytes = $null
$oldProgramSizes = $null
$needBytes = [int64]0
try {
  $oldProgramSizes = Get-ProgramSizes $Old
  $oldBytes = Get-TotalBytes $oldProgramSizes
  $needBytes = $oldBytes
  # 新备份在独立目录完成，核验前不能把旧备份占用的空间算作可用。
} catch {}
$freeBytes = $null
try { $freeBytes = [int64](New-Object System.IO.DriveInfo ([IO.Path]::GetPathRoot($Old))).AvailableFreeSpace } catch { $freeBytes = $null }
# 要换上的程序比现在的多占多少。旧程序的大小没算出来时按 0 算，不凭空拦人。
$growBytes = [int64]0
if($null -ne $oldBytes){ $growBytes = [math]::Max([int64]0, (Get-TotalBytes $Manifest.Sizes) - $oldBytes) }
if($growBytes -gt 0 -and $freeBytes -ne $null -and $freeBytes -lt ($growBytes + 100MB)){
  L ''
  L ('    [空间不够] 磁盘只剩约 ' + [math]::Round($freeBytes / 1MB) + ' MB，' + $Act + '至少还要 ' + [math]::Round(($growBytes + 100MB) / 1MB) + ' MB。没有做任何改动，请腾出空间再来。')
  exit 1
}
$wantBytes = [int64]($needBytes * 1.1) + 200MB + $growBytes
# 现在装的就是升级包这一版（新版起不来又跑了一遍）：再备份一次会盖掉真正的上一版，以后只能换回同一个新版。
# 展示的时间只用于说明，不能据此认定两次构建相同。特别是同一分钟重复打包时，备份不能隔一版。
function Test-SameBuild([string]$first, [string]$second, $knownSizes){
  # 已枚举过程序大小。只比双方都有的随包文件，缺件修复、运行缓存和用户可选组件不应覆盖上一版备份。
  if($knownSizes){
    foreach($rel in $knownSizes.Keys){
      if($Manifest.Sizes.ContainsKey($rel) -and $knownSizes[$rel] -ne $Manifest.Sizes[$rel]){ return $false }
    }
  }
  # 后端相同也可能单独更新了运行时、前端或看护脚本。关键入口要比较内容，复用已核对的升级包摘要。
  $backend = @('app/apps/backend/dist/build-info.json', 'app/apps/backend/dist/index.js')
  $entries = $backend + @('app/apps/frontend/dist/index.html', 'runtime/node/node.exe', 'runtime/python/python.exe',
                          'app/scripts/supervisor.mjs', 'app/scripts/launcher-state.mjs')
  $compared = $false
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    foreach($rel in $entries){
      $a = [IO.Path]::Combine($first, $rel)
      $b = [IO.Path]::Combine($second, $rel)
      if(-not [IO.File]::Exists($a) -or -not [IO.File]::Exists($b)){ continue }
      $expected = $Manifest.Sha[$rel]
      if(-not $expected){ $expected = Get-ProgramHash $sha $b }
      if((Get-ProgramHash $sha $a) -ne $expected){ return $false }
      if($rel -in $backend){ $compared = $true }
    }
    return $compared
  } finally { $sha.Dispose() }
}
try { $SameAgain = -not $Rollback -and -not $Interrupted -and $BackupGood -and (Test-SameBuild $Old $PayloadDir $oldProgramSizes) }
catch { L '    [已停下] 无法核对当前版本。请关闭占用程序文件的窗口后重试，原备份仍保留。'; exit 1 }
if($Rollback -or $Interrupted -or $SameAgain){ $DoBackup = $false }    # 这几种情况不做新备份，见 3.5
elseif($freeBytes -ne $null -and $freeBytes -lt $wantBytes){
  L ''
  L ('    [注意] 磁盘剩余约 ' + [math]::Round($freeBytes / 1MB) + ' MB，做升级前备份再装新版约需 ' + [math]::Round($wantBytes / 1MB) + ' MB，不够。')
  L '           不备份也能照常升级；只是万一覆盖中途出错，就没法自动还原，得重新运行升级来补齐。'
  if($Yes){
    L '           无人值守模式：不带备份继续升级。'
    $DoBackup = $false
  } else {
    $ans = Read-Host '    输入 Y 后回车＝不带备份继续升级；直接回车＝先不升级（什么都不改，腾出空间后再来）'
    if($ans -notmatch '^[Yy]$'){ L '    [已取消] 未做任何改动。'; exit 0 }
    $DoBackup = $false
  }
}
# 2.9) 手上有没有活。对话、流程、定时任务会等它们写完再停；导出、整理、恢复这些不等，停下就中断了，得让人先知道。
# 不带备份的上次升级可能保留了已作废的副本。核对摘要后才允许轮换，它不能用于换回。
$knownRetired = $false
if($DoBackup -and -not $BackupGood -and -not [IO.File]::Exists($BackupMark) -and [IO.File]::Exists($RetiredMark)){
  $retiredNote = Read-Note $RetiredMark
  try {
    $knownRetired = $retiredNote['format'] -eq 'owlagent-backup-v2' -and
      $retiredNote['digest'] -eq (Get-BackupDigest $PrevSizes $retiredNote['added'])
  } catch {}
}
if($DoBackup -and -not $BackupGood -and -not $knownRetired -and (Test-Path -LiteralPath $PrevDir) -and
   @(Get-ChildItem -LiteralPath $PrevDir -Force -ErrorAction Stop).Count){
  L '    [已停下] _upgrade-prev 内有无法确认的备份或其他文件。请先将这个文件夹另存到安装目录外，再重新升级。程序和备份均已保留。'
  exit 1
}
if(-not $Rollback -and -not $DoBackup -and -not ($BackupGood -and ($Interrupted -or $SameAgain)) -and
   [IO.File]::Exists($BackupMark) -and (Test-Path -LiteralPath $RetiredMark)){
  L '    [已停下] 备份目录同时包含可用记录和已作废记录。请先另存并核对 backup-retired.txt，未替换程序。'
  exit 1
}
$busyNow = 0
if(-not $NoStop){
  try { [System.Net.WebRequest]::DefaultWebProxy = $null } catch { }
  $h = $null
  try { $h = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $MainPort + '/api/health') -TimeoutSec 5 } catch { }
  if($h -and $h.product -eq 'OwlAgent'){
    if($h.busy -gt 0){ $busyNow = [int]$h.busy; L ''; L ('    OwlAgent 手上有 ' + $busyNow + ' 个任务在做，' + $Act + '时会先等它们写完，最多约 10 分钟。') }
    if($h.background -gt 0){ L ''; L ('    [注意] 后台还有导出、整理或恢复在做，现在' + $Act + '会中断它们，建议做完再来。') }
    # 旧版后台不报 background，数不到这些活，不能当成没有。
    elseif($null -eq $h.background){ L ''; L ('    正在用的这一版说不清后台有没有导出、整理或恢复在做。如果有，请做完再' + $Act + '。') }
  }
}
# 2.95) 最后确认
if($Rollback){
  L ''
  L ('    现在用的：' + (Get-VersionLabel $Old) + $(if($Interrupted){ '（上次没有换完，程序不完整）' } else { '' }))
  L ('    要换回的：' + $BackupNote['version'] + '，' + $BackupNote['savedAt'] + ' 升级前备份')
  L '    启动文件也换回升级前的那份。升级以后新建的数据都保留，但旧版不一定认得新版才有的内容。'
  if(-not $Yes){
    $ans = Read-Host '    输入 Y 后回车＝换回这一版；直接回车＝不换（什么都不改）'
    if($ans -notmatch '^[Yy]$'){ L '    [已取消] 未做任何改动。'; exit 0 }
  }
} elseif(-not $Yes){ L ''; [void](Read-Host '    按回车键开始升级；若不想升级，直接关闭本窗口即可') }

# 3) 停止正在运行的 OwlAgent（除非 OWLAGENT_UPGRADE_NOSTOP=1）
#   【发现 17/57】旧写法：先调旧安装的「停止 OwlAgent.cmd」，再按 8787 端口 netstat + taskkill /T /F 闭眼补刀，
#   完全绕过所有权核验——云端用户照说明把端口改走后，8787 上若是别的服务会被整树强杀；本机拿测试副本试升级时
#   还会误杀正在用的开发版后端。旧写法还自己往用户 data 里建目录、写文件。
#   现在：只调用 _stop.ps1（2026-08-22 起两包共用的安全停止：先落停止旗标让看护监督器自己收手，仍在监听的只停
#   「命令行含本安装根」的进程，外来进程如实跳过、绝不动它），端口按第 2.5 步从旧启动器里读到的真实值传进去。
#   _stop.ps1 按「脚本所在目录」认本安装，所以先把 payload 里最新那份以临时文件名放进安装根再执行；
#   放不进去就用旧安装自带的那份；两处都没有就如实请用户先手动停止——绝不回退到按端口闭眼杀。
#   新版的 _stop.ps1 要靠安装里的 app\scripts\verify-stop.mjs 核对身份。旧安装没有它时，换上去只会当场失败，就用它自带的那份。
#   data：只动停止标记 data\app\backend.stop 这一个文件。升级前没有它，结束时就收走，云端看护和开机自启才会照旧工作。
L ''
$StopFlag = Join-Path $Old 'data\app\backend.stop'
$HadStopFlag = Test-Path -LiteralPath $StopFlag
if($Interrupted -and $BusyNote['stopFlag'] -eq '0'){ $HadStopFlag = $false }    # 上次没换完，标记是那时留下的
$Swapping = $Interrupted    # 程序文件正换到一半。上次没换完的，这次还没动手也算
# 从这里到最后都在 try 里（不另缩进）：成功、失败、取消还是出错，停止标记都在结尾的 finally 里恢复。
try {
$OwnPrefix = $OldFull.Replace('/', '\') + '\'
function Test-OwnCmdLine([string]$cl){ return [bool]($cl -and $cl.Replace('/', '\').IndexOf($OwnPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) }
if($NoStop){
  L '    [1/3] 已跳过自动停止（OWLAGENT_UPGRADE_NOSTOP=1）——请确保 OwlAgent 已自行停止。'
} else {
  L '    [1/3] 正在停止正在运行的 OwlAgent（只停本安装自己的程序，同一台机器上别的程序一概不碰）……'
  if($busyNow -gt 0){ L ('    正在等 ' + $busyNow + ' 个任务写完，最多约 10 分钟。') } else { L '    如果有任务正在做，会先等它们写完，最多约 10 分钟。' }
  L '    请不要关闭本窗口，也不要在任务管理器里结束它。'
  # 要停的端口：主启动器的后端端口交给 _stop.ps1 的主端口（它等这个端口空出来）；其余——出厂 8787、各旧启动器里
  #   出现过的端口、云端版再加出厂 443/80——作为附加端口。附加端口同样只停核验通过的，多列几个不会误伤任何外来程序。
  $isCloudKind = (Test-Path -LiteralPath (Join-Path $Old 'owlagent-https-proxy.js')) -or (Test-Path -LiteralPath (Join-Path $PayloadDir 'owlagent-https-proxy.js'))
  $cands = @($PortDefaults['OWLAGENT_PORT']) + @($SeenPorts)
  if($isCloudKind){ $cands += @($PortDefaults['OWLAGENT_HTTPS_PORT'], $PortDefaults['OWLAGENT_HTTP_PORT']) }
  $StopExtra = @()
  foreach($p in $cands){ if($p -and $p -ne $MainPort -and $StopExtra -notcontains $p){ $StopExtra += $p } }
  $stopPs  = Join-Path $Old '_stop.ps1'
  $stopSrc = Join-Path $PayloadDir '_stop.ps1'
  $canCheck = Test-Path -LiteralPath (Join-Path $Old 'app\scripts\verify-stop.mjs')
  $tempStop = $null
  try {
    if((Test-Path -LiteralPath $stopSrc -PathType Leaf) -and ($canCheck -or -not (Test-Path -LiteralPath $stopPs))){
      try {
        # _stop.ps1 通过脚本所在目录认安装。临时脚本放在同一目录，不覆盖旧版，也不进入备份。
        $bytes = [IO.File]::ReadAllBytes($stopSrc)
        $candidate = Join-Path $Old ('_owl-stop-' + [guid]::NewGuid().ToString('N') + '.ps1')
        $file = [IO.File]::Open($candidate, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $tempStop = $candidate
        try { $file.Write($bytes, 0, $bytes.Length) } finally { $file.Dispose() }
        $stopPs = $tempStop
      } catch { L ('    [提示] 没能临时放入新版安全停止脚本（' + $_.Exception.Message + '），改用安装目录里原有的那份。') }
    }
    if(Test-Path -LiteralPath $stopPs -PathType Leaf){
      $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', $stopPs, '-Quiet')
      if($StopExtra.Count -gt 0){ $argv += @('-ExtraPorts', ($StopExtra -join ',')) }
      $hadPort = Test-Path Env:\OWLAGENT_PORT; $prevPort = $env:OWLAGENT_PORT
      $env:OWLAGENT_PORT = $MainPort
      # 从正在运行的 OwlAgent 里打开本窗口时，会带着它的数据目录；这里停的是选中的这一份，和它的启动器一样指向自己的 data。
      $prevData = $env:OWLAGENT_APP_DATA
      $env:OWLAGENT_APP_DATA = Join-Path $Old 'data\app'
      $keep = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try { & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') @argv 2>$null | Out-Null } catch {}
      $ErrorActionPreference = $keep
      if($hadPort){ $env:OWLAGENT_PORT = $prevPort } else { Remove-Item Env:\OWLAGENT_PORT -ErrorAction SilentlyContinue }
      if($prevData){ $env:OWLAGENT_APP_DATA = $prevData } else { Remove-Item Env:\OWLAGENT_APP_DATA -ErrorAction SilentlyContinue }
    } else {
      L '    [提示] 这个安装目录里没有安全停止脚本 _stop.ps1，无法替你自动停止（按安全口径绝不按端口去杀）。'
      L '    如果 OwlAgent 正在运行，请先关掉它；若随后提示「文件被占用」，停掉后重新运行本升级即可。'
    }
  } finally {
    # 在询问是否强制结束、备份或替换程序之前清理。只移除本轮独占创建的文件。
    if($tempStop){
      try { [IO.File]::Delete($tempStop) }
      catch { L ('    [提示] 没能清理临时停止脚本 ' + $tempStop + '（' + $_.Exception.Message + '）。') }
    }
  }
  # 兜底：仍在运行、而且「程序文件就在本安装的 app\ 或 runtime\ 里」的进程（例如还没看到旗标的监督器、
  #   后端停掉后遗留的引擎子进程）——它们正占着第 4 步要覆盖的文件，不收掉升级必然「文件被占用」失败。
  #   判据比 _stop.ps1 的「命令行含本安装根」还严：映像路径必须在本安装 app\ 或 runtime\ 之下，且命令行也含本安装根；
  #   升级器自己（系统目录里的 powershell / cmd）天然不在其列，同机其它程序（映像不在本安装里）一概不碰。
  #   先给 15 秒让它们自己退，退不掉才逐个结束（不带 /T，只结束这一个进程本身）。
  #   后端本身还在，说明没停成，手上的任务还在做：强行结束之前先说清楚、问一声。看的是进程，不看 _stop.ps1 的退出码——
  #   附加端口上有外来程序时它也不是 0，后端其实已经停了。
  $ownDirs = @(($OwnPrefix + 'app\'), ($OwnPrefix + 'runtime\'))
  function Get-OwnStragglers {
    $hit = @()
    try {
      foreach($p in @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)){
        if($p.ProcessId -eq $PID){ continue }
        $exe = ([string]$p.ExecutablePath).Replace('/', '\')
        if(-not $exe){ continue }
        $inOwn = $false
        foreach($d in $ownDirs){ if($exe.StartsWith($d, [StringComparison]::OrdinalIgnoreCase)){ $inOwn = $true } }
        if($inOwn -and (Test-OwnCmdLine ([string]$p.CommandLine))){ $hit += $p }
      }
    } catch {}
    return $hit
  }
  $left = @(Get-OwnStragglers)
  $deadline = (Get-Date).AddSeconds(15)
  while($left.Count -gt 0 -and (Get-Date) -lt $deadline){ Start-Sleep -Milliseconds 500; $left = @(Get-OwnStragglers) }
  if($left.Count -gt 0){
    L ('    本安装里还有程序没退出：' + (($left | ForEach-Object { 'PID ' + $_.ProcessId + '（' + $_.Name + '）' }) -join '、'))
    if(@($left | Where-Object { ([string]$_.CommandLine).Replace('/', '\') -match '\\apps\\backend\\dist\\index\.js' }).Count -gt 0){
      L '    [注意] OwlAgent 没有停下来，强行结束会打断正在做的任务。'
      if(-not $Yes){
        $ans = Read-Host ('    输入 Y 后回车＝强行结束，继续' + $Act + '；直接回车＝先不' + $Act + '（程序不改动）')
        if($ans -notmatch '^[Yy]$'){
          L '    [已取消] 程序没有改动。OwlAgent 可能还在运行，等任务做完后双击「停止 OwlAgent.cmd」，再重新运行。'
          if($Interrupted){ L '    上次没有换完，现在的程序不完整，做完之前请不要启动 OwlAgent。' }
          else { Show-OwlStartHint -Cancelled }
          exit 1
        }
        $left = @(Get-OwnStragglers)    # 等回答的时候可能已经有变化
      }
    }
  }
  # 走到这里就要动程序文件了。停止标记没写上的话，看护会在换文件的途中把程序再拉起来、占住文件。
  if(-not (Test-Path -LiteralPath $StopFlag) -and (Test-Path -LiteralPath (Split-Path $StopFlag -Parent))){
    try { New-Item -ItemType File -Force -Path $StopFlag | Out-Null } catch { L ('    [提示] 没能写下停止标记（' + $_.Exception.Message + '）。') }
  }
  # 最多三遍：第一遍查和结束之间，监督器可能又拉起了一个新的后端。
  for($i = 0; $i -lt 3 -and $left.Count -gt 0; $i++){
    if($i -eq 0){ L '    它们运行的就是本安装目录里的程序文件、会挡住覆盖更新，正在结束它们（只动本安装自己的程序）……' }
    $keep = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    foreach($p in $left){ & taskkill /F /PID $p.ProcessId 2>$null | Out-Null }
    $ErrorActionPreference = $keep
    Start-Sleep -Seconds 1
    $left = @(Get-OwnStragglers)
  }
  # 如实告知（与 _stop.ps1 同口径——它在 -Quiet 下不打字，这里替它说清）：还占着这些端口、却不是本安装启动的程序，没有动它。
  $foreign = @()
  try {
    $ns = @(netstat -ano)
    foreach($port in (@($MainPort) + $StopExtra)){
      foreach($ln in $ns){
        $c = ([string]$ln).Trim() -split '\s+'
        if($c.Count -lt 5 -or $c[0] -ne 'TCP' -or $c[3] -ne 'LISTENING' -or $c[1] -notmatch (':' + $port + '$')){ continue }
        $pr = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$c[4]) -ErrorAction SilentlyContinue
        if($pr -and (Test-OwnCmdLine ([string]$pr.CommandLine))){ continue }
        $item = '端口 ' + $port + ' 上的 PID ' + $c[4] + $(if($pr){ '（' + $pr.Name + '）' } else { '' })
        if($foreign -notcontains $item){ $foreign += $item }
      }
    }
  } catch {}
  if($foreign.Count -gt 0){ L ('    [说明] ' + ($foreign -join '；') + '：不是本安装启动的程序，按安全口径没有动它。') }
  Start-Sleep -Seconds 2
}

# 除了写入时间和大小相同的文件，较新的 robocopy 还单独区分 NTFS 变更时间不同的文件。
# 只在支持 /IM 的版本加上这个选项。自动还原时另行核对，避免重写被占用的原件。
$mirrorFlags = @('/IS', '/IT')
$copyTool = Join-Path $env:SystemRoot 'System32\robocopy.exe'
if([IO.File]::Exists($copyTool) -and ((& $copyTool /?) -match '^\s*/IM(?:\s|:)')){ $mirrorFlags += '/IM' }
# 3.5) 升级前备份程序（见 2.8）。已经决定备份时，写入或核验失败就停止。
function RoboMirror([string]$src, [string]$dst, [string[]]$extra){
  if((Split-Path $src -Leaf) -eq 'app'){
    $extra = @($extra) + @('/XD') + @(Get-ComponentExclusions $src $dst) +
      @((Join-Path $src 'data'), (Join-Path $dst 'data'), '/XF', (Join-Path $src 'portable.flag'), (Join-Path $dst 'portable.flag'))
  }
  $keep = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $a = @($src, $dst, '/MIR', '/MT:6', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:3', '/W:2')
  if($extra){ $a += $extra }
  & robocopy @a 2>$null | Out-Null
  $c = $LASTEXITCODE; $ErrorActionPreference = $keep; return $c
}
# 自动还原时可能仍有文件被占用，不能强行重写那些本来就没变的文件。
# 默认镜像完成后，对照备份逐一核对。补上被误判为相同的文件，不能还原时保留中断标记。
function Repair-RestoredFiles {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    foreach($name in $PrevSizes.Keys){
      $src = [IO.Path]::Combine($PrevDir, $name)
      $dst = [IO.Path]::Combine($Old, $name)
      $hash = Get-ProgramHash $sha $src
      if($hash -ne (Get-ProgramHash $sha $dst)){
        [IO.File]::Copy($src, $dst, $true)
        if($hash -ne (Get-ProgramHash $sha $dst)){ throw "还原后内容不符 $name" }
      }
    }
  } finally { $sha.Dispose() }
}
# 同目录写好再原子替换，避免半截启动器，也不会改写旧文件的其他硬链接。
$writtenRoots = @{}
function Set-RootFile([string]$name, [byte[]]$bytes, [switch]$Restoring){
  $dst = Join-Path $Old $name
  Assert-RootFile $dst
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '')
    # 占用可能发生在检查之后。还原时原件本来就没变的，不去覆盖它。
    if($Restoring -and [IO.File]::Exists($dst) -and (Get-ProgramHash $sha $dst) -eq $digest){ return }
    if(-not (Write-AtomicFile $dst $bytes)){ throw "无法替换 $name" }
    $writtenRoots[$name] = $true
    if((Get-ProgramHash $sha $dst) -ne $digest){ throw "替换后内容不符 $name" }
  } finally { $sha.Dispose() }
}
# 只收走升级时新增的启动文件。首次覆盖失败时，尚未写入的同名文件不能动。
function Remove-AddedFiles([switch]$WrittenOnly){
  foreach($name in @(([string]$BackupNote['added']) -split '\|')){
    if(-not $name -or ($WrittenOnly -and -not $writtenRoots.ContainsKey($name))){ continue }
    if($name -ne (Split-Path $name -Leaf)){ throw '新增文件名无效' }
    $path = Join-Path $Old $name
    Assert-RootFile $path
    if([IO.File]::Exists($path)){ Remove-Item -LiteralPath $path -Force }
  }
}
function Restore-ProgramBackup([switch]$RestoreRoot){
  L '    正在自动还原到升级前的版本……'
  $rc = RoboMirror (Join-Path $PrevDir 'app') (Join-Path $Old 'app') @()
  if($rc -lt 8){ $rc = RoboMirror (Join-Path $PrevDir 'runtime') (Join-Path $Old 'runtime') @() }
  if($rc -lt 8){ try { Repair-RestoredFiles } catch { $rc = 16 } }
  if($rc -lt 8 -and $RestoreRoot){
    # 根目录可能已经部分替换。还原启动文件并收走本次新增的程序文件。
    try {
      foreach($f in @(Get-ChildItem -LiteralPath (Join-Path $PrevDir 'root') -File -Force)){
        Set-RootFile $f.Name ([IO.File]::ReadAllBytes($f.FullName)) -Restoring
      }
      Remove-AddedFiles -WrittenOnly:(-not $Interrupted)
    } catch { $rc = 16 }
  }
  if($rc -lt 8){
    Clear-UpgradeMarker
    L ('    [OK] 已自动还原到升级前的版本（' + $BackupLabel + '），照常能用；你的数据没有被改动。')
    L '    请先双击安装目录里的「停止 OwlAgent.cmd」，确认 OwlAgent 已停止后，再重新运行本升级。'
  } else {
    L ('    [注意] 自动还原也没做完（退出码 ' + $rc + '，多半同样是文件被占用）。你的数据没有被改动。')
    L '    请先双击「停止 OwlAgent.cmd」确认已停止，再重新运行本升级——它会把程序补齐到新版。'
    if($BackupGood){ L '    也可以双击升级包里的「换回上一版.cmd」换回旧版。' }
  }
  return $rc -lt 8
}
# 只清理本次创建的同级目录。旧版备份缺少摘要、含其他文件或含链接时，保留整个目录。
function Remove-BackupFolder([string]$folder, [string]$id, [switch]$OldCopy){
  try {
    $prefix = if($OldCopy){ '_upgrade-saved-' } else { '_upgrade-next-' }
    $expected = [IO.Path]::GetFullPath([IO.Path]::Combine($Old, $prefix + $id))
    if($id -notmatch '^[0-9a-f]{32}$' -or [IO.Path]::GetFullPath($folder) -ne $expected){ throw '路径不一致' }
    $queue = [Collections.Generic.Stack[string]]::new()
    $queue.Push($expected)
    $files = 0
    Assert-NoPortableData $expected
    while($queue.Count){
      $here = $queue.Pop()
      if([IO.File]::GetAttributes($here) -band [IO.FileAttributes]::ReparsePoint){ throw '目录含链接' }
      foreach($child in [IO.Directory]::EnumerateFileSystemEntries($here)){
        $attr = [IO.File]::GetAttributes($child)
        if($attr -band [IO.FileAttributes]::ReparsePoint){ throw '文件夹中有链接' }
        if($attr -band [IO.FileAttributes]::Directory){ $queue.Push($child) } else { $files++ }
      }
    }
    if($OldCopy -and $files){
      $proofFile = Join-Path $expected 'backup-ok.txt'
      if(-not [IO.File]::Exists($proofFile)){ $proofFile = Join-Path $expected 'backup-retired.txt' }
      $proof = Read-Note $proofFile
      if($proof['format'] -ne 'owlagent-backup-v2'){ throw '没有可用的内容摘要' }
      $list = Get-ProgramSizes $expected -Required
      $count = @(Get-ChildItem -LiteralPath (Join-Path $expected 'root') -Force -File).Count
      if($files -ne (1 + $list.Count + $count) -or
         $proof['digest'] -ne (Get-BackupDigest $list $proof['added'] $expected)){ throw '发现其他文件或内容发生改变' }
    }
    Remove-Item -LiteralPath $expected -Recurse -Force -ErrorAction Stop
  } catch { L ('    [提示] 已保留目录 ' + $folder + '。' + $_.Exception.Message) }
}
function New-BusyNote([string]$hasBackup){
  return [ordered]@{ hasBackup = $hasBackup; startedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm'); target = $(if($Rollback){ $BackupNote['version'] } else { [string]$Manifest.Meta['commit'] + ' ' + [string]$Manifest.Meta['commitTime'] }); stopFlag = $(if($HadStopFlag){ '1' } else { '0' }) }
}
# 停止程序时可能刚有数据落盘。复制备份前再检查一次。
Confirm-ProgramFolders
Confirm-RootFiles
$BusyReady = $false
$BackupOk = $false
$BackupLabel = ''
if($SameAgain -or ($Interrupted -and -not $Rollback)){
  # 现在的程序可能一半新一半旧，或者已经是新版，拿它备份会盖掉那份好的旧版。根目录的启动文件（root）也一起沿用，不重做。
  if($BackupGood){
    $BackupOk = $true
    $BackupLabel = $BackupNote['version']
    L ('    [备份] ' + $(if($SameAgain){ '现在装的就是这一版' } else { '上次升级没有做完' }) + '，沿用 ' + $BackupNote['savedAt'] + ' 升级前的备份：' + $BackupLabel + '。')
  } else { L '    [注意] 上次升级没有做完，也没有完整的旧版备份，这次不带自动还原兜底；照常继续，会把程序补齐到新版。' }
} elseif($DoBackup){
  L '    [备份] 正在备份当前程序（万一覆盖出错可自动还原；不含你的 data 与 cert）……'
  # 旧备份在新备份通过校验之前保持原样。复制失败、被占用或内容不一致都不能继续换程序。
  $token = [guid]::NewGuid().ToString('N')
  $next = Join-Path $Old ('_upgrade-next-' + $token)
  $saved = Join-Path $Old ('_upgrade-saved-' + $token)
  $staged = $false
  $retired = $false
  try {
    $null = New-Item -ItemType Directory -Path $next -ErrorAction Stop
    $staged = $true
    foreach($part in 'app','runtime'){
      $bc = RoboMirror (Join-Path $Old $part) (Join-Path $next $part) $mirrorFlags
      if($bc -ge 8){ throw "无法复制 $part，退出码 $bc" }
    }
    $rootBak = Join-Path $next 'root'
    $null = [IO.Directory]::CreateDirectory($rootBak)
    $added = @()
    foreach($name in $RootNames){
      $srcFile = Join-Path $Old $name
      if(Test-Path -LiteralPath $srcFile -PathType Leaf){ Copy-Item -LiteralPath $srcFile -Destination (Join-Path $rootBak $name) -Force -ErrorAction Stop }
      elseif(-not $Renamed.Contains($name)){ $added += $name }
    }
    $BackupLabel = Get-VersionLabel $Old
    Assert-NoPortableData $Old
    Assert-NoPortableData $PrevDir
    Assert-NoPortableData $next
    $sizes = Get-ProgramSizes $next -Required
    $sourceSizes = Get-ProgramSizes $Old -Required
    if($sizes.Count -ne $sourceSizes.Count){ throw '备份文件数与原件不符' }
    $digest = Get-BackupDigest $sizes ($added -join '|') $next -CompareSource
    $note = [ordered]@{ format = 'owlagent-backup-v2'; version = $BackupLabel; savedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm'); files = $sizes.Count; bytes = (Get-TotalBytes $sizes); added = ($added -join '|'); digest = $digest }
    if(-not (Write-Note (Join-Path $next 'backup-ok.txt') $note)){ throw '无法写入备份记录' }
    # 中断标记也先写入新目录。标记写不成时旧版备份仍在原位。
    if(-not (Write-Note (Join-Path $next 'upgrade-in-progress.txt') (New-BusyNote '1'))){ throw '无法保存升级中断标记' }
    if([IO.Directory]::Exists($PrevDir)){
      [IO.Directory]::Move($PrevDir, $saved)
      $retired = $true
    }
    [IO.Directory]::Move($next, $PrevDir)
    $staged = $false
    $BackupGood = $BackupOk = $BusyReady = $true
    $BackupNote = $note
    $PrevSizes = $sizes
    L '    [OK] 备份好了。'
  } catch {
    L ('    [已停下] 备份未完成，程序文件没有改动。请检查空间、权限和文件占用后重试。' + $_.Exception.Message)
    if($retired){
      try { [IO.Directory]::Move($saved, $PrevDir) } catch { L ('    先前的备份仍在 ' + $saved) }
    }
    exit 1
  } finally {
    if($staged){ Remove-BackupFolder $next $token }
  }
  if($retired){ Remove-BackupFolder $saved $token -OldCopy }
}

Confirm-ProgramFolders
# 4) 覆盖更新程序文件（只动程序，绝不动 data 与 cert）。robocopy 退出码 >=8 才算失败。
L ('    [2/3] 正在' + $(if($Rollback){ '换回旧版' } else { '更新' }) + '程序文件（只动程序，绝不动你的 data 与 cert）……')
# 先记下「正在换」再动手，见 2.15。没有备份时也记：下次运行才知道现在的程序不完整，不能拿去备份。
# 空间不足时可能还留着更早的备份，不能在本轮中断后把它当成上一版。
$hasBackup = if($Rollback -or ($BackupOk -and $BackupGood)){ '1' } else { '0' }
if(-not $BusyReady -and -not (Write-Note $BusyFile (New-BusyNote $hasBackup))){
  L '    [已停下] 无法在 _upgrade-prev 里记下本次操作，未替换程序文件。请检查磁盘空间和文件夹权限后重试。'
  exit 1
}
$Swapping = $true
# /E = 只增量（复制新增/更新文件，绝不删目标里多出来的文件），用于混有用户数据的目录。
# 旧安装的模型与随包模型可能重名。模型只补缺件，其余引擎正常更新。
$preservedModels = @{}
function RoboAdd($src,$dst){
  $modelSource = Join-Path $src 'models'
  $modelTarget = Join-Path $dst 'models'
  $keep = $ErrorActionPreference
  try {
    $ErrorActionPreference='Continue'
    & robocopy $src $dst /E @mirrorFlags /XD $modelSource /MT:6 /XJ /NFL /NDL /NJH /NJS /NP /R:3 /W:2 2>$null | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -ge 8 -or !(Test-Path -LiteralPath $modelSource)) { return $rc }
    if (Test-Path -LiteralPath $modelTarget) {
      foreach ($file in (Get-ChildItem -LiteralPath $modelTarget -File -Recurse -Force -ErrorAction Stop)) {
        $rel = $file.FullName.Substring($OldFull.Length+1).Replace('\','/')
        if ($Manifest.Sizes.ContainsKey($rel)) {
          $preservedModels[$rel] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256 -ErrorAction Stop).Hash
        }
      }
    }
    & robocopy $modelSource $modelTarget /E /XC /XN /XO /MT:6 /XJ /NFL /NDL /NJH /NJS /NP /R:3 /W:2 2>$null | Out-Null
    return $LASTEXITCODE
  } catch { L ("    无法保留旧模型 " + $_.Exception.Message); return 16 }
  finally { $ErrorActionPreference = $keep }
}
# Only the shared fonts ship in the main package. Preserve optional runtimes at both ends of each mirror.
# 换回旧版时来源是备份，里面没有可选组件，其余步骤一样。
$NewProgram = if($Rollback){ $PrevDir } else { $PayloadDir }
$mmDir = Join-Path $NewProgram 'app\本地多模态'
$code = RoboMirror (Join-Path $NewProgram 'app') (Join-Path $Old 'app') $mirrorFlags
if($code -lt 8 -and (Test-Path -LiteralPath $mmDir)){ $code = RoboAdd $mmDir (Join-Path $Old 'app\本地多模态') }
if($code -lt 8){ $code = RoboMirror (Join-Path $NewProgram 'runtime') (Join-Path $Old 'runtime') $mirrorFlags }
# 4.2) 核对 app 和 runtime 的文件名、大小及关键内容摘要，允许另有运行时缓存。
$InstallProblems = New-Object System.Collections.Generic.List[string]
if($code -lt 8 -or $SameAgain){
  $haveI = @{}
  foreach($sub in @('app', 'runtime')){
    foreach($f in @(Get-ChildItem -LiteralPath (Join-Path $Old $sub) -Recurse -File -Force -ErrorAction SilentlyContinue)){
      $haveI[$f.FullName.Substring($OldFull.Length + 1).Replace('\', '/')] = $f.Length
    }
  }
  foreach($rel in @($Manifest.Sizes.Keys)){
    if(-not ($rel.StartsWith('app/') -or $rel.StartsWith('runtime/'))){ continue }
    if(-not $haveI.ContainsKey($rel)){ $InstallProblems.Add('没装上：' + $rel) }
    elseif($preservedModels.ContainsKey($rel)){
      $shaAfter = (Get-FileHash -LiteralPath (Join-Path $Old $rel) -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash
      if ($shaAfter -ne $preservedModels[$rel]) { $InstallProblems.Add('旧模型校验失败：' + $rel) }
    }
    elseif([int64]$haveI[$rel] -ne [int64]$Manifest.Sizes[$rel]){ $InstallProblems.Add('大小不对：' + $rel) }
    elseif($Manifest.Sha.ContainsKey($rel)){
      try {
        $installedHash = (Get-FileHash -LiteralPath (Join-Path $Old $rel) -Algorithm SHA256 -ErrorAction Stop).Hash
        if($installedHash -ne $Manifest.Sha[$rel]){ $InstallProblems.Add('内容不对：' + $rel) }
      } catch { $InstallProblems.Add('无法核对内容：' + $rel) }
    }
  }
}
if($code -ge 8 -or $InstallProblems.Count -gt 0){
  L ''
  if($code -ge 8){ L ('    [' + $Act + '未完成] 复制程序文件时出错——多半是 OwlAgent 仍在运行、文件被占用，也可能是磁盘写满了。') }
  else {
    L ('    [' + $Act + '未完成] 复制完核对发现 ' + $InstallProblems.Count + ' 处不对：')
    foreach($x in @($InstallProblems | Select-Object -First 5)){ L ('        · ' + $x) }
  }
  if($SameAgain -and $InstallProblems.Count -eq 0){
    Clear-UpgradeMarker
    $Swapping = $false
    L '    程序本来就是这一版，文件仍然完整，照常能用。'
  }
  # 同一版盖同一版，新旧没有混在一起，不用还原。备份是更早的一版，盖回来会被同一个占着的文件挡住，反而混成两版。
  if($BackupOk -and -not $SameAgain){
    $Swapping = -not (Restore-ProgramBackup -RestoreRoot:$Interrupted)
  } else {
    L '    请先双击安装目录里的「停止 OwlAgent.cmd」，确认 OwlAgent 已停止后，'
    L '    再重新运行一次。你的数据没有被改动，可放心重试。'
  }
  if($Swapping){ L '    现在的程序不完整，做完之前请不要启动 OwlAgent。' }
  if($SameAgain){ L ('    也可以双击升级包里的「换回上一版.cmd」换回旧版（' + $BackupLabel + '）。') }
  exit 1
}
# 4.5) 根目录程序文件（启动器 / vbs / js / txt / _stop.ps1）整份换成新版。
#   【发现 28】第 2.5 步记下的「用户改过的端口」在这里写回新启动器：先在临时文件里把新启动器那一行的数字换成
#   用户的值，再整份覆盖过去（不会留下半截文件）；新启动器里找不到可写回的那一行，就在结尾如实提醒，绝不悄悄丢掉。
$KeptPorts = @(); $LostPorts = @()
try {
foreach($f in $RootFiles){
  if(-not $Custom.ContainsKey($f.Name)){ Set-RootFile $f.Name ([IO.File]::ReadAllBytes($f.FullName)); continue }
  $text = $Latin1.GetString([IO.File]::ReadAllBytes($f.FullName))
  $want = $Custom[$f.Name]
  $already = Read-LauncherPorts $f.FullName    # 换回的旧启动器里多半本来就是这个端口
  foreach($var in @($want.Keys)){
    $val = [string]$want[$var]
    if($already[$var] -eq $val){ $KeptPorts += ('「' + $f.Name + '」' + $var + '=' + $val); continue }
    $pat = '(?im)^([ \t]*@?[ \t]*(?:if[ \t]+not[ \t]+defined[ \t]+\S+[ \t]+)?set[ \t]+"' + $var + '=)(\d{1,5})(")'
    if([regex]::IsMatch($text, $pat)){
      $text = [regex]::Replace($text, $pat, ('${1}' + $val + '${3}'))
      $KeptPorts += ('「' + $f.Name + '」' + $var + '=' + $val)
    } else {
      $LostPorts += ('「' + $f.Name + '」' + $var + '=' + $val)
    }
  }
  Set-RootFile $f.Name ($Latin1.GetBytes($text))
}
# 旧名字的启动器也换成新内容：旧快捷方式和旧自启项还指着它，留着旧内容会启动不了新程序。
$RenamedHere = @($Renamed.Keys | Where-Object { Test-Path -LiteralPath (Join-Path $Old $_) -PathType Leaf })
foreach($name in $RenamedHere){ Set-RootFile $name ([IO.File]::ReadAllBytes((Join-Path $Old $Renamed[$name]))) }
if($Rollback){
  Remove-AddedFiles
  # 它记的是新版。留着的话，以后装中间的版本会被当成降级。
  if(Test-Path -LiteralPath $InstalledVerFile){ Remove-Item -LiteralPath $InstalledVerFile -Force }
}
} catch {
  L ''
  L ('    [' + $Act + '未完成] 根目录的启动文件没有换完：' + $_.Exception.Message)
  if($BackupOk -and -not $SameAgain){ $Swapping = -not (Restore-ProgramBackup -RestoreRoot) }
  if($Swapping){ L ('    请先不要启动 OwlAgent。请关掉正在用这些文件的窗口，再重新运行「' + $(if($Rollback){ '换回上一版.cmd' } else { '一键升级.cmd' }) + '」。') }
  exit 1
}

# 4.8) 记下这次装上的版本（下次升级据此认版本、防误降级·三道保险之二）。写不成不影响本次升级。
if(-not $Rollback){ try {
  $verObj = [ordered]@{
    product    = 'OwlAgent'
    commit     = [string]$Manifest.Meta['commit']
    commitTime = [string]$Manifest.Meta['commitTime']
    builtAt    = [string]$Manifest.Meta['builtAt']
    upgradedAt = (Get-Date).ToString('o')
  }
  if(-not (Write-AtomicFile $InstalledVerFile ([Text.Encoding]::UTF8.GetBytes(($verObj | ConvertTo-Json))))){ throw '无法保存 owlagent-version.json' }
} catch { L ('    [提示] 没能记下版本号（' + $_.Exception.Message + '），不影响本次升级。') } }
# 换完了。没带备份升级的，_upgrade-prev 里若有备份也是更早的一版，不能再当「上一版」换回去。
if(-not $Rollback -and -not $BackupOk -and [IO.File]::Exists($BackupMark)){
  try { [IO.File]::Move($BackupMark, $RetiredMark) } catch {
    L '    [已停下] 程序已换好，但无法将更早版本的备份标记为已作废。请保留中断标记，检查权限后重跑本升级包。'
    exit 1
  }
}
Clear-UpgradeMarker
$Swapping = $false

# 5) 完成
L '    [3/3] 完成。'
L ''
if($KeptPorts.Count -gt 0){ L ('    [OK] 已沿用你在启动脚本里改过的端口：' + ($KeptPorts -join '；')) }
if($LostPorts.Count -gt 0){
  L ('    [请留意] 新版启动脚本里没找到能自动沿用的端口设置：' + ($LostPorts -join '；'))
  L '             请用记事本打开对应的启动脚本，按部署说明把端口重新改一下。'
}
if($BadPorts.Count -gt 0){
  L ('    [请留意] 旧启动脚本里这些端口值不是有效的端口号，新版先保持出厂默认：' + ($BadPorts -join '；'))
  L '             如需改端口，请用记事本打开对应的启动脚本，按部署说明重新设置。'
}
L '    ====================================================================='
if($RenamedHere.Count -gt 0){
  L ('    [请留意] 启动文件改名了：' + ((@($RenamedHere | ForEach-Object { '「' + $_ + '」→「' + $Renamed[$_] + '」' })) -join '；'))
  L '             旧名字的还能双击启动。以后改端口，请改新名字那份。'
}
if($Rollback){ L ('    [OK] 已换回旧版：' + $BackupNote['version'] + '。') }
else { L '    [OK] 升级成功！程序已更新到最新版。' }
if($BackupOk){
  L ('    [OK] ' + $(if($SameAgain){ '上一版（' + $BackupLabel + '）的备份还在：' } else { '升级前的程序已备份在：' }) + $PrevDir + '（用不着时可删掉腾空间）')
  # 备份的也是这一版时（装的本来就是它），换回去还是它，不能说能换回旧版。
  $canReturn = $false
  try { $canReturn = $BackupGood -and -not (Test-SameBuild $PrevDir $PayloadDir $PrevSizes) } catch {}
  if($canReturn){ L '         新版起不来时，双击升级包里的「换回上一版.cmd」就能换回去。' }
}
L '    [OK] 你的大模型、知识库、记忆、技能、外部通道、对话记录与全部数据'
if(($LostPorts.Count + $BadPorts.Count) -gt 0){
  L '         都已原样保留；端口设置请按上面「请留意」处理一下。'
} else {
  L '         都已原样保留，无需重新配置。'
}
L ''
Show-OwlStartHint
L '    ====================================================================='
exit 0
} finally {
  # 程序换到一半没换完时，停止标记留着：看护把半套程序拉起来只会更乱。重新做完那一次会收走。
  if(-not $NoStop -and -not $HadStopFlag -and -not $Swapping -and (Test-Path -LiteralPath $StopFlag)){
    try { Remove-Item -LiteralPath $StopFlag -Force } catch { L ('    [提示] 没能收走停止标记（' + $_.Exception.Message + '）。手动启动一次 OwlAgent 就会恢复。') }
  }
}
'@
$upgPs = $upgPs.Replace('@@PRIMARY@@', $PrimaryLauncher).Replace('@@KINDLABEL@@', $KindLabel)
WriteAsciiCmd "$UP\一键升级.cmd" $bootCmd
# -Rollback 放在拖进来的文件夹前面：文件夹以反斜杠结尾时，后面的参数会被引号吃掉。
$rollbackCmd = $bootCmd.Replace('"%~dp0_upgrade.ps1" %*', '"%~dp0_upgrade.ps1" -Rollback %*')
if($rollbackCmd -eq $bootCmd){ throw '「换回上一版.cmd」没有生成对：引导壳里找不到要改的那一行。' }
WriteAsciiCmd "$UP\换回上一版.cmd" $rollbackCmd
WriteBom      "$UP\_upgrade.ps1" $upgPs

$noteTemplate = @'
OwlAgent · @@KINDLABEL@@ 升级包使用说明
==========================================

一、这是什么
  这是「OwlAgent @@KINDLABEL@@」的升级包。它只更新程序本身，不会动你
  已经配置好的任何东西——大模型、知识库、记忆、技能、外部通道（已扫码/
  已配置的），以及全部对话记录和数据，升级后一律原样保留，无需重新配置。

二、怎么升级（一键，约一两分钟）
  1. 将升级包完整解压到安装目录以外的独立文件夹。两个目录不能相同，也不能相互包含。
     例如程序在 D:\OwlAgent，升级包可解压到 D:\OwlAgent-升级包。保留包内所有文件。
  2. 双击「一键升级.cmd」。
  3. 在弹出的窗口里，选择你「已经安装好的 OwlAgent」文件夹
     （@@FOLDERHINT@@，里面有 app、runtime 等）。
     不要选升级包、payload、源码目录或 _upgrade-prev 内的程序副本。
     也可以将原安装文件夹直接拖到「一键升级.cmd」图标上，省去选择。
  4. 按提示确认，等它跑完，看到「升级成功」即可。
  5. @@STARTHINT@@

三、它做什么 / 不做什么
  · 会更新：程序文件（app、runtime、启动脚本）——即软件本体。
  · 会沿用：你按说明在启动脚本里改过的端口（OWLAGENT_PORT / OWLAGENT_HTTPS_PORT /
    OWLAGENT_HTTP_PORT）——新启动脚本自动沿用你的值，其余内容换成新版。
  · 绝不动：data 目录（你的全部数据/账号/配置/知识库/记忆/技能/外部通道）
    与 cert 目录（HTTPS 证书）。这两样原封不动。
    （停止旧程序时，会和双击「停止 OwlAgent.cmd」一样在 data\app 里放一个停止标记
    backend.stop，升级结束时恢复成升级前的样子，不碰任何数据。）
  · 升级前会自动先停止正在运行的 OwlAgent：只停本安装自己的程序，同一台机器上
    别的程序即使占着同一个端口也绝不会动它。升级完再由你照常启动。

四、注意
  · 升级程序会先核对版本时间。发现升级包更旧时，默认停止。确需降级时请先备份，再按提示确认。
    如果升级包的版本时间有误，请重新下载。若现有安装的版本记录损坏，请保留原件和备份，
    核对 owlagent-version.json 和后端 build-info.json，切勿删除记录来跳过检查。
  · 升级前请看一眼有没有视频导出、知识库整理、数据恢复在做，升级会中断它们。
    对话、流程和定时任务会先等它们写完，最多约 10 分钟，期间请不要关闭窗口。
  · 提示文件被占用时，请先关闭相关窗口，双击安装目录中的「停止 OwlAgent.cmd」后重试。
    若有同名目录或链接，请先核对并另存其中的文件，不要直接删除。
    如提示升级或换回未完成，请勿启动程序。排除占用后，在同一个升级包中重试原操作。
  · 请务必核对第 3 步选择的安装路径。电脑上有多份安装时，请确认选中要升级的那一份。
  · 升级是「就地覆盖」，不改变安装位置，因此数据路径不变、配置照旧生效。

五、新版起不来怎么办
  · 双击本升级包里的「换回上一版.cmd」，选择同一个安装文件夹。它会先说明要换回
    哪一版，你输入 Y 确认后，用升级前自动留下的备份换回旧版。数据和证书不动。
  · 请保留升级包和安装目录里的 _upgrade-prev。只有完整的旧版备份才能换回。
    新备份先与原程序逐个核对。复制或校验失败时停止升级，原程序和已有备份保持不变。
    请勿将其他文件放入 _upgrade-prev。若提示无法确认旧备份，先将它另存到安装目录之外。
    当前版本记录了备份文件的内容摘要。备份缺少主启动器或文件损坏时会停止换回。
    若中断时安装目录里的主启动器丢失，只有核实中断记录和相应版本的完整备份后才可恢复。
    早期备份没有内容摘要，只能按程序文件数、字节总数和启动器是否存在来检查。
    如果升级中断，可重新运行同一版本的「一键升级.cmd」补齐新版。没有备份时无法借此找回旧版。
    如需重新安装，请保留原安装目录，把完整包解压到新的空文件夹，不要覆盖已有安装。

六、稳妥起见
  · 建议升级前先停止程序，另存安装目录中的 data 和 cert（如有）。这些文件可能含有密钥，请妥善保管。
  · 若 app 或 _upgrade-prev\app 内有 portable.flag 或 data，请先备份当前安装和上一版，核对并迁移便携资料。不要直接删除。
'@
$folderHint = "就是你平时双击「$PrimaryLauncher」启动的那个文件夹"
$startHint = "之后照常双击「$PrimaryLauncher」启动，一切配置和数据都还在。"
if($PrimaryLauncher -eq $cloudLauncher){
  $folderHint = '原云服务器程序目录'
  $startHint = "请沿用原访问方式。HTTPS 请双击「启动 OwlAgent-HTTPS反向代理.cmd」启动。明文 HTTP 仅限可信隔离网络，原来使用明文 HTTP 时请双击「$PrimaryLauncher」。"
}
WriteTxt "$UP\升级说明.txt" ($noteTemplate.Replace('@@FOLDERHINT@@', $folderHint).Replace('@@STARTHINT@@', $startHint).Replace('@@KINDLABEL@@', $KindLabel))

Step "3/5 体积统计"
$sz = (Get-ChildItem -LiteralPath $UP -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
Write-Host ("升级包组装完成：{0}  （{1:N0} MB）" -f $UP, ($sz/1MB)) -ForegroundColor Green

Step "4/5 升级验证（造一个装满数据的假旧安装、真跑一键升级；数据/证书分毫不变等全过才准打 zip）"
# 发现 49：说明书写「升级验证已自动接线调用」，实际没有任何脚本调用 _verify-upgrade.ps1——升级包没验证就直接打成 zip，
#   而升级包存在的全部意义就是保住老用户的数据。现在造完就真跑它，退出码 0 才打 zip：
#   · 桌面版 / 云端版都跑；云端版带 -Cloud（多验 cert 证书分毫不变）。
#   · 用独立的 powershell 子进程跑：验证脚本里的 exit、环境变量改动都关在子进程里，退出码干净可判。
#   · 不通过：不打 zip；旧的同名 zip 改名成「.stale-时间戳」（不删、可找回），免得有人把上一次的旧包当成这次的新包发出去；
#     然后以非零码结束（被打包脚本调用时抛给它的 try/catch 报红；单独跑时进程退出码为 1）。
$zipPath = Join-Path $Out ($Name + '.zip')
$isCloud = [bool]$Cloud -or (Test-Path -LiteralPath "$Pkg\cert") -or (Test-Path -LiteralPath "$Pkg\owlagent-https-proxy.js")
if($SkipVerify){
  Write-Host "（按要求跳过升级验证；仍打 zip——发前请自行确认升级包是好的）" -ForegroundColor Yellow
} else {
  $verifier = Join-Path $BASE '_verify-upgrade.ps1'
  $vCode = -1
  if(Test-Path -LiteralPath $verifier){
    $vArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $verifier, '-Up', $UP, '-Primary', $PrimaryLauncher, '-Repo', $Repo)
    if($isCloud){ $vArgs += '-Cloud' }
    Write-Host ("验证对象：{0}（{1}）" -f $UP, $(if($isCloud){ '云服务器版：另验 cert 证书分毫不变' } else { '桌面版' }))
    $keepEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = -1
    try { & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') @vArgs; $vCode = $global:LASTEXITCODE } catch { Write-Host ("升级验证没能跑起来：" + $_.Exception.Message) -ForegroundColor Red; $vCode = -1 }
    $ErrorActionPreference = $keepEap
  } else {
    Write-Host "找不到升级验证脚本：$verifier" -ForegroundColor Red
  }
  if($vCode -ne 0){
    Write-Host ("★升级验证未通过（exit={0}）：不打升级包 zip。升级包文件夹留在 {1} 供排查。" -f $vCode, $UP) -ForegroundColor Red
    if(Test-Path -LiteralPath $zipPath){
      $stale = $zipPath + '.stale-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
      try { Move-Item -LiteralPath $zipPath -Destination $stale -Force; Write-Host "  旧的同名 zip 已改名为：$stale（没删、可找回；它不是这次的包，别发）" -ForegroundColor Red }
      catch { Write-Host ("  旧的同名 zip 改名失败（{0}）——注意：{1} 是上一次的旧包，别当成这次的发出去。" -f $_.Exception.Message, $zipPath) -ForegroundColor Red }
    }
    $global:LASTEXITCODE = 1
    throw ("升级包验证未通过（_verify-upgrade.ps1 exit=$vCode），已拒绝打 zip：$UP")
  }
  Write-Host "升级验证通过。" -ForegroundColor Green
}

Step "5/5 打分发压缩包（启动器＝一键升级.cmd）"
& "$BASE\_pack-zip.ps1" -Pkg $UP -StartName '一键升级.cmd' -Repo $Repo
Write-Host ("升级包完成：{0}.zip" -f (Join-Path $Out $Name)) -ForegroundColor Green
# 构建记录 <升级包>.build.json：程序里的「检查更新」靠它判断有没有新版。没有它就只能按上传时间猜，刚装的最新版也会一直提示有新版。
& "$Pkg\runtime\node\node.exe" "$Repo\scripts\build-record.mjs" $zipPath "$Pkg\app\apps\backend\dist\build-info.json"
if($LASTEXITCODE -ne 0){ throw "升级包的构建记录没有写成：$zipPath.build.json" }
Write-Host "发布时请把升级包和它旁边的 .build.json 一起上传。" -ForegroundColor Green
