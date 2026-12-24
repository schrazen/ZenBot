using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>
    /// Manages the Windows Task Scheduler login task ("ZenBotAutoStart") using
    /// deploy/install-windows-autostart.ps1 with -NoStart so toggling never spawns a duplicate bot.
    /// </summary>
    public sealed class AutostartService
    {
        private const string TaskName = "ZenBotAutoStart";

        public async Task<bool> IsEnabledAsync(CancellationToken ct = default)
        {
            var script = $"if (Get-ScheduledTask -TaskName '{TaskName}' -ErrorAction SilentlyContinue) {{ exit 0 }} else {{ exit 1 }}";
            var exitCode = await RunPowerShellAsync($"-NoProfile -NonInteractive -WindowStyle Hidden -Command \"{script}\"", ct).ConfigureAwait(false);
            return exitCode == 0;
        }

        public async Task<(bool Success, string Message)> SetEnabledAsync(string repoRoot, bool enabled, bool cloudMode, CancellationToken ct = default)
        {
            var psScript = Path.Combine(repoRoot, "deploy", "install-windows-autostart.ps1");
            if (!File.Exists(psScript))
            {
                return (false, $"Autostart script not found: {psScript}");
            }

            string args;
            if (enabled)
            {
                var mode = cloudMode ? "bridge" : "local";
                args = $"-NoProfile -ExecutionPolicy Bypass -File \"{psScript}\" -Mode {mode} -NoStart";
            }
            else
            {
                args = $"-NoProfile -ExecutionPolicy Bypass -File \"{psScript}\" -Uninstall";
            }

            var (exitCode, output) = await RunPowerShellCaptureAsync(args, repoRoot, ct).ConfigureAwait(false);
            if (exitCode == 0)
            {
                return (true, enabled
                    ? $"Start at login enabled ({(cloudMode ? "bridge" : "local")} mode, -NoStart)."
                    : "Start at login disabled.");
            }

            return (false, string.IsNullOrWhiteSpace(output) ? $"Autostart script exited with code {exitCode}." : output.Trim());
        }

        private static async Task<int> RunPowerShellAsync(string arguments, CancellationToken ct)
        {
            try
            {
                using var process = new Process
                {
                    StartInfo = new ProcessStartInfo
                    {
                        FileName = "powershell.exe",
                        Arguments = arguments,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true
                    }
                };
                process.Start();
                await process.WaitForExitAsync(ct).ConfigureAwait(false);
                return process.ExitCode;
            }
            catch
            {
                return -1;
            }
        }

        private static async Task<(int ExitCode, string Output)> RunPowerShellCaptureAsync(string arguments, string workingDir, CancellationToken ct)
        {
            try
            {
                using var process = new Process
                {
                    StartInfo = new ProcessStartInfo
                    {
                        FileName = "powershell.exe",
                        Arguments = arguments,
                        WorkingDirectory = workingDir,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true
                    }
                };
                process.Start();
                var stdout = await process.StandardOutput.ReadToEndAsync(ct).ConfigureAwait(false);
                var stderr = await process.StandardError.ReadToEndAsync(ct).ConfigureAwait(false);
                await process.WaitForExitAsync(ct).ConfigureAwait(false);
                var combined = string.IsNullOrWhiteSpace(stderr) ? stdout : $"{stdout}\n{stderr}".Trim();
                return (process.ExitCode, combined);
            }
            catch (Exception ex)
            {
                return (-1, ex.Message);
            }
        }
    }
}
