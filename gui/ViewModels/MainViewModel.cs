using System.Collections.ObjectModel;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Windows.Input;
using System.Windows.Threading;
using LocalGateway.Gui.Models;
using LocalGateway.Gui.Services;

namespace LocalGateway.Gui.ViewModels;

public sealed class MainViewModel : ObservableObject
{
    private const string AllRegionsLabel = "全部地区";

    private readonly Action _elevateAction;
    private readonly ControllerClient _controller;
    private readonly LogFile _logFile;
    private readonly StatusProbe _probe;
    private readonly ScriptRunner _runner;
    private readonly GatewaySettings _settings;
    private readonly StateReader _stateReader;
    private readonly DispatcherTimer _timer;

    private readonly List<NodeRowViewModel> _allNodeRows = new();
    private readonly Dictionary<string, NodeRowViewModel> _rowsByTag = new(StringComparer.Ordinal);
    private GatewayCatalog _catalog = GatewayCatalog.Empty;
    private GatewayState _state = new();
    private PortState _ports = new(false, false, false);
    private NetworkState _network = new(false, null);
    private AutostartState _autostart = AutostartState.Unknown;

    private bool _isBusy;
    private bool _isTestingNodes;
    private bool _refreshBusy;
    private int _tick;
    private string _currentAction = string.Empty;
    private string _directDomainsText = string.Empty;
    private string _foreignDomainsText = string.Empty;
    private string _importUrl = string.Empty;
    private string _nodeFilterText = string.Empty;
    private string _nodeMode = "auto";
    private string _savedDirectDomainsText = string.Empty;
    private string _savedForeignDomainsText = string.Empty;
    private CancellationTokenSource? _nodeTestSource;
    private string? _pendingCurrentTag;
    private string _scope = "regions";
    private NodeRowViewModel? _selectedNode;
    private RegionOption? _selectedRegion;
    private bool _scanNow;
    private bool _statusIsError;
    private string _statusMessage = "就绪";
    private string _lastUpdatedText = "尚未刷新";

    public MainViewModel(string root, GatewaySettings settings, Action elevateAction)
    {
        Root = root;
        _settings = settings;
        _directDomainsText = JoinDomains(settings.DirectDomains);
        _foreignDomainsText = JoinDomains(settings.ForeignDomains);
        _savedDirectDomainsText = _directDomainsText;
        _savedForeignDomainsText = _foreignDomainsText;
        _elevateAction = elevateAction;
        IsElevated = Elevation.IsElevated();

        _stateReader = new StateReader(root);
        _probe = new StatusProbe(settings);
        _controller = new ControllerClient(root, settings);
        _logFile = new LogFile(root);
        _runner = new ScriptRunner(root, AppendLog);

        RefreshCommand = new AsyncRelayCommand(() => RefreshAsync(forceFull: true));

        StartServiceCommand = new AsyncRelayCommand(StartServiceAsync, () => CanOperateAdmin);
        StopServiceCommand = new AsyncRelayCommand(StopServiceAsync, () => CanOperateAdmin);
        RestartServiceCommand = new AsyncRelayCommand(RestartServiceAsync, () => CanOperateAdmin);
        RestartGatewayCommand = new AsyncRelayCommand(RestartGatewayAsync, () => CanOperate);
        RuleModeCommand = new AsyncRelayCommand(RuleModeAsync, () => CanOperate);
        DirectModeCommand = new AsyncRelayCommand(DirectModeAsync, () => CanOperate);
        EnableAutostartCommand = new AsyncRelayCommand(EnableAutostartAsync, () => CanOperateAdmin);
        DisableAutostartCommand = new AsyncRelayCommand(DisableAutostartAsync, () => CanOperateAdmin);
        RefreshSubscriptionCommand = new AsyncRelayCommand(RefreshSubscriptionAsync, () => CanOperate);
        ImportSubscriptionCommand = new AsyncRelayCommand(ImportSubscriptionAsync, () => CanOperate && !string.IsNullOrWhiteSpace(ImportUrl));
        SaveRulesCommand = new AsyncRelayCommand(SaveRulesAsync, () => CanOperate && IsRulesDirty);
        SaveRulesAndApplyCommand = new AsyncRelayCommand(SaveRulesAndApplyAsync, () => CanOperateAdmin);
        RevertRulesCommand = new RelayCommand(RevertRules, () => CanOperate && IsRulesDirty);
        ApplyNodeCommand = new AsyncRelayCommand(ApplyNodeSelectionAsync, () => CanOperate);
        UseNodeCommand = new AsyncRelayCommand<NodeRowViewModel>(UseNodeAsync, node => node is not null && CanOperate);
        TestVisibleNodesCommand = new AsyncRelayCommand(TestVisibleNodesAsync, () => !IsBusy && !IsTestingNodes && Nodes.Count > 0);
        StopNodeTestCommand = new RelayCommand(StopNodeTest, () => IsTestingNodes);

        ElevateCommand = new RelayCommand(Elevate, () => !IsBusy);

        _catalog = _stateReader.ReadCatalog(GatewayCatalog.Empty);
        RebuildNodeRows();
        RebuildRegions();
        RebuildNodeOptions();
        LoadSelections(_stateReader.Read());

        AppendLog($"控制台已启动。项目目录：{Root}");
        if (!IsElevated)
        {
            AppendLog("当前以普通权限运行；服务控制和自启需要管理员，其他开关可直接使用。");
        }

        _timer = new DispatcherTimer(DispatcherPriority.Background)
        {
            Interval = TimeSpan.FromSeconds(5),
        };
        _timer.Tick += OnTimerTick;
        _timer.Start();

        _ = RefreshAsync(forceFull: true);
        _ = TestStartupNodesAsync();
    }

