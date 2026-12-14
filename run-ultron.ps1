# Keeps ULTRON running: starts the Python core and the bridge hidden, logs to %LOCALAPPDATA%\Ultron\logs,
# and restarts whichever one dies (with back-off). Only one copy can run at a time.
#   powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File .\run-ultron.ps1
param([switch]$Visible)
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$home_ = Join-Path $env:LOCALAPPDATA "Ultron"
$logs  = Join-Path $home_ "logs"
New-Item -ItemType Directory -Force $logs | Out-Null

$mutex = New-Object System.Threading.Mutex($false, "Global\UltronSupervisor")
if (-not $mutex.WaitOne(0)) { Write-Host "ULTRON is already running."; exit 0 }

function Trim-Log($path) { if ((Test-Path $path) -and (Get-Item $path).Length -gt 5MB) { Move-Item $path "$path.old" -Force } }
function Start-Part($name, $file, $args_, $workdir) {
    $out = Join-Path $logs "$name.log"; $err = Join-Path $logs "$name.err.log"
    Trim-Log $out; Trim-Log $err
    $style = if ($Visible) { "Normal" } else { "Hidden" }
    Add-Content $out ("--- {0} start {1}" -f $name, (Get-Date -Format s))
    Start-Process -FilePath $file -ArgumentList $args_ -WorkingDirectory $workdir -WindowStyle $style `
        -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
}

$cfg = Join-Path $home_ "bridge.json"
if (-not (Test-Path $cfg)) { Add-Content (Join-Path $logs "supervisor.log") "missing $cfg"; exit 1 }

$py   = Join-Path $root "agent\.venv\Scripts\python.exe"
$node = (Get-Command node -ErrorAction Stop).Source
$bridgeJs = Join-Path $root "bridge\dist\index.js"
if (-not (Test-Path $bridgeJs)) { Push-Location (Join-Path $root "bridge"); npm.cmd run build | Out-Null; Pop-Location }

$core = $null; $bridge = $null; $coreFails = 0; $bridgeFails = 0
$env:ULTRON_NO_WINDOW = if ($Visible) { "" } else { "1" }
try {
    while ($true) {
        if (-not $core -or $core.HasExited) {
            if ($core) { $coreFails++; Add-Content (Join-Path $logs "supervisor.log") ("{0} core exited ({1}), restart #{2}" -f (Get-Date -Format s), $core.ExitCode, $coreFails); Start-Sleep -Seconds ([Math]::Min(60, 2 * $coreFails)) }
            $link = Join-Path $home_ "link.json"; Remove-Item $link -ErrorAction SilentlyContinue
            $core = Start-Part "core" $py "-m ultron_agent serve" (Join-Path $root "agent")
            for ($i = 0; $i -lt 60 -and -not (Test-Path $link); $i++) { Start-Sleep -Milliseconds 500 }
            if ($bridge -and -not $bridge.HasExited) { Stop-Process -Id $bridge.Id -Force -ErrorAction SilentlyContinue; $bridge = $null }
        }
        if (-not $bridge -or $bridge.HasExited) {
            if ($bridge) { $bridgeFails++; Add-Content (Join-Path $logs "supervisor.log") ("{0} bridge exited ({1}), restart #{2}" -f (Get-Date -Format s), $bridge.ExitCode, $bridgeFails); Start-Sleep -Seconds ([Math]::Min(60, 2 * $bridgeFails)) }
            $bridge = Start-Part "bridge" $node "`"$bridgeJs`"" (Join-Path $root "bridge")
        }
        # a part that has been healthy for 5 minutes forgets its failures
        if ($core -and -not $core.HasExited -and ((Get-Date) - $core.StartTime).TotalMinutes -gt 5) { $coreFails = 0 }
        if ($bridge -and -not $bridge.HasExited -and ((Get-Date) - $bridge.StartTime).TotalMinutes -gt 5) { $bridgeFails = 0 }
        Start-Sleep -Seconds 5
    }
} finally {
    foreach ($p in @($bridge, $core)) { if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
    $mutex.ReleaseMutex()
}
