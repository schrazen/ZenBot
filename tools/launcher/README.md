# ZenBot Desktop Control Center

A Windows desktop app for starting, stopping and monitoring ZenBot. All commands below are run from the repository root.

> **Fallback:** `zen.bat app` still opens the older localhost Brave dashboard (`scripts/desktop-app.js`).

## Quick Launch

```powershell
.\launch-dashboard.cmd            # build if needed, then open the app
.\launch-dashboard.cmd --rebuild  # force a Release build first
npm run launcher                  # same as the first command
```

`launch-dashboard.cmd` rebuilds when the executable is missing, or when a `.cs`, `.xaml`, `.csproj` or `Assets\` file is newer than it. Before building it stops `ZenLauncher.exe` only; it never stops `node.exe`, so a running bot is not affected.

`ZenBot App.bat` calls the same script. `ZenBot App.vbs` opens an existing build directly, without checking for source changes, and runs the script hidden when there is no build. Because that window is hidden, run `launch-dashboard.cmd` yourself if double-clicking the `.vbs` does nothing.

Requirements: Windows, the .NET 8 SDK (to build) and Node.js (to run the bot).

## Desktop Shortcut

```powershell
npm run launcher:shortcut
```

This creates **ZenBot Control Center** on your Desktop, building the app first if needed. The shortcut points straight at `ZenLauncher.exe`, so no console window flashes. For another name:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\create-launcher-shortcut.ps1 -ShortcutName "ZenBot"
```

The shortcut does not rebuild. After changing launcher sources, run `.\launch-dashboard.cmd`.

## Architecture

- **UI:** `.NET 8` WPF with no NuGet packages.
- **Control channel:** named pipes carrying one JSON message per line (`ping`, `status`, `stop`, `wake`).
  - `\\.\pipe\zenbot-control`: the bot or maintenance mode (only one can hold it).
  - `\\.\pipe\zenbot-bridge`: the PC companion bridge.
- **Detached lifetime:** the bot runs as its own `node.exe` process. Closing the launcher does not stop it.
- **Live console:** follows `data/zenbot.log`, so it also shows processes the launcher did not start. Lines are tagged `[bot]`, `[maint]` or `[bridge]`.

## Modes

| Mode | What runs on this PC | Use it when |
| --- | --- | --- |
| **Local PC** | The Discord bot (`index.js`) | This computer hosts ZenBot. |
| **Cloud Companion** | The bridge (`scripts/pc-bridge.js`) | ZenBot is hosted in the cloud and needs read-only access to this PC's vault folders and idle status. |

Cloud Companion needs `PC_BRIDGE_URL` and `PC_BRIDGE_SECRET` in your local environment files. The URL must use `wss://`, except for loopback and Tailscale addresses.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `'dotnet' was not found on PATH` | Install the [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0), then open a new terminal. |
| Build fails | Run `npm run launcher:build` to see the compiler output. |
| "Already running" error | Another process holds the control pipe. Stop it from the launcher or with `zen.bat off`. |
| Bot or bridge exits at once | Check `data/zenbot.log` and, if present, `data/zenbot.err.log`. |
| Bridge will not connect | Check the two bridge settings above. Logs show only the protocol, host and port of the bridge URL. |
