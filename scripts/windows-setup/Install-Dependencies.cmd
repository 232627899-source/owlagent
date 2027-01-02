@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "OWL_SETUP_TARGET=%~1"
set "OWL_SETUP_ENTRY=%~dp0setup\Install.ps1"
set "OWL_SETUP_PIN_LF=fa36e3a2233bde88eb5b7b040e35ac21caaba492bfca0ef16b87b81dd4116811"
set "OWL_SETUP_PIN_CRLF=07a28cdb8aa2bed0c5f44a1ddafb284f4e542a7926881aa508ece7aa0e401ca8"
set "PATH=%SystemRoot%\System32;%SystemRoot%;%SystemRoot%\System32\WindowsPowerShell\v1.0"
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
pushd "%SystemRoot%\System32" || exit /b 2
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $p=$env:OWL_SETUP_ENTRY; $f=[IO.File]::OpenRead($p); try { $hash=[Security.Cryptography.SHA256]::Create(); $actual=[BitConverter]::ToString($hash.ComputeHash($f)).Replace('-',''); if ($actual -ne $env:OWL_SETUP_PIN_LF -and $actual -ne $env:OWL_SETUP_PIN_CRLF) { Write-Host 'Setup files do not match. Extract the complete setup package again.'; exit 1 }; & $p; exit $LASTEXITCODE } finally { $f.Dispose() }"
set "OWL_SETUP_CODE=%ERRORLEVEL%"
popd
if not defined OWL_SETUP_NO_PAUSE pause
exit /b %OWL_SETUP_CODE%
