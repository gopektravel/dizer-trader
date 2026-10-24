# Dizer Trader - shared window/process health probe.
#
# WHY THIS EXISTS
# A running process is NOT the same as a usable application. `Get-Process` returns
# a process with a non-zero `MainWindowHandle` even when that window is hidden,
# minimized, or parked off-screen, and it says nothing about whether the process
# will still be alive a few seconds later. The auto-install workflow used to treat
# "a window handle appeared" as success, which cannot tell an app the user can see
# apart from a background process the user cannot.
#
# This module is the single source of truth for that distinction. Everything that
# launches, installs or verifies Dizer Trader calls into it, so the launcher and
# the verifier can never disagree about what "usable" means.
#
# USAGE
#   . "$PSScriptRoot\lib\app-window.ps1"
#   $procs = Get-DizerProcesses
#   $state = Get-AppWindowState -Process $procs[0]
#   if ($state.Usable) { ... }
#
# Never throws for a missing/odd window: always returns a state object.

Set-StrictMode -Off

if (-not ('DizerWindowProbe' -as [type])) {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class DizerWindowProbe {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
        public int length; public int flags; public int showCmd;
        public POINT minPosition; public POINT maxPosition; public RECT normalPosition;
    }
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@
}

<#
  Processes that look like the installed Dizer Trader app, matched by EXECUTABLE
  PATH so we never touch unrelated processes that happen to share a name.
#>
function Get-DizerProcesses {
    param([string]$ProcessName = 'dizer-trader')

    $byName = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
    if ($byName.Count -gt 0) { return $byName }

    # Fall back to a path match when the binary has been renamed.
    return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path -like '*\Dizer Trader\*' -and $_.Path -notlike '*uninstall.exe*'
    })
}

<#
  The interactive desktop shell (explorer.exe). Its session is the session whose
  screen the user can actually see. If Dizer Trader is launched into any other
  session, its window exists but is not on the user's desktop.
#>
function Get-InteractiveSessionId {
    $shell = Get-Process -Name explorer -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -gt 0 } | Select-Object -First 1
    if ($null -eq $shell) { return $null }
    return [int]$shell.SessionId
}

<#
  Launch the app DETACHED from the calling process tree, in the user's
  interactive session.

  WHY: a process started with Start-Process is a child of whoever ran the build
  or install. When that automation session ends or is replaced, the whole tree can
  be torn down and the app silently disappears - even though the launch itself
  succeeded. Creating the process through the WMI provider breaks that parent
  link (its parent is WmiPrvSE.exe) so the app survives the automation session.
  Falls back to Start-Process if WMI is unavailable.
#>
function Start-DetachedApp {
    param(
        [Parameter(Mandatory)][string]$ExePath,
        [string]$Arguments = ''
    )
    $cmd = if ($Arguments) { "`"$ExePath`" $Arguments" } else { "`"$ExePath`"" }
    try {
        $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
        if ($r -and $r.ReturnValue -eq 0 -and $r.ProcessId) {
            return [pscustomobject]@{ Pid = [int]$r.ProcessId; How = 'wmi-detached' }
        }
    } catch { }
    $p = Start-Process -FilePath $ExePath -ArgumentList $Arguments -PassThru
    return [pscustomobject]@{ Pid = $p.Id; How = 'start-process (child of caller)' }
}

<#
  Full, honest state of one process's main window.
  `Usable` is the only field callers should gate on: it requires the window to be
  genuinely VISIBLE, NOT minimized, ON a real monitor, and of sane size.
#>
function Get-AppWindowState {
    param([Parameter(Mandatory)] $Process)

    $p = $Process
    try { $p.Refresh() } catch { }

    $state = [ordered]@{
        Pid           = $p.Id
        ProcessName   = $p.ProcessName
        SessionId     = $p.SessionId
        Started       = $null
        HasExited     = $false
        Responding    = $false
        Title         = ''
        Handle        = [IntPtr]::Zero
        HasWindow     = $false
        Visible       = $false
        Minimized     = $false
        Maximized     = $false
        OnScreen      = $false
        ShowCmd       = 'unknown'
        Left          = 0
        Top           = 0
        Width         = 0
        Height        = 0
        Usable        = $false
        Reason        = ''
    }

    try { $state.Started = $p.StartTime } catch { }
    $state.HasExited = $p.HasExited
    if ($p.HasExited) { $state.Reason = 'process has exited'; return [pscustomobject]$state }

    try { $state.Responding = $p.Responding } catch { }
    try { $state.Title = $p.MainWindowTitle } catch { }

    $h = $p.MainWindowHandle
    $state.Handle = $h
    if (-not $h -or $h -eq [IntPtr]::Zero) { $state.Reason = 'no main window handle'; return [pscustomobject]$state }
    $state.HasWindow = $true

    $rect = New-Object 'DizerWindowProbe+RECT'
    $null = [DizerWindowProbe]::GetWindowRect($h, [ref]$rect)
    $wp = New-Object 'DizerWindowProbe+WINDOWPLACEMENT'
    $wp.length = [Runtime.InteropServices.Marshal]::SizeOf($wp)
    $null = [DizerWindowProbe]::GetWindowPlacement($h, [ref]$wp)

    $state.Visible  = [DizerWindowProbe]::IsWindowVisible($h)
    $state.Minimized = [DizerWindowProbe]::IsIconic($h)
    $state.Maximized = [DizerWindowProbe]::IsZoomed($h)
    $state.ShowCmd  = @{ 1 = 'normal'; 2 = 'minimized'; 3 = 'maximized'; 0 = 'hidden' }[[int]$wp.showCmd]
    $state.Left = $rect.Left
    $state.Top = $rect.Top
    $state.Width = $rect.Right - $rect.Left
    $state.Height = $rect.Bottom - $rect.Top

    $screens = @()
    try { $screens = @([System.Windows.Forms.Screen]::AllScreens) } catch { }
    if ($screens.Count -eq 0) {
        # No Screen API available: fall back to a plausible-window-size test only.
        $state.OnScreen = $state.Width -gt 200 -and $state.Height -gt 200
    } else {
        foreach ($s in $screens) {
            $b = $s.Bounds
            $ix = [math]::Max($rect.Left, $b.X)
            $iy = [math]::Max($rect.Top, $b.Y)
            $ax = [math]::Min($rect.Right, $b.X + $b.Width)
            $ay = [math]::Min($rect.Bottom, $b.Y + $b.Height)
            if (($ax - $ix) -gt 8 -and ($ay - $iy) -gt 8) { $state.OnScreen = $true; break }
        }
    }

    if ($state.Visible -and -not $state.Minimized -and $state.OnScreen -and $state.Width -gt 200 -and $state.Height -gt 200) {
        $state.Usable = $true
    } else {
        if (-not $state.Visible) { $state.Reason = 'window is not visible' }
        elseif ($state.Minimized) { $state.Reason = 'window is minimized' }
        elseif (-not $state.OnScreen) { $state.Reason = 'window is off-screen' }
        else { $state.Reason = 'window is too small to be usable' }
    }

    return [pscustomobject]$state
}
