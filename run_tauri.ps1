# Run npm run tauri dev and monitor the Paper Party process
$workingDir = "C:\Users\jesse\OneDrive\Documenten\Paper Party"

# Start the process
Write-Host "Starting npm run tauri dev in $workingDir"
$proc = Start-Process "cmd" -ArgumentList "/c npm run tauri dev" -WorkingDirectory $workingDir -PassThru -NoNewWindow

Write-Host "Process started with ID: $($proc.Id)"
Write-Host "Process Name: $($proc.ProcessName)"

# Wait up to 310 seconds (5 minutes) - poll for exit
Write-Host "Waiting up to 310 seconds for process..."
$maxWaitMs = 310000
$waitedMs = 0
$stepMs = 1000
while ($waitedMs -lt $maxWaitMs) {
    $exitCode = $proc.HasExited
    if ($exitCode) {
        break
    }
    Start-Sleep -Milliseconds $stepMs
    $waitedMs += $stepMs
}
if (-not $exitCode) {
    $proc.Kill()
    Write-Host "Process killed at $waitedMs ms (timeout)"
    $exitCode = $proc.ExitCode
}

Write-Host "Process exited at $waitedMs ms"

# Check if process still exists
if (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) {
    Write-Host "Process $($proc.Id) is still alive"
} else {
    Write-Host "Process $($proc.Id) has exited"
    
    # Try to read the output log if it exists
    $logPath = Join-Path $workingDir "tauri_dev.log"
    if (Test-Path $logPath) {
        Write-Host "--- Tauri output log (last 5 lines) ---"
        Get-Content $logPath -Tail 5
    }
}