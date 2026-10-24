<#
  Dizer Trader - build control CLI (fast, read-only status; detached launch).

  Commands:
    status [-StateDir d] [-Json]        Read-only state: RUNNING|COMPLETED|FAILED|STALE|UNKNOWN. <5s.
    launch [-Version v] [-StateDir d]   Launch the orchestrator DETACHED via WMI (survives shell exit).
    wait   [-StateDir d] [-Timeout s]   Bounded poll (default 30s); returns as soon as state != RUNNING.
    logs   [-StateDir d] [-Tail n]      Show the tail of the phase logs.
    clear-stale [-StateDir d]           Archive a STALE lock (never touches a live/RUNNING build).

  SAFETY: status/wait/logs never signal any process. A cancelled status check cannot
  kill a build because nothing here terminates processes.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)][ValidateSet('status', 'launch', 'wait', 'logs', 'clear-stale')][string]$Command = 'status',
    [string]$Version = '',
    [string]$StateDir = '',
    [switch]$Json,
    [int]$Timeout = 30,
    [int]$Tail = 40,
    [int]$SimulateSeconds = 0,
    [switch]$SimulateFail,
    [string]$SimulateCommand = '',
    # Auto-install is the DEFAULT after a verified build. Pass -NoAutoInstall to
    # skip it (see scripts/auto-install.ps1 for the full disable options).
    [switch]$NoAutoInstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

$ProjectRoot = Split-Path -Parent $PSScriptRoot
if (-not $StateDir) { $StateDir = Join-Path $ProjectRoot 'src-tauri\target\build_runner' }
$LockFile   = Join-Path $StateDir 'build.lock'
$StatusFile = Join-Path $StateDir 'build_status.json'
$Orchestrator = Join-Path $PSScriptRoot 'build-orchestrator.ps1'

function Get-ProcCreation {
    param([int]$ProcId)
    try {
        $c = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcId" -ErrorAction Stop
        if ($c) { return [datetime]$c.CreationDate }
    } catch { }
    return $null
}

function Read-Lock {
    if (-not (Test-Path $LockFile)) { return $null }
    $raw = Get-Content $LockFile -Raw -ErrorAction SilentlyContinue
    if (-not $raw) { return $null }
    $n = 0
    if ([int]::TryParse($raw.Trim(), [ref]$n)) { return [pscustomobject]@{ pid = $n; creationTime = $null; legacy = $true } }
    try {
        $o = $raw | ConvertFrom-Json
        if ($o -is [int] -or $o -is [long] -or $o -is [string]) {
            $m = 0
            if ([int]::TryParse(([string]$o).Trim(), [ref]$m)) { return [pscustomobject]@{ pid = $m; creationTime = $null; legacy = $true } }
        }
        if ($o -and $o.pid) { return $o }
    } catch { }
    return $null
}

function Read-Status {
    if (-not (Test-Path $StatusFile)) { return $null }
    try { return ((Get-Content $StatusFile -Raw -ErrorAction SilentlyContinue) | ConvertFrom-Json) } catch { return $null }
}

