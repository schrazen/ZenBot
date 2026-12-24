using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;

namespace ZenLauncher
{
    public partial class App : Application
    {
        private const string SingleInstanceMutexName = @"Global\ZenBotLauncher_SingleInstance_2026";
        private const string RestoreEventName = @"Global\ZenBotLauncher_RestoreEvent_2026";
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

        private Mutex? _singleInstanceMutex;
        private EventWaitHandle? _restoreEvent;
        private Thread? _restoreListenerThread;
        private bool _ownsMutex;
        private volatile bool _isShuttingDown;

        protected override void OnStartup(StartupEventArgs e)
        {
            DispatcherUnhandledException += OnDispatcherUnhandledException;
            base.OnStartup(e);

            bool createdNew;
            try
            {
                _singleInstanceMutex = new Mutex(initiallyOwned: true, name: SingleInstanceMutexName, createdNew: out createdNew);
            }
            catch (Exception ex)
            {
                LogUnhandledException(ex);
                MessageBox.Show(
                    $"ZenBot Control Center could not initialize its single-instance guard.{Environment.NewLine}{Environment.NewLine}{ex.Message}",
                    "ZenBot Control Center",
                    MessageBoxButton.OK,
                    MessageBoxImage.Error);
                Shutdown(1);
                return;
            }

            if (!createdNew)
            {
                _singleInstanceMutex.Dispose();
                _singleInstanceMutex = null;
                SignalExistingInstance();
                Shutdown(0);
                return;
            }

            _ownsMutex = true;

            try
            {
                _restoreEvent = new EventWaitHandle(initialState: false, EventResetMode.AutoReset, RestoreEventName);

                _restoreListenerThread = new Thread(RestoreListenerLoop)
                {
                    IsBackground = true,
                    Name = "ZenLauncher Restore Listener"
                };
                _restoreListenerThread.Start();

                var window = new MainWindow();
                MainWindow = window;
                window.Show();
            }
            catch (Exception ex)
            {
                LogUnhandledException(ex);
                MessageBox.Show(
                    $"ZenBot Control Center could not start.{Environment.NewLine}{Environment.NewLine}{ex.Message}",
                    "ZenBot Control Center",
                    MessageBoxButton.OK,
                    MessageBoxImage.Error);
                Shutdown(1);
            }
        }

        private void RestoreListenerLoop()
        {
            EventWaitHandle? restoreEvent = _restoreEvent;
            if (restoreEvent is null)
            {
                return;
            }

            while (!_isShuttingDown)
            {
                try
                {
                    if (!restoreEvent.WaitOne(TimeSpan.FromMilliseconds(500)))
                    {
                        continue;
                    }
                }
                catch (ObjectDisposedException)
                {
                    break;
                }

                if (_isShuttingDown)
                {
                    break;
                }

                try
                {
                    Dispatcher.BeginInvoke(() => (MainWindow as MainWindow)?.RestoreFromTray());
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
                catch (InvalidOperationException)
                {
                    break;
                }
            }
        }

        private static void SignalExistingInstance()
        {
            for (int attempt = 0; attempt < 10; attempt++)
            {
                try
                {
                    using EventWaitHandle restoreEvent = EventWaitHandle.OpenExisting(RestoreEventName);
                    restoreEvent.Set();
                    return;
                }
                catch (WaitHandleCannotBeOpenedException)
                {
                    // The first instance may still be creating its restore event.
                    Thread.Sleep(50);
                }
                catch (UnauthorizedAccessException)
                {
                    return;
                }
            }
        }

        private void OnDispatcherUnhandledException(object sender, DispatcherUnhandledExceptionEventArgs e)
        {
            LogUnhandledException(e.Exception);
            e.Handled = true;

            if (MainWindow is not { IsLoaded: true })
            {
                MessageBox.Show(
                    $"ZenBot Control Center encountered an unexpected error:{Environment.NewLine}{Environment.NewLine}{e.Exception.Message}{Environment.NewLine}{Environment.NewLine}A crash log was written to {CrashLogPath}.",
                    "ZenBot Control Center",
                    MessageBoxButton.OK,
                    MessageBoxImage.Error);
            }

            Shutdown(1);
        }

        private static string CrashLogPath =>
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "ZenLauncher", "crash.log");

