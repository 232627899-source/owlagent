#requires -Version 5.1
# Run against an extracted Windows package. All writes go to our own temporary tree.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Target)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$base = [IO.Path]::GetFullPath($Target).TrimEnd('\')
$shell = if ($PSVersionTable.PSEdition -eq 'Core') { Join-Path $PSHOME 'pwsh.exe' } else { Join-Path $PSHOME 'powershell.exe' }
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$work = Join-Path $parent ('OwlAgent-Setup-Test-' + [Guid]::NewGuid().ToString('N'))
$entry = Join-Path $work '04 Setup\setup'
$program = Join-Path $work '01 本机 [A]\OwlAgent'
$server = Join-Path $work '02 云端 [B]\OwlAgent-cloud-server'
$tests = 0
function Test-Step([bool]$Ok, [string]$Title) {
    if (-not $Ok) { throw "Failed: $Title" }
    $script:tests++
}
function Invoke-TestSetup([string]$Status, [string[]]$Options) {
    $lines = & $shell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $entry 'Install.ps1') -Json -Language en @Options
    $code = $LASTEXITCODE
    $body = ($lines -join '') | ConvertFrom-Json
    Test-Step ($body.status -eq $Status -and [bool]$body.ok -eq ($code -eq 0)) ("Expected {0}, got {1}" -f $Status, $body.status)
    if ($body.downloads -ne 0 -or ($lines -join '').Contains($work)) { throw 'Unexpected network attempt or local path in JSON.' }
    return $body
}
function New-TestFile([string]$Name, [string]$Text) {
    $file = [IO.Path]::GetFullPath($Name)
    if (-not $file.StartsWith($work + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Bad test path.' }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
    [IO.File]::WriteAllText($file,$Text)
}
if ([IO.Directory]::Exists($work)) { throw 'Workspace already exists.' }
$env:OWL_SETUP_TARGET = ''
try {
    [void][IO.Directory]::CreateDirectory($entry)
    foreach ($name in 'Install.ps1','sources.json') {
        [IO.File]::Copy((Join-Path $PSScriptRoot ('setup\' + $name)),(Join-Path $entry $name))
    }
    $catalog = [IO.File]::ReadAllText((Join-Path $entry 'sources.json')) | ConvertFrom-Json
    # The installer's own catalog pin is checked before using this list for test inputs.
    $initial = Invoke-TestSetup 'checked' @('-Target',$base,'-CheckOnly')
    Test-Step ($initial.core -eq 'verified') 'Real package passes read-only checks.'
    $paths = @($catalog.core | ForEach-Object { $_.path })
    $paths += @('app/apps/backend/dist/index.js','app/apps/frontend/dist/index.html','app/apps/backend/dist/build-info.json',
        'app/engine/owlagent_engine/tools.py','app/engine/owlagent_engine/__init__.py','runtime/python/python314._pth')
    foreach ($relative in $paths) {
        $dest = [IO.Path]::GetFullPath((Join-Path $program $relative))
        if (-not $dest.StartsWith($program + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Test path escaped.' }
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        [IO.File]::Copy((Join-Path $base $relative),$dest)
    }
    New-TestFile (Join-Path $program '启动 OwlAgent.cmd') 'exit /b 12'
    $found = Invoke-TestSetup 'checked' @('-CheckOnly')
    Test-Step ($found.installation -eq 'desktop') 'One neighboring installation is selected automatically.'
    $secure = @('-Target',$program)
    foreach ($rel in 'runtime/node/node.exe','runtime/python/python.exe','app/apps/backend/dist/index.js','app/apps/frontend/dist/index.html') {
        New-TestFile (Join-Path $server $rel) 'fixture'
    }
    $null = Invoke-TestSetup 'target' @('-CheckOnly')
    $null = Invoke-TestSetup 'checked' ($secure + '-CheckOnly')
    $null = Invoke-TestSetup 'download-disabled' ($secure + @('-Modules','media'))
    $null = Invoke-TestSetup 'selection' ($secure + @('-Modules','unlisted'))
    $null = Invoke-TestSetup 'arguments' ($secure + @('-CheckOnly','-Modules','browser'))
    $bad = Join-Path $work 'media.zip'
    New-TestFile $bad 'bad archive'
    $null = Invoke-TestSetup 'archive-integrity' ($secure + @('-Modules','media','-LegacyPath',$bad))
    $null = Invoke-TestSetup 'missing-archive' ($secure + @('-Modules','browser','-From',$work))
    $null = Invoke-TestSetup 'offline-only' ($secure + @('-Modules','voice','-AllowDownload'))
    $ch = Join-Path $program 'app\本地多模态\engines\chromium'
    $outside = Join-Path $work 'outside'
    [void][IO.Directory]::CreateDirectory((Split-Path $ch -Parent))
    [void][IO.Directory]::CreateDirectory($outside)
    try {
        [void](New-Item -ItemType Junction -Path $ch -Target $outside)
        $null = Invoke-TestSetup 'unsafe-path' ($secure + '-CheckOnly')
        Test-Step ([IO.Directory]::GetFileSystemEntries($outside).Count -eq 0) 'No write through junction.'
    } finally {
        if ([IO.Directory]::Exists($ch) -and ([IO.File]::GetAttributes($ch) -band [IO.FileAttributes]::ReparsePoint)) {
            [IO.Directory]::Delete($ch, $false)
        }
    }
    $custom = Join-Path $ch 'existing.txt'
    New-TestFile $custom 'keep'
    $null = Invoke-TestSetup 'existing' ($secure + @('-Modules','browser','-From',$work))
    Test-Step ([IO.File]::ReadAllText($custom) -ceq 'keep') 'Preserve existing files.'
    $lock = Join-Path $program '.owl-public-setup.lock'
    New-TestFile $lock 'owned by a different process'
    $null = Invoke-TestSetup 'busy' ($secure + @('-Modules','media','-LegacyPath',$bad))
    Test-Step ([IO.File]::ReadAllText($lock) -ceq 'owned by a different process') 'Preserve existing lock.'
    New-TestFile (Join-Path $program 'runtime\node\node.exe') 'untrusted fixture'
    $null = Invoke-TestSetup 'core-integrity' ($secure + '-CheckOnly')
    New-TestFile (Join-Path $entry 'sources.json') '{}'
    $null = Invoke-TestSetup 'catalog' ($secure + '-CheckOnly')
    Test-Step ([IO.Directory]::GetDirectories($program,'.owl-setup-*').Count -eq 0) 'Clean up incomplete stages.'
    [ordered]@{ ok = $true; assertions = $tests; powershell = $PSVersionTable.PSVersion.ToString(); downloads = 0 } | ConvertTo-Json -Compress
} finally {
    $path = [IO.Path]::GetFullPath($work)
    if ([IO.Path]::GetDirectoryName($path) -ine $parent -or [IO.Path]::GetFileName($path) -notmatch '^OwlAgent-Setup-Test-[a-f0-9]{32}$') { throw 'Unsafe cleanup location.' }
    if ([IO.Directory]::Exists($path)) {
        if ((Get-Item -LiteralPath $path -Force).FullName -ine $path) { throw 'Unexpected test location.' }
        $remaining = [Collections.Generic.Stack[string]]::new()
        $remaining.Push($path)
        while ($remaining.Count) {
            $current = $remaining.Pop()
            if ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected junction, cleanup stopped.' }
            foreach ($child in [IO.Directory]::EnumerateDirectories($current)) { $remaining.Push($child) }
        }
        Remove-Item -LiteralPath $path -Recurse -Force
    }
}

