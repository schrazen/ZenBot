using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ZenLauncher.Models;

#nullable enable

namespace ZenLauncher.Services
{
    /// <summary>
    /// Reads and writes zen.env / security.env and data/bot_profile.json.
    /// Secret values must never be logged or placed in messages or exceptions.
    /// </summary>
    public class EnvConfigService
    {
        public const string ZenEnvFileName = "zen.env";
        public const string SecurityEnvFileName = "security.env";

        private const string OverriddenNote = "Overridden by security.env";
        private const string OverridesNote = "Overrides zen.env";

        private static readonly string[] SecretMarkers =
            { "token", "secret", "key", "password", "ping_url", "webhook", "authorization" };

        private static readonly string[] OwnerIdKeys = { "VAULT_OWNER_DISCORD_ID", "OWNER_ID", "DISCORD_OWNER_ID" };
        private static readonly string[] OwnerUsernameKeys = { "VAULT_OWNER_DISCORD_USERNAME", "OWNER_USERNAME", "DISCORD_OWNER_USERNAME" };
        private static readonly string[] DefaultVaultDirs = { "Documents", "Downloads", "Desktop" };

        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        // prefix = indentation, optional "export", key and "="; rest = everything after.
        private static readonly Regex AssignmentPattern = new Regex(
            @"\A(?<prefix>\s*(?:export\s+)?(?<key>[A-Za-z_][A-Za-z0-9_.\-]*)\s*=[ \t]*)(?<rest>.*)\z",
            RegexOptions.Singleline | RegexOptions.CultureInvariant);

        public static bool IsSecretKey(string key)
            => SecretMarkers.Any(marker => key.Contains(marker, StringComparison.OrdinalIgnoreCase));

        /// <summary>Returns an empty list when the file does not exist.</summary>
        public List<EnvLineItem> LoadEnvFile(string path)
            => File.Exists(path) ? Parse(File.ReadAllText(path)) : new List<EnvLineItem>();

        public List<EnvLineItem> Parse(string content)
        {
            var items = new List<EnvLineItem>();
            if (string.IsNullOrEmpty(content))
            {
                return items;
            }

            var lines = content.Replace("\r\n", "\n").Split('\n').ToList();
            if (lines[^1].Length == 0)
            {
                lines.RemoveAt(lines.Count - 1);
            }

            for (var i = 0; i < lines.Count; i++)
            {
                var item = new EnvLineItem { LineIndex = i, RawLine = lines[i] };
                var match = AssignmentPattern.Match(lines[i]);

                if (lines[i].TrimStart().StartsWith('#') || !match.Success)
                {
                    item.IsCommentOrBlank = true;
                    items.Add(item);
                    continue;
                }

                // A quoted value may continue over several lines.
                var rest = match.Groups["rest"].Value;
                if (rest.Length > 0 && IsQuote(rest[0]) && rest.IndexOf(rest[0], 1) < 0)
                {
                    var quote = rest[0];
                    var end = lines.FindIndex(i + 1, line => line.IndexOf(quote) >= 0);
                    if (end >= 0)
                    {
                        item.RawLine = string.Join("\n", lines.GetRange(i, end - i + 1));
                        match = AssignmentPattern.Match(item.RawLine);
                        i = end;
                    }
                }

                item.Key = match.Groups["key"].Value;
                item.Value = SplitValue(match.Groups["rest"].Value).Value;
                item.IsSecret = IsSecretKey(item.Key);
                items.Add(item);
            }

            return items;
        }

        public void DetectOverrides(IList<EnvLineItem> zenItems, IList<EnvLineItem> securityItems)
        {
            var zenKeys = KeysOf(zenItems);
            var securityKeys = KeysOf(securityItems);

            Mark(zenItems, securityKeys, OverriddenNote);
            Mark(securityItems, zenKeys, OverridesNote);

            static HashSet<string> KeysOf(IEnumerable<EnvLineItem> items)
                => new HashSet<string>(items.Where(IsAssignment).Select(i => i.Key), StringComparer.Ordinal);

            static void Mark(IEnumerable<EnvLineItem> items, HashSet<string> otherKeys, string note)
            {
                foreach (var item in items)
                {
                    var duplicated = IsAssignment(item) && otherKeys.Contains(item.Key);
                    item.HasOverride = duplicated;
                    item.OverrideNote = duplicated ? note : null;
                }
            }
        }

        public void SaveEnvFile(string path, IEnumerable<EnvLineItem> items)
        {
            var newline = Environment.NewLine;
            var trailingNewline = true;
            var exists = File.Exists(path);

            if (exists)
            {
                var existing = File.ReadAllText(path);
                if (existing.Length > 0)
                {
                    newline = existing.Contains("\r\n") ? "\r\n" : "\n";
                    trailingNewline = existing.EndsWith('\n');
                }
            }

            // Render everything first so a bad value fails before anything is touched.
            var content = string.Join(newline, items.Select(item => Render(item).Replace("\n", newline)));
            if (trailingNewline && content.Length > 0)
            {
                content += newline;
            }

            if (exists)
            {
                Backup(path);
            }

            File.WriteAllText(path, content, Utf8NoBom);
        }

