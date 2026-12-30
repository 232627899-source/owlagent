@echo off
rem OwlAgent launcher - SINGLE TEMPLATE (T95, 2026-09-05).
rem   * This exact file is also shipped as the packaged "start" launcher, byte-identical;
rem     the install layout is auto-detected below, so one file serves repo AND package.
rem   * Judgement tree: healthy -> splash only | starting -> splash only | otherwise -> cold start.
rem   * It NEVER kills anything by port. Stopping is the stop script's job, which verifies
rem     ownership against backend-guard.json before it touches any process.
rem   * ASCII + CRLF only, no BOM, no codepage-switch plus label-jump mix - that combination
rem     is the old silent-exit bug, so this file has no labels and no jumps at all.
rem     Chinese guidance for the user lives in starting.html, which opens immediately.
setlocal DisableDelayedExpansion
cd /d "%~dp0"

rem -- layout: a packaged install has app\scripts\supervisor.mjs plus its own runtime; repo has scripts\supervisor.mjs --
set "OWLA_ROOT=%~dp0"
if exist "%~dp0app\scripts\supervisor.mjs" set "OWLA_ROOT=%~dp0app\"
if exist "%~dp0app\scripts\supervisor.mjs" set "OWLAGENT_HOME=%~dp0app"
if exist "%~dp0app\scripts\supervisor.mjs" if not defined OWLAGENT_APP_DATA set "OWLAGENT_APP_DATA=%~dp0data\app"
if exist "%~dp0app\scripts\supervisor.mjs" if not defined OWLAGENT_AGENT_DATA set "OWLAGENT_AGENT_DATA=%~dp0data\agent"
if exist "%~dp0app\apps\frontend\dist" set "OWLAGENT_FRONTEND_DIST=%~dp0app\apps\frontend\dist"
if exist "%~dp0runtime\python\python.exe" set "OWLAGENT_PYTHON=%~dp0runtime\python\python.exe"
rem Source portable mode requires a file. Do not pick a data directory just because it exists.
set "OWLA_PORTABLE="
set "OWLA_CHOOSE_DATA="
set "OWLA_BASE=%~dp0"
if defined OWLAGENT_HOME set "OWLA_BASE=%OWLAGENT_HOME%\"
if not exist "%~dp0app\scripts\supervisor.mjs" if exist "%OWLA_BASE%portable.flag" if not exist "%OWLA_BASE%portable.flag\" set "OWLA_PORTABLE=1"
if defined OWLA_PORTABLE if not defined OWLAGENT_APP_DATA if exist "%USERPROFILE%\.owlagent\app\users.json" if not exist "%USERPROFILE%\.owlagent\app\users.json\" set "OWLA_CHOOSE_DATA=1"
if defined OWLA_CHOOSE_DATA if exist "%OWLA_BASE%data\app\users.json" if not exist "%OWLA_BASE%data\app\users.json\" set "OWLA_CHOOSE_DATA="
if defined OWLA_PORTABLE if not defined OWLAGENT_APP_DATA set "OWLAGENT_APP_DATA=%OWLA_BASE%data\app"
if defined OWLA_PORTABLE if not defined OWLAGENT_AGENT_DATA set "OWLAGENT_AGENT_DATA=%OWLA_BASE%data\agent"
rem A directory called portable.flag is not a marker. Keep the launcher's existence check from moving just the agent data.
if not defined OWLAGENT_AGENT_DATA if defined LOCALAPPDATA if exist "%OWLA_BASE%portable.flag\" set "OWLAGENT_AGENT_DATA=%LOCALAPPDATA%\OwlAgent\agent"
if not defined OWLAGENT_APP_DATA set "OWLAGENT_APP_DATA=%USERPROFILE%\.owlagent\app"
if not defined OWLAGENT_PORT set "OWLAGENT_PORT=8787"

set "OWLA_NODE="
if exist "%~dp0runtime\node\node.exe" set "OWLA_NODE=%~dp0runtime\node\node.exe"
if not defined OWLA_NODE if exist "%ProgramFiles%\nodejs\node.exe" set "OWLA_NODE=%ProgramFiles%\nodejs\node.exe"
if not defined OWLA_NODE set "OWLA_NODE=node.exe"

