using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using ZenLauncher.Models;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public sealed class SetupCheckRow
    {
        public PrerequisiteItem Item { get; }
        public string Name => Item.Name;
        public string Detail => Item.Detail;
        public string Guidance => Item.Guidance;
        public Visibility GuidanceVisibility { get; }
        public Brush DotBrush { get; }
        public string FixLabel { get; }
        public Visibility FixVisibility { get; }
        public Style FixButtonStyle { get; }

        public SetupCheckRow(PrerequisiteItem item, Brush dotBrush, Style fixButtonStyle, bool hasFix)
        {
            Item = item;
            DotBrush = dotBrush;
            FixButtonStyle = fixButtonStyle;
            FixLabel = string.IsNullOrWhiteSpace(item.FixLabel) ? "Fix" : item.FixLabel;
            FixVisibility = hasFix ? Visibility.Visible : Visibility.Collapsed;
            GuidanceVisibility = !item.IsOk && !string.IsNullOrWhiteSpace(item.Guidance)
                ? Visibility.Visible
                : Visibility.Collapsed;
        }
    }

    public partial class SetupCheckDialog : Window
    {
        private readonly string _repoRoot;
        private readonly HealthMonitorService _healthMonitor;
        private bool _isChecking;
        private bool _isApplyingFix;
        private bool _passedExpanded;
        private int _passedCount;

        public bool OpenConfigRequested { get; private set; }

        public SetupCheckDialog(string repoRoot, HealthMonitorService healthMonitor)
        {
            InitializeComponent();
            _repoRoot = repoRoot;
            _healthMonitor = healthMonitor;
            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);
            Loaded += async (_, _) => await RunChecksAsync();
        }

        private async Task RunChecksAsync()
        {
            if (_isChecking) return;
            _isChecking = true;
            RefreshButton.IsEnabled = false;
            SetHero("Checking…", "Inspecting runtime prerequisites. Secret values are never shown.", "StateOffline");

            try
            {
                var summary = await _healthMonitor.RunSetupChecksAsync(_repoRoot);
                var items = summary.Items ?? new List<PrerequisiteItem>();

                var needsFix = items.Where(i => !i.IsOk && !i.IsWarning).ToList();
                var suggestions = items.Where(i => i.IsWarning).ToList();
                var passed = items.Where(i => i.IsOk && !i.IsWarning).ToList();

                var primaryAssigned = false;
                var needRows = new List<SetupCheckRow>();
                foreach (var item in needsFix) needRows.Add(CreateRow(item, ref primaryAssigned));
                var suggestionRows = new List<SetupCheckRow>();
                foreach (var item in suggestions) suggestionRows.Add(CreateRow(item, ref primaryAssigned));
                var passedRows = new List<SetupCheckRow>();
                foreach (var item in passed) passedRows.Add(CreateRow(item, ref primaryAssigned));

                NeedsFixingItemsControl.ItemsSource = needRows;
                SuggestionsItemsControl.ItemsSource = suggestionRows;
                PassedItemsControl.ItemsSource = passedRows;

                NeedsFixingGroup.Visibility = needRows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                SuggestionsGroup.Visibility = suggestionRows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                PassedGroup.Visibility = passedRows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

                _passedCount = passedRows.Count;
                _passedExpanded = false;
                PassedPanel.Visibility = Visibility.Collapsed;
                UpdatePassedToggleLabel();

                string heroTitle;
                string heroSubtitle;
                string dotKey;
                if (needsFix.Count > 0)
                {
                    heroTitle = $"{needsFix.Count} things need fixing";
                    heroSubtitle = "Fix the items below, then check again. Secret values are never shown.";
                    dotKey = "StateCrashed";
                }
                else if (suggestions.Count > 0)
                {
                    heroTitle = $"Ready, with {suggestions.Count} suggestions";
                    heroSubtitle = "Nothing blocks startup. Review the suggestions below if you like.";
                    dotKey = "StateMaintenance";
                }
                else
                {
                    heroTitle = "Ready to run";
                    heroSubtitle = passed.Count == 0 ? "All checks passed." : $"All {passed.Count} checks passed.";
                    dotKey = "StateOnline";
                }

                SetHero(heroTitle, heroSubtitle, dotKey);
            }
            catch (Exception ex)
            {
                SetHero("Could not run checks", ex.Message, "StateCrashed");
            }
            finally
            {
                _isChecking = false;
                RefreshButton.IsEnabled = true;
            }
        }

        private SetupCheckRow CreateRow(PrerequisiteItem item, ref bool primaryAssigned)
        {
            var hasFix = !string.IsNullOrWhiteSpace(item.FixAction);
            var isPrimary = hasFix && !primaryAssigned;
            if (isPrimary) primaryAssigned = true;

            var dotKey = item.IsOk
                ? "StateOnline"
                : (item.IsWarning ? "StateMaintenance" : "StateCrashed");
            var dotBrush = (Brush)FindResource(dotKey);
            var fixStyle = (Style)FindResource(isPrimary ? "PrimaryButtonStyle" : "QuietButtonStyle");
            return new SetupCheckRow(item, dotBrush, fixStyle, hasFix);
        }

        private void SetHero(string title, string subtitle, string dotResourceKey)
        {
            HeroTitleText.Text = title;
            HeroSubtitleText.Text = subtitle;
            HeroDot.Fill = (Brush)FindResource(dotResourceKey);
        }

        private void UpdatePassedToggleLabel()
        {
            var arrow = _passedExpanded ? "▾" : "▸";
            var label = _passedCount == 1 ? "check" : "checks";
            PassedToggleButton.Content = $"{arrow} {_passedCount} {label} passed";
        }

        private void PassedToggleButton_Click(object sender, RoutedEventArgs e)
        {
            _passedExpanded = !_passedExpanded;
            PassedPanel.Visibility = _passedExpanded ? Visibility.Visible : Visibility.Collapsed;
            UpdatePassedToggleLabel();
        }

        private async void RefreshButton_Click(object sender, RoutedEventArgs e)
        {
            await RunChecksAsync();
        }

        private async void FixButton_Click(object sender, RoutedEventArgs e)
        {
            if (_isApplyingFix || _isChecking) return;
            if (sender is not Button { Tag: SetupCheckRow row }) return;
            var item = row.Item;
            if (string.IsNullOrWhiteSpace(item.FixAction)) return;

            _isApplyingFix = true;
            try
            {
                switch (item.FixAction.Trim())
                {
                    case "OpenConfig":
                        RequestOpenConfig();
                        return;
                    case "CreateFromTemplate":
                        CreateFromTemplate(item.FixTarget);
                        break;
                    case "RunTask":
                        await RunTaskAsync(item.FixTarget);
                        break;
                    case "OpenUrl":
                        OpenUrl(item.FixTarget);
                        break;
                    default:
                        Notify($"Unsupported fix action: {item.FixAction}");
                        return;
                }

                if (IsLoaded)
                {
                    await RunChecksAsync();
                }
            }
            finally
            {
                _isApplyingFix = false;
                if (IsLoaded) RefreshButton.IsEnabled = true;
            }
        }

        private void OpenConfigButton_Click(object sender, RoutedEventArgs e)
        {
            RequestOpenConfig();
        }

        private void RequestOpenConfig()
        {
            OpenConfigRequested = true;
            try
            {
                DialogResult = true;
            }
            catch (InvalidOperationException)
            {
                // Shown without ShowDialog.
            }
            Close();
        }

        private void CreateFromTemplate(string fixTarget)
        {
            var fileName = (fixTarget ?? string.Empty).Trim();
            if (fileName.Length == 0)
            {
                Notify("No template target was specified.");
                return;
            }

            if (fileName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || fileName.Contains('/')
                || fileName.Contains('\\')
                || fileName.Contains(".."))
            {
                Notify("The template target is not a safe file name.");
                return;
            }

            string? templateName = fileName switch
            {
                EnvConfigService.ZenEnvFileName => ".env.example",
                EnvConfigService.SecurityEnvFileName => "security.env.example",
                _ => null
            };
            if (templateName is null)
            {
                Notify($"No template is available for {fileName}.");
                return;
            }

            var root = Path.GetFullPath(_repoRoot);
            var targetPath = Path.GetFullPath(Path.Combine(root, fileName));
            if (!string.Equals(Path.GetDirectoryName(targetPath), root, StringComparison.OrdinalIgnoreCase))
            {
                Notify("The template target must be inside the project folder.");
                return;
            }

            if (File.Exists(targetPath))
            {
                Notify($"{fileName} already exists, so it was not overwritten.");
                return;
            }

            var templatePath = Path.Combine(root, templateName);
            if (!File.Exists(templatePath))
            {
                Notify($"Template {templateName} was not found in the project folder.");
                return;
            }

            try
            {
                File.Copy(templatePath, targetPath, overwrite: false);
            }
            catch (IOException)
            {
                Notify($"Could not create {fileName} (it may already exist).");
            }
            catch (UnauthorizedAccessException)
            {
                Notify($"Could not create {fileName}: permission denied.");
            }
        }

        private async Task RunTaskAsync(string fixTarget)
        {
            var taskId = (fixTarget ?? string.Empty).Trim();
            if (taskId.Length == 0)
            {
                Notify("No task was specified.");
                return;
            }

            LauncherConfig config;
            try
            {
                var configPath = Path.Combine(_repoRoot, "tools", "launcher", "launcher.config.json");
                config = File.Exists(configPath) ? LauncherConfig.Load(configPath) : LauncherConfig.Load();
            }
            catch (Exception ex)
            {
                Notify($"Could not load launcher tasks: {ex.Message}");
                return;
            }

            var task = config.Tasks.FirstOrDefault(
                t => string.Equals(t.Id, taskId, StringComparison.OrdinalIgnoreCase));
            if (task is null)
            {
                Notify($"Task '{taskId}' was not found.");
                return;
            }

            if (string.IsNullOrWhiteSpace(task.Command))
            {
                Notify($"Task '{task.Name}' has no command.");
                return;
            }

            var root = Path.GetFullPath(_repoRoot);
            var workDir = string.IsNullOrWhiteSpace(task.WorkingDirectory) || task.WorkingDirectory == "."
                ? root
                : Path.GetFullPath(Path.Combine(root, task.WorkingDirectory));
            var rootPrefix = root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;
            if (!string.Equals(workDir, root, StringComparison.OrdinalIgnoreCase)
                && !workDir.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
            {
                Notify("The task working directory must stay inside the project folder.");
                return;
            }

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = task.Command,
                    WorkingDirectory = workDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                foreach (var argument in task.Arguments ?? new List<string>())
                {
                    psi.ArgumentList.Add(argument);
                }
                psi.Environment["ZENBOT_NO_FILE_LOG"] = "1";

                using var proc = new Process { StartInfo = psi };
                if (!proc.Start())
                {
                    Notify($"Could not start task '{task.Name}'.");
                    return;
                }

                var outputTask = proc.StandardOutput.ReadToEndAsync();
                var errorTask = proc.StandardError.ReadToEndAsync();
                await proc.WaitForExitAsync();
                await Task.WhenAll(outputTask, errorTask);

                if (proc.ExitCode != 0)
                {
                    Notify($"Task '{task.Name}' finished with exit code {proc.ExitCode}.");
                }
            }
            catch (Exception ex)
            {
                Notify($"Could not run task '{task.Name}': {ex.Message}");
            }
        }

        private void OpenUrl(string fixTarget)
        {
            var raw = (fixTarget ?? string.Empty).Trim();
            if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri)
                || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
            {
                Notify("The link for this fix is not a valid http(s) URL.");
                return;
            }

            try
            {
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Notify($"Could not open the link: {ex.Message}");
            }
        }

        private void Notify(string message)
        {
            MessageBox.Show(this, message, "Setup", MessageBoxButton.OK, MessageBoxImage.Information);
        }

        private void CloseButton_Click(object sender, RoutedEventArgs e)
        {
            Close();
        }
    }
}