        public VaultLockSummary BuildVaultLockSummary(IEnumerable<EnvLineItem> zenItems, IEnumerable<EnvLineItem> securityItems)
        {
            var values = Merge(zenItems, securityItems);
            var ownerId = FirstValue(values, OwnerIdKeys);
            var username = FirstValue(values, OwnerUsernameKeys);

            var dmOnlyText = FirstValue(values, "VAULT_REQUIRE_DM_ONLY");
            var dmOnly = !(dmOnlyText.Equals("false", StringComparison.OrdinalIgnoreCase)
                || dmOnlyText == "0"
                || dmOnlyText.Equals("no", StringComparison.OrdinalIgnoreCase));

            var dirs = FirstValue(values, "VAULT_ALLOWED_DIRS")
                .Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            if (dirs.Length == 0)
            {
                dirs = DefaultVaultDirs;
            }

            var missing = dirs.Where(dir => !DirectoryExists(dir)).ToList();

            var summary = new VaultLockSummary
            {
                OwnerIdConfigured = ownerId.Length > 0,
                OwnerUsernameConfigured = username.Length > 0,
                OwnerIdMasked = Mask(ownerId),
                OwnerUsername = username,
                RequireDmOnly = dmOnly,
                AllowedDirsConfigured = dirs.Length,
                AllowedDirsFound = dirs.Length - missing.Count,
                MissingDirs = missing
            };

            summary.SummaryText = string.Format(
                CultureInfo.InvariantCulture,
                "Owner ID {0}, username {1}, DM-only {2}, folders {3}/{4} found",
                summary.OwnerIdConfigured ? "set" : "missing",
                summary.OwnerUsernameConfigured ? "set" : "missing",
                dmOnly ? "on" : "off",
                summary.AllowedDirsFound,
                summary.AllowedDirsConfigured);

            return summary;
        }

        /// <summary>For in-memory redaction only. Never log or display the returned values.</summary>
        public HashSet<string> GetSecretValuesForRedaction(string repoRoot)
        {
            var secrets = new HashSet<string>(StringComparer.Ordinal);

            foreach (var name in new[] { ZenEnvFileName, SecurityEnvFileName })
            {
                foreach (var item in TryLoad(Path.Combine(repoRoot, name)))
                {
                    if (IsAssignment(item) && item.IsSecret && item.Value.Length >= 8)
                    {
                        secrets.Add(item.Value);
                    }
                }
            }

            return secrets;
        }

        public string? GetEffectiveValue(string repoRoot, string key)
        {
            var values = Merge(
                TryLoad(Path.Combine(repoRoot, ZenEnvFileName)),
                TryLoad(Path.Combine(repoRoot, SecurityEnvFileName)));
            return values.TryGetValue(key, out var value) ? value : null;
        }

