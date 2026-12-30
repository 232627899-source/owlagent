# -*- coding: utf-8 -*-
# _start.ps1 —— OwlAgent 启动薄壳（T95·2026-09-05）
# 判定树与冷启动逻辑**只有一处真源**＝同目录的「双击看首屏.cmd」（打包时原样拷成「启动 OwlAgent.cmd」，两版字节一致）。
# 本脚本只把参数透传过去，绝不再自带第二套逻辑——历史上两份模板各写各的漂开了，才有了
# 「双击一下，把正在启动的后端按端口杀掉」这种事故。
#   .\_start.ps1            正常启动（判定：活着只开首屏 / 正在启动只开首屏 / 都不是才冷启动）
#   .\_start.ps1 -DryRun    只打印判定（LAUNCH-JUDGE=HOT|STARTING|COLD），不动任何进程、不开页面、不写日志
param([switch]$DryRun)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher = Join-Path $root '双击看首屏.cmd'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
  Write-Error "找不到启动器：$launcher（它是启动逻辑的唯一真源，缺了就没法启动）"
  exit 2
}
$argv = @()
if ($DryRun) { $argv += '--dry-run' }
# 直接把脚本绝对路径交给 cmd 时，它会先展开目录名里的 %变量%。
# 只让 cmd 取一次完整路径。保留调用方的当前目录和原来的环境变量。
$previous = $env:OWLA_START_CMD
try {
  $env:OWLA_START_CMD = $launcher
  & (Join-Path $env:SystemRoot 'System32\cmd.exe') /d /v:off /c '""%OWLA_START_CMD%""' @argv
} finally {
  $env:OWLA_START_CMD = $previous
}
exit $LASTEXITCODE
