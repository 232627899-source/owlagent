#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Target = '',
    [string]$Modules = '',
    [string]$From = '',
    [string]$LegacyPath = '',
    [switch]$AllowDownload,
    [switch]$CheckOnly,
    [switch]$NonInteractive,
    [switch]$Json,
    [ValidateSet('auto','zh','en')][string]$Language = 'auto'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = if ($Json -or $NonInteractive) { 'SilentlyContinue' } else { 'Continue' }
$script:Interactive = -not ($Json -or $NonInteractive -or $CheckOnly)
$script:English = $Language -eq 'en' -or ($Language -eq 'auto' -and (Get-UICulture).TwoLetterISOLanguageName -ne 'zh')
$script:Message = ''
$script:Failure = ''
$script:Root = ''
$script:Work = ''
$script:ManifestHash = '092891890f09261e36fe3bf62b68e708ea8af531ce7a9bcfa57da79148748608'
$script:Result = [ordered]@{
    edition = 'QA24'; ok = $false; status = 'initializing'; installation = ''; core = 'unchecked'
    components = [ordered]@{}; installed = @(); reused = @(); downloads = 0
}
$labels = @{
    browser = @('浏览器自动化', 'Browser automation')
    media   = @('音视频处理', 'Audio and video')
    office  = @('Office 转换与 PDF 工具', 'Office conversion and PDF tools')
    chat    = @('离线对话', 'Offline chat')
    voice   = @('本地语音', 'Local speech')
}
function Get-SetupText([string]$Chinese, [string]$English) {
    if ($script:English) { return $English }
    return $Chinese
}
function Write-SetupMessage([string]$Text) {
    if (-not $Json) { Write-Host $Text }
}
function Stop-Setup([string]$Code, [string]$Chinese, [string]$English) {
    $script:Failure = $Code
    $script:Message = Get-SetupText $Chinese $English
    throw [InvalidOperationException]::new($Code)
}
function Get-StreamDigest([IO.Stream]$Stream) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($Stream)).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
}
function Get-FileDigest([string]$Path) {
    $f = [IO.File]::OpenRead($Path)
    try { return Get-StreamDigest $f }
    finally { $f.Dispose() }
}
function Get-Catalog {
    $file = Join-Path $PSScriptRoot 'sources.json'
    Assert-LocalPath $file
    $data = [IO.File]::ReadAllBytes($file)
    $stream = [IO.MemoryStream]::new($data)
    try { $hash = Get-StreamDigest $stream } finally { $stream.Dispose() }
    if ($hash -cne $script:ManifestHash) {
        Stop-Setup 'catalog' '依赖清单与安装程序不一致，请重新解压完整的 04 文件夹。' 'Setup files do not match. Extract the entire 04 folder again.'
    }
    $catalog = [Text.Encoding]::UTF8.GetString($data) | ConvertFrom-Json
    if ($catalog.version -ne 'QA24' -or $catalog.schema -ne 1) {
        Stop-Setup 'catalog' '依赖清单版本不兼容。' 'Incompatible component catalog.'
    }
    return $catalog
}