        public BotProfileData LoadBotProfile(string repoRoot)
        {
            var profile = new BotProfileData();
            try
            {
                var path = ProfilePath(repoRoot);
                if (File.Exists(path) && JsonNode.Parse(File.ReadAllText(path)) is JsonObject json)
                {
                    profile.Activity = ReadString(json, "activity") ?? profile.Activity;
                    profile.ActivityType = ReadString(json, "activityType") ?? profile.ActivityType;
                    profile.Presence = ReadString(json, "presence") ?? profile.Presence;
                    profile.Bio = ReadString(json, "bio") ?? profile.Bio;
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is JsonException)
            {
                // Unreadable profile: fall back to defaults.
            }

            return profile;
        }

        /// <summary>
        /// Writes in place (no temp file and rename) because botProfileService.js ignores rename events.
        /// Unknown keys are kept. Throws if the existing file is not a JSON object.
        /// </summary>
        public void SaveBotProfileInPlace(string repoRoot, BotProfileData profile)
        {
            var path = ProfilePath(repoRoot);
            var json = new JsonObject();

            if (File.Exists(path))
            {
                var existing = File.ReadAllText(path);
                if (!string.IsNullOrWhiteSpace(existing))
                {
                    json = JsonNode.Parse(existing) as JsonObject
                        ?? throw new InvalidDataException("bot_profile.json is not a JSON object.");
                }
            }

            json["activity"] = profile.Activity;
            json["activityType"] = profile.ActivityType;
            json["presence"] = profile.Presence;
            json["bio"] = profile.Bio;

            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllText(path, json.ToJsonString(new JsonSerializerOptions { WriteIndented = true }), Utf8NoBom);
        }

        private static string ProfilePath(string repoRoot) => Path.Combine(repoRoot, "data", "bot_profile.json");

        private static string? ReadString(JsonObject json, string name)
            => json[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

        private static bool IsAssignment(EnvLineItem item) => !item.IsCommentOrBlank && item.Key.Length > 0;

        private static bool IsQuote(char c) => c == '"' || c == '\'' || c == '`';

        /// <summary>Splits the text after "=" the way dotenv reads it.</summary>
        private static (string Value, char Quote, string Suffix) SplitValue(string rest)
        {
            if (rest.Length > 0 && IsQuote(rest[0]))
            {
                var quote = rest[0];
                var close = rest.LastIndexOf(quote);
                if (close > 0)
                {
                    var suffix = rest.Substring(close + 1);
                    if (suffix.Trim().Length == 0 || suffix.TrimStart().StartsWith('#'))
                    {
                        var inner = rest.Substring(1, close - 1);
                        if (quote == '"')
                        {
                            inner = inner.Replace("\\n", "\n").Replace("\\r", "\r");
                        }

                        return (inner, quote, suffix);
                    }
                }
            }

            var hash = rest.IndexOf('#');
            var body = hash >= 0 ? rest.Substring(0, hash) : rest;
            var value = body.TrimEnd();
            return (value.TrimStart(), '\0', rest.Substring(value.Length));
        }

        private static string Render(EnvLineItem item)
        {
            if (!IsAssignment(item))
            {
                return item.RawLine;
            }

            var match = AssignmentPattern.Match(item.RawLine);
            var sameKey = match.Success && match.Groups["key"].Value == item.Key;
            var (oldValue, quote, suffix) = SplitValue(sameKey ? match.Groups["rest"].Value : string.Empty);

            if (sameKey && oldValue == item.Value)
            {
                return item.RawLine;
            }

            var prefix = sameKey ? match.Groups["prefix"].Value : item.Key + "=";
            if (suffix.StartsWith('#'))
            {
                suffix = " " + suffix;
            }

            return prefix + Quote(item.Key, item.Value, quote) + suffix;
        }

        private static string Quote(string key, string value, char preferred)
        {
            var hasNewline = value.Contains('\n') || value.Contains('\r');
            var needsQuotes = hasNewline
                || value.Contains('#')
                || value != value.Trim()
                || (value.Length > 0 && IsQuote(value[0]));

            if (preferred == '\0' && !needsQuotes)
            {
                return value;
            }

            // dotenv only expands \n inside double quotes and has no quote escaping.
            var candidates = hasNewline ? new[] { '"' } : new[] { preferred, '"', '\'', '`' };
            foreach (var quote in candidates)
            {
                if (quote != '\0' && !value.Contains(quote))
                {
                    var body = quote == '"' ? value.Replace("\r", "\\r").Replace("\n", "\\n") : value;
                    return quote + body + quote;
                }
            }

            // Name the key only, never the value.
            throw new InvalidDataException($"The value of {key} cannot be quoted safely in an env file.");
        }

        private static void Backup(string path)
        {
            var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            var backup = $"{path}.{stamp}.bak";

            // Never overwrite an earlier backup made within the same second.
            for (var n = 1; File.Exists(backup); n++)
            {
                backup = $"{path}.{stamp}-{n}.bak";
            }

            File.Copy(path, backup);
        }

        private List<EnvLineItem> TryLoad(string path)
        {
            try
            {
                return LoadEnvFile(path);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return new List<EnvLineItem>();
            }
        }

        private static Dictionary<string, string> Merge(IEnumerable<EnvLineItem> zenItems, IEnumerable<EnvLineItem> securityItems)
        {
            var values = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var item in zenItems.Concat(securityItems).Where(IsAssignment))
            {
                values[item.Key] = item.Value;
            }

            return values;
        }

        private static string FirstValue(Dictionary<string, string> values, params string[] keys)
        {
            foreach (var key in keys)
            {
                if (values.TryGetValue(key, out var value) && !string.IsNullOrWhiteSpace(value))
                {
                    return value.Trim();
                }
            }

            return string.Empty;
        }

        private static string Mask(string value)
        {
            if (value.Length == 0)
            {
                return string.Empty;
            }

            return value.Length <= 4 ? "****" : "****" + value.Substring(value.Length - 4);
        }

        private static bool DirectoryExists(string dir)
        {
            var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var expanded = Environment.ExpandEnvironmentVariables(dir);
            if (expanded == "~" || expanded.StartsWith("~/", StringComparison.Ordinal) || expanded.StartsWith("~\\", StringComparison.Ordinal))
            {
                expanded = expanded.Substring(1).TrimStart('/', '\\');
            }

            return Directory.Exists(Path.Combine(profile, expanded));
        }
    }
}
