using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Controls;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public partial class MaintenanceDialog : Window
    {
        public string SelectedReason { get; private set; } = "Upgrading systems & applying improvements";

        public MaintenanceDialog(string initialReason, IReadOnlyList<string> presets, bool isUpdatingReason)
        {
            InitializeComponent();
            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);

            if (isUpdatingReason)
            {
                Title = "Update Maintenance Reason";
                TitleText.Text = "Change Maintenance Reason";
                ConfirmButton.Content = "Update Reason";
            }

            var list = presets != null && presets.Count > 0
                ? presets
                : new[]
                {
                    "Upgrading systems & applying improvements",
                    "Fixing an issue — back shortly",
                    "Taking a quick break — back later"
                };

            foreach (var preset in list)
            {
                var captured = preset;
                var chip = new Button
                {
                    Content = preset.Length > 34 ? preset[..31] + "…" : preset,
                    ToolTip = preset,
                    Style = (Style)FindResource("CompactButtonStyle"),
                    Margin = new Thickness(0, 0, 6, 6)
                };
                chip.Click += (_, _) =>
                {
                    ReasonTextBox.Text = captured;
                    ReasonTextBox.Focus();
                    ReasonTextBox.SelectAll();
                };
                PresetsPanel.Children.Add(chip);
            }

            ReasonTextBox.Text = string.IsNullOrWhiteSpace(initialReason)
                ? "Upgrading systems & applying improvements"
                : initialReason.Trim();
            UpdatePreview();

            Loaded += (_, _) =>
            {
                ReasonTextBox.Focus();
                ReasonTextBox.SelectAll();
            };
        }

        private void ReasonTextBox_TextChanged(object sender, TextChangedEventArgs e)
        {
            UpdatePreview();
        }

        private void UpdatePreview()
        {
            var reason = string.IsNullOrWhiteSpace(ReasonTextBox.Text)
                ? "Upgrading systems & applying improvements"
                : ReasonTextBox.Text.Trim();
            PreviewText.Text =
                "ZenBot is currently under maintenance.\n" +
                $"Status: {reason}\n" +
                "I'll be back online shortly!";
        }

        private void ConfirmButton_Click(object sender, RoutedEventArgs e)
        {
            SelectedReason = string.IsNullOrWhiteSpace(ReasonTextBox.Text)
                ? "Upgrading systems & applying improvements"
                : ReasonTextBox.Text.Trim();
            DialogResult = true;
            Close();
        }

        private void CancelButton_Click(object sender, RoutedEventArgs e)
        {
            DialogResult = false;
            Close();
        }
    }
}
