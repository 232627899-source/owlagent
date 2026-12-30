# OwlAgent · 升级包「数据无损 + 真能跑」验证（真跑真断言，绝不让用户当测试员）
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File _verify-upgrade.ps1 -Up <升级包文件夹> -Primary <主启动器名> [-Cloud] [-Repo <仓库>]
# 干什么： 造一个「已用了一阵、装满数据」的假旧安装（账号/大模型Key/外部通道会话/记忆/知识库/对话记录，云端再加 SSL 证书，
#          再加用户自己下到 app\本地多模态 里的 GB 级语音模型与自装引擎文件），
#          用「真·一键升级.cmd」升上去（OWLAGENT_UPGRADE_NOSTOP=1 只为测试不碰正在运行的 8787），再逐条断言：
#            · 每个用户数据文件 SHA256 分毫不变（数据无损——用户最在意的红线）
#            · 云端 cert 里的证书 SHA256 分毫不变
#            · app\本地多模态 里用户自下的模型 / 自装引擎文件 SHA256 分毫不变，原有 ffmpeg 保持不变（发现 #26）
#            · 旧程序文件被清掉、新程序装上（升级真生效）
#            · 升级后的**每一个**启动器仍把两个数据根指向 %~dp0data\app 与 %~dp0data\agent（不会「数据还在却被当丢」·发现 #27）
#            · 升级工具本身（一键升级.cmd / _upgrade.ps1 / 升级说明.txt）不会被装进用户目录
#            · 升级后的程序**真跑一次**：经 app\scripts\supervisor.mjs 拉起、/api/health ready、播种落在 data\app，
#              再放停止旗标收干净（「真能跑」四个字从此是量出来的，不是写在标题里的·发现 #29）
#            · 变体：payload 里**没有** app\本地多模态 时，用户模型照样一个字节不许少（发现 #26：保护不能只靠「payload 恰好带着 ffmpeg」）
#            · 停不下来时强行结束后台、换到一半中断后重跑、换回上一版、旧名字启动器的云端安装，各真跑一遍
# ★两种入口都要真跑（用户 2026-07-13 云端真机踩坑：双击、选完文件夹命令行「毫无提示直接关闭」）：
#    · 入口A＝把安装夹当参数传给「一键升级.cmd」（拖拽 / 脚本化路径）。
#    · 入口B＝不传参数、用环境变量 OWLAGENT_UPGRADE_DIR 喂目录 —— 这正是用户「双击→选完文件夹之后」那条真实代码路径
#      （对话框本身用户已能弹出，真正出错的是选完之后那段；这里免去人手点一下对话框，其余分毫一致）。
# 全程用临时目录、临时端口都不碰；跑完清理。看到「通过 N · 失败 0」才算这包能发。
param(
  [Parameter(Mandatory=$true)][string]$Up,
  [Parameter(Mandatory=$true)][string]$Primary,
  [switch]$Cloud,
  [string]$Repo = (Split-Path -Parent $PSScriptRoot)   # 只用来找仓库里的真备份目录绊线脚本（scripts\real-backup-tripwire.mjs）
)
$ErrorActionPreference = 'Stop'
if(-not (Test-Path "$Up\一键升级.cmd")){ throw "找不到升级器：$Up\一键升级.cmd" }
if(-not (Test-Path "$Up\_upgrade.ps1")){ throw "找不到升级逻辑脚本：$Up\_upgrade.ps1（纯 ASCII 引导壳必须与它成对）" }
if(-not (Test-Path "$Up\换回上一版.cmd")){ throw "找不到换回旧版的入口：$Up\换回上一版.cmd" }
if(-not (Test-Path "$Up\payload\app")){ throw "找不到升级包 payload\app：$Up" }
# 共用量具（端口探测 / 真启动链）：与 _verify-cleanroom.ps1 同一份，见 _verify-common.ps1 文件头
$commonLib = Join-Path $PSScriptRoot '_verify-common.ps1'
if(-not (Test-Path -LiteralPath $commonLib)){ throw "找不到共用验证件：$commonLib（与本脚本同目录）" }
. $commonLib
# 升级包文件清单生成件（2026-09-16 三道保险）：变体与新增用例自己拼的迷你升级包，也用打包脚本那同一份函数生成清单
$manifestLib = Join-Path $PSScriptRoot '_upgrade-manifest.ps1'
if(-not (Test-Path -LiteralPath $manifestLib)){ throw "找不到升级包清单生成件：$manifestLib（与本脚本同目录）" }
. $manifestLib
if(-not (Test-Path "$Up\payload-manifest.txt")){ throw "被测升级包缺文件清单：$Up\payload-manifest.txt（打包脚本应在组装 payload 后生成）" }

# —— 本机真备份目录绊线·开跑前拍照（量法见 _verify-common.ps1 末尾）：升级后真跑的后端是「临时安装里的 data + 本机真 USERPROFILE」，
#    产品若把临时根的备份算回了 %USERPROFILE%\OwlAgent备份，用户的真备份目录就会被写、被轮转。整轮开跑前拍照、整轮跑完对照；
#    说不清来历的变化 / 量不了＝一项红＝退出码 1＝升级包打包脚本拒绝打 zip。node 用升级包 payload 里随包的那个。
$tripwireNode = Join-Path $Up 'payload\runtime\node\node.exe'
$tripwireSnap = Join-Path $PSScriptRoot ('owlagent-tripwire-upgrade-' + [guid]::NewGuid().ToString('N').Substring(0,8) + '.json')
$tripwireStart = Start-RealBackupTripwire -Node $tripwireNode -Repo $Repo -SnapshotFile $tripwireSnap
if($tripwireStart.Ok){ Write-Host ("真备份绊线：" + $tripwireStart.Detail) } else { Write-Host ("真备份绊线：" + $tripwireStart.Detail) -ForegroundColor Red }

$pass = 0; $fail = 0
function Chk($name, $cond, $detail){ if($cond){ $script:pass++; Write-Host ("  [OK]   " + $name + " " + $detail) } else { $script:fail++; Write-Host ("  [FAIL] " + $name + " " + $detail) -ForegroundColor Red } }
function Sha($p){ if(Test-Path -LiteralPath $p){ (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash } else { $null } }
$cleanPath = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"

# 用户自己下到 app\本地多模态 里的东西（发现 #26）：语音合成 / 语音识别模型（后端按 models\kokoro\kokoro-v1.1-zh.onnx、
#   models\sense-voice 找它们）和自装的语音引擎运行文件。升级只动程序——这些一个字节都不许变，更不许被 /MIR 当多余文件删掉。
#   用随机字节（每次不同）写几 MB：路径与真实用户一致，SHA 不可能碰巧相等；体积不影响 robocopy 的取舍、只影响耗时。
function New-UserMmFiles([string]$installRoot){
  $spec = [ordered]@{
    'app\本地多模态\models\kokoro\kokoro-v1.1-zh.onnx'                     = 3MB
    'app\本地多模态\models\sense-voice\model.int8.onnx'                    = 2MB
    'app\本地多模态\models\sense-voice\tokens.txt'                          = 4KB
    'app\本地多模态\engines\asr-python\user-installed-voice-runtime.dll'    = 256KB
  }
  $h = [ordered]@{}
  $rnd = New-Object System.Random
  foreach($rel in $spec.Keys){
    $fp = Join-Path $installRoot $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $fp -Parent) | Out-Null
    $bytes = New-Object byte[] ([int]$spec[$rel]); $rnd.NextBytes($bytes)
    [IO.File]::WriteAllBytes($fp, $bytes)
    $h[$rel] = Sha $fp
  }
  return $h
}
function Test-UserMmIntact([string]$installRoot, $before){
  $bad = @()
  foreach($rel in $before.Keys){ $now = Sha (Join-Path $installRoot $rel); if(-not $now -or $now -ne $before[$rel]){ $bad += $rel } }
  return ,$bad
}

