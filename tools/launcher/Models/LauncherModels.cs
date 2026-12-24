using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

#nullable enable

namespace ZenLauncher.Models
{
    public enum LauncherMode
    {
        LocalPc,
        CloudCompanion
    }

    public enum BotLifecycleState
    {
        Offline,
        Starting,
        Online,
        Standby,
        Maintenance,
        Stopping,
        Degraded,
        Crashed
    }

    public enum LogLevel
    {
        Trace,
        Debug,
        Info,
        Success,
        Warn,
        Error,
        Bot
    }

    public class EditableConfigFile
    {
        public string Id { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public string Path { get; set; } = string.Empty;
        public string? TemplatePath { get; set; }
        public string Kind { get; set; } = "env";
        public string Description { get; set; } = string.Empty;
        public bool IsSecretFile { get; set; }
    }

    public class TaskItemDefinition
    {
        public string Id { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public string Group { get; set; } = "General";
        public string Description { get; set; } = string.Empty;
        public string Command { get; set; } = string.Empty;
        public List<string> Arguments { get; set; } = new List<string>();
        public string WorkingDirectory { get; set; } = ".";
        public bool RequiresCaptureSetup { get; set; }
        public int EstimatedSeconds { get; set; }
        public string? Note { get; set; }
    }

    public class LauncherDisplayOptions
    {
        public bool ShowTools { get; set; } = true;
        public bool ShowDetails { get; set; }
        public bool ShowTechnicalDetails { get; set; }
        public bool ShowUnusedFeatures { get; set; }
        public bool ShowLastEvent { get; set; }
        public bool ShowModeSwitch { get; set; }
    }

    public class LauncherConfig
    {
        private bool _loadFailed;

        private static readonly JsonSerializerOptions JsonOptions = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true,
            WriteIndented = true,
            ReadCommentHandling = JsonCommentHandling.Skip,
            AllowTrailingCommas = true
        };

        public string AppName { get; set; } = "ZenBot";
        public string Subtitle { get; set; } = "Personal AI Discord Assistant Control Center";
        public string WorkspaceRoot { get; set; } = "../..";
        public string Mode { get; set; } = "local";
        public bool MinimizeToTray { get; set; } = true;
        public string LastMaintenanceReason { get; set; } = "Upgrading systems & applying improvements";
        public List<string> MaintenancePresets { get; set; } = new List<string>();
        public bool ConsoleExpanded { get; set; }
        public double ExpandedWindowWidth { get; set; } = 400.0;
        public double ExpandedWindowHeight { get; set; } = 640.0;
        public int FastPollMs { get; set; } = 2500;
        public int SlowPollMs { get; set; } = 15000;
        public LauncherDisplayOptions Display { get; set; } = new LauncherDisplayOptions();
        public List<EditableConfigFile> EditableConfigFiles { get; set; } = new List<EditableConfigFile>();
        public List<TaskItemDefinition> Tasks { get; set; } = new List<TaskItemDefinition>();

        [JsonIgnore]
        public string? ConfigFilePath { get; set; }

        [JsonIgnore]
        public string? ResolvedWorkspaceRoot { get; set; }

        [JsonIgnore]
        public bool IsCloudMode => string.Equals(Mode, "cloud", StringComparison.OrdinalIgnoreCase);

