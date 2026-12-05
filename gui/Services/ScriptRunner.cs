using System.Diagnostics;
using System.IO;
using System.Text;

namespace LocalGateway.Gui.Services;

public sealed record ScriptResult(
    int ExitCode,
    bool TimedOut,
    string? LastLine,
    string? LastStandardOutput,
    string? LastStandardError);

/// <summary>
/// Executes the existing PowerShell control scripts. Command text is passed as
/// an EncodedCommand so Chinese node names and URLs survive quoting, and UTF-8
/// is forced for both PowerShell and any Python child process.
/// </summary>
public sealed class ScriptRunner
{
    private const string EncodingPrelude =
        "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);"
        + "$OutputEncoding=[System.Text.UTF8Encoding]::new($false);"
        + "$ProgressPreference='SilentlyContinue';";

    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Action<string> _log;
    private readonly string _powershell;
    private readonly string _root;
    private readonly string _scriptDirectory;

    public ScriptRunner(string root, Action<string> log)
    {
        _root = root;
        _scriptDirectory = Path.Combine(root, "scripts");
        _powershell = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.System),
            @"WindowsPowerShell\v1.0\powershell.exe");
        _log = log;
    }

    public async Task<ScriptResult> RunAsync(
        string scriptName,
        IReadOnlyList<string>? arguments,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        if (!scriptName.EndsWith(".ps1", StringComparison.OrdinalIgnoreCase)
            || scriptName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
        {
            throw new ArgumentException($"Invalid script name: {scriptName}", nameof(scriptName));
        }

        var scriptPath = Path.Combine(_scriptDirectory, scriptName);
        if (!File.Exists(scriptPath))
        {
            throw new FileNotFoundException($"找不到脚本 scripts\\{scriptName}。", scriptPath);
        }

        var command = BuildScriptCommand(scriptPath, arguments);
        _log($"$ {scriptName}{FormatArguments(arguments)}");

        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            return await RunCommandAsync(command, timeout, cancellationToken, logOutput: true)
                .ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public Task<ScriptResult> RunInlineAsync(
        string command,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        return RunCommandAsync(EncodingPrelude + command, timeout, cancellationToken, logOutput: false);
    }

    private async Task<ScriptResult> RunCommandAsync(
        string command,
        TimeSpan timeout,
        CancellationToken cancellationToken,
        bool logOutput)
    {
        var encodedCommand = Convert.ToBase64String(Encoding.Unicode.GetBytes(command));

        var startInfo = new ProcessStartInfo(_powershell)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            StandardErrorEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
            WorkingDirectory = _root,
        };
        startInfo.ArgumentList.Add("-NoProfile");
        startInfo.ArgumentList.Add("-ExecutionPolicy");
        startInfo.ArgumentList.Add("Bypass");
        startInfo.ArgumentList.Add("-EncodedCommand");
        startInfo.ArgumentList.Add(encodedCommand);
        startInfo.Environment["PYTHONIOENCODING"] = "utf-8";
        startInfo.Environment["PYTHONUTF8"] = "1";

        using var process = new Process { StartInfo = startInfo };

        var outputGate = new object();
        string? lastStandardOutput = null;
        string? lastStandardError = null;
        var stdoutDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stderrDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        void Record(string? line, bool isError)
        {
            if (line is null)
            {
                return;
            }

            var sanitized = LogSanitizer.Sanitize(line);
            if (sanitized.Length == 0)
            {
                return;
            }

            lock (outputGate)
            {
                if (isError)
                {
                    lastStandardError = sanitized;
                }
                else
                {
                    lastStandardOutput = sanitized;
                }
            }

            if (logOutput)
            {
                _log(isError ? "! " + sanitized : sanitized);
            }
        }

        process.OutputDataReceived += (_, eventArgs) =>
        {
            if (eventArgs.Data is null)
            {
                stdoutDone.TrySetResult();
                return;
            }

            Record(eventArgs.Data, isError: false);
        };
        process.ErrorDataReceived += (_, eventArgs) =>
        {
            if (eventArgs.Data is null)
            {
                stderrDone.TrySetResult();
                return;
            }

            Record(eventArgs.Data, isError: true);
        };

        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        var timedOut = false;
        using var timeoutSource = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeoutSource.CancelAfter(timeout);

        try
        {
            await process.WaitForExitAsync(timeoutSource.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            timedOut = true;
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException)
            {
                // The process already exited.
            }
            catch (System.ComponentModel.Win32Exception)
            {
                // The process could not be killed; the caller still gets a
                // timed-out result and can inspect the logs.
            }

            await process.WaitForExitAsync().ConfigureAwait(false);
        }

        await Task.WhenAny(
            Task.WhenAll(stdoutDone.Task, stderrDone.Task),
            Task.Delay(TimeSpan.FromSeconds(2))).ConfigureAwait(false);

        string? standardOutput;
        string? standardError;
        lock (outputGate)
        {
            standardOutput = lastStandardOutput;
            standardError = lastStandardError;
        }

        var lastLine = Truncate(standardError) ?? Truncate(standardOutput);
        return new ScriptResult(
            process.ExitCode,
            timedOut,
            lastLine,
            Truncate(standardOutput),
            Truncate(standardError));
    }

    private static string BuildScriptCommand(string scriptPath, IReadOnlyList<string>? arguments)
    {
        var builder = new StringBuilder(EncodingPrelude);
        builder.Append("& ").Append(QuotePowerShellString(scriptPath));
        if (arguments is not null)
        {
            foreach (var argument in arguments)
            {
                builder.Append(' ').Append(FormatPowerShellArgument(argument));
            }
        }

        builder.Append("; exit $LASTEXITCODE");
        return builder.ToString();
    }

    private static string FormatPowerShellArgument(string argument)
    {
        // PowerShell treats a quoted token as a positional string, not as a
        // parameter name. Emit validated switches such as -Node bare, and
        // quote every value.
        return IsParameterName(argument)
            ? argument
            : QuotePowerShellString(argument);
    }

    private static bool IsParameterName(string value)
    {
        if (value.Length < 2 || value[0] != '-' || !char.IsLetter(value[1]))
        {
            return false;
        }

        for (var index = 2; index < value.Length; index++)
        {
            if (!char.IsLetterOrDigit(value[index]) && value[index] != '_')
            {
                return false;
            }
        }

        return true;
    }

    private static string FormatArguments(IReadOnlyList<string>? arguments)
    {
        if (arguments is null || arguments.Count == 0)
        {
            return string.Empty;
        }

        return string.Concat(arguments.Select(argument =>
            " " + (argument.Contains(' ') ? $"\"{LogSanitizer.Sanitize(argument)}\"" : LogSanitizer.Sanitize(argument))));
    }

    private static string QuotePowerShellString(string value)
    {
        return "'" + value.Replace("'", "''") + "'";
    }

    private static string? Truncate(string? value)
    {
        if (value is null)
        {
            return null;
        }

        return value.Length > 300 ? value[..300] + "…" : value;
    }
}