# 真跑一次升级并逐条断言。$mode = 'arg'（传参）/ 'env'（不传参、走 OWLAGENT_UPGRADE_DIR，＝用户双击选完文件夹的真实路径）。
# $RunProgram：升级完之后要不要把升级后的程序真起一次（只在一个入口里跑——两个入口升出来的程序一模一样，跑一次就够）。
function Invoke-UpgradeCase([string]$mode, [bool]$RunProgram){
  Write-Host ("`n########## 入口【" + $mode + "】：真跑「一键升级.cmd」 ##########")
  $root = Join-Path $env:TEMP ("owlagent-upgtest-" + $mode + "-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $old  = Join-Path $root 'installed'
  New-Item -ItemType Directory -Force -Path $old | Out-Null
  Write-Host "假旧安装目录：$old"

  # (1) 旧「程序」：让 app\ / runtime\ / 主启动器 都存在（过校验），并埋几个「应被升级清掉」的旧文件。
  New-Item -ItemType Directory -Force -Path "$old\app\stale" | Out-Null
  New-Item -ItemType Directory -Force -Path "$old\runtime" | Out-Null
  Set-Content -LiteralPath "$old\app\OLDMARKER.txt" -Value 'old-program-should-be-removed' -Encoding ascii
  Set-Content -LiteralPath "$old\app\stale\old.js" -Value 'stale' -Encoding ascii
  Set-Content -LiteralPath "$old\runtime\OLDRUNTIME.txt" -Value 'old-runtime' -Encoding ascii
  Set-Content -LiteralPath "$old\$Primary" -Value '@echo OLD LAUNCHER (should be replaced)' -Encoding ascii
  # (1b) 旧版随包 ffmpeg（程序的一部分，升级应当把它换成新版）+ 用户自下的模型 / 自装引擎（绝不许动·发现 #26）
  New-Item -ItemType Directory -Force -Path "$old\app\本地多模态\engines\ffmpeg" | Out-Null
  Set-Content -LiteralPath "$old\app\本地多模态\engines\ffmpeg\ffmpeg.exe" -Value 'OLD-FFMPEG' -Encoding ascii
  $componentHashes = @{}
  foreach($sample in @('vendor\libreoffice\program\old-office.bin','vendor\poppler\Library\bin\old-poppler.bin','engine\owlagent_engine\plugins\showcase_promo\fonts\old-promo.ttc')){
    $path = Join-Path "$old\app" $sample
    New-Item -ItemType Directory -Force -Path (Split-Path $path -Parent) | Out-Null
    Set-Content -LiteralPath $path -Encoding ascii -Value ([guid]::NewGuid().ToString())
    $componentHashes[$sample] = Sha $path
  }
  $componentHashes['本地多模态\engines\ffmpeg\ffmpeg.exe'] = Sha "$old\app\本地多模态\engines\ffmpeg\ffmpeg.exe"

  $mmBefore = New-UserMmFiles $old

  # (2) 用户「数据」——升级绝不能动的（每个记住 SHA256 待比对）。含外部通道会话、大模型Key、记忆、知识库、对话记录。
  $dataFiles = @{
    'data\app\accounts.json'                 = '{"admin":"pbkdf2$deadbeef","users":[{"u":"wang","role":"admin"}]}'
    'data\app\config\models.json'            = '{"openai":{"apiKey":"sk-PRESERVE-ME-1234567890"},"deepseek":{"apiKey":"ds-KEEP-ME"}}'
    'data\app\config\channels.json'          = '{"wecom":{"session":"scanned-qr-token-ABCDEF","corpId":"ww123"},"feishu":{"bound":true}}'
    'data\agent\memory\MEMORY.md'            = "# 我的记忆`n- 客户偏好`n- 一堆长期沉淀"
    'data\agent\knowledge\kb.bin'            = 'BINARY-KB-INDEX-CONTENT-do-not-touch'
    'data\agent\conversations\c-001.json'    = '{"id":"c-001","msgs":[{"r":"user","t":"你好"},{"r":"ai","t":"在的"}]}'
    'data\app\skills\my-skill.json'          = '{"name":"我的技能","steps":["a","b"]}'
    'data\app\logs\backend-2026.log'         = 'some old log lines that also live under data'
  }
  $before = @{}
  foreach($rel in $dataFiles.Keys){
    $fp = Join-Path $old $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $fp -Parent) | Out-Null
    Set-Content -LiteralPath $fp -Value $dataFiles[$rel] -Encoding utf8
    $before[$rel] = Sha $fp
  }

  # (3) 云端专属：用户自己的 SSL 证书（cert\），升级同样绝不能动。
  $certFiles = @('cert\fullchain.pem','cert\privkey.pem')
  if($Cloud){
    foreach($rel in $certFiles){
      $fp = Join-Path $old $rel
      New-Item -ItemType Directory -Force -Path (Split-Path $fp -Parent) | Out-Null
      Set-Content -LiteralPath $fp -Value ("FAKE-" + $rel + "-USER-OWNED-" + [guid]::NewGuid().ToString('N')) -Encoding ascii
      $before[$rel] = Sha $fp
    }
  }

  # ---- 真跑「一键升级.cmd」（无人值守：YES 跳确认、NOSTOP 跳自动停止不碰 8787）----
  $env:OWLAGENT_UPGRADE_YES = '1'
  $env:OWLAGENT_UPGRADE_NOSTOP = '1'
  $outLog = Join-Path $root 'upg.out.log'
  $errLog = Join-Path $root 'upg.err.log'
  if($mode -eq 'arg'){
    Remove-Item Env:\OWLAGENT_UPGRADE_DIR -ErrorAction SilentlyContinue
    Write-Host "运行：一键升级.cmd `"$old`"（入口A：安装夹当参数传入）"
    $p = Start-Process -FilePath "$Up\一键升级.cmd" -ArgumentList ('"' + $old + '"') -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  } else {
    # 入口B：不传参数，用 OWLAGENT_UPGRADE_DIR 喂目录——走用户双击「选完文件夹之后」那条真实代码路径。
    $env:OWLAGENT_UPGRADE_DIR = $old
    Write-Host "运行：一键升级.cmd（入口B：不传参数，OWLAGENT_UPGRADE_DIR=选中的文件夹）"
    $p = Start-Process -FilePath "$Up\一键升级.cmd" -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    Remove-Item Env:\OWLAGENT_UPGRADE_DIR -ErrorAction SilentlyContinue
  }
  $code = $p.ExitCode
  Remove-Item Env:\OWLAGENT_UPGRADE_YES -ErrorAction SilentlyContinue
  Remove-Item Env:\OWLAGENT_UPGRADE_NOSTOP -ErrorAction SilentlyContinue

  Write-Host "==== 入口【$mode】断言 ===="
  Chk ("[" + $mode + "] 升级器退出码=0（成功，绝无静默关闭）") ($code -eq 0) ("exit=" + $code)

  # A) 用户数据分毫不变（数据无损红线）——必须在「真跑升级后的程序」之前比：程序一起来就会往 data 里写日志、播种
  $dataOK = 0; $dataBad = 0
  foreach($rel in $dataFiles.Keys){
    $fp = Join-Path $old $rel
    $now = Sha $fp
    if($now -and $now -eq $before[$rel]){ $dataOK++ } else { $dataBad++; Write-Host ("      · 数据被动了/丢了：" + $rel + "  before=" + $before[$rel] + " now=" + $now) -ForegroundColor Red }
  }
  Chk ("[" + $mode + "] 全部用户数据 SHA256 分毫不变") ($dataBad -eq 0) ("完好=" + $dataOK + " / " + $dataFiles.Count)

  # B) 云端证书分毫不变
  if($Cloud){
    $certBad = 0
    foreach($rel in $certFiles){ $fp = Join-Path $old $rel; if((Sha $fp) -ne $before[$rel]){ $certBad++ } }
    Chk ("[" + $mode + "] 用户 SSL 证书 cert\ SHA256 分毫不变") ($certBad -eq 0) ("检查 " + $certFiles.Count + " 个证书文件")
  }

  # 保留用户选装的模型、浏览器、媒体和文档组件。
  $mmBad = Test-UserMmIntact $old $mmBefore
  Chk ("[" + $mode + "] app\本地多模态 里用户自下的语音模型与自装引擎文件 SHA256 分毫不变") ($mmBad.Count -eq 0) ("完好=" + ($mmBefore.Count - $mmBad.Count) + " / " + $mmBefore.Count + $(if($mmBad.Count){ " 被动了/丢了：" + ($mmBad -join '；') } else { '' }))
  foreach ($sample in $componentHashes.Keys) {
    Chk "[$mode] 升级后保留可选组件 $sample" ($componentHashes[$sample] -eq (Sha (Join-Path "$old\app" $sample))) 'SHA256'
  }

  # C) 旧程序被清、新程序装上（升级真生效）
  Chk ("[" + $mode + "] 旧程序文件被清掉 app\OLDMARKER.txt") (-not (Test-Path "$old\app\OLDMARKER.txt")) ""
  Chk ("[" + $mode + "] 旧程序文件被清掉 app\stale\old.js") (-not (Test-Path "$old\app\stale\old.js")) ""
  Chk ("[" + $mode + "] 旧运行时文件被清掉 runtime\OLDRUNTIME.txt") (-not (Test-Path "$old\runtime\OLDRUNTIME.txt")) ""
  Chk ("[" + $mode + "] 新程序装上 app\apps\backend\dist\index.js") (Test-Path "$old\app\apps\backend\dist\index.js") ""
  Chk ("[" + $mode + "] 新前端装上 app\apps\frontend\dist\index.html") (Test-Path "$old\app\apps\frontend\dist\index.html") ""
  Chk ("[" + $mode + "] 随包 node 装上 runtime\node\node.exe") (Test-Path "$old\runtime\node\node.exe") ""

  # D) 随包 python 的 ._pth 在，且仍显式带引擎目录（否则随包 python import 不到引擎）
  #   版本号不写死（2026-09-24 随包 3.11.9 → 3.14.7）：认和 python3xx.dll 同名的那份 ._pth；旧版本的 ._pth 必须已被镜像清掉（只许剩一份）。
  $pyDll = @(Get-ChildItem -LiteralPath "$old\runtime\python" -Filter 'python3*.dll' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^python3\d{2,}\.dll$' })
  $pths = @(Get-ChildItem -LiteralPath "$old\runtime\python" -Filter 'python3*._pth' -ErrorAction SilentlyContinue)
  $pth = if($pyDll.Count -eq 1){ "$old\runtime\python\$($pyDll[0].BaseName)._pth" } else { '' }
  $pthOK = $pth -and ($pths.Count -eq 1) -and (Test-Path $pth) -and ((Get-Content -LiteralPath $pth -Raw) -match 'app\\engine')
  Chk ("[" + $mode + "] 随包 python ._pth 在且仍带引擎目录") $pthOK ""

  # E) ★关键：升级后的**每一个**启动器仍把两个数据根指向同一位置（不会「数据还在却被当丢」·发现 #27）
  #   旧写法只查主启动器的 APP_DATA 一行；可 AGENT_DATA 一丢，后端就把智能体数据根解析到 %LOCALAPPDATA%\OwlAgent\agent，
  #   各角色的会话、记忆、凭据、任务在界面上「全没了」（文件其实还在 data\agent 里）。云端 HTTPS 启动器此前完全不在检查范围。
  #   何时会红：payload 里的某个启动器没装上；任一「启动*.cmd」缺 OWLAGENT_APP_DATA=%~dp0data\app 或 OWLAGENT_AGENT_DATA=%~dp0data\agent；
  #            主启动器还是旧占位。
  $payloadLaunchers = @(Get-ChildItem -LiteralPath "$Up\payload" -File -Filter '启动*.cmd' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  $installedLaunchers = @(Get-ChildItem -LiteralPath $old -File -Filter '启动*.cmd' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  $missingLaunchers = @($payloadLaunchers | Where-Object { $installedLaunchers -notcontains $_ })
  Chk ("[" + $mode + "] payload 里的启动器升级后一个不少（" + ($payloadLaunchers -join '、') + "）") (($payloadLaunchers.Count -gt 0) -and ($payloadLaunchers -contains $Primary) -and ($missingLaunchers.Count -eq 0)) $(if($missingLaunchers.Count){ "没装上：" + ($missingLaunchers -join '、') } elseif($payloadLaunchers -notcontains $Primary){ "payload 里没有主启动器 $Primary" } else { '' })
  foreach($ln in $installedLaunchers){
    $lc = [IO.File]::ReadAllText((Join-Path $old $ln), [Text.Encoding]::UTF8)
    $hasApp = ($lc -match 'OWLAGENT_APP_DATA=%~dp0data\\app(["\r\n]|$)')
    $hasAgent = ($lc -match 'OWLAGENT_AGENT_DATA=%~dp0data\\agent(["\r\n]|$)')
    Chk ("[" + $mode + "] 升级后「" + $ln + "」仍把数据指向 %~dp0data\app 与 %~dp0data\agent") ($hasApp -and $hasAgent) ("APP_DATA=" + $hasApp + " AGENT_DATA=" + $hasAgent)
  }
  $lcPrimary = if(Test-Path -LiteralPath "$old\$Primary"){ Get-Content -LiteralPath "$old\$Primary" -Raw } else { '' }
  Chk ("[" + $mode + "] 升级后启动器已换成新版（不再是旧占位）") ($lcPrimary -and ($lcPrimary -notmatch 'OLD LAUNCHER')) ""

  # F) 升级工具本身不该被装进用户目录
  Chk ("[" + $mode + "] 一键升级.cmd 没被装进安装目录") (-not (Test-Path "$old\一键升级.cmd")) ""
  Chk ("[" + $mode + "] _upgrade.ps1 没被装进安装目录") (-not (Test-Path "$old\_upgrade.ps1")) ""
  Chk ("[" + $mode + "] 升级说明.txt 没被装进安装目录") (-not (Test-Path "$old\升级说明.txt")) ""
  Chk ("[" + $mode + "] 换回上一版.cmd 没被装进安装目录") (-not (Test-Path "$old\换回上一版.cmd")) ""
  Chk ("[" + $mode + "] payload-manifest.txt 没被装进安装目录") (-not (Test-Path "$old\payload-manifest.txt")) ""
  # 三道保险·成功路径：版本记下了、升级前的程序备份留下了（且备份里绝不含 data / cert）、升级器报过「升级包完整」
  $mfCommit = ((Get-Content -LiteralPath "$Up\payload-manifest.txt" -Encoding UTF8) | Where-Object { $_ -like 'commit=*' } | Select-Object -First 1)
  $verOk = $false
  try { $vj = Get-Content -LiteralPath "$old\owlagent-version.json" -Raw -Encoding UTF8 | ConvertFrom-Json; $verOk = (('commit=' + [string]$vj.commit) -eq $mfCommit) } catch { $verOk = $false }
  Chk ("[" + $mode + "] 升级后记下了装上的版本 owlagent-version.json（与升级包清单一致）") $verOk ("清单 " + $mfCommit)
  Chk ("[" + $mode + "] 升级前的程序备份留在 _upgrade-prev（旧程序文件在备份里）") ((Test-Path "$old\_upgrade-prev\app\OLDMARKER.txt") -and (Test-Path "$old\_upgrade-prev\runtime\OLDRUNTIME.txt")) ""
  Chk ("[" + $mode + "] 备份里绝不含 data / cert / 本地多模态") (-not (Test-Path "$old\_upgrade-prev\data") -and -not (Test-Path "$old\_upgrade-prev\cert") -and -not (Test-Path "$old\_upgrade-prev\app\本地多模态")) ""
  $outText = if(Test-Path -LiteralPath $outLog){ Get-Content -LiteralPath $outLog -Raw -Encoding UTF8 } else { '' }
  Chk ("[" + $mode + "] 升级器动手前核对过升级包完整") ($outText -match '升级包完整') ""

  # G) 升级后的程序真跑一次（发现 #29）：数据比对已在上面做完（程序一起来就会写 data），这里才起。
  #   与升级后的启动器同款环境：数据根＝<安装根>\data\app / data\agent、随包 node / python、测试端口（绝不碰 8787）、不写注册表；
  #   经 app\scripts\supervisor.mjs 这条真启动链拉起（缺同级模块、读错数据根、一起来就崩，都会在这里红——见 _verify-common.ps1 ①~⑨），
  #   ready 期间再断言出厂播种写在 data\app（程序找数据的位置与升级器保数据的位置是同一个）。
  if($RunProgram -and $code -eq 0){
    # 两种升级验证可并行运行，必须避免同时选中同一空闲端口。
    $runPort = if ($Cloud) { Get-FreePort 8911 } else { Get-FreePort 8811 }
    Write-Host ("  升级后真跑：端口=" + $runPort + "（数据根＝假安装里的 data）")
    $seedCheck = {
      param($h, $upPort, $upPath, $dataApp)
      $seeded = $false
      for($i = 0; $i -lt 30; $i++){ if(Test-Path -LiteralPath (Join-Path $dataApp 'seed-state.json')){ $seeded = $true; break }; Start-Sleep -Milliseconds 750 }
      return (New-VerifyResult '出厂播种写在升级后安装的 data\app（程序找数据的位置＝升级器保数据的位置）' $seeded ("seed-state.json " + $(if($seeded){ '已落盘' } else { '未落盘' }) + " @ " + $dataApp))
    }
    $run = @()
    try {
      $run = Invoke-SupervisorChainCheck -Node "$old\runtime\node\node.exe" -AppRoot "$old\app" -DataApp "$old\data\app" -DataAgent "$old\data\agent" -Port $runPort -LogDir (Join-Path $root 'run') -Python "$old\runtime\python\python.exe" -FrontendDist "$old\app\apps\frontend\dist" -CleanPath $cleanPath -Tag ("[" + $mode + "][升级后真跑] ") -WhileUp $seedCheck
    } catch { $run = @(New-VerifyResult ("[" + $mode + "][升级后真跑] 量具自身出错") $false ("$_")) }
    $run = @(@($run) | Where-Object { $_ -and ($_.PSObject.Properties.Name -contains 'Ok') })
    if($run.Count -eq 0){ $run = @(New-VerifyResult ("[" + $mode + "][升级后真跑] 有量出结果") $false '共用量具一条结果都没回——量具什么都没量到，不算过') }
    foreach($r in $run){ Chk $r.Name $r.Ok $r.Detail }
    $officeWork = Join-Path $root 'office-verify'
    New-Item -ItemType Directory -Force -Path $officeWork | Out-Null
    foreach($check in (Test-OwlCoreDocuments -Pkg $old -CleanPath $cleanPath)){
      Chk ("[" + $mode + "] " + $check.Name) $check.Ok $check.Detail
    }
    if((@($run) | Where-Object { -not $_.Ok }).Count -gt 0){
      $boot = Join-Path $old 'data\app\logs\backend-boot.out'
      if(Test-Path -LiteralPath $boot){ Write-Host '--- 升级后真跑 backend-boot.out（末 15 行）---'; Get-Content -LiteralPath $boot -Tail 15 }
    }
  } elseif($RunProgram){
    Chk ("[" + $mode + "] 升级后程序真跑") $false '升级器本身没成功（退出码≠0），无从起程序'
  }

  if($code -ne 0 -and (Test-Path $outLog)){ Write-Host '--- 升级器输出（末 40 行）---'; Get-Content $outLog -Tail 40 }
  # 清理临时目录（约 650MB）
  try { Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 变体（发现 #26）：payload 里**没有** app\本地多模态 时，用户模型也绝不能被 /MIR 清掉。
#   为什么要单测这一格：升级器对 app 做 /MIR 时靠一条 /XD 排除 本地多模态；实测这条排除只在「payload 里也有这个目录」时
#   才护得住目标端——payload 恰好带着 ffmpeg，保护才成立。哪天 payload 不带它（换了打包方式 / 精简包），
#   用户的 GB 级语音模型会被整目录删光，且不可恢复。这里用被测升级包里**原样**的「一键升级.cmd + _upgrade.ps1」，
#   配一个刻意不含 本地多模态 的最小 payload 真跑一次，量的就是升级器这条保护本身。
#   何时会红：升级器退出码≠0；用户模型 / 自装引擎任一文件被删或被改；旧程序文件没被清（说明镜像根本没跑，不能拿「没删」当保护成立）。
function Invoke-MmPayloadlessCase {
  Write-Host "`n########## 变体：payload 不含 app\本地多模态，用户模型仍须原样保留 ##########"
  $vroot = Join-Path $env:TEMP ("owlagent-upgtest-mmvariant-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $vup = Join-Path $vroot 'up'; $vold = Join-Path $vroot 'installed'
  New-Item -ItemType Directory -Force -Path "$vup\payload\app\apps\backend\dist", "$vup\payload\app\apps\frontend\dist", "$vup\payload\runtime\node", "$vup\payload\runtime\python" | Out-Null
  Copy-Item -LiteralPath "$Up\一键升级.cmd" -Destination "$vup\一键升级.cmd"
  Copy-Item -LiteralPath "$Up\_upgrade.ps1" -Destination "$vup\_upgrade.ps1"
  if(Test-Path -LiteralPath "$Up\payload\$Primary"){ Copy-Item -LiteralPath "$Up\payload\$Primary" -Destination "$vup\payload\$Primary" } else { Set-Content -LiteralPath "$vup\payload\$Primary" -Value '@echo off' -Encoding ascii }
  Set-Content -LiteralPath "$vup\payload\app\apps\backend\dist\index.js" -Value '// new' -Encoding ascii
  Set-Content -LiteralPath "$vup\payload\app\apps\frontend\dist\index.html" -Value '<div id="app"></div>' -Encoding ascii
  Set-Content -LiteralPath "$vup\payload\runtime\node\node.exe" -Value 'placeholder' -Encoding ascii
  Set-Content -LiteralPath "$vup\payload\runtime\python\python.exe" -Value 'placeholder' -Encoding ascii
  New-Item -ItemType Directory -Force -Path "$vold\app\stale", "$vold\runtime" | Out-Null
  Set-Content -LiteralPath "$vold\app\stale\old.js" -Value 'stale' -Encoding ascii
  Set-Content -LiteralPath "$vold\$Primary" -Value '@echo OLD LAUNCHER (should be replaced)' -Encoding ascii
  $mmBefore = New-UserMmFiles $vold
  [void](Write-UpgradeManifest -PayloadDir "$vup\payload" -OutFile "$vup\payload-manifest.txt" -Repo $Repo)
  $env:OWLAGENT_UPGRADE_YES = '1'; $env:OWLAGENT_UPGRADE_NOSTOP = '1'; $env:OWLAGENT_UPGRADE_DIR = $vold
  $vcode = $null
  try {
    $p = Start-Process -FilePath "$vup\一键升级.cmd" -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $vroot 'upg.out.log') -RedirectStandardError (Join-Path $vroot 'upg.err.log')
    $vcode = $p.ExitCode
  } catch {
    $vcode = "起不来：$_"   # 本脚本是 Stop：量具自己出错也要落成一条红，绝不让整道验证半路炸掉、连结果行都不打
  } finally {
    Remove-Item Env:\OWLAGENT_UPGRADE_DIR, Env:\OWLAGENT_UPGRADE_YES, Env:\OWLAGENT_UPGRADE_NOSTOP -ErrorAction SilentlyContinue
  }
  Chk "[变体] 升级器退出码=0" ($vcode -eq 0) ("exit=" + $vcode)
  $mmBad = Test-UserMmIntact $vold $mmBefore
  Chk "[变体] payload 不含 本地多模态 时，用户自下的语音模型与自装引擎文件 SHA256 仍分毫不变" ($mmBad.Count -eq 0) ("完好=" + ($mmBefore.Count - $mmBad.Count) + " / " + $mmBefore.Count + $(if($mmBad.Count){ " 被删/被改：" + ($mmBad -join '；') + " ——升级器对 app 的 /MIR 排除只认 payload 里的路径；目标端的 app\本地多模态 也要排除（例如 /XD 同时写源端与目标端两条完整路径）" } else { '' }))
  Chk "[变体] 旧程序文件照样被清掉（证明镜像这一步真跑了，「没删」不是因为什么都没做）" (-not (Test-Path -LiteralPath "$vold\app\stale\old.js")) ""
  try { Remove-Item $vroot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# ======================== 升级器三道保险（2026-09-16）========================
# 一个最小「旧安装」：程序标记文件 + 一份用户数据（记 SHA256）。返回 @{ Old; DataSha }
function New-FakeOldInstall([string]$dir){
  New-Item -ItemType Directory -Force -Path "$dir\app\stale", "$dir\runtime\node", "$dir\data\app\config" | Out-Null
  Set-Content -LiteralPath "$dir\app\OLDMARKER.txt" -Value 'old-program' -Encoding ascii
  Set-Content -LiteralPath "$dir\app\stale\old.js" -Value 'stale' -Encoding ascii
  Set-Content -LiteralPath "$dir\runtime\OLDRUNTIME.txt" -Value 'old-runtime' -Encoding ascii
  Set-Content -LiteralPath "$dir\runtime\node\node.exe" -Value 'OLD-NODE' -Encoding ascii
  Set-Content -LiteralPath "$dir\$Primary" -Value '@echo OLD LAUNCHER (should be replaced)' -Encoding ascii
  Set-Content -LiteralPath "$dir\data\app\config\models.json" -Value '{"k":"sk-KEEP-ME"}' -Encoding ascii
  return (Sha "$dir\data\app\config\models.json")
}
# 迷你升级包：被测升级包原样的「一键升级.cmd + _upgrade.ps1」配一个小 payload，并用同一份生成件出清单
function New-MiniUpgrade([string]$dir, [string[]]$MoreLaunchers = @()){
  New-Item -ItemType Directory -Force -Path "$dir\payload\app\apps\backend\dist", "$dir\payload\runtime\node" | Out-Null
  Copy-Item -LiteralPath "$Up\一键升级.cmd" -Destination "$dir\一键升级.cmd"
  Copy-Item -LiteralPath "$Up\_upgrade.ps1" -Destination "$dir\_upgrade.ps1"
  Copy-Item -LiteralPath "$Up\换回上一版.cmd" -Destination "$dir\换回上一版.cmd"
  # 桌面版传进来的空数组绑到 [string[]] 上会变成 $null，不滤掉就多出一个空名字，写到 payload 文件夹上去。
  foreach($n in (@($Primary) + @($MoreLaunchers | Where-Object { $_ }))){ Set-Content -LiteralPath "$dir\payload\$n" -Value '@echo NEW LAUNCHER', 'set "OWLAGENT_PORT=8787"' -Encoding ascii }
  Set-Content -LiteralPath "$dir\payload\app\apps\backend\dist\index.js" -Value '// new backend' -Encoding ascii
  Set-Content -LiteralPath "$dir\payload\runtime\node\node.exe" -Value 'NEW-NODE-BINARY-PLACEHOLDER-LONGER' -Encoding ascii
  [void](Write-UpgradeManifest -PayloadDir "$dir\payload" -OutFile "$dir\payload-manifest.txt" -Repo $Repo)
}
# $Entry：双击哪一个。$extraEnv 里可以把 OWLAGENT_UPGRADE_NOSTOP 设回 0，让它真去停。
function Invoke-Upgrader([string]$upDir, [string]$oldDir, [string]$logDir, [hashtable]$extraEnv, [string]$Entry = '一键升级.cmd'){
  $env:OWLAGENT_UPGRADE_YES = '1'; $env:OWLAGENT_UPGRADE_NOSTOP = '1'; $env:OWLAGENT_UPGRADE_DIR = $oldDir
  foreach($k in @($extraEnv.Keys)){ Set-Item -Path ("Env:\" + $k) -Value $extraEnv[$k] }
  $out = Join-Path $logDir ('upg-' + [guid]::NewGuid().ToString('N').Substring(0,6) + '.out.log')
  try {
    $p = Start-Process -FilePath "$upDir\$Entry" -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError ($out + '.err')
    $code = $p.ExitCode
  } catch { $code = "起不来：$_" }
  finally {
    Remove-Item Env:\OWLAGENT_UPGRADE_DIR, Env:\OWLAGENT_UPGRADE_YES, Env:\OWLAGENT_UPGRADE_NOSTOP -ErrorAction SilentlyContinue
    foreach($k in @($extraEnv.Keys)){ Remove-Item -Path ("Env:\" + $k) -ErrorAction SilentlyContinue }
  }
  $text = if(Test-Path -LiteralPath $out){ Get-Content -LiteralPath $out -Raw -Encoding UTF8 } else { '' }
  return @{ Code = $code; Out = $text }
}

# 保险①：升级包不完整 → 动手前就停下（退出码 3），安装一个字节都不动。用真升级包、临时藏起 payload 里的一个真文件。
function Invoke-TamperedPayloadCase {
  Write-Host "`n########## 三道保险①：升级包不完整（藏起 payload 里一个文件）→ 动手前停下 ##########"
  $troot = Join-Path $env:TEMP ("owlagent-upgtest-tamper-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $told = Join-Path $troot 'installed'
  New-Item -ItemType Directory -Force -Path $told | Out-Null
  $dataSha = New-FakeOldInstall $told
  $victim = Get-ChildItem -LiteralPath "$Up\payload\app\apps\frontend\dist" -File | Select-Object -First 1
  $hidden = $victim.FullName + '.owl-hidden-by-verify'
  $victimSha = Sha $victim.FullName
  try {
    Move-Item -LiteralPath $victim.FullName -Destination $hidden
    $r = Invoke-Upgrader $Up $told $troot @{}
  } finally {
    if(Test-Path -LiteralPath $hidden){ Move-Item -LiteralPath $hidden -Destination $victim.FullName -Force }
  }
  Chk "[保险①] 升级包缺文件时退出码=3（动手前就停下）" ($r.Code -eq 3) ("exit=" + $r.Code)
  Chk "[保险①] 如实点名缺的是哪个文件" ($r.Out -match [regex]::Escape($victim.Name)) ""
  Chk "[保险①] 安装一个字节都没动（旧程序、旧运行时、旧启动器都还在，没开始备份）" ((Test-Path "$told\app\OLDMARKER.txt") -and (Test-Path "$told\runtime\OLDRUNTIME.txt") -and ((Get-Content -LiteralPath "$told\$Primary" -Raw) -match 'OLD LAUNCHER') -and -not (Test-Path "$told\_upgrade-prev")) ""
  Chk "[保险①] 用户数据 SHA256 分毫不变" ((Sha "$told\data\app\config\models.json") -eq $dataSha) ""
  Chk "[保险①] 被藏起的 payload 文件已原样放回（指纹一致·不留坏包）" ((Sha $victim.FullName) -eq $victimSha) ""
  try { Remove-Item $troot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 保险②：认版本、防误降级。旧安装记着 2099 年的版本 → 无人值守拒绝（退出码 4、不动）；带允许开关 → 照常升级。
function Invoke-DowngradeCase {
  Write-Host "`n########## 三道保险②：防误降级（装的版本比升级包新）##########"
  $droot = Join-Path $env:TEMP ("owlagent-upgtest-downgrade-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $dup = Join-Path $droot 'up'; $dold = Join-Path $droot 'installed'
  New-Item -ItemType Directory -Force -Path $dup, $dold | Out-Null
  New-MiniUpgrade $dup
  $dataSha = New-FakeOldInstall $dold
  Set-Content -LiteralPath "$dold\owlagent-version.json" -Value '{"product":"OwlAgent","commit":"future0","commitTime":"2099-01-01T00:00:00+08:00"}' -Encoding ascii
  $r1 = Invoke-Upgrader $dup $dold $droot @{}
  Chk "[保险②] 装的比升级包新时，无人值守拒绝降级（退出码=4）" ($r1.Code -eq 4) ("exit=" + $r1.Code)
  Chk "[保险②] 拒绝时安装一个字节都没动" ((Test-Path "$dold\app\OLDMARKER.txt") -and -not (Test-Path "$dold\app\apps\backend\dist\index.js") -and ((Get-Content -LiteralPath "$dold\owlagent-version.json" -Raw) -match 'future0')) ""
  $r2 = Invoke-Upgrader $dup $dold $droot @{ 'OWLAGENT_UPGRADE_ALLOW_DOWNGRADE' = '1' }
  Chk "[保险②] 明确允许降级时照常升级（退出码=0·能力不丢）" ($r2.Code -eq 0) ("exit=" + $r2.Code)
  Chk "[保险②] 降级确实装上了（新程序在、旧标记清掉、版本记录换成升级包的）" ((Test-Path "$dold\app\apps\backend\dist\index.js") -and -not (Test-Path "$dold\app\OLDMARKER.txt") -and -not ((Get-Content -LiteralPath "$dold\owlagent-version.json" -Raw) -match 'future0')) ""
  Chk "[保险②] 用户数据 SHA256 分毫不变" ((Sha "$dold\data\app\config\models.json") -eq $dataSha) ""
  $r3 = Invoke-Upgrader $dup $dold $droot @{}
  Chk "[保险②] 同一版本重跑照常放行（重跑升级包是补齐半截升级的正路）" ($r3.Code -eq 0) ("exit=" + $r3.Code)
  try { Remove-Item $droot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 保险③：覆盖中途出错 → 自动还原到升级前。app 已整份换成新版之后，runtime 里一个文件被占用写不进去（只许读、不许写）。
function Invoke-RestoreCase {
  Write-Host "`n########## 三道保险③：覆盖中途出错（运行时文件被占用）→ 自动还原 ##########"
  $rroot = Join-Path $env:TEMP ("owlagent-upgtest-restore-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $rup = Join-Path $rroot 'up'; $rold = Join-Path $rroot 'installed'
  New-Item -ItemType Directory -Force -Path $rup, $rold | Out-Null
  New-MiniUpgrade $rup
  $dataSha = New-FakeOldInstall $rold
  $lock = $null
  try {
    # 只许别人读、不许写：升级前的备份读得出它，覆盖时写不进去——正是「程序还开着、文件被占用」的样子
    $lock = [IO.File]::Open("$rold\runtime\node\node.exe", [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $r = Invoke-Upgrader $rup $rold $rroot @{}
  } finally {
    if($lock){ $lock.Dispose() }
  }
  Chk "[保险③] 覆盖出错时退出码=1（如实报没升成）" ($r.Code -eq 1) ("exit=" + $r.Code)
  Chk "[保险③] 升级器说了「已自动还原到升级前的版本」" ($r.Out -match '已自动还原到升级前的版本') ""
  Chk "[保险③] 已整份换掉的程序目录被还原（旧程序回来、新程序撤掉）" ((Test-Path "$rold\app\OLDMARKER.txt") -and (Test-Path "$rold\app\stale\old.js") -and -not (Test-Path "$rold\app\apps\backend\dist\index.js")) ""
  Chk "[保险③] 运行时目录也是升级前的样子" ((Test-Path "$rold\runtime\OLDRUNTIME.txt") -and ((Get-Content -LiteralPath "$rold\runtime\node\node.exe" -Raw) -match 'OLD-NODE')) ""
  Chk "[保险③] 启动器没被换（根目录文件在出错前根本没动）" ((Get-Content -LiteralPath "$rold\$Primary" -Raw) -match 'OLD LAUNCHER') ""
  Chk "[保险③] 没记下新版本号（没升成就不许写）" (-not (Test-Path "$rold\owlagent-version.json")) ""
  Chk "[保险③] 用户数据 SHA256 分毫不变" ((Sha "$rold\data\app\config\models.json") -eq $dataSha) ""
  # 放开占用后照说明重跑 → 升级补齐
  $r2 = Invoke-Upgrader $rup $rold $rroot @{}
  Chk "[保险③] 放开占用后重跑一次即升级成功（退出码=0、新程序装上）" (($r2.Code -eq 0) -and (Test-Path "$rold\app\apps\backend\dist\index.js") -and ((Get-Content -LiteralPath "$rold\runtime\node\node.exe" -Raw) -match 'NEW-NODE')) ("exit=" + $r2.Code)
  try { Remove-Item $rroot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 上次换到一半就断了（断电、关窗口）：重跑时现在的程序是半新半旧的，不许拿它盖掉那份好的旧版备份。
function Invoke-InterruptedCase {
  Write-Host "`n########## 上次升级没换完 → 重跑补齐，旧版备份不被盖掉 ##########"
  $iroot = Join-Path $env:TEMP ("owlagent-upgtest-half-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $iup = Join-Path $iroot 'up'; $iold = Join-Path $iroot 'installed'
  New-Item -ItemType Directory -Force -Path $iup, $iold | Out-Null
  New-MiniUpgrade $iup
  $dataSha = New-FakeOldInstall $iold
  $r1 = Invoke-Upgrader $iup $iold $iroot @{}
  Chk "[没换完] 第一次升级成功，备份记成完整的" (($r1.Code -eq 0) -and (Test-Path "$iold\_upgrade-prev\backup-ok.txt") -and -not (Test-Path "$iold\_upgrade-prev\upgrade-in-progress.txt")) ("exit=" + $r1.Code)
  # 摆成换到一半的样子：记号还在，程序缺一块。
  Set-Content -LiteralPath "$iold\_upgrade-prev\upgrade-in-progress.txt" -Value 'startedAt=2026-01-01 00:00', 'stopFlag=0' -Encoding utf8
  Remove-Item -LiteralPath "$iold\runtime\node\node.exe" -Force
  $r2 = Invoke-Upgrader $iup $iold $iroot @{}
  Chk "[没换完] 重跑成功，并说明沿用原来的备份" (($r2.Code -eq 0) -and ($r2.Out -match '上次升级没有做完，沿用')) ("exit=" + $r2.Code)
  Chk "[没换完] 备份里仍是完整的旧版" ((Test-Path "$iold\_upgrade-prev\app\OLDMARKER.txt") -and (Test-Path "$iold\_upgrade-prev\runtime\OLDRUNTIME.txt") -and -not (Test-Path "$iold\_upgrade-prev\app\apps\backend\dist\index.js")) ""
  Chk "[没换完] 程序补齐了，记号也收走了" (((Get-Content -LiteralPath "$iold\runtime\node\node.exe" -Raw) -match 'NEW-NODE') -and -not (Test-Path "$iold\_upgrade-prev\upgrade-in-progress.txt")) ""
  Chk "[没换完] 用户数据 SHA256 分毫不变" ((Sha "$iold\data\app\config\models.json") -eq $dataSha) ""
  try { Remove-Item $iroot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 升级 → 换回上一版 → 再升级。没有完整备份时必须拒绝，一个文件都不动。
function Invoke-RollbackCase {
  Write-Host "`n########## 换回上一版 ##########"
  $broot = Join-Path $env:TEMP ("owlagent-upgtest-back-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $bup = Join-Path $broot 'up'; $bold = Join-Path $broot 'installed'
  New-Item -ItemType Directory -Force -Path $bup, $bold | Out-Null
  New-MiniUpgrade $bup
  $dataSha = New-FakeOldInstall $bold
  # 与桌面启动器保持一致。后面的运行时端口只在复用已有实例时才有效。
  $portLine = 'if not defined OWLAGENT_PORT set "OWLAGENT_PORT=49633"'
  $liveLine = 'if defined START_PORT set "OWLAGENT_PORT=%START_PORT%"'
  Add-Content -LiteralPath "$bold\$Primary" -Value $portLine, $liveLine -Encoding ascii
  Add-Content -LiteralPath "$bup\payload\$Primary" -Value $liveLine -Encoding ascii
  [void](Write-UpgradeManifest -PayloadDir "$bup\payload" -OutFile "$bup\payload-manifest.txt" -Repo $Repo)
  $mmBefore = New-UserMmFiles $bold
  $r0 = Invoke-Upgrader $bup $bold $broot @{} '换回上一版.cmd'
  Chk "[换回] 没有备份时拒绝，程序不动" (($r0.Code -eq 1) -and (Test-Path "$bold\app\OLDMARKER.txt") -and ($r0.Out -match '没有找到完整的旧版备份')) ("exit=" + $r0.Code)
  $r1 = Invoke-Upgrader $bup $bold $broot @{}
  $upgraded = Get-Content -LiteralPath "$bold\$Primary" -Raw
  Chk "[换回] 升级时沿用启动器的自定义端口" (($r1.Code -eq 0) -and ($upgraded -match 'OWLAGENT_PORT=49633"') -and $upgraded.Contains($liveLine) -and ($r1.Out -notmatch '%START_PORT%')) ""
  # 用户在新版又改了端口。换回时也要带回这个新值。
  [IO.File]::WriteAllText("$bold\$Primary", $upgraded.Replace('49633','49634'), [Text.Encoding]::ASCII)
  $again = Invoke-Upgrader $bup $bold $broot @{}
  Chk "[换回] 同一版再升级一遍，备份里仍是旧版" (($again.Code -eq 0) -and (Test-Path "$bold\_upgrade-prev\app\OLDMARKER.txt") -and -not (Test-Path "$bold\_upgrade-prev\app\apps\backend\dist\index.js")) ("exit=" + $again.Code)
  $r2 = Invoke-Upgrader $bup $bold $broot @{} '换回上一版.cmd'
  $restored = Get-Content -LiteralPath "$bold\$Primary" -Raw
  Chk "[换回] 重复升级再换回仍保留最新端口和运行时选择" (($restored -match 'OWLAGENT_PORT=49634"') -and $restored.Contains($liveLine) -and ($r2.Out -notmatch '%START_PORT%')) ""
  Chk "[换回] 退出码=0，并说清换回的是哪一版" (($r1.Code -eq 0) -and ($r2.Code -eq 0) -and ($r2.Out -match '要换回的：')) ("升级 exit=" + $r1.Code + " 换回 exit=" + $r2.Code)
  Chk "[换回] 旧程序、旧运行时、旧启动器都回来了，新程序撤掉" ((Test-Path "$bold\app\OLDMARKER.txt") -and (Test-Path "$bold\runtime\OLDRUNTIME.txt") -and ((Get-Content -LiteralPath "$bold\runtime\node\node.exe" -Raw) -match 'OLD-NODE') -and ((Get-Content -LiteralPath "$bold\$Primary" -Raw) -match 'OLD LAUNCHER') -and -not (Test-Path "$bold\app\apps\backend\dist\index.js")) ""
  Chk "[换回] 不再记着新版的版本号" (-not (Test-Path "$bold\owlagent-version.json")) ""
  $r3 = Invoke-Upgrader $bup $bold $broot @{}
  Chk "[换回] 换回之后还能再升级" (($r3.Code -eq 0) -and (Test-Path "$bold\app\apps\backend\dist\index.js") -and -not (Test-Path "$bold\app\OLDMARKER.txt")) ("exit=" + $r3.Code)
  $mmBad = Test-UserMmIntact $bold $mmBefore
  Chk "[换回] 用户数据和自己下载的模型 SHA256 分毫不变" (((Sha "$bold\data\app\config\models.json") -eq $dataSha) -and ($mmBad.Count -eq 0)) ($mmBad -join '；')
  try { Remove-Item $broot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 停止脚本没停成、后台还在：无人值守时说明会打断任务，再结束它、升完；停止标记恢复成升级前没有的样子。
#   后台用随包 node 起一个空转的小脚本冒充，停止脚本也是假的，不碰这台机器上别的程序和 8787。
function Invoke-StuckBackendCase {
  Write-Host "`n########## 后台停不下来 → 说明后强行结束，停止标记恢复原样 ##########"
  $sroot = Join-Path $env:TEMP ("owlagent-upgtest-stuck-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $sup = Join-Path $sroot 'up'; $sold = Join-Path $sroot 'installed'
  New-Item -ItemType Directory -Force -Path $sup, $sold | Out-Null
  New-MiniUpgrade $sup
  [void](New-FakeOldInstall $sold)
  $sport = Get-FreePort 8861
  Set-Content -LiteralPath "$sold\$Primary" -Value '@echo OLD LAUNCHER', ('set "OWLAGENT_PORT=' + $sport + '"') -Encoding ascii
  Set-Content -LiteralPath "$sold\_stop.ps1" -Value 'param([switch]$Quiet, [string]$ExtraPorts)', 'exit 1' -Encoding ascii
  Copy-Item -LiteralPath "$Up\payload\runtime\node\node.exe" -Destination "$sold\runtime\node\node.exe" -Force
  New-Item -ItemType Directory -Force -Path "$sold\app\apps\backend\dist" | Out-Null
  Set-Content -LiteralPath "$sold\app\apps\backend\dist\index.js" -Value 'setInterval(() => {}, 1000)' -Encoding ascii
  $fake = $null
  try {
    $fake = Start-Process -FilePath "$sold\runtime\node\node.exe" -ArgumentList ('"' + "$sold\app\apps\backend\dist\index.js" + '"') -PassThru -WindowStyle Hidden
    $null = $fake.Handle
    $r = Invoke-Upgrader $sup $sold $sroot @{ 'OWLAGENT_UPGRADE_NOSTOP' = '0' }
    Chk "[停不下来] 退出码=0，升级完成" (($r.Code -eq 0) -and ((Get-Content -LiteralPath "$sold\runtime\node\node.exe" -TotalCount 1) -match 'NEW-NODE')) ("exit=" + $r.Code)
    Chk "[停不下来] 说明了会打断正在做的任务" ($r.Out -match '强行结束会打断正在做的任务') ""
    Chk "[停不下来] 冒充的后台确实被结束了" ($fake.WaitForExit(5000)) ("PID " + $fake.Id)
    Chk "[停不下来] 升级前没点过停止，升级后不留停止标记" (-not (Test-Path "$sold\data\app\backend.stop")) ""
    Chk "[停不下来] 改过的端口沿用" ((Get-Content -LiteralPath "$sold\$Primary" -Raw) -match ('OWLAGENT_PORT=' + $sport)) ""
  } catch { Chk "[停不下来] 量具跑完" $false "$_" }
  finally { if($fake -and -not $fake.HasExited){ try { $fake.Kill() } catch {} } }
  try { Remove-Item $sroot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# 早先的云端包，启动器叫「…云服务器版」「…HTTPS域名版」。云端升级包要认得它、把端口带到新名字；桌面版升级包仍然不许装上去。
function Invoke-RenamedLauncherCase {
  Write-Host "`n########## 旧名字启动器的云端安装 ##########"
  $nroot = Join-Path $env:TEMP ("owlagent-upgtest-name-" + [guid]::NewGuid().ToString('N').Substring(0,8))
  $nup = Join-Path $nroot 'up'; $nold = Join-Path $nroot 'installed'
  # 量具自己出错也落成一条红，不让整道验证半路中断。
  try {
    New-Item -ItemType Directory -Force -Path $nup, $nold | Out-Null
    New-MiniUpgrade $nup $(if($Cloud){ @('启动 OwlAgent-云服务器.cmd', '启动 OwlAgent-HTTPS反向代理.cmd') } else { @() })
    [void](New-FakeOldInstall $nold)
    Remove-Item -LiteralPath "$nold\$Primary" -Force
    Set-Content -LiteralPath "$nold\启动 OwlAgent-云服务器版.cmd" -Value '@echo OLD LAUNCHER', 'set "OWLAGENT_PORT=9123"' -Encoding ascii
    $r = Invoke-Upgrader $nup $nold $nroot @{}
    if($Cloud){
      Chk "[旧名字] 云端升级包认得旧名字的安装" (($r.Code -eq 0) -and (Test-Path "$nold\app\apps\backend\dist\index.js")) ("exit=" + $r.Code)
      foreach($n in '启动 OwlAgent-云服务器.cmd', '启动 OwlAgent-云服务器版.cmd'){
        $t = if(Test-Path -LiteralPath "$nold\$n"){ Get-Content -LiteralPath "$nold\$n" -Raw } else { '' }
        Chk "[旧名字] 「$n」是新内容，端口沿用用户的" (($t -match 'NEW LAUNCHER') -and ($t -match 'OWLAGENT_PORT=9123')) ""
      }
    } else {
      Chk "[旧名字] 桌面版升级包拒绝云端安装（退出码=2），程序不动" (($r.Code -eq 2) -and (Test-Path "$nold\app\OLDMARKER.txt")) ("exit=" + $r.Code)
    }
  } catch { Chk "[旧名字] 量具跑完" $false "$_" }
  try { Remove-Item $nroot -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}

# ---- 两种入口都真跑（入口B＝用户双击选完文件夹的真实路径，正是这次报障的那条；升级后的程序在入口B里真起一次）----
Invoke-UpgradeCase 'arg' $false
Invoke-UpgradeCase 'env' $true
Invoke-MmPayloadlessCase
Invoke-TamperedPayloadCase
Invoke-DowngradeCase
Invoke-RestoreCase
Invoke-InterruptedCase
Invoke-RollbackCase
Invoke-StuckBackendCase
Invoke-RenamedLauncherCase

# —— 本机真备份目录绊线·整轮跑完对照（排在最后一项之后、出结论之前）——
$tw = Test-RealBackupTripwire -Node $tripwireNode -Repo $Repo -SnapshotFile $tripwireSnap -Label $(if($Cloud){ '升级包验证·云端' } else { '升级包验证·桌面' })
Chk $tw.Name $tw.Ok $tw.Detail

Write-Host ""
Write-Host ("==================== 升级验证：通过 {0} · 失败 {1} ====================" -f $pass, $fail)
# 一项都没量到绝不算过（量具什么都没量到时给出一个像结论的数，比不量更坏）
exit $(if($fail -eq 0 -and $pass -gt 0){ 0 } else { 1 })
