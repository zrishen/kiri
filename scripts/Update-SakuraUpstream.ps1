param([int]$MaxAgeHours = 12, [switch]$Force, [switch]$IncludeMultiplier)
. "$PSScriptRoot\Common.ps1"

if ([string]::IsNullOrWhiteSpace([string]$Settings.SubscriptionUrl)) {
    [Console]::Error.WriteLine('Subscription URL is not configured. Set SubscriptionUrl in config\settings.local.json or run .\scripts\Import-SakuraSubscription.ps1 -Url <subscription-url>.')
    exit 1
}
$pythonArgs = @('-B', '-m', 'gateway.upstream.sakura_subscription',
                '--max-age-hours', [string]$MaxAgeHours)
if ($Force) { $pythonArgs += '--force' }
if ($IncludeMultiplier) { $pythonArgs += '--include-multiplier' }
Push-Location $Root
try { & $Settings.PythonPath @pythonArgs } finally { Pop-Location }
exit $LASTEXITCODE