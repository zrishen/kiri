using System.IO;
using System.Text;

namespace LocalGateway.Gui.Services;

public sealed class LogFile
{
    private const long MaxBytes = 1_000_000;
    private readonly object _gate = new();
    private readonly string _path;

    public LogFile(string root)
    {
        _path = Path.Combine(root, "logs", "gui.log");
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // The console still runs without a log file.
        }
    }

    public string FilePath => _path;

    public void Append(string line)
    {
        lock (_gate)
        {
            try
            {
                RotateIfNeeded();
                File.AppendAllText(
                    _path,
                    $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff} {LogSanitizer.Sanitize(line)}{Environment.NewLine}",
                    new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Logging must never take the console down.
            }
        }
    }

    private void RotateIfNeeded()
    {
        var info = new FileInfo(_path);
        if (info.Exists && info.Length > MaxBytes)
        {
            File.Move(_path, _path + ".1", overwrite: true);
        }
    }
}
