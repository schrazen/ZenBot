<#
.SYNOPSIS
    Creates a Desktop shortcut that opens the ZenBot Control Center directly (no console window).
.DESCRIPTION
    Builds the Release executable first if it does not exist yet.
#>
[CmdletBinding()]
param(
    [string]$ShortcutName = 'ZenBot Control Center'
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$projectPath = Join-Path $repoRoot 'tools\launcher\ZenLauncher.csproj'
$exePath = Join-Path $repoRoot 'tools\launcher\bin\Release\net8.0-windows\ZenLauncher.exe'
$iconPath = Join-Path $repoRoot 'tools\launcher\Assets\app.ico'

if (-not (Test-Path -LiteralPath $exePath)) {
    if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
        Write-Host "ERROR: .NET 8 SDK ('dotnet') was not found on PATH. Install it from https://dotnet.microsoft.com/download/dotnet/8.0 and retry." -ForegroundColor Red
        exit 1
    }

    Write-Host 'Building ZenBot Control Center (Release)...'
    & dotnet build $projectPath -c Release
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERROR: Build failed with exit code $LASTEXITCODE. No shortcut was created." -ForegroundColor Red
        exit 1
    }

    if (-not (Test-Path -LiteralPath $exePath)) {
        Write-Host "ERROR: Build finished but the executable was not found at: $exePath" -ForegroundColor Red
        exit 1
    }
}

$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop "$ShortcutName.lnk"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exePath
$shortcut.WorkingDirectory = $repoRoot
$shortcut.Description = 'ZenBot Desktop Control Center'
$shortcut.IconLocation = "$iconPath,0"
$shortcut.Save()

Write-Host "Created shortcut: $shortcutPath"
