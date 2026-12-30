# 把交付文件夹打成「能发给同事」的分发压缩包。
# 铁律：正斜杠条目名 + UTF-8 entryNameEncoding，否则严格解压器（macOS/Linux unzip、部分压缩软件）会把
# 反斜杠条目拍平成坏文件、中文名也可能乱码。旧版 .NET 兼容路径分两遍：①CreateFromDirectory 无压缩快速装箱
# （.NET 内部走长路径、绕开 MAX_PATH）②读出来逐条把反斜杠改正斜杠 + Optimal 压缩重写。
param(
  [string]$Pkg = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')) 'owlagent终极版安装包\OwlAgent' -ErrorAction Stop),
  [string]$Zip = '',
  [string]$StartName = '启动 OwlAgent.cmd',
  # 脚本外壳判据的唯一真源在仓库 scripts\script-shell-gate.mjs（P15）——自检直接调它，不在这里另抄一份判据。
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  # 组件包（2026-11-24·三维动画组件单独成包）：包里只有 p\ 下原样拷来的第三方程序 + 我们写的安装壳。
  #   · 不带 Office 渲染运行时（它在完整包里），所以不查那一项；
  #   · p\ 之下的脚本壳全算第三方随带（渲染内核自带的 Python 标准库里有几份模板壳，不是我们写的、也没人去双击）。
  #   不带这个开关时，下面每一条判据与原来逐字相同。
  [switch]$ComponentOnly
)
$ErrorActionPreference = 'Stop'
# PowerShell 7 的 .NET 支持长路径和一次压缩。未安装时仍能走原生 5.1 兼容流程。
if ($PSVersionTable.PSVersion.Major -lt 7 -and (Get-Command pwsh.exe -ErrorAction SilentlyContinue)) {
  $opts = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$PSCommandPath,'-Pkg',$Pkg,'-StartName',$StartName,'-Repo',$Repo)
  if ($Zip) { $opts += @('-Zip',$Zip) }
  if ($ComponentOnly) { $opts += '-ComponentOnly' }
  & pwsh.exe @opts
  if ($LASTEXITCODE -ne 0) { throw "ZIP 打包失败，退出码 $LASTEXITCODE" }
  return
}
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

if(-not (Test-Path -LiteralPath $Pkg -PathType Container)){ throw "找不到要打包的文件夹：$Pkg" }
$baseName = Split-Path $Pkg -Leaf
if(-not $Zip){ $Zip = (Join-Path (Split-Path $Pkg -Parent) ($baseName + '.zip')) }

# 两种 PowerShell 都先验证同目录的临时包。方括号是文件名的一部分，不按通配符寻找或删除旧文件。
$root = (Resolve-Path -LiteralPath $Pkg).Path.TrimEnd('\')
$destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Zip)
if($destination.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)){ throw 'ZIP 不能放在源目录内' }
if([IO.Path]::GetExtension($destination) -ne '.zip'){ throw '分发压缩包须使用 .zip 文件名' }
function Assert-ZipTarget {
  if(Test-Path -LiteralPath $destination){
    $attr = [IO.File]::GetAttributes($destination)
    if($attr -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)){ throw "ZIP 目标是目录或链接：$destination" }
  }
}
Assert-ZipTarget
$pending = $destination + '.' + [guid]::NewGuid().ToString('N') + '.partial'
$tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("owlagent-pack-" + [guid]::NewGuid().ToString('N').Substring(0,8) + ".zip"))
$sw = [System.Diagnostics.Stopwatch]::StartNew()
Write-Host "打分发压缩包：$Pkg"
Write-Host "  -> $Zip"

