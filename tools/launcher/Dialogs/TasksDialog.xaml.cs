using System;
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
    public partial class TasksDialog : Window
    {
        private readonly string _repoRoot;
        private readonly LauncherConfig _config;
        private readonly EnvConfigService _envService;
        private bool _isRunning;

        public TasksDialog(string repoRoot, LauncherConfig config, EnvConfigService envService)
        {
            InitializeComponent();
            _repoRoot = repoRoot;
            _config = config;
            _envService = envService;
            SourceInitialized += (_, _) => WindowChromeHelper.EnableDarkTitleBar(this);

            var groupOrder = new[] { "Everyday", "Diagnostics", "Discord", "Setup" };
            var rows = _config.Tasks
                .OrderBy(t =>
                {
                    var idx = Array.IndexOf(groupOrder, t.Group);
                    return idx >= 0 ? idx : 99;
                })
                .Select(t => new
                {
                    Task = t,
                    t.Name,
                    t.Group,
                    t.Description,
                    Note = t.Note ?? string.Empty,
                    NoteVisibility = string.IsNullOrWhiteSpace(t.Note) ? Visibility.Collapsed : Visibility.Visible,
                    EstimateText = t.EstimatedSeconds > 0 ? $"Est. ~{t.EstimatedSeconds}s" : string.Empty
                })
                .ToList();

            TasksItemsControl.ItemsSource = rows;
        }

        private async void RunTaskButton_Click(object sender, RoutedEventArgs e)
        {
            if (_isRunning)
            {
                MessageBox.Show(this, "A task is already running. Please wait for it to finish.", "Task Busy", MessageBoxButton.OK, MessageBoxImage.Information);
                return;
            }

            if (sender is not Button btn || btn.Tag is not TaskItemDefinition task)
            {
                return;
            }

            await ExecuteTaskAsync(task);
        }

        private async Task ExecuteTaskAsync(TaskItemDefinition task)
        {
            string? captureToken = null;
            string? captureEndpoint = null;

            if (task.RequiresCaptureSetup)
            {
                var healthPortRaw = _envService.GetEffectiveValue(_repoRoot, "HEALTH_PORT");
                var healthPort = int.TryParse(healthPortRaw, out var p) ? p : 0;
                var bridgeUrl = _envService.GetEffectiveValue(_repoRoot, "PC_BRIDGE_URL") ?? string.Empty;
                var tokensRaw = _envService.GetEffectiveValue(_repoRoot, "CAPTURE_API_TOKENS")
                    ?? _envService.GetEffectiveValue(_repoRoot, "CAPTURE_API_TOKEN")
                    ?? string.Empty;

                if (healthPort <= 0 && string.IsNullOrWhiteSpace(bridgeUrl))
                {
                    MessageBox.Show(this,
                        "Quick Capture needs either HEALTH_PORT=3000 (Local API) or PC_BRIDGE_URL configured.\n\nOpen Config & Keys to enable it first.",
                        "Capture Setup Required",
                        MessageBoxButton.OK,
                        MessageBoxImage.Warning);
                    return;
                }

                captureToken = ExtractFirstCaptureToken(tokensRaw);
                if (string.IsNullOrWhiteSpace(captureToken))
                {
                    MessageBox.Show(this,
                        "No CAPTURE_API_TOKENS entry (device:token, min 24 chars) is configured in security.env.\n\nAdd one in Config & Keys → Security before running Quick Capture.",
                        "Capture Token Missing",
                        MessageBoxButton.OK,
                        MessageBoxImage.Warning);
                    return;
                }

                if (healthPort > 0)
                {
                    captureEndpoint = $"http://127.0.0.1:{healthPort}/api/capture";
                }
                else if (Uri.TryCreate(bridgeUrl, UriKind.Absolute, out var uri))
                {
                    var scheme = uri.Scheme.Equals("wss", StringComparison.OrdinalIgnoreCase) ? "https" : "http";
                    var portPart = uri.IsDefaultPort ? string.Empty : $":{uri.Port}";
                    captureEndpoint = $"{scheme}://{uri.Host}{portPart}/api/capture";
                }
            }

            _isRunning = true;
            SetStatus($"Running {task.Name}…", "StateTransition");
            AppendLine($"=== Running: {task.Name} ({DateTime.Now:HH:mm:ss}) ===");

            var capturedOutput = new StringBuilder();
            var exitCode = -1;
            var secrets = _envService.GetSecretValuesForRedaction(_repoRoot);

            try
            {
                var workDir = string.IsNullOrWhiteSpace(task.WorkingDirectory) || task.WorkingDirectory == "."
                    ? _repoRoot
                    : Path.GetFullPath(Path.Combine(_repoRoot, task.WorkingDirectory));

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

                foreach (var arg in task.Arguments)
                {
                    psi.ArgumentList.Add(arg);
                }

                psi.Environment["ZENBOT_NO_FILE_LOG"] = "1";
                if (!string.IsNullOrWhiteSpace(captureToken))
                {
                    // Pass token strictly via environment — never command-line arguments.
                    psi.Environment["CAPTURE_API_TOKEN"] = captureToken;
                }
                if (!string.IsNullOrWhiteSpace(captureEndpoint))
                {
                    psi.Environment["CAPTURE_ENDPOINT"] = captureEndpoint;
                }

                using var proc = new Process { StartInfo = psi };
                proc.OutputDataReceived += (_, args) =>
                {
                    if (args.Data != null)
                    {
                        var safe = Redact(args.Data, secrets);
                        capturedOutput.AppendLine(safe);
                        Dispatcher.BeginInvoke(() => AppendLine(safe));
                    }
                };
                proc.ErrorDataReceived += (_, args) =>
                {
                    if (args.Data != null)
                    {
                        var safe = Redact(args.Data, secrets);
                        capturedOutput.AppendLine(safe);
                        Dispatcher.BeginInvoke(() => AppendLine("[err] " + safe));
                    }
                };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                await proc.WaitForExitAsync();
                exitCode = proc.ExitCode;

                // test:llm may swallow errors and exit 0 — inspect output text.
                var outputText = capturedOutput.ToString();
                var looksFailed = exitCode != 0
                    || (task.Id == "test-llm" && LooksLikeLlmFailure(outputText));

                if (looksFailed)
                {
                    AppendLine($"=== Finished with issues (exit {exitCode}) ===");
                    SetStatus("Failed / Check output", "StateCrashed");
                }
                else
                {
                    AppendLine($"=== Completed cleanly (exit {exitCode}) ===");
                    SetStatus("Completed", "StateOnline");
                }
            }
            catch (Exception ex)
            {
                AppendLine($"[ERROR] {ex.Message}");
                SetStatus("Launch error", "StateCrashed");
            }
            finally
            {
                _isRunning = false;
            }
        }

        private static string? ExtractFirstCaptureToken(string raw)
        {
            foreach (var entry in raw.Split(new[] { ',', ';', '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var trimmed = entry.Trim();
                var colon = trimmed.IndexOf(':');
                var token = colon > 0 ? trimmed[(colon + 1)..].Trim() : trimmed;
                if (token.Length >= 24)
                {
                    return token;
                }
            }
            return null;
        }

        private static bool LooksLikeLlmFailure(string output)
        {
            if (string.IsNullOrWhiteSpace(output)) return true;
            var lower = output.ToLowerInvariant();
            return lower.Contains("error:")
                || lower.Contains("exception")
                || lower.Contains("failed")
                || lower.Contains("unauthorized")
                || lower.Contains("missing api key")
                || lower.Contains("status 401")
                || lower.Contains("status 403")
                || lower.Contains("status 429");
        }

        private static string Redact(string text, System.Collections.Generic.HashSet<string> secrets)
        {
            var result = text;
            foreach (var secret in secrets)
            {
                if (secret.Length >= 8 && result.Contains(secret, StringComparison.Ordinal))
                {
                    result = result.Replace(secret, "[REDACTED]", StringComparison.Ordinal);
                }
            }
            return result;
        }

        private void SetStatus(string text, string brushKey)
        {
            TaskStatusText.Text = text;
            TaskStatusText.Foreground = (Brush)FindResource(brushKey);
        }

        private void AppendLine(string line)
        {
            OutputTextBox.AppendText(line + Environment.NewLine);
            OutputTextBox.ScrollToEnd();
        }

        private void CopyOutput_Click(object sender, RoutedEventArgs e)
        {
            if (!string.IsNullOrEmpty(OutputTextBox.Text))
            {
                Clipboard.SetText(OutputTextBox.Text);
            }
        }

        private void ClearOutput_Click(object sender, RoutedEventArgs e)
        {
            OutputTextBox.Clear();
            SetStatus("Idle", "StateOffline");
        }

        private void CloseButton_Click(object sender, RoutedEventArgs e)
        {
            Close();
        }
    }
}
