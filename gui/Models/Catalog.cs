namespace LocalGateway.Gui.Models;

public sealed record NodeOption(string Tag, string Name, string Region, string Group)
{
    public string Display => string.IsNullOrWhiteSpace(Region)
        ? $"{Name}  ({Tag})"
        : $"{Name}  ·  {Region}  ({Tag})";

    public bool Matches(string filter)
    {
        if (string.IsNullOrWhiteSpace(filter))
        {
            return true;
        }

        return Name.Contains(filter, StringComparison.CurrentCultureIgnoreCase)
            || Tag.Contains(filter, StringComparison.OrdinalIgnoreCase)
            || Region.Contains(filter, StringComparison.CurrentCultureIgnoreCase)
            || Group.Contains(filter, StringComparison.OrdinalIgnoreCase);
    }
}

public sealed record RegionOption(string Region, string Code, string Group, int Count)
{
    public string Display => Count > 0 ? $"{Region}  ({Count})" : Region;
}

public sealed class GatewayCatalog
{
    public static readonly GatewayCatalog Empty = new(
        Array.Empty<NodeOption>(),
        Array.Empty<RegionOption>(),
        null);

    public GatewayCatalog(
        IReadOnlyList<NodeOption> nodes,
        IReadOnlyList<RegionOption> regions,
        DateTime? sourceWriteTimeUtc)
    {
        Nodes = nodes;
        Regions = regions;
        SourceWriteTimeUtc = sourceWriteTimeUtc;
    }

    public IReadOnlyList<NodeOption> Nodes { get; }

    public IReadOnlyList<RegionOption> Regions { get; }

    public DateTime? SourceWriteTimeUtc { get; }
}
