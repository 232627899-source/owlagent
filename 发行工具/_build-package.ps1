# OwlAgent · 一键打包脚本（新版 / OwlAgent）
# 用法： powershell -NoProfile -ExecutionPolicy Bypass -File _build-package.ps1 [-Out <目录>] [-Repo <仓库>] [-RuntimeSource <运行时目录>] [-FreshDeps] [-AllowStaleDeps] [-SkipVerify] [-WithReferenceMedia]
# 产物： <Out>\OwlAgent\  —— 随包 node+python、引擎、后端 dist+生产依赖、前端 dist、嵌入模型、字幕字体、监督器运行闭包、启动器。
# 铁律： 全程不夹带任何密钥/凭据/用户数据（同事装上后自己在界面配 API key）；末尾自动跑「干净环境验证」。
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$Out  = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')) 'owlagent终极版安装包' -ErrorAction Stop),
  [string]$RuntimeSource = '',
  [string]$OfficeRuntimeSource = '',
  [switch]$FreshDeps,
  [switch]$AllowStaleDeps,   # 生产依赖需要重装却装不成（多半是离线）时，才允许沿用旧缓存出包——必须显式点头（审查第 10/53 条）
  [switch]$SkipVerify,
  [switch]$SeparateUpgrade,
  [switch]$WithReferenceMedia
)
$ErrorActionPreference = 'Stop'
# 工具链目录（_prod 缓存、_stop-template.ps1、验证 / 装箱 / 升级包脚本都在这里）：按本脚本所在位置取，不写死。
#   审查第 56 条：旧写法第 5 步去 "$Out\_stop-template.ps1" 读模板，传 -Out 到别处时前 4 步做完、第 5 步当场中止。
$BASE = $PSScriptRoot
if(-not $OfficeRuntimeSource){ $OfficeRuntimeSource = Join-Path $BASE '_office-runtime' }
$PKG  = Join-Path $Out 'OwlAgent'
# 默认输出只重建发布副本。试跑过的目录可能包含账号、证书或升级备份，不能自动挪走。
if(-not $PSBoundParameters.ContainsKey('Out')){
  foreach($target in @($Out, $PKG, "$PKG\app", "$PKG\runtime", "$Out\OwlAgent.zip", "$Out\_verify-result.txt")){
    if((Test-Path -LiteralPath $target) -and ((Get-Item -LiteralPath $target -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){
      throw "默认发布路径包含链接，请用 -Out 指定独立目录：$target"
    }
  }
  foreach($marker in 'data','cert','_upgrade-prev','launch-port.js','last-exit.js'){
    if(Test-Path -LiteralPath (Join-Path $PKG $marker)){
      throw "默认发布目录存在运行痕迹，请用 -Out 指定独立目录：$PKG"
    }
  }
}
if(-not $PSBoundParameters.ContainsKey('RuntimeSource')){
  $desktop = [Environment]::GetFolderPath('DesktopDirectory','DoNotVerify')
  $releaseRoot = if($desktop){ Join-Path $desktop 'owlagent终极版安装包' } else { $BASE }
  $RuntimeSource = Join-Path $releaseRoot 'OwlAgent\runtime'
}

function Step($m){ Write-Host "`n==== $m ====" -ForegroundColor Cyan }
function Native([scriptblock]$sb){ $ErrorActionPreference='Continue'; & $sb; $code=$LASTEXITCODE; $ErrorActionPreference='Stop'; if($code -ne $null -and $code -ne 0){ throw "命令失败 (exit=$code)" } }
function WriteCmd($path,$text){ $t=($text -replace "`r`n","`n") -replace "`n","`r`n"; [IO.File]::WriteAllText($path,$t,(New-Object Text.UTF8Encoding $true)) }
function WriteAscii($path,$text){ $t=($text -replace "`r`n","`n") -replace "`n","`r`n"; [IO.File]::WriteAllText($path,$t,(New-Object Text.ASCIIEncoding)) }
function RC($src,$dst,[string[]]$extra){ $a=@($src,$dst,'/E','/MT:6','/XJ','/NP','/NFL','/NDL','/NJH','/NJS','/R:1','/W:1'); if($extra){ $a+=$extra }; $ErrorActionPreference='Continue'; & robocopy @a | Out-Null; $code=$LASTEXITCODE; $ErrorActionPreference='Stop'; if($code -ge 8){ throw "robocopy 失败 ($src -> $dst, exit=$code)" } }
function FullPath([string]$p){ $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p).TrimEnd('\') }

# —— 随包运行时脚本的「本地 import 闭包」（审查第 1/12/33/47 条）——
#   scripts/supervisor.mjs 从 2026-09-05 起静态 import 了同目录的 supervisor-policy.mjs / supervisor-forensics.mjs，
#   旧写法只拷 supervisor.mjs 一个文件：ESM 在链接阶段缺模块就直接退出、一行都不执行——双击后后端永远起不来，
#   升级包还会把老同事能用的安装镜像成坏的。这里从入口文件出发，递归解析
#   import/export … from '<相对路径>'、import '<相对路径>'、import('<相对路径>')、require('<相对路径>')，
#   求出整个闭包一起拷，以后再加依赖也不会漏。
#   只认 ./ 或 ../ 开头的相对说明符（node: 内置与裸包名不归随包脚本管）；先剥掉整行注释，免得注释里提到的旧名字被当成依赖；
#   依赖若越出入口目录（../ 指到外面），当场中止并说清——那种布局要人确认包里对应位置也有文件，绝不静默漏拷。
function Get-LocalImportClosure([string]$Dir, [string[]]$Entries){
  $rootDir = (FullPath $Dir)
  $seen    = New-Object 'System.Collections.Generic.List[string]'
  $missing = New-Object 'System.Collections.Generic.List[string]'
  $queue   = New-Object 'System.Collections.Generic.Queue[string]'
  foreach($e in $Entries){ $queue.Enqueue(($e -replace '/', '\')) }
  $re = [regex]'(?:\bfrom|\bimport|\brequire)\s*\(?\s*[''"`](\.{1,2}/[^''"`$\r\n]+)[''"`]'
  while($queue.Count -gt 0){
    $rel = $queue.Dequeue()
    if($seen.Contains($rel) -or $missing.Contains($rel)){ continue }
    $full = Join-Path $rootDir $rel
    if(-not (Test-Path -LiteralPath $full -PathType Leaf)){ $missing.Add($rel); continue }
    $seen.Add($rel)
    if($rel -notmatch '\.(mjs|cjs|js)$'){ continue }   # .ps1 之类不是 JS，不解析 import
    $text = [IO.File]::ReadAllText($full, [Text.Encoding]::UTF8)
    $text = [regex]::Replace($text, '(?m)^[ \t]*//.*$', '')   # 只剥整行注释（行内 // 可能是 URL，不碰）
    foreach($m in $re.Matches($text)){
      $spec = $m.Groups[1].Value
      $target = [IO.Path]::GetFullPath((Join-Path (Split-Path $full -Parent) ($spec -replace '/', '\')))
      if(-not $target.StartsWith($rootDir + '\', [StringComparison]::OrdinalIgnoreCase)){
        throw "随包脚本 $rel 引用了入口目录之外的文件（$spec）——包里对应位置未必有它，已中止打包，请人工确认随包布局"
      }
      $queue.Enqueue($target.Substring($rootDir.Length + 1))
    }
  }
  return [pscustomobject]@{ Files = @($seen); Missing = @($missing) }
}

# —— 生产依赖缓存的「依赖指纹」（审查第 10/53 条）：后端 package.json + 仓库根 package-lock.json 的哈希。
#   旧写法只看 _prod\node_modules 在不在就复用——仓库 08-30 补声明的 iconv-lite 从没进缓存清单，
#   包里 lark / undici 也停在 6 月的版本（1.67 / 8.5），和开发、测试跑的（1.73 / 8.10）对不上。
#   指纹前缀带派生逻辑的版本号：以后改了派生方式，旧缓存自动作废。
function Get-DepsFingerprint([string]$RepoDir){
  $h = foreach($f in @((Join-Path $RepoDir 'apps\backend\package.json'), (Join-Path $RepoDir 'package-lock.json'))){
    if(Test-Path -LiteralPath $f){ (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash } else { 'missing' }
  }
  return ('deps-v1|' + ($h -join '|'))
}

# —— 从仓库根锁文件派生「只含后端生产依赖闭包」的独立 package.json + package-lock.json（审查第 10/53 条）——
#   仓库是 npm 工作区：根锁里钉着开发与测试真正跑的版本。拿它派生出后端一家的独立锁、再 npm ci，
#   包里的每个依赖就和测过的逐版本一致（不再按 package.json 的 ^ 范围临时解析出别的版本）。
#   派生遇到任何看不懂的形态（锁过期、工作区链接、位置冲突……）就报错退出，由调用方回落到旧的 npm install 并大声提示。
#   派生脚本在仓库 scripts\derive-prod-lock.mjs，macOS / Linux 打包也用它（同一逻辑只留一处）。

Step "1/8 从仓库构建前端 + 后端 dist"
Push-Location $Repo
try {
  # 仓库可能放在另一个 npm 工作区下。每一步都指定实际项目，防止外层锁文件或脚本介入。
  foreach($app in 'frontend','backend'){
    $path = Join-Path $Repo ('apps\' + $app)
    Native { npm --prefix $path --workspaces=false run build }
  }
} finally { Pop-Location }
if(-not (Test-Path "$Repo\apps\backend\dist\index.js")){ throw "后端 dist 没构建出来" }
if(-not (Test-Path "$Repo\apps\frontend\dist\index.html")){ throw "前端 dist 没构建出来" }

Step "2/8 准备后端生产依赖（仅 dependencies，绝不含 dev / 绝不下 Chromium；版本按仓库根锁对齐）"
$prod = Join-Path $BASE '_prod'
$fpFile = Join-Path $prod '.deps-fingerprint'
$fp = Get-DepsFingerprint $Repo
$oldFp = if(Test-Path -LiteralPath $fpFile){ ([IO.File]::ReadAllText($fpFile)).Trim() } else { '' }
$haveCache = Test-Path "$prod\node_modules"
$why = if($FreshDeps){ '按 -FreshDeps 强制重装' } elseif(-not $haveCache){ '缓存不存在' } elseif(-not $oldFp){ '缓存是旧版打包脚本生成的（没有依赖指纹，不知道对应哪版依赖声明）' } elseif($oldFp -ne $fp){ '仓库的依赖声明 / 锁文件变了（或上次没能按锁对齐）' } else { '' }
if($why){
  Write-Host "重装生产依赖：$why"
  # 装进旁边的临时目录，装成了才替换旧缓存——中途失败时旧缓存原样还在，绝不留半套。
  $stage = "$prod.__new"
  if(Test-Path $stage){ Remove-Item $stage -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
  $depMode = 'lock'
  try {
    Native { node "$Repo\scripts\derive-prod-lock.mjs" "$Repo\package-lock.json" "$Repo\apps\backend\package.json" $stage }
  } catch {
    $depMode = 'fallback'
    Write-Host "★ 没能从仓库根锁派生后端独立锁（见上方报错）——回落到按 package.json 范围安装：能装齐，但版本可能与开发/测试跑的不完全一致。" -ForegroundColor Yellow
  }
  $installErr = ''
  Push-Location $stage
  try {
    if($depMode -eq 'lock'){
      Native { npm --prefix $stage --workspaces=false ci --omit=dev --no-audit --no-fund --prefer-offline }
    } else {
      # 回落：派生半途留下的锁 / 版本表一律清掉，按仓库 package.json 的范围装（与旧写法同一条路）
      Remove-Item "$stage\package-lock.json","$stage\.lock-pins.json" -Force -ErrorAction SilentlyContinue
      Copy-Item "$Repo\apps\backend\package.json" "$stage\package.json" -Force
      Native { npm --prefix $stage --workspaces=false install --omit=dev --no-audit --no-fund --prefer-offline }
    }
  } catch { $installErr = $_.Exception.Message } finally { Pop-Location }
  if(-not $installErr){
    # 回读核对：package.json 里声明的每个生产依赖都真装上了；按锁安装时版本还必须与仓库锁逐个一致。
    $bpj = Get-Content "$Repo\apps\backend\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $pins = $null
    if($depMode -eq 'lock' -and (Test-Path "$stage\.lock-pins.json")){ $pins = Get-Content "$stage\.lock-pins.json" -Raw -Encoding UTF8 | ConvertFrom-Json }
    $bad = @()
    foreach($d in $bpj.dependencies.PSObject.Properties){
      $dn = $d.Name
      $dpj = Join-Path $stage ('node_modules\' + ($dn -replace '/', '\') + '\package.json')
      if(-not (Test-Path -LiteralPath $dpj)){ $bad += "$dn（没装上）"; continue }
      $dv = (Get-Content -LiteralPath $dpj -Raw -Encoding UTF8 | ConvertFrom-Json).version
      if($pins -and $pins.$dn -and ($dv -ne $pins.$dn)){ $bad += "$dn（装上 $dv ≠ 仓库锁 $($pins.$dn)）" }
      else { Write-Host ("  生产依赖 {0} = {1}" -f $dn, $dv) }
    }
    if($bad.Count){ $installErr = "回读核对不过：" + ($bad -join '；') }
  }
  if(-not $installErr){
    $mark = if($depMode -eq 'lock'){ $fp } else { "$fp|fallback" }   # 回落装的缓存下次会再试一次按锁对齐
    [IO.File]::WriteAllText("$stage\.deps-fingerprint", $mark, (New-Object Text.UTF8Encoding $false))
    if(Test-Path $prod){ Remove-Item $prod -Recurse -Force }
    Rename-Item -LiteralPath $stage -NewName (Split-Path $prod -Leaf)
    Write-Host ("生产依赖已就绪（{0}）" -f $(if($depMode -eq 'lock'){ '按仓库根锁 npm ci，版本与开发/测试一致' } else { '按 package.json 范围安装' }))
  } elseif($AllowStaleDeps -and $haveCache){
    Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "★★ 生产依赖重装失败（$installErr）——按 -AllowStaleDeps 沿用旧缓存出包：包里的依赖可能落后于仓库，发之前务必心里有数。" -ForegroundColor Red
  } else {
    Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
    throw "生产依赖重装失败（$installErr）。旧缓存原样保留在 $prod；确需沿用旧缓存（例如离线）出包，重跑时加 -AllowStaleDeps。"
  }
} else { Write-Host "复用生产依赖缓存 _prod（依赖指纹与仓库一致：apps/backend/package.json 与根 package-lock.json 都没变；要强制重装传 -FreshDeps）" }

Step "3/8 组装 app/（后端 dist + 生产依赖 + 嵌入模型 + 引擎 + 前端 dist）"
# 包文件夹根只收程序（审查第 8/50 条）：旧写法只删 $PKG\app，data\ 从来不清，而 _pack-zip 是整夹装箱——
#   只要有人在输出目录里双击试跑过，data\app 下的账号、令牌、模型 API Key、对话记录就会原样进 OwlAgent.zip。
#   现在：包根除了 app（下面整个重建）、runtime（第 4 步复用）和第 5 步会重写的几个程序文件，其余一律**移出包外**
#   （移到输出目录下带时间戳的「_移出包外的运行数据」里，一个不删——绝不丢数据，只是绝不进包）。
$pkgRootKeep = @('app', 'runtime', '启动 OwlAgent.cmd', '停止 OwlAgent.cmd', 'run-backend-hidden.vbs', '_stop.ps1', 'starting.html', '使用说明.txt')
if(Test-Path -LiteralPath $PKG){
  $strays = @(Get-ChildItem -LiteralPath $PKG -Force | Where-Object { $pkgRootKeep -notcontains $_.Name })
  if($strays.Count){
    $quarantine = Join-Path $Out ('_移出包外的运行数据\' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force -Path $quarantine | Out-Null
    foreach($s in $strays){
      try { Move-Item -LiteralPath $s.FullName -Destination (Join-Path $quarantine $s.Name) -Force }
      catch { throw "包文件夹里的「$($s.Name)」移不出去（$($_.Exception.Message)）——多半是在输出目录里试跑的 OwlAgent 还开着，请先双击包里的「停止 OwlAgent.cmd」再重打。" }
    }
    Write-Host ("包文件夹里有不属于程序的东西（多半是在输出目录里试跑留下的），已整体移出包外、一个不删：" + (($strays | ForEach-Object { $_.Name }) -join '、') + " → $quarantine") -ForegroundColor Yellow
  }
}
if(Test-Path "$PKG\app"){ Remove-Item "$PKG\app" -Recurse -Force }
$be = "$PKG\app\apps\backend"
New-Item -ItemType Directory -Force -Path $be | Out-Null
# Keep license notices inside app/ so both full installs and upgrades include them.
$packageNotices = @(
  'LICENSE', 'THIRD_PARTY_ASSETS.md',
  'notices\node-v24.24.0-LICENSE.txt',
  'notices\Dependency-sources.md',
  'notices\Frontend-licenses.txt',
  'notices\ONNX-Runtime-LICENSE.txt',
  'notices\GPL-3.0.txt',
  'notices\LGPL-3.0.txt',
  'notices\LGPL-2.1.txt',
  'notices\MPL-1.1.txt',
  'notices\MPL-2.0.txt',
  'notices\sharp-libvips-NOTICES.md'
)
foreach ($notice in $packageNotices) {
  $sourceNotice = Join-Path $Repo $notice
  $targetNotice = Join-Path "$PKG\app" $notice
  if(!(Test-Path -LiteralPath $sourceNotice -PathType Leaf)) { throw "Missing license notice $notice" }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $targetNotice) | Out-Null
  Copy-Item -LiteralPath $sourceNotice -Destination $targetNotice -Force
}
RC "$Repo\apps\backend\dist" "$be\dist" @('/XF','*.map')   # 不带后端 sourcemap（.js.map）：纯调试用、运行时不加载、属开发痕迹，生产包不夹带
# Keep the developer's source maps in dist. The packaged JS must not point to omitted files.
$plainUtf8 = New-Object Text.UTF8Encoding $false
Get-ChildItem -LiteralPath "$be\dist" -Filter '*.js' -File -Recurse | ForEach-Object {
  $js = [IO.File]::ReadAllText($_.FullName)
  $tag = '//# sourceMappingURL=' + $_.Name + '.map'
  if ($js.TrimEnd().EndsWith($tag, [StringComparison]::Ordinal)) {
    $i = $js.LastIndexOf($tag, [StringComparison]::Ordinal)
    if ($i -gt 0 -and $js[$i-1] -eq [char]10) {
      [IO.File]::WriteAllText($_.FullName, $js.Substring(0,$i), $plainUtf8)
    }
  }
}
Copy-Item "$Repo\apps\backend\package.json" "$be\package.json" -Force
# 发布目标仅为 Windows x64。用源目录绝对路径筛掉其他架构，运行时仍保留原生推理和图像库。
$ortSource = "$prod\node_modules\onnxruntime-node\bin\napi-v6"
if (!(Test-Path -LiteralPath "$ortSource\win32\x64\onnxruntime_binding.node" -PathType Leaf)) {
  throw "生产依赖缺少 Windows x64 推理库"
}
$excludeDev = @('/XF','*.js.map','*.cjs.map','*.mjs.map','*.d.ts','*.d.mts','*.d.cts','*.d.ts.map')
. (Join-Path $Repo 'scripts\offline-components.ps1')
if(Test-Path "$Repo\apps\backend\models"){ RC "$Repo\apps\backend\models" "$be\models" }
# 出厂种子资产（8 个品牌角色的人设/记忆/知识库/技能·2026-08-31 用户查漏「8 个品牌角色打包进去了吗」抓到此前漏拷）：
#   seeder 运行时按 dist/seed/../../seed 解析到本目录；缺它＝播种静默跳过、新装永远没有 8 角色。_source/ 是生成种子的开发脚本，不打。
RC "$Repo\apps\backend\seed" "$be\seed" @('/XD','_source')
RC "$Repo\apps\frontend\dist" "$PKG\app\apps\frontend\dist"
# 内置《通用培训课件生成程序》（2026-10-22 用户：PPT 格式的所有默认设置以它为准）——
#   源码随仓库、依赖打包时现装（node_modules 不进 git）；PPT 格式页签启用时引擎就调它出稿，缺了会回落旧渲染器。
#   示例/模板输出这类东西不打：示例里带图片和成品，属演示素材、占体积。
$deckSrc = "$Repo\tools\training-deck"
if(Test-Path "$deckSrc\generate.js"){
  if(-not (Test-Path "$deckSrc\node_modules\pptxgenjs")){
    throw "内置课件生成程序缺依赖（$deckSrc\node_modules\pptxgenjs 不在）。先在 $deckSrc 里跑一次 npm install（或 npm ci），再重打。"
  }
  # 只看在不在不够：锁升了版本而这台机器没重装，旧依赖会悄悄打进包里。逐个和锁对版本，不一致就停。
  Native { node "$Repo\scripts\check-deck-deps.mjs" $deckSrc }
  Copy-OwlNodeLibraries -ProdRoot $prod -Deck $deckSrc -Pkg $PKG -ExcludeDev $excludeDev
} else { throw "找不到内置课件生成程序：$deckSrc\generate.js" }
# 引擎：开发物一律不进包（审查第 5/54 条补 .venv / .ruff_cache / unittest_json_runner.py）——
#   当时 engine\.venv 和随包的 Python 版本不同，开发环境曾被整个拷进四个交付物。
#   每包多 53MB / 3403 个文件，还带着开发机的用户名路径；.ruff_cache 是代码检查缓存；unittest_json_runner.py 是测试跑批器。
$engineCopyArgs = @('/XD','__pycache__','.pytest_cache','.venv','.ruff_cache','_archive_test_out','tests',"$Repo\engine\owlagent_engine.egg-info",'/XF','*.pyc','unittest_json_runner.py','_vtest.pptx','_vtest.py','_anthropic_effort_test.py','_anthropic_msg_test.py','_autodeliver_test.py','_gateway_test.py','_offline_export_fresh.py','_persona_test.py','_rc*.py','_rc*.pptx','_rc*.pdf','_w*.png')
# Official reference media is optional and stays available through an explicit package switch.
$engineCopyArgs += @('/XD', "$Repo\engine\owlagent_engine\plugins\showcase_promo\fonts")
if(-not $WithReferenceMedia){ $engineCopyArgs += @('/XD', "$Repo\engine\owlagent_engine\plugins\showcase_promo\references") }
RC "$Repo\engine" "$PKG\app\engine" $engineCopyArgs
if(Test-Path -LiteralPath "$PKG\app\engine\owlagent_engine\plugins\showcase_promo\fonts\NotoSansCJK-Regular.ttc"){ throw "可选字体误入主包" }
if(-not $WithReferenceMedia){
  # Robocopy's /XD matching is version-sensitive for absolute paths. Remove the
  # optional reference tree after the copy and verify the target stays inside
  # this package before touching it.
  $referenceTarget = FullPath (Join-Path $PKG 'app\engine\owlagent_engine\plugins\showcase_promo\references')
  $packageRoot = FullPath $PKG
  if(-not $referenceTarget.StartsWith($packageRoot + '\', [StringComparison]::OrdinalIgnoreCase)){
    throw "参考媒体目标越出安装包目录，拒绝删除：$referenceTarget"
  }
  if(Test-Path -LiteralPath $referenceTarget){ Remove-Item -LiteralPath $referenceTarget -Recurse -Force }
}
# 启动 splash 页（用户 2026-08-09「先让用户立刻看到页面再加载」）：双击即开的本地静态页，自己轮询后端、好了自动跳进系统。
#   包内启动器（第 5 步）只打纯 ASCII 的英文提示，给同事看的中文说明都在这一页里。
Copy-Item "$Repo\starting.html" "$PKG\starting.html" -Force
# 仓库里的 txt 是 LF，旧版记事本会挤成一行，所以经 WriteCmd 转成 CRLF 带 BOM。
WriteCmd "$PKG\使用说明.txt" ([IO.File]::ReadAllText((Join-Path $BASE 'windows\使用说明.txt'), [Text.Encoding]::UTF8))

Step "4/8 放运行时（随包 node + python）"
$pkgRt = Join-Path $PKG 'runtime'
# 清理旧发布目录后，默认运行时取最近一次通过验证的桌面包。显式来源始终优先。
if (!$PSBoundParameters.ContainsKey('RuntimeSource') -and
    (!(Test-Path -LiteralPath "$RuntimeSource\node\node.exe") -or !(Test-Path -LiteralPath "$RuntimeSource\python\python.exe"))) {
  # 兼容工具旁的历史缓存，也查重定向后的桌面发布目录。
  $roots = @($BASE, $releaseRoot) | Select-Object -Unique | Where-Object { Test-Path -LiteralPath $_ -PathType Container }
  $latest = Get-ChildItem -LiteralPath $roots -Directory -Filter '_optimized-*' |
    Where-Object { (Test-Path -LiteralPath "$($_.FullName)\OwlAgent\runtime\node\node.exe") -and
      (Test-Path -LiteralPath "$($_.FullName)\OwlAgent\runtime\python\python.exe") -and
      (Test-Path -LiteralPath "$($_.FullName)\_verify-result.txt") -and
      ([IO.File]::ReadAllText("$($_.FullName)\_verify-result.txt").Trim() -eq 'PASS') } |
    Sort-Object Name -Descending | Select-Object -First 1
  if ($latest) { $RuntimeSource = Join-Path $latest.FullName 'OwlAgent\runtime' }
}
$srcRtOk = (Test-Path -LiteralPath "$RuntimeSource\node\node.exe") -and (Test-Path -LiteralPath "$RuntimeSource\python\python.exe")
$sameRt = ((FullPath $RuntimeSource) -ieq (FullPath $pkgRt))
if($PSBoundParameters.ContainsKey('RuntimeSource') -and -not $sameRt){
  # 审查第 56 条：显式传了 -RuntimeSource，旧写法却因包里已有 runtime 把参数整条忽略（重打时 runtime 总是在）。
  #   现在「指定了就真换」：先校验来源完整，再拷到旁边的临时目录，拷成了才替换——中途失败旧运行时原样还在。
  if(-not $srcRtOk){ throw "指定的运行时来源不完整（$RuntimeSource 下缺 node\node.exe 或 python\python.exe），包里现有运行时未动。" }
  $rtStage = "$pkgRt.__new"
  if(Test-Path $rtStage){ Remove-Item $rtStage -Recurse -Force }
  Copy-OwlRuntime $RuntimeSource $rtStage
  if(Test-Path $pkgRt){ Remove-Item $pkgRt -Recurse -Force }
  Rename-Item -LiteralPath $rtStage -NewName 'runtime'
  Write-Host "已按 -RuntimeSource 换上运行时：$RuntimeSource"
} elseif(-not ((Test-Path "$pkgRt\node\node.exe") -and (Test-Path "$pkgRt\python\python.exe"))){
  if($srcRtOk -and -not $sameRt){
    Copy-OwlRuntime $RuntimeSource $pkgRt
  } else { throw "找不到现成运行时（$RuntimeSource）。首次构建需先备好 runtime\node\node.exe 与 runtime\python（嵌入版 + 三方库；含 pdfminer.six·不含 PyMuPDF——AGPL 组件按需下载不随包），见备忘 package_new_version.md。" }
}
# 随包 python 必须能 import owlagent_engine：._pth 显式带上引擎目录（嵌入版会忽略 cwd/PYTHONPATH）。
#   版本号不写死（2026-09-24 随包 Python 3.11.9 → 3.14.7）：按运行时里那个 python3xx.dll 认出版本，._pth / 标准库压缩包跟着它的名字走；
#   同目录别的版本留下的 ._pth 一并清掉（嵌入版只认和自己 dll 同名的那一份，旧的留着只会误导人）。
$pyDll = @(Get-ChildItem -LiteralPath "$PKG\runtime\python" -Filter 'python3*.dll' | Where-Object { $_.Name -match '^python3\d{2,}\.dll$' })
if($pyDll.Count -ne 1){ throw "随包 python 认不出版本：runtime\python 里 python3xx.dll 应恰好一个，实有 $($pyDll.Count) 个" }
$pyTag = $pyDll[0].BaseName
Get-ChildItem -LiteralPath "$PKG\runtime\python" -Filter 'python3*._pth' | Where-Object { $_.Name -ne "$pyTag._pth" } | Remove-Item -Force
WriteAscii "$PKG\runtime\python\$pyTag._pth" "$pyTag.zip`n.`nLib\site-packages`n..\..\app\engine`nimport site`n"

Step "4.25/8 核对可选渲染组件来源并按锁安装文档 Python 库"
$officeRequired = @(
  'manifest.json',
  'python-requirements.txt',
  'libreoffice\program\soffice.exe',
  'poppler\Library\bin\pdfinfo.exe',
  'poppler\Library\bin\pdftotext.exe',
  'poppler\Library\bin\pdftoppm.exe'
)
$missingOffice = @($officeRequired | Where-Object { -not (Test-Path -LiteralPath (Join-Path $OfficeRuntimeSource $_) -PathType Leaf) })
if($missingOffice.Count){ throw "Office 运行时缺件：$($missingOffice -join '、')。先运行 scripts/prepare-office-runtime.mjs 准备完整运行时。" }
$officeManifest = Get-Content -LiteralPath "$OfficeRuntimeSource\manifest.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$sourceVersions = Get-Content -LiteralPath "$Repo\scripts\office-runtime-sources.json" -Raw -Encoding UTF8 | ConvertFrom-Json
if($officeManifest.format -ne 'owlagent-office-runtime-v1'){ throw "Office 运行时清单格式不对" }
if($officeManifest.libreoffice.sha256 -ne $sourceVersions.libreoffice.sha256 -or $officeManifest.poppler.sha256 -ne $sourceVersions.poppler.sha256){
  throw "Office 运行时与 scripts/office-runtime-sources.json 的版本/摘要不一致，请重新准备"
}
$requirementsHash = (Get-FileHash -LiteralPath "$Repo\engine\requirements.lock" -Algorithm SHA256).Hash
if($officeManifest.requirementsSha256 -ne $requirementsHash){ throw "Python wheels 与 engine/requirements.lock 不一致，请重新准备运行时" }
$licenseCount = @(Get-ChildItem -LiteralPath "$OfficeRuntimeSource\licenses" -Recurse -File -ErrorAction SilentlyContinue).Count
if($licenseCount -lt 2){ throw "LibreOffice/Poppler 许可证没有备齐" }
$py = "$PKG\runtime\python\python.exe"
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:PIP_DISABLE_PIP_VERSION_CHECK = '1'
Native { & $py -m pip install --no-index --find-links "$OfficeRuntimeSource\wheels" -r "$OfficeRuntimeSource\python-requirements.txt" }
# pip 默认把构建目录写进五条命令。用同包启动模板支持的相对路径，并核对安装记录。
Native { & $py -I -B (Join-Path $BASE 'windows\portable_entrypoints.py') $PKG --apply }
Native { & $py -c 'import numpy, docx, openpyxl, pptx, PIL; print(numpy.__version__, docx.__version__, openpyxl.__version__, pptx.__version__, PIL.__version__)' }

Step "4.5/8 放文档和字幕字体"
Copy-OwlCoreFonts -Repo $Repo -Pkg $PKG

Step "4.6/8 添加核心运行库及可选组件搜索路径"
Set-OwlPortableRuntime -Pkg $PKG -OfficeSource $OfficeRuntimeSource

# Node 监督器随包（2026-08-27 根解：内核级单例/崩溃黑匣子/退避重启；开发版与包同一份代码）——按 import 闭包整组拷（见 Get-LocalImportClosure）。
#   入口：supervisor.mjs（启动器与后端「一键拉起监督器」都跑它）、health-domains.mjs（后端「本机健康读数」运行时按
#   <程序根>\scripts\health-domains.mjs 动态加载，缺了整页读数为空·审查第 2/19 条）、verify-stop.mjs（包内停止模板的真实守卫核验入口）。
#   ★ 暂不随包：register-autostart.ps1（审查第 2/19 条同时指出的「只拷过去会引出新问题」，已按代码核实）——
#     它注册的计划任务只执行「node supervisor.mjs --launcher task」、不带任何 OWLAGENT_* 变量；而 supervisor.mjs 此刻
#     还不认安装包布局，数据根会落到 %USERPROFILE%\.owlagent\app、Python 退成系统 python：计划任务每 5 分钟会拉起一个
#     「像空白新装机」的后端（真数据在 <安装根>\data\app），和启动器拉起的正牌后端抢 8787。缺这份脚本时，后端如实回报
#     「找不到注册脚本」、开机自启照样由启动文件夹那一条生效（现状，不弱化）。等仓库侧让监督器认出包布局并隔离验过，
#     把它加进下面的 $RuntimeScriptEntries 即可随包。
$RuntimeScriptEntries = @('launcher-state.mjs', 'supervisor.mjs', 'health-domains.mjs', 'verify-stop.mjs')
$scriptsSrc = Join-Path $Repo 'scripts'
$closure = Get-LocalImportClosure $scriptsSrc $RuntimeScriptEntries
if($closure.Missing.Count){ throw ("随包运行时脚本的依赖在仓库 scripts 下找不到：" + ($closure.Missing -join '、') + "——包里的监督器会在模块链接阶段直接退出，已中止打包。") }
$supDst = Join-Path $PKG 'app\scripts'
New-Item -ItemType Directory -Force -Path $supDst | Out-Null
Copy-Item -LiteralPath "$scriptsSrc\components-v2.json" -Destination $supDst -Force
foreach($f in $closure.Files){
  $d = Join-Path $supDst $f
  New-Item -ItemType Directory -Force -Path (Split-Path $d -Parent) | Out-Null
  Copy-Item -LiteralPath (Join-Path $scriptsSrc $f) -Destination $d -Force
}
# 回读核对：包里每一份与仓库逐字节一致（SHA256），并在包里按同一判据复算一遍闭包——一件都不许缺。
foreach($f in $closure.Files){
  if((Get-FileHash -LiteralPath (Join-Path $scriptsSrc $f) -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath (Join-Path $supDst $f) -Algorithm SHA256).Hash){ throw "随包脚本 $f 与仓库不一致（拷贝后回读 SHA256 对不上）" }
}
$pkgClosure = Get-LocalImportClosure $supDst $RuntimeScriptEntries
if($pkgClosure.Missing.Count){ throw ("包内 app\scripts 的 import 闭包不全：" + ($pkgClosure.Missing -join '、')) }
Write-Host ("随包运行时脚本（import 闭包 {0} 件）：{1}" -f $closure.Files.Count, ($closure.Files -join '、'))

Step "5/8 写启动器（启动器＝仓库 T95 单一模板原样拷贝；停止壳与 vbs 用 ASCII）"
# 启动器（审查第 13/40/41 条）：旧写法内联一份 8 月的 here-string 启动器，热复用探测行
#   echo %H%| findstr /C:\"ready\":true\" >nul 2>&1
#   的 \" 让整行引号成奇数，>nul 2>&1 被 findstr 当成文件名——探测永远不命中，后端正在跑时双击一次就被停掉重启
#   （主控已用 cmd 原样真跑复现）。仓库 双击看首屏.cmd（T95）本来就是「启动器唯一模板」、自称打包时原样拷贝、
#   字节一致：它自己认包布局（app\scripts\supervisor.mjs、runtime\node、runtime\python、data\app、starting.html），
#   认 alive（正在就绪的也不重启）、看守卫档案/监督器锁里的 pid 还活着就只开首屏、一处按端口杀都没有，且有测试守着。
#   这里就按字节拷它，不再另写第二份。它是纯 ASCII：给同事看的中文说明都在 starting.html。
$launcherSrc = Join-Path $Repo '双击看首屏.cmd'
if(-not (Test-Path -LiteralPath $launcherSrc)){ throw "找不到仓库启动器模板（$launcherSrc）" }
$lb = [IO.File]::ReadAllBytes($launcherSrc)
$lt = [Text.Encoding]::ASCII.GetString($lb)
$launcherProblems = @()
if($lb.Length -ge 3 -and $lb[0] -eq 0xEF -and $lb[1] -eq 0xBB -and $lb[2] -eq 0xBF){ $launcherProblems += '带了 BOM' }
if(@($lb | Where-Object { $_ -ge 0x80 }).Count){ $launcherProblems += '含非 ASCII 字节' }
if(([regex]::Matches($lt, "`n")).Count -ne ([regex]::Matches($lt, "`r`n")).Count){ $launcherProblems += '有裸 LF（必须纯 CRLF）' }
if($lt -match '(?im)(^|[\s&(])chcp(\s|$)'){ $launcherProblems += '出现切码页 chcp' }
foreach($need in @('app\scripts\supervisor.mjs', 'runtime\node\node.exe', 'runtime\python\python.exe', 'data\app', 'starting.html', 'OWLAGENT_FRONTEND_DIST')){
  if($lt.IndexOf($need, [StringComparison]::OrdinalIgnoreCase) -lt 0){ $launcherProblems += "认不出包布局（缺 $need）" }
}
if($launcherProblems.Count){ throw ("仓库启动器模板不适合原样发货：" + ($launcherProblems -join '；') + "——已中止，别把一个在同事机器上跑不起来的启动器打进包。") }
Copy-Item -LiteralPath $launcherSrc -Destination "$PKG\启动 OwlAgent.cmd" -Force
if((Get-FileHash -LiteralPath $launcherSrc -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath "$PKG\启动 OwlAgent.cmd" -Algorithm SHA256).Hash){ throw "包内启动器与仓库 双击看首屏.cmd 不是字节一致" }
$stopCmd = @"
@echo off
rem Pure-ASCII bootstrap shell (encoding iron rule): all Chinese UI lives in _stop.ps1 (UTF-8 BOM).
rem 2026-08-22: stop now verifies process ownership (command line must contain this install root)
rem instead of killing whatever listens on the port - foreign processes are never touched.
rem 2026-09-10: _stop.ps1 first asks the backend to shut down gracefully (running jobs reach a
rem checkpoint, conversations are flushed) and only force-stops it if it will not go.
setlocal DisableDelayedExpansion
powershell -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0_stop.ps1"
set "RC=%errorlevel%"
if not "%RC%"=="0" pause
if not "%RC%"=="0" exit /b %RC%
timeout /t 3 >nul 2>&1
exit /b %RC%
"@
$vbs = @"
Option Explicit
' OwlAgent backend launcher — resilient supervisor (Wang, 2026-07-06; health-watchdog 2026-08-19).
' Why this exists: during long tasks (e.g. generating 100 posters) the backend could hit the
' default V8 heap limit (~2GB) and hard-crash, leaving no app-log entry and staying dead until
' someone manually restarted it — fatal for the cloud deployment where users can't log into the
' server. This launcher fixes that at the root:
'   1) HIDDEN     : no visible window, so it cannot be closed by accident.
'   2) HEAP CEIL  : raises --max-old-space-size so long tasks have headroom before OOM.
'   3) CRASH CAUSE: --report-on-fatalerror writes a diagnostic report (incl. out-of-memory) into
'                   the logs folder, so a formerly-silent crash finally records WHY it died.
'   4) AUTO-HEAL  : if the backend dies, restart it automatically (backoff on fast failures) so it
'                   self-recovers with nobody watching.
'   5) HEALTH-WATCHDOG (2026-08-19): a real machine bug showed a WORSE failure mode than a crash —
'                   the node process stayed alive (heartbeats kept logging) while its HTTP listener
'                   silently vanished, so the browser splash span forever and this supervisor saw
'                   "process alive" and never restarted it. Now the supervisor also probes
'                   GET /api/health every 5s; 12 consecutive failures (~60s) on a live process =
'                   zombie -> kill the tree and relaunch. Everything is logged to supervisor.log
'                   (post-mortem evidence for silent failures).
' Clean stop: the stop script drops a stop-flag file; this loop checks it and exits (so stopping is
' never fought by the auto-restart). Started fire-and-forget by the .cmd launcher (via `start`).
Dim fso, sh, dir, nodeExe, entry, appData, logsDir, stopFlag, heapMB, port, bootLog
Dim cmd, t0, ran, backoff, i, pid, fails, grace, zombie
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

nodeExe = dir & "\runtime\node\node.exe"                              ' dev/local: node on PATH
entry = dir & "\app\apps\backend\dist\index.js"          ' backend entry, relative to repo root (cwd)
heapMB = 4096                                 ' V8 old-space ceiling (MB) — tune here if needed

' Resolve the app-data root: portable OWLAGENT_APP_DATA if set, else the default ~/.owlagent/app.
' Crash reports land beside the app's own daily logs, so everything is in one place.
appData = sh.ExpandEnvironmentStrings("%OWLAGENT_APP_DATA%")
If appData = "" Or Left(appData, 1) = "%" Then
  appData = dir & "\data\app"
End If
logsDir = appData & "\logs"
EnsureFolder appData
EnsureFolder logsDir
stopFlag = appData & "\backend.stop"

port = sh.ExpandEnvironmentStrings("%OWLAGENT_PORT%")
If port = "" Or Left(port, 1) = "%" Then port = "8787"

SLog "--- supervisor start, port=" & port & ", entry=" & entry

' Singleton guard (2026-08-25 startup plan · decision B): only ONE supervisor per install.
' A later-started instance of THIS script hands off & exits; the older one keeps watching.
' Conservative by design: only exit when a twin is CLEARLY older (>=2s earlier) — never risk
' exiting the only supervisor; a same-second race is caught downstream by the backend's own
' single-instance lock (process-guard.ts), so duplicates can never pile up into a double backend.
Dim myStart, wmiS, sprocs, sp, dupFound, dt, otherStart
myStart = Now()
WScript.Sleep 300
dupFound = False
On Error Resume Next
Set wmiS = GetObject("winmgmts:\\.\root\cimv2")
Set sprocs = wmiS.ExecQuery("SELECT CommandLine, CreationDate FROM Win32_Process WHERE Name='wscript.exe'")
For Each sp In sprocs
  If Not IsNull(sp.CommandLine) Then
    If InStr(1, sp.CommandLine, WScript.ScriptFullName, vbTextCompare) > 0 Then
      dt = sp.CreationDate
      otherStart = DateSerial(CLng(Mid(dt, 1, 4)), CLng(Mid(dt, 5, 2)), CLng(Mid(dt, 7, 2))) _
                 + TimeSerial(CLng(Mid(dt, 9, 2)), CLng(Mid(dt, 11, 2)), CLng(Mid(dt, 13, 2)))
      If otherStart < DateAdd("s", -2, myStart) Then dupFound = True
    End If
  End If
Next
On Error GoTo 0
If dupFound Then
  SLog "singleton: an older supervisor instance is already running - handing off & exiting (decision B)"
  WScript.Quit 0
End If

backoff = 2
Do
  If fso.FileExists(stopFlag) Then Exit Do
  bootLog = logsDir & "\backend-boot.out"
  ' 2026-08-27 cold-boot lesson: node died 6x right after reboot with ZERO logs (stderr swallowed).
  ' Wrap with cmd /d /c and redirect stdout+stderr into backend-boot.out: any pre-log crash now leaves a trail.
  cmd = "cmd /d /c """"" & nodeExe & """ --max-old-space-size=" & heapMB & _
        " --report-on-fatalerror --report-directory=""" & logsDir & """" & _
        " """ & entry & """ >> """ & bootLog & """ 2>&1"""
  t0 = Timer
  SLog "spawn: " & cmd
  pid = sh.Run(cmd, 0, False)            ' hidden window, NOT waiting; returns pid of the cmd wrapper (taskkill /T kills the tree; node pre-log stderr lands in backend-boot.out)
  If pid = 0 Then
    WScript.Sleep 800                    ' fallback identification via WMI
    pid = FindBackendPid()
  End If
  If pid = 0 Then
    SLog "warn: backend pid not found after spawn (fast crash?)"
  Else
    SLog "backend pid=" & pid
  End If
  grace = 75                             ' first-boot grace: deps/DB init can take ~20s; 75 is safe
  fails = 0
  zombie = False
  ran = 0
  Do
    If fso.FileExists(stopFlag) Then Exit Do
    WScript.Sleep 5000
    ran = Timer - t0
    If ran < 0 Then ran = ran + 86400
    If pid = 0 Then Exit Do              ' never identified -> fall through to respawn logic
    If Not ProcessAlive(pid) Then Exit Do ' crashed/exited -> outer loop handles backoff+restart
    If ran > grace Then
      If HealthOk() Then
        fails = 0
      Else
        fails = fails + 1
        If fails = 1 Then SLog "health probe failing (pid=" & pid & ")..."
        If fails >= 12 Then
          ' 2026-08-20 阈值复核：~30s（6 连）在重载机器上会误伤——全量测试跑起来事件循环被压堵几秒，
          ' 探针超时≠监听真死。僵尸的判别特征是「连续、长、不回头」：12 连（~60s）仍不答才是真僵尸；
          ' 中途探通一次就归零（fails=0），忙机器永远不会误杀。
          zombie = True
          SLog "ZOMBIE: process alive but /api/health dead for ~60s -> kill tree pid=" & pid
          sh.Run "cmd /c taskkill /T /F /PID " & pid, 0, True
          Exit Do
        End If
      End If
    End If
  Loop
  If fso.FileExists(stopFlag) Then Exit Do
  SLog "backend run ended after " & CLng(ran) & "s" & IIf(zombie, " (killed as zombie)", "") & _
       IIf(pid <> 0 And Not zombie And Not ProcessAlive(pid), " (process exited)", "")
  If pid <> 0 And Not zombie Then
    ' it may still linger while shutting down — give it a moment before any respawn
    For i = 1 To 5
      If Not ProcessAlive(pid) Then Exit For
      WScript.Sleep 1000
    Next
  End If
  ' Escalating backoff for fast failures (crash-on-startup or zombie loops); a long healthy run
  ' that then dies restarts promptly. Loop forever so cloud users always recover.
  If ran < 60 Then
    backoff = backoff * 2
    If backoff > 30 Then backoff = 30
  Else
    backoff = 2
  End If
  SLog "respawn in " & backoff & "s"
  ' Sleep in 1s slices so a stop request is noticed within ~1s even mid-backoff.
  For i = 1 To backoff
    If fso.FileExists(stopFlag) Then Exit Do
    WScript.Sleep 1000
  Next
  If fso.FileExists(stopFlag) Then Exit Do
Loop
' Stop-flag path: make sure the child we spawned is gone before we leave (the stop script also
' kills the listener, but we never rely on someone else to clean up our own child).
If pid <> 0 Then
  If ProcessAlive(pid) Then
    SLog "stop flag: killing child pid=" & pid
    sh.Run "cmd /c taskkill /T /F /PID " & pid, 0, True
  End If
End If
SLog "--- supervisor exit (stop flag)"
WScript.Quit 0

Function IIf(cond, a, b)
  If cond Then IIf = a Else IIf = b
End Function

Function HealthOk()
  On Error Resume Next
  Dim http
  HealthOk = False
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetTimeouts 2000, 2000, 4000, 4000
  http.Open "GET", "http://127.0.0.1:" & port & "/api/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then HealthOk = True
  End If
  Set http = Nothing
  On Error GoTo 0
End Function

Function ProcessAlive(p)
  On Error Resume Next
  Dim wmi, procs
  ProcessAlive = False
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId=" & p)
  If procs.Count > 0 Then ProcessAlive = True
  On Error GoTo 0
End Function

Function FindBackendPid()
  ' Find the newest node.exe whose command line contains our entry path. The entry path is unique
  ' per install folder, so a dev instance and a packaged instance never match each other.
  On Error Resume Next
  FindBackendPid = 0
  Dim wmi, procs, p, best, bestDate
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId, CreationDate, CommandLine FROM Win32_Process WHERE Name='node.exe'")
  best = 0
  bestDate = Empty
  For Each p In procs
    If Not IsNull(p.CommandLine) Then
      If InStr(1, p.CommandLine, entry, vbTextCompare) > 0 Then
        If IsEmpty(bestDate) Or p.CreationDate > bestDate Then
          bestDate = p.CreationDate
          best = p.ProcessId
        End If
      End If
    End If
  Next
  FindBackendPid = best
  On Error GoTo 0
End Function

Sub SLog(line)
  On Error Resume Next
  Dim f, ts
  ts = Now
  Set f = fso.OpenTextFile(logsDir & "\supervisor.log", 8, True)
  f.WriteLine FormatDateTime(ts, 2) & " " & FormatDateTime(ts, 3) & " " & line
  f.Close
  On Error GoTo 0
End Sub

Sub EnsureFolder(p)
  On Error Resume Next
  If Not fso.FolderExists(p) Then
    EnsureFolder fso.GetParentFolderName(p)
    fso.CreateFolder p
  End If
  On Error GoTo 0
End Sub
"@
WriteAscii "$PKG\停止 OwlAgent.cmd" $stopCmd
WriteAscii "$PKG\run-backend-hidden.vbs" $vbs
# 安全停止逻辑（2026-08-22 升级方案 4.5 收口；2026-09-10 补 T94 优雅关停）：与云端共用同一份模板（同一逻辑只留一处）。
#   模板按本脚本所在的工具链目录读（审查第 56 条：旧写法从 $Out 读，传 -Out 就找不到）。
WriteCmd  "$PKG\_stop.ps1" ([IO.File]::ReadAllText((Join-Path $BASE '_stop-template.ps1'), [Text.Encoding]::UTF8))

Step "6/8 检查 Windows x64 生产依赖"
$ortbin = "$be\node_modules\onnxruntime-node\bin\napi-v6"
foreach ($arch in @('darwin','linux','win32\arm64')) {
  if (Test-Path -LiteralPath (Join-Path $ortbin $arch)) { throw "意外打入非目标推理库 $arch" }
}
if (!(Test-Path -LiteralPath "$ortbin\win32\x64\onnxruntime_binding.node")) { throw '缺少原生推理库' }
# ONNX Runtime also needs these DLLs next to the native add-on when PATH is clean.
$ortWin = Join-Path $ortbin 'win32\x64'
foreach ($lib in 'msvcp140.dll','msvcp140_1.dll','msvcp140_atomic_wait.dll','vcruntime140.dll','vcruntime140_1.dll') {
  $crt = Join-Path "$PKG\runtime\node" $lib
  if (!(Test-Path -LiteralPath $crt -PathType Leaf)) { throw "Missing bundled runtime DLL: $lib" }
  Copy-Item -LiteralPath $crt -Destination $ortWin -Force -ErrorAction Stop
}

$sz = (Get-ChildItem $PKG -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
Write-Host ("`n打包完成：{0}  （{1:N0} MB）" -f $PKG, ($sz/1MB)) -ForegroundColor Green

Step "7/8 干净环境验证"
$resultFile = Join-Path $Out '_verify-result.txt'
if(Test-Path $resultFile){ Remove-Item $resultFile -Force -ErrorAction SilentlyContinue }
# -Repo 一并传过去（审查第 56 条）：否则验证按主仓库的 requirements.lock 出库清单，打的却是 -Repo 指的那份代码。
if($SkipVerify){ Write-Host "（按要求跳过验证）" } else { & "$BASE\_verify-cleanroom.ps1" -Pkg $PKG -Repo $Repo }

# 验证会真跑引擎，Python 在 app\engine 下写 __pycache__\*.pyc（字节码缓存）。这些是可再生开发缓存、
# 第 3 步本就排除 __pycache__、运行时同事机器自会重建；打 zip 前清掉，免得分发包夹带，并与云端版保持一致。
Get-ChildItem "$PKG\app\engine" -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
# 再清引擎「根那一层」散落的临时草稿/探针脚本（如 _hl.py·gitignore 已按 engine/_*.py 视其为弃物·却因第 3 步 /XF 是「确切文件名」清单、漏了这个新名字被拷进包）。
# 病根＝确切文件名清单对不断冒新名字的草稿天生有漏；改用「非递归」通配兜底：只扫 engine 根这一层、绝不 -Recurse 深入子包，
# 故 owlagent_engine 等子包里的 __init__.py 永不被误伤（备忘明令 _*.py 通配会误杀 __init__.py，非递归 + 显式根路径即可规避）。日后任何新名字的根层草稿都自动排除，不必再维护名单。
Get-ChildItem "$PKG\app\engine\_*.py","$PKG\app\engine\_*.pptx","$PKG\app\engine\_*.pdf","$PKG\app\engine\_*.png","$PKG\app\engine\_*.docx" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

Step "8/9 打分发压缩包（验证通过才打，做成能发给同事的单文件 zip）"
$verdict = if(Test-Path $resultFile){ (Get-Content $resultFile -Raw).Trim() } else { '' }
$deliverable = $false
if($SkipVerify){
  Write-Host "（跳过了验证，仍打分发压缩包；发前请自行确认包是好的）" -ForegroundColor Yellow
  & "$BASE\_pack-zip.ps1" -Pkg $PKG -Repo $Repo
  $deliverable = $true
} elseif($verdict -eq 'PASS'){
  & "$BASE\_pack-zip.ps1" -Pkg $PKG -Repo $Repo
  $deliverable = $true
} else {
  Write-Host ("干净环境验证未通过（$verdict），不打分发压缩包——修好再来。") -ForegroundColor Yellow
}

# 附带产出「一键升级包」（数据无损·就地覆盖程序·原样保留 data；用户 2026-07-13 铁律：每次打包必产升级包）。
# 升级包是「只增不减」的附赠品——就算它出错也绝不推翻上面已验证/已打好的完整包，只大声报警让人去修。
if($deliverable -and $SeparateUpgrade){ return }
if($deliverable){
  Step "9/9 生成一键升级包（数据无损：就地覆盖程序、原样保留 data）"
  try {
    $upgradeMediaArgs = @()
    if($WithReferenceMedia){ $upgradeMediaArgs = @('-WithReferenceMedia') }
    & "$BASE\_build-upgrade-package.ps1" -Pkg $PKG -Name 'OwlAgent-upgrade' -PrimaryLauncher '启动 OwlAgent.cmd' -KindLabel '桌面版' -Repo $Repo @upgradeMediaArgs
  } catch {
    Write-Host ("★升级包生成失败（完整包不受影响，仍可发）：" + $_.Exception.Message) -ForegroundColor Red
  }
} else {
  throw "完整包未通过干净环境验证，已停止打包。 Clean-room validation failed."
}