# Never follow junctions from an adjacent folder or execute code from the target.
function Assert-LocalPath([string]$Path) {
    if ($Path -notmatch '^[a-zA-Z]:[\\/]' -or $Path.Substring(2).Contains(':')) {
        Stop-Setup 'unsafe-path' '请使用本机磁盘上的绝对路径。' 'Choose an absolute path on a local drive.'
    }
    $p = [IO.Path]::GetFullPath($Path)
    while ($p) {
        try {
            $attr = [IO.File]::GetAttributes($p)
            if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                Stop-Setup 'unsafe-path' '目标路径包含链接或重定向目录，请选择实际目录。' 'A link or junction is in this path. Choose the physical directory.'
            }
        } catch [IO.FileNotFoundException] {
        } catch [IO.DirectoryNotFoundException] {
        }
        $p = [IO.Path]::GetDirectoryName($p)
    }
}
function Get-LocalPath([string]$Value) {
    $raw = $Value.Trim().Trim('"')
    if (-not $raw) { Stop-Setup 'missing-path' '未选择目录。' 'No folder selected.' }
    Assert-LocalPath $raw
    $full = [IO.Path]::GetFullPath($raw)
    if ($full -ieq [IO.Path]::GetPathRoot($full)) { return $full }
    return $full.TrimEnd('\')
}
function Get-ChildPath([string]$Base, [string]$Relative) {
    $basePath = [IO.Path]::GetFullPath($Base).TrimEnd('\') + '\'
    $p = [IO.Path]::GetFullPath([IO.Path]::Combine($basePath, $Relative.Replace('/','\')))
    if (-not $p.StartsWith($basePath, [StringComparison]::OrdinalIgnoreCase) -or $p.Substring(2).Contains(':')) {
        Stop-Setup 'unsafe-path' '组件路径超出安装目录。' 'A component path is outside the installation directory.'
    }
    return $p
}
function Test-InstallShape([string]$Directory) {
    foreach ($relative in @('runtime/node/node.exe','runtime/python/python.exe','app/apps/backend/dist/index.js','app/apps/frontend/dist/index.html')) {
        $p = Get-ChildPath $Directory $relative
        Assert-LocalPath $p
        if (-not [IO.File]::Exists($p)) { return $false }
    }
    return $true
}
function Get-Candidates([string]$Base, [int]$Depth) {
    if (-not [IO.Directory]::Exists($Base)) { return }
    try {
        Assert-LocalPath $Base
        if (Test-InstallShape $Base) { $Base; return }
        if ($Depth -le 0 -or $Base.Length -lt 4) { return }
        foreach ($dir in [IO.Directory]::GetDirectories($Base)) {
            $leaf = [IO.Path]::GetFileName($dir)
            if ($leaf -match '^(?:OwlAgent(?:[- _].*)?|0[12](?:\D.*)?)$') {
                Get-Candidates $dir ($Depth - 1)
            }
        }
    } catch {
        # Unreadable or linked neighbors are never selected.
        $script:Failure = ''
        $script:Message = ''
    }
}
function Select-Installation {
    $path = $Target
    if (-not $path -and $env:OWL_SETUP_TARGET) { $path = $env:OWL_SETUP_TARGET }
    if ($path) {
        $path = Get-LocalPath $path
        if ([IO.File]::Exists($path) -and $path.EndsWith('.cmd',[StringComparison]::OrdinalIgnoreCase)) {
            $path = [IO.Path]::GetDirectoryName($path)
        }
        if ([IO.Directory]::Exists($path) -and (Test-InstallShape $path)) { return $path }
        Stop-Setup 'target' '请选择含 app 和 runtime 的完整主程序目录。若拿到的是 ZIP，请先解压。' 'Select the extracted program folder containing app and runtime.'
    }
    $homeDir = [IO.Path]::GetDirectoryName($PSScriptRoot)
    $near = [IO.Path]::GetDirectoryName($homeDir)
    $candidates = @(@(Get-Candidates $homeDir 2; Get-Candidates $near 3) | Sort-Object -Unique)
    if ($candidates.Count -eq 1) { return $candidates[0] }
    if (-not $script:Interactive) {
        Stop-Setup 'target' '未找到唯一主程序，请通过 -Target 指定目录。' 'No unique installation found. Pass -Target explicitly.'
    }
    Write-SetupMessage (Get-SetupText '先将 01 本机版或 02 云服务器版解压。可以将程序文件夹拖到本窗口。' 'Extract desktop (01) or server (02) first. You can drag the program folder here.')
    for ($index = 0; $index -lt $candidates.Count; $index++) {
        Write-SetupMessage ("  [{0}] {1}" -f ($index + 1), $candidates[$index])
    }
    $answer = Read-Host (Get-SetupText '输入编号或粘贴已解压的程序目录' 'Enter a number or the extracted program folder')
    if ($answer -match '^\d{1,4}$' -and [int]$answer -gt 0 -and [int]$answer -le $candidates.Count) {
        return $candidates[[int]$answer - 1]
    }
    return Get-LocalPath $answer
}

function Test-Core {
    if (-not (Test-InstallShape $script:Root)) {
        Stop-Setup 'layout' '主程序尚未解压完整，请重新解压本机版或云服务器版。' 'Extract the complete desktop or server package first.'
    }
    $desktop = Get-ChildPath $script:Root '启动 OwlAgent.cmd'
    $cloud = Get-ChildPath $script:Root '启动 OwlAgent-云服务器.cmd'
    Assert-LocalPath $desktop
    Assert-LocalPath $cloud
    if ([IO.File]::Exists($desktop) -eq [IO.File]::Exists($cloud)) {
        Stop-Setup 'edition' '启动入口不完整或两个版本混在一起，请单独解压对应版本。' 'The launcher is missing or mixed editions are present. Extract each edition separately.'
    }
    $script:Result.installation = if ([IO.File]::Exists($desktop)) { 'desktop' } else { 'cloud' }
    foreach ($relative in @('app/apps/backend/dist/build-info.json','app/engine/owlagent_engine/tools.py','app/engine/owlagent_engine/__init__.py','runtime/python/python314._pth')) {
        $file = Get-ChildPath $script:Root $relative
        Assert-LocalPath $file
        if (-not [IO.File]::Exists($file)) {
            Stop-Setup 'missing-core' "主程序缺少 $relative，请用同版本完整包修复。" "Missing $relative. Repair with the complete package for this version."
        }
    }
    $pth = [IO.File]::ReadAllText((Get-ChildPath $script:Root 'runtime/python/python314._pth'))
    if ($pth -notmatch '(?im)^\s*Lib[\\/]site-packages\s*$' -or $pth -notmatch '(?im)^\s*\.\.[\\/]\.\.[\\/]app[\\/]engine\s*$') {
        Stop-Setup 'python-path' 'Python 核心路径不完整，请先用完整包修复。' 'The bundled Python paths are incomplete. Repair the main package first.'
    }
    foreach ($pin in $script:Catalog.core) {
        $file = Get-ChildPath $script:Root $pin.path
        Assert-LocalPath $file
        if (-not [IO.File]::Exists($file) -or (Get-FileDigest $file) -cne $pin.sha256) {
            Stop-Setup 'core-integrity' "核心文件缺失或版本不匹配，请用 QA24 完整包修复：$($pin.path)" "Missing or mismatched core file. Repair it with the complete QA24 package. $($pin.path)"
        }
    }
    $script:Result.core = 'verified'
    Write-SetupMessage (Get-SetupText '核心已通过检查，包含 Node.js、Python、图像处理、推理和文档编辑依赖。' 'Core checks passed for Node.js, Python, image processing, inference and document editing.')
}

function Get-ModuleState($Component, [string]$Folder) {
    $found = 0
    foreach ($probe in $Component.probes) {
        $p = Get-ChildPath $Folder $probe.path
        Assert-LocalPath $p
        if (-not [IO.File]::Exists($p)) { continue }
        $found++
        if ($probe.sha256 -notcontains (Get-FileDigest $p)) { return 'unverified' }
    }
    if ($found -eq $Component.probes.Count) { return 'verified' }
    if ($found -gt 0) { return 'incomplete' }
    foreach ($dest in $Component.roots) {
        $p = Get-ChildPath $Folder $dest
        Assert-LocalPath $p
        if ([IO.File]::Exists($p) -or [IO.Directory]::Exists($p)) { return 'incomplete' }
    }
    return 'absent'
}
function Show-Modules {
    $index = 0
    foreach ($m in $script:Catalog.modules) {
        $index++
        $state = Get-ModuleState $m $script:Root
        $script:Result.components[$m.id] = $state
        $name = Get-SetupText $labels[$m.id][0] $labels[$m.id][1]
        $source = if ($m.sources.Count) {
            $mb = [math]::Ceiling(($m.sources | Measure-Object -Property bytes -Sum).Sum / 1MB)
            Get-SetupText "官方原包，约 $mb MiB" "upstream packages, about $mb MiB"
        } else {
            Get-SetupText '仅兼容用户已有的离线包' 'requires your existing offline package'
        }
        $desc = switch ($state) {
            'verified' { Get-SetupText '关键文件已核验' 'key files verified' }
            'incomplete' { Get-SetupText '现有组件不完整，请先移到其他目录，安装器不会覆盖' 'incomplete, move the existing folder before installing' }
            'unverified' { Get-SetupText '已有其他版本，不会覆盖' 'another version exists, no overwrite' }
            default { Get-SetupText "未安装，$source" "not bundled, $source" }
        }
        Write-SetupMessage ("  [{0}] {1} ({2})  {3}" -f $index,$name,$m.id,$desc)
    }
    Write-SetupMessage (Get-SetupText '可选组件不影响基础使用。电脑已有兼容浏览器时，通常不必再安装浏览器。' 'Optional components are not required for basic operation. An existing compatible system browser may be sufficient.')
    Write-SetupMessage (Get-SetupText '三维动画和宣传片需要单独授权的外部运行时与素材，本入口不安装这些内容。' '3D animation and promotional video tools require separately licensed runtimes and assets. This installer does not add them.')
}

# Work under the selected installation so commits stay on one filesystem.
function New-WorkFolder {
    $script:Work = Get-ChildPath $script:Root ('.owl-setup-' + [Guid]::NewGuid().ToString('N'))
    Assert-LocalPath $script:Work
    if ([IO.Directory]::Exists($script:Work) -or [IO.File]::Exists($script:Work)) {
        Stop-Setup 'busy' '临时目录已存在，请重新运行。' 'Temporary folder exists. Restart setup.'
    }
    [void][IO.Directory]::CreateDirectory($script:Work)
}
function Assert-SafeTree([string]$Directory) {
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($Directory)
    while ($pending.Count -gt 0) {
        $here = $pending.Pop()
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($here)) {
            $attr = [IO.File]::GetAttributes($entry)
            if ($attr -band [IO.FileAttributes]::ReparsePoint) {
                Stop-Setup 'unsafe-path' '临时目录含有链接，已中止。' 'A link was found in staging. Setup stopped.'
            }
            if ($attr -band [IO.FileAttributes]::Directory) { $pending.Push($entry) }
        }
    }
}
function Remove-WorkFolder {
    if (-not $script:Work -or -not [IO.Directory]::Exists($script:Work)) { return }
    $path = [IO.Path]::GetFullPath($script:Work)
    if ([IO.Path]::GetDirectoryName($path) -ine $script:Root -or [IO.Path]::GetFileName($path) -notmatch '^\.owl-setup-[a-f0-9]{32}$') {
        Stop-Setup 'unsafe-path' '不能确认临时目录位置，已保留。' 'Staging location could not be verified and was retained.'
    }
    Assert-LocalPath $path
    if ((Get-Item -LiteralPath $path -Force).FullName -ine $path) {
        Stop-Setup 'unsafe-path' '临时目录位置已更改。' 'The staging folder has changed.'
    }
    Assert-SafeTree $path
    Remove-Item -LiteralPath $path -Force -Recurse
    $script:Work = ''
}
function Copy-Bounded([IO.Stream]$Source, [string]$Destination, [long]$Bytes, [string]$Caption, [bool]$Remote) {
    $file = [IO.File]::Open($Destination,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $buffer = [byte[]]::new(262144)
    [long]$received = 0
    $last = -1
    try {
        while ($true) {
            if ($Remote) {
                $task = $Source.ReadAsync($buffer,0,$buffer.Length)
                if (-not $task.Wait(120000)) {
                    Stop-Setup 'network' '下载长时间没有进展，请检查网络或选择本地原包。' 'The download stalled. Check your network or use the original local archive.'
                }
                $size = $task.Result
            } else {
                $size = $Source.Read($buffer,0,$buffer.Length)
            }
            if (-not $size) { break }
            $received += $size
            if ($received -gt $Bytes) { Stop-Setup 'size' '文件超过清单大小。' 'An archive exceeds the listed size.' }
            $file.Write($buffer,0,$size)
            $percent = [int][math]::Floor(100.0 * $received / $Bytes)
            if ($percent -ne $last -and $script:Interactive) {
                Write-Progress -Activity $Caption -Status "$percent%" -PercentComplete $percent
                $last = $percent
            }
        }
        if ($received -ne $Bytes) { Stop-Setup 'size' '文件长度不符，请重新取得完整原包。' 'Incomplete archive. Obtain the complete upstream package.' }
    } finally {
        $file.Dispose()
        if ($script:Interactive) { Write-Progress -Activity $Caption -Completed }
    }
}
function Receive-Original($Spec, [string]$Destination) {
    if (-not $script:CanDownload) {
        Stop-Setup 'download-disabled' "缺少 $($Spec.name)。请选择本地原包或明确允许下载。" "Missing $($Spec.name). Provide the local package or allow downloading."
    }
    Add-Type -AssemblyName System.Net.Http
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseCookies = $false
    $handler.UseDefaultCredentials = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(90)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('OwlAgent-Setup/22')
    $client.DefaultRequestHeaders.Accept.ParseAdd('application/octet-stream')
    try {
        foreach ($url in $Spec.urls) {
            $next = [Uri]$url
            $script:Result.downloads++
            Write-SetupMessage (Get-SetupText "正在下载 $($Spec.name)" "Downloading $($Spec.name)")
            try {
                for ($hop = 0; $hop -le 7; $hop++) {
                    if ($next.Scheme -ne 'https' -or -not $next.IsDefaultPort -or $next.UserInfo -or $next.IsLoopback) { break }
                    $response = $client.GetAsync($next,[Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
                    try {
                        if ([int]$response.StatusCode -in @(301,302,303,307,308) -and $response.Headers.Location) {
                            $next = [Uri]::new($next, $response.Headers.Location)
                            continue
                        }
                        if ([int]$response.StatusCode -ne 200) { break }
                        $length = $response.Content.Headers.ContentLength
                        if ($null -ne $length -and $length -ne $Spec.bytes) { break }
                        $body = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                        try { Copy-Bounded $body $Destination $Spec.bytes $Spec.name $true }
                        finally { $body.Dispose() }
                        return
                    } finally { $response.Dispose() }
                }
            } catch {
                if ($script:Failure -or [IO.File]::Exists($Destination)) { break }
            }
        }
    } finally { $client.Dispose() }
    Stop-Setup 'network' "无法取得 $($Spec.name)。请检查网络或代理，也可按 sources.json 下载原包后选择本地安装。" "Cannot download $($Spec.name). Check network and proxy settings or provide the package listed in sources.json."
}
function Get-Original($Spec) {
    $dest = Get-ChildPath $script:Work $Spec.name
    if ($script:LocalSource) {
        $src = Get-ChildPath $script:LocalSource $Spec.name
        Assert-LocalPath $src
        if (-not [IO.File]::Exists($src)) {
            Stop-Setup 'missing-archive' "本地缺少 $($Spec.name)，不会自动转为联网下载。" "Missing local file $($Spec.name). No automatic network fallback."
        }
        $inputFile = [IO.File]::OpenRead($src)
        try { Copy-Bounded $inputFile $dest $Spec.bytes $Spec.name $false }
        finally { $inputFile.Dispose() }
    } else {
        Receive-Original $Spec $dest
    }
    return $dest
}
function Open-Verified([string]$Archive, $Spec) {
    Assert-LocalPath $Archive
    $file = [IO.File]::OpenRead($Archive)
    try {
        if ($file.Length -ne $Spec.bytes -or (Get-StreamDigest $file) -cne $Spec.sha256) {
            Stop-Setup 'archive-integrity' '安装文件的大小或 SHA-256 与清单不符，未安装该组件。' 'Archive size or SHA-256 mismatch. This component was not installed.'
        }
        $file.Position = 0
        return $file
    } catch { $file.Dispose(); throw }
}

function Get-LegacyArchive($Component) {
    $id = $Component.id
    $leaf = $id + '.zip'
    $old = $script:LegacySource
    if ([IO.Directory]::Exists($old)) {
        foreach ($subpath in @($leaf, "modules/$leaf")) {
            $item = Get-ChildPath $old $subpath
            Assert-LocalPath $item
            if ([IO.File]::Exists($item)) { return $item }
        }
    } elseif ([IO.File]::Exists($old)) {
        if ([IO.Path]::GetFileName($old) -ieq $leaf) { return $old }
        $f = [IO.File]::OpenRead($old)
        try {
            $zip = [IO.Compression.ZipArchive]::new($f, [IO.Compression.ZipArchiveMode]::Read, $true)
            try {
                # Only copy the requested inner archive. No scripts or paths from the outer package are executed.
                $matchesFound = @($zip.Entries | Where-Object { $_.FullName -cmatch "^[^/]+/modules/$id\.zip$" })
                if ($matchesFound.Count -eq 1 -and $matchesFound[0].Length -eq $Component.legacy.bytes) {
                    $entry = $matchesFound[0].Open()
                    $copy = Get-ChildPath $script:Work $leaf
                    try { Copy-Bounded $entry $copy $Component.legacy.bytes $leaf $false }
                    finally { $entry.Dispose() }
                    return $copy
                }
            } finally { $zip.Dispose() }
        } finally { $f.Dispose() }
    }
    Stop-Setup 'legacy-missing' "离线包中没有找到唯一且大小匹配的 $leaf。" "Missing, ambiguous or incompatible offline module $leaf."
}

function Expand-VerifiedZip([IO.Stream]$Stream, [string]$Ready, $Spec, $Component, [bool]$Legacy) {
    $zip = [IO.Compression.ZipArchive]::new($Stream, [IO.Compression.ZipArchiveMode]::Read, $true)
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    try {
        foreach ($item in $zip.Entries) {
            $name = $item.FullName
            if (-not $name -or $name -match '[\\:"<>|?*\x00-\x1f]' -or $name.StartsWith('/') -or
                $name -match '(?:^|/)(?:\.{1,2}|[^/]*[. ])(?:/|$)' -or $name.Contains('//')) {
                Stop-Setup 'zip-path' '压缩包内有无效的文件名。' 'Invalid path in archive.'
            }
            if ($name.EndsWith('/')) { continue }
            $relative = ''
            if ($Legacy) {
                foreach ($prefix in $Component.legacy.roots) {
                    if ($name -ceq $prefix -or $name.StartsWith($prefix + '/', [StringComparison]::Ordinal)) {
                        $relative = $name
                        break
                    }
                }
                if (-not $relative) {
                    Stop-Setup 'legacy-scope' '离线包超出兼容组件目录范围。' 'Unexpected content in the offline module.'
                }
                if ($name -match '(?:^|/)__pycache__/|\.py[co]$') { continue }
            } else {
                $prefix = $Spec.prefix + '/'
                if (-not $name.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
                $tail = $name.Substring($prefix.Length)
                if ($Component.id -eq 'media') {
                    if ($tail -cin @('bin/ffmpeg.exe','bin/ffprobe.exe')) { $tail = $tail.Substring(4) }
                    elseif ($tail -notmatch '^(?:LICENSE|COPYING|NOTICE|README)(?:[._-][^/]+)?$') { continue }
                }
                $relative = $Spec.target + '/' + $tail
            }
            if (-not $seen.Add($relative)) { Stop-Setup 'zip-duplicate' '压缩包内有重名文件。' 'Duplicate package entry.' }
            $dest = Get-ChildPath $Ready $relative
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
            $src = $item.Open()
            try {
                $out = [IO.File]::Open($dest,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
                try {
                    $src.CopyTo($out)
                    if ($out.Length -ne $item.Length) { Stop-Setup 'zip-length' '解压后的大小有误。' 'Unexpected extracted file size.' }
                } finally { $out.Dispose() }
            } finally { $src.Dispose() }
        }
    } finally { $zip.Dispose() }
}
function Expand-LibreOffice([string]$Archive, [string]$Ready, $Spec) {
    $temp = Get-ChildPath $script:Work 'office-image'
    [void][IO.Directory]::CreateDirectory($temp)
    $installer = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'
    $parameters = '/a "' + $Archive + '" TARGETDIR="' + $temp + '" /qn /norestart'
    # The MSI is a pinned original held open read-only. /a creates an image under staging.
    $msi = Start-Process -FilePath $installer -ArgumentList $parameters -WorkingDirectory ([Environment]::SystemDirectory) -WindowStyle Hidden -Wait -PassThru
    if ($msi.ExitCode -ne 0) {
        Stop-Setup 'office-image' "Windows Installer 无法解包 LibreOffice，代码 $($msi.ExitCode)。请检查权限、磁盘空间，或稍后再试。" "Windows Installer could not extract LibreOffice ($($msi.ExitCode)). Check permissions and free space, then retry."
    }
    Assert-SafeTree $temp
    $roots = @([IO.Directory]::EnumerateFiles($temp,'soffice.exe',[IO.SearchOption]::AllDirectories) |
        Where-Object { [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($_)) -ieq 'program' })
    if ($roots.Count -ne 1) { Stop-Setup 'office-layout' '未找到 LibreOffice 主程序。' 'The LibreOffice executable is missing.' }
    $folder = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($roots[0]))
    $target = Get-ChildPath $Ready $Spec.target
    Assert-LocalPath $folder
    Assert-LocalPath $target
    if ($folder -ine $temp -and -not $folder.StartsWith($temp + '\',[StringComparison]::OrdinalIgnoreCase)) {
        Stop-Setup 'office-scope' 'Office 临时路径异常。' 'Unexpected Office staging path.'
    }
    foreach ($msiFile in [IO.Directory]::GetFiles($folder,'*.msi')) {
        if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($msiFile)) -ine $folder) {
            Stop-Setup 'office-scope' 'Office 映像目录异常。' 'Unexpected Office image folder.'
        }
        Remove-Item -LiteralPath $msiFile -Force
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    [IO.Directory]::Move($folder, $target)
}

function Publish-Component([string]$Ready, [string[]]$Roots) {
    $moves = @()
    foreach ($relative in $Roots) {
        $src = Get-ChildPath $Ready $relative
        $dest = Get-ChildPath $script:Root $relative
        Assert-LocalPath $src
        Assert-LocalPath $dest
        if ([IO.File]::Exists($dest) -or [IO.Directory]::Exists($dest)) {
            Stop-Setup 'existing' "已有组件目录或文件，请先备份并移走 $relative，本次没有覆盖它。" "Move the existing $relative to a backup location first. It was not overwritten."
        }
        if (-not [IO.Directory]::Exists($src) -and -not [IO.File]::Exists($src)) {
            Stop-Setup 'incomplete' '安装包缺少所需组件。' 'The package is missing required files.'
        }
        $moves += [pscustomobject]@{ source = $src; destination = $dest; folder = [IO.Directory]::Exists($src) }
    }
    $placed = @()
    try {
        foreach ($move in $moves) {
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($move.destination))
            Assert-LocalPath $move.source
            Assert-LocalPath $move.destination
            if ($move.folder) { [IO.Directory]::Move($move.source,$move.destination) }
            else { [IO.File]::Move($move.source,$move.destination) }
            $placed += $move
        }
    } catch {
        # Roll back only the new paths moved by this invocation. Never remove an existing component.
        foreach ($move in $placed) {
            Assert-LocalPath $move.destination
            Assert-LocalPath $move.source
            if ($move.folder) { [IO.Directory]::Move($move.destination,$move.source) }
            else { [IO.File]::Move($move.destination,$move.source) }
        }
        throw
    }
}
function Install-Selected($Component) {
    $id = $Component.id
    $state = $script:Result.components[$id]
    if ($state -eq 'verified') {
        $script:Result.reused += $id
        return
    }
    if ($state -ne 'absent') {
        Stop-Setup 'existing' "已有 $id 文件，安装器不会覆盖。请先备份并移走现有组件。" "Existing $id files were preserved. Move them to a backup location before installing."
    }
    $old = [bool]$script:LegacySource
    if (-not $old -and -not $Component.sources.Count) {
        Stop-Setup 'offline-only' "$id 需要用户已有的兼容离线包。请选择离线来源。" "$id requires your existing compatible offline package. Select the offline source."
    }
    $space = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($script:Root))
    if ($space.AvailableFreeSpace -lt [long]$Component.requiredBytes) {
        Stop-Setup 'space' "可用空间不足。请至少保留 $([math]::Ceiling($Component.requiredBytes/1MB)) MiB。" "Insufficient space. Allow at least $([math]::Ceiling($Component.requiredBytes/1MB)) MiB."
    }
    Write-SetupMessage (Get-SetupText "正在准备并核验 $id …" "Preparing and verifying $id …")
    New-WorkFolder
    try {
        $ready = Get-ChildPath $script:Work 'ready'
        [void][IO.Directory]::CreateDirectory($ready)
        if ($old) {
            $archive = Get-LegacyArchive $Component
            $handle = Open-Verified $archive $Component.legacy
            try { Expand-VerifiedZip $handle $ready $Component.legacy $Component $true }
            finally { $handle.Dispose() }
            $roots = $Component.legacy.roots
        } else {
            foreach ($spec in $Component.sources) {
                $archive = Get-Original $spec
                $handle = Open-Verified $archive $spec
                try {
                    if ($spec.kind -eq 'msi') { Expand-LibreOffice $archive $ready $spec }
                    else { Expand-VerifiedZip $handle $ready $spec $Component $false }
                } finally { $handle.Dispose() }
            }
            $roots = $Component.roots
        }
        Assert-SafeTree $ready
        if ((Get-ModuleState $Component $ready) -ne 'verified') {
            Stop-Setup 'verification' "解包后 $id 的关键文件不匹配，未写入主程序。" "$id failed verification after extraction. The program was not changed."
        }
        Publish-Component $ready $roots
        $script:Result.installed += $id
        $script:Result.components[$id] = 'verified'
        Write-SetupMessage (Get-SetupText "$id 已安装。" "$id installed.")
    } finally { Remove-WorkFolder }
}

function Invoke-DependencySetup {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        Stop-Setup 'platform' '此入口适用于 Windows。' 'Use this setup on Windows.'
    }
    $script:Catalog = Get-Catalog
    $script:Root = Select-Installation
    Assert-LocalPath $script:Root
    Write-SetupMessage (Get-SetupText 'OwlAgent QA24 依赖检查' 'OwlAgent QA24 dependency check')
    if ($script:Interactive) { Write-SetupMessage $script:Root }
    Test-Core
    Show-Modules
    $selected = $Modules
    $script:CanDownload = $AllowDownload.IsPresent
    $script:LocalSource = ''
    $script:LegacySource = ''
    if ($CheckOnly -and ($Modules -or $AllowDownload -or $LegacyPath -or $From)) {
        Stop-Setup 'arguments' '只读自检不能和安装参数同时使用。' 'Do not combine a read-only check with installation options.'
    }
    if (-not $selected -and $script:Interactive) {
        Write-SetupMessage (Get-SetupText '要增加功能时请先关闭 OwlAgent。按 Enter 仅完成自检。' 'Close OwlAgent before installing components. Press Enter to finish the check without changes.')
        $selected = Read-Host (Get-SetupText '输入组件编号，用逗号分隔，例如 1,2' 'Enter component numbers separated by commas, for example 1,2')
    }
    if (-not $selected) {
        $script:Result.status = 'checked'
        return
    }
    $ids = @()
    foreach ($term in $selected.Trim().ToLowerInvariant() -split '[,，\s]+') {
        if (-not $term) { continue }
        $id = $term
        if ($term -match '^[1-5]$') { $id = $script:Catalog.modules[([int]$term - 1)].id }
        if (-not $labels.ContainsKey($id)) {
            Stop-Setup 'selection' '仅支持清单中列出的五个组件，不会安装其他内容。' 'Only the five components listed here are supported.'
        }
        if ($id -notin $ids) { $ids += $id }
    }
    if (-not $ids.Count) { Stop-Setup 'selection' '未选择有效组件。' 'No valid component selected.' }
    $legacy = $LegacyPath
    $local = $From
    $needed = @($ids | Where-Object { $script:Result.components[$_] -ne 'verified' })
    if (-not $needed.Count) {
        $script:Result.reused = $ids
        $script:Result.status = 'already-installed'
        Write-SetupMessage (Get-SetupText '选中的组件已就绪，未下载或覆盖文件。' 'The selected components are already available. No downloads or changes.')
        return
    }
    if ($script:Interactive -and -not ($legacy -or $local -or $script:CanDownload)) {
        if ($needed -contains 'voice' -or $needed -contains 'chat') {
            $mode = '3'
        } else {
            Write-SetupMessage (Get-SetupText '[1] 下载已锁定的原包   [2] 本地原包目录   [3] 已有的兼容离线包' '[1] Download pinned packages   [2] Local upstream packages   [3] Existing compatible offline package')
            $mode = Read-Host (Get-SetupText '选择来源，按 Enter 取消' 'Select a source or press Enter to cancel')
        }
        if ($mode -eq '3') {
            $legacy = Read-Host (Get-SetupText '拖入已有的依赖 ZIP 或其 modules 目录' 'Drop your existing offline ZIP or its modules folder here')
        } elseif ($mode -eq '2') {
            $local = Read-Host (Get-SetupText '拖入存放原包的目录' 'Drop the upstream archive folder here')
        } elseif ($mode -eq '1') {
            foreach ($m in $script:Catalog.modules) {
                if ($m.id -in $needed) { foreach ($s in $m.sources) { Write-SetupMessage $s.urls[0] } }
            }
            $ok = Read-Host (Get-SetupText '输入 Y 允许从上述来源下载并安装所选组件' 'Enter Y to download and install from these sources')
            $script:CanDownload = $ok -eq 'y'
        }
        if (-not ($legacy -or $local -or $script:CanDownload)) {
            $script:Result.status = 'cancelled'
            Write-SetupMessage (Get-SetupText '已取消。' 'Cancelled.')
            return
        }
    }
    if (($legacy -and $local) -or (($legacy -or $local) -and $script:CanDownload)) {
        Stop-Setup 'arguments' '请选择一种安装来源。' 'Select a single installation source.'
    }
    if ($legacy) { $script:LegacySource = Get-LocalPath $legacy }
    if ($local) { $script:LocalSource = Get-LocalPath $local }
    if (-not $script:LegacySource -and ($needed -contains 'chat' -or $needed -contains 'voice')) {
        Stop-Setup 'offline-only' '对话和语音需要用户已有的兼容离线包。' 'Offline chat and speech require your existing offline package.'
    }
    if (-not ($script:LegacySource -or $script:LocalSource -or $script:CanDownload)) {
        Stop-Setup 'download-disabled' '请指定本地来源，或使用 -AllowDownload 明确允许下载。' 'Select a local source or explicitly allow downloads with -AllowDownload.'
    }
    Add-Type -AssemblyName System.IO.Compression
    $lockPath = Get-ChildPath $script:Root '.owl-public-setup.lock'
    Assert-LocalPath $lockPath
    try {
        $lock = [IO.FileStream]::new($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None,1,[IO.FileOptions]::DeleteOnClose)
    } catch {
        Stop-Setup 'busy' '安装目录不可写，或另一个安装程序正在使用它。请关闭其他安装窗口并检查权限。' 'The installation is locked or not writable. Close other setup windows and check permissions.'
    }
    try {
        foreach ($id in $ids) {
            $component = $script:Catalog.modules | Where-Object { $_.id -eq $id }
            Install-Selected $component
        }
    } finally { $lock.Dispose() }
    $script:Result.status = 'installed'
    Write-SetupMessage (Get-SetupText '安装完成。请重新启动 OwlAgent。' 'Installation complete. Restart OwlAgent.')
}

$exitCode = 0
try {
    Invoke-DependencySetup
    $script:Result.ok = $true
} catch {
    $exitCode = 1
    if (-not $script:Failure) {
        $script:Failure = 'setup-error'
        $script:Message = Get-SetupText '无法完成操作。请检查压缩包、路径长度、剩余空间和写入权限。' 'Setup could not finish. Check the archives, path length, disk space and write access.'
        $script:Result['category'] = $_.Exception.GetType().Name
        $script:Result['line'] = $_.InvocationInfo.ScriptLineNumber
    }
    $script:Result.status = $script:Failure
    $script:Result['message'] = $script:Message
    Write-SetupMessage $script:Message
}
if ($Json) { $script:Result | ConvertTo-Json -Depth 8 -Compress }
exit $exitCode