        public void Normalize()
        {
            AppName = NormalizeText(AppName, "ZenBot");
            Subtitle = NormalizeText(Subtitle, "Personal AI Discord Assistant Control Center");
            WorkspaceRoot = NormalizeText(WorkspaceRoot, "../..");
            Mode = NormalizeText(Mode, "local");
            LastMaintenanceReason = NormalizeText(LastMaintenanceReason, "Upgrading systems & applying improvements");
            Display ??= new LauncherDisplayOptions();

            MaintenancePresets ??= new List<string>();
            MaintenancePresets = MaintenancePresets
                .Where(preset => !string.IsNullOrWhiteSpace(preset))
                .Select(preset => preset.Trim())
                .ToList();

            if (double.IsNaN(ExpandedWindowWidth) || double.IsInfinity(ExpandedWindowWidth) || ExpandedWindowWidth <= 0)
            {
                ExpandedWindowWidth = 400.0;
            }

            if (double.IsNaN(ExpandedWindowHeight) || double.IsInfinity(ExpandedWindowHeight) || ExpandedWindowHeight <= 0)
            {
                ExpandedWindowHeight = 640.0;
            }

            if (FastPollMs <= 0)
            {
                FastPollMs = 2500;
            }

            if (SlowPollMs <= 0)
            {
                SlowPollMs = 15000;
            }

            if (SlowPollMs < FastPollMs)
            {
                SlowPollMs = FastPollMs;
            }

            EditableConfigFiles ??= new List<EditableConfigFile>();
            EditableConfigFiles = EditableConfigFiles.Where(file => file is not null).ToList();
            foreach (var file in EditableConfigFiles)
            {
                file.Id = EnsureText(file.Id).Trim();
                file.Name = EnsureText(file.Name).Trim();
                file.Path = EnsureText(file.Path).Trim();
                file.TemplatePath = string.IsNullOrWhiteSpace(file.TemplatePath) ? null : file.TemplatePath!.Trim();
                file.Kind = NormalizeText(file.Kind, "env");
                file.Description = EnsureText(file.Description);
            }

            Tasks ??= new List<TaskItemDefinition>();
            Tasks = Tasks.Where(task => task is not null).ToList();
            foreach (var task in Tasks)
            {
                task.Id = EnsureText(task.Id).Trim();
                task.Name = EnsureText(task.Name).Trim();
                task.Group = NormalizeText(task.Group, "General");
                task.Description = EnsureText(task.Description);
                task.Command = EnsureText(task.Command).Trim();
                task.Arguments ??= new List<string>();
                task.Arguments = task.Arguments.Where(argument => argument is not null).ToList();
                task.WorkingDirectory = NormalizeText(task.WorkingDirectory, ".");
                if (task.EstimatedSeconds < 0)
                {
                    task.EstimatedSeconds = 0;
                }
                task.Note = string.IsNullOrWhiteSpace(task.Note) ? null : task.Note;
            }
        }

        public void ResolvePaths(string configPath)
        {
            var effectivePath = string.IsNullOrWhiteSpace(configPath)
                ? Path.Combine(AppContext.BaseDirectory, "launcher.config.json")
                : configPath.Trim();

            ConfigFilePath = Path.GetFullPath(effectivePath);

            var configDirectory = Path.GetDirectoryName(ConfigFilePath);
            if (string.IsNullOrWhiteSpace(configDirectory))
            {
                configDirectory = AppContext.BaseDirectory;
            }

            var workspaceRoot = string.IsNullOrWhiteSpace(WorkspaceRoot) ? "../.." : WorkspaceRoot.Trim();
            ResolvedWorkspaceRoot = Path.GetFullPath(Path.Combine(configDirectory!, workspaceRoot));
        }

        public static LauncherConfig Load(string? explicitPath = null)
        {
            string? configPath = null;

            if (!string.IsNullOrWhiteSpace(explicitPath))
            {
                configPath = Path.GetFullPath(explicitPath!.Trim());
            }
            else
            {
                var baseCandidate = Path.Combine(AppContext.BaseDirectory, "launcher.config.json");
                if (File.Exists(baseCandidate))
                {
                    configPath = baseCandidate;
                }
                else
                {
                    configPath = FindConfigUpwards(AppContext.BaseDirectory);
                    if (configPath is null)
                    {
                        configPath = FindConfigUpwards(Environment.CurrentDirectory);
                    }
                }
            }

            LauncherConfig config;
            if (configPath is not null && File.Exists(configPath))
            {
                try
                {
                    var json = File.ReadAllText(configPath);
                    config = JsonSerializer.Deserialize<LauncherConfig>(json, JsonOptions) ?? new LauncherConfig();
                }
                catch (JsonException)
                {
                    config = new LauncherConfig();
                    config._loadFailed = true;
                }
                catch (IOException)
                {
                    config = new LauncherConfig();
                    config._loadFailed = true;
                }
                catch (UnauthorizedAccessException)
                {
                    config = new LauncherConfig();
                    config._loadFailed = true;
                }
            }
            else
            {
                config = new LauncherConfig();
                configPath ??= Path.Combine(AppContext.BaseDirectory, "launcher.config.json");
            }

            config.Normalize();
            config.ResolvePaths(configPath!);
            return config;
        }

