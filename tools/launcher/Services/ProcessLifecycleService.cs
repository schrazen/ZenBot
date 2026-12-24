using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ZenLauncher.Models;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>Starts, stops and supervises the bot, maintenance and PC bridge node processes.</summary>
    public class ProcessLifecycleService
    {
        private const string BotScript = "index.js";
        private const string MaintenanceScript = "scripts/maintenance-mode.js";
        private const string BridgeScript = "scripts/pc-bridge.js";

        private const int ReadyTimeoutMs = 45_000;
        private const int BridgeTimeoutMs = 15_000;
        private const int StopTimeoutMs = 8_000;
        private const int MaxAutoRestarts = 3;
        private static readonly TimeSpan RestartWindow = TimeSpan.FromMinutes(10);
        private static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(6) };

        private readonly PipeControlClient _pipes;
        private readonly SemaphoreSlim _gate = new SemaphoreSlim(1, 1);
        private readonly Queue<DateTimeOffset> _crashRestarts = new Queue<DateTimeOffset>();

        private Process? _bot;
        private Process? _maintenance;
        private Process? _bridge;

        // Bumped by every requested stop or start, so a pending auto-restart knows it is stale.
        private int _generation;

        public ProcessLifecycleService(PipeControlClient? pipes = null)
        {
            _pipes = pipes ?? new PipeControlClient();
        }

        public event Action<string>? LifecycleLogEmitted;

        public int? SpawnedPid { get; private set; }
        public int? SpawnedBridgePid { get; private set; }
        public int? OnlineAchievedForPid { get; private set; }
        public bool AutoRestartEnabled { get; set; } = true;

        /// <summary>Lets a status poller record a bot that became ready after the start wait ended.</summary>
        public void NoteStatus(PipeStatusResponse? status)
        {
            if (status is { DiscordReady: true } && status.Pid == SpawnedPid)
            {
                OnlineAchievedForPid = status.Pid;
            }
        }

        public Task<ProcessActionResult> StartBotAsync(string repoRoot, EnvConfigService envService, bool bypassCloudWarning,
            IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(() => StartBotCoreAsync(repoRoot, envService, bypassCloudWarning, progress, ct), ct);

        public Task<ProcessActionResult> StopActiveAsync(string repoRoot, bool allowForceKill,
            IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(() => StopBotCoreAsync(repoRoot, allowForceKill, progress, ct), ct);

        public Task<ProcessActionResult> RestartBotAsync(string repoRoot, EnvConfigService envService, bool bypassCloudWarning,
            bool allowForceKill, IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(async () =>
            {
                var stopped = await StopBotCoreAsync(repoRoot, allowForceKill, progress, ct).ConfigureAwait(false);
                return stopped.Succeeded
                    ? await StartBotCoreAsync(repoRoot, envService, bypassCloudWarning, progress, ct).ConfigureAwait(false)
                    : stopped;
            }, ct);

        public Task<ProcessActionResult> EnterMaintenanceAsync(string repoRoot, string reason, bool allowForceKill,
            IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(async () =>
            {
                var stopped = await StopBotCoreAsync(repoRoot, allowForceKill, progress, ct).ConfigureAwait(false);
                if (!stopped.Succeeded)
                {
                    return stopped;
                }

                Report(progress, "Starting maintenance mode...");
                var startedAt = LogLength(repoRoot);
                var process = Spawn(repoRoot, MaintenanceScript, "maint", out var error, "--reason", reason);
                if (process is null)
                {
                    return Fail("Could not start maintenance mode.", error);
                }

                _maintenance = process;
                return await WaitForReadyAsync(repoRoot, new EnvConfigService(), process, startedAt, "Maintenance mode", progress, ct)
                    .ConfigureAwait(false);
            }, ct);

        public async Task<ProcessActionResult> WakeBotAsync(CancellationToken ct = default)
        {
            var response = await _pipes.WakeAsync(PipeControlClient.BotPipeName, ct).ConfigureAwait(false);
            if (response is null)
            {
                return Fail("The bot did not answer the wake request.");
            }

            return response.Ok
                ? Done("Wake request accepted.", response.Pid)
                : Fail("The bot rejected the wake request.", response.Error);
        }

        public Task<ProcessActionResult> StartBridgeAsync(string repoRoot, IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(() => StartBridgeCoreAsync(repoRoot, progress, ct), ct);

        public Task<ProcessActionResult> StopBridgeAsync(string repoRoot, bool allowForceKill,
            IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(() => StopBridgeCoreAsync(repoRoot, allowForceKill, progress, ct), ct);

        public Task<ProcessActionResult> RestartBridgeAsync(string repoRoot, bool allowForceKill,
            IProgress<string>? progress = null, CancellationToken ct = default)
            => LockedAsync(async () =>
            {
                var stopped = await StopBridgeCoreAsync(repoRoot, allowForceKill, progress, ct).ConfigureAwait(false);
                return stopped.Succeeded
                    ? await StartBridgeCoreAsync(repoRoot, progress, ct).ConfigureAwait(false)
                    : stopped;
            }, ct);

        /// <summary>
        /// PIDs of node.exe processes whose command line holds the full path of the script inside repoRoot.
        /// Processes started with a relative path are deliberately not matched. Blocks; returns empty on failure.
        /// </summary>
        public static List<int> FindRepoNodeProcesses(string repoRoot, string scriptName)
        {
            var pids = new List<int>();
            var target = Path.GetFullPath(Path.Combine(Path.GetFullPath(repoRoot), scriptName));

            var info = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                StandardOutputEncoding = Encoding.UTF8
            };
            info.ArgumentList.Add("-NoProfile");
            info.ArgumentList.Add("-NonInteractive");
            info.ArgumentList.Add("-Command");
            info.ArgumentList.Add("[Console]::OutputEncoding=[Text.Encoding]::UTF8; "
                + "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" "
                + "| Select-Object ProcessId,CommandLine)");

            try
            {
                using var query = Process.Start(info);
                if (query is null)
                {
                    return pids;
                }

                var output = query.StandardOutput.ReadToEndAsync();
                if (!query.WaitForExit(10_000))
                {
                    query.Kill();
                    return pids;
                }

                var json = output.GetAwaiter().GetResult();
                if (string.IsNullOrWhiteSpace(json))
                {
                    return pids;
                }

                using var document = JsonDocument.Parse(json);
                if (document.RootElement.ValueKind != JsonValueKind.Array)
                {
                    return pids;
                }

                foreach (var entry in document.RootElement.EnumerateArray())
                {
                    if (entry.TryGetProperty("CommandLine", out var commandLine)
                        && commandLine.ValueKind == JsonValueKind.String
                        && ContainsPath(commandLine.GetString()!, target))
                    {
                        pids.Add(entry.GetProperty("ProcessId").GetInt32());
                    }
                }
            }
            catch (Exception ex) when (ex is Win32Exception || ex is InvalidOperationException || ex is IOException || ex is JsonException)
            {
                // Query unavailable: the control pipe remains the primary check.
            }

            return pids;
        }

        private static bool ContainsPath(string commandLine, string fullPath)
        {
            var haystack = commandLine.Replace('/', '\\');
            for (var at = haystack.IndexOf(fullPath, StringComparison.OrdinalIgnoreCase);
                 at >= 0;
                 at = haystack.IndexOf(fullPath, at + 1, StringComparison.OrdinalIgnoreCase))
            {
                var end = at + fullPath.Length;
                var startsClean = at == 0 || haystack[at - 1] == '"' || haystack[at - 1] == ' ';
                var endsClean = end == haystack.Length || haystack[end] == '"' || haystack[end] == ' ';
                if (startsClean && endsClean)
                {
                    return true;
                }
            }

            return false;
        }

        private async Task<ProcessActionResult> StartBotCoreAsync(string repoRoot, EnvConfigService envService,
            bool bypassCloudWarning, IProgress<string>? progress, CancellationToken ct)
        {
            Report(progress, "Checking for a running bot...");
            var status = await _pipes.GetStatusAsync(PipeControlClient.BotPipeName, ct).ConfigureAwait(false);
            if (status is not null)
            {
                if (!IsSameRepo(status.RepoRoot, repoRoot))
                {
                    return Fail("Another ZenBot checkout is using the control pipe.");
                }

                if (IsMaintenance(status))
                {
                    return Fail("Maintenance mode is running. Wake or stop it first.");
                }

                return Done("The bot is already running.", status.Pid);
            }

            var existing = await FindAsync(repoRoot, ct, BotScript, MaintenanceScript).ConfigureAwait(false);
            if (existing.Count > 0 || IsAlive(_bot) || IsAlive(_maintenance))
            {
                var result = Fail("A bot process exists but is not answering. Stop it before starting another.");
                result.Unverified = true;
                return result;
            }

            var bridgeUrl = envService.GetEffectiveValue(repoRoot, "PC_BRIDGE_URL");
            if (!string.IsNullOrWhiteSpace(bridgeUrl))
            {
                Report(progress, "Checking the cloud bot...");
                if (await IsCloudReachableAsync(bridgeUrl, ct).ConfigureAwait(false))
                {
                    return Fail("The cloud bot is online. Starting a local bot would run two at once.");
                }

                if (!bypassCloudWarning)
                {
                    var warning = Fail("The cloud bot could not be reached, so it may still be running. Confirm to start locally.");
                    warning.NeedsCloudWarningConfirmation = true;
                    return warning;
                }
            }

            ct.ThrowIfCancellationRequested();
            Report(progress, "Starting the bot...");
            var logStart = LogLength(repoRoot);
            var process = Spawn(repoRoot, BotScript, "bot", out var error);
            if (process is null)
            {
                return Fail("Could not start the bot.", error);
            }

            _bot = process;
            SpawnedPid = process.Id;
            OnlineAchievedForPid = null;
            WatchForCrash(process, ++_generation, repoRoot, envService, bypassCloudWarning);

            return await WaitForReadyAsync(repoRoot, envService, process, logStart, "Bot", progress, ct).ConfigureAwait(false);
        }

        private async Task<ProcessActionResult> WaitForReadyAsync(string repoRoot, EnvConfigService envService, Process process,
            long logStart, string label, IProgress<string>? progress, CancellationToken ct)
        {
            Report(progress, "Waiting for Discord...");
            var clock = Stopwatch.StartNew();

            while (clock.ElapsedMilliseconds < ReadyTimeoutMs)
            {
                if (process.HasExited)
                {
                    return Fail($"{label} exited before connecting (code {process.ExitCode}).",
                        ReadLogTail(repoRoot, envService, logStart));
                }

                var status = await _pipes.GetStatusAsync(PipeControlClient.BotPipeName, ct).ConfigureAwait(false);
                if (status is { DiscordReady: true } && status.Pid == process.Id)
                {
                    NoteStatus(status);
                    Report(progress, $"{label} is online.");
                    return Done($"{label} is online.", process.Id);
                }

                await Task.Delay(500, ct).ConfigureAwait(false);
            }

            var result = Fail($"{label} is still running but has not reported Discord ready.",
                ReadLogTail(repoRoot, envService, logStart));
            result.Pid = process.Id;
            result.Unverified = true;
            return result;
        }

        private async Task<ProcessActionResult> StopBotCoreAsync(string repoRoot, bool allowForceKill,
            IProgress<string>? progress, CancellationToken ct)
        {
            _generation++;
            var result = await StopCoreAsync(repoRoot, PipeControlClient.BotPipeName, "bot",
                new[] { _bot, _maintenance }, new[] { BotScript, MaintenanceScript }, allowForceKill, progress, ct)
                .ConfigureAwait(false);

            if (result.Succeeded)
            {
                _bot = null;
                _maintenance = null;
                SpawnedPid = null;
                OnlineAchievedForPid = null;
            }

            return result;
        }

        private async Task<ProcessActionResult> StopBridgeCoreAsync(string repoRoot, bool allowForceKill,
            IProgress<string>? progress, CancellationToken ct)
        {
            var result = await StopCoreAsync(repoRoot, PipeControlClient.BridgePipeName, "PC bridge",
                new[] { _bridge }, new[] { BridgeScript }, allowForceKill, progress, ct).ConfigureAwait(false);

            if (result.Succeeded)
            {
                _bridge = null;
                SpawnedBridgePid = null;
            }

            return result;
        }

        private async Task<ProcessActionResult> StopCoreAsync(string repoRoot, string pipeName, string label,
            Process?[] owned, string[] scripts, bool allowForceKill, IProgress<string>? progress, CancellationToken ct)
        {
            Report(progress, $"Checking the {label}...");

            var status = await _pipes.GetStatusAsync(pipeName, ct).ConfigureAwait(false);
            if (status is not null && !IsSameRepo(status.RepoRoot, repoRoot))
            {
                return Fail($"The {label} control pipe belongs to another ZenBot checkout. Nothing was stopped.");
            }

            // Only processes proven to be ours: spawned here, found by full path, or reported by our own pipe.
            var targets = new Dictionary<int, Process>();
            foreach (var process in owned)
            {
                if (IsAlive(process))
                {
                    targets[process!.Id] = process;
                }
            }

            var pids = await FindAsync(repoRoot, ct, scripts).ConfigureAwait(false);
            if (status is { Pid: > 0 } && !string.IsNullOrWhiteSpace(status.RepoRoot))
            {
                pids.Add(status.Pid);
            }

            foreach (var pid in pids)
            {
                if (!targets.ContainsKey(pid) && TryGetNode(pid) is { } process)
                {
                    targets[pid] = process;
                }
            }

            if (status is null && targets.Count == 0)
            {
                return Done($"The {label} is not running.", null);
            }

            if (status is not null)
            {
                Report(progress, $"Asking the {label} to stop...");
                await _pipes.StopAsync(pipeName, ct).ConfigureAwait(false);
            }

            var clock = Stopwatch.StartNew();
            while (clock.ElapsedMilliseconds < StopTimeoutMs)
            {
                // Without a pipe nothing was asked to stop, so there is nothing to wait for.
                if (status is null || (targets.Values.All(p => !IsAlive(p))
                    && await _pipes.PingAsync(pipeName, ct).ConfigureAwait(false) is null))
                {
                    break;
                }

                await Task.Delay(250, ct).ConfigureAwait(false);
            }

            var alive = targets.Values.Where(IsAlive).ToList();
            if (alive.Count > 0)
            {
                if (!allowForceKill)
                {
                    var pending = Fail($"The {label} did not stop. Confirm to force stop it.");
                    pending.NeedsForceStopConfirmation = true;
                    pending.Pid = alive[0].Id;
                    return pending;
                }

                Report(progress, $"Force stopping the {label}...");
                foreach (var process in alive)
                {
                    try
                    {
                        process.Kill();
                        await process.WaitForExitAsync(ct).WaitAsync(TimeSpan.FromSeconds(5), ct).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (ex is Win32Exception || ex is InvalidOperationException || ex is TimeoutException)
                    {
                        if (IsAlive(process))
                        {
                            return Fail($"Could not stop the {label} (PID {process.Id}).", ex.Message);
                        }
                    }
                }
            }

            // The pipe can name a process that could not be opened, so confirm it has gone quiet.
            if (await _pipes.PingAsync(pipeName, ct).ConfigureAwait(false) is not null)
            {
                return Fail($"The {label} is still answering on its control pipe.");
            }

            Report(progress, $"The {label} stopped.");
            return Done($"The {label} stopped.", null);
        }

        private async Task<ProcessActionResult> StartBridgeCoreAsync(string repoRoot, IProgress<string>? progress, CancellationToken ct)
        {
            var status = await _pipes.GetStatusAsync(PipeControlClient.BridgePipeName, ct).ConfigureAwait(false);
            if (status is not null)
            {
                return IsSameRepo(status.RepoRoot, repoRoot)
                    ? Done("The PC bridge is already running.", status.Pid)
                    : Fail("Another ZenBot checkout is using the bridge pipe.");
            }

            if (IsAlive(_bridge) || (await FindAsync(repoRoot, ct, BridgeScript).ConfigureAwait(false)).Count > 0)
            {
                var result = Fail("A PC bridge process exists but is not answering. Stop it first.");
                result.Unverified = true;
                return result;
            }

            Report(progress, "Starting the PC bridge...");
            var logStart = LogLength(repoRoot);
            var process = Spawn(repoRoot, BridgeScript, "bridge", out var error);
            if (process is null)
            {
                return Fail("Could not start the PC bridge.", error);
            }

            _bridge = process;
            SpawnedBridgePid = process.Id;
            var clock = Stopwatch.StartNew();
            while (clock.ElapsedMilliseconds < BridgeTimeoutMs && !process.HasExited)
            {
                status = await _pipes.GetStatusAsync(PipeControlClient.BridgePipeName, ct).ConfigureAwait(false);
                if (status is not null && status.Pid == process.Id)
                {
                    Report(progress, "The PC bridge is running.");
                    return Done(status.Connected ? "The PC bridge is connected." : "The PC bridge is running, not yet connected.", process.Id);
                }

                await Task.Delay(500, ct).ConfigureAwait(false);
            }

            return Fail(process.HasExited
                    ? $"The PC bridge exited early (code {process.ExitCode})."
                    : "The PC bridge started but is not answering.",
                ReadLogTail(repoRoot, new EnvConfigService(), logStart));
        }

        // No stdout/stderr pipes and no shell wrapper: the child must outlive the launcher.
        private Process? Spawn(string repoRoot, string script, string logSource, out string? error, params string[] arguments)
        {
            error = null;
            var root = Path.GetFullPath(repoRoot);
            var info = new ProcessStartInfo
            {
                FileName = ResolveNode(),
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            };

            // The absolute script path is what lets FindRepoNodeProcesses recognise the process.
            info.ArgumentList.Add(Path.GetFullPath(Path.Combine(root, script)));
            foreach (var argument in arguments)
            {
                info.ArgumentList.Add(argument);
            }

            info.Environment["ZENBOT_LOG_SOURCE"] = logSource;

            try
            {
                var process = Process.Start(info);
                if (process is not null)
                {
                    Report(null, $"Started {script} (PID {process.Id}).");
                }

                return process;
            }
            catch (Exception ex) when (ex is Win32Exception || ex is InvalidOperationException)
            {
                error = ex.Message;
                return null;
            }
        }

        private static string ResolveNode()
        {
            var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (var directory in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                var candidate = Path.Combine(directory.Trim().Trim('"'), "node.exe");
                if (Path.IsPathFullyQualified(candidate) && File.Exists(candidate))
                {
                    return candidate;
                }
            }

            return "node.exe";
        }

        private void WatchForCrash(Process process, int generation, string repoRoot, EnvConfigService envService, bool bypassCloudWarning)
        {
            var pid = process.Id;
            process.Exited += async (_, _) =>
            {
                try
                {
                    if (!AutoRestartEnabled || process.ExitCode == 0)
                    {
                        return;
                    }

                    await _gate.WaitAsync().ConfigureAwait(false);
                    try
                    {
                        if (generation != _generation || OnlineAchievedForPid != pid)
                        {
                            return;
                        }

                        var now = DateTimeOffset.UtcNow;
                        while (_crashRestarts.Count > 0 && now - _crashRestarts.Peek() > RestartWindow)
                        {
                            _crashRestarts.Dequeue();
                        }

                        if (_crashRestarts.Count >= MaxAutoRestarts)
                        {
                            Report(null, "The bot crashed again. Automatic restart limit reached.");
                            return;
                        }

                        _crashRestarts.Enqueue(now);
                        Report(null, $"The bot crashed (code {process.ExitCode}). Restarting ({_crashRestarts.Count}/{MaxAutoRestarts})...");

                        _bot = null;
                        var result = await StartBotCoreAsync(repoRoot, envService, bypassCloudWarning, null, CancellationToken.None)
                            .ConfigureAwait(false);
                        Report(null, result.Message);
                    }
                    finally
                    {
                        _gate.Release();
                    }
                }
                catch (Exception ex)
                {
                    // async void handler: an escaping exception would take down the launcher.
                    Report(null, $"Automatic restart failed: {ex.GetType().Name}.");
                }
            };
            process.EnableRaisingEvents = true;
        }

        private static async Task<bool> IsCloudReachableAsync(string bridgeUrl, CancellationToken ct)
        {
            if (!Uri.TryCreate(bridgeUrl.Trim(), UriKind.Absolute, out var uri))
            {
                return false;
            }

            var scheme = uri.Scheme is "wss" or "https" ? Uri.UriSchemeHttps : Uri.UriSchemeHttp;
            var health = new UriBuilder(scheme, uri.Host, uri.IsDefaultPort ? -1 : uri.Port, "/health").Uri;

            try
            {
                using var response = await Http.GetAsync(health, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
                return response.IsSuccessStatusCode;
            }
            catch (Exception ex) when (ex is HttpRequestException || ex is OperationCanceledException)
            {
                ct.ThrowIfCancellationRequested();
                return false;
            }
        }

        private static string LogPath(string repoRoot) => Path.Combine(repoRoot, "data", "zenbot.log");

        private static long LogLength(string repoRoot)
        {
            var info = new FileInfo(LogPath(repoRoot));
            return info.Exists ? info.Length : 0;
        }

        /// <summary>Last lines written since the start attempt, with secrets redacted.</summary>
        private static string ReadLogTail(string repoRoot, EnvConfigService envService, long from)
        {
            const int maxBytes = 16 * 1024;
            try
            {
                using var stream = new FileStream(LogPath(repoRoot), FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete);

                // A shorter file means it was rotated.
                var start = stream.Length < from ? 0 : from;
                stream.Seek(Math.Max(start, stream.Length - maxBytes), SeekOrigin.Begin);

                using var reader = new StreamReader(stream, Encoding.UTF8);
                var text = reader.ReadToEnd();
                foreach (var secret in envService.GetSecretValuesForRedaction(repoRoot).OrderByDescending(s => s.Length))
                {
                    text = text.Replace(secret, "[redacted]");
                }

                var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries).TakeLast(15).ToList();
                return lines.Count > 0
                    ? string.Join(Environment.NewLine, lines.Select(line => line.TrimEnd('\r')))
                    : "Nothing was written to data/zenbot.log.";
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return "data/zenbot.log could not be read.";
            }
        }

        private static async Task<HashSet<int>> FindAsync(string repoRoot, CancellationToken ct, params string[] scripts)
        {
            var found = await Task.Run(
                () => scripts.SelectMany(script => FindRepoNodeProcesses(repoRoot, script)).ToHashSet(), ct).ConfigureAwait(false);
            return found;
        }

        private static Process? TryGetNode(int pid)
        {
            try
            {
                var process = Process.GetProcessById(pid);
                return process.ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase) ? process : null;
            }
            catch (Exception ex) when (ex is ArgumentException || ex is InvalidOperationException)
            {
                return null;
            }
        }

        private static bool IsAlive(Process? process)
        {
            try
            {
                return process is not null && !process.HasExited;
            }
            catch (Win32Exception)
            {
                return true; // Cannot query it, so do not assume it has gone.
            }
            catch (InvalidOperationException)
            {
                return false;
            }
        }

        private static bool IsSameRepo(string? reported, string repoRoot)
        {
            // Both pipes are ZenBot-specific, so a reply that omits repoRoot is accepted.
            if (string.IsNullOrWhiteSpace(reported))
            {
                return true;
            }

            static string Normalize(string path) => Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
            return string.Equals(Normalize(reported), Normalize(repoRoot), StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsMaintenance(PipeStatusResponse status)
            => (status.Role?.Contains("maint", StringComparison.OrdinalIgnoreCase) ?? false)
            || (status.Mode?.Contains("maint", StringComparison.OrdinalIgnoreCase) ?? false);

        private async Task<ProcessActionResult> LockedAsync(Func<Task<ProcessActionResult>> action, CancellationToken ct)
        {
            await _gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                return await action().ConfigureAwait(false);
            }
            finally
            {
                _gate.Release();
            }
        }

        private void Report(IProgress<string>? progress, string message)
        {
            progress?.Report(message);
            LifecycleLogEmitted?.Invoke(message);
        }

        private static ProcessActionResult Done(string message, int? pid)
            => new ProcessActionResult { Succeeded = true, Message = message, Pid = pid };

        private static ProcessActionResult Fail(string message, string? detail = null)
            => new ProcessActionResult { Succeeded = false, Message = message, ErrorDetail = detail };
    }
}
