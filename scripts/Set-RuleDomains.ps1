param([Parameter(Mandatory)][string]$Payload)
. "$PSScriptRoot\Common.ps1"

$payloadPath = [IO.Path]::GetFullPath($Payload)
$tempRoot = [IO.Path]::GetFullPath((Join-Path $Root 'work\temp')).TrimEnd([IO.Path]::DirectorySeparatorChar)
if (-not $payloadPath.StartsWith($tempRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Rule payload must be inside work\temp.'
}
if (-not (Test-Path -LiteralPath $payloadPath)) {
    throw 'Rule payload is missing.'
}

try {
    $data = Get-Content -LiteralPath $payloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    throw "Rule payload is not valid JSON: $($_.Exception.Message)"
}
if (-not $data.PSObject.Properties['DirectDomains'] -or -not $data.PSObject.Properties['ForeignDomains']) {
    throw 'Rule payload must contain DirectDomains and ForeignDomains.'
}

function Get-DomainList($value, [string]$label) {
    $result = [Collections.Generic.List[string]]::new()
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in @($value)) {
        $domain = ([string]$item).Trim().Trim('.').ToLowerInvariant()
        if (-not $domain) {
            throw "$label contains an empty domain."
        }
        if ($domain.Length -gt 253 -or
            $domain -match '[\s/\\:?#@,;="''<>|*]' -or
            $domain.Contains('..') -or
            $domain.StartsWith('-') -or
            $domain.EndsWith('-')) {
            throw "$label contains an invalid domain: $domain"
        }
        if ($seen.Add($domain)) {
            $result.Add($domain)
        }
    }
    return $result.ToArray()
}

$direct = @(Get-DomainList $data.DirectDomains 'DirectDomains')
$foreign = @(Get-DomainList $data.ForeignDomains 'ForeignDomains')

$settingsPath = Join-Path $ConfigDir 'settings.local.json'
$local = [ordered]@{}
if (Test-Path -LiteralPath $settingsPath) {
    try {
        $existing = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($property in $existing.PSObject.Properties) {
            $local[$property.Name] = $property.Value
        }
    } catch {
        throw "config/settings.local.json is not valid JSON; refusing to overwrite it: $($_.Exception.Message)"
    }
}

$local['DirectDomains'] = @($direct)
$local['ForeignDomains'] = @($foreign)
$temporaryPath = "$settingsPath.tmp"
[IO.File]::WriteAllText($temporaryPath, (($local | ConvertTo-Json -Depth 20) + "`n"), [Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $temporaryPath -Destination $settingsPath -Force
Protect-SecretFile $settingsPath
Write-Output ("Rules saved: direct={0}, foreign={1}" -f $direct.Count, $foreign.Count)
