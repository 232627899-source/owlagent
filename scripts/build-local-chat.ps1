param(
    [Parameter(Mandatory)] [string]$OutputRoot,
    [Parameter(Mandatory)] [string]$LlamaRoot,
    [Parameter(Mandatory)] [string]$ModelFolder,
    [Parameter(Mandatory)] [string]$Notices,
    [Parameter(Mandatory)] [string]$DllSource
)
$ErrorActionPreference='Stop'
$target = Join-Path $OutputRoot 'OwlAgent-local-chat'
if (Test-Path -LiteralPath $target) { throw "目标已存在 $target" }
$model = Join-Path $ModelFolder 'qwen2.5-1.5b-instruct-q4_k_m.gguf'
if ((Get-FileHash -LiteralPath $model -Algorithm SHA256).Hash -ne '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e') { throw '离线模型校验失败' }
$bin = Join-Path $target 'runtime'
$licenses = Join-Path $target 'licenses'
New-Item -Path $bin,$licenses -ItemType Directory -Force | Out-Null
foreach ($f in 'llama-server.exe','llama-server-impl.dll','llama-common.dll','llama.dll','mtmd.dll','ggml.dll','ggml-base.dll','libomp140.x86_64.dll') {
    Copy-Item -LiteralPath "$LlamaRoot\bin\$f" -Destination $bin
}
Get-ChildItem -LiteralPath "$LlamaRoot\bin" -File -Filter 'ggml-cpu-*.dll' | Copy-Item -Destination $bin
Get-ChildItem -LiteralPath $DllSource -File -Filter '*.dll' | Copy-Item -Destination $bin
Copy-Item -LiteralPath "$LlamaRoot\llama.cpp\LICENSE" -Destination "$licenses\llama-cpp.txt"
Copy-Item -LiteralPath "$LlamaRoot\llama.cpp\licenses\LICENSE-jsonhpp" -Destination "$licenses\jsonhpp.txt"
foreach ($name in 'Qwen-LICENSE','Qwen-README.md','OpenMP-LICENSE.txt') { Copy-Item -LiteralPath "$Notices\$name" -Destination $licenses }
Copy-Item -LiteralPath $model -Destination $target
Copy-Item -LiteralPath "$PSScriptRoot\start-local-chat.ps1" -Destination $target
$cmd = @'
@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-local-chat.ps1"
if errorlevel 1 pause
'@
[IO.File]::WriteAllText("$target\启动离线对话.cmd",($cmd.TrimEnd() + [Environment]::NewLine),[Text.Encoding]::ASCII)
$readme = @'
OwlAgent 离线对话组件（可选，适用于 Windows x64）

已使用在线模型的用户可以跳过此包。这个包提供 CPU 推理程序和 Qwen2.5-1.5B-Instruct Q4_K_M 模型。
不需要独立显卡、Ollama、Python 或其他安装程序。不需要在线账号。请把本组件和 OwlAgent 解压到各自独立的文件夹。

1. 在运行 OwlAgent 后端的同一台电脑双击「启动离线对话.cmd」，保持窗口打开。
2. 在 OwlAgent 的模型配置中选择通用 OpenAI 兼容服务，填入窗口中显示的地址、模型名和 API Key，保存后选择此模型。
3. 建议先用纯文本问答。上下文为8192个 token。小模型可能答错复杂问题，请核对重要结果。
4. 按 Ctrl+C 关闭服务。下次使用时重新双击启动即可。密钥按 Windows 用户保存在本机的 %LOCALAPPDATA%\OwlAgent\LocalChat\access.txt，不要把密钥发给其他人。

服务只在本机 127.0.0.1 的18792端口提供接口，无需放开入站端口。请勿将它转发到公网。
模型文件来自 https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/91cad51170dc346986eccefdc2dd33a9da36ead9
相关许可和说明在 licenses 目录。在线搜索、外部账号或云端生成服务仍需要网络和对应的服务配置。
'@
[IO.File]::WriteAllText("$target\使用说明.txt",$readme,[Text.UTF8Encoding]::new($true))