if ($PSVersionTable.PSVersion.Major -ge 7) {
  # 一次流式写入，避免为每份交付物中转一份未压缩的 ZIP。
  $level = [IO.Compression.CompressionLevel]::Optimal
  if ([Enum]::IsDefined([IO.Compression.CompressionLevel], 'SmallestSize')) { $level = [IO.Compression.CompressionLevel]::SmallestSize }
  $fullArchive = Join-Path (Split-Path $root -Parent) (($baseName -replace '-upgrade$','') + '.zip')
  $packHelper = Join-Path $Repo 'scripts\pack-upgrade-zip.py'
  $enginePy = Join-Path $Repo 'scripts\engine-python.mjs' # 用哪个 Python 只由它定
  $reuse = $baseName.EndsWith('-upgrade') -and (Test-Path -LiteralPath $fullArchive -PathType Leaf) -and (Test-Path -LiteralPath $packHelper) -and (Test-Path -LiteralPath $enginePy)
  if ($reuse) { $reuse = ((& node $enginePy --run -I -B -c 'import sys; print(sys.version_info[:2] == (3,14))') -eq 'True') }
  if ($reuse) {
    & node $enginePy --run -I -B -X utf8 $packHelper $root $fullArchive $pending
    if ($LASTEXITCODE -ne 0) { throw '升级包与完整包不一致或压缩失败，请检查对应的文件' }
  } else {
    $archive = [IO.Compression.ZipFile]::Open($pending, [IO.Compression.ZipArchiveMode]::Create, [Text.Encoding]::UTF8)
    try {
      foreach ($path in [IO.Directory]::EnumerateFiles($root, '*', [IO.SearchOption]::AllDirectories)) {
        if ($path.EndsWith('.pyc') -and $path.Contains('\__pycache__\')) { continue }
        $name = $baseName + '/' + $path.Substring($root.Length+1).Replace('\','/')
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$path,$name,$level)
      }
    } finally { $archive.Dispose() }
  }
  $Zip = $pending
} else {
# Windows PowerShell 5.1 的兼容路径
[System.IO.Compression.ZipFile]::CreateFromDirectory($Pkg, $tmp, [System.IO.Compression.CompressionLevel]::NoCompression, $true, [System.Text.Encoding]::UTF8)

# ② 改正斜杠 + Optimal 压缩重写
$Zip = $pending
$inFs  = [System.IO.File]::OpenRead($tmp)
$inZip = New-Object System.IO.Compression.ZipArchive($inFs, [System.IO.Compression.ZipArchiveMode]::Read)
$outFs = [System.IO.File]::Open($Zip, [System.IO.FileMode]::CreateNew)
$outZip = New-Object System.IO.Compression.ZipArchive($outFs, [System.IO.Compression.ZipArchiveMode]::Create, $false, [System.Text.Encoding]::UTF8)
$n = 0
foreach($e in $inZip.Entries){
  $nm = $e.FullName -replace '\\','/'
  if($nm.EndsWith('/')){ continue }
  $ne = $outZip.CreateEntry($nm, [System.IO.Compression.CompressionLevel]::Optimal)
  $rs = $e.Open(); $ws = $ne.Open(); $rs.CopyTo($ws); $ws.Dispose(); $rs.Dispose()
  $n++
}
$outZip.Dispose(); $outFs.Dispose(); $inZip.Dispose(); $inFs.Dispose()
Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
}
$sw.Stop()

# ③ 自检（发现 #43·2026-09-10 重写）——量的是**打出来的 zip 里的字节**，不是文件夹：
#   旧自检只看一个主启动器，还把「带 BOM」算成渲染安全——可 BOM 进 .cmd 恰恰是 P15 判据 B2：
#   cmd.exe 会把那三个字节当成第一条命令的一部分（本机 936 码页实测：`'﻿@echo' 不是内部或外部命令`，echo 从此一直开着）。
#   HTTPS 启动器（BOM + chcp + 标签跳转，正是本仓真踩过的「双击静默闪退」组合）根本不在旧自检的视野里。
#   现在按仓库 scripts\script-shell-gate.mjs（P15）的判据查 zip 里**所有**脚本壳，任何一条红就删掉这个 zip 并中止：
#     · 自己写的壳（不在 node_modules / .venv / runtime / site-packages 之下的 .cmd/.bat/.ps1）：
#         交给仓库那道闸本身去判（A1 .ps1 带 BOM · A2 合法 UTF-8 · B1 .cmd 纯 ASCII · B2 .cmd 无 BOM ·
#         B3 切码页与标签/跳转不共存 · C 无杂散控制字节）——判据只有那一处真源，这里不另抄；
#         它的判据 D 问的是 git 属性，交付目录里没有 git，所以行尾这一条在这里按**盘上真字节**补查：必须 CRLF。
#         并且核对「闸报告扫到的份数 == 交给它的份数」：量具没量到的壳，绝不算过。
#     · 第三方随带的壳（node_modules 等之下，npm 生成的 .bin 垫片、依赖自带的安装脚本）不是我们写的、启动链也不调它们，
#         只按「真会让它当场出事」的那几条查：.cmd/.bat 不带 BOM、切码页与标签/跳转不共存、无杂散控制字节；
#         .ps1 合法 UTF-8、含非 ASCII 就必须带 BOM。纯 ASCII 的 .ps1 缺 BOM 在 5.1 下读出来一字不差，不算病。
#     · 根级 .vbs（wscript 按 ANSI 读、见 UTF-8 BOM 直接报「无效字符」）：纯 ASCII、无 BOM、无杂散控制字节。
#   同时守交付红线（发现 #8/#50 点名要 _pack-zip 加的那一半）：
#     · zip 里出现 <包名>/data/ 或 <包名>/payload/data/ 条目 ＝ 把运行数据（甚至用户数据）打进了交付物 → 中止；
#     · <包名>/payload/cert/ 出现任何条目、或 <包名>/cert/ 下出现证书/私钥类文件（.pem/.key/.crt/.pfx/.p12）→ 中止
#       （云端包的 cert\ 只该有那份「把SSL证书放这里.txt」占位说明）。
#     · 本地环境配置、令牌、账号模型及会话主数据也只按条目名拦截（环境示例模板允许），绝不读内容外发。
#   何时会红：主启动器不在包里；任一自己写的壳违 P15 或不是纯 CRLF；闸跑不起来 / 回报的份数对不上；
#            第三方壳命中上面那几条；.vbs 非纯 ASCII / 带 BOM；包里带了 data、证书私钥或本地主数据。
$z = [System.IO.Compression.ZipFile]::OpenRead($Zip)
$problems = New-Object System.Collections.Generic.List[string]
$cnt = 0; $cmd = $null
$ownShells = New-Object System.Collections.Generic.List[object]
$vendorShells = New-Object System.Collections.Generic.List[object]
$vbsShells = New-Object System.Collections.Generic.List[object]
$labelRx = [regex]'^[ \t]*:[A-Za-z_][A-Za-z0-9_.$-]*[ \t]*$'
$chcpRx  = [regex]'(?im)(^|[\s&(])chcp(\s|$)'
$gotoRx  = [regex]'(?im)(^|[\s&(])goto(\s|$)'
function Read-EntryBytes($entry){ $ms = New-Object System.IO.MemoryStream; $s = $entry.Open(); try { $s.CopyTo($ms) } finally { $s.Dispose() }; $b = $ms.ToArray(); $ms.Dispose(); return ,$b }
function Test-HasBom([byte[]]$b){ return ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) }
function Test-AllAscii([byte[]]$b){ foreach($x in $b){ if($x -ge 0x80){ return $false } }; return $true }
function Get-BadCtrlLine([byte[]]$b){ $line = 1; foreach($x in $b){ if($x -eq 0x0A){ $line++; continue }; if($x -eq 0x09 -or $x -eq 0x0D){ continue }; if($x -lt 0x20 -or $x -eq 0x7F){ return $line } }; return 0 }
function Test-ValidUtf8([byte[]]$b){ try { $null = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($b); return $true } catch { return $false } }
function Test-ChcpWithJump([byte[]]$b){
  $t = [Text.Encoding]::GetEncoding(28591).GetString($b)   # latin1：非法字节也不抛，与仓库那道闸同口径
  if(-not $chcpRx.IsMatch($t)){ return $false }
  foreach($l in ($t -split "`n")){ if($labelRx.IsMatch($l.TrimEnd("`r")) -or $gotoRx.IsMatch($l)){ return $true } }
  return $false
}
try {
  $cnt = $z.Entries.Count
  $startName = "$baseName/$StartName"
  $dataHits = 0; $dataFirst = ''; $certHits = 0; $certFirst = ''; $sensitiveHits = 0; $sensitiveFirst = ''
  # 只检查条目名，不读取内容；环境示例模板可发，真实配置、账号、模型与会话主数据绝不进分发包。
  $sensitiveEntry = '(?i)(^|/)(\.env(\.(?!example$|sample$|template$)[^/]+)?|[^/]*\.token|[^/]*\.vault-key|initial-admin-password\.txt|users\.json|models\.json|pending-delivery\.json|conversations\.json|messages\.json|sessions\.json)$'
  $entryMap = @{}
  $payloadPrefix = "$baseName/payload/"
  $payloadCount = 0
  foreach($e in $z.Entries){
    $fn = $e.FullName
    if ($entryMap.ContainsKey($fn) -or $fn.Contains('\')) { $problems.Add("ZIP 路径重复或无效 $fn") }
    $entryMap[$fn] = $e
    if($fn.StartsWith($payloadPrefix, [StringComparison]::OrdinalIgnoreCase)){ $payloadCount++ }
    if($fn -eq $startName){ $cmd = $e }
    if($fn.StartsWith("$baseName/data/") -or $fn.StartsWith("$baseName/payload/data/")){ $dataHits++; if(-not $dataFirst){ $dataFirst = $fn }; continue }
    if($fn.StartsWith("$baseName/payload/cert/") -or ($fn.StartsWith("$baseName/cert/") -and ($fn -match '\.(pem|key|crt|pfx|p12)$'))){ $certHits++; if(-not $certFirst){ $certFirst = $fn }; continue }
    if($fn -match '^[^/]+/(payload/)?(launch-port|last-exit)\.js$'){ $problems.Add("包里带了运行时留下的 ${fn}（启动页会照着它去连旧端口、显示旧的退出原因）。请从打包目录里删掉它再重打"); continue }
    if($fn -match $sensitiveEntry){ $sensitiveHits++; if(-not $sensitiveFirst){ $sensitiveFirst = $fn }; continue }
    if($fn -notmatch '\.(cmd|bat|ps1|vbs)$'){ continue }
    $rel = $fn.Substring($baseName.Length + 1)
    $segs = $rel.ToLowerInvariant().Split('/')
    $isVendor = ($segs -contains 'node_modules') -or ($segs -contains '.venv') -or ($segs -contains 'site-packages') -or ($segs[0] -eq 'runtime') -or ($segs.Length -ge 2 -and $segs[0] -eq 'payload' -and $segs[1] -eq 'runtime') -or ($ComponentOnly -and $segs[0] -eq 'p')
    $item = [pscustomobject]@{ Rel = $rel; Bytes = (Read-EntryBytes $e) }
    if($fn -match '\.vbs$'){ if(-not $isVendor){ $vbsShells.Add($item) } }
    elseif($isVendor){ $vendorShells.Add($item) }
    else { $ownShells.Add($item) }
  }
  if ($entryMap.ContainsKey("$baseName/payload-manifest.txt")) {
    $manifest = [Text.Encoding]::UTF8.GetString((Read-EntryBytes $entryMap["$baseName/payload-manifest.txt"]))
    $seen = @{}
    foreach ($line in ($manifest -split '\r?\n')) {
      if ($line -match '^size=(\d+)\t(.+)$') {
        $path = "$baseName/payload/" + $Matches[2]
        if ($seen.ContainsKey($path) -or !$entryMap.ContainsKey($path) -or ($entryMap[$path].Length -ne [long]$Matches[1])) {
          $problems.Add("ZIP 文件与升级清单不一致 $path")
        }
        $seen[$path]=$true
      }
    }
    if (!$seen.Count -or $seen.Count -ne $payloadCount) { $problems.Add('ZIP 升级文件总数与清单不一致') }
  }
  if (-not $ComponentOnly) {
    $prefix=if($entryMap.ContainsKey("$baseName/payload-manifest.txt")){"$baseName/payload/"}else{"$baseName/"}
    foreach ($rel in 'app/scripts/components-v2.json','app/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll','app/node_modules/sharp/package.json','app/本地多模态/engines/fonts/NotoSansSC-Light.ttf','app/本地多模态/engines/fonts/OFL.txt','runtime/node/msvcp140.dll','runtime/python/msvcp140.dll','app/本地多模态/engines/fonts/NotoSansSC-Regular.otf'){
      if(!$entryMap.ContainsKey($prefix + $rel)){ $problems.Add("缺少主包资源 $rel") }
    }
    foreach ($rel in 'app/apps/backend/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/DirectML.dll',
        'app/apps/backend/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/dxcompiler.dll',
        'app/apps/backend/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/dxil.dll',
        'app/tools/training-deck/node_modules/pdfjs-dist/package.json','app/tools/training-deck/node_modules/@napi-rs/canvas/package.json',
        'app/apps/backend/node_modules/sharp/package.json','app/tools/training-deck/node_modules/sharp/package.json',
        'app/本地多模态/engines/fonts/NotoSansSC-Bold.ttf','app/本地多模态/engines/fonts/NotoSansSC-Regular.ttf',
        'app/vendor/libreoffice/program/soffice.exe','app/vendor/poppler/Library/bin/pdfinfo.exe','app/本地多模态/engines/ffmpeg/ffmpeg.exe','app/engine/owlagent_engine/plugins/showcase_promo/fonts/NotoSansCJK-Regular.ttc'){
      if($entryMap.ContainsKey($prefix + $rel)){ $problems.Add("主包不应重复携带可选组件 $rel") }
    }
  }
} finally { $z.Dispose() }
if(-not $cmd){ $problems.Add("主启动器不在包里：$baseName/$StartName") }
if($dataHits){ $problems.Add("包里带了运行数据目录 data\：$dataHits 个条目（首个 $dataFirst）——交付物绝不许带 data，多半是有人在打包目录里双击启动过") }
if($certHits){ $problems.Add("包里带了证书/私钥：$certHits 个条目（首个 $certFirst）——升级包 payload 绝不许有 cert\，完整包 cert\ 只许有占位说明") }
if($sensitiveHits){ $problems.Add("包里带了本地配置、账号模型或会话主数据：$sensitiveHits 个条目（首个 $sensitiveFirst）——只按条目名拦截，不读取内容；示例环境模板可发，真实数据绝不进分发包") }

# 自己写的壳：盘上真字节必须纯 CRLF（仓库闸的判据 D 在这里的等价物）
foreach($s in $ownShells){
  $b = $s.Bytes; $lf = 0; $bare = 0
  for($i = 0; $i -lt $b.Length; $i++){ if($b[$i] -eq 0x0A){ $lf++; if($i -eq 0 -or $b[$i-1] -ne 0x0D){ $bare++ } } }
  if($bare -gt 0){ $problems.Add("$($s.Rel) 有 $bare 处裸 LF 行尾（共 $lf 行）——Windows 按行读的壳必须纯 CRLF") }
}
# 自己写的壳：交给仓库的 P15 闸判（唯一真源）
$gateScript = Join-Path $Repo 'scripts\script-shell-gate.mjs'
$gateRan = $false; $gateScanned = -1
if($ownShells.Count -gt 0){
  $nodeExe = @("$Pkg\runtime\node\node.exe", "$Pkg\payload\runtime\node\node.exe") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if(-not $nodeExe){ $gc = Get-Command node.exe -ErrorAction SilentlyContinue; if($gc){ $nodeExe = $gc.Source } }
  if(-not (Test-Path -LiteralPath $gateScript)){ $problems.Add("找不到仓库的壳编码闸：$gateScript——P15 判据的唯一真源读不到，这次自检不作数") }
  elseif(-not $nodeExe){ $problems.Add('找不到可用的 node（包内 runtime 与 PATH 都没有）——跑不了壳编码闸，这次自检不作数') }
  else {
    $gateRoot = Join-Path ([IO.Path]::GetTempPath()) ("owlagent-shellgate-" + [guid]::NewGuid().ToString('N').Substring(0,8))
    try {
      foreach($s in $ownShells){
        if($s.Rel -match '(^|/)\.\.(/|$)'){ $problems.Add("可疑条目名：$($s.Rel)"); continue }
        $dst = Join-Path $gateRoot ($s.Rel -replace '/', '\')
        New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
        [IO.File]::WriteAllBytes($dst, $s.Bytes)
      }
      # 让 git 在这个临时目录里「找不到仓库」：闸会如实退回盘上列举（它自己的设计），不会误读到别的仓库的属性
      $savedCeil = $env:GIT_CEILING_DIRECTORIES; $savedGitDir = $env:GIT_DIR; $savedWt = $env:GIT_WORK_TREE
      $env:GIT_CEILING_DIRECTORIES = (Split-Path $gateRoot -Parent); Remove-Item Env:\GIT_DIR -ErrorAction SilentlyContinue; Remove-Item Env:\GIT_WORK_TREE -ErrorAction SilentlyContinue
      # 闸的输出落在临时目录的兄弟文件里（不放进被扫的目录），按 UTF-8 读回——不走控制台代码页解码
      $gOut = $gateRoot + '.out'; $gErr = $gateRoot + '.err'; $gCode = $null
      try {
        $gp = Start-Process -FilePath $nodeExe -ArgumentList @(('"' + $gateScript + '"'), '--root', ('"' + $gateRoot + '"')) -PassThru -WindowStyle Hidden -RedirectStandardOutput $gOut -RedirectStandardError $gErr
        $null = $gp.Handle   # PS 5.1：不先取 Handle，退出后 ExitCode 可能读成空
        if(-not $gp.WaitForExit(120000)){ try { $gp.Kill() } catch {} }
        $gCode = $gp.ExitCode
      } finally {
        $env:GIT_CEILING_DIRECTORIES = $savedCeil; if($savedGitDir){ $env:GIT_DIR = $savedGitDir }; if($savedWt){ $env:GIT_WORK_TREE = $savedWt }
      }
      $gTxt = ''
      if(Test-Path -LiteralPath $gOut){ $gTxt += [IO.File]::ReadAllText($gOut, [Text.Encoding]::UTF8) }
      if(Test-Path -LiteralPath $gErr){ $gTxt += "`n" + [IO.File]::ReadAllText($gErr, [Text.Encoding]::UTF8) }
      Remove-Item -LiteralPath $gOut, $gErr -Force -ErrorAction SilentlyContinue
      $m = [regex]::Match($gTxt, '\.ps1\s+(\d+)\s*份.{0,8}?\.cmd/\.bat\s+(\d+)\s*份')
      if($m.Success){ $gateScanned = [int]$m.Groups[1].Value + [int]$m.Groups[2].Value; $gateRan = $true }
      $viol = @(($gTxt -split "`n") | Where-Object { $_ -match '\[script-shell\]\s*✖' } | ForEach-Object { $_.Trim() })
      foreach($v in $viol){ $problems.Add('P15：' + ($v -replace '^\[script-shell\]\s*✖\s*', '')) }
      if(-not $gateRan){ $problems.Add("壳编码闸没回报扫描份数（输出格式变了或没跑起来，exit=$gCode）——量具没说它量了什么，这次自检不作数：" + $gTxt.Trim()) }
      elseif($gateScanned -ne $ownShells.Count){ $problems.Add("壳编码闸只扫到 $gateScanned 份，交给它的是 $($ownShells.Count) 份——有壳没被量到，这次自检不作数") }
      elseif($gCode -ne 0 -and $viol.Count -eq 0){ $problems.Add("壳编码闸以 $gCode 退出却没列出违例：" + $gTxt.Trim()) }
    } finally {
      if(Test-Path -LiteralPath $gateRoot){ Remove-Item -LiteralPath $gateRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
  }
}
# 第三方随带的壳：只查「真会当场出事」的那几条（理由见上）
foreach($s in $vendorShells){
  $b = $s.Bytes
  $ctrl = Get-BadCtrlLine $b
  if($ctrl){ $problems.Add("$($s.Rel):$ctrl 混进控制字节（第三方壳）") }
  if($s.Rel -match '\.ps1$'){
    if(-not (Test-ValidUtf8 $b)){ $problems.Add("$($s.Rel) 不是合法 UTF-8（第三方 .ps1）") }
    elseif(-not (Test-AllAscii $b) -and -not (Test-HasBom $b)){ $problems.Add("$($s.Rel) 含非 ASCII 却没有 BOM——Windows PowerShell 5.1 会按本机码页把它读成乱码（第三方 .ps1）") }
  } else {
    if(Test-HasBom $b){ $problems.Add("$($s.Rel) 带 UTF-8 BOM——cmd.exe 会把它当成第一条命令的一部分（第三方 .cmd）") }
    if(Test-ChcpWithJump $b){
      # 那个静默闪退要「切到 65001 之后文件里有多字节字符」才发作（cmd 按字节偏移读、多字节把偏移算错）；纯 ASCII 的不会。
      #   组件包里渲染内核自带的 Python 标准库模板壳（venv 的 activate.bat）就是纯 ASCII 的这种——原样拷来不许改，也没人双击它：
      #   只在组件包、且整份纯 ASCII 时放行并点名；其余情形照旧判红。
      if($ComponentOnly -and (Test-AllAscii $b)){ Write-Host ("  [提示] $($s.Rel) 有切码页与标签/跳转，但整份纯 ASCII（第三方模板壳·原样随带），不构成闪退组合") -ForegroundColor DarkGray }
      else { $problems.Add("$($s.Rel) 同时有切码页与标签/跳转——双击静默闪退的组合（第三方 .cmd）") }
    }
  }
}
foreach($s in $vbsShells){
  $b = $s.Bytes
  if(Test-HasBom $b){ $problems.Add("$($s.Rel) 带 UTF-8 BOM——wscript 会在第 1 行报无效字符") }
  elseif(-not (Test-AllAscii $b)){ $problems.Add("$($s.Rel) 含非 ASCII——wscript 按本机 ANSI 码页读，换台机器就是另一个字") }
  $ctrl = Get-BadCtrlLine $b; if($ctrl){ $problems.Add("$($s.Rel):$ctrl 混进控制字节") }
}

$mb = [math]::Round((Get-Item -LiteralPath $Zip).Length/1MB)
Write-Host ("分发压缩包完成：{0:N0} MB · {1} 条目 · 启动器找到={2} · 自写壳 {3} 份（P15 闸扫到 {4} 份）· 第三方壳 {5} 份 · vbs {6} 份 · 用时 {7:N0} 秒" -f $mb, $cnt, ($cmd -ne $null), $ownShells.Count, $(if($gateRan){ $gateScanned } else { '—' }), $vendorShells.Count, $vbsShells.Count, $sw.Elapsed.TotalSeconds)
if($problems.Count -gt 0){
  foreach($p in $problems){ Write-Host ("  [FAIL] " + $p) -ForegroundColor Red }
  # 没过自检的 zip 绝不留在交付位置——免得被当成新包上传（发现 #52 那类「旧/坏 zip 被当新包」）
  Remove-Item -LiteralPath $Zip -Force -ErrorAction SilentlyContinue
  throw ("分发压缩包自检不过（" + $problems.Count + " 处，见上），已删掉这次打出来的 zip，不可发。")
}
try {
  Assert-ZipTarget
  if([IO.File]::Exists($destination)){
    [IO.File]::Replace($pending, $destination, [System.Management.Automation.Language.NullString]::Value)
  } else { [IO.File]::Move($pending, $destination) }
} catch {
  Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
  throw
}
Write-Host ("  [OK]   脚本外壳按 P15 全部合规（自写壳 " + $ownShells.Count + " 份全部经仓库闸判定·纯 CRLF；第三方壳 " + $vendorShells.Count + " 份无致命形态；vbs " + $vbsShells.Count + " 份纯 ASCII）；包里没有 data / 证书私钥 / 本地配置与账号会话主数据")
