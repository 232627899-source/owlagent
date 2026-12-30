# OwlAgent · 验证共用量具（2026-09-10 立·发现 #16/#22/#29）
# 由 _verify-cleanroom.ps1 与 _verify-upgrade.ps1 点源引用（. "$PSScriptRoot\_verify-common.ps1"），本文件只定义函数、不跑任何东西。
#   _build-cloud-package.ps1 也点源它，但只用文件末尾「本机真备份目录绊线」那两件（2026-09-10 加）。
# 为什么单独成文件：两道验证都要「经由监督器真把后端拉起来 → 等 ready → 放停止旗标 → 按 PID 收干净」，
#   同一套量法若各写一份，迟早一边改了另一边没改（改一处先摸全链·同一逻辑只留一处真源）。
# 本文件自身的铁律：
#   · 绝不碰 8787（用户正在用的正式后端）——端口一律从测试端口往上探，8787 显式跳过；
#   · 只收「能证明是自己拉起来的」进程：锁里记下的监督器 + 它在测试端口上监听的孩子，别的一概不碰；
#   · 设 OWLAGENT_WER_DUMPS=0：监督器默认会往 HKCU 注册崩溃小转储目录（注册对象是 node.exe），
#     验证若不关，会把这台机器上所有 node 崩溃转储改指到一次性临时目录——那是改了用户机器的设置；
#   · 绊线两件对被盯的真备份目录只读，也刻意不改 USERPROFILE / HOME——它盯的就是这台机器上真的那个目录。

# 从 $start 往上找一个「此刻真的没人监听」的端口；8787 永远跳过。
function Get-FreePort([int]$start){
  for($p = $start; $p -lt ($start + 60); $p++){
    if($p -eq 8787){ continue }
    try { $l = New-Object System.Net.Sockets.TcpListener -ArgumentList ([System.Net.IPAddress]::Loopback), $p; $l.Start(); $l.Stop(); return $p } catch {}
  }
  throw "找不到可用端口（从 $start 起 60 个都被占用）"
}

# 监听该端口的进程 PID（没人监听返回 0）。
function Get-ListenerPid([int]$port){
  $ErrorActionPreference = 'Continue'   # 调用方可能是 Stop（升级验证）：PS 5.1 下原生命令写 stderr 会被当成终止错误，量具内部一律 Continue
  $hit = netstat -ano | Select-String -Pattern (":$port\b") | Where-Object { $_ -match 'LISTENING' } | Select-Object -First 1
  if($hit -and ($hit.Line.Trim() -match '(\d+)\s*$')){ return [int]$Matches[1] }
  return 0
}

