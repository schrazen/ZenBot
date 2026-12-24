using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;
using ZenLauncher.Services;

#nullable enable

namespace ZenLauncher.Dialogs
{
    public partial class SetupCheckDialog : Window
    {
        private readonly string _repoRoot;
        private readonly HealthMonitorService _healthMonitor;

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
            RefreshButton.IsEnabled = false;
            SummaryText.Text = "Running setup checks…";
            try
            {
                var summary = await _healthMonitor.RunSetupChecksAsync(_repoRoot);
                var rows = summary.Items.Select(item => new
                {
                    item.Name,
                    item.StatusText,
                    item.Detail,
                    item.Guidance,
                    DotBrush = item.IsOk
                        ? (Brush)FindResource("StateOnline")
                        : (item.IsWarning ? (Brush)FindResource("StateMaintenance") : (Brush)FindResource("StateCrashed")),
                    GuidanceVisibility = item.IsOk ? Visibility.Collapsed : Visibility.Visible
                }).ToList();

                ChecksItemsControl.ItemsSource = rows;
                var okCount = summary.Items.Count(i => i.IsOk);
                SummaryText.Text = summary.AllOk
                    ? $"All {okCount}/{summary.Items.Count} prerequisites passed."
                    : $"{okCount}/{summary.Items.Count} passed — review highlighted items below.";
            }
            finally
            {
                RefreshButton.IsEnabled = true;
            }
        }

        private async void RefreshButton_Click(object sender, RoutedEventArgs e)
        {
            await RunChecksAsync();
        }

        private void OpenConfigButton_Click(object sender, RoutedEventArgs e)
        {
            OpenConfigRequested = true;
            DialogResult = true;
            Close();
        }

        private void CloseButton_Click(object sender, RoutedEventArgs e)
        {
            Close();
        }
    }
}
