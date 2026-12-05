using System.IO;
using System.Text;
using System.Text.Json;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

/// <summary>
/// Read-only diagnostic snapshot used for shadow-environment verification. It
/// never calls a mutating script, so it is safe to run against a test root.
/// </summary>
public static class SnapshotWriter
{
    public static async Task WriteAsync(
        string root,
        GatewaySettings settings,
        string outputPath,
        CancellationToken cancellationToken)
    {
        var reader = new StateReader(root);
        var state = reader.Read();
        var catalog = reader.ReadCatalog(GatewayCatalog.Empty);
        var probe = new StatusProbe(settings);
        var ports = await probe.ProbePortsAsync(cancellationToken).ConfigureAwait(false);
        var network = probe.ProbeNetwork();
        var http = await probe.ProbeGatewayAsync(cancellationToken).ConfigureAwait(false);

        var payload = new
        {
            root,
            elevated = Elevation.IsElevated(),
            collectedAt = DateTimeOffset.Now,
            service = new
            {
                phase = state.Phase,
                supervisorPid = state.SupervisorPid,
                corePid = state.CorePid,
                gatewayPid = state.GatewayPid,
                updatedAt = state.ServiceUpdatedAt,
            },
            ports = new
            {
                publicOpen = ports.PublicOpen,
                mixedOpen = ports.MixedOpen,
                controllerOpen = ports.ControllerOpen,
            },
            network = new
            {
                tunUp = network.TunUp,
                otherTun = network.OtherTun,
            },
            http = new
            {
                reachable = http.Reachable,
                mode = http.Mode,
            },
            mode = new
            {
                proxy = state.ProxyMode,
                foreign = state.ModeForeign,
                region = state.ModeRegion,
                nodeName = state.ModeNodeName,
                nodeTag = state.ModeNodeTag,
                directDomains = state.ModeDirectDomains,
                foreignDomains = state.ModeForeignDomains,
                domesticConfigured = state.ModeDomesticConfigured,
            },
            node = new
            {
                name = state.SelectionName,
                tag = state.SelectionTag,
                region = state.SelectionRegion,
                health = state.HealthStatus,
                delayMs = state.HealthDelayMs,
                throughputKbps = state.HealthThroughputKbps,
                reasons = state.HealthReasons,
                selectionMode = state.NodeSelectionMode,
                selectionScope = state.NodeSelectionScope,
                selectionNode = state.NodeSelectionNode,
            },
            subscription = new
            {
                count = state.SubscriptionCount,
                updatedAt = state.SubscriptionUpdatedAt,
                ok = state.SubscriptionOk,
                activeRegion = state.SubscriptionActiveRegion,
                usedBytes = state.SubscriptionUsedBytes,
                totalBytes = state.SubscriptionTotalBytes,
                urlConfigured = state.SubscriptionUrlConfigured,
            },
            catalog = new
            {
                nodes = catalog.Nodes.Count,
                regions = catalog.Regions.Count,
            },
            lastRestart = new
            {
                ok = state.LastRestartOk,
                phase = state.LastRestartPhase,
                error = state.LastRestartError,
                finishedAt = state.LastRestartFinishedAt,
            },
        };

        var json = JsonSerializer.Serialize(payload, new JsonSerializerOptions
        {
            WriteIndented = true,
        });

        var fullPath = Path.GetFullPath(outputPath);
        var directory = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(directory))
        {
            Directory.CreateDirectory(directory);
        }

        await File.WriteAllTextAsync(
            fullPath,
            json + Environment.NewLine,
            new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            cancellationToken).ConfigureAwait(false);
    }
}