    public string Root { get; }

    public bool IsElevated { get; }

    public bool NeedsElevation => !IsElevated;

    public ObservableCollection<RegionOption> Regions { get; } = new();

    public ObservableCollection<NodeRowViewModel> Nodes { get; } = new();

    public ObservableCollection<SubscriptionCardViewModel> SubscriptionBlocks { get; } = new();

    public ICommand RefreshCommand { get; }

    public ICommand StartServiceCommand { get; }

    public ICommand StopServiceCommand { get; }

    public ICommand RestartServiceCommand { get; }

    public ICommand RestartGatewayCommand { get; }

    public ICommand RuleModeCommand { get; }

    public ICommand DirectModeCommand { get; }

    public ICommand EnableAutostartCommand { get; }

    public ICommand DisableAutostartCommand { get; }

    public ICommand RefreshSubscriptionCommand { get; }

    public ICommand ImportSubscriptionCommand { get; }

    public ICommand ApplyNodeCommand { get; }

    public ICommand UseNodeCommand { get; }

    public ICommand SaveRulesCommand { get; }

    public ICommand SaveRulesAndApplyCommand { get; }

    public ICommand RevertRulesCommand { get; }

    public ICommand TestVisibleNodesCommand { get; }

    public ICommand StopNodeTestCommand { get; }

    public ICommand ElevateCommand { get; }

    public string ServicePhaseText => _state.Phase switch
    {
        null or "" => "未知",
        "running" => "运行中",
        "starting" => "启动中",
        "stopping" => "停止中",
        "stopped" => "已停止",
        "failed" => "异常",
        var value => value,
    };

    public bool IsServiceRunning => string.Equals(_state.Phase, "running", StringComparison.OrdinalIgnoreCase)
        && _ports.PublicOpen;

    public string ServicePillText => IsServiceRunning ? "运行中" : ServicePhaseText;

    public string PortsSummaryText => $"{_settings.PublicPort} / {_settings.MixedPort}";

    public string PortsHintText
    {
        get
        {
            var parts = new List<string>();
            if (!_ports.PublicOpen || !_ports.MixedOpen)
            {
                parts.Add("端口未全部监听");
            }

            parts.Add(_network.TunUp ? $"{_settings.TunName} 已接管" : $"{_settings.TunName} 未接管");
            if (_network.OtherTun is not null)
            {
                parts.Add($"其他 TUN：{_network.OtherTun}");
            }

            return string.Join(" · ", parts);
        }
    }

    public string ProxyModeText => _state.ProxyMode?.ToLowerInvariant() switch
    {
        "rule" => "规则分流",
        "direct" => "全部直连",
        null or "" => "未知",
        var value => value,
    };

    public bool IsRuleMode => string.Equals(_state.ProxyMode, "Rule", StringComparison.OrdinalIgnoreCase);

    public bool IsDirectMode => string.Equals(_state.ProxyMode, "Direct", StringComparison.OrdinalIgnoreCase);

    public string ActiveNodeText
    {
        get
        {
            if (_pendingCurrentTag is not null && SelectedNode is { } pending)
            {
                return pending.Name;
            }

            var name = _state.SelectionName ?? _state.ModeNodeName;
            return string.IsNullOrWhiteSpace(name) ? "暂无节点信息" : name;
        }
    }

    public string ActiveNodeDetail
    {
        get
        {
            if (_pendingCurrentTag is not null)
            {
                return "切换中…";
            }

            var parts = new List<string>();
            var name = _state.SelectionName ?? _state.ModeNodeName ?? string.Empty;
            var region = _state.SelectionRegion ?? _state.ModeRegion;
            if (!string.IsNullOrWhiteSpace(region)
                && !name.Contains(region, StringComparison.Ordinal))
            {
                parts.Add(region);
            }

            parts.Add(HealthDisplay(_state.HealthStatus));
            if (_state.HealthDelayMs is int delay)
            {
                parts.Add($"{delay} ms");
            }

            if (_state.HealthThroughputKbps is double throughput && throughput > 0)
            {
                parts.Add($"{throughput:0} KB/s");
            }

            return string.Join(" · ", parts);
        }
    }

    public string ActiveNodeHint => _pendingCurrentTag is not null
        ? string.Empty
        : _state.HealthReasons ?? string.Empty;

    public bool HasSubscriptionBlocks => SubscriptionBlocks.Count > 0;

    public bool ShowSubscriptionEmpty => !HasSubscriptionBlocks;

