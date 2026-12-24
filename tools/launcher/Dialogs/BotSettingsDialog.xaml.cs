using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using ZenLauncher.Models;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public partial class BotSettingsDialog : Window
    {
        private readonly string _repoRoot;
        private readonly EnvConfigService _envService;
        private readonly List<EnvLineItem> _zenItems;
        private bool _initializing = true;

        public bool RestartRequested { get; private set; }

        public BotSettingsDialog(string repoRoot, EnvConfigService envService)
        {
            InitializeComponent();
            _repoRoot = repoRoot;
            _envService = envService;
            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);

            // Load live presence from data/bot_profile.json
            var profile = _envService.LoadBotProfile(_repoRoot);
            ActivityTextBox.Text = profile.Activity;
            SelectComboByText(ActivityTypeComboBox, profile.ActivityType, 0);
            SelectComboByText(PresenceComboBox, profile.Presence, 0);
            BioTextBox.Text = profile.Bio;

            // Load AI & Humor from zen.env
            var zenPath = Path.Combine(_repoRoot, EnvConfigService.ZenEnvFileName);
            _zenItems = _envService.LoadEnvFile(zenPath);

            var provider = GetEnvVal("DEFAULT_PROVIDER", "groq").Trim().ToLowerInvariant();
            SelectComboByText(ProviderComboBox, provider, 0);

            var humorRaw = GetEnvVal("HUMOR_INTENSITY", "2").Trim();
            SelectHumor(humorRaw);

            _initializing = false;
            SyncModelField();
        }

        private string GetSelectedProvider()
            => (ProviderComboBox.SelectedItem as ComboBoxItem)?.Content?.ToString()?.ToLowerInvariant() ?? "groq";

        private static string ModelKeyForProvider(string provider) => provider switch
        {
            "groq" => "GROQ_MODEL",
            "cloudflare" => "CLOUDFLARE_MODEL",
            "openrouter" => "OPENROUTER_MODEL",
            "cerebras" => "CEREBRAS_MODEL",
            "gemini" => "GEMINI_MODEL",
            "hermes" => "HERMES_MODEL",
            _ => "GROQ_MODEL"
        };

        private void ProviderComboBox_SelectionChanged(object sender, SelectionChangedEventArgs e)
        {
            if (!_initializing)
            {
                SyncModelField();
            }
        }

        private void SyncModelField()
        {
            var provider = GetSelectedProvider();
            var key = ModelKeyForProvider(provider);
            ModelLabelText.Text = $"Model ({key})";
            ModelTextBox.Text = GetEnvVal(key, string.Empty);
        }

        private string GetEnvVal(string key, string fallback)
        {
            var item = _zenItems.FirstOrDefault(i => !i.IsCommentOrBlank && string.Equals(i.Key, key, StringComparison.OrdinalIgnoreCase));
            return item != null ? item.Value : fallback;
        }

        private void SetEnvVal(string key, string value)
        {
            var item = _zenItems.FirstOrDefault(i => !i.IsCommentOrBlank && string.Equals(i.Key, key, StringComparison.OrdinalIgnoreCase));
            if (item != null)
            {
                item.Value = value;
            }
            else
            {
                _zenItems.Add(new EnvLineItem
                {
                    LineIndex = _zenItems.Count,
                    IsCommentOrBlank = false,
                    Key = key,
                    Value = value,
                    RawLine = $"{key}={value}",
                    IsSecret = EnvConfigService.IsSecretKey(key)
                });
            }
        }

        private static void SelectComboByText(ComboBox combo, string value, int defaultIndex)
        {
            for (var i = 0; i < combo.Items.Count; i++)
            {
                if (combo.Items[i] is ComboBoxItem item &&
                    string.Equals(item.Content?.ToString(), value, StringComparison.OrdinalIgnoreCase))
                {
                    combo.SelectedIndex = i;
                    return;
                }
            }
            combo.SelectedIndex = defaultIndex;
        }

        private void SelectHumor(string raw)
        {
            for (var i = 0; i < HumorComboBox.Items.Count; i++)
            {
                if (HumorComboBox.Items[i] is ComboBoxItem item &&
                    string.Equals(item.Tag?.ToString(), raw, StringComparison.OrdinalIgnoreCase))
                {
                    HumorComboBox.SelectedIndex = i;
                    return;
                }
            }
            HumorComboBox.SelectedIndex = 2; // Naturally Humorous default
        }

        private bool SaveAllSettings()
        {
            try
            {
                // 1. Write data/bot_profile.json in place (preserves watcher notification!)
                var profile = new BotProfileData
                {
                    Activity = ActivityTextBox.Text.Trim(),
                    ActivityType = (ActivityTypeComboBox.SelectedItem as ComboBoxItem)?.Content?.ToString() ?? "Playing",
                    Presence = (PresenceComboBox.SelectedItem as ComboBoxItem)?.Content?.ToString() ?? "online",
                    Bio = BioTextBox.Text.Trim()
                };
                _envService.SaveBotProfileInPlace(_repoRoot, profile);

                // 2. Write AI & Humor settings into zen.env (preserves comments & makes .bak backup)
                var provider = GetSelectedProvider();
                var modelKey = ModelKeyForProvider(provider);
                var humorTag = (HumorComboBox.SelectedItem as ComboBoxItem)?.Tag?.ToString() ?? "2";

                SetEnvVal("DEFAULT_PROVIDER", provider);
                if (!string.IsNullOrWhiteSpace(ModelTextBox.Text))
                {
                    SetEnvVal(modelKey, ModelTextBox.Text.Trim());
                }
                SetEnvVal("HUMOR_INTENSITY", humorTag);

                var zenPath = Path.Combine(_repoRoot, EnvConfigService.ZenEnvFileName);
                _envService.SaveEnvFile(zenPath, _zenItems);

                StatusText.Foreground = (Brush)FindResource("StateOnline");
                StatusText.Text = "Saved presence & settings (backup created).";
                return true;
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, $"Failed to save settings:\n\n{ex.Message}", "Save Error", MessageBoxButton.OK, MessageBoxImage.Error);
                return false;
            }
        }

        private async void PublishBioButton_Click(object sender, RoutedEventArgs e)
        {
            var bio = BioTextBox.Text.Trim();
            if (string.IsNullOrEmpty(bio))
            {
                BioStatusText.Text = "Enter a bio first.";
                return;
            }

            PublishBioButton.IsEnabled = false;
            BioStatusText.Foreground = (Brush)FindResource("StateTransition");
            BioStatusText.Text = "Publishing bio to Discord…";

            try
            {
                // Save bio in place first
                var profile = _envService.LoadBotProfile(_repoRoot);
                profile.Bio = bio;
                _envService.SaveBotProfileInPlace(_repoRoot, profile);

                var psi = new ProcessStartInfo
                {
                    FileName = "node",
                    WorkingDirectory = _repoRoot,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                psi.ArgumentList.Add("scripts/ctl.js");
                psi.ArgumentList.Add("set-bio");
                psi.ArgumentList.Add(bio);
                psi.Environment["ZENBOT_NO_FILE_LOG"] = "1";

                using var proc = new Process { StartInfo = psi };
                proc.Start();
                var stdout = await proc.StandardOutput.ReadToEndAsync();
                var stderr = await proc.StandardError.ReadToEndAsync();
                await proc.WaitForExitAsync();

                if (proc.ExitCode == 0)
                {
                    BioStatusText.Foreground = (Brush)FindResource("StateOnline");
                    BioStatusText.Text = "Published bio to Discord.";
                }
                else
                {
                    BioStatusText.Foreground = (Brush)FindResource("StateCrashed");
                    var msg = string.IsNullOrWhiteSpace(stderr) ? stdout : stderr;
                    BioStatusText.Text = $"Publish failed (exit {proc.ExitCode}).";
                    if (!string.IsNullOrWhiteSpace(msg))
                    {
                        MessageBox.Show(this, msg.Trim(), "Bio Publish Failed", MessageBoxButton.OK, MessageBoxImage.Warning);
                    }
                }
            }
            catch (Exception ex)
            {
                BioStatusText.Foreground = (Brush)FindResource("StateCrashed");
                BioStatusText.Text = ex.Message;
            }
            finally
            {
                PublishBioButton.IsEnabled = true;
            }
        }

        private void SaveButton_Click(object sender, RoutedEventArgs e)
        {
            if (SaveAllSettings())
            {
                RestartRequested = false;
                DialogResult = true;
                Close();
            }
        }

        private void SaveAndRestartButton_Click(object sender, RoutedEventArgs e)
        {
            if (SaveAllSettings())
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
