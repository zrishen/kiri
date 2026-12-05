using System.IO;
using System.Text;
using System.Text.Json;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

/// <summary>
/// Reads the JSON snapshots produced by the PowerShell control scripts. All
/// reads are tolerant: a missing or half-written file yields null fields
/// instead of an exception.
/// </summary>
public sealed class StateReader
{
    private readonly string _root;

    public StateReader(string root)
    {
        _root = root;
    }

    public GatewayState Read()
    {
        var stateDirectory = Path.Combine(_root, "state");
        var state = new GatewayState();

        using (var document = TryReadJson(Path.Combine(stateDirectory, "status.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.Phase = GetString(root, "Phase");
                state.SupervisorPid = GetInt(root, "SupervisorPid");
                state.CorePid = GetInt(root, "CorePid");
                state.GatewayPid = GetInt(root, "GatewayPid");
                state.ServiceUpdatedAt = GetString(root, "UpdatedAt");
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "mode.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.ProxyMode = GetString(root, "mode");
                state.ModeRegion = GetString(root, "region");
                state.ModeNodeName = GetString(root, "node_name");
                state.ModeNodeTag = GetString(root, "node");
                state.ModeForeign = GetString(root, "foreign");
                state.ModeDirectDomains = GetInt(root, "direct_domains");
                state.ModeForeignDomains = GetInt(root, "foreign_domains");
                state.ModeDomesticConfigured = GetBool(root, "domestic_configured");
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "sakura-selection.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.SelectionName = GetString(root, "name");
                state.SelectionTag = GetString(root, "active_tag") ?? GetString(root, "tag");
                state.SelectionRegion = GetString(root, "region");
                state.SelectionGroup = GetString(root, "group");
                state.SelectionOk = GetBool(root, "ok");
                state.SelectionTestedAt = GetString(root, "tested_at");
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "sakura-health.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.HealthStatus = GetString(root, "last_outcome", "health")
                    ?? GetString(root, "last_health", "health");
                state.HealthDelayMs = GetInt(root, "last_outcome", "delay")
                    ?? GetInt(root, "last_health", "elapsed_ms");
                state.HealthThroughputKbps = GetDouble(root, "last_outcome", "effective_throughput_kbps")
                    ?? GetDouble(root, "last_outcome", "throughput_kbps")
                    ?? GetDouble(root, "last_health", "throughput_kbps");
                state.HealthReasons = JoinStrings(root, "last_outcome", "health_reasons")
                    ?? JoinStrings(root, "last_health", "health_reasons");
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "sakura-subscription.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.SubscriptionName = GetString(root, "name");
                state.SubscriptionCount = GetInt(root, "count");
                state.SubscriptionUpdatedAt = GetString(root, "updated_at");
                state.SubscriptionOk = GetBool(root, "ok");
                state.SubscriptionActiveRegion = GetString(root, "active_region");
                state.SubscriptionUsedBytes = GetLong(root, "traffic", "used");
                state.SubscriptionTotalBytes = GetLong(root, "traffic", "total");
                if (state.SubscriptionUsedBytes is null)
                {
                    var upload = GetLong(root, "traffic", "upload");
                    var download = GetLong(root, "traffic", "download");
                    if (upload is not null || download is not null)
                    {
                        state.SubscriptionUsedBytes = (upload ?? 0) + (download ?? 0);
                    }
                }
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "node-selection.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.NodeSelectionMode = GetString(root, "mode");
                state.NodeSelectionScope = GetString(root, "scope");
                state.NodeSelectionNode = GetString(root, "node");
            }
        }

        using (var document = TryReadJson(Path.Combine(stateDirectory, "service-restart.json")))
        {
            if (document is not null)
            {
                var root = document.RootElement;
                state.LastRestartOk = GetBool(root, "Ok");
                state.LastRestartPhase = GetString(root, "Phase");
                state.LastRestartError = GetString(root, "Error");
                state.LastRestartFinishedAt = GetString(root, "FinishedAt");
            }
        }

        state.SubscriptionUrlConfigured = IsSubscriptionUrlConfigured();

        return state;
    }

    private bool IsSubscriptionUrlConfigured()
    {
        using (var local = TryReadJson(Path.Combine(_root, "config", "settings.local.json")))
        {
            if (local is not null
                && local.RootElement.ValueKind == JsonValueKind.Object
                && local.RootElement.TryGetProperty("SubscriptionUrl", out var value))
            {
                return IsNonEmptyString(value);
            }
        }

        using var defaults = TryReadJson(Path.Combine(_root, "config", "settings.json"));
        return defaults is not null
            && defaults.RootElement.ValueKind == JsonValueKind.Object
            && defaults.RootElement.TryGetProperty("SubscriptionUrl", out var fallback)
            && IsNonEmptyString(fallback);
    }

    private static bool IsNonEmptyString(JsonElement value)
    {
        return value.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(value.GetString());
    }

    public GatewayCatalog ReadCatalog(GatewayCatalog current)
    {
        var path = Path.Combine(_root, "state", "sakura-outbounds.json");
        if (!File.Exists(path))
        {
            return GatewayCatalog.Empty;
        }

        DateTime writeTime;
        try
        {
            writeTime = File.GetLastWriteTimeUtc(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return current;
        }

        if (current.SourceWriteTimeUtc == writeTime)
        {
            return current;
        }

        try
        {
            using var document = TryReadJson(path);
            if (document is null)
            {
                return current;
            }

            var names = ReadNames(document.RootElement);
            var nodes = new List<NodeOption>();
            var regions = new List<RegionOption>();
            var seenTags = new HashSet<string>(StringComparer.Ordinal);

            if (document.RootElement.TryGetProperty("region_groups", out var groups)
                && groups.ValueKind == JsonValueKind.Object)
            {
                foreach (var group in groups.EnumerateObject())
                {
                    if (group.Value.ValueKind != JsonValueKind.Object)
                    {
                        continue;
                    }

                    var code = GetString(group.Value, "code") ?? string.Empty;
                    var groupTag = GetString(group.Value, "group") ?? string.Empty;
                    var count = GetInt(group.Value, "count") ?? 0;
                    regions.Add(new RegionOption(group.Name, code, groupTag, count));

                    if (!group.Value.TryGetProperty("nodes", out var nodeElements)
                        || nodeElements.ValueKind != JsonValueKind.Array)
                    {
                        continue;
                    }

                    foreach (var nodeElement in nodeElements.EnumerateArray())
                    {
                        if (nodeElement.ValueKind != JsonValueKind.String)
                        {
                            continue;
                        }

                        var tag = nodeElement.GetString();
                        if (string.IsNullOrWhiteSpace(tag) || !seenTags.Add(tag))
                        {
                            continue;
                        }

                        var displayName = names.TryGetValue(tag, out var pretty) ? pretty : tag;
                        nodes.Add(new NodeOption(tag, displayName, group.Name, groupTag));
                    }
                }
            }

            nodes.Sort(static (left, right) =>
            {
                var region = StringComparer.CurrentCulture.Compare(left.Region, right.Region);
                return region != 0
                    ? region
                    : StringComparer.CurrentCulture.Compare(left.Name, right.Name);
            });
            regions.Sort(static (left, right) =>
                StringComparer.CurrentCulture.Compare(left.Region, right.Region));

            return new GatewayCatalog(nodes, regions, writeTime);
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            return current;
        }
    }

    private static Dictionary<string, string> ReadNames(JsonElement root)
    {
        var names = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!root.TryGetProperty("names", out var namesElement)
            || namesElement.ValueKind != JsonValueKind.Object)
        {
            return names;
        }

        foreach (var property in namesElement.EnumerateObject())
        {
            if (property.Value.ValueKind == JsonValueKind.String)
            {
                names[property.Name] = property.Value.GetString() ?? property.Name;
            }
            else if (property.Value.ValueKind == JsonValueKind.Object
                && property.Value.TryGetProperty("name", out var nameElement)
                && nameElement.ValueKind == JsonValueKind.String)
            {
                names[property.Name] = nameElement.GetString() ?? property.Name;
            }
        }

        return names;
    }

    private static JsonDocument? TryReadJson(string path)
    {
        if (!File.Exists(path))
        {
            return null;
        }

        try
        {
            using var stream = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(
                stream,
                Encoding.UTF8,
                detectEncodingFromByteOrderMarks: true);
            return JsonDocument.Parse(reader.ReadToEnd());
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static bool TryGet(JsonElement root, out JsonElement value, params string[] path)
    {
        var current = root;
        foreach (var name in path)
        {
            if (current.ValueKind != JsonValueKind.Object
                || !current.TryGetProperty(name, out var next))
            {
                value = default;
                return false;
            }

            current = next;
        }

        value = current;
        return true;
    }

    private static string? GetString(JsonElement root, params string[] path)
    {
        return TryGet(root, out var value, path) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;
    }

    private static int? GetInt(JsonElement root, params string[] path)
    {
        return TryGet(root, out var value, path)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt32(out var number)
                ? number
                : null;
    }

    private static double? GetDouble(JsonElement root, params string[] path)
    {
        return TryGet(root, out var value, path)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetDouble(out var number)
                ? number
                : null;
    }

    private static long? GetLong(JsonElement root, params string[] path)
    {
        return TryGet(root, out var value, path)
            && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt64(out var number)
                ? number
                : null;
    }

    private static bool? GetBool(JsonElement root, params string[] path)
    {
        if (!TryGet(root, out var value, path))
        {
            return null;
        }

        return value.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null,
        };
    }

    private static string? JoinStrings(JsonElement root, params string[] path)
    {
        if (!TryGet(root, out var value, path) || value.ValueKind != JsonValueKind.Array)
        {
            return null;
        }

        var parts = value.EnumerateArray()
            .Where(element => element.ValueKind == JsonValueKind.String)
            .Select(element => element.GetString())
            .Where(text => !string.IsNullOrWhiteSpace(text))
            .ToArray();

        return parts.Length == 0 ? null : string.Join("、", parts);
    }
}
