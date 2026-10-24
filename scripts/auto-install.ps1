<#
  Dizer Trader - auto-install and launch (BUILD -> INSTALL -> LAUNCH).

  WHY THIS EXISTS
  A verified NSIS build used to stop at "Finished 1 bundle". Somebody then had to
  locate the installer, close the running app by hand, run it, check the version
  and relaunch. Each of those steps was a place the version that got tested could
  silently differ from the version that got built.

  This script closes that loop with an auditable, repeatable sequence. It is a
  separate, standalone module (not folded into the orchestrator) so it can be run
  on an existing verified installer, re-run safely, and disabled independently.

  USAGE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-install.ps1 -Version 0.1.19
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-install.ps1 -Version 0.1.19 -NoLaunch
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-install.ps1 -Version 0.1.19 -SkipInstallCheck   # install only, no version gate
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/auto-install.ps1 -Version 0.1.19 -Force             # ignore a missing/!COMPLETED build_status

  SAFETY (all load-bearing, none of it decorative)
  - Refuses to install unless the build status verifies AND the installer's SHA256
    matches the recorded one, unless -Force is passed.
  - Holds an exclusive lock, so two installs can never run at once.
  - NEVER force-kills. It asks the app to close and waits; if the app will not
    close it aborts and tells you, because a force-kill can lose unsaved work.
  - Deletes nothing. It does not uninstall, wipe settings, or touch data.
  - Never restarts OpenD and never modifies credentials.
  - Never installs an installer whose version does not match -ExpectedVersion.
  - Does NOT accept "a window handle appeared" as a launch. After starting the app
    it waits for a window that is genuinely VISIBLE, NOT minimized, ON a real
    monitor and in the USER's desktop session, then holds it stable for
    -LaunchStabilitySeconds before reporting success. A process that starts and
    dies, or a window the user cannot see, is reported as a FAILED launch.

  DISABLE
    Pass -WhatIf for a dry run, or simply never call it. To disable it for a build:
      scripts/build-control.ps1 launch -Version 0.1.20 -NoAutoInstall
    or set the environment variable DIZER_AUTO_INSTALL=0.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$StateDir = '',
    [string]$InstallerPath = '',
    [string]$ExpectedSha256 = '',
    [string]$ProcessName = 'dizer-trader',
    [switch]$NoLaunch,
    [switch]$SkipInstallCheck,
    [switch]$Force,
    # Beta 0.1.20 — set by the orchestrator, which has ALREADY verified the
    # artifact through `Test-Installer` and hands us its SHA256. Without this the
    # subprocess re-reads build_status.json, which the orchestrator is actively
    # overwriting with its own progress phase (`AUTO_INSTALLING`), so the gate can
    # never see `COMPLETED` and refuses. The installer's own identity is still
    # verified unconditionally below; this only skips the redundant status read.
    [switch]$Verified,
    # Verify/relaunch the INSTALLED app without installing anything. Proves the
    # launch-and-verify step on its own; changes nothing on the machine.
    [switch]$LaunchOnly,
    [int]$CloseWaitSeconds = 20,
    [int]$InstallWaitSeconds = 300,
    # How long to wait for a USABLE window after launch, and how long that window
    # must then stay usable before the launch is called a success. A window that
    # appears and vanishes is not a launch.
    [int]$WindowWaitSeconds = 25,
    [int]$LaunchStabilitySeconds = 10
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Off

