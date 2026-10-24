<#
  Dizer Trader - verify a USABLE, VISIBLE application window exists.

  Answers the question "is the app actually there for the user?" rather than
  "is there a process?". Exit codes:

    0  a visible, on-screen, non-minimized, responsive window exists
    2  no Dizer Trader process is running
    3  a process is running but its window is not usable
       (hidden, minimized, off-screen, too small, or the process has exited)

  EXAMPLES
    scripts\verify-app-window.ps1
    scripts\verify-app-window.ps1 -ExpectVersion 0.1.20
    scripts\verify-app-window.ps1 -StabilitySeconds 30
#>
[CmdletBinding()]
param(
    [string]$ProcessName = 'dizer-trader',
    [string]$ExpectVersion,           # optional: also require the running exe version
    [int]$StabilitySeconds = 0         # optional: re-check after this many seconds
)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\lib\app-window.ps1"

function Fail([int]$code, [string]$msg) { Write-Output "VERDICT: $msg"; exit $code }

$desktopSession = Get-InteractiveSessionId
Write-Output "desktop shell session (explorer.exe) : $desktopSession"

$procs = @(Get-DizerProcesses -ProcessName $ProcessName)
if ($procs.Count -eq 0) { Fail 2 "NO PROCESS - $ProcessName is not running" }

$anyUsable = $false
foreach ($p in $procs) {
    $st = Get-AppWindowState -Process $p
    $ver = '?'
    try { $ver = (Get-Item -LiteralPath $p.Path -ErrorAction Stop).VersionInfo.FileVersion } catch { }
    $started = if ($st.Started) { $st.Started.ToString('HH:mm:ss') } else { '?' }
    Write-Output ("pid={0} session={1} started={2} responding={3} version={4}" -f `
        $st.Pid, $st.SessionId, $started, $st.Responding, $ver)
    Write-Output ("   window: handle={0} visible={1} minimized={2} maximized={3} showCmd={4} rect=({5},{6}) {7}x{8} onScreen={9}" -f `
        $st.Handle, $st.Visible, $st.Minimized, $st.Maximized, $st.ShowCmd, $st.Left, $st.Top, $st.Width, $st.Height, $st.OnScreen)
    Write-Output ("   title : '{0}'" -f $st.Title)
    if ($st.Usable) {
        Write-Output '   -> USABLE'
        $anyUsable = $true
    } else {
        Write-Output ("   -> NOT USABLE ({0})" -f $st.Reason)
    }
    if ($ExpectVersion) {
        if ($ver -notlike "*$ExpectVersion*") {
            Write-Output "   -> VERSION MISMATCH: reported '$ver', expected '$ExpectVersion'"
            $anyUsable = $false
        }
    }
    if ($st.Usable -and $p.SessionId -ne $desktopSession) {
        Write-Output ("   -> WARNING: window is in session {0} but the desktop shell is session {1}; the user cannot see it" -f $st.SessionId, $desktopSession)
        $anyUsable = $false
    }
}

if (-not $anyUsable) { Fail 3 "NO USABLE WINDOW - process exists but no visible application window" }

if ($StabilitySeconds -gt 0) {
    Write-Output ''
    Write-Output "re-checking after ${StabilitySeconds}s ..."
    Start-Sleep -Seconds $StabilitySeconds
    $procs2 = @(Get-DizerProcesses -ProcessName $ProcessName)
    if ($procs2.Count -eq 0) { Fail 2 "PROCESS EXITED within ${StabilitySeconds}s" }
    $stillUsable = $false
    foreach ($p in $procs2) {
        $st = Get-AppWindowState -Process $p
        Write-Output ("pid={0} alive=true responding={1} visible={2} onScreen={3}" -f $st.Pid, $st.Responding, $st.Visible, $st.OnScreen)
        if ($st.Usable) { $stillUsable = $true }
    }
    if (-not $stillUsable) { Fail 3 "WINDOW STOPPED BEING USABLE within ${StabilitySeconds}s" }
    Write-Output "stable for at least ${StabilitySeconds}s"
}

Write-Output ''
Write-Output 'VERDICT: USABLE WINDOW - the app is visible, on-screen and responsive'
exit 0
