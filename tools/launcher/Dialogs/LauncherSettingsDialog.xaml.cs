using System;
using System.Threading.Tasks;
using System.Windows;
using ZenLauncher.Models;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public partial class LauncherSettingsDialog : Window
    {
        private readonly string _repoRoot;
        private readonly LauncherConfig _config;
        private readonly AutostartService _autostart;
        private readonly Func<bool, Task>? _switchModeAsync;
        private bool _autostartBusy;
        private bool _modeBusy;

        /// <summary>Set when the user asks to open the config editor; the caller should reload afterward.</summary>
        public bool EditConfigRequested { get; private set; }

        /// <summary>Alias matching the naming used by the setup dialog.</summary>
        public bool OpenConfigRequested => EditConfigRequested;

        public LauncherSettingsDialog(
            string repoRoot,
            LauncherConfig config,
            AutostartService autostartService,
            Func<bool, Task>? switchModeAsync = null)
        {
            ArgumentNullException.ThrowIfNull(config);

            InitializeComponent();
            _repoRoot = repoRoot ?? string.Empty;
            _config = config;
            _autostart = autostartService ?? new AutostartService();
            _switchModeAsync = switchModeAsync;

            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);
            Loaded += OnLoaded;

            ApplyDisplayToControls();
            TraySwitch.IsChecked = _config.MinimizeToTray;
            UpdateStatusDetailsDependentControls();
            UpdateModeButtons();
            SetModeButtonsEnabled(true);
        }

        public LauncherSettingsDialog(
            string repoRoot,
            LauncherConfig config,
            Func<bool, Task>? switchModeAsync = null)
            : this(repoRoot, config, new AutostartService(), switchModeAsync)
        {
        }

        private async void OnLoaded(object sender, RoutedEventArgs e)
        {
            await RefreshAutostartAsync();
        }

        private async Task RefreshAutostartAsync()
        {
            AutostartSwitch.IsEnabled = false;
            try
            {
                AutostartSwitch.IsChecked = await _autostart.IsEnabledAsync();
            }
            catch (Exception ex)
            {
                SetStatus($"Could not read start at login state: {ex.Message}");
            }
            finally
            {
                AutostartSwitch.IsEnabled = true;
            }
        }

        // ───────────────────────── General ─────────────────────────

        private async void AutostartSwitch_Click(object sender, RoutedEventArgs e)
        {
            if (_autostartBusy)
            {
                return;
            }

            _autostartBusy = true;
            var enable = AutostartSwitch.IsChecked == true;
            AutostartSwitch.IsEnabled = false;
            SetStatus(enable ? "Enabling start at login…" : "Disabling start at login…");

            try
            {
                var (success, message) = await _autostart.SetEnabledAsync(_repoRoot, enable, _config.IsCloudMode);
                AutostartSwitch.IsChecked = await _autostart.IsEnabledAsync();
                if (!string.IsNullOrWhiteSpace(message))
                {
                    SetStatus(message);
                }
                else
                {
                    SetStatus(success ? "Start at login updated." : "Could not change start at login.");
                }
            }
            catch (Exception ex)
            {
                SetStatus($"Could not change start at login: {ex.Message}");
                try
                {
                    AutostartSwitch.IsChecked = await _autostart.IsEnabledAsync();
                }
                catch
                {
                    // Keep the current visual state if the live check also fails.
                }
            }
            finally
            {
                _autostartBusy = false;
                AutostartSwitch.IsEnabled = true;
            }
        }

        private void TraySwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.MinimizeToTray = TraySwitch.IsChecked == true;
            SaveAndReport();
        }

        private void UpdateModeButtons()
        {
            var cloud = _config.IsCloudMode;
            ModeLocalButton.Tag = cloud ? null : "Active";
            ModeCloudButton.Tag = cloud ? "Active" : null;
        }

        private void SetModeButtonsEnabled(bool enabled)
        {
            var canSwitch = enabled && _switchModeAsync != null && !_modeBusy;
            ModeLocalButton.IsEnabled = canSwitch;
            ModeCloudButton.IsEnabled = canSwitch;

            var tip = _switchModeAsync == null
                ? "Open settings from the main window to switch bot location."
                : null;
            ModeLocalButton.ToolTip = tip;
            ModeCloudButton.ToolTip = tip;
        }

        private async void ModeLocalButton_Click(object sender, RoutedEventArgs e) => await SwitchModeAsync(false);

        private async void ModeCloudButton_Click(object sender, RoutedEventArgs e) => await SwitchModeAsync(true);

        private async Task SwitchModeAsync(bool toCloud)
        {
            if (_modeBusy || _switchModeAsync == null || toCloud == _config.IsCloudMode)
            {
                return;
            }

            _modeBusy = true;
            SetModeButtonsEnabled(false);
            SetStatus(toCloud ? "Switching to Cloud…" : "Switching to This PC…");

            try
            {
                await _switchModeAsync(toCloud);
                UpdateModeButtons();
                SetStatus(_config.IsCloudMode == toCloud
                    ? $"Bot location set to {(toCloud ? "Cloud" : "This PC")}."
                    : "Bot location unchanged.");
            }
            catch (Exception ex)
            {
                UpdateModeButtons();
                SetStatus($"Could not switch bot location: {ex.Message}");
            }
            finally
            {
                _modeBusy = false;
                SetModeButtonsEnabled(true);
            }
        }

        // ───────────────────────── Main window ─────────────────────────

        private void ApplyDisplayToControls()
        {
            var display = _config.Display;
            ToolShortcutsSwitch.IsChecked = display.ShowTools;
            StatusDetailsSwitch.IsChecked = display.ShowDetails;
            TechnicalInfoSwitch.IsChecked = display.ShowTechnicalDetails;
            UnusedFeaturesSwitch.IsChecked = display.ShowUnusedFeatures;
            LastEventSwitch.IsChecked = display.ShowLastEvent;
            LiveConsoleSwitch.IsChecked = _config.ConsoleExpanded;
            ModeSwitchSwitch.IsChecked = display.ShowModeSwitch;
        }

        private void UpdateStatusDetailsDependentControls()
        {
            var enabled = StatusDetailsSwitch.IsChecked == true;
            TechnicalInfoSwitch.IsEnabled = enabled;
            UnusedFeaturesSwitch.IsEnabled = enabled;
        }

        private void ToolShortcutsSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowTools = ToolShortcutsSwitch.IsChecked == true;
            SaveAndReport();
        }

        private void StatusDetailsSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowDetails = StatusDetailsSwitch.IsChecked == true;
            UpdateStatusDetailsDependentControls();
            SaveAndReport();
        }

        private void TechnicalInfoSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowTechnicalDetails = TechnicalInfoSwitch.IsChecked == true;
            SaveAndReport();
        }

        private void UnusedFeaturesSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowUnusedFeatures = UnusedFeaturesSwitch.IsChecked == true;
            SaveAndReport();
        }

        private void LastEventSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowLastEvent = LastEventSwitch.IsChecked == true;
            SaveAndReport();
        }

        private void LiveConsoleSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.ConsoleExpanded = LiveConsoleSwitch.IsChecked == true;
            SaveAndReport();
        }

        private void ModeSwitchSwitch_Click(object sender, RoutedEventArgs e)
        {
            _config.Display.ShowModeSwitch = ModeSwitchSwitch.IsChecked == true;
            SaveAndReport();
        }

        private bool SaveConfig()
        {
            try
            {
                _config.Save();
                return true;
            }
            catch (Exception ex)
            {
                SetStatus($"Could not save launcher.config.json: {ex.Message}");
                return false;
            }
        }

        private void SaveAndReport()
        {
            if (SaveConfig())
            {
                SetStatus("Saved.");
            }
        }

        // ───────────────────────── Footer ─────────────────────────

        private void ResetButton_Click(object sender, RoutedEventArgs e)
        {
            // Reset only the Main window group; General settings stay as they are.
            var defaults = new LauncherDisplayOptions();
            _config.Display.ShowTools = defaults.ShowTools;
            _config.Display.ShowDetails = defaults.ShowDetails;
            _config.Display.ShowTechnicalDetails = defaults.ShowTechnicalDetails;
            _config.Display.ShowUnusedFeatures = defaults.ShowUnusedFeatures;
            _config.Display.ShowLastEvent = defaults.ShowLastEvent;
            _config.Display.ShowModeSwitch = defaults.ShowModeSwitch;
            _config.ConsoleExpanded = false;

            ApplyDisplayToControls();
            UpdateStatusDetailsDependentControls();
            if (SaveConfig())
            {
                SetStatus("Main window reset to clean view.");
            }
        }

        private void EditConfigButton_Click(object sender, RoutedEventArgs e)
        {
            EditConfigRequested = true;
            CloseWithResult();
        }

        private void DoneButton_Click(object sender, RoutedEventArgs e)
        {
            CloseWithResult();
        }

        private void CloseWithResult()
        {
            try
            {
                DialogResult = true;
            }
            catch (InvalidOperationException)
            {
                // Shown without ShowDialog.
                Close();
            }
        }

        private void SetStatus(string message)
        {
            StatusText.Text = message;
        }
    }
}