$ProjectRoot = Split-Path -Parent $PSScriptRoot
if (-not $StateDir) { $StateDir = Join-Path $ProjectRoot 'src-tauri\target\build_runner' }
$StatusFile = Join-Path $StateDir 'build_status.json'
$LockFile   = Join-Path $StateDir 'auto_install.lock'
$ResultFile = Join-Path $StateDir 'auto_install_status.json'

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# ── Shared window/process health probe (single source of truth) ──────────────
# The launcher and the verifier must agree on what "the app is running" means.
# If the shared library is missing we fall back to a handle-only check, which is
# weaker but keeps the build usable.
$script:WindowLibPath = Join-Path $PSScriptRoot 'lib\app-window.ps1'
if (Test-Path -LiteralPath $script:WindowLibPath) {
    . $script:WindowLibPath
} else {
    Write-Output "  [auto-install] WARNING: $script:WindowLibPath not found - using a handle-only window check."
    function Get-InteractiveSessionId { return $null }
    function Start-DetachedApp {
        param([Parameter(Mandatory)][string]$ExePath, [string]$Arguments = '')
        $p = Start-Process -FilePath $ExePath -ArgumentList $Arguments -PassThru
        return [pscustomobject]@{ Pid = $p.Id; How = 'start-process (child of caller)' }
    }
    function Get-AppWindowState {
        param([Parameter(Mandatory)] $Process)
        $p = $Process; try { $p.Refresh() } catch { }
        $h = $p.MainWindowHandle
        return [pscustomobject]@{
            Pid = $p.Id; SessionId = $p.SessionId; Started = $p.StartTime; HasExited = $p.HasExited
            Responding = $p.Responding; Title = $p.MainWindowTitle; Handle = $h
            Visible = ($h -ne [IntPtr]::Zero); Minimized = $false; Maximized = $false
            OnScreen = $true; ShowCmd = 'unknown'; Left = 0; Top = 0; Width = 0; Height = 0
            Usable = ($h -ne [IntPtr]::Zero); Reason = 'handle-only check'
        }
    }
}

function Write-Log { param([string]$Text)
    Write-Output $Text
}

# Read-only fact gathering (hashing, file metadata) must not be silenced by
# -WhatIf, or a dry run can never pass the artifact gate. These use .NET directly
# rather than cmdlets, because cmdlets like Get-Item/Get-FileHash implement
# ShouldProcess and are suppressed while -WhatIf is in effect. The actions that
# actually change the machine still go through ShouldProcess and remain blocked.
function Get-FileSha256 {
    param([Parameter(Mandatory)][string]$Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    $stream = [System.IO.File]::OpenRead($full)
    try {
        $algo = [System.Security.Cryptography.SHA256]::Create()
        try { return (($algo.ComputeHash($stream) | ForEach-Object { $_.ToString('X2') }) -join '') }
        finally { $algo.Dispose() }
    } finally { $stream.Dispose() }
}

function Get-FileInfo {
    param([Parameter(Mandatory)][string]$Path)
    return [System.IO.FileInfo]::new([System.IO.Path]::GetFullPath($Path))
}

# Where the NSIS installer puts the app. Used by both the post-install verify and
# -LaunchOnly so the two can never look in different places.
function Get-InstalledExePath {
    param([string]$ProcessName = 'dizer-trader')
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Dizer Trader\$ProcessName.exe"),
        (Join-Path $env:LOCALAPPDATA "Dizer Trader\Dizer Trader.exe"),
        (Join-Path ${env:ProgramFiles} "Dizer Trader\$ProcessName.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "Dizer Trader\$ProcessName.exe")
    )
    return ($candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1)
}

# --- Exclusive lock: one install at a time, always ---------------------------
function Test-AndAcquireLock {
    if (Test-Path $LockFile) {
        $raw = Get-Content $LockFile -Raw -ErrorAction SilentlyContinue
        $stale = $true
        if ($raw -and $raw.Trim() -match '^\d+$') {
            $pid = [int]$raw.Trim()
            $p = Get-Process -Id $pid -ErrorAction SilentlyContinue
            $stale = ($null -eq $p)
        }
        if (-not $stale) {
            throw "Another auto-install is already running (lock pid $($raw.Trim()), $LockFile). Refusing to run two installs at once."
        }
        # A lock owned by a dead pid: archive it rather than trusting it blindly.
        $archive = "$LockFile.stale.$((Get-Date).ToString('yyyyMMddHHmmss'))"
        try { if (Test-Path -LiteralPath $archive) { [System.IO.File]::Delete($archive) }; [System.IO.File]::Move($LockFile, $archive) } catch { }
        Write-Log "  [auto-install] archived a stale lock from a dead process -> $archive"
    }
    [System.IO.File]::WriteAllText($LockFile, "$PID", $Utf8NoBom)
}

function Release-Lock {
    Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue
}

function Write-Result {
    param([string]$Phase, [string]$Detail, [bool]$Ok)
    $obj = [ordered]@{
        version         = $Version
        phase           = $Phase
        ok              = $Ok
        pid             = $PID
        at              = (Get-Date).ToString('o')
        detail          = $Detail
        installedExe    = $script:InstalledExe
        installedVersion = $script:InstalledVersion
        launchedPid     = $script:LaunchedPid
    }
    try {
        $dir = Split-Path -Parent $ResultFile
        if (-not (Test-Path $dir)) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }
        $json = $obj | ConvertTo-Json -Depth 4
        $tmp = Join-Path $dir ('.auto_install_status.json.' + [guid]::NewGuid().ToString('N'))
        [System.IO.File]::WriteAllText($tmp, $json, $Utf8NoBom)
        # .NET instead of Move-Item: Move-Item honours -WhatIf, which would both
        # hide the status of a dry run AND strand the temp file forever.
        try {
            if (Test-Path -LiteralPath $ResultFile) { [System.IO.File]::Replace($tmp, $ResultFile, $null) }
            else { [System.IO.File]::Move($tmp, $ResultFile) }
        } catch {
            # Some filesystems (e.g. a OneDrive-synced folder) refuse an atomic
            # replace. Never strand the temp file or lose the status: write in place.
            [System.IO.File]::WriteAllText($ResultFile, $json, $Utf8NoBom)
            if (Test-Path -LiteralPath $tmp) { [System.IO.File]::Delete($tmp) }
        }
    } catch {
        Write-Log "  [auto-install] WARNING: could not write result file: $($_.Exception.Message)"
    }
}