        private static void LogUnhandledException(Exception exception)
        {
            try
            {
                string logPath = CrashLogPath;
                Directory.CreateDirectory(Path.GetDirectoryName(logPath)!);
                string entry =
                    $"[{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff zzz}] Unhandled exception:{Environment.NewLine}" +
                    $"{exception}{Environment.NewLine}{Environment.NewLine}";
                File.AppendAllText(logPath, entry, Utf8NoBom);
            }
            catch
            {
                // Logging failures must not mask the original exception.
            }
        }

        protected override void OnExit(ExitEventArgs e)
        {
            _isShuttingDown = true;

            try
            {
                _restoreEvent?.Set();
            }
            catch (ObjectDisposedException)
            {
            }

            Thread? listenerThread = _restoreListenerThread;
            if (listenerThread is not null && listenerThread.IsAlive && listenerThread != Thread.CurrentThread)
            {
                listenerThread.Join(TimeSpan.FromSeconds(2));
            }

            _restoreListenerThread = null;

            if (_restoreEvent is not null)
            {
                _restoreEvent.Dispose();
                _restoreEvent = null;
            }

            if (_singleInstanceMutex is not null)
            {
                if (_ownsMutex)
                {
                    try
                    {
                        _singleInstanceMutex.ReleaseMutex();
                    }
                    catch (ApplicationException)
                    {
                    }
                    catch (ObjectDisposedException)
                    {
                    }

                    _ownsMutex = false;
                }

                _singleInstanceMutex.Dispose();
                _singleInstanceMutex = null;
            }

            DispatcherUnhandledException -= OnDispatcherUnhandledException;
            base.OnExit(e);
        }
    }

    public static class WindowChromeHelper
    {
        private const int DwmwaUseImmersiveDarkMode = 20;
        private const int DwmwaUseImmersiveDarkModeBefore20H1 = 19;
        private const int DwmwaBorderColor = 34;
        private const int DwmwaCaptionColor = 35;

        // #0D0E11 canvas in COLORREF layout (0x00BBGGRR); ignored on Windows versions without DWM color attributes.
        private const int CanvasColorRef = 0x00110E0D;

        [DllImport("dwmapi.dll", PreserveSig = true)]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int attributeValue, int attributeSize);

        public static void EnableDarkTitleBar(Window window)
        {
            ArgumentNullException.ThrowIfNull(window);

            IntPtr handle = new WindowInteropHelper(window).Handle;
            if (handle != IntPtr.Zero)
            {
                ApplyDarkTitleBar(handle);
                return;
            }

            window.SourceInitialized -= OnSourceInitialized;
            window.SourceInitialized += OnSourceInitialized;
        }

        private static void OnSourceInitialized(object? sender, EventArgs e)
        {
            if (sender is not Window window)
            {
                return;
            }

            window.SourceInitialized -= OnSourceInitialized;
            ApplyDarkTitleBar(new WindowInteropHelper(window).Handle);
        }

        private static void ApplyDarkTitleBar(IntPtr handle)
        {
            if (handle == IntPtr.Zero)
            {
                return;
            }

            try
            {
                int enabled = 1;
                int result = DwmSetWindowAttribute(
                    handle,
                    DwmwaUseImmersiveDarkMode,
                    ref enabled,
                    Marshal.SizeOf<int>());

                if (result != 0)
                {
                    _ = DwmSetWindowAttribute(
                        handle,
                        DwmwaUseImmersiveDarkModeBefore20H1,
                        ref enabled,
                        Marshal.SizeOf<int>());
                }

                int borderColor = CanvasColorRef;
                _ = DwmSetWindowAttribute(
                    handle,
                    DwmwaBorderColor,
                    ref borderColor,
                    Marshal.SizeOf<int>());

                int captionColor = CanvasColorRef;
                _ = DwmSetWindowAttribute(
                    handle,
                    DwmwaCaptionColor,
                    ref captionColor,
                    Marshal.SizeOf<int>());
            }
            catch (DllNotFoundException)
            {
            }
            catch (EntryPointNotFoundException)
            {
            }
        }
    }
}
