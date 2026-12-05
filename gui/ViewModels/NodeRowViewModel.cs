using LocalGateway.Gui.Models;
using LocalGateway.Gui.Services;

namespace LocalGateway.Gui.ViewModels;

public enum NodeDelayState
{
    Untested,
    Testing,
    Ok,
    Timeout,
    Error,
}

public sealed class NodeRowViewModel : ObservableObject
{
    private string? _delayHint;
    private int? _delayMs;
    private NodeDelayState _delayState;
    private bool _isCurrent;

    public NodeRowViewModel(NodeOption node)
    {
        Node = node;
    }

    public NodeOption Node { get; }

    public string Tag => Node.Tag;

    public string Name => Node.Name;

    public string Region => Node.Region;

    public string Group => Node.Group;

    public bool IsCurrent
    {
        get => _isCurrent;
        set => SetProperty(ref _isCurrent, value);
    }

    public int? DelayMs
    {
        get => _delayMs;
        private set
        {
            if (SetProperty(ref _delayMs, value))
            {
                OnPropertyChanged(nameof(DelayText));
            }
        }
    }

    public NodeDelayState DelayState
    {
        get => _delayState;
        private set
        {
            if (SetProperty(ref _delayState, value))
            {
                OnPropertyChanged(nameof(DelayText));
                OnPropertyChanged(nameof(DelayStateKey));
                OnPropertyChanged(nameof(DelayHint));
            }
        }
    }

    public string DelayStateKey => DelayState.ToString();

    public string? DelayHint
    {
        get => _delayHint;
        private set
        {
            if (SetProperty(ref _delayHint, value))
            {
                OnPropertyChanged(nameof(DelayHint));
            }
        }
    }

    public string DelayText => DelayState switch
    {
        NodeDelayState.Testing => "测试中…",
        NodeDelayState.Ok when DelayMs is int delay => $"{delay} ms",
        NodeDelayState.Timeout => "超时",
        NodeDelayState.Error => "失败",
        _ => "—",
    };

    public void BeginTest()
    {
        DelayHint = null;
        DelayState = NodeDelayState.Testing;
    }

    public void ApplyResult(NodeDelayResult result)
    {
        DelayMs = result.DelayMs;
        DelayState = result.Kind switch
        {
            NodeDelayResultKind.Ok => NodeDelayState.Ok,
            NodeDelayResultKind.Timeout => NodeDelayState.Timeout,
            _ => NodeDelayState.Error,
        };
        DelayHint = result.Detail;
    }

    public void CancelTest()
    {
        if (DelayState == NodeDelayState.Testing)
        {
            DelayHint = "测试已取消";
            DelayState = NodeDelayState.Untested;
        }
    }

    public void CopyDelayFrom(NodeRowViewModel previous)
    {
        DelayMs = previous.DelayMs;
        DelayState = previous.DelayState;
        DelayHint = previous.DelayHint;
    }
}
