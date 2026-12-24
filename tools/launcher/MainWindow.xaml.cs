using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Data;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using ZenLauncher.Dialogs;
using ZenLauncher.Models;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher
{
    public partial class MainWindow : Window, INotifyPropertyChanged
    {
        private const double CompactWidth = 400;
        private const double ExpandedMinHeight = 520;

        private LauncherConfig _config;
        private readonly string _repoRoot;
        private readonly EnvConfigService _env = new EnvConfigService();
        private readonly ProcessLifecycleService _lifecycle;
        private readonly HealthMonitorService _health;
        private readonly LogTailService _log;
        private readonly TrayIconService _tray;
        private readonly AutostartService _autostart = new AutostartService();

        private readonly ObservableCollection<StatusCardModel> _cards = new ObservableCollection<StatusCardModel>();
        private readonly ObservableCollection<LogLineEntry> _visible = new ObservableCollection<LogLineEntry>();
        private readonly List<LogLineEntry> _all = new List<LogLineEntry>();
        // A null entry marks a log reset, so ordering with real lines is preserved.
        private readonly ConcurrentQueue<(LogLineEntry? Entry, bool IsUpdate)> _pending =
            new ConcurrentQueue<(LogLineEntry?, bool)>();
        private readonly DispatcherTimer _flushTimer;
        private readonly DispatcherTimer _statusTimer;
        private string? _status;
        private string _detail = string.Empty;
        private bool _isConsoleWide;
        private bool _appliedCloudMode;
        private bool _appliedExpanded;
        private long _operationStartedAt;

        private HealthSnapshotModel _snapshot = new HealthSnapshotModel();
        private ICollectionView? _cardsView;
        private ScrollViewer? _logScroll;
        private CancellationTokenSource? _operationCts;
        private bool _busy;
        private bool _busyStarting;
        private bool _cancelStartRequested;
        private bool _crashed;
        private bool _autoScroll = true;
        private int _newLines;
        private bool _expanded;
        private double _expandedWidth;
        private double _expandedHeight;
        private bool _exitingLauncher;
        private bool _closed;

        public event PropertyChangedEventHandler? PropertyChanged;

        public bool ShowTechnicalDetails => _config.Display.ShowTechnicalDetails;

        public bool IsConsoleWide
        {
            get => _isConsoleWide;
            private set
            {
                if (_isConsoleWide == value) return;
                _isConsoleWide = value;
                PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(IsConsoleWide)));
            }
        }

        public MainWindow()
        {
            _config = LoadConfig();
            _appliedCloudMode = _config.IsCloudMode;
            _repoRoot = _config.ResolvedWorkspaceRoot ?? Environment.CurrentDirectory;

            var pipes = new PipeControlClient();
            _lifecycle = new ProcessLifecycleService(pipes);
            _health = new HealthMonitorService(pipes, _env, _lifecycle);
            _log = new LogTailService(_repoRoot, () => _env.GetSecretValuesForRedaction(_repoRoot));

            InitializeComponent();

            _cardsView = CollectionViewSource.GetDefaultView(_cards);
            _cardsView.Filter = FilterCard;
            CardsControl.ItemsSource = _cardsView;
            LogList.ItemsSource = _visible;
            _expanded = _config.ConsoleExpanded;
            _expandedWidth = Math.Max(CompactWidth, _config.ExpandedWindowWidth);
            _expandedHeight = Math.Max(ExpandedMinHeight, _config.ExpandedWindowHeight);

            _tray = new TrayIconService();
            _tray.OpenRequested += RestoreFromTray;
            _tray.StartRequested += () => Start_Click(this, new RoutedEventArgs());
            _tray.StopRequested += () => Stop_Click(this, new RoutedEventArgs());
            _tray.RestartRequested += () => Restart_Click(this, new RoutedEventArgs());
            _tray.MaintenanceRequested += () => { RestoreFromTray(); Maintenance_Click(this, new RoutedEventArgs()); };
            _tray.ExitLauncherRequested += () => { _exitingLauncher = true; Close(); };

            _flushTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(150) };
            _flushTimer.Tick += (_, _) => FlushLog();

            _statusTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(4) };
            _statusTimer.Tick += (_, _) =>
            {
                _statusTimer.Stop();
                _status = null;
                HeroDetailText.Text = _status ?? _detail;
            };

            _log.EntryReceived += OnLogEntry;
            _log.LogReset += () => _pending.Enqueue((null, false));
            _lifecycle.LifecycleLogEmitted += OnLifecycleMessage;
            _health.SnapshotUpdated += snapshot => Dispatcher.BeginInvoke(new Action(() => ApplySnapshot(snapshot)));

            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);
            Loaded += OnLoaded;
            Closing += OnClosing;
            PreviewKeyDown += OnPreviewKeyDown;
            SizeChanged += OnWindowSizeChanged;
            if (Application.Current != null)
            {
                Application.Current.SessionEnding += (_, _) => _exitingLauncher = true;
            }

            ApplyModeSwitch();
            ApplyDisplay();
            UpdateUi();
        }

        public void RestoreFromTray()
        {
            if (_closed) return;
            Show();
            if (WindowState == WindowState.Minimized)
            {
                WindowState = WindowState.Normal;
            }

            Activate();
            Topmost = true;
            Topmost = false;
            Focus();
        }

        // ───────────────────────── Startup / shutdown ─────────────────────────

        // The copy of launcher.config.json beside the exe resolves "../.." to the wrong folder,
        // so the repository's own config wins when the exe runs from inside the checkout.
        private static LauncherConfig LoadConfig()
        {
            for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
            {
                var candidate = Path.Combine(dir.FullName, "tools", "launcher", "launcher.config.json");
                if (File.Exists(candidate) && File.Exists(Path.Combine(dir.FullName, "index.js")))
                {
                    return LauncherConfig.Load(candidate);
                }
            }

            return LauncherConfig.Load();
        }

        private async void OnLoaded(object sender, RoutedEventArgs e)
        {
            try
            {
                _log.Start();
                _flushTimer.Start();
                _health.Start(_repoRoot, _config);
                await RefreshSetupDotAsync();
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Startup check failed: {ex.Message}");
            }
        }

        private void OnClosing(object? sender, CancelEventArgs e)
        {
            if (_config.MinimizeToTray && !_exitingLauncher)
            {
                e.Cancel = true;
                Hide();
                return;
            }

            // Exit the launcher only: ZenBot and the bridge keep running.
            _closed = true;
            CaptureExpandedSize();
            _config.ExpandedWindowWidth = Math.Max(CompactWidth, _expandedWidth);
            _config.ExpandedWindowHeight = Math.Max(ExpandedMinHeight, _expandedHeight);
            SaveConfig();
            _flushTimer.Stop();
            _statusTimer.Stop();
            _log.Dispose();
            _health.Dispose();
            _tray.Dispose();
        }

        // ───────────────────────── Health / UI state ─────────────────────────

        private void ApplySnapshot(HealthSnapshotModel snapshot)
        {
            if (_closed) return;

            // A poll that began before a mode switch carries the other mode's cards.
            var isCloudSnapshot = snapshot.Cards.Any(c => c.Id == "bridge");
            if (snapshot.Cards.Count > 0 && isCloudSnapshot != _config.IsCloudMode) return;

            _snapshot = snapshot;
            if (snapshot.State is BotLifecycleState.Online or BotLifecycleState.Standby or BotLifecycleState.Maintenance)
            {
                _crashed = false;
            }

            UpdateCards(snapshot.Cards);
            UpdateUi();
        }

        // Cards are updated in place so an open context menu or tooltip survives a poll.
        private void UpdateCards(List<StatusCardModel> next)
        {
            if (!_cards.Select(c => c.Id).SequenceEqual(next.Select(c => c.Id)))
            {
                _cards.Clear();
                foreach (var card in next) _cards.Add(card);
                _cardsView?.Refresh();
                return;
            }

            for (var i = 0; i < next.Count; i++)
            {
                _cards[i].Title = next[i].Title;
                _cards[i].StateText = next[i].StateText;
                _cards[i].Detail = next[i].Detail;
                _cards[i].TechnicalDetail = next[i].TechnicalDetail;
                _cards[i].ToolTipText = next[i].ToolTipText;
                _cards[i].StateColorHex = next[i].StateColorHex;
                _cards[i].BorderAccentHex = next[i].BorderAccentHex;
                _cards[i].IsOptionalOff = next[i].IsOptionalOff;
                _cards[i].ActionTag = next[i].ActionTag;
            }

            _cardsView?.Refresh();
        }

        private bool FilterCard(object item)
        {
            if (item is not StatusCardModel card) return false;
            return _config.Display.ShowUnusedFeatures || !card.IsOptionalOff;
        }

        private BotLifecycleState EffectiveState =>
            !_config.IsCloudMode && _crashed && _snapshot.State == BotLifecycleState.Offline
                ? BotLifecycleState.Crashed
                : _snapshot.State;

        private void UpdateUi()
        {
            var cloud = _config.IsCloudMode;
            var state = EffectiveState;
            var color = BrushFrom(HealthMonitorService.GetStateColor(state));

            HeroDot.Fill = color;
            HeroStateText.Text = StateDisplayName(state);

            var bot = _cards.FirstOrDefault(c => c.Id == "bot");
            if (bot != null && state == BotLifecycleState.Crashed)
            {
                bot.StateText = "CRASHED";
                bot.Detail = "Exited unexpectedly — see console";
                bot.StateColorHex = HealthMonitorService.GetStateColor(state);
            }

            string live;
            if (cloud)
            {
                live = "bridge " + (_snapshot.BridgeState == "stopped" ? "offline" : _snapshot.BridgeState);
            }
            else if (state == BotLifecycleState.Online)
            {
                live = "up " + HealthMonitorService.FormatUptime(_snapshot.UptimeSec);
            }
            else
            {
                live = StateDisplayName(state).TrimEnd('…').ToLowerInvariant();
            }

            var detail = $"{(cloud ? "Cloud Companion" : "Local PC")} · {live}";
            _detail = detail;
            HeroDetailText.Text = _status ?? detail;
            AttachmentText.Text = _snapshot.AttachmentLabel;

            var offline = state is BotLifecycleState.Offline or BotLifecycleState.Crashed;
            var maintenance = !cloud && state == BotLifecycleState.Maintenance;
            var standby = !cloud && state == BotLifecycleState.Standby;
            var starting = (_busy && _busyStarting) || state == BotLifecycleState.Starting;

            StartLabel.Text = cloud ? "Start Bridge" : standby ? "Wake Bot" : maintenance ? "Resume Bot" : "Start Bot";
            StopLabel.Text = starting ? "Cancel Start" : cloud ? "Stop Bridge" : maintenance ? "Go Offline" : "Stop";
            if (_busy && _cancelStartRequested) StopLabel.Text = "Cancelling…";
            RestartLabel.Text = cloud ? "Restart Bridge" : "Restart";

            StartButton.IsEnabled = !_busy && (offline || standby || maintenance);
            StopButton.IsEnabled = _busy ? _busyStarting && !_cancelStartRequested : !offline;
            RestartButton.IsEnabled = !_busy && !offline;
            if (!_busy || _busyStarting)
            {
                StartButton.Visibility = !starting && (offline || standby || maintenance)
                    ? Visibility.Visible : Visibility.Collapsed;
                RestartButton.Visibility = !starting && !offline && !maintenance
                    ? Visibility.Visible : Visibility.Collapsed;
                StopButton.Visibility = starting || !offline
                    ? Visibility.Visible : Visibility.Collapsed;
            }
            var canMaintenance = !_busy && !cloud
                && state is not (BotLifecycleState.Starting or BotLifecycleState.Stopping);
            MaintenanceMenuItem.IsEnabled = canMaintenance;
            MaintenanceMenuItem.Header = maintenance ? "Change Reason…" : "Maintenance…";
            MaintenanceMenuItem.ToolTip = cloud ? "Manage from Discord" : null;
            ModeLocalButton.IsEnabled = !_busy;
            ModeCloudButton.IsEnabled = !_busy;

            OperationProgress.IsIndeterminate = _busy || state is BotLifecycleState.Starting or BotLifecycleState.Stopping;
            OperationProgress.Visibility = OperationProgress.IsIndeterminate ? Visibility.Visible : Visibility.Hidden;

            _tray?.UpdateState(state, cloud, $"ZenBot · {detail}");
        }

        private static string StateDisplayName(BotLifecycleState state) => state switch
        {
            BotLifecycleState.Online => "Online",
            BotLifecycleState.Starting => "Starting…",
            BotLifecycleState.Standby => "Standby",
            BotLifecycleState.Maintenance => "Maintenance",
            BotLifecycleState.Stopping => "Stopping…",
            BotLifecycleState.Degraded => "Unverified",
            BotLifecycleState.Crashed => "Crashed",
            _ => "Offline"
        };

        private void ApplyModeSwitch()
        {
            ModeLocalButton.Tag = _config.IsCloudMode ? null : "Active";
            ModeCloudButton.Tag = _config.IsCloudMode ? "Active" : null;
        }

        private async Task RefreshSetupDotAsync()
        {
            var summary = await _health.RunSetupChecksAsync(_repoRoot);
            if (summary.AllOk)
            {
                SetupButton.Visibility = Visibility.Collapsed;
                return;
            }

            var hasErrors = summary.Items.Any(i => !i.IsOk && !i.IsWarning);
            SetupIcon.Foreground = (Brush)FindResource(hasErrors ? "StateCrashed" : "StateMaintenance");
            SetupButton.ToolTip = hasErrors ? "Setup needs attention" : "Setup has suggestions";
            SetupButton.Visibility = Visibility.Visible;
        }

        // ───────────────────────── Lifecycle actions ─────────────────────────

        private async Task RunOperationAsync(string label, bool starting,
            Func<IProgress<string>, CancellationToken, Task<ProcessActionResult>> operation)
        {
            if (_busy || _closed) return;

            _busy = true;
            _busyStarting = starting;
            _cancelStartRequested = false;
            _operationStartedAt = Environment.TickCount64;
            _crashed = false;
            using var cts = new CancellationTokenSource();
            _operationCts = cts;
            var progress = new Progress<string>(message =>
            {
                if (_busy) SetStatus(message);
            });
            SetStatus(label);
            UpdateUi();

            var outcome = label;
            var succeeded = false;
            try
            {
                ProcessActionResult result;
                try
                {
                    result = await operation(progress, cts.Token);
                }
                catch (OperationCanceledException) when (_cancelStartRequested)
                {
                    // The child may already be spawned, so cancelling means stopping it.
                    SetStatus("Cancelling start…");
                    _busyStarting = false;
                    UpdateUi();
                    result = _config.IsCloudMode
                        ? await StopWithConfirmAsync(force => _lifecycle.StopBridgeAsync(_repoRoot, force, progress))
                        : await StopWithConfirmAsync(force => _lifecycle.StopActiveAsync(_repoRoot, force, progress));
                }

                outcome = result.Message;
                succeeded = result.Succeeded;
                ReportResult(result);
            }
            catch (Exception ex)
            {
                outcome = $"{label} failed: {ex.Message}";
                LogLauncher(LogLevel.Error, outcome);
            }
            finally
            {
                _busy = false;
                _busyStarting = false;
                _operationCts = null;
            }

            if (_closed) return;
            SetStatus(succeeded ? null : outcome);
            UpdateUi();
            try
            {
                await _health.RefreshNowAsync();
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Warn, $"Status refresh failed: {ex.Message}");
            }
        }

        private void ReportResult(ProcessActionResult result)
        {
            LogLauncher(result.Succeeded ? LogLevel.Success : LogLevel.Warn, result.Message);
            if (result.Succeeded || _closed) return;

            if (result.Message.Contains("exited before connecting", StringComparison.OrdinalIgnoreCase))
            {
                _crashed = true;
            }

            RestoreFromTray();
            var detail = string.IsNullOrWhiteSpace(result.ErrorDetail) ? string.Empty : "\n\n" + result.ErrorDetail;
            MessageBox.Show(this, result.Message + detail, "ZenBot", MessageBoxButton.OK, MessageBoxImage.Warning);
        }

        private bool Confirm(string message, string title)
        {
            RestoreFromTray();
            return MessageBox.Show(this, message, title, MessageBoxButton.OKCancel, MessageBoxImage.Warning,
                MessageBoxResult.Cancel) == MessageBoxResult.OK;
        }

        private async Task<ProcessActionResult> RunConfirmedAsync(Func<bool, bool, Task<ProcessActionResult>> action)
        {
            var force = false;
            var bypassCloud = false;
            while (true)
            {
                var result = await action(force, bypassCloud);
                if (result.NeedsForceStopConfirmation && !force
                    && Confirm($"{result.Message}\n\nForce stop PID {result.Pid}? Unsaved work in that process is lost.", "Force stop"))
                {
                    force = true;
                }
                else if (result.NeedsCloudWarningConfirmation && !bypassCloud
                    && Confirm($"{result.Message}\n\nStart the local bot anyway? Two bots on one token will conflict.", "Cloud bot warning"))
                {
                    bypassCloud = true;
                }
                else
                {
                    return result;
                }
            }
        }

        private Task<ProcessActionResult> StopWithConfirmAsync(Func<bool, Task<ProcessActionResult>> stop)
            => RunConfirmedAsync((force, _) => stop(force));

        private async void Start_Click(object sender, RoutedEventArgs e)
        {
            if (_config.IsCloudMode)
            {
                await RunOperationAsync("Starting the PC bridge…", true,
                    (progress, ct) => _lifecycle.StartBridgeAsync(_repoRoot, progress, ct));
            }
            else if (EffectiveState == BotLifecycleState.Standby)
            {
                await RunOperationAsync("Waking the bot…", false, (_, ct) => _lifecycle.WakeBotAsync(ct));
            }
            else if (EffectiveState == BotLifecycleState.Maintenance)
            {
                // Resume: maintenance has to stop before the bot can start.
                await RestartAsync("Resuming the bot…");
            }
            else
            {
                await RunOperationAsync("Starting the bot…", true, (progress, ct) => RunConfirmedAsync(
                    (_, bypass) => _lifecycle.StartBotAsync(_repoRoot, _env, bypass, progress, ct)));
            }
        }

        private async void Stop_Click(object sender, RoutedEventArgs e)
        {
            if (_busy)
            {
                if (_busyStarting && !_cancelStartRequested
                    && Environment.TickCount64 - _operationStartedAt >= 500)
                {
                    _cancelStartRequested = true;
                    _operationCts?.Cancel();
                    UpdateUi();
                }

                return;
            }

            if (_config.IsCloudMode)
            {
                await RunOperationAsync("Stopping the PC bridge…", false, (progress, ct) => StopWithConfirmAsync(
                    force => _lifecycle.StopBridgeAsync(_repoRoot, force, progress, ct)));
            }
            else
            {
                await RunOperationAsync("Stopping the bot…", false, (progress, ct) => StopWithConfirmAsync(
                    force => _lifecycle.StopActiveAsync(_repoRoot, force, progress, ct)));
            }
        }

        private async void Restart_Click(object sender, RoutedEventArgs e)
        {
            await RestartAsync(_config.IsCloudMode ? "Restarting the PC bridge…" : "Restarting the bot…");
        }

        private Task RestartAsync(string label)
        {
            if (_config.IsCloudMode)
            {
                return RunOperationAsync(label, true, (progress, ct) => StopWithConfirmAsync(
                    force => _lifecycle.RestartBridgeAsync(_repoRoot, force, progress, ct)));
            }

            return RunOperationAsync(label, true, (progress, ct) => RunConfirmedAsync(
                (force, bypass) => _lifecycle.RestartBotAsync(_repoRoot, _env, bypass, force, progress, ct)));
        }

        private async void Maintenance_Click(object sender, RoutedEventArgs e)
        {
            if (_busy || _config.IsCloudMode) return;

            var updating = EffectiveState == BotLifecycleState.Maintenance;
            var dialog = new MaintenanceDialog(_config.LastMaintenanceReason, _config.MaintenancePresets, updating);
            if (!ShowOwned(dialog)) return;

            var reason = dialog.SelectedReason;
            _config.LastMaintenanceReason = reason;
            SaveConfig();
            await RunOperationAsync("Entering maintenance mode…", true, (progress, ct) => StopWithConfirmAsync(
                force => _lifecycle.EnterMaintenanceAsync(_repoRoot, reason, force, progress, ct)));
        }

        // ───────────────────────── Mode, tray, autostart ─────────────────────────

        private async void ModeLocal_Click(object sender, RoutedEventArgs e) => await SwitchModeAsync(false);

        private async void ModeCloud_Click(object sender, RoutedEventArgs e) => await SwitchModeAsync(true);

        private async Task SwitchModeAsync(bool toCloud)
        {
            if (_busy || toCloud == _config.IsCloudMode) return;

            try
            {
                var pipes = new PipeControlClient();
                var pipeName = toCloud ? PipeControlClient.BotPipeName : PipeControlClient.BridgePipeName;
                var running = await pipes.GetStatusAsync(pipeName) != null
                    || (_snapshot.ActivePid.HasValue && _snapshot.State != BotLifecycleState.Offline);
                var what = toCloud ? "the local bot (or maintenance responder)" : "the PC bridge";
                var autostartOn = false;
                try
                {
                    autostartOn = await _autostart.IsEnabledAsync();
                }
                catch
                {
                    // A failed autostart probe must not block mode switching.
                }

                var preview =
                    $"Switch to {(toCloud ? "Cloud Companion" : "Local PC")}?\n\n" +
                    $"Stops: {(running ? what : "nothing")}\n" +
                    "Starts: nothing automatically — use " + (toCloud ? "Start Bridge." : "Start Bot.") + "\n\n" +
                    (toCloud
                        ? "Only one bot may use the Discord token, so the local bot cannot stay up beside the cloud bot."
                        : "Starting a local bot is refused while the cloud bot is online, to avoid two bots on one token.") +
                    (autostartOn ? "\n\nStart at login keeps its old mode until you toggle it off and on." : string.Empty);
                if (!Confirm(preview, "Switch mode")) return;

                if (running)
                {
                    var stopped = false;
                    await RunOperationAsync($"Stopping {what}…", false, async (progress, ct) =>
                    {
                        var result = await StopWithConfirmAsync(force => toCloud
                            ? _lifecycle.StopActiveAsync(_repoRoot, force, progress, ct)
                            : _lifecycle.StopBridgeAsync(_repoRoot, force, progress, ct));
                        stopped = result.Succeeded;
                        return result;
                    });
                    if (!stopped || _closed) return;
                }

                _config.Mode = toCloud ? "cloud" : "local";
                SaveConfig();
                await ApplyConfigAsync();
                SetStatus($"Switched to {(toCloud ? "Cloud Companion" : "Local PC")}.");
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Mode switch failed: {ex.Message}");
            }
        }

        private void SyncExpandedFromConfig()
        {
            var want = _config.ConsoleExpanded;
            if (want == _expanded) return;

            CaptureExpandedSize();
            if (!want && WindowState == WindowState.Maximized)
            {
                WindowState = WindowState.Normal;
            }
            _expanded = want;
        }

        private void CaptureExpandedSize()
        {
            if (!_expanded || !IsLoaded || WindowState != WindowState.Normal) return;
            _expandedWidth = Math.Max(CompactWidth, ActualWidth);
            _expandedHeight = Math.Max(ExpandedMinHeight, ActualHeight);
        }

        private async Task ApplyConfigAsync()
        {
            var modeChanged = _appliedCloudMode != _config.IsCloudMode;
            _health.UpdateConfig(_config);
            _crashed = false;
            _snapshot = new HealthSnapshotModel();
            if (modeChanged) _cards.Clear();
            _appliedCloudMode = _config.IsCloudMode;
            SyncExpandedFromConfig();
            ApplyModeSwitch();
            ApplyDisplay();
            UpdateUi();
            await _health.RefreshNowAsync();
        }

        private void SaveConfig()
        {
            try
            {
                _config.Save();
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                LogLauncher(LogLevel.Warn, $"Could not save launcher.config.json: {ex.Message}");
            }
        }

        // ───────────────────────── Dialogs ─────────────────────────

        private bool ShowOwned(Window dialog)
        {
            RestoreFromTray();
            dialog.Owner = this;
            return dialog.ShowDialog() == true;
        }

        private void Settings_Click(object sender, RoutedEventArgs e)
        {
            _ = OpenLauncherSettingsAsync();
        }

        private async Task OpenLauncherSettingsAsync()
        {
            try
            {
                var dialog = new LauncherSettingsDialog(_repoRoot, _config, _autostart, SwitchModeAsync);
                ShowOwned(dialog);

                _health.UpdateConfig(_config);
                SyncExpandedFromConfig();
                ApplyModeSwitch();
                ApplyDisplay();
                UpdateUi();

                if (dialog.EditConfigRequested)
                {
                    await OpenConfigKeysAsync(securityTab: false, launcherTab: true);
                }
                else
                {
                    await RefreshSetupDotAsync();
                }
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Launcher settings failed: {ex.Message}");
            }
        }

        private void Overflow_Click(object sender, RoutedEventArgs e)
        {
            if (OverflowMenu == null) return;
            OverflowMenu.PlacementTarget = OverflowButton;
            OverflowMenu.Placement = PlacementMode.Custom;
            OverflowMenu.CustomPopupPlacementCallback = (popupSize, targetSize, _) =>
                new[] { new CustomPopupPlacement(new Point(targetSize.Width - popupSize.Width, targetSize.Height + 4), PopupPrimaryAxis.Horizontal) };
            OverflowMenu.IsOpen = true;
        }

        private async void Setup_Click(object sender, RoutedEventArgs e)
        {
            try
            {
                var dialog = new SetupCheckDialog(_repoRoot, _health);
                ShowOwned(dialog);
                if (dialog.OpenConfigRequested)
                {
                    await OpenConfigKeysAsync(securityTab: false);
                }

                await RefreshSetupDotAsync();
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Setup check failed: {ex.Message}");
            }
        }

        private void Tasks_Click(object sender, RoutedEventArgs e)
        {
            try
            {
                ShowOwned(new TasksDialog(_repoRoot, _config, _env));
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Tasks failed: {ex.Message}");
            }
        }

        private async void BotSettings_Click(object sender, RoutedEventArgs e)
        {
            try
            {
                var dialog = new BotSettingsDialog(_repoRoot, _env);
                ShowOwned(dialog);
                if (dialog.RestartRequested)
                {
                    await RestartAfterSaveAsync();
                }

                await RefreshSetupDotAsync();
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Bot Settings failed: {ex.Message}");
            }
        }

        private async void ConfigKeys_Click(object sender, RoutedEventArgs e) => await OpenConfigKeysAsync(securityTab: false);

        private async Task OpenConfigKeysAsync(bool securityTab, bool launcherTab = false)
        {
            try
            {
                var dialog = new ConfigKeysDialog(_repoRoot, _config, _env);
                if (launcherTab) dialog.MainTabs.SelectedIndex = 2;
                else if (securityTab) dialog.MainTabs.SelectedIndex = 1;
                ShowOwned(dialog);

                if (dialog.LauncherConfigChanged)
                {
                    _config = LauncherConfig.Load(_config.ConfigFilePath);
                    _expandedWidth = Math.Max(CompactWidth, _config.ExpandedWindowWidth);
                    _expandedHeight = Math.Max(ExpandedMinHeight, _config.ExpandedWindowHeight);
                    _appliedExpanded = false;
                    await ApplyConfigAsync();
                }

                if (dialog.RestartRequested)
                {
                    await RestartAfterSaveAsync();
                }

                await RefreshSetupDotAsync();
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Error, $"Config & Keys failed: {ex.Message}");
            }
        }

        private async Task RestartAfterSaveAsync()
        {
            var state = EffectiveState;
            if (state is BotLifecycleState.Offline or BotLifecycleState.Crashed)
            {
                SetStatus("Saved. Nothing is running, so there is nothing to restart.");
            }
            else if (!_config.IsCloudMode && state == BotLifecycleState.Maintenance)
            {
                SetStatus("Saved. Changes apply when you resume the bot.");
            }
            else
            {
                await RestartAsync("Restarting to apply settings…");
            }
        }

        // ───────────────────────── Status cards ─────────────────────────

        private void Card_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ClickCount != 2 || (sender as FrameworkElement)?.DataContext is not StatusCardModel card) return;
            e.Handled = true;

            switch (card.Id)
            {
                case "bot": FilterConsole("bot"); break;
                case "ai": BotSettings_Click(sender, e); break;
                case "memory": OpenDataFolder(); break;
                case "api": Tasks_Click(sender, e); break;
                case "bridge":
                case "cloud-bot": FilterConsole("bridge"); break;
                case "vault": _ = OpenConfigKeysAsync(securityTab: true); break;
                case "tailscale": Setup_Click(sender, e); break;
            }
        }

        private void Card_ContextMenuOpening(object sender, ContextMenuEventArgs e)
        {
            if (sender is not FrameworkElement { DataContext: StatusCardModel card, ContextMenu: { } menu }) return;
            menu.Items.Clear();

            void Add(string header, Action action, bool enabled = true)
            {
                var item = new MenuItem { Header = header, IsEnabled = enabled };
                item.Click += (_, _) => action();
                menu.Items.Add(item);
            }

            var args = new RoutedEventArgs();
            var idle = !_busy;
            switch (card.Id)
            {
                case "bot":
                    var state = EffectiveState;
                    var offline = state is BotLifecycleState.Offline or BotLifecycleState.Crashed;
                    Add("Start", () => Start_Click(this, args), idle && offline);
                    Add("Stop", () => Stop_Click(this, args), StopButton.IsEnabled);
                    Add("Restart", () => Restart_Click(this, args), idle && !offline);
                    Add("Maintenance…", () => Maintenance_Click(this, args), MaintenanceMenuItem.IsEnabled);
                    Add("Wake", () => Start_Click(this, args), idle && state == BotLifecycleState.Standby);
                    menu.Items.Add(new Separator());
                    Add("Open Discord", () => OpenExternal("https://discord.com/app"));
                    Add("Copy PID", () => CopyText(_snapshot.ActivePid?.ToString(CultureInfo.InvariantCulture)),
                        _snapshot.ActivePid.HasValue);
                    break;
                case "ai":
                    Add("Test AI (Tasks)", () => Tasks_Click(this, args));
                    Add("Change Provider (Bot Settings)", () => BotSettings_Click(this, args));
                    break;
                case "memory":
                    Add("Open data folder in Explorer", OpenDataFolder);
                    break;
                case "api":
                    Add("Copy URL", () => CopyText($"http://127.0.0.1:{_snapshot.HealthPort}"), _snapshot.HealthPort > 0);
                    Add("Quick Capture (Tasks)", () => Tasks_Click(this, args));
                    break;
                case "bridge":
                    var stopped = _snapshot.State == BotLifecycleState.Offline;
                    Add("Start Bridge", () => Start_Click(this, args), idle && stopped);
                    Add("Stop Bridge", () => Stop_Click(this, args), StopButton.IsEnabled);
                    Add("Restart Bridge", () => Restart_Click(this, args), idle && !stopped);
                    break;
                case "vault":
                    Add("Open Security settings", () => _ = OpenConfigKeysAsync(securityTab: true));
                    break;
                default:
                    e.Handled = true;
                    break;
            }
        }

        private void OpenDataFolder() => OpenExternal(Path.Combine(_repoRoot, "data"));

        private void OpenExternal(string target)
        {
            try
            {
                Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                LogLauncher(LogLevel.Warn, $"Could not open {target}: {ex.Message}");
            }
        }

        private void CopyText(string? text)
        {
            if (string.IsNullOrEmpty(text)) return;
            try
            {
                Clipboard.SetText(text);
                SetStatus("Copied to clipboard.");
            }
            catch (System.Runtime.InteropServices.ExternalException)
            {
                SetStatus("The clipboard is busy. Try again.");
            }
        }

        // ───────────────────────── Console ─────────────────────────

        private void OnLogEntry(LogLineEntry entry, bool isUpdate)
        {
            _health.NoteLogLine(entry);
            _pending.Enqueue((entry, isUpdate));
        }

        private void OnLifecycleMessage(string message)
        {
            if (message.Contains("bot crashed", StringComparison.OrdinalIgnoreCase))
            {
                Dispatcher.BeginInvoke(new Action(() => _crashed = true));
            }

            _log.AddLauncherEntry(LogLevel.Info, message);
        }

        private void LogLauncher(LogLevel level, string message)
        {
            if (!_closed) _log.AddLauncherEntry(level, message);
        }

        private void FlushLog()
        {
            var changed = false;
            var paused = PauseButton.IsChecked == true;
            while (_pending.TryDequeue(out var item))
            {
                changed = true;
                var entry = item.Entry;
                if (entry == null)
                {
                    _all.Clear();
                    _visible.Clear();
                    _newLines = 0;
                    continue;
                }

                if (item.IsUpdate)
                {
                    // Re-insert so the row re-reads its stack trace.
                    var index = paused ? -1 : _visible.IndexOf(entry);
                    if (index >= 0)
                    {
                        _visible.RemoveAt(index);
                        _visible.Insert(index, entry);
                    }

                    continue;
                }

                _all.Add(entry);
                if (_all.Count > LogTailService.MAX_LINES)
                {
                    if (!paused) _visible.Remove(_all[0]);
                    _all.RemoveAt(0);
                }

                if (Matches(entry))
                {
                    if (!paused) _visible.Add(entry);
                    if (paused || !_autoScroll) _newLines++;
                }
            }

            if (!changed) return;

            var last = _all.LastOrDefault();
            LastEventText.Text = last == null
                ? "Last event: none yet"
                : $"Last event: {last.TimestampText} [{last.Source}] {last.Message}";
            if (_autoScroll && !paused) ScrollToEnd();
            UpdateNewLinesPill();
        }

        private bool Matches(LogLineEntry entry)
        {
            if (LevelFilter.SelectedIndex == 1 && !(entry.IsWarning || entry.IsError)) return false;
            if (LevelFilter.SelectedIndex == 2 && !entry.IsError) return false;

            if (SourceFilter.SelectedIndex > 0
                && SourceFilter.SelectedItem is ComboBoxItem { Content: string source }
                && !string.Equals(entry.Source, source, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var search = SearchBox.Text;
            return string.IsNullOrEmpty(search)
                || entry.Message.Contains(search, StringComparison.OrdinalIgnoreCase)
                || entry.RawLine.Contains(search, StringComparison.OrdinalIgnoreCase);
        }

        private void RebuildView()
        {
            _visible.Clear();
            foreach (var entry in _all.Where(Matches)) _visible.Add(entry);
            _autoScroll = true;
            _newLines = 0;
            ScrollToEnd();
            UpdateNewLinesPill();
        }

        private void Filter_Changed(object sender, SelectionChangedEventArgs e)
        {
            // Also raised while the XAML is still loading.
            if (IsInitialized && SearchBox != null && LogList?.ItemsSource != null) RebuildView();
        }

        private void SearchBox_TextChanged(object sender, TextChangedEventArgs e)
        {
            SearchHint.Visibility = SearchBox.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
            if (LogList?.ItemsSource != null) RebuildView();
        }

        private void FilterConsole(string source)
        {
            SetConsoleExpanded(true);
            SourceFilter.SelectedItem = SourceFilter.Items.OfType<ComboBoxItem>()
                .FirstOrDefault(i => (string)i.Content == source);
        }

        private void ScrollToEnd()
        {
            if (_visible.Count > 0) _logScroll?.ScrollToEnd();
        }

        private void LogList_ScrollChanged(object sender, ScrollChangedEventArgs e)
        {
            if (e.OriginalSource is not ScrollViewer viewer) return;
            _logScroll = viewer;

            if (_autoScroll && e.ExtentHeightChange != 0)
            {
                viewer.ScrollToEnd();
                return;
            }

            if (viewer.VerticalOffset >= viewer.ScrollableHeight - 2)
            {
                if (PauseButton.IsChecked != true)
                {
                    _autoScroll = true;
                    _newLines = 0;
                }
            }
            else if (e.VerticalChange < 0 && e.ExtentHeightChange == 0 && e.ViewportHeightChange == 0)
            {
                _autoScroll = false;
            }

            UpdateNewLinesPill();
        }

        private void LogList_PreviewMouseWheel(object sender, MouseWheelEventArgs e)
        {
            if (e.Delta > 0 && _logScroll is { ScrollableHeight: > 0 }) _autoScroll = false;
        }

        private void UpdateNewLinesPill()
        {
            var show = _newLines > 0 && (!_autoScroll || PauseButton.IsChecked == true);
            NewLinesButton.Content = _newLines == 1 ? "1 new line ↓" : $"{_newLines} new lines ↓";
            NewLinesButton.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        }

        private void NewLines_Click(object sender, RoutedEventArgs e)
        {
            PauseButton.IsChecked = false;
            PauseButton.Content = "Pause";
            RebuildView();
        }

        private void Pause_Click(object sender, RoutedEventArgs e)
        {
            var paused = PauseButton.IsChecked == true;
            PauseButton.Content = paused ? "Resume" : "Pause";
            if (!paused) RebuildView();
        }

        private void Copy_Click(object sender, RoutedEventArgs e)
        {
            var selected = new HashSet<LogLineEntry>(LogList.SelectedItems.OfType<LogLineEntry>());
            var rows = selected.Count > 0 ? _visible.Where(selected.Contains) : _visible;
            // A multi-line RawLine already holds the stack; FormattedCopyText would append it twice.
            CopyText(string.Join(Environment.NewLine,
                rows.Select(r => r.RawLine.Contains('\n') ? r.RawLine : r.FormattedCopyText)));
        }

        private void Clear_Click(object sender, RoutedEventArgs e)
        {
            _all.Clear();
            _visible.Clear();
            _newLines = 0;
            _autoScroll = true;
            LastEventText.Text = "Last event: none yet";
            UpdateNewLinesPill();
        }

        private void Console_Click(object sender, RoutedEventArgs e) => SetConsoleExpanded(!_expanded);

        private void SetConsoleExpanded(bool expanded, bool persist = true)
        {
            if (expanded == _expanded) return;

            CaptureExpandedSize();
            if (!expanded && WindowState == WindowState.Maximized)
            {
                WindowState = WindowState.Normal;
            }

            _expanded = expanded;
            if (persist)
            {
                _config.ConsoleExpanded = expanded;
                _config.ExpandedWindowWidth = Math.Max(CompactWidth, _expandedWidth);
                _config.ExpandedWindowHeight = Math.Max(ExpandedMinHeight, _expandedHeight);
                SaveConfig();
            }

            ApplyDisplay();
            if (expanded && _autoScroll)
            {
                Dispatcher.BeginInvoke(new Action(ScrollToEnd), DispatcherPriority.Loaded);
            }
        }

        // Owns all config-driven visibility and the compact/expanded window sizing.
        private void ApplyDisplay()
        {
            var display = _config.Display;

            ModeSwitchPanel.Visibility = display.ShowModeSwitch ? Visibility.Visible : Visibility.Collapsed;
            ToolsPanel.Visibility = display.ShowTools ? Visibility.Visible : Visibility.Collapsed;
            DetailsPanel.Visibility = display.ShowDetails ? Visibility.Visible : Visibility.Collapsed;

            var toolsInMenu = !display.ShowTools;
            ToolsSeparator.Visibility = toolsInMenu ? Visibility.Visible : Visibility.Collapsed;
            TasksMenuItem.Visibility = toolsInMenu ? Visibility.Visible : Visibility.Collapsed;
            BotSettingsMenuItem.Visibility = toolsInMenu ? Visibility.Visible : Visibility.Collapsed;
            ConfigMenuItem.Visibility = toolsInMenu ? Visibility.Visible : Visibility.Collapsed;

            ConsolePanel.Visibility = _expanded ? Visibility.Visible : Visibility.Collapsed;
            LastEventText.Visibility = !_expanded && display.ShowLastEvent ? Visibility.Visible : Visibility.Collapsed;
            ConsoleChevron.Text = _expanded ? "\uE70E" : "\uE70D";
            DrawerRow.Height = _expanded ? new GridLength(1, GridUnitType.Star) : GridLength.Auto;

            _cardsView?.Refresh();
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(ShowTechnicalDetails)));

            if (WindowState == WindowState.Maximized)
            {
                _appliedExpanded = _expanded;
                return;
            }

            var workArea = SystemParameters.WorkArea;
            var maxHeight = Math.Max(ExpandedMinHeight, workArea.Height - 24);
            var maxWidth = Math.Max(CompactWidth, workArea.Width - 24);
            var minHeight = Math.Min(ExpandedMinHeight, maxHeight);

            if (_expanded)
            {
                SizeToContent = SizeToContent.Manual;
                ResizeMode = ResizeMode.CanResize;
                MaxHeight = double.PositiveInfinity;
                if (_appliedExpanded != true)
                {
                    Width = Math.Min(Math.Max(_expandedWidth, CompactWidth), maxWidth);
                    Height = Math.Min(Math.Max(_expandedHeight, ExpandedMinHeight), maxHeight);
                }
                MinHeight = minHeight;
                _appliedExpanded = true;
            }
            else
            {
                MinHeight = 0;
                MaxHeight = maxHeight;
                ResizeMode = ResizeMode.CanMinimize;
                Width = CompactWidth;
                SizeToContent = SizeToContent.Height;
                _appliedExpanded = false;
            }
        }

        private void SetStatus(string? text)
        {
            _status = string.IsNullOrWhiteSpace(text) ? null : text;
            HeroDetailText.Text = _status ?? _detail;
            _statusTimer.Stop();
            if (_status != null) _statusTimer.Start();
        }

        private void OnWindowSizeChanged(object sender, SizeChangedEventArgs e)
        {
            IsConsoleWide = ActualWidth >= 600;

            if (!IsLoaded || WindowState != WindowState.Normal) return;
            var workArea = SystemParameters.WorkArea;
            if (Top + ActualHeight <= workArea.Bottom) return;

            var screen = System.Windows.Forms.Screen.FromHandle(
                new System.Windows.Interop.WindowInteropHelper(this).Handle);
            if (!ReferenceEquals(screen, System.Windows.Forms.Screen.PrimaryScreen)) return;
            Top = Math.Max(workArea.Top, workArea.Bottom - ActualHeight);
        }

        private void OnPreviewKeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key != Key.F || (Keyboard.Modifiers & ModifierKeys.Control) == 0) return;
            e.Handled = true;
            SetConsoleExpanded(true);
            Dispatcher.BeginInvoke(new Action(() =>
            {
                SearchBox.Focus();
                SearchBox.SelectAll();
            }), DispatcherPriority.Input);
        }

        private static Brush BrushFrom(string hex) => (Brush)new BrushConverter().ConvertFromString(hex)!;
    }

    /// <summary>Row text that needs shaping: the upper-case level and the stack trace block.</summary>
    public sealed class LogTextConverter : IValueConverter
    {
        public object Convert(object value, Type targetType, object parameter, CultureInfo culture)
        {
            if (value is not LogLineEntry entry) return string.Empty;
            if (parameter as string == "level") return entry.Level.ToString().ToUpperInvariant();
            if (parameter as string == "time")
            {
                var timestamp = entry.TimestampText ?? string.Empty;
                return timestamp.Length >= 8 ? timestamp.Substring(timestamp.Length - 8) : timestamp;
            }
            // ToArray snapshots the list, which the tail thread may still be appending to.
            return string.Join(Environment.NewLine, entry.StackTraceLines.ToArray());
        }

        public object ConvertBack(object value, Type targetType, object parameter, CultureInfo culture)
            => Binding.DoNothing;
    }
}
