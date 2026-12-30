param(
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [string]$Manifest
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$out = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$base = (New-Item -ItemType Directory -Path (Join-Path $out ('case-' + [Guid]::NewGuid().ToString('N').Substring(0,8)))).FullName
$ui = Join-Path $base '配置包 test'
$target = Join-Path $base 'OwlAgent-cloud-server'
function Write-Fixture([string]$path, [string]$value) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path, $value, [Text.UTF8Encoding]::new($true))
}
foreach ($name in @('OwlAgent-cloud-server','Legacy','VersionE','BadPath','BadList','Unsupported','WrongVersion','自定义解压目录\OwlAgent\OwlAgent','自定义解压目录\OwlAgent-cloud-server')) {
    $dir = Join-Path $base $name
    Write-Fixture "$dir\runtime\node\node.exe" 'fixture'
    Write-Fixture "$dir\app\apps\backend\dist\index.js" 'fixture'
    $line = if($name -eq 'BadPath') { '# python314-plugins' } else { '..\..\app\本地多模态\engines\python314-plugins' }
    Write-Fixture "$dir\runtime\python\python314._pth" $line
    if($name -in @('Legacy','VersionE')) { continue }
    $spec = switch ($name) {
        'BadList' { '{}' }
        'WrongVersion' { '{"version":3,"modules":["office"]}' }
        'Unsupported' { '{"version":2,"modules":["voice"]}' }
        default { [IO.File]::ReadAllText("$PSScriptRoot\..\components-v2.json") }
    }
    Write-Fixture "$dir\app\scripts\components-v2.json" $spec
}
[void](New-Item -ItemType Directory -Path "$base\OtherApp\app","$base\OwlAgent-components","$ui\modules")
& "$PSScriptRoot\build-ui.ps1" -Output "$ui\test.exe" -SelfTest
$parts = @()
# Different from the release manifest order so positional assumptions fail.
foreach ($id in @('chat','promo','office','animation','browser','voice','media')) {
    $part = [ordered]@{id=$id;name=$id;sha256=('b'*64);files=1;bytes=1}
    if($id -in @('office','voice','media')) {
        $zipPath = "$ui\modules\$id.zip"
        $zip = [IO.Compression.ZipFile]::Open($zipPath,[IO.Compression.ZipArchiveMode]::Create)
        try {
            $name = if($id -eq 'office') {'app/vendor/libreoffice/office.bin'} else {"app/本地多模态/models/$id.txt"}
            $entry = $zip.CreateEntry($name)
            $stream = $entry.Open()
            try { $stream.WriteByte(65) } finally { $stream.Dispose() }
        } finally { $zip.Dispose() }
        $part.sha256=(Get-FileHash -LiteralPath $zipPath).Hash.ToLowerInvariant()
    }
    $parts += [PSCustomObject]$part
}
Write-Fixture "$ui\components.json" ($parts | ConvertTo-Json)
Copy-Item -LiteralPath "$PSScriptRoot\..\install-optional.ps1" -Destination $ui
& "$ui\test.exe" "$base\test.png"
if($LASTEXITCODE -ne 0) { throw 'Installation smoke test failed' }
foreach($component in @('vendor\libreoffice\office.bin','本地多模态\models\voice.txt','本地多模态\models\media.txt')) {
    if([IO.File]::ReadAllText("$target\app\$component") -ne 'A') { throw "Unexpected contents in $component" }
}
Write-Output 'PASS: actual install script extracted three selected fixture components'
foreach($name in 'OtherApp','BadPath','BadList','Unsupported','WrongVersion') {
    $dir = Join-Path $base $name
    $ids = if ($name -eq 'Unsupported') {'voice'} else {'office'}
    $log = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$ui\install-optional.ps1" -Target $dir -Modules $ids -NonInteractive
    if ($LASTEXITCODE -ne 1 -or $log -match '正在校验' -or (Test-Path -LiteralPath "$dir\app\vendor") -or
        (Test-Path -LiteralPath "$dir\app\本地多模态")) { throw "Invalid target accepted: $name $log" }
    Write-Output "PASS: $name rejected before extraction"
}
# The script must not report success for an empty runtime or a same-size damaged file.
$existing = "$target\app\vendor\libreoffice\office.bin"
foreach($value in @('', 'B')) {
    [IO.File]::WriteAllBytes($existing,[Text.Encoding]::ASCII.GetBytes($value))
    $log = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$ui\install-optional.ps1" -Target $target -Modules office -NonInteractive
    if ($LASTEXITCODE -ne 1 -or !($log -match '已有文件损坏') -or [IO.File]::ReadAllText($existing) -cne $value) {
        throw "Damaged file not detected or modified: $log"
    }
}
[IO.File]::WriteAllBytes($existing,[byte[]]@(65))
$log = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$ui\install-optional.ps1" -Target $target -Modules office -NonInteractive
if($LASTEXITCODE -ne 0 -or !($log -match '新增 0 个文件')) { throw "Valid repeat installation failed: $log" }
Write-Output 'PASS: empty, same-size corruption, valid reinstallation'
if($Manifest) {
    # The preview uses real component sizes. Verify selection arguments without extracting gigabytes.
    Copy-Item -LiteralPath $Manifest -Destination "$ui\components.json" -Force
    Write-Fixture "$ui\install-optional.ps1" @'
param([string]$Target,[string]$Modules,[switch]$NonInteractive,[string]$ProgressFile)
if(!$NonInteractive -or !(Test-Path -LiteralPath "$Target\app") -or (Test-Path -LiteralPath $ProgressFile)) { exit 2 }
$sorted = ($Modules.Split(',') | Sort-Object) -join ','
if($sorted -eq 'media,office,voice') { "0 正在准备","45 正在安装","100 安装完成" | Set-Content -LiteralPath $ProgressFile -Encoding UTF8; exit 0 }
if($sorted -eq 'media,promo') { "0 正在准备","20 错误：模拟错误" | Set-Content -LiteralPath $ProgressFile -Encoding UTF8; exit 1 }
exit 3
'@
    & "$ui\test.exe" "$out\preview-final.png"
    if($LASTEXITCODE -ne 0) { throw 'Release manifest test failed' }
}