set "OWLA_PAGE=%~dp0"
if not exist "%~dp0starting.html" if exist "%~dp0app\starting.html" set "OWLA_PAGE=%~dp0app\"
set "OWLA_SPLASH=%OWLA_PAGE%starting.html"
rem The splash page reads this small script: the port to probe, or why this launch stopped here.
rem A query string will not do, Windows drops it when it opens a local file.
set "OWLA_NOTE=%OWLA_PAGE%launch-port.js"

set "OWLA_APP=%OWLAGENT_APP_DATA%"
set "LOG=%OWLA_APP%\logs\launcher.log"
rem One snapshot for the backend and voice ports 38086 / 38081. Only query
rem /api/health (alive) on an open port. Check backend-guard.json and
rem supervisor.lock for a live node process when startup is in progress.
rem Defer path expansion to the inner cmd so percent signs inside a path are preserved.
rem The carets keep both paths inside quotes, so a folder name with ) or an ampersand is safe.
set "DRY="
if /I "%~1"=="--dry-run" set "DRY=1"
set "OWLA_CHECK_START="
if not defined DRY set "OWLA_CHECK_START=1"
set "JUDGE="
set "START_PORT="
rem Never probe a runtime being replaced. Check again in case replacement began during the probe.
if exist "%~dp0app\" if exist "%~dp0_upgrade-prev\upgrade-in-progress.txt" if not exist "%~dp0_upgrade-prev\upgrade-in-progress.txt\" set "JUDGE=UPGRADE"
if not defined JUDGE (
for /f "tokens=1-4" %%a in ('^""%%OWLA_NODE%%" "%%OWLA_ROOT%%scripts\launcher-state.mjs"^"') do (
  set "JUDGE=%%a"
  set "PBUSY=%%b"
  set "VBUSY=%%c"
  set "START_PORT=%%d"
)
)
if exist "%~dp0app\" if exist "%~dp0_upgrade-prev\upgrade-in-progress.txt" if not exist "%~dp0_upgrade-prev\upgrade-in-progress.txt\" set "JUDGE=UPGRADE"
set "OWLA_CHECK_START="
if "%JUDGE%"=="UPGRADE" echo Wait for the update or rollback to finish. If interrupted, rerun the same operation.
if "%JUDGE%"=="UPGRADE" if defined DRY exit /b 1
if not defined JUDGE echo Could not check OwlAgent startup state. Check Node and the application files.
if not defined JUDGE if defined DRY exit /b 1
if defined DRY echo LAUNCH-JUDGE=%JUDGE%
if defined DRY exit /b 0
if not "%JUDGE%"=="UPGRADE" if defined OWLA_CHOOSE_DATA set "JUDGE=PORTABLE"

