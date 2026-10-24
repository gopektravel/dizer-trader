#!/usr/bin/env pwsh
# Verification of the BETA 0.1.19 Write-Status -Extra fix.
#
# Runs the FIXED merge logic against the same status object and the same Extra
# payload build-orchestrator.ps1 passes at COMPLETED, and asserts the JSON now
# carries the installer metadata. No build is launched.

$ErrorActionPreference = 'Stop'
$fail = 0

$script:Status = [ordered]@{
    version          = '0.1.18'
    phase            = 'COMPLETED'
    pid              = 19116
    creationTime     = 'x'
    startTime        = 'y'
    heartbeat        = 'z'
    finishTime       = $null
    exitCode         = 0
    message          = ''
    simulate         = $false
    installerPath    = ''
    installerSize    = $null
    installerSha256  = ''
    installerVersion = ''
}

# ---- the fixed merge, copied verbatim from Write-Status ----------------------
function MergeExtra($Extra) {
    if ($Extra) {
        if ($Extra -is [System.Collections.IDictionary]) {
            foreach ($k in @($Extra.Keys)) { $script:Status[$k] = $Extra[$k] }
        } else {
            foreach ($p in $Extra.PSObject.Properties) { $script:Status[$p.Name] = $p.Value }
        }
    }
}

# ---- payload exactly as Test-Installer returns it for the real 0.1.18 file ----
$exe = Join-Path (Split-Path -Parent $PSScriptRoot) "src-tauri\target\release\bundle\nsis\Dizer Trader_0.1.18_x64-setup.exe"
if (Test-Path -LiteralPath $exe) {
    $f = Get-Item -LiteralPath $exe
    $v = [pscustomobject]@{
        ok               = $true
        installerPath    = $f.FullName
        installerSize    = $f.Length
        installerSha256  = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
        installerVersion = if ($f.VersionInfo.ProductVersion) { $f.VersionInfo.ProductVersion } else { $f.VersionInfo.FileVersion }
    }
    Write-Output "using the REAL 0.1.18 installer for the payload"
} else {
    $v = [pscustomobject]@{
        ok = $true
        installerPath = 'C:\fake\Dizer Trader_0.1.18_x64-setup.exe'
        installerSize = 2743805
        installerSha256 = 'DEADBEEF'
        installerVersion = '0.1.18'
    }
    Write-Output "installer not found; using a synthetic payload"
}

MergeExtra ([ordered]@{
    installerPath    = $v.installerPath
    installerSize    = $v.installerSize
    installerSha256  = $v.installerSha256
    installerVersion = $v.installerVersion
    message          = 'verified'
})

$json   = $script:Status | ConvertTo-Json -Depth 6
$round  = $json | ConvertFrom-Json

Write-Output "`n=== resulting JSON ==="
Write-Output $json

function Check($name, $cond, $detail) {
    if ($cond) { Write-Output "PASS  $name" }
    else { Write-Output "FAIL  $name :: $detail"; $script:fail = 1 }
}

Write-Output "`n=== assertions ==="
Check "installerPath is populated"      (-not [string]::IsNullOrEmpty($round.installerPath))    "'$($round.installerPath)'"
Check "installerSize is populated"     ($round.installerSize -is [int] -or $round.installerSize -is [long]) "$($round.installerSize)"
Check "installerSha256 is populated"   ($round.installerSha256 -match '^[0-9A-Fa-f]{64}$')     "'$($round.installerSha256)'"
Check "installerVersion is populated"  (-not [string]::IsNullOrEmpty($round.installerVersion)) "'$($round.installerVersion)'"
Check "no IDictionary adapter keys leaked" (
    -not (($json | ConvertFrom-Json).PSObject.Properties.Name | Where-Object { $_ -in @('Count','IsReadOnly','Keys','Values','IsFixedSize','SyncRoot','IsSynchronized') })
) "adapter keys present in JSON"
Check "phase still COMPLETED"          ($round.phase -eq 'COMPLETED')                            "'$($round.phase)'"
Check "key count is the 14 declared fields" (($json | ConvertFrom-Json).PSObject.Properties.Name.Count -eq 14) "got $(($json | ConvertFrom-Json).PSObject.Properties.Name.Count)"

# ---- also verify the plain-object shape still merges (defensive) -------------
MergeExtra ([pscustomobject]@{ installerPath = 'C:\obj\path.exe'; installerSize = 42 })
Check "plain PSCustomObject Extra also merges" ($script:Status.installerPath -eq 'C:\obj\path.exe') "'$($script:Status.installerPath)'"

exit $script:fail
