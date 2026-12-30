@echo off
rem Downloads the Kokoro-82M Chinese voice model (about 380 MB). Safe to run again: finished files are kept.
rem ASCII only: cmd.exe reads this file with the system code page.
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "ERRORLEVEL="
set "PY=%~dp0asr-python\python.exe"
set "SCRIPT=%~dp0download_tts_model.py"
set "missing="
if not exist "%PY%" set "missing=1"
if exist "%PY%\" set "missing=1"
if defined missing (
  echo [ERROR] Speech runtime is missing: "%PY%"
  echo Install the speech component with the OwlAgent component installer, then try again.
  echo.
  pause
  exit /b 1
)
if not exist "%SCRIPT%" set "missing=1"
if exist "%SCRIPT%\" set "missing=1"
if defined missing (
  echo [ERROR] Speech script is missing: "%SCRIPT%"
  echo Reinstall the speech component with the OwlAgent component installer, then try again.
  echo.
  pause
  exit /b 2
)

"%PY%" -X utf8 -u "%SCRIPT%"
set "rc=%errorlevel%"
if not "%rc%"=="0" echo [ERROR] Voice model download failed with exit code %rc%.
echo.
pause
exit /b %rc%
