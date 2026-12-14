# Makes ULTRON start by itself when you sign in to Windows (no admin rights needed), and restart if it dies.
#   powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1            # install
#   powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1 -Remove    # uninstall
param([switch]$Remove)
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$name = "ULTRON"
$script = Join-Path $root "run-ultron.ps1"

if ($Remove) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    $lnk = Join-Path ([Environment]::GetFolderPath("Startup")) "ULTRON.lnk"
    Remove-Item $lnk -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | ? { $_.CommandLine -like "*run-ultron.ps1*" } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Host "ULTRON autostart removed and the background copy stopped." -ForegroundColor Green
    exit 0
}

$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
try {
    $action   = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg -WorkingDirectory $root
    $trigger  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
                  -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -RunLevel Limited -Force -ErrorAction Stop | Out-Null
    Write-Host "Installed the '$name' scheduled task (runs at every sign-in, hidden, restarts on failure)." -ForegroundColor Green
} catch {
    Write-Host "Task Scheduler refused ($($_.Exception.Message)). Using a Startup-folder shortcut instead." -ForegroundColor Yellow
    $lnk = Join-Path ([Environment]::GetFolderPath("Startup")) "ULTRON.lnk"
    $ws = New-Object -ComObject WScript.Shell
    $s = $ws.CreateShortcut($lnk); $s.TargetPath = "powershell.exe"; $s.Arguments = $arg; $s.WorkingDirectory = $root; $s.WindowStyle = 7; $s.Save()
    Write-Host "Installed Startup shortcut: $lnk" -ForegroundColor Green
}
Write-Host "Start it now without signing out:  powershell -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$script`""
Write-Host "Logs: $env:LOCALAPPDATA\Ultron\logs"