# 进程信息（名字 / 父进程 / 命令行）；取不到返回 $null。变量名刻意不用 $pid（PowerShell 自动变量）。
function Get-ProcInfo([int]$procId){
  if($procId -le 0){ return $null }
  try { return Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId = " + $procId) -ErrorAction Stop } catch { return $null }
}

function Test-ProcAlive([int]$procId){
  if($procId -le 0){ return $false }
  return [bool](Get-Process -Id $procId -ErrorAction SilentlyContinue)
}

# 一条验证结果（调用方各有各的计分函数，这里只负责量、不负责记分）。
function New-VerifyResult([string]$Name, [bool]$Ok, [string]$Detail){
  return [pscustomobject]@{ Name = $Name; Ok = $Ok; Detail = $Detail }
}

function Get-FileTail([string]$path, [int]$n){
  if(-not (Test-Path -LiteralPath $path)){ return '' }
  try { return ((Get-Content -LiteralPath $path -Tail $n -Encoding UTF8 -ErrorAction Stop) -join ' | ') } catch { return '' }
}

# ——「包里 app\scripts 下每个 .mjs 的相对引用都真的找得到文件」静态闭包（发现 #16/#22）——
# 为什么要这道静态闸：ESM 在**链接阶段**解析全部静态 import，缺一个同级模块，node 当场 ERR_MODULE_NOT_FOUND 退出，
#   监督器一行都跑不到——而启动器见到 supervisor.mjs 在就不走 vbs 兜底，后端根本不会被拉起（发现 #22 的真实坏法）。
# 判据：from '<./|../>…' / import '<./|../>…' / import('<./|../>…') 三种写法里的相对路径，按引用方所在目录解析，
#   文件必须存在；存在且是 .mjs/.js 的继续往下追（求闭包）。只认相对路径——node: 内置模块与裸包名不在这道闸的题目里。
# 已知口径：注释里若写了一句形如 from './x.mjs' 的话，也会被当成引用去找——那只会假红（响亮）、不会假绿。
function Get-ScriptsClosureReport([string]$ScriptsDir){
  $ErrorActionPreference = 'Continue'
  $missing = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  $queue = New-Object System.Collections.Generic.Queue[string]
  if(Test-Path -LiteralPath $ScriptsDir){
    foreach($f in (Get-ChildItem -LiteralPath $ScriptsDir -Filter '*.mjs' -File -ErrorAction SilentlyContinue)){ $queue.Enqueue($f.FullName) }
  }
  $rx = [regex]'(?:\bfrom\s*|\bimport\s*\(?\s*)[''"](\.{1,2}/[^''"]+)[''"]'
  $edges = 0
  while($queue.Count -gt 0){
    $f = $queue.Dequeue()
    $key = $f.ToLowerInvariant()
    if($seen.ContainsKey($key)){ continue }
    $seen[$key] = $true
    $txt = ''
    try { $txt = [IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) } catch { $missing.Add((Split-Path $f -Leaf) + '（读不出来）'); continue }
    foreach($m in $rx.Matches($txt)){
      $edges++
      $spec = $m.Groups[1].Value
      $target = [IO.Path]::GetFullPath((Join-Path (Split-Path $f -Parent) ($spec -replace '/', '\')))
      if(Test-Path -LiteralPath $target -PathType Leaf){
        if($target -match '\.(mjs|js)$'){ $queue.Enqueue($target) }
      } else {
        $missing.Add((Split-Path $f -Leaf) + ' -> ' + $spec)
      }
    }
  }
  return [pscustomobject]@{ Missing = $missing.ToArray(); Scanned = $seen.Count; Edges = $edges }
}

# —— 以 --dry-run 跑一次启动器，拿它的判定（HOT / STARTING / COLD）——
# 只许对「与仓库 T95 单一模板逐字节一致」的启动器调用：那份模板的 --dry-run 只读不写
#   （它所有写文件、停进程、拉监督器、开浏览器的动作都挂在 not defined DRY 之后），调用方负责先确认字节一致。
# 端口必须显式给：不给的话模板会回落到 8787，dry-run 的健康探针就会去敲正式后端。
function Invoke-LauncherDryRun([string]$Launcher, [int]$Port, [string]$CleanPath){
  $ErrorActionPreference = 'Continue'
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
  $psi.Arguments = '/d /c ""' + $Launcher + '" --dry-run"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = Split-Path $Launcher -Parent
  $psi.EnvironmentVariables['OWLAGENT_PORT'] = [string]$Port
  if($CleanPath){ $psi.EnvironmentVariables['PATH'] = $CleanPath }
  $out = ''; $err = ''; $code = $null
  try {
    $pr = [System.Diagnostics.Process]::Start($psi)
    $out = $pr.StandardOutput.ReadToEnd()
    $err = $pr.StandardError.ReadToEnd()
    if($pr.WaitForExit(30000)){ $code = $pr.ExitCode } else { try { $pr.Kill() } catch {} }
  } catch { $err = "$_" }
  $m = [regex]::Match($out, 'LAUNCH-JUDGE=(\w+)')
  return [pscustomobject]@{ Judge = $(if($m.Success){ $m.Groups[1].Value } else { '' }); Out = $out.Trim(); Err = $err.Trim(); Code = $code }
}

# —— 真启动链：随包 node → <AppRoot>\scripts\supervisor.mjs →（监督器自我分离）→ 后端（发现 #16/#22/#29）——
# 与启动器冷启动那一行 `"%OWLA_NODE%" "%OWLA_ROOT%scripts\supervisor.mjs"` 走的是同一条链；
#   不直接起 dist\index.js，因为「监督器一跑就崩 / 缺同级模块 / 读错数据根」这些毛病，绕开监督器的量法永远看不见。
# 返回若干条 New-VerifyResult（调用方逐条记分）；$WhileUp 是后端 ready 期间要顺带做的检查（返回同样的结果对象）。
# 每条结果何时会红（写清楚，将来红的时候照这句判断该修哪儿）：
#   ① 入口进程没在 20 秒内以 0 退出：多半是 ESM 链接失败（缺同级模块）/ 语法错——详情里带 stderr 末尾；
#   ② 锁没落在本次数据目录，或持锁的不是活着的 node：监督器没起来，或把数据根认错了（没认 OWLAGENT_APP_DATA）；
#   ③ /api/health 在时限内没到 ready：后端被拉起后起不来 / 一直在崩；
#   ④ 测试端口上的监听者不是这个监督器的孩子：有残留进程冒充（或后端没被监督器拉起）；
#   ⑤ supervisor.log 里没有本次端口 + pid 的启动记录：日志落错了地方；
#   ⑥ 后端看不到这把锁（supervisorMissing≠false）：监督器与后端对数据根的认知不一致；
#   ⑦ 放停止旗标 30 秒内监督器没自己退、锁没收：停止旗标这条收尾路坏了；
#   ⑧ 按 PID 收后端后端口还被占：后端没退干净；
#   ⑨ 验证期间监督器归档过一次后端异常退出：后端在被看护时崩过（即便后来又被拉起）。
function Invoke-SupervisorChainCheck {
  param(
    [Parameter(Mandatory = $true)][string]$Node,
    [Parameter(Mandatory = $true)][string]$AppRoot,
    [Parameter(Mandatory = $true)][string]$DataApp,
    [Parameter(Mandatory = $true)][string]$DataAgent,
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$LogDir,
    [string]$Python = '',
    [string]$FrontendDist = '',
    [string]$CleanPath = '',
    [string]$Tag = '',
    [scriptblock]$WhileUp = $null,
    [int]$ReadyTimeoutSec = 90
  )
  $ErrorActionPreference = 'Continue'   # 只作用于本函数：调用方是 Stop 时，taskkill/netstat 的 stderr 不许把整道验证炸掉
  $R = New-Object System.Collections.Generic.List[object]
  if($Port -eq 8787){ [void]$R.Add((New-VerifyResult ($Tag + '测试端口不得是 8787') $false '调用方传了正式端口，已拒绝')); return $R.ToArray() }
  $sup = Join-Path $AppRoot 'scripts\supervisor.mjs'
  if(-not (Test-Path -LiteralPath $sup)){
    [void]$R.Add((New-VerifyResult ($Tag + '包里有监督器 app\scripts\supervisor.mjs') $false ("缺：" + $sup)))
    return $R.ToArray()
  }
  $installRoot = Split-Path $AppRoot -Parent
  # 监督器会往安装根写两份给启动页读的小文件（上次为什么退出、改过的端口）。原来就有的不动，这次跑出来的收尾时清掉
  $pageNotes = @('last-exit.js', 'launch-port.js' | ForEach-Object { Join-Path $installRoot $_ } | Where-Object { -not (Test-Path -LiteralPath $_) })
  $lock = Join-Path $DataApp 'supervisor.lock'
  $stopFlag = Join-Path $DataApp 'backend.stop'
  $supLog = Join-Path $DataApp 'logs\supervisor.log'
  $lastExitJson = Join-Path $DataApp 'diagnostics\last-exit.json'
  New-Item -ItemType Directory -Force -Path $DataApp, $DataAgent, $LogDir | Out-Null
  if(Test-Path -LiteralPath $stopFlag){ Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue }
  if(Test-Path -LiteralPath $lastExitJson){ Remove-Item -LiteralPath $lastExitJson -Force -ErrorAction SilentlyContinue }

  $envNames = @('PATH','OWLAGENT_HOME','OWLAGENT_PYTHON','OWLAGENT_FRONTEND_DIST','OWLAGENT_APP_DATA','OWLAGENT_AGENT_DATA','OWLAGENT_PORT','OWLAGENT_WER_DUMPS','OWLAGENT_LAUNCHER','OWLAGENT_SUP_DETACHED','OWLAGENT_PUBLIC_MODE')
  $saved = @{}
  foreach($n in $envNames){ $saved[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
  $supPid = 0; $bePid = 0; $kidPids = @()
  try {
    if($CleanPath){ $env:PATH = $CleanPath }
    $env:OWLAGENT_HOME = $AppRoot
    if($Python){ $env:OWLAGENT_PYTHON = $Python } else { Remove-Item Env:\OWLAGENT_PYTHON -ErrorAction SilentlyContinue }
    if($FrontendDist){ $env:OWLAGENT_FRONTEND_DIST = $FrontendDist } else { Remove-Item Env:\OWLAGENT_FRONTEND_DIST -ErrorAction SilentlyContinue }
    $env:OWLAGENT_APP_DATA = $DataApp
    $env:OWLAGENT_AGENT_DATA = $DataAgent
    $env:OWLAGENT_PORT = [string]$Port
    $env:OWLAGENT_WER_DUMPS = '0'      # 不写本机注册表（理由见文件头）
    $env:OWLAGENT_LAUNCHER = 'script'  # 与启动器冷启动时同一个来源标注
    Remove-Item Env:\OWLAGENT_SUP_DETACHED -ErrorAction SilentlyContinue   # 必须让它像真启动一样自己分离
    Remove-Item Env:\OWLAGENT_PUBLIC_MODE -ErrorAction SilentlyContinue    # 公开模式会绑 0.0.0.0，验证只在本机回环

    # ① 入口进程：同步起、它自我分离后立即以 0 退出（真正的监督器是它分离出去的孩子，PID 记在锁里）
    $pOut = Join-Path $LogDir 'supervisor-entry.out'
    $pErr = Join-Path $LogDir 'supervisor-entry.err'
    $p = Start-Process -FilePath $Node -ArgumentList ('"' + $sup + '"') -PassThru -WindowStyle Hidden -RedirectStandardOutput $pOut -RedirectStandardError $pErr
    $null = $p.Handle   # PS 5.1 的已知坑：不先取 Handle，进程退出后 ExitCode 可能读成空
    $entryDone = $p.WaitForExit(20000)
    $entryCode = if($entryDone){ $p.ExitCode } else { $null }
    $entryOk = ($entryDone -and $entryCode -eq 0)
    [void]$R.Add((New-VerifyResult ($Tag + '监督器入口进程自我分离后以 0 退出（ESM 链接通过、没当场崩）') $entryOk ("exit=" + $(if($entryDone){ $entryCode } else { '20 秒未退出' }) + $(if(-not $entryOk){ ' stderr末尾：' + (Get-FileTail $pErr 8) } else { '' }))))

    # ② 锁：真监督器拿到单例锁、写进本次数据目录
    $lockTxt = ''
    for($i = 0; $i -lt 40; $i++){
      if(Test-Path -LiteralPath $lock){
        try { $lockTxt = Get-Content -LiteralPath $lock -Raw -ErrorAction Stop; $lk = $lockTxt | ConvertFrom-Json; if($lk.pid){ $supPid = [int]$lk.pid; break } } catch {}
      }
      if($entryDone -and -not $entryOk){ break }   # 入口都没过，锁不会来，不必干等
      Start-Sleep -Milliseconds 500
    }
    $supInfo = Get-ProcInfo $supPid
    [void]$R.Add((New-VerifyResult ($Tag + 'supervisor.lock 落在本次数据目录、持锁的是活着的 node 监督器') ($supPid -gt 0 -and $supInfo -and ([string]$supInfo.Name -ieq 'node.exe')) ("锁=" + $lock + " 监督器pid=" + $supPid)))

    # ③ ready
    $health = $null; $ready = $false
    $deadline = (Get-Date).AddSeconds($ReadyTimeoutSec)
    while((Get-Date) -lt $deadline){
      try { $health = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $Port + "/api/health") -TimeoutSec 3; if($health -and $health.ready){ $ready = $true; break } } catch {}
      if(-not $supPid -and $entryDone -and -not $entryOk){ break }
      Start-Sleep -Milliseconds 750
    }
    [void]$R.Add((New-VerifyResult ($Tag + '经监督器拉起的后端 /api/health ready=true') $ready ("端口=" + $Port + " ready=" + $(if($health){ $health.ready } else { '<无响应>' }))))

    # ④ 身份：测试端口上的监听者必须是这个监督器的孩子
    $lpid = Get-ListenerPid $Port
    $lInfo = Get-ProcInfo $lpid
    if($supPid -gt 0){
      try { $kidPids = @(Get-CimInstance -ClassName Win32_Process -Filter ("ParentProcessId = " + $supPid) -ErrorAction Stop | Where-Object { $_.Name -ieq 'node.exe' } | ForEach-Object { [int]$_.ProcessId }) } catch { $kidPids = @() }
    }
    $isChild = ($supPid -gt 0 -and $lInfo -and ([int]$lInfo.ParentProcessId -eq $supPid))
    if($isChild){ $bePid = $lpid }
    [void]$R.Add((New-VerifyResult ($Tag + '监听测试端口的正是这个监督器拉起的后端（非残留进程冒充）') $isChild ("监听pid=" + $lpid + " 其父pid=" + $(if($lInfo){ $lInfo.ParentProcessId } else { '?' }) + " 监督器pid=" + $supPid)))

    # ⑤ 日志
    $logTxt = if(Test-Path -LiteralPath $supLog){ [IO.File]::ReadAllText($supLog, [Text.Encoding]::UTF8) } else { '' }
    $logOk = ($supPid -gt 0) -and ($logTxt -match ([regex]::Escape("supervisor start, port=" + $Port + ","))) -and ($logTxt -match ("pid=" + $supPid + "\b"))
    [void]$R.Add((New-VerifyResult ($Tag + 'supervisor.log 记下了本次启动（端口与 pid 对得上）') $logOk ("日志=" + $supLog)))

    # ⑥ 后端自己也认得出这把锁（数据根一致）
    $hb = if($health){ $health.supervisorHeartbeatAgeMs } else { $null }
    $seesLock = ($health -and ($health.supervisorMissing -eq $false) -and ($null -ne $hb) -and ([double]$hb -ge 0))
    [void]$R.Add((New-VerifyResult ($Tag + '后端看得到同一把监督器锁（supervisorMissing=false·心跳龄≥0）') $seesLock ("supervisorMissing=" + $(if($health){ $health.supervisorMissing } else { '?' }) + " 心跳龄ms=" + $hb)))

    # 后端 ready 期间顺带做的检查
    #   参数依次＝本次健康结果 / 测试端口 / 干净 PATH / 本次数据目录（显式传，免得回调靠变量名碰巧撞上）。
    if($WhileUp){
      foreach($x in @(& $WhileUp $health $Port $CleanPath $DataApp)){ if($x -and ($x.PSObject.Properties.Name -contains 'Ok')){ [void]$R.Add($x) } }
    }

    # ⑦ 放停止旗标：监督器应自己退出并收走锁
    New-Item -ItemType File -Force -Path $stopFlag | Out-Null
    $supGone = $false
    for($i = 0; $i -lt 60; $i++){
      Start-Sleep -Milliseconds 500
      if(-not (Test-ProcAlive $supPid) -and -not (Test-Path -LiteralPath $lock)){ $supGone = $true; break }
    }
    $logTxt2 = if(Test-Path -LiteralPath $supLog){ [IO.File]::ReadAllText($supLog, [Text.Encoding]::UTF8) } else { '' }
    [void]$R.Add((New-VerifyResult ($Tag + '放停止旗标后监督器自己退出、锁已收走') ($supPid -gt 0 -and $supGone -and ($logTxt2 -match 'supervisor exit \(stop flag\)')) ("监督器pid=" + $supPid + " 仍活着=" + (Test-ProcAlive $supPid) + " 锁仍在=" + (Test-Path -LiteralPath $lock))))

    # ⑧ 后端：监督器按设计把它留给停止脚本收；这里按 PID 收（只收上面证明过是这个监督器孩子的那一个）
    if($bePid){ & taskkill /T /F /PID $bePid 2>$null | Out-Null }
    $clean = $false
    for($i = 0; $i -lt 30; $i++){
      Start-Sleep -Milliseconds 500
      if(((Get-ListenerPid $Port) -eq 0) -and -not (Test-ProcAlive $bePid)){ $clean = $true; break }
    }
    [void]$R.Add((New-VerifyResult ($Tag + '后端按 PID 收走、测试端口已释放（进程退干净）') ($bePid -gt 0 -and $clean) ("后端pid=" + $bePid + " 端口监听者=" + (Get-ListenerPid $Port))))

    # ⑨ 看护期间有没有崩过：监督器只在「非干净退出」时归档现场、写 last-exit
    $crashNote = ''
    if(Test-Path -LiteralPath $lastExitJson){ $crashNote = [IO.File]::ReadAllText($lastExitJson, [Text.Encoding]::UTF8) }
    [void]$R.Add((New-VerifyResult ($Tag + '被看护期间后端没有异常退出（监督器没归档崩溃现场）') (-not $crashNote) $(if($crashNote){ "last-exit.json：" + $crashNote } else { '' })))
  } catch {
    # 量具自己出错（包里连 node 都没有、起不了进程……）也要落成一条红，绝不让调用方拿到一个没头没尾的异常、或者一条都不记
    [void]$R.Add((New-VerifyResult ($Tag + '真启动链量具跑完了全程（没有半路出错）') $false ("量具出错：" + $_.Exception.Message)))
  } finally {
    # 兜底：只收能证明是自己的进程——锁里的监督器、它拉起的 node 孩子
    if(Test-ProcAlive $supPid){ $si = Get-ProcInfo $supPid; if($si -and ([string]$si.Name -ieq 'node.exe')){ try { Stop-Process -Id $supPid -Force -ErrorAction SilentlyContinue } catch {} } }
    foreach($k in @($kidPids + @($bePid))){ if($k -and (Test-ProcAlive $k)){ & taskkill /T /F /PID $k 2>$null | Out-Null } }
    # 监督器写给启动页的小文件是本次验证跑出来的运行产物，绝不留在交付目录里：launch-port.js 里是测试端口，用户第一次启动时页面会一直去连它
    foreach($note in $pageNotes){ if(Test-Path -LiteralPath $note){ Remove-Item -LiteralPath $note -Force -ErrorAction SilentlyContinue } }
    foreach($n in $envNames){ [Environment]::SetEnvironmentVariable($n, $saved[$n], 'Process') }
  }
  return $R.ToArray()
}

# —— Office 随包运行时真验收：只用包内 LibreOffice/Poppler/Python，真实生成、转换并逐页检查 ——
function Test-OwlCoreDocuments([string]$Pkg, [string]$CleanPath) {
  $python = Join-Path $Pkg 'runtime\python\python.exe'
  $marker = Join-Path $Pkg 'app\scripts\components-v2.json'
  $ok = (Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json).version -eq 2)
  New-VerifyResult '支持独立可选组件' $ok $marker
  $code = @'
import io, json, sys
from docx import Document
from pptx import Presentation
from openpyxl import Workbook, load_workbook
from owlagent_engine import office_runtime, showcase
from unittest.mock import patch
doc=Document()
doc.add_paragraph("OwlAgent")
buf=io.BytesIO()
doc.save(buf)
assert Document(io.BytesIO(buf.getvalue())).paragraphs[0].text == "OwlAgent"
wb=Workbook()
wb.active["A1"]=123
buf=io.BytesIO()
wb.save(buf)
assert load_workbook(io.BytesIO(buf.getvalue())).active["A1"].value == 123
ppt=Presentation()
ppt.slides.add_slide(ppt.slide_layouts[6])
buf=io.BytesIO()
ppt.save(buf)
assert len(Presentation(io.BytesIO(buf.getvalue())).slides)==1
templates = json.loads(showcase.tool_showcase_promo({"action":"list"}))["templates"]
if (showcase.PLUGIN_ROOT / "make.py").is_file():
    assert templates, "Installed template pack is missing its catalog"
else:
    assert templates == [], "No private templates should ship in this edition"
    assert "模板" in showcase.tool_showcase_promo({"action":"check"}), "Missing template pack was not explained"
with patch.object(office_runtime,"_existing",return_value=None), patch("shutil.which",return_value=None):
    try:
        office_runtime.find_soffice(required=True)
    except office_runtime.OfficeRuntimeError as exc:
        assert "一键配置" in str(exc)
    else:
        raise AssertionError("Missing Office not detected")
print("CORE-DOC-OK")
'@
  $pathBefore = $env:PATH
  try {
    $env:PATH = $CleanPath
    $probe = Join-Path $env:TEMP ('owl-core-doc-' + [guid]::NewGuid().ToString('N') + '.py')
    [IO.File]::WriteAllText($probe, $code, [Text.UTF8Encoding]::new($false))
    try { $readback = & $python -B -X utf8 $probe 2>&1 } finally { Remove-Item -LiteralPath $probe -Force }
    $passed = ($LASTEXITCODE -eq 0) -and ($readback -match 'CORE-DOC-OK')
    New-VerifyResult '主包独立创建、重读 Word/PPT/Excel 及缺件提示' $passed ($readback -join ' ')
  } finally { $env:PATH = $pathBefore }
}

function Test-OwlOfficeRuntime {
  param([Parameter(Mandatory=$true)][string]$Pkg, [Parameter(Mandatory=$true)][string]$Work, [string]$CleanPath = '')
  $R = New-Object 'System.Collections.Generic.List[object]'
  $py = Join-Path $Pkg 'runtime\python\python.exe'
  $so = Join-Path $Pkg 'app\vendor\libreoffice\program\soffice.exe'
  $pop = Join-Path $Pkg 'app\vendor\poppler'
  $required = @(
    $py, $so,
    (Join-Path $pop 'Library\bin\pdfinfo.exe'),
    (Join-Path $pop 'Library\bin\pdftotext.exe'),
    (Join-Path $pop 'Library\bin\pdftoppm.exe'),
    (Join-Path $Pkg 'app\vendor\manifest.json')
  )
  $missing = @($required | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) })
  [void]$R.Add((New-VerifyResult '随包 Python / LibreOffice / Poppler 文件齐全' ($missing.Count -eq 0) $(if($missing.Count){ '缺件：' + ($missing -join '、') } else { '三个 Poppler 工具与随包 Python 都在' })))
  if($missing.Count){ return $R.ToArray() }
  $probe = Join-Path $Work 'office-probe.py'
  $script = @'
import io, json, sys
from pathlib import Path

engine, work = sys.argv[1:3]
sys.path.insert(0, engine)
from owlagent_engine import docgen
from owlagent_engine.office_quality import inspect_office_bytes
from openpyxl import Workbook, load_workbook
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.util import Inches, Pt
from PIL import Image
import numpy as np

root = Path(work)
word = docgen.markdown_to_docx("质检", "# 第一章\n正文。\n## 第二章\n正文。")
word_report = inspect_office_bytes(word, "docx", out_dir=root / "word")
assert word_report["ok"], word_report
assert word_report["pages"] >= 1
assert len(word_report["images"]) == word_report["pages"]

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
slide.background.fill.solid()
slide.background.fill.fore_color.rgb = RGBColor(255, 255, 255)
box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
run = box.text_frame.paragraphs[0].add_run()
run.text = "浅色小字"
run.font.size = Pt(6)
run.font.color.rgb = RGBColor(255, 255, 255)
logo_io = io.BytesIO()
Image.new("RGBA", (32, 32), (255, 255, 255, 255)).save(logo_io, format="PNG")
logo_io.seek(0)
picture = slide.shapes.add_picture(logo_io, Inches(1), Inches(3), width=Inches(1), height=Inches(1))
picture.name = "LOGO"
ppt_io = io.BytesIO()
prs.save(ppt_io)
ppt_report = inspect_office_bytes(ppt_io.getvalue(), "pptx", out_dir=root / "ppt")
assert ppt_report["ok"], ppt_report
kinds = {item["kind"] for item in ppt_report["issues"]}
assert {"small-font", "text-contrast", "logo-contrast"} <= kinds, kinds

from owlagent_engine import deckgen, ppt_assets, pptxgen
logo_io = io.BytesIO()
Image.new("RGBA", (320, 100), (31, 56, 100, 255)).save(logo_io, format="PNG")
logo = logo_io.getvalue()
ppt_assets.set_logo(logo)
native = pptxgen.markdown_to_pptx("模板检查", "## 内容\n- 要点", style="浅色", with_images=False, cover_logo=True)
training = deckgen.generate("## 入职培训\n### 第一天\n- 先了解安全要求\n- 再熟悉工作流程", title="培训质检", logo_bytes=logo, timeout=180)
assert training, "内置培训课件模板没有生成 PPT"
template_reports = {}
for name, data in (("native-template", native), ("training-template", training)):
    prs = Presentation(io.BytesIO(data))
    assert any("logo" in shape.name.lower() for slide in prs.slides for shape in slide.shapes), name + " 的 LOGO 没有标记"
    report = inspect_office_bytes(data, "pptx", out_dir=root / name)
    assert report["ok"], report
    assert "logo-contrast" not in {item["kind"] for item in report["issues"]}, (name, report["issues"])
    template_reports[name] = report["pages"]

wb = Workbook()
ws = wb.active
ws["A1"] = 1234.5
ws["A2"] = "007"
book = root / "check.xlsx"
wb.save(book)
check = load_workbook(book, data_only=False)
assert check.active["A1"].value == 1234.5 and check.active["A2"].value == "007"
arr = np.asarray(Image.new("RGB", (2, 2), (1, 2, 3)))
assert arr.shape == (2, 2, 3) and int(arr.sum()) == 24
print("OFFICE-QC-OK", json.dumps({"wordPages": word_report["pages"], "pptPages": ppt_report["pages"], "issues": sorted(kinds)}, ensure_ascii=False))
'@
  [IO.File]::WriteAllText($probe, $script, (New-Object Text.UTF8Encoding $false))
  $names = @('PATH','OWLAGENT_SOFFICE','OWLAGENT_POPPLER','OWLAGENT_APP_DATA','PYTHONUTF8','PYTHONIOENCODING')
  $saved = @{}
  foreach($n in $names){ $saved[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
  $out = Join-Path $Work 'office-probe.out'
  $err = Join-Path $Work 'office-probe.err'
  try {
    $env:PATH = $CleanPath
    $env:OWLAGENT_SOFFICE = $so
    $env:OWLAGENT_POPPLER = $pop
    $env:OWLAGENT_APP_DATA = Join-Path $Work 'office-data'
    $env:PYTHONUTF8 = '1'
    $env:PYTHONIOENCODING = 'utf-8'
    $probeArgs = @(('"' + $probe + '"'), ('"' + (Join-Path $Pkg 'app\engine') + '"'), ('"' + $Work + '"'))
    $p = Start-Process -FilePath $py -ArgumentList $probeArgs -PassThru -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $p.Handle
    if(-not $p.WaitForExit(240000)){ try { $p.Kill() } catch {} }
    $txt = (Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue)
    $detail = ("exit=" + $p.ExitCode + " ") + (Get-FileTail $out 12) + (Get-FileTail $err 6)
    $ok = ($p.ExitCode -eq 0 -and $txt -match 'OFFICE-QC-OK')
    [void]$R.Add((New-VerifyResult '干净 PATH 真实 Office 转换、页码、逐页渲染与缺陷检查' $ok $detail))
  } catch {
    [void]$R.Add((New-VerifyResult '干净 PATH 真实 Office 转换、页码、逐页渲染与缺陷检查' $false ("量具出错：" + $_.Exception.Message)))
  } finally {
    foreach($n in $names){ [Environment]::SetEnvironmentVariable($n, $saved[$n], 'Process') }
  }
  return $R.ToArray()
}

# —— 本机真备份目录绊线（2026-09-10 立·备份归属修复方案 §5 第 6 步）——
# 为什么打包验证也要它：干净环境 / 升级 / 云端三道验证起的每个后端，都是「一次性临时数据根 + 本机真 USERPROFILE」。
#   包里的产品若把临时根的默认备份目录算回了 %USERPROFILE%\OwlAgent备份（「临时根的备份落在它自己的临时目录」那条失守，
#   或者包里打的是旧代码），它就会往用户的真备份目录里写包、再按「保留 N 份」轮转——把真备份当成自己的删掉。
# 量法只认仓库那一份 scripts\real-backup-tripwire.mjs（同一逻辑只留一处真源；这里只负责调它、读退出码，判据一行都不抄）：
#   开跑前 --snapshot <照片> 拍照；验完 --check <照片> --label <哪一关> 对照。退出码：0 没动 / 1 有说不清来历的变化 / 2 量不了。
#   唯一说得清的变化＝本机真实例（~\.owlagent\app 与 OWL_REAL_DATA_ROOTS 里的）自己台账上的包——认法全在仓库脚本里。
# node 用调用方给的随包那个（与被验的包同一个运行时；绊线脚本只用 node 内置模块）。
# 照片由调用方给一次性临时路径；两件都不碰被盯的目录，唯一会写的就是这张照片（和它旁边两个用完即删的输出文件）。

# 内部：跑一次绊线脚本。返回 { Code（没跑成＝$null）; Out（stdout+stderr 合成一行）; Why（没跑成的原因）}。
#   输出先落到照片旁的两个兄弟文件、按 UTF-8 读回再删——不走控制台代码页解码（中文原话不许读成乱码）。
function Invoke-RealBackupTripwireCli([string]$Node, [string]$Repo, [string]$IoBase, [string[]]$CliArgs){
  $ErrorActionPreference = 'Continue'   # 调用方可能是 Stop（升级验证 / 云端打包）：量具内部一律 Continue，出错落成结果、不炸调用方
  $cli = Join-Path $Repo 'scripts\real-backup-tripwire.mjs'
  if(-not $Node -or -not (Test-Path -LiteralPath $Node -PathType Leaf)){ return [pscustomobject]@{ Code = $null; Out = ''; Why = ('找不到 node：' + $Node) } }
  if(-not (Test-Path -LiteralPath $cli -PathType Leaf)){ return [pscustomobject]@{ Code = $null; Out = ''; Why = ('仓库里没有绊线脚本：' + $cli) } }
  $oFile = $IoBase + '.out'; $eFile = $IoBase + '.err'
  $argv = @(('"' + $cli + '"')) + @($CliArgs | ForEach-Object { '"' + ([string]$_ -replace '"', '') + '"' })
  $code = $null; $why = ''
  try {
    $p = Start-Process -FilePath $Node -ArgumentList $argv -PassThru -WindowStyle Hidden -RedirectStandardOutput $oFile -RedirectStandardError $eFile
    $null = $p.Handle   # PS 5.1 的已知坑：不先取 Handle，进程退出后 ExitCode 可能读成空
    if($p.WaitForExit(120000)){ $code = $p.ExitCode } else { try { $p.Kill() } catch {}; $why = '绊线脚本 120 秒没跑完（已收掉）' }
  } catch { $why = ('起不了绊线脚本：' + $_.Exception.Message) }
  $txt = ''
  foreach($f in @($oFile, $eFile)){
    if(Test-Path -LiteralPath $f){ try { $txt += [IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) + "`n" } catch {}; Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
  }
  $one = ((($txt -split "`r?`n") | ForEach-Object { $_.Trim() } | Where-Object { $_ }) -join ' | ')
  return [pscustomobject]@{ Code = $code; Out = $one; Why = $why }
}

# 开跑前拍照。返回 { Ok; Detail }——只供打印、不计分：拍不成（缺 node / 缺绊线脚本 / 脚本没以 0 退出 / 照片没落盘）时
#   把半张照片也删掉，调用方照常往下验；收尾那次 Test-RealBackupTripwire 找不到照片自然判红（量不了就不算过，没有第二个出口放它过）。
function Start-RealBackupTripwire {
  param(
    [Parameter(Mandatory = $true)][string]$Node,
    [Parameter(Mandatory = $true)][string]$Repo,
    [Parameter(Mandatory = $true)][string]$SnapshotFile
  )
  $ErrorActionPreference = 'Continue'
  $r = Invoke-RealBackupTripwireCli $Node $Repo $SnapshotFile @('--snapshot', $SnapshotFile)
  $ok = ($r.Code -eq 0) -and (Test-Path -LiteralPath $SnapshotFile -PathType Leaf)
  if($ok){ return [pscustomobject]@{ Ok = $true; Detail = ('已拍照：' + $SnapshotFile) } }
  if(Test-Path -LiteralPath $SnapshotFile){ Remove-Item -LiteralPath $SnapshotFile -Force -ErrorAction SilentlyContinue }
  $why = if($null -eq $r.Code){ $r.Why } elseif($r.Code -eq 0){ '绊线脚本以 0 退出却没落下照片' } else { '绊线脚本以 ' + $r.Code + ' 退出' }
  return [pscustomobject]@{ Ok = $false; Detail = ('没拍成：' + $why + $(if($r.Out){ ' ：' + $r.Out } else { '' }) + ' ——收尾那次对照会判红（量不了就不算过）') }
}

# 验完对照。返回一条 New-VerifyResult（调用方逐条记分）；何时会红（写清楚，将来红的时候照这句判断）：
#   exit 1 ＝有说不清来历的变化：详情是绊线脚本的原话（哪个文件、哪个目录、哪一关、哪个非真实例的台账），照片留着供排查；
#   exit 2 / 其它退出码 / 缺绊线脚本 / 缺 node / 开跑前没拍到照 / 超时 ＝量不了：一律红，绝不当「没动」。
#   exit 0 才过（脚本报的 WARN——例如本机真实例的旧代码按旧规矩备份、轮转——原样带进详情）；过了就删掉照片（它只是这一轮的底片）。
function Test-RealBackupTripwire {
  param(
    [Parameter(Mandatory = $true)][string]$Node,
    [Parameter(Mandatory = $true)][string]$Repo,
    [Parameter(Mandatory = $true)][string]$SnapshotFile,
    [Parameter(Mandatory = $true)][string]$Label,
    [string]$Tag = ''
  )
  $ErrorActionPreference = 'Continue'
  $name = $Tag + '本机真备份目录没被这次验证动过（绊线·' + $Label + '）'
  if(-not (Test-Path -LiteralPath $SnapshotFile -PathType Leaf)){
    return (New-VerifyResult $name $false ('开跑前没拍到照（' + $SnapshotFile + ' 不在，原因见开头「绊线」那一行）——量不了就不算过'))
  }
  $r = Invoke-RealBackupTripwireCli $Node $Repo $SnapshotFile @('--check', $SnapshotFile, '--label', $Label)
  if($r.Code -eq 0){
    Remove-Item -LiteralPath $SnapshotFile -Force -ErrorAction SilentlyContinue
    return (New-VerifyResult $name $true $(if($r.Out){ $r.Out } else { '没动' }))
  }
  if($r.Code -eq 1){ return (New-VerifyResult $name $false ($(if($r.Out){ $r.Out } else { '绊线判红却没给原话' }) + ' ；照片留在 ' + $SnapshotFile)) }
  if($null -eq $r.Code){ return (New-VerifyResult $name $false ($r.Why + ' ——量不了就不算过')) }
  return (New-VerifyResult $name $false ('绊线量不了（exit=' + $r.Code + '）' + $(if($r.Out){ '：' + $r.Out } else { '' }) + ' ——量不了就不算过'))
}
