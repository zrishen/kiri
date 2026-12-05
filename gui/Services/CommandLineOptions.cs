namespace LocalGateway.Gui.Services;

public sealed record CommandLineOptions(
    string? Root,
    string? SnapshotPath,
    int WaitForPid,
    string? InstanceName)
{
    public static CommandLineOptions Parse(IReadOnlyList<string> args)
    {
        string? root = null;
        string? snapshotPath = null;
        string? instanceName = null;
        var waitForPid = 0;

        for (var i = 0; i < args.Count; i++)
        {
            switch (args[i])
            {
                case "--root" when i + 1 < args.Count:
                    root = args[++i];
                    break;
                case "--snapshot" when i + 1 < args.Count:
                    snapshotPath = args[++i];
                    break;
                case "--instance" when i + 1 < args.Count:
                    instanceName = args[++i];
                    break;
                case "--wait-for-pid" when i + 1 < args.Count && int.TryParse(args[i + 1], out var pid):
                    waitForPid = pid;
                    i++;
                    break;
            }
        }

        return new CommandLineOptions(root, snapshotPath, waitForPid, instanceName);
    }
}
