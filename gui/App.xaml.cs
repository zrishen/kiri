using System.Diagnostics;
using System.Globalization;
using System.Windows;
using System.Windows.Threading;
using LocalGateway.Gui.Models;
using LocalGateway.Gui.Services;
using LocalGateway.Gui.ViewModels;

namespace LocalGateway.Gui;

public partial class App : System.Windows.Application
{
    private bool _ownsMutex;
    private Mutex? _singleInstanceMutex;
    private MainViewModel? _viewModel;

    public bool IsShuttingDown { get; private set; }

    public static bool ShutdownRequested => (Current as App)?.IsShuttingDown == true;

    public static string? InstanceName { get; private set; }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        DispatcherUnhandledException += OnDispatcherUnhandledException;

        var options = CommandLineOptions.Parse(e.Args);
        InstanceName = NormalizeInstanceName(options.InstanceName);
        var root = GatewayLocator.Resolve(options.Root);
        if (root is null)
        {
            root = AskForRoot();
            if (root is null)
            {
                System.Windows.MessageBox.Show(
                    "未找到 local-gateway 项目目录。\n\n请把本程序放在项目目录内，或用 --root <路径> 指定包含 scripts 和 config 的项目根目录。",
                    "local-gateway 控制台",
                    MessageBoxButton.OK,
                    MessageBoxImage.Error);
                Shutdown(1);
                return;
            }
        }

        GatewayLocator.SaveRoot(root);

        GatewaySettings settings;
        var warnings = new List<string>();
        try
        {
            settings = SettingsReader.Load(root, warnings.Add);
        }
        catch (Exception ex)
        {
            System.Windows.MessageBox.Show(
                "无法读取 config/settings.json：\n" + ex.Message,
                "local-gateway 控制台",
                MessageBoxButton.OK,
                MessageBoxImage.Error);
            Shutdown(1);
            return;
        }

        if (!string.IsNullOrWhiteSpace(options.SnapshotPath))
        {
            try
            {
                Task.Run(() => SnapshotWriter.WriteAsync(
                        root,
                        settings,
                        options.SnapshotPath,
                        CancellationToken.None))
                    .GetAwaiter()
                    .GetResult();
                Shutdown(0);
            }
            catch (Exception ex)
            {
                System.Windows.MessageBox.Show(
                    "生成状态快照失败：\n" + ex.Message,
                    "local-gateway 控制台",
                    MessageBoxButton.OK,
                    MessageBoxImage.Error);
                Shutdown(1);
            }

            return;
        }

        if (options.WaitForPid > 0)
        {
            try
            {
                using var previous = Process.GetProcessById(options.WaitForPid);
                previous.WaitForExit(15_000);
            }
            catch (ArgumentException)
            {
                // The previous instance already exited.
            }
        }

        var mutexName = @"Local\LocalGatewayGui"
            + (InstanceName is null ? string.Empty : "-" + InstanceName);
        _singleInstanceMutex = new Mutex(initiallyOwned: true, mutexName, out _ownsMutex);
        if (!_ownsMutex)
        {
            System.Windows.MessageBox.Show(
                "控制台已经在运行。\n\n请在任务栏或系统托盘中找到已打开的窗口。",
                "local-gateway 控制台",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            _singleInstanceMutex.Dispose();
            _singleInstanceMutex = null;
            Shutdown(0);
            return;
        }

        _viewModel = new MainViewModel(root, settings, () => RestartElevated(root));
        foreach (var warning in warnings)
        {
            _viewModel.ReportMessage(warning, isError: true);
        }

        var window = new MainWindow(_viewModel);
        MainWindow = window;
        window.Show();
        window.Activate();
    }

    public static void RestartElevated(string root)
    {
        var executable = Environment.ProcessPath;
        if (string.IsNullOrWhiteSpace(executable))
        {
            System.Windows.MessageBox.Show(
                "无法确定当前可执行文件路径，无法自动提权。请以管理员身份手动启动控制台。",
                "local-gateway 控制台",
                MessageBoxButton.OK,
                MessageBoxImage.Error);
            return;
        }

        var arguments = $"--root \"{root.Replace("\"", string.Empty)}\" --wait-for-pid {Environment.ProcessId.ToString(CultureInfo.InvariantCulture)}";
        if (InstanceName is not null)
        {
            arguments += $" --instance {InstanceName}";
        }

        try
        {
            Process.Start(new ProcessStartInfo(executable)
            {
                UseShellExecute = true,
                Verb = "runas",
                Arguments = arguments,
            });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            System.Windows.MessageBox.Show(
                "已取消管理员授权，控制台继续以普通权限运行。",
                "local-gateway 控制台",
                MessageBoxButton.OK,
                MessageBoxImage.Information);
            return;
        }
        catch (Exception ex)
        {
            System.Windows.MessageBox.Show(
                "无法以管理员身份重新启动：\n" + ex.Message,
                "local-gateway 控制台",
                MessageBoxButton.OK,
                MessageBoxImage.Error);
            return;
        }

        if (Current is App app)
        {
            app.IsShuttingDown = true;
            app.Shutdown();
        }
    }

    protected override void OnExit(ExitEventArgs e)
    {
        if (_ownsMutex)
        {
            try
            {
                _singleInstanceMutex?.ReleaseMutex();
            }
            catch (ApplicationException)
            {
                // The mutex was already released during shutdown.
            }
        }

        _singleInstanceMutex?.Dispose();
        base.OnExit(e);
    }

    private static string? NormalizeInstanceName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        var normalized = new string(value
            .Where(character => char.IsLetterOrDigit(character) || character is '-' or '_')
            .Take(32)
            .ToArray());
        return normalized.Length == 0 ? null : normalized;
    }

    private static string? AskForRoot()
    {
        var dialog = new Microsoft.Win32.OpenFolderDialog
        {
            Title = "选择 local-gateway 项目目录（包含 scripts 和 config）",
            Multiselect = false,
        };

        return dialog.ShowDialog() == true && GatewayLocator.IsProjectRoot(dialog.FolderName)
            ? dialog.FolderName
            : null;
    }

    private void OnDispatcherUnhandledException(object sender, DispatcherUnhandledExceptionEventArgs e)
    {
        e.Handled = true;
        try
        {
            _viewModel?.ReportMessage("未处理的错误：" + e.Exception.Message, isError: true);
        }
        catch (Exception)
        {
            // Reporting must not throw again.
        }

        System.Windows.MessageBox.Show(
            System.Windows.Application.Current?.MainWindow,
            "发生未处理的错误：\n" + e.Exception.Message,
            "local-gateway 控制台",
            MessageBoxButton.OK,
            MessageBoxImage.Error);
    }
}
