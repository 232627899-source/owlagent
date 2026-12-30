# Shared by the slim desktop and server builds. The plug-in folder is optional.
function Set-OwlPortableRuntime([string]$Pkg, [string]$OfficeSource) {
    $runtime = Join-Path $Pkg 'runtime\python'
    # Supply native DLLs per executable even with no system VC redistributable.
    $dlls = @(Get-ChildItem -LiteralPath "$OfficeSource\libreoffice\System64" -Filter '*.dll' -File)
    $dlls += Get-Item -LiteralPath "$OfficeSource\poppler\Library\bin\vcomp140.dll"
    foreach ($dir in $runtime,"$Pkg\runtime\node") {
        foreach ($dll in $dlls) {
            if (!(Test-Path -LiteralPath "$dir\$($dll.Name)")) { Copy-Item -LiteralPath $dll.FullName -Destination $dir }
        }
    }
    $pth = Join-Path $runtime 'python314._pth'
    $extra = '..\..\app\本地多模态\engines\python314-plugins'
    $entries = @('python314.zip','.', 'Lib\site-packages','..\..\app\engine',
        $extra, "$extra\win32", "$extra\win32\lib", "$extra\Pythonwin", "$extra\pywin32_system32", 'import site')
    [IO.File]::WriteAllLines($pth, [string[]]$entries, [Text.UTF8Encoding]::new($false))
}

# 发布包只有一份 Sharp 和原生 libvips。Node 在两个子项目的共同父目录解析依赖。
function Copy-OwlNodeLibraries([string]$ProdRoot, [string]$Deck, [string]$Pkg, [string[]]$ExcludeDev) {
    $nodeRoot = Join-Path $ProdRoot 'node_modules'
    $deckRoot = Join-Path $Deck 'node_modules'
    $ort = Join-Path $nodeRoot 'onnxruntime-node\bin\napi-v6'
    $tf = Join-Path $nodeRoot '@huggingface\transformers'
    $common = @('sharp','@img\colour','@img\sharp-win32-x64','detect-libc','semver')
    $backendSkip = @("$ort\darwin","$ort\linux","$ort\win32\arm64","$nodeRoot\onnxruntime-web","$nodeRoot\@img","$tf\src","$tf\types","$tf\dist")
    $deckSkip = @('示例','输出',"$deckRoot\.cache","$deckRoot\@img","$deckRoot\@napi-rs","$deckRoot\pdfjs-dist")
    foreach ($library in $common) {
        $source = Join-Path $nodeRoot $library
        $deckSource = Join-Path $deckRoot $library
        $left = (Get-Content -Raw -LiteralPath "$source\package.json" -Encoding UTF8 | ConvertFrom-Json).version
        $right = (Get-Content -Raw -LiteralPath "$deckSource\package.json" -Encoding UTF8 | ConvertFrom-Json).version
        if (!$left -or $left -ne $right) { throw "共享库版本不一致 $library ($left / $right)" }
        RC $source "$Pkg\app\node_modules\$library" $ExcludeDev
        $backendSkip += $source
        $deckSkip += $deckSource
    }
    # 本地 FP32 检索使用 CPU EP，保留两个 Node 入口，不附送浏览器和未启用的 GPU 后端。
    $be = "$Pkg\app\apps\backend\node_modules"
    $gpu = @('DirectML.dll','dxcompiler.dll','dxil.dll') | ForEach-Object { "$ort\win32\x64\$_" }
    # 运行时只通过 playwright 的 Node 入口调用 chromium，不启动开发用测试器、报告和录制器。
    # 如果日后入口不再转发到 playwright-core，保留完整依赖直到重新验证。
    $pw = Join-Path $nodeRoot 'playwright'
    if ((Get-Content -Raw -LiteralPath "$pw\index.js") -match "module.exports = require\('playwright-core'\)" -and
        (Get-Content -Raw -LiteralPath "$pw\index.mjs") -match "from 'playwright-core'") {
        $backendSkip += @("$pw\lib","$nodeRoot\playwright-core\lib\vite")
    }
    $sdk = Join-Path $nodeRoot '@larksuiteoapi\node-sdk'
    $entry = Get-Content -Raw -LiteralPath "$sdk\package.json" -Encoding UTF8 | ConvertFrom-Json
    if (!$entry.exports -and $entry.main -match '^(\./)?lib/') { $backendSkip += "$sdk\es" }
    RC $nodeRoot $be (@('/XD') + $backendSkip + $ExcludeDev + $gpu)
    $dest = "$be\@huggingface\transformers\dist"
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
    foreach ($entry in 'transformers.node.mjs','transformers.node.cjs') {
        Copy-Item -LiteralPath "$tf\dist\$entry" -Destination $dest
    }
    $deckSkip += @("$deckRoot\jszip\dist")
    $deckSkip += @(Get-ChildItem -LiteralPath "$deckRoot\react-icons" -Directory | Where-Object Name -notin @('fa','lib') | ForEach-Object FullName)
    # 课件生成器是 CommonJS，只渲染服务端图标。保留 Node 服务端的开发、生产两个入口。
    $deckUnused = @(
        "$deckRoot\react-icons\fa\index.mjs",
        "$deckRoot\pptxgenjs\dist\pptxgen.bundle.js",
        "$deckRoot\pptxgenjs\dist\pptxgen.min.js",
        "$deckRoot\pptxgenjs\dist\pptxgen.es.js"
    )
    $deckUnused += @(Get-ChildItem -LiteralPath "$deckRoot\react-dom\cjs" -File |
        Where-Object Name -Match '^react-dom-(client|profiling|server(-legacy)?\.(browser|edge|bun))\.' |
        ForEach-Object FullName)
    RC $Deck "$Pkg\app\tools\training-deck" (@('/XD') + $deckSkip + $ExcludeDev + $deckUnused)
}

function Copy-OwlCoreFonts([string]$Repo,[string]$Pkg) {
    $dest = Join-Path $Pkg 'app\本地多模态\engines\fonts'
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
    foreach ($font in 'NotoSansSC-Light.ttf','NotoSansSC-Regular.otf') {
        Copy-Item -LiteralPath "$Repo\本地多模态\engines\fonts\$font" -Destination $dest
    }
    Copy-Item -LiteralPath "$Repo\apps\frontend\public\fonts\OFL.txt" -Destination $dest
}

function Copy-OwlRuntime([string]$Source,[string]$Target) {
    # 保留 NumPy、图像编解码器和 Python 的包管理功能，仅排除第三方库的开发期测试与类型存根。
    RC $Source $Target @('/XD','__pycache__','tests','/XF','*.pyi','*.pyc','*.pyo')
}
