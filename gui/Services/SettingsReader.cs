using System.IO;
using System.Text;
using System.Text.Json;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

public static class SettingsReader
{
    public static GatewaySettings Load(string root, Action<string>? warn = null)
    {
        var merged = new Dictionary<string, JsonElement>(StringComparer.Ordinal);

        var publicPath = Path.Combine(root, "config", "settings.json");
        using (var publicDocument = ReadDocument(publicPath))
        {
            foreach (var property in publicDocument.RootElement.EnumerateObject())
            {
                merged[property.Name] = property.Value.Clone();
            }
        }

        var localPath = Path.Combine(root, "config", "settings.local.json");
        if (File.Exists(localPath))
        {
            try
            {
                using var localDocument = ReadDocument(localPath);
                foreach (var property in localDocument.RootElement.EnumerateObject())
                {
                    merged[property.Name] = property.Value.Clone();
                }
            }
            catch (Exception ex) when (ex is JsonException or IOException or InvalidOperationException)
            {
                warn?.Invoke($"settings.local.json 无法解析，已忽略本地覆盖：{ex.Message}");
            }
        }

        return new GatewaySettings
        {
            PublicPort = ReadInt(merged, "PublicPort", 8799),
            MixedPort = ReadInt(merged, "MixedPort", 12550),
            ControllerPort = ReadInt(merged, "ControllerPort", 12540),
            TunName = ReadString(merged, "TunName", "tun"),
            DirectDomains = ReadStringList(merged, "DirectDomains"),
            ForeignDomains = ReadStringList(merged, "ForeignDomains"),
        };
    }

    private static JsonDocument ReadDocument(string path)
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

    private static int ReadInt(
        IReadOnlyDictionary<string, JsonElement> values,
        string name,
        int fallback)
    {
        return values.TryGetValue(name, out var element)
            && element.ValueKind == JsonValueKind.Number
            && element.TryGetInt32(out var value)
                ? value
                : fallback;
    }

    private static string ReadString(
        IReadOnlyDictionary<string, JsonElement> values,
        string name,
        string fallback)
    {
        if (values.TryGetValue(name, out var element)
            && element.ValueKind == JsonValueKind.String)
        {
            var value = element.GetString();
            if (!string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }

        return fallback;
    }

    private static IReadOnlyList<string> ReadStringList(
        IReadOnlyDictionary<string, JsonElement> values,
        string name)
    {
        if (!values.TryGetValue(name, out var element)
            || element.ValueKind != JsonValueKind.Array)
        {
            return Array.Empty<string>();
        }

        var result = new List<string>();
        foreach (var item in element.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var value = item.GetString();
            if (!string.IsNullOrWhiteSpace(value))
            {
                result.Add(value.Trim());
            }
        }

        return result;
    }
}