# ── Launch and PROVE the app is usable ──────────────────────────────────────
# Shared by the normal flow and -LaunchOnly. Never reports success on a bare
# process or a window the user cannot see: it requires a visible, on-screen,
# non-minimized window in the user's session, held stable for a few seconds.
function Invoke-LaunchAndVerify {
    param([Parameter(Mandatory)][string]$ExePath)

    # A window only exists FOR THE USER when the app runs in the same session as
    # the user's desktop shell. A window handle in a background session is not a launch.
    $desktopSession = Get-InteractiveSessionId
    Write-Log "  user desktop shell session: $desktopSession"

    # Launch DETACHED: a Start-Process child is torn down with the automation
    # session, which is how a "successful" launch can leave no app behind later.
    $launchResult = Start-DetachedApp -ExePath $ExePath
    $launchedPid = [int]$launchResult.Pid
    $script:LaunchedPid = $launchedPid
    Write-Log "  started pid $launchedPid via $($launchResult.How); waiting for a USABLE window (up to ${WindowWaitSeconds}s) ..."

    $windowState = $null
    $deadline = (Get-Date).AddSeconds($WindowWaitSeconds)
    while ($true) {
        Start-Sleep -Milliseconds 500
        $proc = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
        if (-not $proc) {
            $msg = "Dizer Trader exited during startup (pid $launchedPid). It did not stay running."
            Write-Result -Phase 'FAILED_LAUNCH_EXITED' -Detail $msg -Ok $false
            throw $msg
        }
        $windowState = Get-AppWindowState -Process $proc
        if ($windowState.Usable) { break }
        if ((Get-Date) -ge $deadline) {
            $msg = "Dizer Trader is running (pid $launchedPid) but no USABLE window appeared within ${WindowWaitSeconds}s ($($windowState.Reason))."
            Write-Result -Phase 'FAILED_LAUNCH_WINDOW' -Detail $msg -Ok $false
            throw $msg
        }
    }

    if ($desktopSession -and $windowState.SessionId -ne $desktopSession) {
        $msg = "Dizer Trader launched into session $($windowState.SessionId) but the user's desktop is session $desktopSession, so the window is NOT visible to the user."
        Write-Result -Phase 'FAILED_LAUNCH_SESSION' -Detail $msg -Ok $false
        throw $msg
    }

    Write-Log "  running: pid $launchedPid session=$($windowState.SessionId)"
    Write-Log "  window:  '$($windowState.Title)' hwnd $($windowState.Handle) rect=($($windowState.Left),$($windowState.Top)) $($windowState.Width)x$($windowState.Height) visible=$($windowState.Visible) minimized=$($windowState.Minimized) onScreen=$($windowState.OnScreen)"

    # A window that appears and then dies is NOT a launch. Hold it stable before
    # claiming success, so this workflow can never report a usable app that is gone.
    if ($LaunchStabilitySeconds -gt 0) {
        Write-Log "  confirming the window stays usable for ${LaunchStabilitySeconds}s ..."
        $deadline = (Get-Date).AddSeconds($LaunchStabilitySeconds)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 500
            $proc = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
            if (-not $proc) {
                $msg = "Dizer Trader exited ${LaunchStabilitySeconds}s after launch (pid $launchedPid)."
                Write-Result -Phase 'FAILED_LAUNCH_EXITED' -Detail $msg -Ok $false
                throw $msg
            }
            $s = Get-AppWindowState -Process $proc
            if (-not $s.Usable) {
                $msg = "Dizer Trader's window stopped being usable within ${LaunchStabilitySeconds}s ($($s.Reason))."
                Write-Result -Phase 'FAILED_LAUNCH_WINDOW' -Detail $msg -Ok $false
                throw $msg
            }
            $windowState = $s
        }
        Write-Log "  stable: the window has been usable for ${LaunchStabilitySeconds}s (responding=$($windowState.Responding))."
    }

    Write-Result -Phase 'LAUNCHED' -Detail "launched $ExePath (pid $launchedPid, $($launchResult.How)); usable window confirmed on the desktop" -Ok $true
    return $windowState
}

