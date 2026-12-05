using System.ComponentModel;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using LocalGateway.Gui.ViewModels;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;

namespace LocalGateway.Gui;

public partial class MainWindow : Window
{
    private readonly Forms.NotifyIcon _tray;
    private readonly Drawing.Icon _trayIcon;
    private readonly bool _ownsTrayIcon;
    private readonly MainViewModel _viewModel;
    private bool _exitRequested;
    private bool _trayHintShown;

    public MainWindow(MainViewModel viewModel)
    {
        InitializeComponent();
        _viewModel = viewModel;
        DataContext = viewModel;

        NavOverview.Checked += OnNavigationChanged;
        NavNodes.Checked += OnNavigationChanged;
        NavSubscription.Checked += OnNavigationChanged;
        NavRules.Checked += OnNavigationChanged;
        NavOverview.IsChecked = true;

        _trayIcon = LoadTrayIcon(out _ownsTrayIcon);
        _tray = CreateTrayIcon();
        Closing += OnClosing;
        Closed += OnClosed;
    }

    private static Drawing.Icon LoadTrayIcon(out bool ownsIcon)
    {
        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrEmpty(processPath))
        {
            var extracted = Drawing.Icon.ExtractAssociatedIcon(processPath);
            if (extracted is not null)
            {
                ownsIcon = true;
                return extracted;
            }
        }

        ownsIcon = false;
        return Drawing.SystemIcons.Application;
    }

    private Forms.NotifyIcon CreateTrayIcon()
    {
        var tray = new Forms.NotifyIcon
        {
            Icon = _trayIcon,
            Text = "local-gateway 控制台",
            Visible = true,
        };

        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("显示控制台", null, (_, _) => ShowWindow());
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("启动服务", null, (_, _) => RunTrayCommand(_viewModel.StartServiceCommand));
        menu.Items.Add("停止服务", null, (_, _) => RunTrayCommand(_viewModel.StopServiceCommand));
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出", null, (_, _) => ExitFromTray());

        tray.ContextMenuStrip = menu;
        tray.DoubleClick += (_, _) => ShowWindow();
        return tray;
    }

    private void OnNavigationChanged(object sender, RoutedEventArgs e)
    {
        if (sender is not System.Windows.Controls.RadioButton nav)
        {
            return;
        }

        var page = nav.Tag as string;
        OverviewPage.Visibility = page == "overview" ? Visibility.Visible : Visibility.Collapsed;
        NodesPage.Visibility = page == "nodes" ? Visibility.Visible : Visibility.Collapsed;
        SubscriptionPage.Visibility = page == "subscription" ? Visibility.Visible : Visibility.Collapsed;
        RulesPage.Visibility = page == "rules" ? Visibility.Visible : Visibility.Collapsed;

        switch (page)
        {
            case "nodes":
                PageTitleText.Text = "节点";
                PageSubtitleText.Text = "选择节点、查看地区并测试真实延迟";
                break;
            case "subscription":
                PageTitleText.Text = "订阅";
                PageSubtitleText.Text = "订阅状态与流量";
                break;
            case "rules":
                PageTitleText.Text = "规则";
                PageSubtitleText.Text = "直连与国外分流名单";
                break;
            default:
                PageTitleText.Text = "概览";
                PageSubtitleText.Text = "服务状态与常用开关";
                break;
        }
    }

    private void OnNodeGridPreviewMouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ChangedButton != MouseButton.Left)
        {
            return;
        }

        var row = FindAncestor<System.Windows.Controls.DataGridRow>(
            e.OriginalSource as DependencyObject);
        if (row?.Item is not NodeRowViewModel node)
        {
            return;
        }

        if (node.IsCurrent || _viewModel.IsBusy || _viewModel.IsTestingNodes)
        {
            return;
        }

        NodeGrid.SelectedItem = node;
        if (_viewModel.UseNodeCommand.CanExecute(node))
        {
            _viewModel.UseNodeCommand.Execute(node);
        }
    }

    private static T? FindAncestor<T>(DependencyObject? current)
        where T : DependencyObject
    {
        while (current is not null)
        {
            if (current is T match)
            {
                return match;
            }

            current = current is Visual or System.Windows.Media.Media3D.Visual3D
                ? VisualTreeHelper.GetParent(current)
                : LogicalTreeHelper.GetParent(current);
        }

        return null;
    }

    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (_exitRequested || App.ShutdownRequested)
        {
            return;
        }

        e.Cancel = true;
        Hide();
        ShowInTaskbar = false;

        if (!_trayHintShown)
        {
            _tray.ShowBalloonTip(
                2500,
                "local-gateway 控制台",
                "窗口已最小化到托盘，双击图标可重新打开。",
                Forms.ToolTipIcon.Info);
            _trayHintShown = true;
        }
    }

    private void OnClosed(object? sender, EventArgs e)
    {
        _tray.Visible = false;
        _tray.Dispose();
        if (_ownsTrayIcon)
        {
            _trayIcon.Dispose();
        }
    }

    private void ShowWindow()
    {
        ShowInTaskbar = true;
        Show();
        if (WindowState == WindowState.Minimized)
        {
            WindowState = WindowState.Normal;
        }

        Activate();
    }

    private void RunTrayCommand(ICommand command)
    {
        ShowWindow();
        if (command.CanExecute(null))
        {
            command.Execute(null);
            return;
        }

        if (_viewModel.IsTestingNodes)
        {
            System.Windows.MessageBox.Show(
                this,
                "节点延迟测试正在进行，请等待完成或先停止测试。",
                "请稍候",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
        }
        else if (_viewModel.IsBusy)
        {
            System.Windows.MessageBox.Show(
                this,
                "当前已有操作正在执行，请等待完成后再试。",
                "操作进行中",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
        }
        else if (!_viewModel.IsElevated && IsServiceCommand(command))
        {
            System.Windows.MessageBox.Show(
                this,
                "该操作需要管理员权限。\n\n请点击窗口顶部的“以管理员身份重启”，在弹出的 UAC 提示中允许后重试。",
                "需要管理员权限",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
        }
    }

    private bool IsServiceCommand(ICommand command)
    {
        return ReferenceEquals(command, _viewModel.StartServiceCommand)
            || ReferenceEquals(command, _viewModel.StopServiceCommand)
            || ReferenceEquals(command, _viewModel.RestartServiceCommand)
            || ReferenceEquals(command, _viewModel.EnableAutostartCommand)
            || ReferenceEquals(command, _viewModel.DisableAutostartCommand);
    }

    private void ExitFromTray()
    {
        if (_viewModel.IsBusy || _viewModel.IsTestingNodes)
        {
            ShowWindow();
            System.Windows.MessageBox.Show(
                this,
                "当前操作尚未完成，请等待完成后再退出。",
                "操作进行中",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }

        _exitRequested = true;
        Close();
        System.Windows.Application.Current.Shutdown();
    }
}
