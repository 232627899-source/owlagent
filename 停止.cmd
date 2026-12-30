@echo off
rem RWR-O04: pure-ASCII launcher - all logic and CJK text live in _stop.ps1 (UTF-8 BOM)
setlocal DisableDelayedExpansion
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0_stop.ps1"
set "RC=%errorlevel%"
if not "%RC%"=="0" pause
if not "%RC%"=="0" exit /b %RC%
echo Done.
timeout /t 2 >nul 2>&1
exit /b %RC%