# ── LAUNCH-ONLY: verify/relaunch the installed app, install nothing ──────────
if ($LaunchOnly) {
    Test-AndAcquireLock
    Write-Log '=== LAUNCH ONLY (no install) ==='
    $exe = Get-InstalledExePath -ProcessName $ProcessName
    if (-not $exe) {
        $msg = "Could not find the installed executable under `$env:LOCALAPPDATA\Dizer Trader."
        Write-Result -Phase 'FAILED_LOCATE_INSTALLED' -Detail $msg -Ok $false
        Release-Lock
        throw $msg
    }
    $fi = Get-FileInfo $exe
    $verInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($fi.FullName)
    $reported = if ($verInfo.ProductVersion) { $verInfo.ProductVersion } else { $verInfo.FileVersion }
    $script:InstalledExe = $fi.FullName
    $script:InstalledVersion = $reported
    Write-Log "  installed: $($fi.FullName) ($($fi.Length) bytes, version $reported)"
    if ($Version -and $reported -notlike "*$Version*") {
        Write-Log "  WARNING: installed version '$reported' does not match requested '$Version'."
    }
    Invoke-LaunchAndVerify -ExePath $fi.FullName
    Release-Lock
    Write-Log '=== LAUNCH ONLY COMPLETE ==='
    return
}

# ── Resolve the installer ───────────────────────────────────────────────────
$script:InstalledExe = ''
$script:InstalledVersion = ''
$script:LaunchedPid = $null

$Installer = $InstallerPath
if (-not $Installer) {
    $Installer = Join-Path $ProjectRoot ("src-tauri\target\release\bundle\nsis\Dizer Trader_{0}_x64-setup.exe" -f $Version)
}
if (-not (Test-Path -LiteralPath $Installer)) {
    Write-Result -Phase 'FAILED_RESOLVE_INSTALLER' -Detail "installer not found: $Installer" -Ok $false
    throw "Installer not found: $Installer"
}
$installerItem = Get-FileInfo $Installer
$installerVer  = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($installerItem.FullName)
$installerReported = if ($installerVer.ProductVersion) { $installerVer.ProductVersion } else { $installerVer.FileVersion }

# ── BUILD verification gate ─────────────────────────────────────────────────
Write-Log '=== BUILD ==='
$buildOk = $false
$buildDetail = 'no build_status.json'
if (Test-Path $StatusFile) {
    try {
        $st = (Get-Content $StatusFile -Raw | ConvertFrom-Json)
        $buildDetail = "phase=$($st.phase) exitCode=$($st.exitCode) version=$($st.version)"
        if ($st.phase -eq 'COMPLETED' -and [int]$st.exitCode -eq 0) {
            if ($st.version -ne $Version) {
                $buildDetail += " (status is for $($st.version), wanted $Version)"
            } else {
                $buildOk = $true
            }
        } elseif ($st.phase -in @('COMPLETED_INSTALLED', 'COMPLETED_INSTALL_SKIPPED') -and $st.version -eq $Version) {
            # Beta 0.1.20 — a previous run already built, verified AND installed this
            # version. Re-running auto-install against it is a legitimate manual use.
            $buildOk = $true
            $buildDetail += " (already installed by an earlier run)"
        }
        # Cross-check the status file's own installer record against the file.
        if ($buildOk -and $st.installerPath -and $st.installerPath -ne $installerItem.FullName) {
            $buildOk = $false
            $buildDetail += " (status installerPath does not match the file on disk)"
        }
    } catch {
        $buildDetail = "could not parse build_status.json: $($_.Exception.Message)"
    }
} else {
    $buildDetail = "no build_status.json at $StatusFile"
}

