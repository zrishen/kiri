using System.IO;

namespace LocalGateway.Gui.Services;

public static class GatewayLocator
{
    private const int SearchDepth = 6;

    public static string? Resolve(string? explicitRoot)
    {
        if (!string.IsNullOrWhiteSpace(explicitRoot))
        {
            var full = Path.GetFullPath(explicitRoot);
            return IsProjectRoot(full) ? full : null;
        }

        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        for (var depth = 0; depth < SearchDepth && directory is not null; depth++, directory = directory.Parent)
        {
            if (IsProjectRoot(directory.FullName))
            {
                return directory.FullName;
            }
        }

        var saved = ReadSavedRoot();
        return saved is not null && IsProjectRoot(saved) ? saved : null;
    }

    public static bool IsProjectRoot(string path)
    {
        try
        {
            return File.Exists(Path.Combine(path, "scripts", "Common.ps1"))
                && File.Exists(Path.Combine(path, "config", "settings.json"))
                && Directory.Exists(Path.Combine(path, "gateway"));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return false;
        }
    }

    public static void SaveRoot(string path)
    {
        try
        {
            var directory = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "local-gateway-gui");
            Directory.CreateDirectory(directory);
            File.WriteAllText(Path.Combine(directory, "root.txt"), path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Remembering the root is a convenience; failing to persist it must
            // not stop the console from opening.
        }
    }

    private static string? ReadSavedRoot()
    {
        try
        {
            var file = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "local-gateway-gui",
                "root.txt");
            if (!File.Exists(file))
            {
                return null;
            }

            var value = File.ReadAllText(file).Trim();
            return value.Length == 0 ? null : value;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
