Option Explicit
' FALLBACK ONLY (兜底) - this VBS supervisor is used ONLY when the machine has no Node runtime.
' Main path = scripts\supervisor.mjs (Node supervisor: kernel-level singleton lock, crash forensics,
' backoff restart). Launchers and the login auto-start entry try supervisor.mjs first and fall back
' to this file only in their else branch. The logic below is intentionally frozen - do not improve it.
' OwlAgent backend launcher - resilient supervisor (Wang, 2026-07-06; health-watchdog 2026-08-19).
' Why this exists: during long tasks (e.g. generating 100 posters) the backend could hit the
' default V8 heap limit (~2GB) and hard-crash, leaving no app-log entry and staying dead until
' someone manually restarted it - fatal for the cloud deployment where users can't log into the
' server. This launcher fixes that at the root:
'   1) HIDDEN     : no visible window, so it cannot be closed by accident.
'   2) HEAP CEIL  : raises --max-old-space-size so long tasks have headroom before OOM.
'   3) CRASH CAUSE: --report-on-fatalerror writes a diagnostic report (incl. out-of-memory) into
'                   the logs folder, so a formerly-silent crash finally records WHY it died.
'   4) AUTO-HEAL  : if the backend dies, restart it automatically (backoff on fast failures) so it
'                   self-recovers with nobody watching.
'   5) HEALTH-WATCHDOG (2026-08-19): a real machine bug showed a WORSE failure mode than a crash -
'                   the node process stayed alive (heartbeats kept logging) while its HTTP listener
'                   silently vanished, so the browser splash span forever and this supervisor saw
'                   "process alive" and never restarted it. Now the supervisor also probes
'                   GET /api/health every 5s; 12 consecutive failures (~60s) on a live process =
'                   zombie -> kill the tree and relaunch. Everything is logged to supervisor.log
'                   (post-mortem evidence for silent failures).
' Clean stop: the stop script drops a stop-flag file; this loop checks it and exits (so stopping is
' never fought by the auto-restart). Started fire-and-forget by the .cmd launcher (via `start`).
Dim fso, sh, dir, nodeExe, entry, appData, logsDir, stopFlag, heapMB, port, bootLog
Dim cmd, t0, ran, backoff, i, pid, fails, grace, zombie
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

nodeExe = "node"                              ' dev/local: node on PATH
entry = "apps\backend\dist\index.js"          ' backend entry, relative to repo root (cwd)
heapMB = 4096                                 ' V8 old-space ceiling (MB) - tune here if needed

' Resolve the app-data root: portable OWLAGENT_APP_DATA if set, else the default ~/.owlagent/app.
' Crash reports land beside the app's own daily logs, so everything is in one place.
appData = sh.ExpandEnvironmentStrings("%OWLAGENT_APP_DATA%")
If appData = "" Or Left(appData, 1) = "%" Then
  appData = sh.ExpandEnvironmentStrings("%USERPROFILE%") & "\.owlagent\app"
End If
logsDir = appData & "\logs"
EnsureFolder appData
EnsureFolder logsDir
stopFlag = appData & "\backend.stop"

port = sh.ExpandEnvironmentStrings("%OWLAGENT_PORT%")
If port = "" Or Left(port, 1) = "%" Then port = "8787"

SLog "--- supervisor start, port=" & port & ", entry=" & entry

' Singleton guard (2026-08-25 startup plan - decision B): only ONE supervisor per install.
' A later-started instance of THIS script hands off & exits; the older one keeps watching.
' Conservative by design: only exit when a twin is CLEARLY older (>=2s earlier) - never risk
' exiting the only supervisor; a same-second race is caught downstream by the backend's own
' single-instance lock (process-guard.ts), so duplicates can never pile up into a double backend.
Dim myStart, wmiS, sprocs, sp, dupFound, dt, otherStart
myStart = Now()
WScript.Sleep 300
dupFound = False
On Error Resume Next
Set wmiS = GetObject("winmgmts:\\.\root\cimv2")
Set sprocs = wmiS.ExecQuery("SELECT CommandLine, CreationDate FROM Win32_Process WHERE Name='wscript.exe'")
For Each sp In sprocs
  If Not IsNull(sp.CommandLine) Then
    If InStr(1, sp.CommandLine, WScript.ScriptFullName, vbTextCompare) > 0 Then
      dt = sp.CreationDate
      otherStart = DateSerial(CLng(Mid(dt, 1, 4)), CLng(Mid(dt, 5, 2)), CLng(Mid(dt, 7, 2))) _
                 + TimeSerial(CLng(Mid(dt, 9, 2)), CLng(Mid(dt, 11, 2)), CLng(Mid(dt, 13, 2)))
      If otherStart < DateAdd("s", -90, myStart) Then dupFound = True
    End If
  End If
Next
On Error GoTo 0
If dupFound Then
  SLog "singleton: an older supervisor instance is already running - handing off & exiting (decision B)"
  WScript.Quit 0
End If