function Get-BuildState {
    $lock   = Read-Lock
    $status = Read-Status
    $state  = 'UNKNOWN'
    $reason = 'no lock and no status file'

    $ownerAlive = $false
    $ctOk       = $true
    if ($lock -and $lock.pid) {
        $p = Get-Process -Id ([int]$lock.pid) -ErrorAction SilentlyContinue
        if ($p) {
            $ownerAlive = $true
            if ($lock.creationTime) {
                $ct = Get-ProcCreation([int]$lock.pid)
                if ($ct) { $ctOk = ([math]::Abs(($ct - [datetime]$lock.creationTime).TotalSeconds) -le 3) }
            }
        }
    }

    $hbAge = $null
    if ($status -and $status.heartbeat) {
        try { $hbAge = [math]::Round(((Get-Date) - [datetime]$status.heartbeat).TotalSeconds, 1) } catch { }
    }

    if ($lock -and $ownerAlive -and $ctOk) {
        if ($hbAge -ne $null -and $hbAge -gt 120) {
            $state = 'STALE'; $reason = "lock owner alive (pid $($lock.pid)) but heartbeat is ${hbAge}s old (hung?)"
        } else {
            $state = 'RUNNING'; $reason = "lock owner alive (pid $($lock.pid)); heartbeat ${hbAge}s old"
        }
    } elseif ($lock -and $ownerAlive -and -not $ctOk) {
        $state = 'STALE'; $reason = "pid $($lock.pid) exists but its creation time does not match the lock (PID reused)"
    } elseif ($lock -and -not $ownerAlive) {
        if ($status -and $status.phase -and $status.phase -eq 'COMPLETED') {
            $state = 'COMPLETED'; $reason = 'completed (stale lock left by an older runner)'
        } elseif ($status -and $status.phase -and $status.phase -match '^FAILED') {
            $state = 'FAILED'; $reason = "failed in phase $($status.phase) (exit $($status.exitCode))"
        } else {
            $state = 'STALE'; $reason = "lock pid $($lock.pid) is not running; build was killed mid-flight (phase '$($status.phase)')"
        }
    } else {
        if ($status -and $status.phase) {
            if ($status.phase -eq 'COMPLETED') { $state = 'COMPLETED'; $reason = 'completed' }
            elseif ($status.phase -match '^FAILED') { $state = 'FAILED'; $reason = "failed in phase $($status.phase) (exit $($status.exitCode))" }
            elseif ($status.phase -in @('STARTING', 'CARGO_CHECK', 'TAURI_BUILD', 'VERIFYING', 'SIMULATE', 'AUTO_INSTALLING')) {
                $state = 'STALE'; $reason = "no lock but status shows phase '$($status.phase)' - runner was killed"
            } elseif ($status.phase -in @('COMPLETED_INSTALLED', 'COMPLETED_INSTALL_SKIPPED', 'COMPLETED_INSTALL_FAILED')) {
                # Beta 0.1.20 — the build finished and the optional install step ran.
                # `COMPLETED_INSTALL_FAILED` means the ARTIFACT is good and only the
                # auto-install step failed, so it must never read as a failed build.
                $state = 'COMPLETED'; $reason = "completed ($($status.message))"
            } else { $state = 'UNKNOWN'; $reason = "unrecognized phase '$($status.phase)'" }
        }
    }

    return [pscustomobject]@{
        state       = $state
        reason      = $reason
        lock        = $lock
        status      = $status
        ownerAlive  = $ownerAlive
        heartbeatAge = $hbAge
    }
}

function Show-State {
    param($S)
    if ($Json) { $S | ConvertTo-Json -Depth 6; return }
    $st = $S.status
    "STATE=$($S.state)"
    "reason=$($S.reason)"
    if ($st) {
        "version=$($st.version)"
        "phase=$($st.phase)"
        "pid=$($st.pid)"
        "created=$($st.creationTime)"
        "startTime=$($st.startTime)"
        "heartbeat=$($st.heartbeat)"
        if ($S.heartbeatAge -ne $null) { "heartbeatAgeSeconds=$($S.heartbeatAge)" }
        "exitCode=$($st.exitCode)"
        "installerPath=$($st.installerPath)"
        "installerSize=$($st.installerSize)"
        "installerVersion=$($st.installerVersion)"
        "installerSha256=$($st.installerSha256)"
        if ($st.message) { "message=$($st.message)" }
        if ($st.simulate) { "simulate=$($st.simulate)" }
    } else {
        "statusFile=none"
    }
    if ($S.lock -and $S.lock.pid) { "lockPid=$($S.lock.pid)  lockCreated=$($S.lock.creationTime)" }
}

function Start-DetachedOrchestrator {
    param([string[]]$ArgList, [string]$WorkDir)
    $quoted = ($ArgList | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
    $cmdLine = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $Orchestrator + '" ' + $quoted

    try {
        $si = ([WMIClass]'Win32_ProcessStartup').CreateInstance()
        $si.ShowWindow = 0
        $mc = [WMIClass]'Win32_Process'
        $res = $mc.Create($cmdLine, $WorkDir, $si)
        return [pscustomobject]@{ method = 'wmi-classic'; returnValue = $res.ReturnValue; pid = $res.ProcessId }
    } catch {
        $si2 = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
        $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine               = $cmdLine
            CurrentDirectory          = $WorkDir
            ProcessStartupInformation = $si2
        }
        return [pscustomobject]@{ method = 'cim'; returnValue = $r.ReturnValue; pid = $r.ProcessId }
    }
}

function Move-WithRetry {
    param([string]$From, [string]$To, [int]$Attempts = 8)
    for ($i = 0; $i -lt $Attempts; $i++) {
        try { Move-Item -LiteralPath $From -Destination $To -Force; return $true }
        catch { Start-Sleep -Milliseconds 150 }
    }
    return $false
}

