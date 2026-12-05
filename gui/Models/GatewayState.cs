namespace LocalGateway.Gui.Models;

/// <summary>
/// State collected from the JSON files under state/. Optional fields stay null
/// when the file is missing or malformed.
/// </summary>
public sealed class GatewayState
{
    public string? Phase { get; set; }

    public int? SupervisorPid { get; set; }

    public int? CorePid { get; set; }

    public int? GatewayPid { get; set; }

    public string? ServiceUpdatedAt { get; set; }

    public string? ProxyMode { get; set; }

    public string? ModeRegion { get; set; }

    public string? ModeNodeName { get; set; }

    public string? ModeNodeTag { get; set; }

    public string? ModeForeign { get; set; }

    public int? ModeDirectDomains { get; set; }

    public int? ModeForeignDomains { get; set; }

    public bool? ModeDomesticConfigured { get; set; }

    public string? SelectionName { get; set; }

    public string? SelectionTag { get; set; }

    public string? SelectionRegion { get; set; }

    public string? SelectionGroup { get; set; }

    public bool? SelectionOk { get; set; }

    public string? SelectionTestedAt { get; set; }

    public string? HealthStatus { get; set; }

    public int? HealthDelayMs { get; set; }

    public double? HealthThroughputKbps { get; set; }

    public string? HealthReasons { get; set; }

    public string? SubscriptionName { get; set; }

    public int? SubscriptionCount { get; set; }

    public string? SubscriptionUpdatedAt { get; set; }

    public bool? SubscriptionOk { get; set; }

    public string? SubscriptionActiveRegion { get; set; }

    public long? SubscriptionUsedBytes { get; set; }

    public long? SubscriptionTotalBytes { get; set; }

    public bool SubscriptionUrlConfigured { get; set; }

    public string? NodeSelectionMode { get; set; }

    public string? NodeSelectionScope { get; set; }

    public string? NodeSelectionNode { get; set; }

    public bool? LastRestartOk { get; set; }

    public string? LastRestartPhase { get; set; }

    public string? LastRestartError { get; set; }

    public string? LastRestartFinishedAt { get; set; }
}

public sealed record PortState(
    bool PublicOpen,
    bool MixedOpen,
    bool ControllerOpen);

public sealed record NetworkState(bool TunUp, string? OtherTun);

public sealed record HttpState(
    bool Reachable,
    string? Mode);

public sealed record AutostartState(bool Known, bool Exists, bool Enabled, string? State)
{
    public static readonly AutostartState Unknown = new(false, false, false, null);
}
