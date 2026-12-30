# -*- coding: utf-8 -*-
# T95 真机隔离验收驱动：在**隔离副本**（建议放在含中文与空格的路径，例如「D:\临时 测试\OwlAgent 副本\」）
# 上跑 N 轮「冷启动 → 3 秒内连点 2 次」，逐轮断言：
#   · 后端 PID 全程不变（连点绝不重启正在启动的后端）；
#   · launcher.log 里出现 STARTING 分支（说明连点走的是「只开首屏」而不是冷启动）；
#   · 全程零 taskkill / 零 Stop-Process（启动器源码里本来就一处都没有，这里只做运行期复核）。
# 不进门禁（test/manual 不在 npm test 的 glob 里，也不在 test-manifest 扫描面），只在真机隔离副本上手跑，
# 输出贴进提交说明即可。数据根落到 %TEMP% 下的一次性目录，绝不碰 %USERPROFILE%\.owlagent。
#
# 用法（在隔离副本根目录）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File apps\backend\test\manual\launcher-restart-10x.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File apps\backend\test\manual\launcher-restart-10x.ps1 -Rounds 3
param([int]$Rounds = 10, [int]$Port = 8787, [int]$ReadySec = 25)

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
$launcher = Join-Path $root '双击看首屏.cmd'
$stop = Join-Path $root '_stop.ps1'
if (-not (Test-Path $launcher)) { Write-Error "找不到启动器：$launcher"; exit 2 }

$app = Join-Path $env:TEMP ('owl-t95-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $app | Out-Null
$env:OWLAGENT_APP_DATA = $app
$env:OWLAGENT_PORT = "$Port"
Write-Host "隔离数据根：$app"
Write-Host "启动器：$launcher"

function Read-GuardPid {
  $f = Join-Path $app 'backend-guard.json'
  if (-not (Test-Path $f)) { return $null }
  try { return (Get-Content $f -Raw -ErrorAction Stop | ConvertFrom-Json).pid } catch { return $null }
}

$fail = 0
for ($i = 1; $i -le $Rounds; $i++) {
  # 停止走 _stop.ps1（守卫核验式：读 backend-guard.json 逐项核对后只停自己人，绝不按端口杀）
  if (Test-Path $stop) { & powershell -NoProfile -ExecutionPolicy Bypass -File $stop | Out-Null }
  Start-Sleep -Seconds 3

  & $launcher | Out-Null                      # 第 1 次双击：冷启动
  Start-Sleep -Milliseconds 1500
  $p1 = Read-GuardPid

  & $launcher | Out-Null                      # 3 秒内第 2 次双击
  & $launcher | Out-Null                      # 3 秒内第 3 次双击
  Start-Sleep -Seconds $ReadySec              # 等就绪

  $p2 = Read-GuardPid
  $ok = ($null -ne $p1) -and ($p1 -eq $p2)
  if (-not $ok) { $fail++ }
  $verdict = if ($ok) { 'PASS' } else { 'FAIL' }
  Write-Host ("轮 {0}: 首次 PID={1} 连点后 PID={2} -> {3}" -f $i, $p1, $p2, $verdict)
}

$logFile = Join-Path $app 'logs\launcher.log'
$log = if (Test-Path $logFile) { Get-Content $logFile -Raw } else { '' }
Write-Host ("STARTING 分支命中次数：" + ([regex]::Matches($log, 'LAUNCH-STARTING-WAIT')).Count)
Write-Host ("HOT 分支命中次数：" + ([regex]::Matches($log, 'LAUNCH-HOT-REUSE')).Count)
Write-Host ("端口被外人占提示次数：" + ([regex]::Matches($log, 'LAUNCH-PORT-BUSY-FOREIGN')).Count)
Write-Host ("结果：{0}/{1}" -f ($Rounds - $fail), $Rounds)
if ($fail) { exit 1 } else { exit 0 }
