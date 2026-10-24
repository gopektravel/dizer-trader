param([string]$dir = "C:\Users\jesse\OneDrive\Documenten\Paper Party")
Set-Location $dir
Write-Host "Starting npm run tauri dev in $dir"
npm run tauri dev 2>&1 > "$dir\tauri_output.log" &
Write-Host "Tauri dev launched, background PID captured in log"