using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using LocalGateway.Gui.Models;

namespace LocalGateway.Gui.Services;

public enum NodeDelayResultKind
{
    Ok,
    Timeout,
    Error,
    Unavailable,
}

public sealed record NodeDelayResult(NodeDelayResultKind Kind, int? DelayMs, string? Detail);

/// <summary>
/// Read-only node latency probe through the sing-box controller's delay
/// endpoint. The probe does not switch the active node. The controller secret
/// is read from state/controller-secret.txt and never logged or displayed.
/// </summary>
public sealed class ControllerClient
{
    private const string ProbeUrl = "https://www.gstatic.com/generate_204";
    private const int ProbeTimeoutMs = 5000;

    private readonly HttpClient _http;
    private readonly int _port;
    private readonly string _secretPath;

    public ControllerClient(string root, GatewaySettings settings)
    {
        _port = settings.ControllerPort;
        _secretPath = Path.Combine(root, "state", "controller-secret.txt");
        _http = new HttpClient(new HttpClientHandler { UseProxy = false })
        {
            Timeout = TimeSpan.FromSeconds(8),
        };
    }

    public async Task<NodeDelayResult> TestNodeDelayAsync(string tag, CancellationToken cancellationToken)
    {
        string secret;
        try
        {
            secret = (await File.ReadAllTextAsync(_secretPath, cancellationToken).ConfigureAwait(false)).Trim();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new NodeDelayResult(NodeDelayResultKind.Unavailable, null, "无法读取 controller secret");
        }

        if (secret.Length == 0)
        {
            return new NodeDelayResult(NodeDelayResultKind.Unavailable, null, "controller secret 为空");
        }

        var url = $"http://127.0.0.1:{_port}/proxies/{Uri.EscapeDataString(tag)}/delay"
            + $"?url={Uri.EscapeDataString(ProbeUrl)}&timeout={ProbeTimeoutMs}";

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", secret);

        try
        {
            using var response = await _http
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken)
                .ConfigureAwait(false);

            if (response.StatusCode == HttpStatusCode.OK)
            {
                await using var stream = await response.Content
                    .ReadAsStreamAsync(cancellationToken)
                    .ConfigureAwait(false);
                using var document = await JsonDocument
                    .ParseAsync(stream, cancellationToken: cancellationToken)
                    .ConfigureAwait(false);

                if (document.RootElement.TryGetProperty("delay", out var delayElement)
                    && delayElement.TryGetInt32(out var delay))
                {
                    return new NodeDelayResult(NodeDelayResultKind.Ok, delay, null);
                }

                return new NodeDelayResult(NodeDelayResultKind.Error, null, "响应缺少 delay");
            }

            if ((int)response.StatusCode == 504)
            {
                return new NodeDelayResult(NodeDelayResultKind.Timeout, null, "节点超时");
            }

            return new NodeDelayResult(
                NodeDelayResultKind.Error,
                null,
                $"控制器返回 HTTP {(int)response.StatusCode}");
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return new NodeDelayResult(NodeDelayResultKind.Timeout, null, "请求超时");
        }
        catch (HttpRequestException)
        {
            return new NodeDelayResult(NodeDelayResultKind.Error, null, "控制器不可达");
        }
        catch (JsonException)
        {
            return new NodeDelayResult(NodeDelayResultKind.Error, null, "响应解析失败");
        }
    }
}