    public string DirectDomainsText
    {
        get => _directDomainsText;
        set
        {
            if (SetProperty(ref _directDomainsText, value))
            {
                OnPropertyChanged(nameof(DirectDomainsCountText));
                NotifyRulesState();
            }
        }
    }

    public string ForeignDomainsText
    {
        get => _foreignDomainsText;
        set
        {
            if (SetProperty(ref _foreignDomainsText, value))
            {
                OnPropertyChanged(nameof(ForeignDomainsCountText));
                NotifyRulesState();
            }
        }
    }

    public bool IsRulesDirty => !string.Equals(DirectDomainsText, _savedDirectDomainsText, StringComparison.Ordinal)
        || !string.Equals(ForeignDomainsText, _savedForeignDomainsText, StringComparison.Ordinal);

    public bool HasRulesDirty => IsRulesDirty;

    public string RulesDirtyText => IsRulesDirty ? "有未保存的修改" : "已与配置文件同步";

    public string DirectDomainsCountText => $"共 {CountRuleLines(DirectDomainsText)} 条";

    public string ForeignDomainsCountText => $"共 {CountRuleLines(ForeignDomainsText)} 条";

    public string AutostartText => !_autostart.Known
        ? "未知"
        : !_autostart.Exists
            ? "未安装"
            : _autostart.Enabled ? "已启用" : "已禁用";

    public string AutostartHint => _autostart.Known && _autostart.Exists && _autostart.State is { Length: > 0 } state
        ? $"计划任务：{state}"
        : "计划任务 UnifiedSingBox";

    public string LastRestartText
    {
        get
        {
            if (_state.LastRestartOk is null)
            {
                return "暂无重启记录";
            }

            return _state.LastRestartOk == true
                ? $"上次重启成功（{FormatTime(_state.LastRestartFinishedAt)}）"
                : $"上次重启失败：{_state.LastRestartError ?? _state.LastRestartPhase ?? "未知原因"}";
        }
    }

    public string LastUpdatedText
    {
        get => _lastUpdatedText;
        private set => SetProperty(ref _lastUpdatedText, value);
    }

    public string StatusMessage
    {
        get => _statusMessage;
        private set => SetProperty(ref _statusMessage, value);
    }

    public bool StatusIsError
    {
        get => _statusIsError;
        private set
        {
            if (SetProperty(ref _statusIsError, value))
            {
                OnPropertyChanged(nameof(ShowStatusBar));
            }
        }
    }

    public bool ShowStatusBar => IsBusy || StatusIsError;

