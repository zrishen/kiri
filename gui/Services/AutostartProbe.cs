using System.Text.Json;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

public static class AutostartProbe
{
    public const string Command = """
        $task = Get-ScheduledTask -TaskName 'UnifiedSingBox' -ErrorAction SilentlyContinue
        if (-not $task) {
            @{ exists = $false } | ConvertTo-Json -Compress
        } else {
            @{ exists = $true; enabled = [bool]$task.Settings.Enabled; state = [string]$task.State } | ConvertTo-Json -Compress
        }
        """;

    public static AutostartState Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return AutostartState.Unknown;
        }

        try
        {
            using var document = JsonDocument.Parse(json.Trim());
            var root = document.RootElement;
            if (!root.TryGetProperty("exists", out var exists)
                || exists.ValueKind != JsonValueKind.True)
            {
                return new AutostartState(true, false, false, null);
            }

            var enabled = root.TryGetProperty("enabled", out var enabledElement)
                && enabledElement.ValueKind == JsonValueKind.True;
            var state = root.TryGetProperty("state", out var stateElement)
                && stateElement.ValueKind == JsonValueKind.String
                    ? stateElement.GetString()
                    : null;

            return new AutostartState(true, true, enabled, state);
        }
        catch (JsonException)
        {
            return AutostartState.Unknown;
        }
    }
}
