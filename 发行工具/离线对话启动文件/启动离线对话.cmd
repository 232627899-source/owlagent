@echo off
setlocal
chcp 65001 >nul
rem The folder under app has a Chinese name; look it up so this file can stay pure ASCII.
set "CHAT="
for /d %%D in ("%~dp0app\*") do if exist "%%~fD\engines\local-chat\start-local-chat.ps1" set "CHAT=%%~fD\engines\local-chat\start-local-chat.ps1"
if not defined CHAT echo start-local-chat.ps1 was not found under the app folder. Please unzip the whole package again.
if not defined CHAT pause
if not defined CHAT exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%CHAT%"
if errorlevel 1 pause
