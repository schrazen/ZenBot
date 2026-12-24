@echo off
setlocal
rem ZenBot Desktop Control Center
rem Usage:
rem   launch-dashboard.cmd            (auto-rebuilds Release when launcher sources changed, then launches UI detached)
rem   launch-dashboard.cmd --rebuild  (forces a Release rebuild before launch)

set "ROOT_DIR=%~dp0"
set "PROJ_PATH=%ROOT_DIR%tools\launcher\ZenLauncher.csproj"
set "EXE_PATH=%ROOT_DIR%tools\launcher\bin\Release\net8.0-windows\ZenLauncher.exe"

set "NEED_BUILD=0"
if /I "%~1"=="--rebuild" set "NEED_BUILD=1"
if not exist "%EXE_PATH%" set "NEED_BUILD=1"

if "%NEED_BUILD%"=="0" (
    powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$root = '%ROOT_DIR%tools\launcher'; $exe = '%EXE_PATH%'; $ref = (Get-Item -LiteralPath $exe).LastWriteTimeUtc; $newer = Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.FullName -notmatch '\\(bin|obj)\\' -and ($_.Extension -in '.cs','.xaml','.csproj' -or $_.FullName -like '*\Assets\*') -and $_.LastWriteTimeUtc -gt $ref } | Select-Object -First 1; if ($newer) { exit 0 } else { exit 1 }" >nul 2>nul
    if not errorlevel 1 (
        echo [ZenLauncher] Source changes detected - rebuilding Release...
        set "NEED_BUILD=1"
    )
)

if "%NEED_BUILD%"=="1" (
    where dotnet >nul 2>nul
    if errorlevel 1 (
        echo [ZenLauncher] ERROR: .NET 8 SDK ^('dotnet'^) was not found on PATH.
        echo Install .NET 8 SDK from https://dotnet.microsoft.com/download/dotnet/8.0 and retry.
        echo.
        pause
        exit /b 1
    )
    rem Stop only the launcher UI. Never stop node.exe: the bot must keep running.
    tasklist /FI "IMAGENAME eq ZenLauncher.exe" | find /I "ZenLauncher.exe" >nul
    if not errorlevel 1 (
        echo [ZenLauncher] Stopping the running launcher before rebuilding...
        taskkill /IM ZenLauncher.exe /F >nul 2>nul
    )
    echo [ZenLauncher] Building ZenBot Control Center ^(Release^)...
    dotnet build "%PROJ_PATH%" -c Release
    if errorlevel 1 (
        echo.
        echo [ZenLauncher] ERROR: Build failed.
        pause
        exit /b 1
    )
    rem An incremental build can leave the .exe timestamp unchanged, which would trigger a rebuild on every launch.
    powershell.exe -NoLogo -NoProfile -Command "if (Test-Path -LiteralPath '%EXE_PATH%') { (Get-Item -LiteralPath '%EXE_PATH%').LastWriteTimeUtc = [DateTime]::UtcNow }" >nul 2>nul
)

if not exist "%EXE_PATH%" (
    echo [ZenLauncher] ERROR: Expected executable not found at:
    echo   "%EXE_PATH%"
    pause
    exit /b 1
)

start "" /D "%ROOT_DIR%" "%EXE_PATH%"
exit /b 0
