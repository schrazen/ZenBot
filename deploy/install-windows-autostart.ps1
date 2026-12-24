<#
.SYNOPSIS
    Installs or removes a silent Windows Task Scheduler auto-start task for ZenBot.
.PARAMETER Mode
    "bridge" (Recommended when ZenBot runs 24/7 in the cloud — runs scripts/pc-bridge.js)
    "local"  (Fallback — runs full local ZenBot daemon index.js at Windows login)
.PARAMETER Uninstall
    Removes the scheduled auto-start task.
.PARAMETER NoStart
    Installs the task without starting it immediately.
#>
param(
    [ValidateSet("bridge", "local")]
    [string]$Mode = "bridge",
    [switch]$Uninstall,
    [switch]$NoStart
)

$TaskName = "ZenBotAutoStart"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$NodeExe = (Get-Command node -ErrorAction Stop).Source

if ($Uninstall) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Removed scheduled task '$TaskName'." -ForegroundColor Yellow
    } else {
        Write-Host "Scheduled task '$TaskName' was not installed." -ForegroundColor Gray
    }
    exit 0
}

$ScriptRel = if ($Mode -eq "bridge") { "scripts\pc-bridge.js" } else { "index.js" }
$TargetScript = Join-Path $RepoRoot $ScriptRel
if (-not (Test-Path $TargetScript)) {
    Write-Error "Target script not found: $TargetScript"
    exit 1
}

# Create hidden VBScript wrapper so zero console window ever flashes on login
$WrapperVbs = Join-Path $RepoRoot "data\autostart-hidden.vbs"
$VbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "$RepoRoot"
WshShell.Run """$NodeExe"" ""$TargetScript""", 0, False
"@
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $WrapperVbs) | Out-Null
Set-Content -Path $WrapperVbs -Value $VbsContent -Encoding ASCII

$Action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$WrapperVbs`"" -WorkingDirectory $RepoRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 0)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "ZenBot silent logon daemon ($Mode mode)" `
    -Force | Out-Null

Write-Host "Installed Windows auto-start task '$TaskName' ($Mode mode -> $ScriptRel)." -ForegroundColor Green
if ($NoStart) {
    Write-Host "Installed task without starting (-NoStart)."
} else {
    Write-Host "Starting task right now..." -ForegroundColor Cyan
    Start-ScheduledTask -TaskName $TaskName
}
