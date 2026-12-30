@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "OWL_SETUP_TARGET=%~1"
set "OWL_SETUP_ENTRY=%~dp0setup\Install.ps1"
set "OWL_SETUP_PIN_LF=7dec2b648b06808e0787bf5c78cb9e71811bfdacb5927305649e52129cf420b6"
set "OWL_SETUP_PIN_CRLF=85b088f011237b4956d908318554aa4dc566f911404e7f21749c7c28eb1baf94"
set "PATH=%SystemRoot%\System32;%SystemRoot%;%SystemRoot%\System32\WindowsPowerShell\v1.0"
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
pushd "%SystemRoot%\System32" || exit /b 2
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $p=$env:OWL_SETUP_ENTRY; $f=[IO.File]::OpenRead($p); try { $hash=[Security.Cryptography.SHA256]::Create(); $actual=[BitConverter]::ToString($hash.ComputeHash($f)).Replace('-',''); if ($actual -ne $env:OWL_SETUP_PIN_LF -and $actual -ne $env:OWL_SETUP_PIN_CRLF) { Write-Host 'Setup files do not match. Extract the complete setup package again.'; exit 1 }; & $p; exit $LASTEXITCODE } finally { $f.Dispose() }"
set "OWL_SETUP_CODE=%ERRORLEVEL%"
popd
if not defined OWL_SETUP_NO_PAUSE pause
exit /b %OWL_SETUP_CODE%
