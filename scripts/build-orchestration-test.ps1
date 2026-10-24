<#
  Dizer Trader - build orchestration test harness.

  Runs the required checks against the build orchestrator using HARMLESS
  simulated long-running processes (ping). It NEVER runs a Tauri build and
  NEVER touches the real build_runner state or any installer.

  All state lives in src-tauri\target\build_sim. Every result is appended to
  src-tauri\target\build_sim\RESULTS.txt immediately, so partial results survive a
  cancelled or restarted OpenCode session.

  Checks:
    T1  launch survives the initiating shell exiting
    T2  monitoring is read-only and never kills the build
    T3  reconnecting finds the existing process (same PID + creation time)
    T4  duplicate launch is rejected
    T5  completed status persists
    T6  failed status persists (exit code 42)
    T7  stale locks are detected safely and reclaimed
    T8  .cmd shim exit code round-trips (regression: `npm` is `npm.cmd`)
#>
[CmdletBinding()]
param(
    [int]$MainSimSeconds = 25,
    [int]$FailSimSeconds = 3
)

$ErrorActionPreference = 'Continue'
Set-StrictMode -Off

$ProjectRoot  = Split-Path -Parent $PSScriptRoot
$Ctl          = Join-Path $PSScriptRoot 'build-control.ps1'
$TestStateDir = Join-Path $ProjectRoot 'src-tauri\target\build_sim'

if ($TestStateDir -notmatch 'build_sim$') { throw "Refusing: test state dir is not build_sim ($TestStateDir)" }

Remove-Item $TestStateDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $TestStateDir | Out-Null

$Results = Join-Path $TestStateDir 'RESULTS.txt'
$script:Pass = 0
$script:Fail = 0
$script:Lines = @()

function Write-FileRetry {
    param([string]$Path, [string]$Content, [int]$Attempts = 10)
    for ($i = 0; $i -lt $Attempts; $i++) {
        try {
            [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
            return $true
        } catch { Start-Sleep -Milliseconds 150 }
    }
    return $false
}
function Write-Result {
    param([string]$Line)
    $script:Lines += $Line
    $content = ($script:Lines -join "`r`n") + "`r`n"
    Write-FileRetry -Path $Results -Content $content -Attempts 40 | Out-Null
    Write-Host $Line
}
function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail = '')
    if ($Ok) { $script:Pass++ } else { $script:Fail++ }
    Write-Result ("{0}  {1}  {2}" -f $(if ($Ok) { 'PASS' } else { 'FAIL' }), $Name, $Detail)
}
function Invoke-Ctl {
    param([string[]]$CtlArgs)
    $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Ctl @CtlArgs 2>&1 | Out-String
    return [pscustomobject]@{ out = $out.Trim(); code = $LASTEXITCODE }
}
function Get-State {
    param([string]$Text)
    $m = [regex]::Match($Text, 'STATE=(\w+)')
    if ($m.Success) { return $m.Groups[1].Value }
    return 'NONE'
}
function Get-Field {
    param([string]$Text, [string]$Name)
    $m = [regex]::Match($Text, ("(?m)^{0}=([^\r\n]*)" -f [regex]::Escape($Name)))
    if ($m.Success) { return $m.Groups[1].Value.Trim() }
    return ''
}
function Get-Status { param([string]$Dir) Invoke-Ctl @('status', '-StateDir', $Dir) }

# Wait until the state stops being RUNNING (drains a finishing orchestrator).
function Ensure-NotRunning {
    param([string]$Dir, [int]$Seconds = 40)
    $deadline = (Get-Date).AddSeconds($Seconds)
    do {
        $r = Get-Status $Dir
        $s = Get-State $r.out
        if ($s -ne 'RUNNING') { return $s }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)
    return $s
}