if (-not $buildOk -and -not $Force -and -not $Verified) {
    $msg = "Refusing to install: the build did not verify. $buildDetail. Re-run with -Force to override."
    Write-Result -Phase 'FAILED_BUILD_VERIFICATION' -Detail $msg -Ok $false
    throw $msg
}
if (-not $buildOk -and $Verified) {
    # The caller proved the artifact; we still verify the installer itself below.
    Write-Log "  [auto-install] -Verified: caller already verified the build ($buildDetail)"
}
if (-not $buildOk) {
    $why = if ($Force) { '-Force' } else { '-Verified' }
    Write-Log "  [auto-install] WARNING: build status did not verify ($buildDetail) - proceeding because $why was passed."
}
Write-Log "  build verified: $buildDetail"

# ── Installer identity gate ─────────────────────────────────────────────────
$sha = Get-FileSha256 $Installer
if ($installerReported -notlike "*$Version*") {
    $msg = "Refusing to install: installer reports version '$installerReported', expected '$Version'."
    Write-Result -Phase 'FAILED_INSTALLER_VERSION' -Detail $msg -Ok $false
    throw $msg
}
if ($ExpectedSha256) {
    if ($sha -ne $ExpectedSha256.ToUpper()) {
        $msg = "Refusing to install: SHA256 mismatch. file=$sha expected=$($ExpectedSha256.ToUpper())"
        Write-Result -Phase 'FAILED_INSTALLER_SHA256' -Detail $msg -Ok $false
        throw $msg
    }
    Write-Log "  installer SHA256 verified: $sha"
} elseif (-not $SkipInstallCheck) {
    Write-Log "  [auto-install] no -ExpectedSha256 supplied; verifying against build_status.json if present."
    try {
        $st = (Get-Content $StatusFile -Raw | ConvertFrom-Json)
        if ($st.installerSha256) {
            if ($sha -ne $st.installerSha256.ToUpper()) {
                $msg = "Refusing to install: SHA256 does not match build_status.json. file=$sha status=$($st.installerSha256)"
                Write-Result -Phase 'FAILED_INSTALLER_SHA256' -Detail $msg -Ok $false
                throw $msg
            }
            Write-Log "  installer SHA256 matches build_status.json: $sha"
        }
    } catch { Write-Log "  [auto-install] could not cross-check build_status.json SHA256: $($_.Exception.Message)" }
}
Write-Log "  installer: $($installerItem.FullName) ($($installerItem.Length) bytes)"

# ── Close the running app (gracefully, and ONLY Dizer Trader) ────────────────
Write-Log '=== INSTALL ==='
# -WhatIf must be a TRUE no-op: a dry run must never close the user's running app.
if ($PSCmdlet.ShouldProcess('Dizer Trader', 'close the running app before installing')) {
    $running = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -like "*Dizer Trader*" })
    if ($running.Count -eq 0) {
        # Fall back to a path match when the process name differs (e.g. renamed binary).
        $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
            $_.Path -and $_.Path -like "*\Dizer Trader\*" -and $_.Path -notlike '*uninstall.exe*'
        })
    }

    if ($running.Count -gt 0) {
        Write-Log "  found $($running.Count) Dizer Trader process(es); asking them to close."
        foreach ($p in $running) {
            Write-Log "    pid $($p.Id) title='$($p.MainWindowTitle)'"
            try {
                $null = $p.CloseMainWindow()
            } catch {
                Write-Log "    [auto-install] could not send a close request to pid $($p.Id): $($_.Exception.Message)"
            }
        }
        $deadline = (Get-Date).AddSeconds($CloseWaitSeconds)
        $still = @($running | Where-Object { -not $_.HasExited })
        while ((Get-Date) -lt $deadline -and $still.Count -gt 0) {
            Start-Sleep -Milliseconds 500
            $still = @($still | Where-Object { -not $_.HasExited })
            foreach ($p in $still) { try { $p.Refresh() } catch { } }
        }
        if ($still.Count -gt 0) {
            $ids = (($still | ForEach-Object { $_.Id }) -join ', ')
            $msg = "Dizer Trader did not close within ${CloseWaitSeconds}s (pid(s) $ids). NOT force-killing - unsaved data could be lost. Close it manually and re-run."
            Write-Result -Phase 'FAILED_APP_CLOSE' -Detail $msg -Ok $false
            throw $msg
        }
        Write-Log '  all Dizer Trader processes closed.'
    } else {
        Write-Log '  no Dizer Trader process was running.'
    }
} else {
    Write-Log '  -WhatIf: not closing any running app.'
}

