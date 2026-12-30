@echo off
setlocal
cd /d "%~dp0"
set "OWLAGENT_APP_DATA=%~dp0data\app"
set "OWLAGENT_AGENT_DATA=%~dp0data\agent"
set "OWLAGENT_PORT=8787"
set "OWLAGENT_HTTPS_PORT=443"
set "OWLAGENT_HTTP_PORT=80"
echo OwlAgent Https - see data\app\logs for startup details.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cloud-supervisor.ps1" -Mode Https -Manual %*
set "rc=%errorlevel%"
if not "%rc%"=="0" if "%~1"=="" pause
exit /b %rc%