param([string]$Url = '')
. "$PSScriptRoot\Common.ps1"

$settingsPath = Join-Path $ConfigDir 'settings.local.json'
$local = [ordered]@{}
if (Test-Path -LiteralPath $settingsPath) {
    $existing = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($property in $existing.PSObject.Properties) { $local[$property.Name] = $property.Value }
}
if (-not $Url) { $Url = [string]$Settings.SubscriptionUrl }
if (-not $Url -or $Url -notmatch '^https?://') {
    throw 'A valid http(s) subscription URL is required. Run with -Url <subscription-url>.'
}

$local['SubscriptionUrl'] = $Url.Trim()
$temporaryPath = "$settingsPath.tmp"
[IO.File]::WriteAllText($temporaryPath, (($local | ConvertTo-Json -Depth 20) + "`n"), [Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $temporaryPath -Destination $settingsPath -Force
Protect-SecretFile $settingsPath

& "$PSScriptRoot\Update-SakuraUpstream.ps1" -Force
if ($LASTEXITCODE -ne 0) { throw 'Subscription import did not produce usable nodes.' }
$status = Get-Content -LiteralPath (Join-Path $StateDir 'sakura-subscription.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Output ("Subscription imported: {0} nodes at {1}" -f $status.count, $status.updated_at)
