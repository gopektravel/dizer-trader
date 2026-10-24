<#
  Dizer Trader - detached, restart-survivable build orchestrator.

  WHY THIS EXISTS
  The previous runner was started from an OpenCode shell, so it lived inside
  OpenCode's process job/console. When the OpenCode server/desktop restarted, the
  whole job tree (runner -> cmd -> node -> cargo -> rustc) was killed mid-compile.
  Because the kill was abrupt, the runner never reached catch/finally: the status
  file stayed at "STARTED" and the lock was never released (stale lock).

  This orchestrator is designed to be launched DETACHED (see build-control.ps1,
  which uses the WMI Win32_Process provider so the new process escapes the
  caller's job object and does not depend on the launching shell being alive).

  IT KEEPS THE PROVEN PHASE LOGIC from scripts/build-tauri-<ver>.ps1:
    Phase 1: cargo check --release --bin dizer-trader
    Phase 2: npm run tauri build -- --bundles nsis
  and adds: exclusive lock with PID + process creation time, atomic status
  writes, a heartbeat, bounded polling (never a long blocking wait), and
  installer version/size/SHA256 verification.

  Modes:
    (default)         real build
    -SimulateSeconds N  harmless long-running process (for orchestration tests)
    -SimulateFail       simulate a failing build (exit code 42)
    -SimulateCommand C  simulate with an explicit command (harness: exercise a .cmd shim)
    -SelfTest           check environment/paths and exit without building
#>
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$StateDir = '',
    [int]$SimulateSeconds = 0,
    [switch]$SimulateFail,
    [string]$SimulateCommand = '',
    [switch]$SelfTest,
    [int]$HeartbeatSeconds = 5,
    [int]$StaleHeartbeatSeconds = 120,
    # Beta 0.1.19 — auto-install is the default after a VERIFIED build. The count
    # of installer attempts is recorded so "one NSIS build" stays auditable: a
    # build either ends at `COMPLETED` (auto-install disabled) or at
    # `COMPLETED_INSTALLED` / `COMPLETED_INSTALL_FAILED` (auto-install ran).
    [switch]$NoAutoInstall
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

$ProjectRoot = Split-Path -Parent $PSScriptRoot
if (-not $StateDir) { $StateDir = Join-Path $ProjectRoot 'src-tauri\target\build_runner' }
if (-not (Test-Path $StateDir)) { New-Item -ItemType Directory -Force -Path $StateDir | Out-Null }

$LockFile       = Join-Path $StateDir 'build.lock'
$StatusFile     = Join-Path $StateDir 'build_status.json'
$OrchestratorLog = Join-Path $StateDir 'orchestrator.log'

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# Append a line to a log file, retrying through transient sharing violations
# (the repository lives under OneDrive, whose scanner/sync briefly locks files).
function Add-Log {
    param([string]$Path, [string]$Text, [int]$Attempts = 40)
    for ($i = 0; $i -lt $Attempts; $i++) {
        try {
            Add-Content -Path $Path -Value $Text -Encoding utf8
            return
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    # Best effort: a log write must never abort the build.
}

function Write-OrchLog {
    param([string]$Text)
    Add-Log -Path $OrchestratorLog -Text ('{0} [{1}] {2}' -f (Get-Date).ToString('o'), $PID, $Text)
}

# --- Atomic JSON write (temp file + rename on the same volume) ---
function Write-JsonAtomic {
    param([string]$Path, $Object)
    $json = $Object | ConvertTo-Json -Depth 6
    $dir  = Split-Path -Parent $Path
    $tmp  = Join-Path $dir ('.{0}.{1}.tmp' -f ([IO.Path]::GetFileName($Path)), ([guid]::NewGuid().ToString('N')))
    for ($i = 0; $i -lt 40; $i++) {
        try {
            [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
            Move-Item -LiteralPath $tmp -Destination $Path -Force
            return
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    throw "Failed to atomically write status file '$Path'."
}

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
    if ([int]::TryParse($raw.Trim(), [ref]$n)) {
        return [pscustomobject]@{ pid = $n; creationTime = $null; legacy = $true }
    }
    try {
        $o = $raw | ConvertFrom-Json
        if ($o -is [int] -or $o -is [long] -or $o -is [string]) {
            $m = 0
            if ([int]::TryParse(([string]$o).Trim(), [ref]$m)) {
                return [pscustomobject]@{ pid = $m; creationTime = $null; legacy = $true }
            }
        }
        if ($o -and $o.pid) { return $o }
    } catch { }
    return $null
}

function Test-LockOwnerAlive {
    param($Lock)
    if (-not $Lock -or -not $Lock.pid) { return $false }
    $p = Get-Process -Id ([int]$Lock.pid) -ErrorAction SilentlyContinue
    if (-not $p) { return $false }
    if ($Lock.creationTime) {
        $ct = Get-ProcCreation([int]$Lock.pid)
        if ($ct) { return ([math]::Abs(($ct - [datetime]$Lock.creationTime).TotalSeconds) -le 3) }
    }
    return $true
}

function Resolve-Version {
    if ($Version) { return $Version }
    $conf = Join-Path $ProjectRoot 'src-tauri\tauri.conf.json'
    if (Test-Path $conf) {
        $m = [regex]::Match((Get-Content $conf -Raw), '"version"\s*:\s*"([0-9A-Za-z\.\-]+)"')
        if ($m.Success) { return $m.Groups[1].Value }
    }
    $pkg = Join-Path $ProjectRoot 'package.json'
    if (Test-Path $pkg) {
        $m = [regex]::Match((Get-Content $pkg -Raw), '"version"\s*:\s*"([0-9A-Za-z\.\-]+)"')
        if ($m.Success) { return $m.Groups[1].Value }
    }
    return '0.0.0'
}

$Version = Resolve-Version
$myCreation = Get-ProcCreation $PID
$myCreationStr = if ($myCreation) { $myCreation.ToString('o') } else { (Get-Date).ToString('o') }

# --- SelfTest: verify environment without touching lock/build ---
if ($SelfTest) {
    $result = [ordered]@{
        selfTest          = $true
        pid               = $PID
        creationTime      = $myCreationStr
        projectRoot       = $ProjectRoot
        stateDir          = $StateDir
        version           = $Version
        comspec           = $env:ComSpec
        powershell        = $PSVersionTable.PSVersion.ToString()
        wmiClassAvailable = $true
        statusFile        = $StatusFile
        lockFile          = $LockFile
    }
    try { [void]([WMIClass]'Win32_Process') } catch { $result.wmiClassAvailable = $false }
    try { Write-JsonAtomic -Path (Join-Path $StateDir 'selftest.json') -Object $result } catch { }
    $result | ConvertTo-Json -Depth 4
    exit 0
}

# --- Exclusive lock acquisition (authoritative duplicate prevention) ---
$lockInfo = [ordered]@{
    pid          = $PID
    creationTime = $myCreationStr
    version      = $Version
    stateDir     = $StateDir
    startedAt    = (Get-Date).ToString('o')
    orchestrator = $MyInvocation.MyCommand.Path
    simulate     = ($SimulateSeconds -gt 0 -or [bool]$SimulateCommand)
}

$acquired = $false
while (-not $acquired) {
    try {
        $fs = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes(($lockInfo | ConvertTo-Json -Depth 5))
        $fs.Write($bytes, 0, $bytes.Length)
        $fs.Flush()
        $fs.Close()
        $acquired = $true
    } catch [System.IO.IOException] {
        $existing = Read-Lock
        if (Test-LockOwnerAlive $existing) {
            Add-Log -Path (Join-Path $StateDir 'orchestrator.log') -Text ("{0} DUPLICATE BUILD REJECTED: lock held by live PID {1} (created {2}). Exiting." -f (Get-Date -Format o), $existing.pid, $existing.creationTime)
            exit 1
        }
        $archive = "$LockFile.stale.$((Get-Date).ToString('yyyyMMddHHmmss'))"
        $moved = $false
        for ($i = 0; $i -lt 8 -and -not $moved; $i++) {
            try { Move-Item -LiteralPath $LockFile -Destination $archive -Force; $moved = $true }
            catch { Start-Sleep -Milliseconds 150 }
        }
        if (-not $moved) { Remove-Item $LockFile -Force -ErrorAction SilentlyContinue }
        Add-Log -Path (Join-Path $StateDir 'orchestrator.log') -Text ("{0} Reclaimed STALE lock (pid {1}); archived to {2}." -f (Get-Date -Format o), $(if ($existing) { $existing.pid } else { 'unknown' }), $archive)
    }
}

# --- Status object + atomic writes ---
$script:Status = [ordered]@{
    version         = $Version
    phase           = 'STARTING'
    pid             = $PID
    creationTime    = $myCreationStr
    startTime       = (Get-Date).ToString('o')
    heartbeat       = (Get-Date).ToString('o')
    finishTime      = $null
    exitCode        = $null
    message         = ''
    simulate        = ($SimulateSeconds -gt 0 -or [bool]$SimulateCommand)
    installerPath   = ''
    installerSize   = $null
    installerSha256 = ''
    installerVersion = ''
}

function Write-Status {
    param(
        [string]$Phase,
        [int]$ExitCode,
        [string]$Message = '',
        $Extra = $null,
        [switch]$Terminal
    )
    $script:Status.phase     = $Phase
    $script:Status.heartbeat = (Get-Date).ToString('o')
    if ($PSBoundParameters.ContainsKey('ExitCode')) { $script:Status.exitCode = $ExitCode }
    if ($Message) { $script:Status.message = $Message }
    if ($Extra) {
        # BETA 0.1.19 — FIX. `$Extra.PSObject.Properties.Name` on an [ordered]@{}
        # dictionary does NOT enumerate its keys: PowerShell surfaces the IDictionary
        # ADAPTER properties instead (Count, IsReadOnly, Keys, Values, IsFixedSize,
        # SyncRoot, IsSynchronized). The loop below therefore wrote
        # `Status['Count'] = 4`, `Status['Keys'] = ...` and never touched
        # `installerPath`, which is why every finished build reported an installer
        # with an empty path/size/sha256/version. Enumerating the dictionary's own
        # Keys handles the shape the caller actually passes; the property list is
        # the fallback for a plain object.
        if ($Extra -is [System.Collections.IDictionary]) {
            foreach ($k in @($Extra.Keys)) { $script:Status[$k] = $Extra[$k] }
        } else {
            foreach ($p in $Extra.PSObject.Properties) { $script:Status[$p.Name] = $p.Value }
        }
    }
    if ($PSBoundParameters.ContainsKey('Phase') -and ($Phase -match '^COMPLETED$|^FAILED')) {
        $script:Status.finishTime = (Get-Date).ToString('o')
    }
    # Status persistence must never abort the build: retries above cover transient
    # locks; if it still fails we log and continue.
    try {
        Write-JsonAtomic -Path $StatusFile -Object $script:Status
    } catch {
        Add-Log -Path $OrchestratorLog -Text ("{0} WARNING: could not persist status ({1}): {2}" -f (Get-Date).ToString('o'), $Phase, $_.Exception.Message)
    }
}

# --- Phase runner: start, poll with heartbeat, read logs, return exit code ---
$script:CurrentPhase = 'STARTING'
function Invoke-Phase {
    param([string]$Name, [string]$Command, [string]$LogPath, [string]$WorkDir)

    Add-Log -Path $LogPath -Text ("=== [{0}] COMMAND: {1} ===" -f (Get-Date -Format o), $Command)
    $so  = [System.IO.Path]::GetTempFileName()
    $se  = [System.IO.Path]::GetTempFileName()
    $rc  = [System.IO.Path]::GetTempFileName()
    $bat = [System.IO.Path]::GetTempFileName() + '.cmd'
    # Start-Process -PassThru does not populate ExitCode reliably; capture the
    # child's exit code via a wrapper that writes %ERRORLEVEL% to a file.
    Set-Content -Path $bat -Encoding ascii -Value @(
        '@echo off',
        ('call ' + $Command),
        'set RC=%ERRORLEVEL%',
        ('> "' + $rc + '" echo %RC%'),
        'exit /b %RC%'
    )
    try {
        $proc = Start-Process -FilePath $env:ComSpec -ArgumentList '/d', '/c', ('"' + $bat + '"') -WorkingDirectory $WorkDir `
            -RedirectStandardOutput $so -RedirectStandardError $se -WindowStyle Hidden -PassThru
        $lastBeat = Get-Date
        while (-not $proc.HasExited) {
            Start-Sleep -Seconds 2
            $proc.Refresh()
            if (((Get-Date) - $lastBeat).TotalSeconds -ge $HeartbeatSeconds) {
                $script:CurrentPhase = $Name
                Write-Status -Phase $Name
                $lastBeat = Get-Date
            }
        }
        $proc.WaitForExit()
        $raw = (Get-Content $rc -Raw -ErrorAction SilentlyContinue)
        $exit = $null
        if ($raw -ne $null -and $raw.Trim() -match '^-?\d+$') { $exit = [int]$raw.Trim() }
        if ($exit -eq $null) { try { $exit = $proc.ExitCode } catch { $exit = $null } }
        if ($exit -eq $null) { $exit = 1 }
        $out = Get-Content $so -Raw -ErrorAction SilentlyContinue
        $err = Get-Content $se -Raw -ErrorAction SilentlyContinue
        if ($out) { Add-Log -Path $LogPath -Text $out }
        if ($err) { Add-Log -Path $LogPath -Text $err }
        Add-Log -Path $LogPath -Text ("=== [{0}] EXIT {1} ===" -f (Get-Date -Format o), $exit)
        return $exit
    } finally {
        Remove-Item $so, $se, $rc, $bat -Force -ErrorAction SilentlyContinue
    }
}

function Test-Installer {
    param([string]$Ver, [datetime]$Since)
    $installer = Join-Path $ProjectRoot ("src-tauri\target\release\bundle\nsis\Dizer Trader_{0}_x64-setup.exe" -f $Ver)
    if (-not (Test-Path $installer)) {
        return [pscustomobject]@{ ok = $false; reason = "installer not found: $installer" }
    }
    $f = Get-Item $installer
    if ($f.LastWriteTime -lt $Since.AddMinutes(-5)) {
        return [pscustomobject]@{ ok = $false; reason = "installer is older than this run (stale): $($f.LastWriteTime.ToString('o'))" }
    }
    $sha = (Get-FileHash $installer -Algorithm SHA256).Hash
    $vi  = $f.VersionInfo
    $iv  = if ($vi.ProductVersion) { $vi.ProductVersion } else { $vi.FileVersion }
    $ok  = ($iv -and $iv -like "*$Ver*")
    return [pscustomobject]@{
        ok               = $ok
        reason           = if ($ok) { '' } else { "installer version mismatch: '$iv' does not contain '$Ver'" }
        installerPath    = $f.FullName
        installerSize    = $f.Length
        installerSha256  = $sha
        installerVersion = $iv
    }
}

$script:RunStart = (Get-Date)
Write-Status -Phase 'STARTING'

try {
    if ($SimulateSeconds -gt 0 -or $SimulateCommand) {
        $cmd = if ($SimulateCommand) { $SimulateCommand } else { "ping -n $SimulateSeconds 127.0.0.1 >nul" }
        if ($SimulateFail -and -not $SimulateCommand) { $cmd = "$cmd & cmd /c exit 42" }
        $script:CurrentPhase = 'SIMULATE'
        Write-Status -Phase 'SIMULATE'
        $exit = Invoke-Phase -Name 'SIMULATE' -Command $cmd -LogPath (Join-Path $StateDir 'simulate.log') -WorkDir $ProjectRoot
        if ($exit -eq 0) { Write-Status -Phase 'COMPLETED' -ExitCode 0 }
        else { Write-Status -Phase 'FAILED_TAURI_BUILD' -ExitCode $exit -Message "simulated failure exit $exit" }
        exit $exit
    }

    $script:CurrentPhase = 'CARGO_CHECK'
    Write-Status -Phase 'CARGO_CHECK'
    $p1 = Invoke-Phase -Name 'CARGO_CHECK' `
        -Command 'cargo check --release --bin dizer-trader --manifest-path src-tauri/Cargo.toml --message-format=json' `
        -LogPath (Join-Path $StateDir 'phase1_cargo_check.log') -WorkDir $ProjectRoot
    if ($p1 -ne 0) {
        Write-Status -Phase 'FAILED_CARGO_CHECK' -ExitCode $p1 -Message "cargo check exited $p1"
        exit $p1
    }

    $script:CurrentPhase = 'TAURI_BUILD'
    Write-Status -Phase 'TAURI_BUILD'
    $p2 = Invoke-Phase -Name 'TAURI_BUILD' -Command 'npm run tauri build -- --bundles nsis' `
        -LogPath (Join-Path $StateDir 'phase2_tauri_build.log') -WorkDir $ProjectRoot
    if ($p2 -ne 0) {
        Write-Status -Phase 'FAILED_TAURI_BUILD' -ExitCode $p2 -Message "tauri build exit $p2"
        exit $p2
    }

    $script:CurrentPhase = 'VERIFYING'
    Write-Status -Phase 'VERIFYING'
    $v = Test-Installer -Ver $Version -Since $script:RunStart
    if (-not $v.ok) {
        Write-Status -Phase 'FAILED_VERIFY' -ExitCode 1 -Message $v.reason
        exit 1
    }
    Write-Status -Phase 'COMPLETED' -ExitCode 0 -Extra ([ordered]@{
        installerPath    = $v.installerPath
        installerSize    = $v.installerSize
        installerSha256  = $v.installerSha256
        installerVersion = $v.installerVersion
        message          = 'verified'
    })

    # Beta 0.1.20 — auto-install is OFF by default. Builds always end at
    # COMPLETED_INSTALL_SKIPPED unless the caller explicitly opts in with
    # -NoAutoInstall:$false (or DIZER_AUTO_INSTALL=1). This prevents an automatic
    # install+launch from running after every build, which was the root cause of the
    # "app is not running" reports when the automation session was replaced.
    # The auto-install scripts are preserved and can be run manually:
    #   .\scripts\auto-install.ps1 -Version 0.1.20 -WhatIf   (dry-run, safe)
    #   .\scripts\auto-install.ps1 -Version 0.1.20 -LaunchOnly (re-launch installed)
    # without rebuilding or re-running the build pipeline.
    if (-not $NoAutoInstall -and $env:DIZER_AUTO_INSTALL -ne '1') {
        Write-Status -Phase 'COMPLETED_INSTALL_SKIPPED' -ExitCode 0 -Message 'auto-install disabled (default)'
        Add-Log -Path $OrchestratorLog -Text ("{0} Auto-install skipped (default). Installer: {1}" -f (Get-Date -Format o), $v.installerPath)
        exit 0
    }

    # Explicit opt-in: only runs when the caller truly wants it.
    Write-Status -Phase 'AUTO_INSTALLING' -Message "installing $Version (opt-in)"
    $autoInstaller = Join-Path $PSScriptRoot 'auto-install.ps1'
    Add-Log -Path $OrchestratorLog -Text ("{0} Launching auto-install for {1} (verified sha256 {2})" -f (Get-Date -Format o), $Version, $v.installerSha256)
    try {
        # The installer is already verified above, so its sha256 is passed
        # explicitly: auto-install re-checks the artifact before touching anything.
        $ai = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
            -File $autoInstaller `
            -Version $Version `
            -StateDir $StateDir `
            -ExpectedSha256 $v.installerSha256 `
            -Verified
        $aiExit = $LASTEXITCODE
        Add-Log -Path $OrchestratorLog -Text (($ai | ForEach-Object { "auto-install> $_" }) -join "`n")
        Add-Log -Path $OrchestratorLog -Text ("{0} auto-install exit {1}" -f (Get-Date -Format o), $aiExit)
        if ($aiExit -eq 0) {
            Write-Status -Phase 'COMPLETED_INSTALLED' -ExitCode 0 -Message "installed and launched $Version"
            Add-Log -Path $OrchestratorLog -Text ("{0} BUILD -> INSTALL -> LAUNCH complete for {1}" -f (Get-Date -Format o), $Version)
            exit 0
        }
        Write-Status -Phase 'COMPLETED_INSTALL_FAILED' -ExitCode 0 -Message "build verified but auto-install exited $aiExit"
        Add-Log -Path $OrchestratorLog -Text ("{0} WARNING: build verified but auto-install FAILED (exit {1}). The installer remains at {2}" -f (Get-Date -Format o), $aiExit, $v.installerPath)
        exit 0
    } catch {
        $msg = "auto-install threw: $($_.Exception.Message)"
        Add-Log -Path $OrchestratorLog -Text ("{0} WARNING: {1}" -f (Get-Date -Format o), $msg)
        Write-Status -Phase 'COMPLETED_INSTALL_FAILED' -ExitCode 0 -Message $msg
        exit 0
    }

} catch {
    $msg = $_.Exception.Message
    $ts = Get-Date -Format o
    Add-Log -Path (Join-Path $StateDir 'build_output.log') -Text ("$ts EXCEPTION: $msg")
    Write-Status -Phase 'FAILED_EXCEPTION' -ExitCode 1 -Message $msg
    exit 1

} finally {
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
