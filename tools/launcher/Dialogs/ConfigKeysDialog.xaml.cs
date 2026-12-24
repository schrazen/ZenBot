using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using ZenLauncher.Models;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public sealed class EnvRowView
    {
        public EnvLineItem Item { get; }
        public string Key => Item.Key;
        public string OverrideNote => Item.OverrideNote ?? string.Empty;
        public Visibility OverrideVisibility => Item.HasOverride ? Visibility.Visible : Visibility.Collapsed;
        public Visibility SecretVisibility => Item.IsSecret ? Visibility.Visible : Visibility.Collapsed;
        public bool IsMasked => Item.IsSecret && !Item.IsRevealed;
        public string DisplayValue => Item.DisplayValue;
        public string ToggleLabel => Item.ToggleLabel;

        public EnvRowView(EnvLineItem item)
        {
            Item = item;
        }
    }

    public partial class ConfigKeysDialog : Window
    {
        private readonly string _repoRoot;
        private readonly LauncherConfig _config;
        private readonly EnvConfigService _envService;

        private readonly string _zenPath;
        private readonly string _securityPath;
        private readonly List<EnvLineItem> _zenItems;
        private readonly List<EnvLineItem> _securityItems;
        private readonly bool _originalDmOnly;
        private readonly bool _originalHadOwnerId;

        private readonly DispatcherTimer _revealTimer;
        private readonly DispatcherTimer _clipboardTimer;
        private EnvLineItem? _revealedItem;
        private string? _lastCopiedSecret;
        private bool _rawUnlocked;
        private string _activeRawFile = EnvConfigService.ZenEnvFileName;

        public bool RestartRequested { get; private set; }
        public bool LauncherConfigChanged { get; private set; }

        public ConfigKeysDialog(string repoRoot, LauncherConfig config, EnvConfigService envService)
        {
            InitializeComponent();
            _repoRoot = repoRoot;
            _config = config;
            _envService = envService;
            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);

            _zenPath = Path.Combine(_repoRoot, EnvConfigService.ZenEnvFileName);
            _securityPath = Path.Combine(_repoRoot, EnvConfigService.SecurityEnvFileName);

            _zenItems = _envService.LoadEnvFile(_zenPath);
            _securityItems = _envService.LoadEnvFile(_securityPath);

            var initialSummary = _envService.BuildVaultLockSummary(_zenItems, _securityItems);
            _originalDmOnly = initialSummary.RequireDmOnly;
            _originalHadOwnerId = initialSummary.OwnerIdConfigured;

            ZenFileNote.Text = File.Exists(_zenPath)
                ? $"Loaded {_zenPath} (comments and unknown keys preserved on save)."
                : "zen.env not found yet — copy .env.example or use Raw editor to create it.";

            var configPath = _config.ConfigFilePath ?? Path.Combine(_repoRoot, "tools", "launcher", "launcher.config.json");
            LauncherJsonTextBox.Text = File.Exists(configPath) ? File.ReadAllText(configPath) : "{}";

            _revealTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(15) };
            _revealTimer.Tick += (_, _) => HideRevealedSecret();

            _clipboardTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(30) };
            _clipboardTimer.Tick += (_, _) => ClearClipboardSecret();

            Closed += (_, _) =>
            {
                _revealTimer.Stop();
                HideRevealedSecret();
            };

            RefreshEnvViews();
        }

        private void RefreshEnvViews()
        {
            _envService.DetectOverrides(_zenItems, _securityItems);

            ZenItemsControl.ItemsSource = _zenItems
                .Where(i => !i.IsCommentOrBlank && !string.IsNullOrWhiteSpace(i.Key))
                .Select(i => new EnvRowView(i))
                .ToList();

            SecurityItemsControl.ItemsSource = _securityItems
                .Where(i => !i.IsCommentOrBlank && !string.IsNullOrWhiteSpace(i.Key))
                .Select(i => new EnvRowView(i))
                .ToList();

            var summary = _envService.BuildVaultLockSummary(_zenItems, _securityItems);
            VaultSummaryText.Text = summary.SummaryText;
            VaultMissingDirsText.Text = summary.MissingDirs.Count > 0
                ? "Missing folder(s): " + string.Join(", ", summary.MissingDirs)
                : string.Empty;
        }

        private void EnvValueTextBox_LostFocus(object sender, RoutedEventArgs e)
        {
            if (sender is TextBox tb && tb.Tag is EnvRowView row && !row.IsMasked)
            {
                row.Item.Value = tb.Text;
            }
        }

        private void ToggleRevealButton_Click(object sender, RoutedEventArgs e)
        {
            if (sender is not Button btn || btn.Tag is not EnvRowView row) return;

            if (_revealedItem == row.Item)
            {
                HideRevealedSecret();
                return;
            }

            // Reveal only ONE secret at a time for 15 seconds.
            if (_revealedItem != null)
            {
                _revealedItem.IsRevealed = false;
            }

            _revealedItem = row.Item;
            _revealedItem.IsRevealed = true;
            _revealTimer.Stop();
            _revealTimer.Start();
            StatusText.Text = $"Revealing {row.Key} for 15 seconds.";
            RefreshEnvViews();
        }

        private void HideRevealedSecret()
        {
            _revealTimer.Stop();
            if (_revealedItem != null)
            {
                _revealedItem.IsRevealed = false;
                _revealedItem = null;
                RefreshEnvViews();
            }
        }

        private void CopyEnvValueButton_Click(object sender, RoutedEventArgs e)
        {
            if (sender is not Button btn || btn.Tag is not EnvRowView row) return;
            var val = row.Item.Value;
            if (string.IsNullOrEmpty(val))
            {
                StatusText.Text = $"{row.Key} is empty.";
                return;
            }

            Clipboard.SetText(val);
            if (row.Item.IsSecret)
            {
                _lastCopiedSecret = val;
                _clipboardTimer.Stop();
                _clipboardTimer.Start();
                StatusText.Text = $"Copied {row.Key} (clipboard auto-clears in 30s).";
            }
            else
            {
                StatusText.Text = $"Copied {row.Key}.";
            }
        }

        private void ClearClipboardSecret()
        {
            _clipboardTimer.Stop();
            if (_lastCopiedSecret != null)
            {
                try
                {
                    if (Clipboard.ContainsText() && Clipboard.GetText() == _lastCopiedSecret)
                    {
                        Clipboard.Clear();
                    }
                }
                catch { }
                _lastCopiedSecret = null;
            }
        }

        private void UnlockRawButton_Click(object sender, RoutedEventArgs e)
        {
            var confirm = MessageBox.Show(this,
                "Unlocking Raw Editor will display secret tokens and API keys in plaintext.\n\nProceed?",
                "Confirm Secret Exposure",
                MessageBoxButton.YesNo,
                MessageBoxImage.Warning);
            if (confirm != MessageBoxResult.Yes) return;

            _rawUnlocked = true;
            RawLockedPanel.Visibility = Visibility.Collapsed;
            RawEditorPanel.Visibility = Visibility.Visible;
            RawFileComboBox.SelectedIndex = 0;
            LoadRawFile(EnvConfigService.ZenEnvFileName);
        }

        private void RawFileComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
        {
            if (!_rawUnlocked) return;
            var name = (RawFileComboBox.SelectedItem as ComboBoxItem)?.Content?.ToString();
            if (!string.IsNullOrWhiteSpace(name))
            {
                LoadRawFile(name);
            }
        }

        private void LoadRawFile(string fileName)
        {
            _activeRawFile = fileName;
            var path = Path.Combine(_repoRoot, fileName);
            RawTextBox.Text = File.Exists(path) ? File.ReadAllText(path) : string.Empty;
        }

        private bool SaveAll()
        {
            try
            {
                // Validate launcher.config.json first
                var jsonText = LauncherJsonTextBox.Text;
                using (JsonDocument.Parse(jsonText)) { }

                List<EnvLineItem> zenToSave = _zenItems;
                List<EnvLineItem> secToSave = _securityItems;

                if (_rawUnlocked && ReferenceEquals(MainTabs.SelectedItem, MainTabs.Items[3]))
                {
                    if (string.Equals(_activeRawFile, EnvConfigService.ZenEnvFileName, StringComparison.OrdinalIgnoreCase))
                    {
                        zenToSave = _envService.Parse(RawTextBox.Text);
                    }
                    else
                    {
                        secToSave = _envService.Parse(RawTextBox.Text);
                    }
                }

                // Confirm any change that weakens Vault Lock
                var nextSummary = _envService.BuildVaultLockSummary(zenToSave, secToSave);
                var weakenedDm = _originalDmOnly && !nextSummary.RequireDmOnly;
                var clearedOwner = _originalHadOwnerId && !nextSummary.OwnerIdConfigured;
                if (weakenedDm || clearedOwner)
                {
                    var reasons = new List<string>();
                    if (weakenedDm) reasons.Add("VAULT_REQUIRE_DM_ONLY is being turned off");
                    if (clearedOwner) reasons.Add("VAULT_OWNER_DISCORD_ID is being cleared");
                    var confirm = MessageBox.Show(this,
                        "This change weakens your Personal Vault lock:\n• " + string.Join("\n• ", reasons) + "\n\nAre you sure you want to save?",
                        "Vault Lock Warning",
                        MessageBoxButton.YesNo,
                        MessageBoxImage.Warning);
                    if (confirm != MessageBoxResult.Yes) return false;
                }

                if (zenToSave.Count > 0 || File.Exists(_zenPath))
                {
                    _envService.SaveEnvFile(_zenPath, zenToSave);
                }
                if (secToSave.Count > 0 || File.Exists(_securityPath))
                {
                    _envService.SaveEnvFile(_securityPath, secToSave);
                }

                var configPath = _config.ConfigFilePath ?? Path.Combine(_repoRoot, "tools", "launcher", "launcher.config.json");
                var originalJson = File.Exists(configPath) ? File.ReadAllText(configPath) : string.Empty;
                if (!string.Equals(originalJson.Trim(), jsonText.Trim(), StringComparison.Ordinal))
                {
                    File.WriteAllText(configPath, jsonText);
                    var repoConfig = Path.Combine(_repoRoot, "tools", "launcher", "launcher.config.json");
                    if (!string.Equals(Path.GetFullPath(configPath), Path.GetFullPath(repoConfig), StringComparison.OrdinalIgnoreCase) && File.Exists(repoConfig))
                    {
                        File.WriteAllText(repoConfig, jsonText);
                    }
                    LauncherConfigChanged = true;
                }

                StatusText.Foreground = (Brush)FindResource("StateOnline");
                StatusText.Text = "Saved configuration (timestamped .bak created).";
                return true;
            }
            catch (JsonException jex)
            {
                MessageBox.Show(this, $"Invalid JSON in Launcher tab:\n\n{jex.Message}", "Validation Error", MessageBoxButton.OK, MessageBoxImage.Error);
                return false;
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, $"Failed to save configuration:\n\n{ex.Message}", "Save Error", MessageBoxButton.OK, MessageBoxImage.Error);
                return false;
            }
        }

        private void SaveButton_Click(object sender, RoutedEventArgs e)
        {
            if (SaveAll())
            {
                RestartRequested = false;
                DialogResult = true;
                Close();
            }
        }

        private void SaveAndRestartButton_Click(object sender, RoutedEventArgs e)
        {
            if (SaveAll())
            {
                RestartRequested = true;
                DialogResult = true;
                Close();
            }
        }

        private void CancelButton_Click(object sender, RoutedEventArgs e)
        {
            DialogResult = false;
            Close();
        }
    }
}
