@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-cloud-autostart.ps1" %*
set "rc=%errorlevel%"
if "%~1"=="" pause
exit /b %rc%
