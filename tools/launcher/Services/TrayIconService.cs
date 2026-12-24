using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using ZenLauncher.Models;
using WinForms = System.Windows.Forms;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>
    /// System tray icon with live composited state dot and strictly separated
    /// "Exit Launcher" vs "Stop Bot" actions.
    /// </summary>
    public sealed class TrayIconService : IDisposable
    {
        private readonly WinForms.NotifyIcon _notifyIcon;
        private readonly WinForms.ContextMenuStrip _contextMenu;
        private readonly WinForms.ToolStripMenuItem _startItem;
        private readonly WinForms.ToolStripMenuItem _stopItem;
        private readonly WinForms.ToolStripMenuItem _restartItem;
        private readonly WinForms.ToolStripMenuItem _maintItem;

        private Bitmap? _baseBitmap;
        private Icon? _currentIcon;
        private BotLifecycleState? _lastState;
        private bool _lastCloudMode;
        private bool _disposed;

        public event Action? OpenRequested;
        public event Action? StartRequested;
        public event Action? StopRequested;
        public event Action? RestartRequested;
        public event Action? MaintenanceRequested;
        public event Action? ExitLauncherRequested;

        public TrayIconService()
        {
            _contextMenu = new WinForms.ContextMenuStrip();

            var openItem = new WinForms.ToolStripMenuItem("Open Control Center");
            openItem.Font = new Font(openItem.Font, System.Drawing.FontStyle.Bold);
            openItem.Click += (_, _) => OpenRequested?.Invoke();
            _contextMenu.Items.Add(openItem);

            _contextMenu.Items.Add(new WinForms.ToolStripSeparator());

            _startItem = new WinForms.ToolStripMenuItem("Start Bot");
            _startItem.Click += (_, _) => StartRequested?.Invoke();
            _contextMenu.Items.Add(_startItem);

            _stopItem = new WinForms.ToolStripMenuItem("Stop Bot");
            _stopItem.Click += (_, _) => StopRequested?.Invoke();
            _contextMenu.Items.Add(_stopItem);

            _restartItem = new WinForms.ToolStripMenuItem("Restart Bot");
            _restartItem.Click += (_, _) => RestartRequested?.Invoke();
            _contextMenu.Items.Add(_restartItem);

            _maintItem = new WinForms.ToolStripMenuItem("Maintenance Mode…");
            _maintItem.Click += (_, _) => MaintenanceRequested?.Invoke();
            _contextMenu.Items.Add(_maintItem);

            _contextMenu.Items.Add(new WinForms.ToolStripSeparator());

            var exitItem = new WinForms.ToolStripMenuItem("Exit Launcher (keeps bot running)");
            exitItem.Click += (_, _) => ExitLauncherRequested?.Invoke();
            _contextMenu.Items.Add(exitItem);

            _baseBitmap = LoadBaseIconBitmap();
            _currentIcon = BuildStateIcon(BotLifecycleState.Offline);

            _notifyIcon = new WinForms.NotifyIcon
            {
                Icon = _currentIcon,
                Text = "ZenBot Control Center",
                ContextMenuStrip = _contextMenu,
                Visible = true
            };
            _notifyIcon.DoubleClick += (_, _) => OpenRequested?.Invoke();
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr handle);

        public void UpdateState(BotLifecycleState state, bool cloudMode, string tooltip)
        {
            if (_disposed) return;

            var trimmed = string.IsNullOrWhiteSpace(tooltip) ? "ZenBot Control Center" : tooltip.Trim();
            if (trimmed.Length > 63) trimmed = trimmed[..60] + "...";
            _notifyIcon.Text = trimmed;

            if (_lastCloudMode != cloudMode || _lastState != state)
            {
                _lastCloudMode = cloudMode;
                _lastState = state;

                if (cloudMode)
                {
                    _startItem.Text = "Start Bridge";
                    _stopItem.Text = "Stop Bridge";
                    _restartItem.Text = "Restart Bridge";
                    _maintItem.Enabled = false;
                    _maintItem.Text = "Maintenance (Manage in Discord)";
                }
                else
                {
                    _startItem.Text = state switch
                    {
                        BotLifecycleState.Standby => "Wake Bot",
                        BotLifecycleState.Maintenance => "Resume Bot",
                        _ => "Start Bot"
                    };
                    _stopItem.Text = state == BotLifecycleState.Maintenance ? "Go Offline" : "Stop Bot";
                    _restartItem.Text = "Restart Bot";
                    _maintItem.Enabled = state is BotLifecycleState.Online or BotLifecycleState.Standby or BotLifecycleState.Offline or BotLifecycleState.Crashed or BotLifecycleState.Maintenance;
                    _maintItem.Text = state == BotLifecycleState.Maintenance ? "Change Maintenance Reason…" : "Maintenance Mode…";
                }

                var nextIcon = BuildStateIcon(state);
                var oldIcon = _currentIcon;
                _currentIcon = nextIcon;
                _notifyIcon.Icon = nextIcon;
                oldIcon?.Dispose();
            }
        }

        public void ShowBalloon(string title, string message, WinForms.ToolTipIcon icon = WinForms.ToolTipIcon.Info)
        {
            if (_disposed) return;
            try
            {
                _notifyIcon.ShowBalloonTip(3000, title, message, icon);
            }
            catch
            {
            }
        }

        private static Bitmap? LoadBaseIconBitmap()
        {
            try
            {
                var resource = Application.GetResourceStream(new Uri("pack://application:,,,/Assets/app-icon.png"));
                if (resource?.Stream != null)
                {
                    using (resource.Stream)
                    using (var temp = new Bitmap(resource.Stream))
                    {
                        return new Bitmap(temp, new System.Drawing.Size(32, 32));
                    }
                }
            }
            catch
            {
            }
            return null;
        }

        private Icon BuildStateIcon(BotLifecycleState state)
        {
            var dotHex = state switch
            {
                BotLifecycleState.Online => "#34D399",
                BotLifecycleState.Starting or BotLifecycleState.Stopping => "#38BDF8",
                BotLifecycleState.Maintenance => "#FBBF24",
                BotLifecycleState.Standby => "#A78BFA",
                BotLifecycleState.Degraded => "#FB923C",
                BotLifecycleState.Crashed => "#F87171",
                _ => "#94A3B8"
            };

            using var bmp = new Bitmap(32, 32, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.Clear(Color.Transparent);

                if (_baseBitmap != null)
                {
                    g.DrawImage(_baseBitmap, 0, 0, 32, 32);
                }
                else
                {
                    using var bg = new SolidBrush(ColorTranslator.FromHtml("#0F172A"));
                    g.FillRectangle(bg, 1, 1, 30, 30);
                    using var pen = new Pen(ColorTranslator.FromHtml("#818CF8"), 3.5f);
                    g.DrawLine(pen, 8, 9, 24, 9);
                    g.DrawLine(pen, 24, 9, 8, 23);
                    g.DrawLine(pen, 8, 23, 24, 23);
                }

                // Live status dot overlay at lower right
                using var ringBrush = new SolidBrush(ColorTranslator.FromHtml("#0F172A"));
                g.FillEllipse(ringBrush, 19, 19, 13, 13);
                using var dotBrush = new SolidBrush(ColorTranslator.FromHtml(dotHex));
                g.FillEllipse(dotBrush, 21, 21, 9, 9);
            }

            var hIcon = bmp.GetHicon();
            try
            {
                using var tempIcon = Icon.FromHandle(hIcon);
                return (Icon)tempIcon.Clone();
            }
            finally
            {
                DestroyIcon(hIcon);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            try { _notifyIcon.Visible = false; _notifyIcon.Dispose(); } catch { }
            try { _contextMenu.Dispose(); } catch { }
            try { _currentIcon?.Dispose(); } catch { }
            try { _baseBitmap?.Dispose(); } catch { }
        }
    }
}