# Launch and require that a real build started (state RUNNING).
function Launch-Confirm {
    param([string]$Dir, [string]$Ver, [int]$Sec, [switch]$Fail)
    $a = @('launch', '-StateDir', $Dir, '-Version', $Ver, '-SimulateSeconds', "$Sec")
    if ($Fail) { $a += '-SimulateFail' }
    $l = Invoke-Ctl $a
    return [pscustomobject]@{ state = (Get-State $l.out); code = $l.code; out = $l.out }
}

function Wait-Terminal {
    param([string]$Dir, [int]$Seconds = 60)
    $deadline = (Get-Date).AddSeconds($Seconds)
    $last = 'NONE'; $lastOut = ''
    do {
        Start-Sleep -Seconds 2
        $r = Get-Status $Dir
        $last = Get-State $r.out; $lastOut = $r.out
        if ($last -notin @('RUNNING', 'STALE', 'UNKNOWN', 'NONE')) { break }
    } while ((Get-Date) -lt $deadline)
    return [pscustomobject]@{ state = $last; out = $lastOut }
}

Write-Result ("=== Dizer Trader build-orchestration test  $(Get-Date -Format o) ===")
$start = Get-Date

try {
    # ---------- T1: launch survives the initiating shell exiting ----------
    $l1 = Launch-Confirm -Dir $TestStateDir -Ver '0.0.1-test' -Sec $MainSimSeconds
    Write-Result ("{0}  T1_launch_starts_build  state={1} launchExit={2}" -f $(if ($l1.state -eq 'RUNNING') { 'PASS' } else { 'FAIL' }), $l1.state, $l1.code)
    if ($l1.state -eq 'RUNNING') { $script:Pass++ } else { $script:Fail++ }

    Start-Sleep -Seconds 2
    $s1 = Get-Status $TestStateDir
    $ok = ((Get-State $s1.out) -eq 'RUNNING')
    Write-Result ("{0}  T1_survives_launching_shell_exit  state={1}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), (Get-State $s1.out))
    if ($ok) { $script:Pass++ } else { $script:Fail++ }

    $pidA = Get-Field $s1.out 'pid'
    $ctA  = Get-Field $s1.out 'created'

    # ---------- T3: reconnecting finds the existing process ----------
    Start-Sleep -Seconds 2
    $s3 = Get-Status $TestStateDir
    $pidB = Get-Field $s3.out 'pid'
    $ok3 = (($pidA -ne '') -and ($pidA -eq $pidB))
    Write-Result ("{0}  T3_reconnect_finds_same_pid  pidA={1} pidB={2} created={3}" -f $(if ($ok3) { 'PASS' } else { 'FAIL' }), $pidA, $pidB, $ctA)
    if ($ok3) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T2: monitoring is read-only and never kills the build ----------
    $running = 0
    foreach ($i in 1..3) {
        if ((Get-State (Get-Status $TestStateDir).out) -eq 'RUNNING') { $running++ }
    }
    Write-Result ("{0}  T2_monitoring_readonly_never_kills  running_seen={1}/3" -f $(if ($running -eq 3) { 'PASS' } else { 'FAIL' }), $running)
    if ($running -eq 3) { $script:Pass++ } else { $script:Fail++ }
    $after = Get-Status $TestStateDir
    $ok2b = ((Get-State $after.out) -eq 'RUNNING')
    Write-Result ("{0}  T2_build_still_running_after_checks  state={1}" -f $(if ($ok2b) { 'PASS' } else { 'FAIL' }), (Get-State $after.out))
    if ($ok2b) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T4: duplicate launch is rejected ----------
    $dup = Invoke-Ctl @('launch', '-StateDir', $TestStateDir, '-Version', '0.0.1-test', '-SimulateSeconds', '15')
    $dupFirst = (($dup.out -split "`r?`n") | Where-Object { $_ } | Select-Object -First 1)
    $ok4 = ($dup.code -eq 1) -and ($dup.out -match 'ALREADY RUNNING')
    Write-Result ("{0}  T4_duplicate_rejected  exit={1} first='{2}'" -f $(if ($ok4) { 'PASS' } else { 'FAIL' }), $dup.code, $dupFirst)
    if ($ok4) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T5: completed status persists ----------
    $w = Wait-Terminal -Dir $TestStateDir -Seconds 60
    $ok5 = ($w.state -eq 'COMPLETED')
    Write-Result ("{0}  T5_completed_state  state={1}" -f $(if ($ok5) { 'PASS' } else { 'FAIL' }), $w.state)
    if ($ok5) { $script:Pass++ } else { $script:Fail++ }
    [void](Ensure-NotRunning -Dir $TestStateDir -Seconds 15)
    Start-Sleep -Seconds 1
    $w2 = Get-Status $TestStateDir
    $ok5b = ((Get-State $w2.out) -eq 'COMPLETED')
    Write-Result ("{0}  T5_completed_persists  state={1}" -f $(if ($ok5b) { 'PASS' } else { 'FAIL' }), (Get-State $w2.out))
    if ($ok5b) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T6: failed status persists (exit code 42) ----------
    Ensure-NotRunning -Dir $TestStateDir | Out-Null
    $l6 = Launch-Confirm -Dir $TestStateDir -Ver '0.0.2-test' -Sec $FailSimSeconds -Fail
    Write-Result ("{0}  T6_failed_launch_started  state={1} launchExit={2}" -f $(if ($l6.state -eq 'RUNNING') { 'PASS' } else { 'FAIL' }), $l6.state, $l6.code)
    if ($l6.state -eq 'RUNNING') { $script:Pass++ } else { $script:Fail++ }
    $fw = Wait-Terminal -Dir $TestStateDir -Seconds 30
    $ok6 = ($fw.state -eq 'FAILED')
    Write-Result ("{0}  T6_failed_state  state={1}" -f $(if ($ok6) { 'PASS' } else { 'FAIL' }), $fw.state)
    if ($ok6) { $script:Pass++ } else { $script:Fail++ }
    $exitCode = Get-Field $fw.out 'exitCode'
    $ok6b = ($exitCode -eq '42')
    Write-Result ("{0}  T6_failed_exit_code_42  exitCode={1}" -f $(if ($ok6b) { 'PASS' } else { 'FAIL' }), $exitCode)
    if ($ok6b) { $script:Pass++ } else { $script:Fail++ }
    $f2 = Get-Status $TestStateDir
    $ok6c = ((Get-State $f2.out) -eq 'FAILED')
    Write-Result ("{0}  T6_failed_persists  state={1}" -f $(if ($ok6c) { 'PASS' } else { 'FAIL' }), (Get-State $f2.out))
    if ($ok6c) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T7: stale locks are detected safely and reclaimed ----------
    Ensure-NotRunning -Dir $TestStateDir | Out-Null
    Remove-Item (Join-Path $TestStateDir 'build.lock') -Force -ErrorAction SilentlyContinue
    $fakeLock = @{
        pid = 999999; creationTime = (Get-Date).AddHours(-1).ToString('o')
        version = 'x'; startedAt = (Get-Date).AddHours(-1).ToString('o')
    } | ConvertTo-Json -Compress
    $fakeStatus = @{
        version = 'x'; phase = 'TAURI_BUILD'; pid = 999999
        heartbeat = (Get-Date).AddHours(-1).ToString('o')
    } | ConvertTo-Json -Compress
    Write-FileRetry -Path (Join-Path $TestStateDir 'build.lock') -Content $fakeLock | Out-Null
    Write-FileRetry -Path (Join-Path $TestStateDir 'build_status.json') -Content $fakeStatus | Out-Null
    $ss = Get-Status $TestStateDir
    $ok7 = ((Get-State $ss.out) -eq 'STALE')
    Write-Result ("{0}  T7_stale_detected  state={1}" -f $(if ($ok7) { 'PASS' } else { 'FAIL' }), (Get-State $ss.out))
    if ($ok7) { $script:Pass++ } else { $script:Fail++ }

    $l7 = Launch-Confirm -Dir $TestStateDir -Ver '0.0.3-test' -Sec 4
    $rw = Wait-Terminal -Dir $TestStateDir -Seconds 30
    $ok7b = ($rw.state -eq 'COMPLETED')
    Write-Result ("{0}  T7_stale_reclaimed_and_ran  launchState={1} finalState={2}" -f $(if ($ok7b) { 'PASS' } else { 'FAIL' }), $l7.state, $rw.state)
    if ($ok7b) { $script:Pass++ } else { $script:Fail++ }
    $archived = (Get-ChildItem $TestStateDir -Filter 'build.lock.stale.*' -ErrorAction SilentlyContinue | Measure-Object).Count
    $ok7c = ($archived -ge 1)
    Write-Result ("{0}  T7_stale_lock_archived  archives={1}" -f $(if ($ok7c) { 'PASS' } else { 'FAIL' }), $archived)
    if ($ok7c) { $script:Pass++ } else { $script:Fail++ }

    # ---------- T8: .cmd shim exit-code round-trip (the npm/.cmd regression) ----------
    # Phase 2 of the real build runs `npm`, which resolves to `npm.cmd`. A batch
    # wrapper that invokes a .cmd WITHOUT `call` ends at that point, so
    # `set RC=%ERRORLEVEL%` never runs, the rc file is never written, and the
    # orchestrator defaulted the exit code to 1 -> a FALSE failure while the NSIS
    # installer had actually been built. T8 pins the fix: a .cmd shim must
    # round-trip its real exit code. Shims live in TEMP to avoid spaces in the path.
    Ensure-NotRunning -Dir $TestStateDir | Out-Null
    $shimDir = Join-Path $env:TEMP ('dizer_orch_shim_' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
    $shimOk  = Join-Path $shimDir 'shim_ok.cmd'
    $shimBad = Join-Path $shimDir 'shim_exit7.cmd'
    Write-FileRetry -Path $shimOk  -Content (@('@echo off', 'exit /b 0') -join "`r`n") | Out-Null
    Write-FileRetry -Path $shimBad -Content (@('@echo off', 'exit /b 7') -join "`r`n") | Out-Null

    [void](Invoke-Ctl @('launch', '-StateDir', $TestStateDir, '-Version', '0.0.4-test', '-SimulateCommand', $shimOk))
    $w8 = Wait-Terminal -Dir $TestStateDir -Seconds 30
    $ok8 = ($w8.state -eq 'COMPLETED') -and ((Get-Field $w8.out 'exitCode') -eq '0')
    Write-Result ("{0}  T8_cmd_shim_success  state={1} exitCode={2}" -f $(if ($ok8) { 'PASS' } else { 'FAIL' }), $w8.state, (Get-Field $w8.out 'exitCode'))
    if ($ok8) { $script:Pass++ } else { $script:Fail++ }

    Ensure-NotRunning -Dir $TestStateDir | Out-Null
    [void](Invoke-Ctl @('launch', '-StateDir', $TestStateDir, '-Version', '0.0.5-test', '-SimulateCommand', $shimBad))
    $w8b = Wait-Terminal -Dir $TestStateDir -Seconds 30
    $ok8b = ($w8b.state -eq 'FAILED') -and ((Get-Field $w8b.out 'exitCode') -eq '7')
    Write-Result ("{0}  T8_cmd_shim_failure_exit7  state={1} exitCode={2}" -f $(if ($ok8b) { 'PASS' } else { 'FAIL' }), $w8b.state, (Get-Field $w8b.out 'exitCode'))
    if ($ok8b) { $script:Pass++ } else { $script:Fail++ }
    Remove-Item $shimDir -Recurse -Force -ErrorAction SilentlyContinue

} catch {
    Write-Result ("HARNESS EXCEPTION: " + $_.Exception.Message)
}

$elapsed = [math]::Round(((Get-Date) - $start).TotalSeconds, 1)
Write-Result ("=== SUMMARY: PASS=$script:Pass FAIL=$script:Fail elapsed=${elapsed}s ===")
Write-Host "RESULTS=$Results"