        public void Save()
        {
            if (_loadFailed)
            {
                throw new InvalidOperationException(
                    "Refusing to overwrite launcher.config.json because it failed to load. Fix or restore the file, then restart the launcher.");
            }

            Normalize();

            if (string.IsNullOrWhiteSpace(ConfigFilePath))
            {
                ResolvePaths(Path.Combine(AppContext.BaseDirectory, "launcher.config.json"));
            }
            else if (string.IsNullOrWhiteSpace(ResolvedWorkspaceRoot))
            {
                ResolvePaths(ConfigFilePath!);
            }

            var targetPath = Path.GetFullPath(ConfigFilePath!);
            var json = JsonSerializer.Serialize(this, JsonOptions);
            WriteAllText(targetPath, json);

            var repoTargetPath = FindExistingRepoConfigPath();
            if (!string.IsNullOrWhiteSpace(repoTargetPath))
            {
                var fullRepoTarget = Path.GetFullPath(repoTargetPath);
                if (!string.Equals(fullRepoTarget, targetPath, StringComparison.OrdinalIgnoreCase))
                {
                    WriteAllText(fullRepoTarget, json);
                }
            }
        }

        private static string NormalizeText(string? value, string fallback)
        {
            return string.IsNullOrWhiteSpace(value) ? fallback : value.Trim();
        }

        private static string EnsureText(string? value)
        {
            return value ?? string.Empty;
        }

        private static string? FindConfigUpwards(string startDirectory)
        {
            if (string.IsNullOrWhiteSpace(startDirectory))
            {
                return null;
            }

            DirectoryInfo? directory;
            try
            {
                directory = new DirectoryInfo(Path.GetFullPath(startDirectory));
            }
            catch (Exception)
            {
                return null;
            }

            while (directory is not null)
            {
                var candidate = Path.Combine(directory.FullName, "tools", "launcher", "launcher.config.json");
                if (File.Exists(candidate))
                {
                    return candidate;
                }

                directory = directory.Parent;
            }

            return null;
        }

        private string? FindExistingRepoConfigPath()
        {
            var searchStarts = new List<string>();

            if (!string.IsNullOrWhiteSpace(ResolvedWorkspaceRoot))
            {
                searchStarts.Add(ResolvedWorkspaceRoot!);
            }

            if (!string.IsNullOrWhiteSpace(ConfigFilePath))
            {
                var configDirectory = Path.GetDirectoryName(ConfigFilePath);
                if (!string.IsNullOrWhiteSpace(configDirectory))
                {
                    searchStarts.Add(configDirectory!);
                }
            }

            searchStarts.Add(AppContext.BaseDirectory);
            searchStarts.Add(Environment.CurrentDirectory);

            foreach (var start in searchStarts)
            {
                var found = FindConfigUpwards(start);
                if (found is not null)
                {
                    return found;
                }
            }

            return null;
        }

