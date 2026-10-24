# Dizer Trader 0.1.15 — Reliable Tauri NSIS Build Runner
# Prevents duplicate builds, captures all output, writes status files.
# Launch via Start-Process (detached) — survives OpenCode timeouts.

param(
    [switch]$SelfTest,
    [switch]$RealTest,
    [switch]$NativeTest
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = 'C:\Users\jesse\OneDrive\Documenten\Paper Party'
$TauriDir   = Join-Path $ProjectRoot 'src-tauri'
$TargetDir  = Join-Path $TauriDir 'target'
$ScriptDir  = Join-Path $TargetDir 'build_runner'

# --- Ensure directories exist (BEFORE anything else) ---
New-Item -ItemType Directory -Force -Path $ScriptDir | Out-Null

# --- Status file paths ---
$LockFile      = Join-Path $ScriptDir 'build.lock'
$StatusFile    = Join-Path $ScriptDir 'build_status.json'
$ErrorLog      = Join-Path $ScriptDir 'startup_errors.log'
$LogFile       = Join-Path $ScriptDir 'build_output.log'

# --- Write startup status ---
$StartTime = Get-Date
$MyPid = $PID
$startupStatus = [ordered]@{
    version   = '0.1.15'
    phase     = 'STARTED'
    pid       = $MyPid
    startTime = $StartTime.ToString('o')
}
$startupStatus | ConvertTo-Json -Depth 3 | Set-Content -Path $StatusFile -Encoding utf8

# --- Prevent duplicate concurrent builds ---
function Test-IsBuildProcess {
    param([int]$ProcId)
    try {
        $p = Get-Process -Id $ProcId -ErrorAction Stop
        return ($p.ProcessName -match 'powershell|pwsh')
    } catch {
        return $false
    }
}
if (Test-Path $LockFile) {
    $existingPid = Get-Content $LockFile -ErrorAction SilentlyContinue
    if ($existingPid -and (Test-IsBuildProcess -ProcId ([int]$existingPid))) {
        $msg = "BUILD ALREADY RUNNING (PID $existingPid). Aborting duplicate."
        $ts = Get-Date -Format o
        Add-Content -Path $ErrorLog -Value "$ts $msg" -Encoding utf8
        Write-Host $msg
        exit 1
    }
    Remove-Item $LockFile -Force
}
Set-Content -Path $LockFile -Value $MyPid -Encoding ascii

# --- Helper: write final status ---
function Write-Status {
    param([string]$Phase, [string]$Exit, [datetime]$Start)
    $status = [ordered]@{
        version         = '0.1.15'
        phase           = $Phase
        exitCode        = $Exit
        startTime       = $Start.ToString('o')
        finishTime      = (Get-Date).ToString('o')
        pid             = $MyPid
        installerPath   = ''
        installerSize   = $null
        installerSha256 = ''
    }
    if ($Phase -eq 'COMPLETED') {
        $installer = Join-Path $ProjectRoot 'src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.15_x64-setup.exe'
        if (Test-Path $installer) {
            $f = Get-Item $installer
            $status.installerPath   = $f.FullName
            $status.installerSize   = $f.Length
            $status.installerSha256 = (Get-FileHash $installer -Algorithm SHA256).Hash
        }
    }
    $status | ConvertTo-Json -Depth 3 | Set-Content -Path $StatusFile -Encoding utf8
}

# --- SelfTest mode: verify startup, logging, paths WITHOUT launching build ---
if ($SelfTest) {
    $stest = [ordered]@{
        selfTest        = $true
        projectRoot     = $ProjectRoot
        tauriDir        = $TauriDir
        targetDir       = $TargetDir
        scriptDir       = $ScriptDir
        lockFile        = $LockFile
        statusFile      = $StatusFile
        errorLog        = $ErrorLog
        logFile         = $LogFile
        lockFileExists  = (Test-Path $LockFile)
        statusFileExists= (Test-Path $StatusFile)
        cargoCmd        = (Get-Command cargo -ErrorAction SilentlyContinue).Source
        npmCmd          = (Get-Command npm -ErrorAction SilentlyContinue).Source
        nodeCmd         = (Get-Command node -ErrorAction SilentlyContinue).Source
    }
    $stest | ConvertTo-Json -Depth 3 | Set-Content -Path $StatusFile -Encoding utf8
    Write-Host "SELFTEST COMPLETE - no build launched."
    Write-Host ($stest | ConvertTo-Json -Depth 3)
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
    exit 0
}

# --- RealTest mode: exercise real startup path (lock, status, dirs) WITHOUT cargo/npm ---
if ($RealTest) {
    $rt = [ordered]@{
        realTest        = $true
        phase           = 'STARTED'
        pid             = $MyPid
        lockFileExists  = (Test-Path $LockFile)
        statusFileExists= (Test-Path $StatusFile)
        errorLogExists  = (Test-Path $ErrorLog)
        logExists       = (Test-Path $LogFile)
        scriptDirExists = (Test-Path $ScriptDir)
        lockPid         = (Get-Content $LockFile -ErrorAction SilentlyContinue)
        isBuildProc     = (Test-IsBuildProcess -ProcId ([int](Get-Content $LockFile -ErrorAction SilentlyContinue)))
    }
    $rt | ConvertTo-Json -Depth 3 | Set-Content -Path $StatusFile -Encoding utf8
    Write-Host "REALTEST COMPLETE - no cargo/npm launched."
    Write-Host ($rt | ConvertTo-Json -Depth 3)
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
    exit 0
}

# --- Helper: run native command with reliable exit-code capture ---
function Invoke-NativeCommand {
    param(
        [string]$Command,
        [string]$PhaseLog,
        [string]$WorkDir
    )
    $stdoutTmp = [System.IO.Path]::GetTempFileName()
    $stderrTmp = [System.IO.Path]::GetTempFileName()
    Add-Content -Path $PhaseLog -Value "=== COMMAND: $Command ===" -Encoding utf8
    $p = Start-Process -FilePath "cmd.exe" -ArgumentList '/c', $Command -WorkingDirectory $WorkDir -RedirectStandardOutput $stdoutTmp -RedirectStandardError $stderrTmp -NoNewWindow -Wait -PassThru
    $stdout = Get-Content $stdoutTmp -Raw -ErrorAction SilentlyContinue
    $stderr = Get-Content $stderrTmp -Raw -ErrorAction SilentlyContinue
    if ($stdout) { Add-Content -Path $PhaseLog -Value $stdout -Encoding utf8 }
    if ($stderr) { Add-Content -Path $PhaseLog -Value $stderr -Encoding utf8 }
    Remove-Item $stdoutTmp, $stderrTmp -Force -ErrorAction SilentlyContinue
    return $p.ExitCode
}

# --- NativeTest mode: verify Invoke-NativeCommand captures stderr without failing ---
if ($NativeTest) {
    $testLog = Join-Path $ScriptDir 'native_test.log'
    Write-Host "Test 1: stderr with exit 0..."
    $cmd1 = 'echo NORMAL_PROGRESS_OUTPUT 1>&2 & exit /b 0'
    $exit1 = Invoke-NativeCommand -Command $cmd1 -PhaseLog $testLog -WorkDir $ProjectRoot
    Write-Host "Test 1 exit code: $exit1 (expected 0)"

    Write-Host "Test 2: nonzero exit..."
    $cmd2 = 'echo FAILING_CMD 1>&2 & exit /b 42'
    $exit2 = Invoke-NativeCommand -Command $cmd2 -PhaseLog $testLog -WorkDir $ProjectRoot
    Write-Host "Test 2 exit code: $exit2 (expected 42)"

    $result = [ordered]@{
        nativeTest      = $true
        stderrExitCode  = $exit1
        nonzeroExitCode = $exit2
        passed          = ($exit1 -eq 0 -and $exit2 -eq 42)
        testLog         = $testLog
    }
    $result | ConvertTo-Json -Depth 3 | Set-Content -Path $StatusFile -Encoding utf8
    Write-Host ($result | ConvertTo-Json -Depth 3)
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
    if ($result.passed) { exit 0 } else { exit 1 }
}

# --- Phase 1: cargo check (main binary only) ---
$phase1Exit = 0
$phase2Exit = 0

try {
    Set-Location $ProjectRoot

    $phase1Log = Join-Path $ScriptDir 'phase1_cargo_check.log'
    Write-Host "Phase 1: cargo check (main binary)..."
    $cargoCmd = 'cargo check --release --bin dizer-trader --manifest-path src-tauri/Cargo.toml --message-format=json'
    $phase1Exit = Invoke-NativeCommand -Command $cargoCmd -PhaseLog $phase1Log -WorkDir $ProjectRoot
    if ($phase1Exit -ne 0) {
        Write-Status -Phase 'FAILED_CARGO_CHECK' -Exit ('{0}' -f $phase1Exit) -Start $StartTime
        exit $phase1Exit
    }

    # --- Phase 2: full Tauri NSIS build ---
    $phase2Log = Join-Path $ScriptDir 'phase2_tauri_build.log'
    Write-Host "Phase 2: tauri build (NSIS)..."
    $npmCmd = 'npm run tauri build -- --bundles nsis'
    $phase2Exit = Invoke-NativeCommand -Command $npmCmd -PhaseLog $phase2Log -WorkDir $ProjectRoot

    if ($phase2Exit -eq 0) {
        Write-Status -Phase 'COMPLETED' -Exit '0' -Start $StartTime
        Write-Host "BUILD COMPLETED SUCCESSFULLY"
    } else {
        Write-Status -Phase 'FAILED_TAURI_BUILD' -Exit ('{0}' -f $phase2Exit) -Start $StartTime
        Write-Host ("BUILD FAILED (exit {0})" -f $phase2Exit)
    }

    exit $phase2Exit

} catch {
    $errMsg = $_.Exception.Message
    $ts = Get-Date -Format o
    $errLine = ('{0} EXCEPTION: {1}' -f $ts, $errMsg)
    Add-Content -Path $ErrorLog -Value $errLine -Encoding utf8
    Add-Content -Path $LogFile -Value $errLine -Encoding utf8
    Write-Status -Phase 'FAILED_EXCEPTION' -Exit '1' -Start $StartTime
    exit 1

} finally {
    Remove-Item $LockFile -Force -ErrorAction SilentlyContinue
}