backoff = 2
Do
  If fso.FileExists(stopFlag) Then Exit Do
  bootLog = logsDir & "\backend-boot.out"
  ' 2026-08-27 cold-boot lesson: node died 6x right after reboot with ZERO logs (stderr swallowed).
  ' Wrap with cmd /d /c and redirect stdout+stderr into backend-boot.out: any pre-log crash now leaves a trail.
  cmd = "cmd /d /c """"" & nodeExe & """ --max-old-space-size=" & heapMB & _
        " --report-on-fatalerror --report-directory=""" & logsDir & """" & _
        " """ & entry & """ >> """ & bootLog & """ 2>&1"""
  t0 = Timer
  SLog "spawn: " & cmd
  pid = sh.Run(cmd, 0, False)            ' hidden window, NOT waiting; returns pid of the cmd wrapper (taskkill /T kills the tree; node pre-log stderr lands in backend-boot.out)
  If pid = 0 Then
    WScript.Sleep 800                    ' fallback identification via WMI
    pid = FindBackendPid()
  End If
  If pid = 0 Then
    SLog "warn: backend pid not found after spawn (fast crash?)"
  Else
    SLog "backend pid=" & pid
  End If
  grace = 75                             ' first-boot grace: deps/DB init can take ~20s; 75 is safe
  fails = 0
  zombie = False
  ran = 0
  Do
    If fso.FileExists(stopFlag) Then Exit Do
    WScript.Sleep 5000
    ran = Timer - t0
    If ran < 0 Then ran = ran + 86400
    If pid = 0 Then Exit Do              ' never identified -> fall through to respawn logic
    If Not ProcessAlive(pid) Then Exit Do ' crashed/exited -> outer loop handles backoff+restart
    If ran > grace Then
      If HealthOk() Then
        fails = 0
      Else
        fails = fails + 1
        If fails = 1 Then SLog "health probe failing (pid=" & pid & ")..."
        If fails >= 12 Then
          ' 2026-08-20 阈值复核：~30s（6 连）在重载机器上会误伤--全量测试跑起来事件循环被压堵几秒，
          ' 探针超时≠监听真死。僵尸的判别特征是「连续、长、不回头」：12 连（~60s）仍不答才是真僵尸；
          ' 中途探通一次就归零（fails=0），忙机器永远不会误杀。
          zombie = True
          SLog "ZOMBIE: process alive but /api/health dead for ~60s -> kill tree pid=" & pid
          sh.Run "cmd /c taskkill /T /F /PID " & pid, 0, True
          Exit Do
        End If
      End If
    End If
  Loop
  If fso.FileExists(stopFlag) Then Exit Do
  SLog "backend run ended after " & CLng(ran) & "s" & IIf(zombie, " (killed as zombie)", "") & _
       IIf(pid <> 0 And Not zombie And Not ProcessAlive(pid), " (process exited)", "")
  If pid <> 0 And Not zombie Then
    ' it may still linger while shutting down - give it a moment before any respawn
    For i = 1 To 5
      If Not ProcessAlive(pid) Then Exit For
      WScript.Sleep 1000
    Next
  End If
  ' Escalating backoff for fast failures (crash-on-startup or zombie loops); a long healthy run
  ' that then dies restarts promptly. Loop forever so cloud users always recover.
  If ran < 60 Then
    backoff = backoff * 2
    If backoff > 30 Then backoff = 30
  Else
    backoff = 2
  End If
  SLog "respawn in " & backoff & "s"
  ' Sleep in 1s slices so a stop request is noticed within ~1s even mid-backoff.
  For i = 1 To backoff
    If fso.FileExists(stopFlag) Then Exit Do
    WScript.Sleep 1000
  Next
  If fso.FileExists(stopFlag) Then Exit Do
Loop
' Stop-flag path: make sure the child we spawned is gone before we leave (the stop script also
' kills the listener, but we never rely on someone else to clean up our own child).
If pid <> 0 Then
  If ProcessAlive(pid) Then
    SLog "stop flag: killing child pid=" & pid
    sh.Run "cmd /c taskkill /T /F /PID " & pid, 0, True
  End If
End If
SLog "--- supervisor exit (stop flag)"
WScript.Quit 0

Function IIf(cond, a, b)
  If cond Then IIf = a Else IIf = b
End Function

Function HealthOk()
  On Error Resume Next
  Dim http
  HealthOk = False
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetTimeouts 2000, 2000, 4000, 4000
  http.Open "GET", "http://127.0.0.1:" & port & "/api/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then HealthOk = True
  End If
  Set http = Nothing
  On Error GoTo 0
End Function

Function ProcessAlive(p)
  On Error Resume Next
  Dim wmi, procs
  ProcessAlive = False
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId=" & p)
  If procs.Count > 0 Then ProcessAlive = True
  On Error GoTo 0
End Function

Function FindBackendPid()
  ' Find the newest node.exe whose command line contains our entry path. The entry path is unique
  ' per install folder, so a dev instance and a packaged instance never match each other.
  On Error Resume Next
  FindBackendPid = 0
  Dim wmi, procs, p, best, bestDate
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId, CreationDate, CommandLine FROM Win32_Process WHERE Name='node.exe'")
  best = 0
  bestDate = Empty
  For Each p In procs
    If Not IsNull(p.CommandLine) Then
      If InStr(1, p.CommandLine, entry, vbTextCompare) > 0 Then
        If IsEmpty(bestDate) Or p.CreationDate > bestDate Then
          bestDate = p.CreationDate
          best = p.ProcessId
        End If
      End If
    End If
  Next
  FindBackendPid = best
  On Error GoTo 0
End Function

Sub SLog(line)
  On Error Resume Next
  Dim f, ts
  ts = Now
  Set f = fso.OpenTextFile(logsDir & "\supervisor.log", 8, True)
  f.WriteLine FormatDateTime(ts, 2) & " " & FormatDateTime(ts, 3) & " " & line
  f.Close
  On Error GoTo 0
End Sub

Sub EnsureFolder(p)
  On Error Resume Next
  If Not fso.FolderExists(p) Then
    EnsureFolder fso.GetParentFolderName(p)
    fso.CreateFolder p
  End If
  On Error GoTo 0
End Sub
