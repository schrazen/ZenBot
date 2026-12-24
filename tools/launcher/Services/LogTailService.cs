using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using ZenLauncher.Models;

#nullable enable

namespace ZenLauncher.Services
{
    public sealed class LogTailService : IDisposable
    {
        public const int MAX_LINES = 3000;
        private const int InitialTailLines = 400;
        private const int PollIntervalMs = 500;
        private const int TailChunkBytes = 16 * 1024;
        private const int MinSecretLength = 8;
        private const string RedactedText = "[REDACTED]";

        private static readonly Regex LogLineRegex = new Regex(
            @"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] \[([A-Z]+)\](?: \[([a-z0-9_-]+)\])? (.*)$",
            RegexOptions.Compiled);

        private readonly string _repoRoot;
        private readonly string _logPath;
        private readonly Func<HashSet<string>>? _secretProvider;
        private readonly object _sync = new object();
        private readonly object _lifecycleGate = new object();
        private readonly List<LogLineEntry> _entries = new List<LogLineEntry>();

        private LogLineEntry? _lastLogEntry;
        private string _pendingPartial = string.Empty;
        private long _lastOffset;
        private CancellationTokenSource? _cts;
        private Task? _pollTask;
        private int _generation;
        private bool _disposed;

        public event Action<LogLineEntry, bool>? EntryReceived;
        public event Action? LogReset;

        public string RepoRoot => _repoRoot;
        public string LogPath => _logPath;

        public LogTailService(string repoRoot, Func<HashSet<string>>? secretProvider = null)
        {
            _repoRoot = string.IsNullOrWhiteSpace(repoRoot)
                ? Environment.CurrentDirectory
                : Path.GetFullPath(repoRoot);
            _logPath = Path.Combine(_repoRoot, "data", "zenbot.log");
            _secretProvider = secretProvider;
        }

        public IReadOnlyList<LogLineEntry> Entries
        {
            get
            {
                lock (_sync)
                {
                    return _entries.ToList();
                }
            }
        }

        public IReadOnlyList<LogLineEntry> Snapshot() => Entries;

        public void Start()
        {
            CancellationTokenSource cts;
            int generation;

            lock (_lifecycleGate)
            {
                if (_disposed || _cts != null)
                {
                    return;
                }

                cts = new CancellationTokenSource();
                _cts = cts;
                generation = ++_generation;
            }

            lock (_sync)
            {
                _entries.Clear();
                _lastLogEntry = null;
                _lastOffset = 0;
                _pendingPartial = string.Empty;
            }

            LogReset?.Invoke();

            var initialLines = ReadInitialTail(InitialTailLines, out var endOffset);
            var emissions = new List<(LogLineEntry Entry, bool IsUpdate)>();
            var secrets = GetSecrets();

            lock (_sync)
            {
                _lastOffset = endOffset;
                _pendingPartial = string.Empty;

                foreach (var line in initialLines)
                {
                    ProcessLineLocked(line, secrets, emissions);
                }
            }

            Emit(emissions);

            _pollTask = Task.Run(() => PollLoopAsync(generation, cts.Token));
        }

        public void Stop()
        {
            CancellationTokenSource? cts = null;
            lock (_lifecycleGate)
            {
                if (_cts != null)
                {
                    cts = _cts;
                    _cts = null;
                    _pollTask = null;
                    _generation++;
                }
            }

            if (cts != null)
            {
                try
                {
                    cts.Cancel();
                }
                catch (ObjectDisposedException)
                {
                }
                finally
                {
                    cts.Dispose();
                }
            }
        }

        public LogLineEntry AddLauncherEntry(LogLevel level, string message)
        {
            var secrets = GetSecrets();
            var safeMessage = Redact(message ?? string.Empty, secrets);
            var timestamp = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
            var levelText = level.ToString().ToUpperInvariant();
            var rawLine = $"[{timestamp}] [{levelText}] [launcher] {safeMessage}";

            var entry = new LogLineEntry
            {
                TimestampText = timestamp,
                Level = level,
                Source = "launcher",
                Message = safeMessage,
                RawLine = rawLine,
                StackTraceLines = new List<string>()
            };

            ApplyColors(entry);

            lock (_sync)
            {
                _entries.Add(entry);
                TrimBufferLocked();
            }

            TryRaiseEntryReceived(entry, false);
            return entry;
        }

