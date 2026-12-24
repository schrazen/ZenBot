using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using ZenLauncher.Models;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>
    /// Dual-cadence health monitor (2.5s fast pipe/process poll + 15s slow disk/network stats).
    /// Never calls any LLM API.
    /// </summary>
    public sealed class HealthMonitorService : IDisposable
    {
        private readonly PipeControlClient _pipeClient;
        private readonly EnvConfigService _envService;
        private readonly ProcessLifecycleService _lifecycleService;
        private readonly HttpClient _httpClient;

        private string _repoRoot = string.Empty;
        private LauncherConfig? _config;
        private CancellationTokenSource? _cts;
        private Task? _fastTask;
        private Task? _slowTask;
        private string? _lastFailoverLine;

        // Cached slow stats
        private long _sqliteTotalBytes;
        private int _activeAutomationsCount;
        private int _captureQueueCount;
        private int _healthPort;
        private bool _localApiActive;
        private bool _cloudReachable;
        private string? _cloudMode;
        private long _cloudUptimeSec;
        private int _vaultFoundCount;
        private int _vaultTotalCount;
        private string _tailscaleStatus = "Not checked";
        private bool _disposed;

        public event Action<HealthSnapshotModel>? SnapshotUpdated;

        public HealthSnapshotModel LatestSnapshot { get; private set; } = new HealthSnapshotModel();

        public HealthMonitorService(
            PipeControlClient pipeClient,
            EnvConfigService envService,
            ProcessLifecycleService lifecycleService)
        {
            _pipeClient = pipeClient;
            _envService = envService;
            _lifecycleService = lifecycleService;
            _httpClient = new HttpClient { Timeout = TimeSpan.FromSeconds(4) };
        }

        public void NoteLogLine(LogLineEntry entry)
        {
            if (entry.Message.Contains("failover", StringComparison.OrdinalIgnoreCase)
                || entry.Message.Contains("falling back to", StringComparison.OrdinalIgnoreCase)
                || entry.Message.Contains("rate limit", StringComparison.OrdinalIgnoreCase))
            {
                _lastFailoverLine = $"{entry.TimestampText} {entry.Message}";
            }
        }

        public void Start(string repoRoot, LauncherConfig config)
        {
            Stop();
            _repoRoot = repoRoot;
            _config = config;
            _cts = new CancellationTokenSource();
            var token = _cts.Token;

            _slowTask = Task.Run(() => SlowLoopAsync(token), token);
            _fastTask = Task.Run(() => FastLoopAsync(token), token);
        }

        public void UpdateConfig(LauncherConfig config)
        {
            _config = config;
        }

        public void Stop()
        {
            try { _cts?.Cancel(); } catch { }
            _cts?.Dispose();
            _cts = null;
        }

        public async Task RefreshNowAsync(CancellationToken ct = default)
        {
            if (string.IsNullOrWhiteSpace(_repoRoot) || _config == null) return;
            await CollectSlowAsync(ct).ConfigureAwait(false);
            var snapshot = await CollectFastAsync(ct).ConfigureAwait(false);
            LatestSnapshot = snapshot;
            SnapshotUpdated?.Invoke(snapshot);
        }

        private async Task FastLoopAsync(CancellationToken ct)
        {
            var intervalMs = Math.Max(1000, _config?.FastPollMs ?? 2500);
            using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(intervalMs));
            try
            {
                var initial = await CollectFastAsync(ct).ConfigureAwait(false);
                LatestSnapshot = initial;
                SnapshotUpdated?.Invoke(initial);

                while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
                {
                    var snap = await CollectFastAsync(ct).ConfigureAwait(false);
                    LatestSnapshot = snap;
                    SnapshotUpdated?.Invoke(snap);
                }
            }
            catch (OperationCanceledException)
            {
            }
        }

        private async Task SlowLoopAsync(CancellationToken ct)
        {
            var intervalMs = Math.Max(5000, _config?.SlowPollMs ?? 15000);
            using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(intervalMs));
            try
            {
                await CollectSlowAsync(ct).ConfigureAwait(false);
                while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
                {
                    await CollectSlowAsync(ct).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException)
            {
            }
        }

        private async Task<HealthSnapshotModel> CollectFastAsync(CancellationToken ct)
        {
            var config = _config!;
            var snap = new HealthSnapshotModel
            {
                SqliteTotalBytes = _sqliteTotalBytes,
                ActiveAutomationsCount = _activeAutomationsCount,
                CaptureQueueCount = _captureQueueCount,
                HealthPort = _healthPort,
                LocalApiActive = _localApiActive,
                CloudReachable = _cloudReachable,
                CloudMode = _cloudMode,
                CloudUptimeSec = _cloudUptimeSec,
                VaultFoundCount = _vaultFoundCount,
                VaultTotalCount = _vaultTotalCount,
                TailscaleStatus = _tailscaleStatus,
                LastFailoverLine = _lastFailoverLine
            };

            var configuredProvider = _envService.GetEffectiveValue(_repoRoot, "DEFAULT_PROVIDER")?.Trim().ToLowerInvariant();
            if (string.IsNullOrWhiteSpace(configuredProvider)) configuredProvider = "groq";
            var configuredModel = GetModelForProvider(configuredProvider);
            var hasProviderKey = HasKeyForProvider(configuredProvider);
            snap.ActiveProvider = configuredProvider;
            snap.ActiveModel = configuredModel;

            if (config.IsCloudMode)
            {
                var bridgeStatus = await _pipeClient.GetStatusAsync(PipeControlClient.BridgePipeName, ct, 700).ConfigureAwait(false);
                if (bridgeStatus != null && bridgeStatus.Ok)
                {
                    snap.ActivePid = bridgeStatus.Pid;
                    snap.IsVerifiedPipe = true;
                    snap.UptimeSec = bridgeStatus.UptimeSec;
                    snap.MemoryMb = bridgeStatus.MemoryMb;
                    snap.BridgeState = bridgeStatus.Connected ? "connected" : (bridgeStatus.Mode ?? "connecting");
                    snap.BridgeTargetHost = bridgeStatus.TargetHost;
                    snap.AttachmentSource = _lifecycleService.SpawnedBridgePid == bridgeStatus.Pid ? "managed" : "external";
                    snap.AttachmentLabel = snap.AttachmentSource == "managed"
                        ? $"Managed · Bridge PID {bridgeStatus.Pid}"
                        : $"Attached · Bridge PID {bridgeStatus.Pid} · started externally";

                    snap.State = bridgeStatus.Connected
                        ? BotLifecycleState.Online
                        : (bridgeStatus.Mode == "retrying" ? BotLifecycleState.Degraded : BotLifecycleState.Starting);
                }
                else
                {
                    snap.BridgeState = "stopped";
                    snap.State = BotLifecycleState.Offline;
                    snap.AttachmentLabel = "Bridge not running";
                    snap.AttachmentSource = "none";
                }

                snap.Cards = BuildCloudCards(snap);
                return snap;
            }

            // Local PC mode
            var botStatus = await _pipeClient.GetStatusAsync(PipeControlClient.BotPipeName, ct, 700).ConfigureAwait(false);
            if (botStatus != null && botStatus.Ok)
            {
                _lifecycleService.NoteStatus(botStatus);
                snap.ActivePid = botStatus.Pid;
                snap.IsVerifiedPipe = true;
                snap.UptimeSec = botStatus.UptimeSec;
                snap.MemoryMb = botStatus.MemoryMb;
                snap.DiscordTag = botStatus.DiscordTag;
                snap.MaintenanceReason = botStatus.MaintenanceReason;
                if (!string.IsNullOrWhiteSpace(botStatus.Provider)) snap.ActiveProvider = botStatus.Provider!;
                if (!string.IsNullOrWhiteSpace(botStatus.Model)) snap.ActiveModel = botStatus.Model!;
                if (botStatus.HealthPort > 0) snap.HealthPort = botStatus.HealthPort;

                snap.AttachmentSource = _lifecycleService.SpawnedPid == botStatus.Pid ? "managed" : "external";
                snap.AttachmentLabel = snap.AttachmentSource == "managed"
                    ? $"Managed · PID {botStatus.Pid}"
                    : $"Attached · PID {botStatus.Pid} · started externally";

                var role = (botStatus.Role ?? "bot").ToLowerInvariant();
                var mode = (botStatus.Mode ?? "online").ToLowerInvariant();
                if (role == "maintenance" || mode == "maintenance")
                {
                    snap.State = botStatus.DiscordReady ? BotLifecycleState.Maintenance : BotLifecycleState.Starting;
                }
                else if (mode == "standby")
                {
                    snap.State = BotLifecycleState.Standby;
                }
                else if (botStatus.DiscordReady)
                {
                    snap.State = BotLifecycleState.Online;
                }
                else
                {
                    snap.State = BotLifecycleState.Starting;
                }
            }
            else
            {
                // Fallback: check repo-scoped processes without pipe
                var foundPids = ProcessLifecycleService.FindRepoNodeProcesses(_repoRoot, "index.js");
                if (foundPids.Count > 0)
                {
                    snap.ActivePid = foundPids[0];
                    snap.IsVerifiedPipe = false;
                    snap.State = BotLifecycleState.Degraded;
                    snap.AttachmentSource = "unverified";
                    snap.AttachmentLabel = $"Unverified · PID {foundPids[0]} (no control pipe)";
                }
                else
                {
                    snap.State = BotLifecycleState.Offline;
                    snap.AttachmentSource = "none";
                    snap.AttachmentLabel = "Not running";
                }
            }

            snap.Cards = BuildLocalCards(snap, hasProviderKey);
            return snap;
        }

        private async Task CollectSlowAsync(CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(_repoRoot)) return;

            try
            {
                // SQLite + WAL total size
                var dataDir = Path.Combine(_repoRoot, "data");
                long total = 0;
                if (Directory.Exists(dataDir))
                {
                    foreach (var file in Directory.GetFiles(dataDir, "zenbot_memory.sqlite*"))
                    {
                        try { total += new FileInfo(file).Length; } catch { }
                    }
                }
                _sqliteTotalBytes = total;

                // Active automations count
                var autosPath = Path.Combine(dataDir, "automations.json");
                int autoCount = 0;
                if (File.Exists(autosPath))
                {
                    try
                    {
                        var node = JsonNode.Parse(File.ReadAllText(autosPath));
                        if (node is JsonArray arr)
                        {
                            autoCount = arr.Count(item =>
                            {
                                var enabled = item?["enabled"]?.GetValue<bool?>();
                                var status = item?["status"]?.GetValue<string?>();
                                return enabled != false && !string.Equals(status, "paused", StringComparison.OrdinalIgnoreCase);
                            });
                        }
                    }
                    catch { }
                }
                _activeAutomationsCount = autoCount;

                // Capture queue lines
                var queuePath = Path.Combine(dataDir, "capture-queue.jsonl");
                int queueCount = 0;
                if (File.Exists(queuePath))
                {
                    try { queueCount = File.ReadLines(queuePath).Count(l => !string.IsNullOrWhiteSpace(l)); } catch { }
                }
                _captureQueueCount = queueCount;

                // Local API health port check
                var portStr = _envService.GetEffectiveValue(_repoRoot, "HEALTH_PORT");
                _healthPort = int.TryParse(portStr, out var p) && p > 0 ? p : 0;
                if (_healthPort > 0)
                {
                    try
                    {
                        using var resp = await _httpClient.GetAsync($"http://127.0.0.1:{_healthPort}/health", ct).ConfigureAwait(false);
                        _localApiActive = resp.IsSuccessStatusCode;
                    }
                    catch
                    {
                        _localApiActive = false;
                    }
                }
                else
                {
                    _localApiActive = false;
                }

                // Vault directories
                var zenItems = _envService.LoadEnvFile(Path.Combine(_repoRoot, EnvConfigService.ZenEnvFileName));
                var secItems = _envService.LoadEnvFile(Path.Combine(_repoRoot, EnvConfigService.SecurityEnvFileName));
                var vault = _envService.BuildVaultLockSummary(zenItems, secItems);
                _vaultFoundCount = vault.AllowedDirsFound;
                _vaultTotalCount = vault.AllowedDirsConfigured;

                // Tailscale check (100.64.0.0/10) or "Not required" for wss://
                var bridgeUrl = _envService.GetEffectiveValue(_repoRoot, "PC_BRIDGE_URL") ?? string.Empty;
                if (bridgeUrl.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
                {
                    _tailscaleStatus = "Not required";
                }
                else
                {
                    _tailscaleStatus = DetectTailscaleIp() is string ip ? ip : "Offline";
                }

                // Cloud /health check (never exposes tokens or query strings)
                if (!string.IsNullOrWhiteSpace(bridgeUrl) && Uri.TryCreate(bridgeUrl, UriKind.Absolute, out var uri))
                {
                    var scheme = uri.Scheme.Equals("wss", StringComparison.OrdinalIgnoreCase) ? "https" : "http";
                    var portPart = uri.IsDefaultPort ? string.Empty : $":{uri.Port}";
                    var healthUrl = $"{scheme}://{uri.Host}{portPart}/health";
                    try
                    {
                        using var resp = await _httpClient.GetAsync(healthUrl, ct).ConfigureAwait(false);
                        _cloudReachable = resp.IsSuccessStatusCode;
                        if (resp.IsSuccessStatusCode)
                        {
                            var body = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
                            var json = JsonNode.Parse(body);
                            _cloudMode = json?["mode"]?.GetValue<string?>();
                            _cloudUptimeSec = json?["uptimeSec"]?.GetValue<long?>() ?? 0;
                        }
                    }
                    catch
                    {
                        _cloudReachable = false;
                        _cloudMode = null;
                        _cloudUptimeSec = 0;
                    }
                }
                else
                {
                    _cloudReachable = false;
                    _cloudMode = null;
                    _cloudUptimeSec = 0;
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch
            {
            }
        }

        private List<StatusCardModel> BuildLocalCards(HealthSnapshotModel snap, bool hasProviderKey)
        {
            var botColor = GetStateColor(snap.State);
            var botStateText = snap.State switch
            {
                BotLifecycleState.Online => "ONLINE",
                BotLifecycleState.Starting => "STARTING",
                BotLifecycleState.Standby => "STANDBY",
                BotLifecycleState.Maintenance => "MAINTENANCE",
                BotLifecycleState.Stopping => "STOPPING",
                BotLifecycleState.Degraded => "UNVERIFIED",
                BotLifecycleState.Crashed => "CRASHED",
                _ => "OFFLINE"
            };
            var botDetail = snap.State switch
            {
                BotLifecycleState.Maintenance => string.IsNullOrWhiteSpace(snap.MaintenanceReason)
                    ? "DND responder"
                    : snap.MaintenanceReason!,
                BotLifecycleState.Online when snap.ActivePid.HasValue =>
                    $"Online · up {FormatUptime(snap.UptimeSec)}",
                BotLifecycleState.Standby when snap.ActivePid.HasValue =>
                    "Standby",
                BotLifecycleState.Degraded when snap.ActivePid.HasValue =>
                    "Restart to enable pipe",
                BotLifecycleState.Starting when snap.ActivePid.HasValue =>
                    "Connecting gateway…",
                _ => "Stopped intentionally"
            };
            var botTechnicalDetail = snap.ActivePid.HasValue
                ? snap.State switch
                {
                    BotLifecycleState.Online or BotLifecycleState.Standby =>
                        $"PID {snap.ActivePid} · {snap.MemoryMb:0.#} MB",
                    BotLifecycleState.Maintenance or BotLifecycleState.Degraded or BotLifecycleState.Starting =>
                        $"PID {snap.ActivePid}",
                    _ => string.Empty
                }
                : string.Empty;

            var apiState = snap.HealthPort <= 0
                ? "OFF (OPTIONAL)"
                : (snap.LocalApiActive ? $":{snap.HealthPort}" : "OFFLINE");
            var apiColor = snap.HealthPort <= 0 ? "#94A3B8" : (snap.LocalApiActive ? "#34D399" : "#FB923C");
            var apiDetail = snap.CaptureQueueCount > 0
                ? $"{snap.CaptureQueueCount} queued capture(s)"
                : (snap.HealthPort <= 0 ? "Set HEALTH_PORT=3000 to enable" : "Ready for /api/capture");

            var sqliteMb = snap.SqliteTotalBytes / (1024.0 * 1024.0);
            var memDetail = snap.ActiveAutomationsCount switch
            {
                0 => "No active automations",
                1 => "1 active automation",
                _ => $"{snap.ActiveAutomationsCount} active automations"
            };
            var memTechnicalDetail = $"{sqliteMb:0.0} MB DB+WAL";

            var aiState = hasProviderKey ? snap.ActiveProvider.ToUpperInvariant() : "KEY MISSING";
            var aiColor = hasProviderKey ? "#818CF8" : "#F87171";
            var aiDetail = !string.IsNullOrWhiteSpace(snap.LastFailoverLine)
                ? $"Last failover: {snap.LastFailoverLine}"
                : (string.IsNullOrWhiteSpace(snap.ActiveModel) ? "Configured model" : snap.ActiveModel);

            return new List<StatusCardModel>
            {
                new StatusCardModel
                {
                    Id = "bot",
                    Title = "DISCORD BOT",
                    StateText = botStateText,
                    Detail = botDetail,
                    TechnicalDetail = botTechnicalDetail,
                    ToolTipText = snap.DiscordTag != null ? $"Logged in as {snap.DiscordTag}" : "Double-click to filter bot logs; right-click for actions.",
                    StateColorHex = botColor,
                    BorderAccentHex = snap.State == BotLifecycleState.Online ? "#1E3A3A" : "#334155",
                    ActionTag = "bot"
                },
                new StatusCardModel
                {
                    Id = "ai",
                    Title = "AI PROVIDER",
                    StateText = aiState,
                    Detail = aiDetail,
                    ToolTipText = "Double-click to open Bot Settings; right-click to test AI.",
                    StateColorHex = aiColor,
                    BorderAccentHex = "#334155",
                    ActionTag = "ai"
                },
                new StatusCardModel
                {
                    Id = "memory",
                    Title = "MEMORY & AUTOMATIONS",
                    StateText = $"{snap.ActiveAutomationsCount} ACTIVE",
                    Detail = memDetail,
                    TechnicalDetail = memTechnicalDetail,
                    ToolTipText = "SQLite FTS5 + Daily JARVIS database and automations. Double-click to open data folder.",
                    StateColorHex = "#38BDF8",
                    BorderAccentHex = "#334155",
                    ActionTag = "memory"
                },
                new StatusCardModel
                {
                    Id = "api",
                    Title = "LOCAL API",
                    StateText = apiState,
                    Detail = apiDetail,
                    ToolTipText = "Optional embedded /health and /api/capture server. Right-click to copy URL or run Quick Capture.",
                    StateColorHex = apiColor,
                    BorderAccentHex = "#334155",
                    IsOptionalOff = snap.HealthPort <= 0,
                    ActionTag = "api"
                }
            };
        }

        private List<StatusCardModel> BuildCloudCards(HealthSnapshotModel snap)
        {
            var bridgeUrl = _envService.GetEffectiveValue(_repoRoot, "PC_BRIDGE_URL");
            var cloudConfigured = !string.IsNullOrWhiteSpace(bridgeUrl);
            var cloudState = !cloudConfigured ? "NOT CONFIGURED" : (snap.CloudReachable ? (snap.CloudMode?.ToUpperInvariant() ?? "ONLINE") : "UNREACHABLE");
            var cloudColor = !cloudConfigured ? "#94A3B8" : (snap.CloudReachable ? "#34D399" : "#FB923C");
            var cloudDetail = !cloudConfigured ? "Set PC_BRIDGE_URL in Security" : (snap.CloudReachable ? $"up {FormatUptime(snap.CloudUptimeSec)}" : "Cloud /health check failed");

            var bridgeState = snap.BridgeState.ToUpperInvariant();
            var bridgeColor = snap.BridgeState switch
            {
                "connected" => "#34D399",
                "connecting" => "#38BDF8",
                "retrying" => "#FB923C",
                _ => "#94A3B8"
            };

            var vaultOk = snap.VaultTotalCount > 0 && snap.VaultFoundCount == snap.VaultTotalCount;
            var tsColor = snap.TailscaleStatus == "Not required" ? "#94A3B8" : (snap.TailscaleStatus == "Offline" ? "#FB923C" : "#34D399");

            return new List<StatusCardModel>
            {
                new StatusCardModel
                {
                    Id = "cloud-bot",
                    Title = "CLOUD BOT",
                    StateText = cloudState,
                    Detail = cloudDetail,
                    StateColorHex = cloudColor,
                    IsOptionalOff = !cloudConfigured,
                    ActionTag = "cloud-bot"
                },
                new StatusCardModel
                {
                    Id = "bridge",
                    Title = "PC BRIDGE",
                    StateText = bridgeState,
                    Detail = string.IsNullOrWhiteSpace(snap.BridgeTargetHost) ? "Outbound WebSocket daemon" : snap.BridgeTargetHost!,
                    StateColorHex = bridgeColor,
                    ActionTag = "bridge"
                },
                new StatusCardModel
                {
                    Id = "vault",
                    Title = "PERSONAL VAULT",
                    StateText = $"{snap.VaultFoundCount} / {snap.VaultTotalCount} DIRS",
                    Detail = vaultOk ? "All allowed folders found" : "Check VAULT_ALLOWED_DIRS",
                    StateColorHex = vaultOk ? "#34D399" : "#FBBF24",
                    ActionTag = "vault"
                },
                new StatusCardModel
                {
                    Id = "tailscale",
                    Title = "TAILSCALE",
                    StateText = snap.TailscaleStatus == "Not required" ? "OPTIONAL" : (snap.TailscaleStatus == "Offline" ? "OFFLINE" : "CONNECTED"),
                    Detail = snap.TailscaleStatus == "Not required" ? "Not required for wss://" : snap.TailscaleStatus,
                    StateColorHex = tsColor,
                    IsOptionalOff = snap.TailscaleStatus == "Not required",
                    ActionTag = "tailscale"
                }
            };
        }

        public async Task<SetupSummary> RunSetupChecksAsync(string repoRoot, CancellationToken ct = default)
        {
            var items = new List<PrerequisiteItem>();

            // 1. Node.js
            var (nodeCode, nodeOut) = await RunQuickCmdAsync("node", "--version", repoRoot, ct).ConfigureAwait(false);
            items.Add(new PrerequisiteItem
            {
                Id = "node",
                Name = "Node.js",
                IsOk = nodeCode == 0,
                StatusText = nodeCode == 0 ? nodeOut.Trim() : "Missing",
                Detail = nodeCode == 0 ? "Detected on PATH." : "Node.js 20+ (24 recommended) not found.",
                Guidance = "Install Node.js LTS from https://nodejs.org/ and restart the launcher.",
                FixLabel = "Download Node.js",
                FixAction = "OpenUrl",
                FixTarget = "https://nodejs.org/"
            });

            // 2. node:sqlite
            var (sqliteCode, _) = await RunQuickCmdAsync("node", "-e \"require('node:sqlite')\"", repoRoot, ct).ConfigureAwait(false);
            items.Add(new PrerequisiteItem
            {
                Id = "sqlite",
                Name = "node:sqlite",
                IsOk = sqliteCode == 0,
                IsWarning = sqliteCode != 0,
                StatusText = sqliteCode == 0 ? "Supported" : "Unavailable",
                Detail = sqliteCode == 0 ? "Built-in SQLite FTS5 engine available." : "Upgrade to Node 22.5+/24 for built-in node:sqlite.",
                Guidance = "Daily JARVIS memory requires Node.js with built-in node:sqlite.",
                FixLabel = "Download Node.js",
                FixAction = "OpenUrl",
                FixTarget = "https://nodejs.org/en/download"
            });

            // 3. node_modules
            var nmExists = Directory.Exists(Path.Combine(repoRoot, "node_modules"));
            items.Add(new PrerequisiteItem
            {
                Id = "node_modules",
                Name = "Dependencies (node_modules)",
                IsOk = nmExists,
                StatusText = nmExists ? "Installed" : "Missing",
                Detail = nmExists ? "node_modules folder found." : "Run npm install in repository root.",
                Guidance = "Open a terminal in the repo root and run npm install.",
                FixLabel = "Open npm install docs",
                FixAction = "OpenUrl",
                FixTarget = "https://docs.npmjs.com/cli/v10/commands/npm-install"
            });

            // 4. zen.env & security.env
            var zenEnvExists = File.Exists(Path.Combine(repoRoot, "zen.env"));
            var secEnvExists = File.Exists(Path.Combine(repoRoot, "security.env"));
            items.Add(new PrerequisiteItem
            {
                Id = "zen-env",
                Name = "zen.env",
                IsOk = zenEnvExists,
                StatusText = zenEnvExists ? "Present" : "Missing",
                Detail = zenEnvExists ? "Runtime configuration found." : "Copy .env.example to zen.env.",
                Guidance = "Use Config & Keys to create/configure zen.env.",
                FixLabel = "Create zen.env from template",
                FixAction = "CreateFromTemplate",
                FixTarget = "zen.env"
            });
            items.Add(new PrerequisiteItem
            {
                Id = "security-env",
                Name = "security.env",
                IsOk = secEnvExists,
                IsWarning = !secEnvExists,
                StatusText = secEnvExists ? "Present" : "Missing",
                Detail = secEnvExists ? "Owner/Vault security lock found." : "Copy security.env.example to security.env.",
                Guidance = "Recommended for fail-closed owner & vault protection.",
                FixLabel = "Create security.env from template",
                FixAction = "CreateFromTemplate",
                FixTarget = "security.env"
            });

            // 5. Token & primary LLM key presence (boolean only — NEVER reveal values)
            var hasDiscordToken = !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(repoRoot, "DISCORD_TOKEN"));
            items.Add(new PrerequisiteItem
            {
                Id = "discord-token",
                Name = "DISCORD_TOKEN",
                IsOk = hasDiscordToken,
                StatusText = hasDiscordToken ? "Set" : "Missing",
                Detail = hasDiscordToken ? "Bot token configured (masked)." : "Required to log into Discord.",
                Guidance = "Set DISCORD_TOKEN in Config & Keys -> General (zen.env).",
                FixLabel = "Set token in Config & Keys",
                FixAction = "OpenConfig",
                FixTarget = "zen.env"
            });

            var provider = (_envService.GetEffectiveValue(repoRoot, "DEFAULT_PROVIDER") ?? "groq").Trim().ToLowerInvariant();
            var hasLlmKey = HasKeyForProvider(provider);
            items.Add(new PrerequisiteItem
            {
                Id = "llm-key",
                Name = $"Primary LLM Key ({provider})",
                IsOk = hasLlmKey,
                IsWarning = !hasLlmKey,
                StatusText = hasLlmKey ? "Set" : "Missing",
                Detail = hasLlmKey ? $"Credentials detected for {provider} (masked)." : $"Missing API key/config for {provider}.",
                Guidance = "Configure the API key for your active provider in Config & Keys.",
                FixLabel = "Set API key in Config & Keys",
                FixAction = "OpenConfig",
                FixTarget = "zen.env"
            });

            return new SetupSummary
            {
                Items = items,
                AllOk = items.All(i => i.IsOk),
                HasWarnings = items.Any(i => !i.IsOk)
            };
        }

        private bool HasKeyForProvider(string provider)
        {
            return provider switch
            {
                "groq" => !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "GROQ_API_KEY")),
                "gemini" => !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "GEMINI_API_KEY")),
                "cloudflare" => !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "CLOUDFLARE_API_TOKEN"))
                    && !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "CLOUDFLARE_ACCOUNT_ID")),
                "openrouter" => !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "OPENROUTER_API_KEY")),
                "cerebras" => !string.IsNullOrWhiteSpace(_envService.GetEffectiveValue(_repoRoot, "CEREBRAS_API_KEY")),
                "hermes" => true,
                _ => false
            };
        }

        private string GetModelForProvider(string provider)
        {
            var key = provider switch
            {
                "groq" => "GROQ_MODEL",
                "gemini" => "GEMINI_MODEL",
                "cloudflare" => "CLOUDFLARE_MODEL",
                "openrouter" => "OPENROUTER_MODEL",
                "cerebras" => "CEREBRAS_MODEL",
                "hermes" => "HERMES_MODEL",
                _ => "GROQ_MODEL"
            };
            return _envService.GetEffectiveValue(_repoRoot, key) ?? string.Empty;
        }

        private static string? DetectTailscaleIp()
        {
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        var bytes = ua.Address.GetAddressBytes();
                        if (bytes[0] == 100 && bytes[1] >= 64 && bytes[1] <= 127)
                        {
                            return ua.Address.ToString();
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        private static async Task<(int ExitCode, string Output)> RunQuickCmdAsync(string file, string args, string cwd, CancellationToken ct)
        {
            try
            {
                using var proc = new Process
                {
                    StartInfo = new ProcessStartInfo
                    {
                        FileName = file,
                        Arguments = args,
                        WorkingDirectory = cwd,
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true
                    }
                };
                proc.Start();
                var outTask = proc.StandardOutput.ReadToEndAsync(ct);
                var errTask = proc.StandardError.ReadToEndAsync(ct);
                await proc.WaitForExitAsync(ct).ConfigureAwait(false);
                var output = await outTask.ConfigureAwait(false);
                var err = await errTask.ConfigureAwait(false);
                return (proc.ExitCode, string.IsNullOrWhiteSpace(output) ? err : output);
            }
            catch (Exception ex)
            {
                return (-1, ex.Message);
            }
        }

        public static string GetStateColor(BotLifecycleState state) => state switch
        {
            BotLifecycleState.Online => "#34D399",
            BotLifecycleState.Starting or BotLifecycleState.Stopping => "#38BDF8",
            BotLifecycleState.Maintenance => "#FBBF24",
            BotLifecycleState.Standby => "#A78BFA",
            BotLifecycleState.Degraded => "#FB923C",
            BotLifecycleState.Crashed => "#F87171",
            _ => "#94A3B8"
        };

        public static string FormatUptime(long seconds)
        {
            if (seconds <= 0) return "0m";
            var ts = TimeSpan.FromSeconds(seconds);
            if (ts.TotalDays >= 1) return $"{(int)ts.TotalDays}d {ts.Hours}h";
            if (ts.TotalHours >= 1) return $"{(int)ts.TotalHours}h {ts.Minutes}m";
            if (ts.TotalMinutes >= 1) return $"{ts.Minutes}m {ts.Seconds}s";
            return $"{ts.Seconds}s";
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            Stop();
            _httpClient.Dispose();
        }
    }
}
