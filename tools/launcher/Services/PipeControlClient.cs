using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using ZenLauncher.Models;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>Line-delimited JSON client for the ZenBot local control pipes.</summary>
    public class PipeControlClient
    {
        public const string BotPipeName = "zenbot-control";
        public const string BridgePipeName = "zenbot-bridge";
        public const int DefaultTimeoutMs = 800;

        private const int MaxResponseBytes = 64 * 1024;

        private static readonly JsonSerializerOptions JsonOptions = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true
        };

        public Task<PipeStatusResponse?> PingAsync(string pipeName = BotPipeName, CancellationToken ct = default, int timeoutMs = DefaultTimeoutMs)
            => SendAsync(pipeName, "ping", ct, timeoutMs);

        public Task<PipeStatusResponse?> GetStatusAsync(string pipeName = BotPipeName, CancellationToken ct = default, int timeoutMs = DefaultTimeoutMs)
            => SendAsync(pipeName, "status", ct, timeoutMs);

        public Task<PipeStatusResponse?> StopAsync(string pipeName = BotPipeName, CancellationToken ct = default, int timeoutMs = DefaultTimeoutMs)
            => SendAsync(pipeName, "stop", ct, timeoutMs);

        public Task<PipeStatusResponse?> WakeAsync(string pipeName = BotPipeName, CancellationToken ct = default, int timeoutMs = DefaultTimeoutMs)
            => SendAsync(pipeName, "wake", ct, timeoutMs);

        /// <summary>Returns null on timeout, error or no listener. Cancellation by the caller still throws.</summary>
        private static async Task<PipeStatusResponse?> SendAsync(string pipeName, string command, CancellationToken ct, int timeoutMs)
        {
            ct.ThrowIfCancellationRequested();

            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(timeoutMs > 0 ? timeoutMs : DefaultTimeoutMs);

            try
            {
                using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
                await pipe.ConnectAsync(timeout.Token).ConfigureAwait(false);

                var request = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { cmd = command }, JsonOptions) + "\n");
                await pipe.WriteAsync(request.AsMemory(), timeout.Token).ConfigureAwait(false);
                await pipe.FlushAsync(timeout.Token).ConfigureAwait(false);

                var line = await ReadLineAsync(pipe, timeout.Token).ConfigureAwait(false);
                return string.IsNullOrWhiteSpace(line)
                    ? null
                    : JsonSerializer.Deserialize<PipeStatusResponse>(line, JsonOptions);
            }
            catch (OperationCanceledException)
            {
                ct.ThrowIfCancellationRequested();
                return null;
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is JsonException
                || ex is TimeoutException || ex is InvalidOperationException)
            {
                return null;
            }
        }

        private static async Task<string> ReadLineAsync(Stream stream, CancellationToken ct)
        {
            using var received = new MemoryStream();
            var buffer = new byte[4096];

            while (received.Length < MaxResponseBytes)
            {
                var read = await stream.ReadAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
                if (read == 0)
                {
                    break;
                }

                var newline = Array.IndexOf(buffer, (byte)'\n', 0, read);
                received.Write(buffer, 0, newline >= 0 ? newline : read);
                if (newline >= 0)
                {
                    break;
                }
            }

            return Encoding.UTF8.GetString(received.ToArray()).Trim();
        }
    }
}
