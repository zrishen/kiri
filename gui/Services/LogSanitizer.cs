using System.Text.RegularExpressions;

namespace LocalGateway.Gui.Services;

/// <summary>
/// Removes subscription URLs and bearer tokens before any console output is
/// shown or written to logs/gui.log.
/// </summary>
public static class LogSanitizer
{
    private static readonly Regex UrlPattern = new(
        @"https?://[^\s'""<>]+",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex BearerPattern = new(
        @"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+",
        RegexOptions.Compiled);

    public static string Sanitize(string? line)
    {
        if (string.IsNullOrEmpty(line))
        {
            return string.Empty;
        }

        var withoutUrls = UrlPattern.Replace(line, "[URL]");
        return BearerPattern.Replace(withoutUrls, "$1[REDACTED]");
    }
}
