@echo off
setlocal
set "OWLAGENT_APP_DATA=%~dp0data\app"
powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0cloud-supervisor.ps1" -StopService
set "rc=%errorlevel%"
if not "%rc%"=="0" if "%~1"=="" pause
exit /b %rc%