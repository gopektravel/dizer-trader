$content = Get-Content src/paper/engine.ts -Raw

# Fix the formatEt function
$content = $content -replace 'return \\\\-\\\\-\\\\ \\\\:\\\\;', 'return `${wall.year}-\${pad(wall.month)}-\${pad(wall.day)} \${pad(wall.hour)}:\${pad(wall.minute)}`;'

# Fix the pad function
$content = $content -replace 'function pad\(value: number\): string \{\s*return String\(value\)\.padStart\(2, '"'"'0'"'"'\);\s*\}', "function pad(value: number): string {`n  return String(value).padStart(2, '0');`n}")

$content | Set-Content src/paper/engine.ts
Write-Host "Fixed encoding issues"