using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

public sealed class StatusProbe
{
    private static readonly Regex OtherTunPattern = new(
        @"(?i)sing-tun|Meta Tunnel|Mihomo|Clash",
        RegexOptions.Compiled);

    private readonly HttpClient _http;
    private readonly GatewaySettings _settings;

    public StatusProbe(GatewaySettings settings)
    {
        _settings = settings;
        _http = new HttpClient(new HttpClientHandler { UseProxy = false })
        {
            Timeout = TimeSpan.FromSeconds(3),
        };
    }

    public async Task<PortState> ProbePortsAsync(CancellationToken cancellationToken)
    {
        var publicTask = IsPortOpenAsync(_settings.PublicPort, cancellationToken);
        var mixedTask = IsPortOpenAsync(_settings.MixedPort, cancellationToken);
        var controllerTask = IsPortOpenAsync(_settings.ControllerPort, cancellationToken);
        await Task.WhenAll(publicTask, mixedTask, controllerTask).ConfigureAwait(false);

        return new PortState(
            publicTask.Result,
            mixedTask.Result,
            controllerTask.Result);
    }

    public NetworkState ProbeNetwork()
    {
        var tunUp = false;
        string? otherTun = null;

        try
        {
            foreach (var adapter in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (adapter.OperationalStatus != OperationalStatus.Up)
                {
                    continue;
                }

                if (string.Equals(adapter.Name, _settings.TunName, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(adapter.Description, _settings.TunName, StringComparison.OrdinalIgnoreCase))
                {
                    tunUp = true;
                    continue;
                }

                var identity = adapter.Name + " " + adapter.Description;
                if (OtherTunPattern.IsMatch(identity)
                    || string.Equals(adapter.Name, "tun0", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(adapter.Name, "Meta", StringComparison.OrdinalIgnoreCase))
                {
                    otherTun = otherTun is null ? adapter.Name : otherTun + "、" + adapter.Name;
                }
            }
        }
        catch (NetworkInformationException)
        {
            // Adapter enumeration is best effort; the rest of the snapshot is
            // still useful.
        }

        return new NetworkState(tunUp, otherTun);
    }

    public async Task<HttpState> ProbeGatewayAsync(CancellationToken cancellationToken)
    {
        try
        {
            using var response = await _http
                .GetAsync($"http://127.0.0.1:{_settings.PublicPort}/__status", cancellationToken)
                .ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                return new HttpState(false, null);
            }

            await using var stream = await response.Content
                .ReadAsStreamAsync(cancellationToken)
                .ConfigureAwait(false);
            using var document = await JsonDocument
                .ParseAsync(stream, cancellationToken: cancellationToken)
                .ConfigureAwait(false);

            var root = document.RootElement;
            var mode = root.TryGetProperty("mode", out var modeElement)
                && modeElement.ValueKind == JsonValueKind.String
                    ? modeElement.GetString()
                    : null;

            return new HttpState(true, mode);
        }
        catch (Exception ex) when (ex is HttpRequestException
            or TaskCanceledException
            or JsonException
            or IOException)
        {
            return new HttpState(false, null);
        }
    }

    private static async Task<bool> IsPortOpenAsync(int port, CancellationToken cancellationToken)
    {
        try
        {
            using var client = new TcpClient();
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(1));
            await client.ConnectAsync(IPAddress.Loopback, port, timeout.Token).ConfigureAwait(false);
            return client.Connected;
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException)
        {
            return false;
        }
    }
}