        public string ReadStartupErrorTail(string repoRoot, int maxLines = 40)
        {
            if (string.IsNullOrWhiteSpace(repoRoot) || maxLines <= 0)
            {
                return string.Empty;
            }

            try
            {
                var errorLogPath = Path.Combine(repoRoot, "data", "zenbot.err.log");
                if (!File.Exists(errorLogPath))
                {
                    return string.Empty;
                }

                using var stream = new FileStream(
                    errorLogPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete);

                var length = stream.Length;
                if (length <= 0)
                {
                    return string.Empty;
                }

                var start = FindTailStart(stream, length, maxLines);
                stream.Position = start;

                var buffer = new byte[length - start];
                ReadFully(stream, buffer, 0, buffer.Length);

                var text = Encoding.UTF8.GetString(buffer);
                var lines = SplitLines(text);
                if (lines.Count > maxLines)
                {
                    lines = lines.Skip(lines.Count - maxLines).ToList();
                }

                var secrets = GetSecrets();
                return string.Join(
                    Environment.NewLine,
                    lines.Select(line => Redact(line, secrets)));
            }
            catch (IOException)
            {
                return string.Empty;
            }
            catch (UnauthorizedAccessException)
            {
                return string.Empty;
            }
        }

        private async Task PollLoopAsync(int generation, CancellationToken token)
        {
            try
            {
                using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(PollIntervalMs));

                while (await timer.WaitForNextTickAsync(token).ConfigureAwait(false))
                {
                    if (token.IsCancellationRequested || !IsGenerationActive(generation))
                    {
                        break;
                    }

                    try
                    {
                        PollOnce(generation);
                    }
                    catch (IOException)
                    {
                    }
                    catch (UnauthorizedAccessException)
                    {
                    }
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private bool IsGenerationActive(int generation)
        {
            lock (_lifecycleGate)
            {
                return _generation == generation;
            }
        }

        private void PollOnce(int generation)
        {
            var reset = false;
            byte[]? newBytes = null;

            try
            {
                if (!File.Exists(_logPath))
                {
                    lock (_sync)
                    {
                        if (_lastOffset > 0 || _pendingPartial.Length > 0 || _lastLogEntry != null)
                        {
                            ResetStateLocked();
                            reset = true;
                        }
                    }
                }
                else
                {
                    using var stream = new FileStream(
                        _logPath,
                        FileMode.Open,
                        FileAccess.Read,
                        FileShare.ReadWrite | FileShare.Delete);

                    lock (_sync)
                    {
                        if (!IsGenerationActive(generation))
                        {
                            return;
                        }

                        var length = stream.Length;
                        if (length < _lastOffset)
                        {
                            ResetStateLocked();
                            reset = true;
                        }

                        if (length > _lastOffset)
                        {
                            stream.Position = _lastOffset;

                            using var memory = new MemoryStream();
                            var buffer = new byte[8192];
                            int read;
                            while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                            {
                                memory.Write(buffer, 0, read);
                            }

                            newBytes = memory.ToArray();
                            _lastOffset = stream.Position;
                        }
                    }
                }
            }
            catch (IOException)
            {
                return;
            }
            catch (UnauthorizedAccessException)
            {
                return;
            }

            if (reset)
            {
                LogReset?.Invoke();
            }

            if (newBytes == null || newBytes.Length == 0)
            {
                return;
            }

            var text = Encoding.UTF8.GetString(newBytes);
            var emissions = new List<(LogLineEntry Entry, bool IsUpdate)>();
            var secrets = GetSecrets();

            lock (_sync)
            {
                if (!IsGenerationActive(generation))
                {
                    return;
                }

                var combined = _pendingPartial + text;
                var lineStart = 0;

                for (var i = 0; i < combined.Length; i++)
                {
                    if (combined[i] != '\n')
                    {
                        continue;
                    }

                    var lineEnd = i;
                    if (lineEnd > lineStart && combined[lineEnd - 1] == '\r')
                    {
                        lineEnd--;
                    }

                    var line = combined.Substring(lineStart, lineEnd - lineStart);
                    ProcessLineLocked(line, secrets, emissions);
                    lineStart = i + 1;
                }

                _pendingPartial = lineStart < combined.Length
                    ? combined.Substring(lineStart)
                    : string.Empty;
            }

            Emit(emissions);
        }

        private void ResetStateLocked()
        {
            _entries.Clear();
            _lastLogEntry = null;
            _lastOffset = 0;
            _pendingPartial = string.Empty;
        }

        private void ProcessLineLocked(
            string rawLine,
            string[] secrets,
            List<(LogLineEntry Entry, bool IsUpdate)> emissions)
        {
            if (rawLine.Length > 0 && rawLine[rawLine.Length - 1] == '\r')
            {
                rawLine = rawLine.Substring(0, rawLine.Length - 1);
            }

            if (string.IsNullOrWhiteSpace(rawLine))
            {
                return;
            }

            var line = Redact(rawLine, secrets);
            var match = LogLineRegex.Match(line);

            if (match.Success)
            {
                var timestamp = match.Groups[1].Value;
                var levelToken = match.Groups[2].Value;
                var source = match.Groups[3].Success && !string.IsNullOrWhiteSpace(match.Groups[3].Value)
                    ? match.Groups[3].Value
                    : "bot";
                var message = match.Groups[4].Value;

                var entry = new LogLineEntry
                {
                    TimestampText = timestamp,
                    Level = MapLevel(levelToken),
                    Source = source,
                    Message = message,
                    RawLine = line,
                    StackTraceLines = new List<string>()
                };

                ApplyColors(entry);

                _entries.Add(entry);
                TrimBufferLocked();
                _lastLogEntry = entry;
                emissions.Add((entry, false));
                return;
            }

            var previous = _lastLogEntry;
            if (previous != null)
            {
                previous.StackTraceLines ??= new List<string>();
                previous.StackTraceLines.Add(line);
                previous.RawLine = string.IsNullOrEmpty(previous.RawLine)
                    ? line
                    : previous.RawLine + Environment.NewLine + line;
                emissions.Add((previous, true));
                return;
            }

            var untagged = new LogLineEntry
            {
                TimestampText = string.Empty,
                Level = LogLevel.Info,
                Source = "bot",
                Message = line,
                RawLine = line,
                StackTraceLines = new List<string>()
            };

            ApplyColors(untagged);

            _entries.Add(untagged);
            TrimBufferLocked();
            _lastLogEntry = untagged;
            emissions.Add((untagged, false));
        }

        private void TrimBufferLocked()
        {
            while (_entries.Count > MAX_LINES)
            {
                _entries.RemoveAt(0);
            }
        }

        private void Emit(List<(LogLineEntry Entry, bool IsUpdate)> emissions)
        {
            foreach (var emission in emissions)
            {
                TryRaiseEntryReceived(emission.Entry, emission.IsUpdate);
            }
        }

        private void TryRaiseEntryReceived(LogLineEntry entry, bool isUpdate)
        {
            var handler = EntryReceived;
            if (handler == null)
            {
                return;
            }

            try
            {
                handler(entry, isUpdate);
            }
            catch (Exception)
            {
                // Never let a subscriber break tailing.
            }
        }

        private List<string> ReadInitialTail(int maxLines, out long endOffset)
        {
            endOffset = 0;

            try
            {
                if (!File.Exists(_logPath))
                {
                    return new List<string>();
                }

                using var stream = new FileStream(
                    _logPath,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete);

                var length = stream.Length;
                if (length <= 0)
                {
                    return new List<string>();
                }

                var start = FindTailStart(stream, length, maxLines + 1);
                stream.Position = start;

                var buffer = new byte[length - start];
                ReadFully(stream, buffer, 0, buffer.Length);

                var lastNewline = Array.LastIndexOf(buffer, (byte)'\n');
                if (lastNewline < 0)
                {
                    endOffset = start;
                    return new List<string>();
                }

                endOffset = start + lastNewline + 1;

                var text = Encoding.UTF8.GetString(buffer, 0, lastNewline + 1);
                var lines = SplitLines(text);
                if (lines.Count > maxLines)
                {
                    lines = lines.Skip(lines.Count - maxLines).ToList();
                }

                return lines;
            }
            catch (IOException)
            {
                endOffset = 0;
                return new List<string>();
            }
            catch (UnauthorizedAccessException)
            {
                endOffset = 0;
                return new List<string>();
            }
        }

        private static long FindTailStart(FileStream stream, long length, int neededLines)
        {
            if (length <= 0 || neededLines <= 0)
            {
                return 0;
            }

            var targetNewlines = neededLines + 1;
            var newlineCount = 0;
            long position = length;
            var buffer = new byte[TailChunkBytes];

            while (position > 0)
            {
                var bytesToRead = (int)Math.Min(buffer.Length, position);
                position -= bytesToRead;

                stream.Position = position;
                ReadFully(stream, buffer, 0, bytesToRead);

                for (var i = bytesToRead - 1; i >= 0; i--)
                {
                    if (buffer[i] != (byte)'\n')
                    {
                        continue;
                    }

                    newlineCount++;
                    if (newlineCount >= targetNewlines)
                    {
                        return position + i + 1;
                    }
                }
            }

            return 0;
        }

        private static void ReadFully(Stream stream, byte[] buffer, int offset, int count)
        {
            var total = 0;
            while (total < count)
            {
                var read = stream.Read(buffer, offset + total, count - total);
                if (read <= 0)
                {
                    break;
                }

                total += read;
            }
        }

        private static List<string> SplitLines(string text)
        {
            var lines = new List<string>();
            if (string.IsNullOrEmpty(text))
            {
                return lines;
            }

            var start = 0;
            for (var i = 0; i < text.Length; i++)
            {
                if (text[i] != '\n')
                {
                    continue;
                }

                var end = i;
                if (end > start && text[end - 1] == '\r')
                {
                    end--;
                }

                lines.Add(text.Substring(start, end - start));
                start = i + 1;
            }

            if (start < text.Length)
            {
                var end = text.Length;
                if (end > start && text[end - 1] == '\r')
                {
                    end--;
                }

                lines.Add(text.Substring(start, end - start));
            }

            return lines;
        }

        private string[] GetSecrets()
        {
            if (_secretProvider == null)
            {
                return Array.Empty<string>();
            }

            try
            {
                var secrets = _secretProvider();
                if (secrets == null || secrets.Count == 0)
                {
                    return Array.Empty<string>();
                }

                return secrets
                    .Where(secret => !string.IsNullOrEmpty(secret) && secret.Length >= MinSecretLength)
                    .Distinct(StringComparer.Ordinal)
                    .OrderByDescending(secret => secret.Length)
                    .ToArray();
            }
            catch (Exception)
            {
                return Array.Empty<string>();
            }
        }

        private static string Redact(string text, string[] secrets)
        {
            if (string.IsNullOrEmpty(text) || secrets.Length == 0)
            {
                return text;
            }

            var result = text;
            foreach (var secret in secrets)
            {
                if (secret.Length < MinSecretLength)
                {
                    continue;
                }

                result = result.Replace(secret, RedactedText, StringComparison.Ordinal);
            }

            return result;
        }

        private static LogLevel MapLevel(string token)
        {
            switch (token.ToUpperInvariant())
            {
                case "INFO":
                    return LogLevel.Info;
                case "SUCCESS":
                    return LogLevel.Success;
                case "WARN":
                case "WARNING":
                    return LogLevel.Warn;
                case "ERROR":
                case "FATAL":
                    return LogLevel.Error;
                case "ZENBOT":
                    return LogLevel.Bot;
                case "DEBUG":
                    return LogLevel.Debug;
                case "TRACE":
                    return LogLevel.Trace;
                default:
                    return LogLevel.Info;
            }
        }

        private static void ApplyColors(LogLineEntry entry)
        {
            switch (entry.Level)
            {
                case LogLevel.Error:
                    entry.LevelBarColorHex = "#F87171";
                    entry.RowBackgroundHex = "#2A1219";
                    break;
                case LogLevel.Warn:
                    entry.LevelBarColorHex = "#FBBF24";
                    entry.RowBackgroundHex = "Transparent";
                    break;
                case LogLevel.Success:
                    entry.LevelBarColorHex = "#34D399";
                    entry.RowBackgroundHex = "Transparent";
                    break;
                case LogLevel.Bot:
                    entry.LevelBarColorHex = "#818CF8";
                    entry.RowBackgroundHex = "Transparent";
                    break;
                case LogLevel.Info:
                    entry.LevelBarColorHex = "#38BDF8";
                    entry.RowBackgroundHex = "Transparent";
                    break;
                case LogLevel.Debug:
                case LogLevel.Trace:
                default:
                    entry.LevelBarColorHex = "#64748B";
                    entry.RowBackgroundHex = "Transparent";
                    break;
            }
        }

        public void Dispose()
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            Stop();
            GC.SuppressFinalize(this);
        }
    }
}
