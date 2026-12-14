# Starts ULTRON on this laptop: the Python core and the bridge, each in its own window.
# Usage (from the ultron folder):   powershell -ExecutionPolicy Bypass -File .\start-ultron.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg  = Join-Path $env:LOCALAPPDATA "Ultron\bridge.json"

if (-not (Test-Path $cfg)) { Write-Host "Missing $cfg - see docs\SETUP.md step 3." -ForegroundColor Red; exit 1 }
$b = Get-Content $cfg -Raw | ConvertFrom-Json
if ($b.laptop.password -like "PUT-*" -or -not $b.laptop.password) {
    Write-Host "Put the laptop account password in $cfg first (replace PUT-LAPTOP-ACCOUNT-PASSWORD-HERE)." -ForegroundColor Red; exit 1
}
if (-not (Test-Path (Join-Path $root "bridge\dist\index.js"))) {
    Write-Host "Building the bridge..." -ForegroundColor Yellow
    Push-Location (Join-Path $root "bridge"); npm.cmd run build; Pop-Location
}

$py = Join-Path $root "agent\.venv\Scripts\python.exe"
Start-Process powershell -ArgumentList "-NoExit","-Command","cd '$root\agent'; & '$py' -m ultron_agent serve" -WindowStyle Normal
Start-Sleep -Seconds 6   # the core writes link.json for the bridge
Start-Process powershell -ArgumentList "-NoExit","-Command","cd '$root\bridge'; node dist/index.js" -WindowStyle Normal
Write-Host "ULTRON core and bridge started in two windows. Close the windows to stop them." -ForegroundColor Green