rem Prefer the live supervisor's port even if the program folder is read-only. For older supervisors
rem keep a readable port note, but never keep a stale failure message or assume a missing note is usable.
if defined START_PORT set "OWLAGENT_PORT=%START_PORT%"
set "OWLA_SAY=window.__owlPort=%OWLAGENT_PORT%;"
if not defined JUDGE set "OWLA_SAY=window.__owlNotice={kind:'check'};"
if "%JUDGE%"=="BUILD" set "OWLA_SAY=window.__owlNotice={kind:'build'};"
if "%JUDGE%"=="INCOMPLETE" set "OWLA_SAY=window.__owlNotice={kind:'incomplete'};"
if "%JUDGE%"=="PORTABLE" set "OWLA_SAY=window.__owlNotice={kind:'portable'};"
if "%JUDGE%"=="STARTING" if not defined START_PORT (
  findstr /c:"__owlPort" "%OWLA_NOTE%" >nul 2>&1 && (findstr /c:"__owlNotice" "%OWLA_NOTE%" >nul 2>&1 || set "OWLA_SAY=")
)
set "OWLA_LOST="
rem Do not change the installation or remove backend.stop during an interrupted upgrade.
if "%JUDGE%"=="UPGRADE" set "OWLA_LOST=1"
if "%JUDGE%"=="UPGRADE" set "OWLA_SAY=window.__owlNotice={kind:'upgrade'};"
if not defined OWLA_LOST if defined OWLA_SAY (
  (echo %OWLA_SAY%>"%OWLA_NOTE%") 2>nul || set "OWLA_LOST=1"
)
rem Keep read-only installations on different ports from overwriting each other's splash.
rem Only a successful state check can supply a valid port. Never use an unchecked path component.
set "OWLA_SLOT=check"
if defined JUDGE set "OWLA_SLOT=%OWLAGENT_PORT%"
if "%JUDGE%"=="UPGRADE" set "OWLA_SLOT=upgrade"
set "OWLA_TEMP="
if defined TEMP set "OWLA_TEMP=%TEMP%\OwlAgent-start\%OWLA_SLOT%\"
if defined OWLA_LOST if defined OWLA_TEMP (
  md "%OWLA_TEMP%" 2>nul
  if not exist "%OWLA_TEMP%starting.html\" copy /y "%OWLA_SPLASH%" "%OWLA_TEMP%starting.html" >nul 2>&1 && (echo %OWLA_SAY%>"%OWLA_TEMP%launch-port.js") 2>nul && set "OWLA_LOST="
  if not defined OWLA_LOST set "OWLA_PAGE=%OWLA_TEMP%"
)
set "OWLA_SPLASH=%OWLA_PAGE%starting.html"
set "OWLA_NOTE=%OWLA_PAGE%launch-port.js"
if "%JUDGE%"=="BUILD" echo Missing build. Run npm ci and npm run build from the source folder.
if "%JUDGE%"=="INCOMPLETE" echo Incomplete installation. Reinstall OwlAgent.
if "%JUDGE%"=="UPGRADE" set "JUDGE="
if "%JUDGE%"=="BUILD" set "JUDGE="
if "%JUDGE%"=="INCOMPLETE" set "JUDGE="
if "%JUDGE%"=="PORTABLE" (
  echo Existing OwlAgent accounts found in your user profile. No data was moved.
  echo Open PowerShell in this source folder, choose one command, then run the launcher in the same window.
  echo Use existing accounts
  echo   $env:OWLAGENT_APP_DATA = "$env:USERPROFILE\.owlagent\app"
  echo Start a separate portable account store
  echo   $env:OWLAGENT_APP_DATA = "$PWD\data\app"
  set "JUDGE="
)
if not defined JUDGE (
  if not defined OWLA_LOST start "" "%OWLA_SPLASH%"
  timeout /t 60 >nul 2>&1
  exit /b 1
)

rem A previous note can point to another installation. Do not follow it or start an invisible backend.
if defined OWLA_LOST (
  echo Cannot write the OwlAgent startup page. Check the program folder and TEMP permissions, then try again.
  timeout /t 60 >nul 2>&1
  exit /b 1
)

md "%OWLA_APP%\logs" 2>nul
echo %date% %time% LAUNCH-START >> "%LOG%"
if "%JUDGE%"=="HOT" echo %time% LAUNCH-HOT-REUSE >> "%LOG%"
if "%JUDGE%"=="STARTING" echo %time% LAUNCH-STARTING-WAIT >> "%LOG%"
if not "%JUDGE%"=="COLD" start "" "%OWLA_SPLASH%"
if not "%JUDGE%"=="COLD" exit /b 0

if not "%PBUSY%"=="0" (
  echo %time% LAUNCH-PORT-BUSY-FOREIGN pid=%PBUSY% port=%OWLAGENT_PORT% >> "%LOG%"
  echo Port %OWLAGENT_PORT% is in use by PID %PBUSY%. OwlAgent was not started.
  "%OWLA_NODE%" "%OWLA_ROOT%scripts\launcher-state.mjs" --explain %PBUSY% "%OWLA_NOTE%" 2>nul && start "" "%OWLA_SPLASH%"
  timeout /t 60 >nul 2>&1
  exit /b 1
)
if not "%VBUSY%"=="0" (
  echo %time% LAUNCH-VOICE-SERVICE-STILL-UP pid=%VBUSY% >> "%LOG%"
  echo Local voice service PID %VBUSY% is running. Close it to load a new voice package.
)
rem -- cold start: open splash immediately for instant visual feedback, clear stop flag, hand over to supervisor --
echo %time% LAUNCH-COLD-PATH >> "%LOG%"
echo Starting OwlAgent - cold start...
del /f /q "%OWLA_APP%\backend.stop" >nul 2>&1
start "" "%OWLA_SPLASH%"
set "OWLAGENT_LAUNCHER=script"
echo %time% LAUNCH-SUPERVISOR-HANDED >> "%LOG%"
"%OWLA_NODE%" "%OWLA_ROOT%scripts\supervisor.mjs"
if errorlevel 1 echo %time% LAUNCH-SUPERVISOR-FAILED >> "%LOG%"
echo Backend starting - the splash page is open and will enter automatically.
if errorlevel 1 exit /b 1
exit /b 0