        private static void WriteAllText(string path, string content)
        {
            var directory = Path.GetDirectoryName(path);
            if (!string.IsNullOrWhiteSpace(directory))
            {
                Directory.CreateDirectory(directory);
            }

            var tempPath = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tempPath, content, new UTF8Encoding(false));
                if (File.Exists(path))
                {
                    File.Replace(tempPath, path, null);
                }
                else
                {
                    File.Move(tempPath, path);
                }
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try
                    {
                        File.Delete(tempPath);
                    }
                    catch (IOException)
                    {
                    }
                    catch (UnauthorizedAccessException)
                    {
                    }
                }
            }
        }
    }

    public class PipeStatusResponse
    {
        public bool Ok { get; set; }
        public int Pid { get; set; }
        public string? Role { get; set; }
        public string? Mode { get; set; }
        public bool DiscordReady { get; set; }
        public string? DiscordTag { get; set; }
        public int? WsStatus { get; set; }
        public long UptimeSec { get; set; }
        public double MemoryMb { get; set; }
        public string? RepoRoot { get; set; }
        public string? Provider { get; set; }
        public string? Model { get; set; }
        public string? MaintenanceReason { get; set; }
        public int HealthPort { get; set; }
        public bool BridgeEnabled { get; set; }
        public bool BridgeConnected { get; set; }
        public bool Connected { get; set; }
        public string? TargetHost { get; set; }
        public bool Stopping { get; set; }
        public bool Woken { get; set; }
        public string? Error { get; set; }
    }

    public class StatusCardModel : INotifyPropertyChanged
    {
        private string _id = string.Empty;
        private string _title = string.Empty;
        private string _stateText = string.Empty;
        private string _detail = string.Empty;
        private string _technicalDetail = string.Empty;
        private string _toolTipText = string.Empty;
        private string _stateColorHex = "#94A3B8";
        private string _borderAccentHex = "#334155";
        private bool _isOptionalOff;
        private string? _actionTag;

        public string Id
        {
            get => _id;
            set => SetProperty(ref _id, value ?? string.Empty);
        }

        public string Title
        {
            get => _title;
            set => SetProperty(ref _title, value ?? string.Empty);
        }

        public string StateText
        {
            get => _stateText;
            set => SetProperty(ref _stateText, value ?? string.Empty);
        }

        public string Detail
        {
            get => _detail;
            set => SetProperty(ref _detail, value ?? string.Empty);
        }

        public string TechnicalDetail
        {
            get => _technicalDetail;
            set => SetProperty(ref _technicalDetail, value ?? string.Empty);
        }

        public string ToolTipText
        {
            get => _toolTipText;
            set => SetProperty(ref _toolTipText, value ?? string.Empty);
        }

        public string StateColorHex
        {
            get => _stateColorHex;
            set => SetProperty(ref _stateColorHex, value ?? "#94A3B8");
        }

        public string BorderAccentHex
        {
            get => _borderAccentHex;
            set => SetProperty(ref _borderAccentHex, value ?? "#334155");
        }

        public bool IsOptionalOff
        {
            get => _isOptionalOff;
            set => SetProperty(ref _isOptionalOff, value);
        }

        public string? ActionTag
        {
            get => _actionTag;
            set => SetProperty(ref _actionTag, value);
        }

        public event PropertyChangedEventHandler? PropertyChanged;

        protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
        {
            if (EqualityComparer<T>.Default.Equals(field, value))
            {
                return false;
            }

            field = value;
            OnPropertyChanged(propertyName);
            return true;
        }

        protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
        {
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName ?? string.Empty));
        }
    }

    public class LogLineEntry
    {
        private bool? _isError;
        private bool? _isWarning;

        public string TimestampText { get; set; } = string.Empty;
        public LogLevel Level { get; set; } = LogLevel.Info;
        public string Source { get; set; } = "bot";
        public string Message { get; set; } = string.Empty;
        public string RawLine { get; set; } = string.Empty;
        public List<string> StackTraceLines { get; set; } = new List<string>();

        public bool IsError
        {
            get => _isError ?? Level == LogLevel.Error;
            set => _isError = value;
        }

        public bool IsWarning
        {
            get => _isWarning ?? Level == LogLevel.Warn;
            set => _isWarning = value;
        }

        public string LevelBarColorHex { get; set; } = "#64748B";
        public string RowBackgroundHex { get; set; } = "Transparent";

        public string FormattedCopyText
        {
            get
            {
                var header = !string.IsNullOrWhiteSpace(RawLine) ? RawLine : BuildHeader();
                if (StackTraceLines is null || StackTraceLines.Count == 0)
                {
                    return header;
                }

                var stack = string.Join(
                    Environment.NewLine,
                    StackTraceLines.Where(line => !string.IsNullOrWhiteSpace(line)));

                return string.IsNullOrWhiteSpace(stack)
                    ? header
                    : header + Environment.NewLine + stack;
            }
        }

        private string BuildHeader()
        {
            var builder = new StringBuilder();

            if (!string.IsNullOrWhiteSpace(TimestampText))
            {
                builder.Append('[').Append(TimestampText).Append("] ");
            }

            builder.Append('[').Append(Level).Append("] ");

            if (!string.IsNullOrWhiteSpace(Source))
            {
                builder.Append('[').Append(Source).Append("] ");
            }

            builder.Append(Message ?? string.Empty);
            return builder.ToString().TrimEnd();
        }
    }

    public class EnvLineItem : INotifyPropertyChanged
    {
        private int _lineIndex;
        private bool _isCommentOrBlank;
        private string _rawLine = string.Empty;
        private string _key = string.Empty;
        private string _value = string.Empty;
        private bool _isSecret;
        private bool _isRevealed;
        private string? _overrideNote;
        private bool _hasOverride;

        public int LineIndex
        {
            get => _lineIndex;
            set => SetProperty(ref _lineIndex, value);
        }

        public bool IsCommentOrBlank
        {
            get => _isCommentOrBlank;
            set => SetProperty(ref _isCommentOrBlank, value);
        }

        public string RawLine
        {
            get => _rawLine;
            set => SetProperty(ref _rawLine, value ?? string.Empty);
        }

        public string Key
        {
            get => _key;
            set => SetProperty(ref _key, value ?? string.Empty);
        }

        public string Value
        {
            get => _value;
            set
            {
                if (SetProperty(ref _value, value ?? string.Empty))
                {
                    OnPropertyChanged(nameof(DisplayValue));
                    OnPropertyChanged(nameof(ToggleLabel));
                }
            }
        }

        public bool IsSecret
        {
            get => _isSecret;
            set
            {
                if (SetProperty(ref _isSecret, value))
                {
                    OnPropertyChanged(nameof(DisplayValue));
                    OnPropertyChanged(nameof(ToggleLabel));
                }
            }
        }

        public bool IsRevealed
        {
            get => _isRevealed;
            set
            {
                if (SetProperty(ref _isRevealed, value))
                {
                    OnPropertyChanged(nameof(DisplayValue));
                    OnPropertyChanged(nameof(ToggleLabel));
                }
            }
        }

        public string? OverrideNote
        {
            get => _overrideNote;
            set
            {
                if (SetProperty(ref _overrideNote, value))
                {
                    OnPropertyChanged(nameof(DisplayValue));
                    OnPropertyChanged(nameof(ToggleLabel));
                }
            }
        }

        public bool HasOverride
        {
            get => _hasOverride;
            set
            {
                if (SetProperty(ref _hasOverride, value))
                {
                    OnPropertyChanged(nameof(DisplayValue));
                    OnPropertyChanged(nameof(ToggleLabel));
                }
            }
        }

        public string DisplayValue => IsSecret && !IsRevealed
            ? (string.IsNullOrWhiteSpace(Value) ? "Missing" : "Set")
            : Value;

        public string ToggleLabel => IsRevealed ? "Hide" : "Reveal";

        public event PropertyChangedEventHandler? PropertyChanged;

        protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string? propertyName = null)
        {
            if (EqualityComparer<T>.Default.Equals(field, value))
            {
                return false;
            }

            field = value;
            OnPropertyChanged(propertyName);
            return true;
        }

        protected void OnPropertyChanged([CallerMemberName] string? propertyName = null)
        {
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName ?? string.Empty));
        }
    }

    public class VaultLockSummary
    {
        private bool? _isFullyLocked;

        public bool OwnerIdConfigured { get; set; }
        public bool OwnerUsernameConfigured { get; set; }
        public string OwnerIdMasked { get; set; } = string.Empty;
        public string OwnerUsername { get; set; } = string.Empty;
        public bool RequireDmOnly { get; set; }
        public int AllowedDirsConfigured { get; set; }
        public int AllowedDirsFound { get; set; }
        public List<string> MissingDirs { get; set; } = new List<string>();
        public string SummaryText { get; set; } = string.Empty;

        public bool IsFullyLocked
        {
            get => _isFullyLocked ?? (
                OwnerIdConfigured &&
                OwnerUsernameConfigured &&
                RequireDmOnly &&
                AllowedDirsConfigured > 0 &&
                AllowedDirsFound >= AllowedDirsConfigured &&
                MissingDirs is { Count: 0 });
            set => _isFullyLocked = value;
        }
    }

    public class BotProfileData
    {
        public string Activity { get; set; } = string.Empty;
        public string ActivityType { get; set; } = "Playing";
        public string Presence { get; set; } = "online";
        public string Bio { get; set; } = string.Empty;
    }

    public class PrerequisiteItem
    {
        public string Id { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public string StatusText { get; set; } = string.Empty;
        public string Detail { get; set; } = string.Empty;
        public bool IsOk { get; set; }
        public bool IsWarning { get; set; }
        public string Guidance { get; set; } = string.Empty;
        public string FixLabel { get; set; } = string.Empty;
        public string FixAction { get; set; } = string.Empty;
        public string FixTarget { get; set; } = string.Empty;
    }

    public class SetupSummary
    {
        private bool? _allOk;
        private bool? _hasWarnings;

        public List<PrerequisiteItem> Items { get; set; } = new List<PrerequisiteItem>();

        public bool AllOk
        {
            get => _allOk ?? (Items is { Count: > 0 } && Items.All(item => item.IsOk));
            set => _allOk = value;
        }

        public bool HasWarnings
        {
            get => _hasWarnings ?? (Items is not null && Items.Any(item => item.IsWarning));
            set => _hasWarnings = value;
        }
    }

    public class HealthSnapshotModel
    {
        public BotLifecycleState State { get; set; }
        public string AttachmentLabel { get; set; } = "Not running";
        public string AttachmentSource { get; set; } = "none";
        public int? ActivePid { get; set; }
        public bool IsVerifiedPipe { get; set; }
        public long UptimeSec { get; set; }
        public double MemoryMb { get; set; }
        public string? DiscordTag { get; set; }
        public string ActiveProvider { get; set; } = string.Empty;
        public string ActiveModel { get; set; } = string.Empty;
        public string? LastFailoverLine { get; set; }
        public string? MaintenanceReason { get; set; }
        public int HealthPort { get; set; }
        public int CaptureQueueCount { get; set; }
        public long SqliteTotalBytes { get; set; }
        public int ActiveAutomationsCount { get; set; }
        public bool CloudReachable { get; set; }
        public string? CloudMode { get; set; }
        public long CloudUptimeSec { get; set; }
        public string BridgeState { get; set; } = "stopped";
        public string? BridgeTargetHost { get; set; }
        public int VaultFoundCount { get; set; }
        public int VaultTotalCount { get; set; }
        public string TailscaleStatus { get; set; } = string.Empty;
        public bool LocalApiActive { get; set; }
        public List<StatusCardModel> Cards { get; set; } = new List<StatusCardModel>();
    }

    public class ProcessActionResult
    {
        public bool Succeeded { get; set; }
        public bool NeedsForceStopConfirmation { get; set; }
        public bool NeedsCloudWarningConfirmation { get; set; }
        public string Message { get; set; } = string.Empty;
        public string? ErrorDetail { get; set; }
        public int? Pid { get; set; }
        public bool Unverified { get; set; }
    }
}