switch ($Command) {

    'status' {
        $s = Get-BuildState
        Show-State $s
        exit 0
    }

    'launch' {
        $s = Get-BuildState
        if ($s.state -eq 'RUNNING') {
            "BUILD ALREADY RUNNING: pid $($s.status.pid) phase $($s.status.phase). Duplicate launch rejected."
            exit 1
        }
        if ($s.state -eq 'STALE' -and $s.lock -and $s.lock.pid) {
            $archive = "$LockFile.stale.$((Get-Date).ToString('yyyyMMddHHmmss'))"
            Move-WithRetry -From $LockFile -To $archive | Out-Null
            "Archived stale lock (pid $($s.lock.pid)) to $archive"
        }
        $prevStart = $null
        $prevStatus = Read-Status
        if ($prevStatus) { $prevStart = $prevStatus.startTime }
        $args = @('-StateDir', $StateDir)
        if ($Version) { $args += @('-Version', $Version) }
        if ($SimulateSeconds -gt 0 -or $SimulateCommand) {
            $args += @('-SimulateSeconds', "$SimulateSeconds")
            if ($SimulateFail) { $args += '-SimulateFail' }
            if ($SimulateCommand) { $args += @('-SimulateCommand', $SimulateCommand) }
        }
        # Beta 0.1.19 — auto-install is the DEFAULT. Opt out here (or with
        # DIZER_AUTO_INSTALL=0) and the chain stops at COMPLETED.
        if ($NoAutoInstall) { $args += '-NoAutoInstall' }
        $launch = Start-DetachedOrchestrator -ArgList $args -WorkDir $ProjectRoot
        "LAUNCHED via $($launch.method): returnValue=$($launch.returnValue) pid=$($launch.pid)"
        # Bounded confirm (never a long blocking wait). Wait until the NEW run is
        # visible (startTime changed) or the state is RUNNING - never trust a
        # status left behind by a previous run.
        $deadline = (Get-Date).AddSeconds(12)
        $s2 = Get-BuildState
        do {
            Start-Sleep -Milliseconds 400
            $s2 = Get-BuildState
            $cur = $s2.status
            $isNew = ($cur -and $cur.startTime -and ([string]$cur.startTime -ne [string]$prevStart))
            if ($s2.state -eq 'RUNNING' -or ($isNew -and $s2.state -ne 'UNKNOWN')) { break }
        } while ((Get-Date) -lt $deadline)
        Show-State $s2
        $curStart = if ($s2.status) { $s2.status.startTime } else { $null }
        $startedNew = ($s2.state -eq 'RUNNING') -or ($curStart -and ([string]$curStart -ne [string]$prevStart))
        if ($startedNew) { exit 0 } else { exit 1 }
    }

    'wait' {
        $deadline = (Get-Date).AddSeconds($Timeout)
        do {
            $s = Get-BuildState
            if ($s.state -ne 'RUNNING') { break }
            Start-Sleep -Seconds 3
        } while ((Get-Date) -lt $deadline)
        Show-State $s
        switch ($s.state) {
            'COMPLETED' { exit 0 }
            'FAILED'    { exit 20 }
            'STALE'     { exit 30 }
            'RUNNING'   { exit 2 }
            default     { exit 40 }
        }
    }

    'logs' {
        foreach ($name in @('build_output.log', 'phase1_cargo_check.log', 'phase2_tauri_build.log', 'simulate.log')) {
            $f = Join-Path $StateDir $name
            if (Test-Path $f) {
                "===== $name (last $Tail lines) ====="
                Get-Content $f -Tail $Tail -ErrorAction SilentlyContinue
            }
        }
        exit 0
    }

    'clear-stale' {
        $s = Get-BuildState
        if ($s.state -ne 'STALE') {
            "Refusing: state is $($s.state), not STALE. A live/other build is left untouched."
            exit 1
        }
        if ($s.lock -and $s.lock.pid) {
            $archive = "$LockFile.stale.$((Get-Date).ToString('yyyyMMddHHmmss'))"
            Move-WithRetry -From $LockFile -To $archive | Out-Null
            "Archived stale lock (pid $($s.lock.pid)) to $archive"
        } else {
            "No lock file to clear."
        }
        exit 0
    }
}
