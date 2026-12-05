namespace LocalGateway.Gui.Models;

/// <summary>
/// The subset of config/settings.json (merged with settings.local.json) that
/// the console needs. Nothing here is secret.
/// </summary>
public sealed class GatewaySettings
{
    public int PublicPort { get; init; } = 8799;

    public int MixedPort { get; init; } = 12550;

    public int ControllerPort { get; init; } = 12540;

    public string TunName { get; init; } = "tun";

    public IReadOnlyList<string> DirectDomains { get; init; } = Array.Empty<string>();

    public IReadOnlyList<string> ForeignDomains { get; init; } = Array.Empty<string>();
}
