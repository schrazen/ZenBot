@echo off
title Stop ZenBot
cd /d "%~dp0"

if /I "%~1"=="maintenance" (
    node scripts/ctl.js maintenance %2 %3 %4 %5 %6 %7 %8 %9
    exit /b 0
)

where node >nul 2>nul
if %ERRORLEVEL% equ 0 (
    node scripts/ctl.js off
) else (
    echo [ZenBot] Stopping process via PowerShell...
    powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node' -and ($_.CommandLine -match 'index\\.js' -or $_.CommandLine -match 'maintenance-mode\\.js') } | Stop-Process -Force"
)

ping -n 2 127.0.0.1 >nul
exit /b 0