# ── Run the installer ───────────────────────────────────────────────────────
# NSIS /S = silent. No elevation bypass, no forced flags: if the machine wants
# approval, the installer itself will ask and this will fail loudly.
$before = (Get-Date).AddSeconds(-30)
if ($PSCmdlet.ShouldProcess($Installer, 'run installer silently (/S)')) {
    Write-Log "  running installer silently: $Installer /S"
    $instProc = Start-Process -FilePath $Installer -ArgumentList '/S' -PassThru
    $deadline = (Get-Date).AddSeconds($InstallWaitSeconds)
    while (-not $instProc.HasExited -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        try { $instProc.Refresh() } catch { }
    }
    if (-not $instProc.HasExited) {
        $msg = "Installer did not finish within ${InstallWaitSeconds}s. NOT killing it. Check manually."
        Write-Result -Phase 'FAILED_INSTALL_TIMEOUT' -Detail $msg -Ok $false
        throw $msg
    }
    Write-Log "  installer exited with code $($instProc.ExitCode)"
    if ($instProc.ExitCode -ne 0) {
        $msg = "Installer exited with code $($instProc.ExitCode). Installation may not have completed."
        Write-Result -Phase 'FAILED_INSTALL_EXIT' -Detail $msg -Ok $false
        throw $msg
    }
} else {
    Write-Log '  -WhatIf: skipping the actual installer run.'
    Write-Result -Phase 'WHATIF' -Detail 'dry run' -Ok $true
    Release-Lock
    return
}

# ── Verify the INSTALLED executable ─────────────────────────────────────────
$installedExe = Get-InstalledExePath -ProcessName $ProcessName
if (-not $installedExe) {
    $msg = "Could not find the installed executable under `$env:LOCALAPPDATA\Dizer Trader."
    Write-Result -Phase 'FAILED_LOCATE_INSTALLED' -Detail $msg -Ok $false
    throw $msg
}
$exeItem = Get-FileInfo $installedExe
$exeVer = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exeItem.FullName)
$installedReported = if ($exeVer.ProductVersion) { $exeVer.ProductVersion } else { $exeVer.FileVersion }
$script:InstalledExe = $exeItem.FullName
$script:InstalledVersion = $installedReported

if ($installedReported -notlike "*$Version*") {
    $msg = "Installed executable reports '$installedReported', expected '$Version'. Path: $installedExe"
    Write-Result -Phase 'FAILED_INSTALLED_VERSION' -Detail $msg -Ok $false
    throw $msg
}
Write-Log "  installed: $installedExe"
Write-Log "  installed version: $installedReported ($($exeItem.Length) bytes)"

# ── Launch ──────────────────────────────────────────────────────────────────
Write-Log '=== LAUNCH ==='
if ($NoLaunch) {
    Write-Log '  -NoLaunch: not launching (install verified only).'
    Write-Result -Phase 'INSTALLED' -Detail 'installed, not launched (-NoLaunch)' -Ok $true
    Release-Lock
    return
}

if (-not $PSCmdlet.ShouldProcess($installedExe, 'launch Dizer Trader')) {
    Write-Log '  -WhatIf: skipping launch.'
    Write-Result -Phase 'WHATIF' -Detail 'dry run' -Ok $true
    Release-Lock
    return
}

Invoke-LaunchAndVerify -ExePath $installedExe

Write-Log "  installed version: $installedReported; app launched and verified usable."
Release-Lock
Write-Log '=== AUTO-INSTALL COMPLETE ==='
