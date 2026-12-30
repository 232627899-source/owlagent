# OwlAgent 云服务器部署包打包脚本
# 该脚本复用已经通过干净环境验证的完整包 app/runtime，补齐云端启动器和 HTTPS 反向代理。
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$SourcePackage = '',
  [string]$Out = '',
  [string]$Name = 'OwlAgent-cloud-server'
)

$ErrorActionPreference = 'Stop'

function FullPath([string]$value) {
  return [IO.Path]::GetFullPath($value).TrimEnd('\')
}

function CopyTree([string]$source, [string]$target, [string[]]$extra = @()) {
  $args = @($source, $target, '/E', '/MT:6', '/XJ', '/NP', '/NFL', '/NDL', '/NJH', '/NJS', '/R:1', '/W:1') + $extra
  $ErrorActionPreference = 'Continue'
  & robocopy @args | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if ($code -ge 8) { throw "robocopy 失败：$source -> $target，exit=$code" }
}

function WriteAscii([string]$path, [string]$text) {
  $normalized = ($text -replace "`r`n", "`n") -replace "`n", "`r`n"
  [IO.File]::WriteAllText($path, $normalized, [Text.Encoding]::ASCII)
}

function WriteUtf8Bom([string]$path, [string]$text) {
  $normalized = ($text -replace "`r`n", "`n") -replace "`n", "`r`n"
  [IO.File]::WriteAllText($path, $normalized, (New-Object Text.UTF8Encoding($true)))
}

if (!$SourcePackage) {
  $base = Join-Path ([Environment]::GetFolderPath('Desktop')) 'owlagent终极版安装包'
  $candidate = Get-ChildItem -LiteralPath $base -Directory -Filter '_optimized-*' |
    Where-Object { (Test-Path -LiteralPath "$($_.FullName)\OwlAgent\启动 OwlAgent.cmd") -and
      (Test-Path -LiteralPath "$($_.FullName)\_verify-result.txt") -and
      ([IO.File]::ReadAllText("$($_.FullName)\_verify-result.txt").Trim() -eq 'PASS') } |
    Sort-Object Name -Descending | Select-Object -First 1
  if (!$candidate) { throw '请提供通过验证的桌面版目录 -SourcePackage' }
  $SourcePackage = Join-Path $candidate.FullName 'OwlAgent'
}
if (!$Out) {
  $Out = Split-Path -Parent $SourcePackage
  if (Test-Path -LiteralPath (Join-Path $Out $Name)) {
    $Out = Join-Path $Out ('cloud-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  }
}
if ($Name -notmatch '^OwlAgent-cloud-server(?:-[A-Za-z0-9_]+)?$') { throw '云端输出名称无效' }
$repoRoot = FullPath $Repo
$sourceRoot = FullPath $SourcePackage
$outRoot = FullPath $Out
$packageRoot = Join-Path $outRoot $Name
$proxySource = Join-Path $repoRoot 'scripts\owlagent-https-proxy.js'

foreach ($path in @($sourceRoot, (Join-Path $sourceRoot 'app'), (Join-Path $sourceRoot 'runtime'), $proxySource)) {
  if (-not (Test-Path -LiteralPath $path)) { throw "找不到云端打包来源：$path" }
}

if (Test-Path -LiteralPath $packageRoot) {
  throw "输出目录已存在。请指定新的 -Out 目录以保留旧版及其数据 $packageRoot"
}
. (Join-Path $repoRoot 'scripts\office-package.ps1')
$filter = @('/XD','__pycache__','/XF','*.pyc')
$office = @()
$officeRoot = Join-Path $sourceRoot 'app\vendor\libreoffice'
if (Test-Path -LiteralPath $officeRoot) { $office = @(Get-OfficeCopyExclusions $officeRoot) }
New-Item -ItemType Directory -Path $packageRoot -Force | Out-Null
CopyTree (Join-Path $sourceRoot 'app') (Join-Path $packageRoot 'app') ($filter + $office)
CopyTree (Join-Path $sourceRoot 'runtime') (Join-Path $packageRoot 'runtime') $filter
Copy-Item -LiteralPath (Join-Path $sourceRoot '_stop.ps1') -Destination $packageRoot
Copy-Item -LiteralPath $proxySource -Destination (Join-Path $packageRoot 'owlagent-https-proxy.js') -Force
New-Item -ItemType Directory -Force -Path (Join-Path $packageRoot 'cert') | Out-Null
$certReadme = @'
OwlAgent HTTPS certificate folder

Copy the following two files into this folder before starting the HTTPS launcher:
  fullchain.pem
  privkey.pem

This package intentionally contains no real certificate or private key.
'@
WriteAscii (Join-Path $packageRoot 'cert\README.txt') $certReadme

foreach ($file in @('cloud-supervisor.ps1', 'install-cloud-autostart.ps1', 'install-cloud-autostart.cmd', 'remove-cloud-autostart.cmd')) {
  $source = Join-Path $repoRoot ('scripts\' + $file)
  if (-not (Test-Path -LiteralPath $source)) { throw "找不到云端辅助脚本：$source" }
  Copy-Item -LiteralPath $source -Destination (Join-Path $packageRoot $file) -Force
}

$launcher = @'
@echo off
setlocal
cd /d "%~dp0"
set "OWLAGENT_APP_DATA=%~dp0data\app"
set "OWLAGENT_AGENT_DATA=%~dp0data\agent"
set "OWLAGENT_PORT=8787"
__EXTRA__
echo OwlAgent __MODE__ - see data\app\logs for startup details.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cloud-supervisor.ps1" -Mode __MODE__ -Manual %*
set "rc=%errorlevel%"
if not "%rc%"=="0" if "%~1"=="" pause
exit /b %rc%
'@
$ports = @'
set "OWLAGENT_HTTPS_PORT=443"
set "OWLAGENT_HTTP_PORT=80"
'@
$stop = @'
@echo off
setlocal
set "OWLAGENT_APP_DATA=%~dp0data\app"
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0cloud-supervisor.ps1" -StopService
set "rc=%errorlevel%"
if not "%rc%"=="0" if "%~1"=="" pause
exit /b %rc%
'@
WriteAscii (Join-Path $packageRoot '启动 OwlAgent-云服务器.cmd') ($launcher.Replace('__MODE__','Http').Replace('__EXTRA__','echo Plain HTTP. Use only on a trusted network.'))
WriteAscii (Join-Path $packageRoot '启动 OwlAgent-HTTPS反向代理.cmd') ($launcher.Replace('__MODE__','Https').Replace('__EXTRA__',$ports))
WriteAscii (Join-Path $packageRoot '停止 OwlAgent.cmd') $stop

$guide = @'
OwlAgent 云服务器部署版 · Windows x64

1. 将完整包解压到独立的可写目录。升级旧安装请使用云端升级包，保留 data 和 cert。
2. 域名访问时，将服务器证书链 fullchain.pem 和私钥 privkey.pem 放入 cert，再运行「启动 OwlAgent-HTTPS反向代理.cmd」。保持窗口打开。后端启动期间 HTTPS 会短暂返回 503，出现 READY 后即可访问。仅需在安全组和防火墙放行 443，启用 HTTP 跳转时再放行 80。后端端口 8787 只监听本机。
3. 在可信内网直接访问 IP 时，运行「启动 OwlAgent-云服务器.cmd」，默认使用 HTTP 8787。仅向需要访问的来源放行，启动器不会自动修改防火墙。
4. 若需自定义端口，修改对应启动器内的数字，HTTP 跳转端口设为 0 可关闭跳转。修改前请先停止服务。启动和自动看护使用同一组端口。日志在 data\app\logs。
5. 开机看护为可选项。管理员运行 install-cloud-autostart.cmd 默认使用 HTTPS。仅在内网使用明文访问时，运行 install-cloud-autostart.cmd -Http。计划任务以当前用户运行，开机触发并每 5 分钟检查一次。移除任务请以管理员运行 remove-cloud-autostart.cmd。
6. 停止服务请运行「停止 OwlAgent.cmd」。停止后看护保持暂停，重新手动启动即可恢复。切换访问模式前请先停止服务，已安装看护的请同步调整任务模式。
7. 如需可选组件，请先停止服务，完整解压 OwlAgent-public-windows-dependencies.zip，或使用已有的 04 依赖目录。将含 app 和 runtime 的云服务器程序目录拖到「一键安装依赖.cmd」上，核对组件来源后按需安装。本地语音和离线对话需自备兼容的离线包。
8. 本包不含运行账号、会话、服务证书和私钥。请使用独立的部署账号，限制其他用户对安装目录的写权限，并在开放公网前完成管理员账号设置。
'@
WriteUtf8Bom (Join-Path $packageRoot '云服务器部署说明.txt') $guide
foreach ($forbidden in @('data', 'app\cert')) {
  if (Test-Path -LiteralPath (Join-Path $packageRoot $forbidden)) { throw "云端包不应包含 $forbidden" }
}
if (Get-ChildItem -LiteralPath (Join-Path $packageRoot 'app\vendor\libreoffice') -Filter '*.msi' -File -ErrorAction SilentlyContinue) { throw '云端包不应包含 LibreOffice MSI 安装包' }
foreach ($required in @('_stop.ps1', 'app\scripts\supervisor.mjs', 'app\apps\backend\dist\index.js', 'app\apps\frontend\dist\index.html', 'runtime\node\node.exe', 'runtime\python\python.exe', 'owlagent-https-proxy.js', 'cloud-supervisor.ps1', 'install-cloud-autostart.ps1', 'install-cloud-autostart.cmd', 'remove-cloud-autostart.cmd', '启动 OwlAgent-云服务器.cmd', '启动 OwlAgent-HTTPS反向代理.cmd', '停止 OwlAgent.cmd', 'cert\README.txt')) {
  if (-not (Test-Path -LiteralPath (Join-Path $packageRoot $required))) { throw "云端包缺少 $required" }
}

$size = (Get-ChildItem -LiteralPath $packageRoot -Recurse -File -Force | Measure-Object Length -Sum).Sum
Write-Host ("云端完整包完成：{0} · {1} MB · {2}" -f $packageRoot, [math]::Round($size / 1MB), $Name) -ForegroundColor Green
Write-Host '下一步请调用 _build-upgrade-package.ps1 -Cloud 生成并验证云端升级包。' -ForegroundColor DarkGray
