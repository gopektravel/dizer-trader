# Startup monitor for the installed Dizer Trader app.
# Launches the installed 0.1.20 exe in the interactive session and samples the
# process + main window for 45 seconds, then reports a clear verdict.
param(
    [int]$Seconds = 45,
    [switch]$WithDebugPort,
    [int]$Port = 9225
)

$ErrorActionPreference = 'SilentlyContinue'
$exe = Join-Path $env:LOCALAPPDATA 'Dizer Trader\dizer-trader.exe'
if (-not (Test-Path $exe)) { Write-Output "MISSING: $exe"; exit 2 }

$fi = Get-Item $exe
Write-Output "exe            : $($fi.FullName)"
Write-Output "exe version    : $($fi.VersionInfo.FileVersion)"
Write-Output "shell session  : $((Get-Process -Id $PID).SessionId)"
Write-Output "existing procs : $((Get-Process -Name dizer-trader -ErrorAction SilentlyContinue | Measure-Object).Count)"

if ($WithDebugPort) {
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
    Write-Output "debug port     : $Port (env set for this launch only)"
} else {
    Remove-Item Env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ErrorAction SilentlyContinue
    Write-Output "debug port     : none (normal user launch)"
}

$stdout = Join-Path $env:TEMP 'dizer-startup.out.log'
$stderr = Join-Path $env:TEMP 'dizer-startup.err.log'
Remove-Item $stdout, $stderr -ErrorAction SilentlyContinue

$t0 = Get-Date
$p = Start-Process -FilePath $exe -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
Write-Output "Start-Process : pid=$($p.Id) at $($t0.ToString('HH:mm:ss.fff'))"
Write-Output ''
Write-Output '--- sampling ---'

$everVisible = $false
$exitCode = $null
for ($i = 1; $i -le [math]::Ceiling($Seconds / 3); $i++) {
    Start-Sleep -Seconds 3
    $p.Refresh()
    if ($p.HasExited) {
        $exitCode = $p.ExitCode
        Write-Output ("t={0,3}s  EXITED code={1}" -f ($i * 3), $exitCode)
        break
    }
    $mwh = $p.MainWindowHandle
    if ($mwh -and $mwh -ne [IntPtr]::Zero) { $everVisible = $true }
    Write-Output ("t={0,3}s  alive pid={1} responding={2} hwnd={3} title='{4}'" -f `
        ($i * 3), $p.Id, $p.Responding, $mwh, $p.MainWindowTitle)
}

Write-Output ''
Write-Output '--- webview children ---'
$wv = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" |
    Select-Object ProcessId, ParentProcessId, @{n='memMB';e={[math]::Round($_.WorkingSetSize/1MB,1)}}, CreationDate
$wv | Where-Object { $_.CreationDate -gt $t0 } | Format-Table -AutoSize

Write-Output ''
Write-Output '--- stdout ---'
if (Test-Path $stdout) { Get-Content $stdout -Raw }
Write-Output '--- stderr ---'
if (Test-Path $stderr) { Get-Content $stderr -Raw }

Write-Output ''
$p.Refresh()
if ($p.HasExited) {
    Write-Output "VERDICT: process exited with code $exitCode"
    exit 1
} elseif ($everVisible) {
    Write-Output "VERDICT: process alive after ${Seconds}s with a visible main window (hwnd $($p.MainWindowHandle))"
    exit 0
} else {
    Write-Output "VERDICT: process alive but NO main window was ever reported"
    exit 3
}
