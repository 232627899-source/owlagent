# Portable CPU-only model service
$ErrorActionPreference = 'Stop'
$bin = Join-Path $PSScriptRoot 'runtime'
$server = Join-Path $bin 'llama-server.exe'
$model = Join-Path $PSScriptRoot 'qwen2.5-1.5b-instruct-q4_k_m.gguf'
foreach ($path in $server,$model) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "请先完整解压离线对话包。缺少 $path" }
}
$profileDir = Join-Path $env:LOCALAPPDATA 'OwlAgent\LocalChat'
[void][IO.Directory]::CreateDirectory($profileDir)
$keyFile = Join-Path $profileDir 'access.txt'
if (!(Test-Path -LiteralPath $keyFile)) {
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $raw = [Text.Encoding]::ASCII.GetBytes([BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant())
    $handle = [IO.File]::Open($keyFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $handle.Write($raw,0,$raw.Length) } finally { $handle.Dispose() }
}
$key = [IO.File]::ReadAllText($keyFile)
if ($key -cnotmatch '^[0-9a-f]{48}$') { throw "本机访问密钥格式不正确，请检查 $keyFile" }
Get-ChildItem Env: | Where-Object { $_.Name -like 'LLAMA_ARG_*' } | ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name,$null,'Process') }
$env:PATH = "$bin;$env:SystemRoot\System32;$env:SystemRoot"
$env:HF_HUB_OFFLINE = '1'
Set-Location -LiteralPath $bin
Write-Host '在 OwlAgent 模型配置中添加 OpenAI 兼容服务。'
Write-Host '地址    http://127.0.0.1:18792/v1'
Write-Host '模型    Qwen2.5-1.5B-Instruct'
Write-Host "API Key $key"
Write-Host '密钥只供本机使用，请勿转发或截图。模型加载后保持窗口打开，按 Ctrl+C 停止。'
$env:LLAMA_API_KEY = $key
& $server -m ..\qwen2.5-1.5b-instruct-q4_k_m.gguf --offline --no-ui --no-ui-mcp-proxy --no-slots --host 127.0.0.1 --port 18792 -np 1 --ctx-size 8192 --alias Qwen2.5-1.5B-Instruct -ngl 0 --temp 0.2 --cache-ram 0
exit $LASTEXITCODE