    public bool IsBusy
    {
        get => _isBusy;
        private set
        {
            if (SetProperty(ref _isBusy, value))
            {
                OnPropertyChanged(nameof(ShowStatusBar));
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public bool IsTestingNodes
    {
        get => _isTestingNodes;
        private set
        {
            if (SetProperty(ref _isTestingNodes, value))
            {
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public string CurrentAction
    {
        get => _currentAction;
        private set => SetProperty(ref _currentAction, value);
    }

    public string ImportUrl
    {
        get => _importUrl;
        set
        {
            if (SetProperty(ref _importUrl, value))
            {
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public string NodeFilterText
    {
        get => _nodeFilterText;
        set
        {
            if (SetProperty(ref _nodeFilterText, value))
            {
                RebuildNodeOptions();
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public bool NodeAuto
    {
        get => _nodeMode == "auto";
        set
        {
            if (value)
            {
                SetNodeMode("auto");
            }
        }
    }

    public bool NodeManual
    {
        get => _nodeMode == "manual";
        set
        {
            if (value)
            {
                SetNodeMode("manual");
            }
        }
    }

    public bool ScopeRegions
    {
        get => _scope == "regions";
        set
        {
            if (value)
            {
                SetScope("regions");
            }
        }
    }

    public bool ScopeAll
    {
        get => _scope == "all";
        set
        {
            if (value)
            {
                SetScope("all");
            }
        }
    }

    public bool ScanNow
    {
        get => _scanNow;
        set => SetProperty(ref _scanNow, value);
    }

    public NodeRowViewModel? SelectedNode
    {
        get => _selectedNode;
        set
        {
            if (SetProperty(ref _selectedNode, value))
            {
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public RegionOption? SelectedRegion
    {
        get => _selectedRegion;
        set
        {
            if (SetProperty(ref _selectedRegion, value))
            {
                RebuildNodeOptions();
                CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    private bool CanOperate => !IsBusy && !IsTestingNodes;

    private bool CanOperateAdmin => CanOperate && IsElevated;

    public void ReportMessage(string message, bool isError)
    {
        SetStatus(message, isError);
        AppendLog((isError ? "✖ " : "• ") + message);
    }

    private void OnTimerTick(object? sender, EventArgs e)
    {
        _tick++;
        _ = RefreshAsync(forceFull: _tick % 6 == 0);
    }

    private async Task RefreshAsync(bool forceFull)
    {
        if (_refreshBusy)
        {
            return;
        }

        _refreshBusy = true;
        try
        {
            var state = _stateReader.Read();
            var portsTask = _probe.ProbePortsAsync(CancellationToken.None);
            var network = _probe.ProbeNetwork();
            var ports = await portsTask.ConfigureAwait(false);

            AutostartState? autostart = null;
            if (forceFull)
            {
                try
                {
                    var result = await _runner.RunInlineAsync(
                        AutostartProbe.Command,
                        TimeSpan.FromSeconds(10),
                        CancellationToken.None).ConfigureAwait(false);
                    autostart = result.ExitCode == 0
                        ? AutostartProbe.Parse(result.LastStandardOutput)
                        : AutostartState.Unknown;
                }
                catch (Exception ex)
                {
                    autostart = AutostartState.Unknown;
                    AppendLog("读取计划任务状态失败：" + ex.Message);
                }
            }

            var catalog = _stateReader.ReadCatalog(_catalog);
            RunOnUi(() => ApplyState(state, ports, network, catalog, autostart));
        }
        catch (Exception ex)
        {
            AppendLog("刷新状态失败：" + ex.Message);
        }
        finally
        {
            _refreshBusy = false;
        }
    }

    private void ApplyState(
        GatewayState state,
        PortState ports,
        NetworkState network,
        GatewayCatalog catalog,
        AutostartState? autostart)
    {
        _state = state;
        _ports = ports;
        _network = network;
        if (autostart is not null)
        {
            _autostart = autostart;
        }

        if (!ReferenceEquals(catalog, _catalog) && !IsTestingNodes)
        {
            UpdateCatalog(catalog);
        }

        UpdateCurrentNodeRows();
        RebuildSubscriptionBlocks();
        LastUpdatedText = $"更新于 {DateTime.Now:HH:mm:ss}";
        OnPropertyChanged(string.Empty);
    }

    private void RebuildSubscriptionBlocks()
    {
        SubscriptionBlocks.Clear();
        if (_state.SubscriptionUrlConfigured)
        {
            var name = string.IsNullOrWhiteSpace(_state.SubscriptionName)
                ? "主订阅"
                : _state.SubscriptionName!.Trim();
            var hasTraffic = _state.SubscriptionUsedBytes is >= 0 && _state.SubscriptionTotalBytes is > 0;
            var used = hasTraffic ? FormatBytes(_state.SubscriptionUsedBytes!.Value) : "—";
            var total = hasTraffic ? FormatBytes(_state.SubscriptionTotalBytes!.Value) : "—";
            var hint = hasTraffic
                ? string.Empty
                : "点「强制刷新」获取订阅流量；仍为空表示服务商没有提供该数据。";
            var error = _state.SubscriptionOk == false
                ? "上次刷新失败，显示的是上一次成功获取的数据。"
                : string.Empty;
            SubscriptionBlocks.Add(new SubscriptionCardViewModel(
                name,
                used,
                total,
                hint,
                error,
                RefreshSubscriptionCommand));
        }

        OnPropertyChanged(nameof(HasSubscriptionBlocks));
        OnPropertyChanged(nameof(ShowSubscriptionEmpty));
    }

    private void UpdateCatalog(GatewayCatalog catalog)
    {
        _catalog = catalog;
        RebuildNodeRows();

        var filterName = SelectedRegion?.Region;
        RebuildRegions();
        SelectedRegion = filterName is null
            ? Regions.FirstOrDefault()
            : Regions.FirstOrDefault(region => string.Equals(region.Region, filterName, StringComparison.Ordinal))
                ?? Regions.FirstOrDefault();

        RebuildNodeOptions();
        UpdateCurrentNodeRows();
    }

    private void RebuildNodeRows()
    {
        var previous = new Dictionary<string, NodeRowViewModel>(_rowsByTag, StringComparer.Ordinal);
        _allNodeRows.Clear();
        _rowsByTag.Clear();

        foreach (var node in _catalog.Nodes)
        {
            var row = new NodeRowViewModel(node);
            if (previous.TryGetValue(node.Tag, out var oldRow))
            {
                row.CopyDelayFrom(oldRow);
            }

            _allNodeRows.Add(row);
            _rowsByTag[node.Tag] = row;
        }
    }

    private void UpdateCurrentNodeRows()
    {
        var currentTag = _pendingCurrentTag ?? _state.SelectionTag ?? _state.ModeNodeTag;
        foreach (var row in _allNodeRows)
        {
            row.IsCurrent = !string.IsNullOrWhiteSpace(currentTag)
                && string.Equals(row.Tag, currentTag, StringComparison.Ordinal);
        }
    }

    private void MarkCurrentNode(NodeRowViewModel node)
    {
        _pendingCurrentTag = node.Tag;
        foreach (var row in _allNodeRows)
        {
            row.IsCurrent = ReferenceEquals(row, node);
        }

        NotifyActiveNode();
    }

    private void NotifyActiveNode()
    {
        OnPropertyChanged(nameof(ActiveNodeText));
        OnPropertyChanged(nameof(ActiveNodeDetail));
        OnPropertyChanged(nameof(ActiveNodeHint));
    }

    private void RebuildRegions()
    {
        Regions.Clear();
        Regions.Add(new RegionOption(AllRegionsLabel, string.Empty, string.Empty, _catalog.Nodes.Count));
        foreach (var region in _catalog.Regions)
        {
            Regions.Add(region);
        }
    }

    private void RebuildNodeOptions()
    {
        var selectedTag = SelectedNode?.Tag ?? _state.NodeSelectionNode;
        var region = SelectedRegion?.Region;
        var allRegions = string.IsNullOrWhiteSpace(region)
            || string.Equals(region, AllRegionsLabel, StringComparison.Ordinal);
        Nodes.Clear();
        foreach (var row in _allNodeRows.Where(row =>
                     (allRegions || string.Equals(row.Region, region, StringComparison.Ordinal))
                     && row.Node.Matches(NodeFilterText)))
        {
            Nodes.Add(row);
        }

        SelectedNode = selectedTag is null
            ? null
            : Nodes.FirstOrDefault(row => string.Equals(row.Tag, selectedTag, StringComparison.Ordinal));
    }

    private void LoadSelections(GatewayState state)
    {
        _state = state;
        _nodeMode = string.Equals(state.NodeSelectionMode, "manual", StringComparison.OrdinalIgnoreCase)
            ? "manual"
            : "auto";
        _scope = string.Equals(state.NodeSelectionScope, "all", StringComparison.OrdinalIgnoreCase)
            ? "all"
            : "regions";

        OnPropertyChanged(nameof(NodeAuto));
        OnPropertyChanged(nameof(NodeManual));
        OnPropertyChanged(nameof(ScopeRegions));
        OnPropertyChanged(nameof(ScopeAll));

        SelectedNode = state.NodeSelectionNode is null
            ? null
            : Nodes.FirstOrDefault(node => string.Equals(node.Tag, state.NodeSelectionNode, StringComparison.Ordinal));

        if (SelectedRegion is null)
        {
            SelectedRegion = Regions.FirstOrDefault();
        }

        UpdateCurrentNodeRows();
    }

    private void SetNodeMode(string mode)
    {
        if (_nodeMode == mode)
        {
            return;
        }

        _nodeMode = mode;
        OnPropertyChanged(nameof(NodeAuto));
        OnPropertyChanged(nameof(NodeManual));
    }

    private void SetScope(string scope)
    {
        if (_scope == scope)
        {
            return;
        }

        _scope = scope;
        OnPropertyChanged(nameof(ScopeRegions));
        OnPropertyChanged(nameof(ScopeAll));
    }

    private async Task StartServiceAsync()
    {
        await RunActionAsync(
            "启动服务",
            "Start.ps1",
            null,
            TimeSpan.FromSeconds(120),
            "已请求启动服务，状态会自动刷新。",
            requiresElevation: true).ConfigureAwait(true);
    }

    private async Task StopServiceAsync()
    {
        if (!Confirm("停止服务会断开网关 TUN 接管，并中断所有经网关的连接。继续？"))
        {
            return;
        }

        await RunActionAsync(
            "停止服务",
            "Stop.ps1",
            null,
            TimeSpan.FromSeconds(90),
            "服务已停止。",
            requiresElevation: true).ConfigureAwait(true);
    }

    private async Task RestartServiceAsync()
    {
        await RestartServiceCoreAsync(confirm: true).ConfigureAwait(true);
    }

    private async Task<bool> RestartServiceCoreAsync(bool confirm)
    {
        if (confirm && !Confirm("完整重启会中断 TUN 和所有进行中的长连接，通常需要 30–90 秒。请确认没有必须保留的长流。继续？"))
        {
            return false;
        }

        return await RunActionAsync(
            "重启服务（含 TUN）",
            "Restart-Service.ps1",
            null,
            TimeSpan.FromSeconds(420),
            "服务已完整重启。",
            requiresElevation: true).ConfigureAwait(true);
    }

    private async Task RestartGatewayAsync()
    {
        if (!Confirm("重启网关只替换 Python 进程，不会改动 TUN 和 sing-box，但进行中的连接会中断。继续？"))
        {
            return;
        }

        await RunActionAsync(
            "重启网关进程",
            "Restart-Gateway.ps1",
            null,
            TimeSpan.FromSeconds(180),
            "网关进程已重启，TUN 未受影响。",
            requiresElevation: false).ConfigureAwait(true);
    }

    private async Task RuleModeAsync()
    {
        await RunActionAsync(
            "切换为规则分流",
            "Set-ProxyMode.ps1",
            new[] { "-Mode", "Rule" },
            TimeSpan.FromSeconds(60),
            "代理模式已切换为规则分流。",
            requiresElevation: false).ConfigureAwait(true);
    }

    private async Task DirectModeAsync()
    {
        await RunActionAsync(
            "切换为全部直连",
            "Set-ProxyMode.ps1",
            new[] { "-Mode", "Direct" },
            TimeSpan.FromSeconds(60),
            "代理模式已切换为全部直连。",
            requiresElevation: false).ConfigureAwait(true);
    }

    private async Task EnableAutostartAsync()
    {
        await RunActionAsync(
            "启用开机自启",
            "Install-Autostart.ps1",
            null,
            TimeSpan.FromSeconds(180),
            "开机自启已启用。",
            requiresElevation: true).ConfigureAwait(true);
    }

    private async Task DisableAutostartAsync()
    {
        if (!Confirm("关闭自启会注销计划任务并请求停止当前服务。继续？"))
        {
            return;
        }

        await RunActionAsync(
            "关闭开机自启",
            "Disable-Autostart.ps1",
            null,
            TimeSpan.FromSeconds(120),
            "开机自启已关闭，服务已请求停止。",
            requiresElevation: true).ConfigureAwait(true);
    }

    private async Task SaveRulesAsync()
    {
        await SaveRulesCoreAsync().ConfigureAwait(true);
    }

    private async Task<bool> SaveRulesCoreAsync()
    {
        if (!TryParseDomainRules(DirectDomainsText, "直连域名", out var direct, out var error))
        {
            SetStatus(error, isError: true);
            return false;
        }

        if (!TryParseDomainRules(ForeignDomainsText, "国外分流域名", out var foreign, out error))
        {
            SetStatus(error, isError: true);
            return false;
        }

        var directText = string.Join(Environment.NewLine, direct);
        var foreignText = string.Join(Environment.NewLine, foreign);
        var tempDirectory = Path.Combine(Root, "work", "temp");
        var payloadPath = Path.Combine(tempDirectory, $"rules-{Guid.NewGuid():N}.json");
        try
        {
            Directory.CreateDirectory(tempDirectory);
            var payload = JsonSerializer.Serialize(
                new { DirectDomains = direct, ForeignDomains = foreign },
                new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(payloadPath, payload, new UTF8Encoding(false));
            var saved = await RunActionAsync(
                "保存规则名单",
                "Set-RuleDomains.ps1",
                new[] { "-Payload", payloadPath },
                TimeSpan.FromSeconds(30),
                "规则已保存。",
                requiresElevation: false).ConfigureAwait(true);
            if (saved)
            {
                _savedDirectDomainsText = directText;
                _savedForeignDomainsText = foreignText;
                DirectDomainsText = directText;
                ForeignDomainsText = foreignText;
                NotifyRulesState();
            }

            return saved;
        }
        catch (Exception ex)
        {
            SetStatus("保存规则失败：" + ex.Message, isError: true);
            return false;
        }
        finally
        {
            try
            {
                if (File.Exists(payloadPath))
                {
                    File.Delete(payloadPath);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                AppendLog("清理规则临时文件失败：" + ex.Message);
            }
        }
    }

    private async Task SaveRulesAndApplyAsync()
    {
        var confirmText = IsRulesDirty
            ? "保存并应用会重新生成配置并完整重启服务（含 TUN），会短暂中断现有连接，通常需要 30–90 秒。继续？"
            : "当前规则已保存。应用需要完整重启服务（含 TUN），会短暂中断现有连接。继续？";
        if (!Confirm(confirmText))
        {
            return;
        }

        if (IsRulesDirty && !await SaveRulesCoreAsync().ConfigureAwait(true))
        {
            return;
        }

        if (!IsElevated)
        {
            SetStatus("规则已保存；完整重启服务需要管理员权限。", isError: true);
            ShowElevationRequired();
            return;
        }

        await RestartServiceCoreAsync(confirm: false).ConfigureAwait(true);
    }

    private void RevertRules()
    {
        DirectDomainsText = _savedDirectDomainsText;
        ForeignDomainsText = _savedForeignDomainsText;
    }

    private void NotifyRulesState()
    {
        OnPropertyChanged(nameof(IsRulesDirty));
        OnPropertyChanged(nameof(HasRulesDirty));
        OnPropertyChanged(nameof(RulesDirtyText));
        CommandManager.InvalidateRequerySuggested();
    }

    private static string JoinDomains(IEnumerable<string> domains)
    {
        return string.Join(Environment.NewLine, domains);
    }

    private static int CountRuleLines(string text)
    {
        var count = 0;
        foreach (var line in (text ?? string.Empty).Replace("\r\n", "\n").Replace('\r', '\n').Split('\n'))
        {
            var value = line.Trim();
            if (value.Length > 0 && !value.StartsWith("#", StringComparison.Ordinal))
            {
                count++;
            }
        }

        return count;
    }

    private static bool TryParseDomainRules(
        string text,
        string label,
        out List<string> rules,
        out string error)
    {
        rules = new List<string>();
        error = string.Empty;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var lines = (text ?? string.Empty)
            .Replace("\r\n", "\n")
            .Replace('\r', '\n')
            .Split('\n');
        for (var index = 0; index < lines.Length; index++)
        {
            var line = lines[index].Trim();
            if (line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal))
            {
                continue;
            }

            var domain = line.Trim('.').ToLowerInvariant();
            if (domain.Length == 0
                || domain.Length > 253
                || domain.IndexOfAny(new[]
                {
                    '/', '\\', ':', '?', '#', '@', ',', ';', '=',
                    '"', '\'', '<', '>', '|', '*',
                }) >= 0
                || domain.Any(char.IsWhiteSpace)
                || domain.Contains("..", StringComparison.Ordinal)
                || domain.StartsWith("-", StringComparison.Ordinal)
                || domain.EndsWith("-", StringComparison.Ordinal))
            {
                error = $"{label}第 {index + 1} 行不是有效域名：{line}";
                return false;
            }

            if (seen.Add(domain))
            {
                rules.Add(domain);
            }
        }

        return true;
    }

    private async Task RefreshSubscriptionAsync()
    {
        if (!Confirm("强制刷新订阅会重新下载节点配置，可能替换当前选中的节点。继续？"))
        {
            return;
        }

        await RunActionAsync(
            "强制刷新订阅",
            "Update-SakuraUpstream.ps1",
            new[] { "-Force" },
            TimeSpan.FromSeconds(300),
            "订阅已刷新。",
            requiresElevation: false).ConfigureAwait(true);
    }

    private async Task ImportSubscriptionAsync()
    {
        var url = ImportUrl.Trim();
        if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            && !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            SetStatus("请输入以 http:// 或 https:// 开头的订阅地址。", isError: true);
            return;
        }

        if (!Confirm("导入订阅会覆盖当前订阅和节点列表。继续？"))
        {
            return;
        }

        if (await RunActionAsync(
                "导入订阅",
                "Import-SakuraSubscription.ps1",
                new[] { "-Url", url },
                TimeSpan.FromSeconds(300),
                "订阅已导入。",
                requiresElevation: false).ConfigureAwait(true))
        {
            ImportUrl = string.Empty;
        }
    }

    private async Task ApplyNodeSelectionAsync()
    {
        List<string> arguments;
        string display;
        TimeSpan timeout;

        if (NodeManual)
        {
            if (SelectedNode is null)
            {
                SetStatus("请先在下拉列表中选择一个节点。", isError: true);
                return;
            }

            if (!Confirm($"固定到节点「{SelectedNode.Name}」后，自动选择将停止。继续？"))
            {
                return;
            }

            arguments = new List<string> { "-Node", SelectedNode.Tag };
            display = "固定节点：" + SelectedNode.Name;
            timeout = TimeSpan.FromSeconds(60);
        }
        else
        {
            var scope = ScopeAll ? "all" : "regions";
            arguments = new List<string> { "-Mode", "Auto", "-Scope", scope };
            display = scope == "all" ? "自动选择（全部节点）" : "自动选择（地区池）";
            timeout = TimeSpan.FromSeconds(60);

            if (ScanNow)
            {
                if (!Confirm("应用前扫描会重新扫描候选节点，可能持续数分钟，并会短暂影响当前选路。继续？"))
                {
                    return;
                }

                arguments.Add("-Now");
                display += "并先扫描候选节点";
                timeout = TimeSpan.FromSeconds(300);
            }
        }

        await RunActionAsync(
            display,
            "Select-SakuraNode.ps1",
            arguments,
            timeout,
            "节点选择已应用。",
            requiresElevation: false).ConfigureAwait(true);
    }

    private async Task UseNodeAsync(NodeRowViewModel? node)
    {
        if (node is null || node.IsCurrent || IsBusy || IsTestingNodes)
        {
            return;
        }

        SelectedNode = node;
        MarkCurrentNode(node);
        try
        {
            var applied = await RunActionAsync(
                "切换节点：" + node.Name,
                "Select-SakuraNode.ps1",
                new[] { "-Node", node.Tag },
                TimeSpan.FromSeconds(60),
                "已切换到节点：" + node.Name,
                requiresElevation: false).ConfigureAwait(true);

            if (applied)
            {
                SetNodeMode("manual");
            }
        }
        finally
        {
            _pendingCurrentTag = null;
            UpdateCurrentNodeRows();
            NotifyActiveNode();
        }
    }

    private async Task TestStartupNodesAsync()
    {
        await Task.Delay(TimeSpan.FromMilliseconds(800)).ConfigureAwait(true);
        if (IsBusy || IsTestingNodes || Nodes.Count == 0)
        {
            return;
        }

        AppendLog("控制台启动，自动测试当前展示节点的延迟。");
        await TestVisibleNodesAsync().ConfigureAwait(true);
    }

    private Task TestVisibleNodesAsync()
    {
        return Nodes.Count == 0 ? Task.CompletedTask : TestNodesAsync(Nodes.ToArray());
    }

    private async Task TestNodesAsync(IReadOnlyList<NodeRowViewModel> targets)
    {
        if (targets.Count == 0 || IsTestingNodes || IsBusy)
        {
            return;
        }

        IsTestingNodes = true;
        _nodeTestSource = new CancellationTokenSource();
        var token = _nodeTestSource.Token;

        try
        {
            var options = new ParallelOptions
            {
                MaxDegreeOfParallelism = 4,
                CancellationToken = token,
            };

            await Parallel.ForEachAsync(targets, options, async (row, cancellationToken) =>
            {
                RunOnUi(row.BeginTest);
                var result = await _controller
                    .TestNodeDelayAsync(row.Tag, cancellationToken)
                    .ConfigureAwait(false);

                RunOnUi(() => row.ApplyResult(result));
            }).ConfigureAwait(true);
        }
        catch (OperationCanceledException)
        {
            RunOnUi(() =>
            {
                foreach (var row in targets)
                {
                    row.CancelTest();
                }
            });
        }
        catch (Exception ex)
        {
            SetStatus("节点延迟测试失败：" + ex.Message, isError: true);
            AppendLog("✖ 节点延迟测试失败：" + ex.Message);
        }
        finally
        {
            IsTestingNodes = false;
            _nodeTestSource?.Dispose();
            _nodeTestSource = null;
            CommandManager.InvalidateRequerySuggested();
        }
    }

    private void StopNodeTest()
    {
        _nodeTestSource?.Cancel();
    }

    private async Task<bool> RunActionAsync(
        string display,
        string script,
        IReadOnlyList<string>? arguments,
        TimeSpan timeout,
        string successMessage,
        bool requiresElevation)
    {
        if (requiresElevation && !IsElevated)
        {
            ShowElevationRequired();
            return false;
        }

        if (IsBusy)
        {
            return false;
        }

        IsBusy = true;
        CurrentAction = display;
        SetStatus(display + " …", isError: false);
        AppendLog($"▶ {display}");
        var succeeded = false;

        try
        {
            var result = await _runner.RunAsync(script, arguments, timeout, CancellationToken.None)
                .ConfigureAwait(true);

            if (result.TimedOut)
            {
                SetStatus($"{display}：超时（{timeout.TotalSeconds:0} 秒）。请查看 logs 目录。", isError: true);
                AppendLog($"✖ {display} 超时");
            }
            else if (result.ExitCode != 0)
            {
                var detail = string.IsNullOrWhiteSpace(result.LastLine) ? string.Empty : "。" + result.LastLine;
                SetStatus($"{display}：失败（退出码 {result.ExitCode}）{detail}", isError: true);
                AppendLog($"✖ {display} 失败（退出码 {result.ExitCode}）");
            }
            else
            {
                succeeded = true;
                SetStatus(successMessage, isError: false);
                AppendLog($"✔ {display} 完成");
            }
        }
        catch (Exception ex)
        {
            SetStatus($"{display}：{ex.Message}", isError: true);
            AppendLog("✖ " + ex.Message);
        }
        finally
        {
            IsBusy = false;
            CurrentAction = string.Empty;
            await RefreshAsync(forceFull: true).ConfigureAwait(true);
        }

        return succeeded;
    }

    private void Elevate()
    {
        if (IsBusy)
        {
            return;
        }

        AppendLog("请求以管理员身份重新启动控制台。");
        _elevateAction();
    }

    private void ShowElevationRequired()
    {
        SetStatus("该操作需要管理员权限，请点击顶部的“以管理员身份重启”。", isError: true);
        System.Windows.MessageBox.Show(
            System.Windows.Application.Current?.MainWindow,
            "该操作需要管理员权限。\n\n请点击窗口顶部的“以管理员身份重启”，在弹出的 UAC 提示中允许后重试。",
            "需要管理员权限",
            System.Windows.MessageBoxButton.OK,
            System.Windows.MessageBoxImage.Information);
    }

    private void SetStatus(string message, bool isError)
    {
        StatusMessage = message;
        StatusIsError = isError;
    }

    private static bool Confirm(string message)
    {
        return System.Windows.MessageBox.Show(
            System.Windows.Application.Current?.MainWindow,
            message,
            "确认操作",
            System.Windows.MessageBoxButton.YesNo,
            System.Windows.MessageBoxImage.Warning,
            System.Windows.MessageBoxResult.No) == System.Windows.MessageBoxResult.Yes;
    }

    private void AppendLog(string line)
    {
        _logFile.Append(LogSanitizer.Sanitize(line));
    }

    private static string HealthDisplay(string? health)
    {
        return health?.ToLowerInvariant() switch
        {
            "healthy" => "健康",
            "ok" => "健康",
            "degraded" => "降级",
            "low" => "质量偏低",
            "unhealthy" => "异常",
            "failed" => "异常",
            "blocked" => "ChatGPT 受限",
            "disconnected" => "连接断开",
            "unknown" => "未知",
            null or "" => "未测速",
            var value => value,
        };
    }

    private static string FormatBytes(long bytes)
    {
        const double unit = 1024;
        if (bytes >= unit * unit * unit * unit)
        {
            return $"{bytes / (unit * unit * unit * unit):0.##} TB";
        }

        if (bytes >= unit * unit * unit)
        {
            return $"{bytes / (unit * unit * unit):0.##} GB";
        }

        if (bytes >= unit * unit)
        {
            return $"{bytes / (unit * unit):0.##} MB";
        }

        if (bytes >= unit)
        {
            return $"{bytes / unit:0.#} KB";
        }

        return $"{bytes} B";
    }

    private static string FormatTime(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return "未知";
        }

        return DateTimeOffset.TryParse(
            value,
            CultureInfo.CurrentCulture,
            DateTimeStyles.AssumeLocal,
            out var parsed)
                ? parsed.LocalDateTime.ToString("MM-dd HH:mm", CultureInfo.CurrentCulture)
                : value;
    }

    private static void RunOnUi(Action action)
    {
        var dispatcher = System.Windows.Application.Current?.Dispatcher;
        if (dispatcher is null || dispatcher.CheckAccess())
        {
            action();
        }
        else
        {
            dispatcher.Invoke(action);
        }
    }
}
