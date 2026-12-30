# 干净环境验证：只用随包的 node/python，限制 PATH 到 System32（模拟同事的新电脑——没有装过 Python/Node），
# 用一次性临时数据目录、用测试端口 8799（绝不碰正在跑的 8787 正式后端）。
param([string]$Pkg = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')) 'owlagent终极版安装包\OwlAgent' -ErrorAction Stop), [string]$Repo = (Split-Path -Parent $PSScriptRoot))
$ErrorActionPreference = 'Continue'

# 共用量具（端口探测 / 监听者 PID / 真启动链 / 静态闭包）：与 _verify-upgrade.ps1 同一份，见 _verify-common.ps1 文件头。
# 缺了它就量不了——宁可当场判 FAIL 写进哨兵文件，也绝不让打包脚本读到一个「没量过」的空结论。
$commonLib = Join-Path $PSScriptRoot '_verify-common.ps1'
if(-not (Test-Path -LiteralPath $commonLib)){
  Write-Host "[FAIL] 找不到共用验证件：$commonLib（与本脚本同目录）——验证无法进行，按失败处理。" -ForegroundColor Red
  try { [IO.File]::WriteAllText((Join-Path (Split-Path $Pkg -Parent) '_verify-result.txt'), 'FAIL common-lib-missing', (New-Object Text.UTF8Encoding $false)) } catch {}
  exit 1
}
. $commonLib

# —— 本机真备份目录绊线·开跑前拍照（量法见 _verify-common.ps1 末尾）：下面起的每个后端都是「临时数据根 + 本机真 USERPROFILE」，
#    产品若把临时根的备份算回了 %USERPROFILE%\OwlAgent备份，用户的真备份目录就会被写、被轮转。先拍照，出结论前对照：
#    说不清来历的变化＝一项红＝整体 FAIL＝打包脚本不打 zip。拍不成也照常往下验——收尾那次对照会如实判「量不了」、同样 FAIL。
$tripwireNode = Join-Path $Pkg 'runtime\node\node.exe'
$tripwireSnap = Join-Path $PSScriptRoot ('owlagent-tripwire-cleanroom-' + [guid]::NewGuid().ToString('N').Substring(0,8) + '.json')
$tripwireStart = Start-RealBackupTripwire -Node $tripwireNode -Repo $Repo -SnapshotFile $tripwireSnap

# —— 防“残留后端冒充”护栏（踩过的真坑：上一轮/别的会话留下的 dev 后端占着测试端口，会让本脚本的
#    随包后端 EADDRINUSE 崩掉、而健康检查却连上了那个残留进程 → 假“通过”）。
#    ① 启动前先挑一个「当前真的没人监听」的空闲端口（从默认值往上探·Get-FreePort，8787 永远跳过）；
#    ② 启动后断言「监听该端口的 PID == 我们刚启动的随包后端 PID」，否则一律判失败。

# 本脚本会改一批进程级环境变量（PATH / OWLAGENT_*）。它是被打包脚本用 & 在**同一进程**里调用的，
# 不还原的话这些值会一路漏进打包脚本后面的步骤——开头记下、结尾原样还原。
$envSnapshotNames = @('PATH','OWLAGENT_HOME','OWLAGENT_PYTHON','OWLAGENT_FRONTEND_DIST','OWLAGENT_APP_DATA','OWLAGENT_AGENT_DATA','OWLAGENT_PORT','PYTHONUTF8','PYTHONIOENCODING')
$envSnapshot = @{}
foreach($n in $envSnapshotNames){ $envSnapshot[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }

$PKG = $Pkg
$node = "$PKG\runtime\node\node.exe"
$py   = "$PKG\runtime\python\python.exe"
$entry= "$PKG\app\apps\backend\dist\index.js"
$engineDir = "$PKG\app\engine"
$port = Get-FreePort 8799
$base = "http://127.0.0.1:$port"
$tmp  = Join-Path $env:TEMP ("owlagent-cleanroom-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

# —— 关键：模拟干净机器的 PATH（只留 OS 必需，去掉用户自己的 Python/Node）——
$cleanPath = "$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0"
$pass = 0; $fail = 0
function Check($name,$cond,$detail){ if($cond){ $script:pass++; Write-Host ("  [OK]   "+$name+" "+$detail) } else { $script:fail++; Write-Host ("  [FAIL] "+$name+" "+$detail) -ForegroundColor Red } }
function Get-BytesSha([byte[]]$b){ if(-not $b){ return '' }; $h = [Security.Cryptography.SHA256]::Create(); try { return ([BitConverter]::ToString($h.ComputeHash($b)) -replace '-','') } finally { $h.Dispose() } }
function Get-FileSha([string]$p){ if(Test-Path -LiteralPath $p -PathType Leaf){ return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash } else { return '' } }
# 路径是否落在某个根目录之下（按完整路径、大小写不敏感地比前缀；空串 / 解析不了一律算「不在」——只会假红，不会假绿）
function Test-PathUnder([string]$p, [string]$root){ if(-not $p -or -not $root){ return $false }; try { $r = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'; return ([IO.Path]::GetFullPath($p)).StartsWith($r, [StringComparison]::OrdinalIgnoreCase) } catch { return $false } }
# 调后端 JSON 接口、按 UTF-8 解响应字节（备份路径里有中文：不让 PowerShell 5.1 照响应头去猜字符集）；非 2xx 照常抛给调用方
function Invoke-JsonUtf8([string]$uri, [string]$method, [hashtable]$headers, [int]$timeoutSec){
  $iw = @{ Uri = $uri; Method = $method; Headers = $headers; TimeoutSec = $timeoutSec; UseBasicParsing = $true }
  if($method -ne 'Get'){ $iw['ContentType'] = 'application/json'; $iw['Body'] = '{}' }
  $resp = Invoke-WebRequest @iw
  return ([Text.Encoding]::UTF8.GetString($resp.RawContentStream.ToArray()) | ConvertFrom-Json)
}

Write-Host "==================== 干净环境验证 ===================="
Write-Host "随包 node : $node"
Write-Host "随包 python: $py"
Write-Host "临时数据  : $tmp"
Write-Host "PATH(模拟): $cleanPath"
if($tripwireStart.Ok){ Write-Host ("真备份绊线: " + $tripwireStart.Detail) } else { Write-Host ("真备份绊线: " + $tripwireStart.Detail) -ForegroundColor Red }
Write-Host ""

# ---------- 验证一：随包 python 能否独立导入引擎 + 三方库（PATH 清成干净机器；2026-07 起 PDF 栈为 pdfminer/pypdf/pypdfium2/reportlab，已无 PyMuPDF）----------
Write-Host "[1] 随包 Python 独立加载引擎与第三方库（限制 PATH）"
# ★库清单从仓库 requirements.lock 动态生成（2026-09-01 升级·certifi/httpx 漏装教训）：锁里声明的每个运行时库都真 import 一遍——
#   今后新增锁定库自动进验证，随包漏装当场红，不再靠手工维护探针名单。
# ★哪些算「运行时库」按锁里的**机读标记**认，脚本里不再写死任何一个库名的豁免（发现 #4/#24/#39/#55·2026-09-10）：
#   病根＝旧写法只硬编码豁免 numpy；9-07 锁里加进开发期检查工具 ruff 后，探针拼出 `import …, ruff`，
#   随包 Python 里本来就不该有 ruff，于是验证第 [1] 项必红、不打 zip、不产升级包——而最顺手的两条「绕法」
#   （往随包 runtime 塞开发工具 / 加 -SkipVerify 把整套验证作废）都比红着更糟。
#   约定：锁里某一行行尾注释带「# dev-only」＝开发/测试专用，随包不带、这里跳过；没有这个标记的一律当运行时库：
#     · 真 import（import 名优先用下面的映射，其次读该库自带的 top_level.txt，再次按包名推）；
#     · 版本必须与锁里钉的一致（importlib.metadata 读随包实装版本）——锁升了版本而随包 runtime 没跟着换，当场红，
#       不再出现「包里跑的版本 ≠ 测过的版本」却一路绿灯（发现 #24 修法第二句）。
#   何时会红：锁里某个没标 dev-only 的库在随包 Python 里 import 不了 / 版本对不上 / 锁那一行没钉版本；
#            锁文件读不到或一个运行时库都没解析出来（量具什么都没量到，绝不当「全过」）；引擎主模块 import 不了。
$lockFile = Join-Path $Repo 'engine\requirements.lock'
$importMap = @{ 'Pillow'='PIL'; 'python-docx'='docx'; 'openpyxl'='openpyxl'; 'python-pptx'='pptx'; 'pypdf'='pypdf'; 'pypdfium2'='pypdfium2'; 'reportlab'='reportlab'; 'pdfminer.six'='pdfminer'; 'httpx'='httpx'; 'qrcode'='qrcode'; 'pillow-heif'='pillow_heif'; 'lxml'='lxml'; 'pycryptodomex'='Cryptodome'; 'certifi'='certifi' }
$lockRuntime = New-Object System.Collections.Generic.List[object]
$lockDev = New-Object System.Collections.Generic.List[string]
$lockReadable = Test-Path -LiteralPath $lockFile
if($lockReadable){
  foreach($line in (Get-Content -LiteralPath $lockFile -Encoding UTF8)){
    $t = $line.Trim()
    if(-not $t -or $t.StartsWith('#')){ continue }
    $hashAt = $t.IndexOf('#')
    $spec = if($hashAt -ge 0){ $t.Substring(0, $hashAt).Trim() } else { $t }
    $note = if($hashAt -ge 0){ $t.Substring($hashAt) } else { '' }
    $lockPkgName = ((($spec -split '==')[0]) -split '[\[;<>=!~ ]')[0].Trim()   # ★绝不用 $pkg 当变量名——PS 变量不分大小写，会把全局 $PKG（包路径）顶成库名（2026-09-01 当场抓到）
    $lockPkgVer = if($spec -match '==\s*([^\s;]+)'){ $Matches[1] } else { '' }
    $lockMarker = if($spec.Contains(';')){ $spec.Substring($spec.IndexOf(';') + 1).Trim() } else { '' }
    if(-not $lockPkgName){ continue }
    if($note -match '(?i)(^|[\s#])dev-only\b'){ $lockDev.Add($lockPkgName); continue }
    # 注意：不能写成 `$mods = if(...){ @(x) } else { @() }`——if 语句的输出走管道，单元素数组会被拆成标量、空数组变 $null。
    $mods = @()
    if($importMap.ContainsKey($lockPkgName)){ $mods = @($importMap[$lockPkgName]) }
    $lockRuntime.Add([pscustomobject]@{ dist = $lockPkgName; ver = $lockPkgVer; mods = $mods; marker = $lockMarker })
  }
}
Write-Host ("锁文件运行时库 " + $lockRuntime.Count + " 个：" + (($lockRuntime | ForEach-Object { $_.dist + '==' + $_.ver }) -join ', '))
Write-Host ("按行尾「# dev-only」跳过（开发/测试专用·随包不带）：" + $(if($lockDev.Count){ $lockDev -join ', ' } else { '（锁里没有带 dev-only 标记的行）' }))
Check "依赖锁读得到、解析出运行时库（量具量到了东西）" ($lockReadable -and $lockRuntime.Count -gt 0) ("锁=" + $lockFile + " 运行时库=" + $lockRuntime.Count)
$probeCfg = Join-Path $tmp 'libprobe.json'
$probePy  = Join-Path $tmp 'libprobe.py'
$cfgObj = @{ engine = $engineDir; libs = @($lockRuntime | ForEach-Object { @{ dist = $_.dist; ver = $_.ver; mods = @($_.mods); marker = $_.marker } }) }
[IO.File]::WriteAllText($probeCfg, ($cfgObj | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
# 探针输出一律 ASCII（异常信息走 ascii()）：PowerShell 5.1 按控制台代码页解码子进程输出，非 ASCII 会被读成乱码、正则对不上。
$probeSrc = @'
import sys, json, importlib, re
import importlib.metadata as md

def marker_ok(text):
    text = (text or "").strip()
    if not text:
        return True
    # 只认 python_version 比较，可以用 and 连几个；每一段都要认得，新标记形状必须显式支持，不能冒充通过。
    if re.search(r"\sand\s", text):
        return all([marker_ok(part) for part in re.split(r"\s+and\s+", text)])
    match = re.fullmatch(r"python_version\s*(<=|>=|==|!=|<|>)\s*(['\"])(\d+(?:\.\d+){0,2})\2", text)
    if not match:
        raise ValueError("unsupported environment marker: " + text)
    have = tuple(sys.version_info[:2])
    parts = [int(part) for part in match.group(3).split(".")]
    want = tuple((parts + [0, 0])[:2])
    return {
        "<": lambda: have < want,
        "<=": lambda: have <= want,
        ">": lambda: have > want,
        ">=": lambda: have >= want,
        "==": lambda: have == want,
        "!=": lambda: have != want,
    }[match.group(1)]()

cfg = json.load(open(sys.argv[1], encoding="utf-8"))
sys.path.insert(0, cfg["engine"])
try:
    import owlagent_engine.cli  # noqa: F401  引擎主模块能 import
    print("ENGINE-OK", sys.version.split()[0])
except BaseException as e:
    print("ENGINE-FAIL", ascii(repr(e)))
ok = bad = 0
for lib in cfg["libs"]:
    marker = lib.get("marker") or ""
    if marker and not marker_ok(marker):
        print("LIB-SKIP", lib["dist"], marker)
        continue
    dist, want, mods = lib["dist"], lib.get("ver") or "", [m for m in (lib.get("mods") or []) if m]
    try:
        have = md.version(dist)
    except Exception as e:
        print("LIB-FAIL", dist, ascii("not installed in bundled python: " + repr(e))); bad += 1; continue
    if not mods:
        try:
            tl = md.distribution(dist).read_text("top_level.txt") or ""
            mods = [x.strip() for x in tl.split() if x.strip() and not x.strip().startswith("_")]
        except Exception:
            mods = []
    if not mods:
        mods = [dist.replace("-", "_")]
    try:
        for m in mods:
            importlib.import_module(m)
    except BaseException as e:
        print("LIB-FAIL", dist, ascii("import " + ",".join(mods) + ": " + repr(e))); bad += 1; continue
    if not want:
        print("LIB-FAIL", dist, ascii("lock line has no ==version pin")); bad += 1; continue
    if have != want:
        print("LIB-FAIL", dist, ascii("version mismatch: bundled " + have + " != lock " + want)); bad += 1; continue
    print("LIB-OK", dist, have, ",".join(mods)); ok += 1
print("PROBE-DONE ok=%d fail=%d" % (ok, bad))
'@
[IO.File]::WriteAllText($probePy, $probeSrc, (New-Object Text.UTF8Encoding $false))
$old = $env:PATH; $env:PATH = $cleanPath
$r1 = ((& $py $probePy $probeCfg 2>&1) | ForEach-Object { "$_" }) -join "`n"
$env:PATH = $old
$libOkLines = @(($r1 -split "`n") | Where-Object { $_ -match '^LIB-OK ' })
$libSkipLines = @(($r1 -split "`n") | Where-Object { $_ -match '^LIB-SKIP ' })
$libBadLines = @(($r1 -split "`n") | Where-Object { $_ -match '^LIB-FAIL ' })
Check "引擎主模块在随包Python下 import 成功" ($r1 -match 'ENGINE-OK') (((($r1 -split "`n") | Where-Object { $_ -match '^ENGINE-' }) -join ' ') + $(if($r1 -notmatch 'ENGINE-'){ ' 探针输出：' + $r1 } else { '' }))
$libsAllOk = ($r1 -match 'PROBE-DONE') -and ($lockRuntime.Count -gt 0) -and ($libBadLines.Count -eq 0) -and (($libOkLines.Count + $libSkipLines.Count) -eq $lockRuntime.Count)
$libDetail = ("通过 " + $libOkLines.Count + " / " + $lockRuntime.Count)
if($libSkipLines.Count){ $libDetail += ("；" + $libSkipLines.Count + " 条当前 Python 不适用（环境标记已明确跳过）") }
if($libBadLines.Count){ $libDetail += (" ；" + ($libBadLines -join ' ；') + " ——若它只在开发/测试用，请在 engine\requirements.lock 那一行行尾加「# dev-only」；若运行时要用，请把它按锁的版本装进随包 runtime\python。") }
if($r1 -notmatch 'PROBE-DONE'){ $libDetail += (" ；探针没跑完：" + $r1) }
Check "锁里当前 Python 适用的运行时库都能 import 且版本与锁一致（不适用项明确跳过）" $libsAllOk $libDetail

# ---------- 验证二：引擎离线真活（与后端同款 spawn：pptx2pdf 把 PPT 渲成 PDF，纯 PIL，无需模型/密钥）----------
Write-Host "[2] 引擎离线真出活：用随包 python-pptx 造一份 PPT → 引擎 pptx2pdf 渲成 PDF"
$mkpptx = @'
from pptx import Presentation
from pptx.util import Inches, Pt
p = Presentation()
s = p.slides.add_slide(p.slide_layouts[6])
tb = s.shapes.add_textbox(Inches(1), Inches(1), Inches(8), Inches(2))
tb.text_frame.text = "OwlAgent · 干净环境验证"
p.save(r"__OUT__")
print("PPTX-MADE")
'@ -replace '__OUT__', "$tmp\probe.pptx"
$env:PATH = $cleanPath
$r2a = ($mkpptx | & $py - 2>&1) -join "`n"
Check "随包python-pptx造PPT" ((Test-Path "$tmp\probe.pptx") -and ($r2a -match 'PPTX-MADE')) $r2a

# 组 stdin JSON（与 runEnginePptx2Pdf 完全一致：{pptx_b64,name}），喂引擎 cli pptx2pdf。
# 关键：用 Start-Process -RedirectStandardInput 把负载文件「原样字节」喂进 stdin（和 Node 后端一致），
# 绝不走 PowerShell 管道 `Get-Content -Raw | & exe`——那条会被 $OutputEncoding/控制台编码在开头插一个
# UTF-8 BOM（再补个尾随 CRLF），引擎 json.loads 收到 BOM 直接报「请求格式错误」、产 0 字节 PDF（踩过的真坑，见 §4）。
if(Test-Path "$tmp\probe.pptx"){
  $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes("$tmp\probe.pptx"))
  $payload = '{"pptx_b64":"' + $b64 + '","name":"验证"}'
  $payFile = "$tmp\p2p.json"; [IO.File]::WriteAllText($payFile, $payload, (New-Object Text.UTF8Encoding $false))
  $p2pOut = "$tmp\p2p.out"; $p2pErr = "$tmp\p2p.err"
  $env:PYTHONUTF8='1'; $env:PYTHONIOENCODING='utf-8'
  Start-Process -FilePath $py -ArgumentList @('-m','owlagent_engine.cli','pptx2pdf') -WorkingDirectory $engineDir -RedirectStandardInput $payFile -RedirectStandardOutput $p2pOut -RedirectStandardError $p2pErr -WindowStyle Hidden -Wait
  $out = if(Test-Path $p2pOut){ Get-Content $p2pOut -Encoding UTF8 } else { @() }
  $pdfOK = $false; $pdfBytes = 0
  foreach($line in $out){
    $t = $line.Trim(); if(-not $t.StartsWith('{')){ continue }
    try { $ev = $t | ConvertFrom-Json } catch { continue }
    if($ev.type -eq 'file' -and $ev.b64){
      $pb = [Convert]::FromBase64String($ev.b64)
      $pdfBytes = $pb.Length
      $hdr = [Text.Encoding]::ASCII.GetString($pb[0..3])
      if($hdr -eq '%PDF'){ $pdfOK = $true; [IO.File]::WriteAllBytes("$tmp\out.pdf",$pb) }
    }
  }
  Check "引擎pptx2pdf产出有效PDF" $pdfOK ("PDF字节=$pdfBytes")
}
$env:PATH = $old

Write-Host "[2.5] 主包基础文档读写与可选组件提示"
foreach($check in (Test-OwlCoreDocuments -Pkg $PKG -CleanPath $cleanPath)){
  Check $check.Name $check.Ok $check.Detail
}

# ---------- 验证三：随包 node 启动后端 → 健康检查 ready → 前端首页可托管 ----------
Write-Host "[3] 随包 Node 启动后端（端口 $port，一次性数据目录）→ 健康检查 → 前端托管"
$env:PATH = $cleanPath
$env:OWLAGENT_HOME = "$PKG\app"
$env:OWLAGENT_PYTHON = $py
$env:OWLAGENT_FRONTEND_DIST = "$PKG\app\apps\frontend\dist"
$env:OWLAGENT_APP_DATA = "$tmp\app"
$env:OWLAGENT_AGENT_DATA = "$tmp\agent"
$env:OWLAGENT_PORT = "$port"
$proc = Start-Process -FilePath $node -ArgumentList "`"$entry`"" -PassThru -WindowStyle Hidden -RedirectStandardOutput "$tmp\backend.out" -RedirectStandardError "$tmp\backend.err"
$health = $null; $ready = $false
for($i=0; $i -lt 40; $i++){
  Start-Sleep -Milliseconds 750
  try { $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 3; if($health){ if($health.ready){ $ready=$true; break } } } catch {}
}
Check "后端起来且/api/health可达" ($health -ne $null) ("product=" + $(if($health){$health.product}else{'<无响应>'}))
Check "后端自检 ready=true" $ready ("ready=" + $(if($health){$health.ready}else{'?'}) + " portable=" + $(if($health){$health.portable}else{'?'}))
# 关键护栏：确认测到的就是我们刚启动的随包后端（而非占用端口的残留进程冒充，否则就是假“通过”）。
$lpid = Get-ListenerPid $port
Check "测到的是随包后端本身(PID匹配·非残留进程冒充)" ($proc -and ($lpid -eq $proc.Id)) ("监听PID=$lpid · 随包后端PID=" + $(if($proc){$proc.Id}else{'?'}) + " · 端口=$port")
# 前端首页（发现 #23·2026-09-10 改判据）：
#   旧判据 `含 id="app" 或 含 OwlAgent`——后端在前端 dist 缺失时对 / 回 200 的「兜底自检页」里本来就写着
#   「停止 OwlAgent.cmd」，于是前端没拷全 / OWLAGENT_FRONTEND_DIST 指错时这项照样绿，成了摆设。
#   新判据只认「只有真前端产物才有」的特征，三条同时成立才算托管成功：
#     ① / 返回的字节与包里 app\apps\frontend\dist\index.html **逐字节一致**（兜底自检页必然对不上）；
#     ② 其中有挂载点 id="app"、没有兜底自检页的特征句「正在准备运行环境」（给红的时候一眼看懂是哪种坏法）；
#     ③ 从包里 index.html 抽出入口脚本 /assets/*.js 真请求一次：200、Content-Type 是 JavaScript、字节与包内文件一致
#        （前端缺失时兜底路由对任何路径都回 HTML，这一条必红）。
#   何时会红：包里没有前端 dist / index.html；后端托管的不是包里那份（env 指错、兜底页顶上）；入口脚本取不到或不是 JS。
$feDist = "$PKG\app\apps\frontend\dist"
$feIndex = Join-Path $feDist 'index.html'
$pkgIndexBytes = if(Test-Path -LiteralPath $feIndex){ [IO.File]::ReadAllBytes($feIndex) } else { $null }
$homeBytes = $null
try { $homeResp = Invoke-WebRequest -Uri "$base/" -TimeoutSec 5 -UseBasicParsing; $homeBytes = $homeResp.RawContentStream.ToArray() } catch {}
$homeTxt = if($homeBytes){ [Text.Encoding]::UTF8.GetString($homeBytes) } else { '' }
$homeSame = (($null -ne $pkgIndexBytes) -and ($null -ne $homeBytes) -and ($pkgIndexBytes.Length -gt 0) -and ((Get-BytesSha $homeBytes) -eq (Get-BytesSha $pkgIndexBytes)))
$isFallback = ($homeTxt -match '正在准备运行环境')
Check "前端首页＝包里 dist\index.html 原样托管（不是后端兜底自检页）" ($homeSame -and ($homeTxt -match 'id="app"') -and -not $isFallback) ("包内index.html=" + $(if($pkgIndexBytes){ $pkgIndexBytes.Length.ToString() + 'B' } else { '缺失' }) + " 首页=" + $(if($homeBytes){ $homeBytes.Length.ToString() + 'B' } else { '<无响应>' }) + " 逐字节一致=" + [bool]$homeSame + " 兜底自检页特征=" + $isFallback)
$assetRel = ''
if($pkgIndexBytes){ $mA = [regex]::Match([Text.Encoding]::UTF8.GetString($pkgIndexBytes), '<script[^>]*\bsrc="(/assets/[^"?#]+\.js)"'); if($mA.Success){ $assetRel = $mA.Groups[1].Value } }
$assetOk = $false; $assetDetail = '包内 index.html 里找不到 /assets/*.js 入口脚本'
if($assetRel){
  $assetFile = Join-Path $feDist ($assetRel.TrimStart('/') -replace '/', '\')
  $assetPkgBytes = if(Test-Path -LiteralPath $assetFile){ [IO.File]::ReadAllBytes($assetFile) } else { $null }
  $aCode = 0; $aType = ''; $aBytes = $null
  try { $aResp = Invoke-WebRequest -Uri ($base + $assetRel) -TimeoutSec 8 -UseBasicParsing; $aCode = [int]$aResp.StatusCode; $aType = [string]$aResp.Headers['Content-Type']; $aBytes = $aResp.RawContentStream.ToArray() } catch { $aType = "请求失败：$_" }
  $assetOk = ($aCode -eq 200) -and ($aType -match 'javascript') -and ($null -ne $assetPkgBytes) -and ($null -ne $aBytes) -and ((Get-BytesSha $aBytes) -eq (Get-BytesSha $assetPkgBytes))
  $assetDetail = ("入口=" + $assetRel + " 状态=" + $aCode + " 类型=" + $aType + " 包内文件=" + $(if($assetPkgBytes){ '在' } else { '缺' }))
}
Check "前端入口脚本真被托管（200·JavaScript·与包内文件逐字节一致）" $assetOk $assetDetail
# ★出厂种子（2026-08-31 用户查漏「8 个品牌角色打包进去了吗」——此前整包漏拷 seed/，播种静默跳过、新装永远没有品牌天团）：
#   ①静态闸＝包里必须带种子资产且 8 角色齐全；②功能闸＝启动后 heavyInit 真播种（一次性数据目录里写出 seed-state.json）。
$seedPersonas = "$PKG\app\apps\backend\seed\personas.json"
$seedRoleCount = 0
if(Test-Path $seedPersonas){ try { $seedRoleCount = ((Get-Content $seedPersonas -Raw -Encoding UTF8 | ConvertFrom-Json).roles | Measure-Object).Count } catch {} }
Check "出厂种子资产随包且 8 品牌角色齐全" ($seedRoleCount -eq 8) ("角色数=$seedRoleCount")
$seeded = $false
for($i=0; $i -lt 20; $i++){ if(Test-Path "$tmp\app\seed-state.json"){ $seeded=$true; break }; Start-Sleep -Milliseconds 750 }
Check "出厂播种真跑（seed-state.json 落盘·品牌天团真进用户工作区）" $seeded ("seed-state=" + $(if($seeded){'已落盘'}else{'未落盘'}))
# ★每日自动备份在临时数据根下的落点（备份归属修复方案 §5 第 6 步·P1·2026-09-10）：
#   下一个包是第一次把「每日自动备份」装进交付物。这里的后端是「临时数据根 + 本机真 USERPROFILE」——产品若把临时根的
#   默认备份算回 %USERPROFILE%\OwlAgent备份，就会往用户的真备份目录写包、按份数轮转。两步，顺序不能反：
#     ① GET /api/admin/backup/status（后端在本次数据根里自己生成的 .token 作 Bearer）：targetDir 必须落在本次临时根下、repoBundle 必须是 false；
#     ② 只有 ① 全对才点 POST /api/admin/backup/run-now：ok、文件名是带实例标识的新格式
#        （OwlAgent自动备份-YYYYMMDD-HHmm-<12 位标识>[-n].zip——旧版代码的轮转认不出它，也就删不到它）、文件真在本次临时根下。
#     ① 不对就绝不点 ②：那一下可能把包写进真备份目录，正是要防的事。
#   何时会红：包里的后端还是旧代码（没有「临时根的备份落在它自己的临时目录、不打代码快照」这条）；数据根里没生成 .token；
#            立即备份失败 / 文件名仍是旧格式 / 文件落在本次临时根之外。
$bkTok = ''
try { $bkTok = ([IO.File]::ReadAllText("$tmp\app\.token", [Text.Encoding]::UTF8)).Trim() } catch {}
$bkHdr = @{ Authorization = ('Bearer ' + $bkTok) }
$bkSt = $null; $bkStErr = ''
if($bkTok){ try { $bkSt = Invoke-JsonUtf8 "$base/api/admin/backup/status" 'Get' $bkHdr 10 } catch { $bkStErr = "$_" } } else { $bkStErr = "数据根里没有 .token（$tmp\app\.token）" }
$bkDirOk = ($null -ne $bkSt) -and (Test-PathUnder ([string]$bkSt.targetDir) $tmp) -and ($bkSt.repoBundle -is [bool]) -and (-not $bkSt.repoBundle)
Check "临时数据根的每日备份落在本次临时目录、不打代码快照（状态接口：targetDir 在临时根下·repoBundle=false）" $bkDirOk $(if($bkSt){ "targetDir=" + $bkSt.targetDir + " repoBundle=" + $bkSt.repoBundle + " 默认目录=" + $bkSt.targetDirIsDefault + " 临时根=" + $tmp } else { "状态接口没答：" + $bkStErr })
$bkRun = $null; $bkRunErr = ''
if($bkDirOk){ try { $bkRun = Invoke-JsonUtf8 "$base/api/admin/backup/run-now" 'Post' $bkHdr 180 } catch { $bkRunErr = "$_" } }
$bkFile = if($bkRun -and $bkRun.file){ [string]$bkRun.file } else { '' }
$bkLeaf = if($bkFile){ Split-Path $bkFile -Leaf } else { '' }
$bkV2 = ($bkLeaf -cmatch '^OwlAgent自动备份-\d{8}-\d{4}-[0-9a-f]{12}(-\d{1,2})?\.zip$')
$bkIn = ($bkFile -and (Test-PathUnder $bkFile $tmp) -and (Test-Path -LiteralPath $bkFile -PathType Leaf))
$bkRunOk = $bkDirOk -and ($null -ne $bkRun) -and ($bkRun.ok -is [bool]) -and $bkRun.ok -and $bkV2 -and $bkIn
$bkRunDetail = if(-not $bkDirOk){ '没点：上一项没过——目录不在本次临时根下时点「立即备份」可能写进真备份目录，绝不冒这个险' } elseif(-not $bkRun){ '立即备份接口没答：' + $bkRunErr } else { "ok=" + $bkRun.ok + " 文件=" + $(if($bkFile){ $bkFile } else { '<无>' }) + " 新格式带标识=" + $bkV2 + " 在临时根下且落盘=" + [bool]$bkIn + $(if($bkRun.error){ " 错误=" + $bkRun.error } else { '' }) }
Check "立即备份真出包：文件名是带实例标识的新格式、文件落在本次临时根下" $bkRunOk $bkRunDetail
# 关后端
if($proc -and -not $proc.HasExited){ Stop-Process -Id $proc.Id -Force; try{ taskkill /T /F /PID $proc.Id 2>$null | Out-Null }catch{} }
$env:PATH = $old

Write-Host "[4] 核对主包不含可选组件"
$unexpected = @('app\vendor\libreoffice','app\vendor\poppler','app\本地多模态\engines\ffmpeg','app\engine\owlagent_engine\plugins\showcase_promo\fonts') | Where-Object {Test-Path -LiteralPath (Join-Path $PKG $_)}
Check "可选资源独立分发" (-not $unexpected) ($unexpected -join ' ')

# ---------- 验证五：引擎 docgen 离线真出 Word（文档处理大类·make_document/导出 Word 同一引擎口·纯标准库 OOXML）----------
Write-Host "[5] 引擎离线真出活②：docgen 产出有效 Word（用户 2026-08-31 明令「不单单打包进去，还要真实生效」）"
$env:PATH = $cleanPath
$docPayload = '{"format":"docx","title":"干净环境验证","markdown":"# OwlAgent 干净环境验证\n\n文档处理真出活。"}'
$docPayFile = "$tmp\docgen.json"; [IO.File]::WriteAllText($docPayFile, $docPayload, (New-Object Text.UTF8Encoding $false))
$docOut = "$tmp\docgen.out"; $docErr = "$tmp\docgen.err"
Start-Process -FilePath $py -ArgumentList @('-m','owlagent_engine.cli','docgen') -WorkingDirectory $engineDir -RedirectStandardInput $docPayFile -RedirectStandardOutput $docOut -RedirectStandardError $docErr -WindowStyle Hidden -Wait
$dout = if(Test-Path $docOut){ Get-Content $docOut -Encoding UTF8 } else { @() }
$docOK = $false; $docBytes = 0
foreach($line in $dout){
  $t = $line.Trim(); if(-not $t.StartsWith('{')){ continue }
  try { $ev = $t | ConvertFrom-Json } catch { continue }
  if($ev.type -eq 'file' -and $ev.b64){
    $db = [Convert]::FromBase64String($ev.b64)
    $docBytes = $db.Length
    if($db.Length -gt 4 -and $db[0] -eq 0x50 -and $db[1] -eq 0x4B){ $docOK = $true }  # PK 魔数＝有效 docx（zip 容器）
  }
}
Check "引擎docgen产出有效Word" $docOK ("DOCX字节=$docBytes")
$env:PATH = $old

# ---------- 验证六：随包嵌入模型真加载真出向量（知识库语义检索/记忆去重的地基·随包 90MB bge-small-zh·纯离线）----------
Write-Host "[6] 随包嵌入模型真加载真出向量（bge-small-zh 512 维·同一 dist 模块同一加载路径）"
$env:PATH = $cleanPath
$embProbe = "import('./dist/knowledge/embedder.js').then(async m => { const v = await m.embedOne('知识库语义检索'); let n = 0; for (const x of v) { n += x * x } console.log('EMB-OK dim=' + v.length + ' norm=' + Math.sqrt(n).toFixed(3)) }).catch(e => { console.log('EMB-ERR ' + e.message); process.exit(1) })"
$embOut = ''
Push-Location "$PKG\app\apps\backend"
try { $embOut = (& $node --input-type=module -e $embProbe 2>&1 | Out-String) } catch { $embOut = "EMB-ERR $_" }
Pop-Location
$env:PATH = $old
Check "嵌入模型真出512维归一向量" ($embOut -match 'EMB-OK dim=512' -and $embOut -match 'norm=1\.0') (($embOut.Trim() -split "`n")[-3..-1] -join ' | ')

# ---------- 验证七：真启动链（发现 #16/#22·2026-09-10 加）——经由包里的 app\scripts\supervisor.mjs 把后端拉起来 ----------
# 病根：上面第 [3] 项用 node 直接起 dist\index.js，从不经过启动器与监督器；而同事双击启动器走的是
#   「启动 OwlAgent.cmd → 随包 node app\scripts\supervisor.mjs →（自我分离）→ 后端」。于是「监督器缺同级模块一跑就崩」
#   「包内启动器/监督器与仓库分叉」这些坏包，会在本验证全绿的情况下被打 zip、发给同事（发现 #22 的真实场景：
#   按 HEAD 重打，包里只拷了 supervisor.mjs、缺它静态 import 的两个同级模块，双击后 starting.html 永远转圈）。
#   第 [3] 项保留不动（它量的是「后端本体在干净环境下能起」），这里补上真启动链的四道闸：
#     7a 静态闭包：包里 app\scripts 下每个 .mjs 的相对 import 都找得到文件；
#     7b 包里 app\scripts 的每个文件与仓库 scripts\ 同名文件逐字节一致（不是旧分叉）；
#     7c 包里「启动 OwlAgent.cmd」与仓库 双击看首屏.cmd 逐字节一致（T95 单一模板：仓库文件头写明「打包原样拷贝、字节一致」）；
#     7d 真跑：临时数据目录 + 空闲测试端口（绝不碰 8787）+ 不写注册表，经监督器拉起后端 → ready → 锁落盘 →
#        启动器 --dry-run 判定必须是 HOT → 放停止旗标监督器自退 → 按 PID 收后端 → 端口释放 → 启动器 --dry-run 判定必须回到 COLD。
Write-Host "[7] 真启动链：包里 app\scripts\supervisor.mjs → 后端（临时数据目录·测试端口·不碰 8787）"
$scriptsDir = "$PKG\app\scripts"
# 7a —— 何时会红：app\scripts 不存在 / 一个 .mjs 都没有（量具没量到东西）/ 任一相对 import 找不到文件（列出「谁 -> 缺什么」）。
$clo = Get-ScriptsClosureReport $scriptsDir
Check "包里 app\scripts 的 .mjs 相对引用闭包完整（ESM 链接不会缺模块）" ((Test-Path -LiteralPath "$scriptsDir\supervisor.mjs") -and $clo.Scanned -gt 0 -and $clo.Missing.Count -eq 0) ("扫描 " + $clo.Scanned + " 个模块、" + $clo.Edges + " 条相对引用" + $(if($clo.Missing.Count){ "；缺：" + ($clo.Missing -join '；') } else { '' }) + $(if(-not (Test-Path -LiteralPath "$scriptsDir\supervisor.mjs")){ '；包里没有 app\scripts\supervisor.mjs' } else { '' }))
# 7b —— 何时会红：包里 app\scripts 下某个文件在仓库 scripts\ 里找不到同名文件，或内容不一致（包是旧的 / 被单独改过）；目录空也红。
$pkgScriptFiles = @(Get-ChildItem -LiteralPath $scriptsDir -File -ErrorAction SilentlyContinue)
$drift = New-Object System.Collections.Generic.List[string]
foreach($f in $pkgScriptFiles){
  $repoTwin = Join-Path $Repo ('scripts\' + $f.Name)
  if(-not (Test-Path -LiteralPath $repoTwin -PathType Leaf)){ $drift.Add($f.Name + '（仓库 scripts\ 里没有）'); continue }
  if((Get-FileSha $f.FullName) -ne (Get-FileSha $repoTwin)){ $drift.Add($f.Name + '（与仓库内容不一致）') }
}
Check "包里 app\scripts 的每个文件与仓库 scripts\ 逐字节一致（不是旧分叉）" ($pkgScriptFiles.Count -gt 0 -and $drift.Count -eq 0) ("比对 " + $pkgScriptFiles.Count + " 个：" + (($pkgScriptFiles | ForEach-Object { $_.Name }) -join ', ') + $(if($drift.Count){ "；不一致：" + ($drift -join '；') } else { '' }))
# 7c —— 何时会红：包里没有「启动 OwlAgent.cmd」、仓库没有 双击看首屏.cmd，或两者 SHA256 不同（打包脚本仍在生成自己那份启动器）。
$pkgLauncher = Join-Path $PKG '启动 OwlAgent.cmd'
$repoLauncher = Join-Path $Repo '双击看首屏.cmd'
$launcherSame = ((Get-FileSha $pkgLauncher) -ne '') -and ((Get-FileSha $pkgLauncher) -eq (Get-FileSha $repoLauncher))
Check "包里「启动 OwlAgent.cmd」＝仓库 T95 单一模板 双击看首屏.cmd（逐字节一致）" $launcherSame ("包内=" + $(if(Test-Path -LiteralPath $pkgLauncher){ (Get-Item -LiteralPath $pkgLauncher).Length.ToString() + 'B' } else { '缺失' }) + " 仓库模板=" + $(if(Test-Path -LiteralPath $repoLauncher){ (Get-Item -LiteralPath $repoLauncher).Length.ToString() + 'B' } else { '缺失' }))
# 7d 真跑
$supPort = Get-FreePort ($port + 1)
$supTmp = Join-Path $tmp 'supervisor-chain'
Write-Host ("  监督器测试端口=" + $supPort + " 数据目录=" + $supTmp)
# 后端 ready 期间：启动器 --dry-run 必须判 HOT（「已在运行就只开界面」这条热复用真能命中·发现 #13/#40 那类坏法）。
#   只对与仓库模板逐字节一致的启动器跑：那份模板的 --dry-run 只读不写（写/停/拉/开浏览器全挂在 not defined DRY 之后）；
#   字节不一致的启动器绝不执行——旧模板没有 dry-run，一跑就是真停真启，还会写死 8787。
# 参数（健康结果 / 端口 / 干净 PATH）由共用量具显式传进来；启动器路径与「是否字节一致」读本脚本作用域（不用 GetNewClosure：
#   闭包会跑在独立模块作用域里，看不到本脚本点源进来的函数）。
$whileUp = {
  param($h, $upPort, $upPath)
  if(-not $launcherSame){ return (New-VerifyResult '启动器 --dry-run 在后端运行时判 HOT（热复用探针真能命中）' $false '跳过真跑：包内启动器与仓库模板不一致（见 7c），不执行未知启动器') }
  $d = Invoke-LauncherDryRun $pkgLauncher $upPort $upPath
  return (New-VerifyResult '启动器 --dry-run 在后端运行时判 HOT（热复用探针真能命中）' ($d.Judge -eq 'HOT') ("判定=" + $(if($d.Judge){ $d.Judge } else { '<无>' }) + " 退出码=" + $d.Code + $(if($d.Judge -ne 'HOT'){ " 输出=" + $d.Out + " " + $d.Err + " ——若是 STARTING/COLD 而后端明明在跑，多半是包里残留了 data\app 的旗标/锁，或热复用探针的写法坏了" } else { '' })))
}
$chain = Invoke-SupervisorChainCheck -Node $node -AppRoot "$PKG\app" -DataApp "$supTmp\app" -DataAgent "$supTmp\agent" -Port $supPort -LogDir $supTmp -Python $py -FrontendDist "$PKG\app\apps\frontend\dist" -CleanPath $cleanPath -Tag '[真链路] ' -WhileUp $whileUp
$chainResults = @(@($chain) | Where-Object { $_ -and ($_.PSObject.Properties.Name -contains 'Ok') })
if($chainResults.Count -eq 0){ Check "真启动链有量出结果" $false '共用量具一条结果都没回——量具什么都没量到，不算过' }
foreach($r in $chainResults){ Check $r.Name $r.Ok $r.Detail }
# 收干净之后：同一个启动器 --dry-run 必须回到 COLD——一个永远判 HOT（或永远判 COLD）的探针在这两条里至少红一条。
if($launcherSame){
  $dCold = Invoke-LauncherDryRun $pkgLauncher $supPort $cleanPath
  Check "启动器 --dry-run 在后端停掉后判 COLD（判定不是写死的）" ($dCold.Judge -eq 'COLD') ("判定=" + $(if($dCold.Judge){ $dCold.Judge } else { '<无>' }) + $(if($dCold.Judge -ne 'COLD'){ " 输出=" + $dCold.Out + " ——若是 STARTING/HOT，多半是包里残留了 data\app 的锁/旗标（包里不该带 data）" } else { '' }))
} else {
  Check "启动器 --dry-run 在后端停掉后判 COLD（判定不是写死的）" $false '跳过真跑：包内启动器与仓库模板不一致（见 7c），不执行未知启动器'
}

# 还原本脚本改过的进程级环境变量（理由见开头）
foreach($n in $envSnapshotNames){ [Environment]::SetEnvironmentVariable($n, $envSnapshot[$n], 'Process') }

# —— 本机真备份目录绊线·验完对照（排在最后一项验证之后、出结论之前）：说不清来历的变化 / 量不了 → 这一项红 → 整体 FAIL → 不打 zip ——
$tw = Test-RealBackupTripwire -Node $tripwireNode -Repo $Repo -SnapshotFile $tripwireSnap -Label '干净环境验证'
Check $tw.Name $tw.Ok $tw.Detail

Write-Host ""
Write-Host "==================== 结果：通过 $pass · 失败 $fail ===================="
# 落一个判定哨兵文件，给打包脚本判断「是否通过、可不可以打分发压缩包」。
# 一项都没量到（pass+fail=0）绝不写 PASS——量具什么都没量到时给出一个像结论的数，比不量更坏。
$verdictText = if($fail -eq 0 -and $pass -gt 0){ 'PASS' } elseif($pass -eq 0 -and $fail -eq 0){ 'FAIL nothing-measured' } else { "FAIL $fail" }
try { [IO.File]::WriteAllText((Join-Path (Split-Path $PKG -Parent) '_verify-result.txt'), $verdictText, (New-Object Text.UTF8Encoding $false)) } catch {}
if($verdictText -eq 'PASS'){ Write-Host "干净环境验证全部通过 ✓ —— 随包 node/python 自足、引擎离线真出活、后端真启动真托管前端、真启动链（监督器）拉得起收得掉、临时根的每日备份只落在临时目录、本机真备份目录没被动过。" }
else { Write-Host "有未通过项，需修复后再交付。后端日志：$tmp\backend.out / .err；监督器链：$tmp\supervisor-chain\" -ForegroundColor Yellow; Write-Host '--- backend.err tail ---'; if(Test-Path "$tmp\backend.err"){ Get-Content "$tmp\backend.err" -Tail 15 }; if(Test-Path "$tmp\supervisor-chain\app\logs\backend-boot.out"){ Write-Host '--- supervisor-chain backend-boot.out tail ---'; Get-Content "$tmp\supervisor-chain\app\logs\backend-boot.out" -Tail 15 } }
# 留下临时目录供排查；如需清理：Remove-Item $tmp -Recurse -Force
Write-Host "临时目录：$tmp"
# 退出码带上判定（0=全过 / 1=有失败），免得末尾 taskkill 的非零码冒充失败。
# 以 & 调用本脚本时，这个 exit 只结束本脚本、不会打断打包主脚本（已实测验证）。
exit $(if($verdictText -eq 'PASS'){0}else{1})
