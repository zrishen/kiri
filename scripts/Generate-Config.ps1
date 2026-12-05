param([switch]$ProxyOnly, [string]$OutputName = '')
# -ProxyOnly exists only for shadow/unit validation and preflight. Production
# always generates config.json with the gateway TUN inbound.
. "$PSScriptRoot\Common.ps1"

$interface = Get-NetAdapter -Name $Settings.PhysicalInterface -ErrorAction SilentlyContinue
if (-not $interface -or $interface.Status -ne 'Up') {
    throw "Physical network interface is unavailable: $($Settings.PhysicalInterface). Run .\scripts\Initialize-Project.ps1 or update config\settings.local.json."
}
$secretFile = Join-Path $StateDir 'controller-secret.txt'
if (-not (Test-Path -LiteralPath $secretFile)) {
    ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')) | Set-Content -LiteralPath $secretFile -Encoding ASCII
}
$secret = (Get-Content -LiteralPath $secretFile -Raw).Trim()

$directDomains = @($Settings.DirectDomains | Where-Object { $_ })
$foreignDomains = @($Settings.ForeignDomains | Where-Object { $_ })
$directDns = ''
# Direct traffic uses the physical adapter's DNS. If Windows has no usable
# IPv4 DNS on that adapter, fall back to china-dns below.
try {
    $adapterDns = @(Get-DnsClientServerAddress -InterfaceAlias $Settings.PhysicalInterface -AddressFamily IPv4 -ErrorAction Stop |
        ForEach-Object { @($_.ServerAddresses) } |
        Where-Object { $_ -and $_ -notmatch '^127\.' } |
        Select-Object -Unique)
    if ($adapterDns.Count -gt 0) { $directDns = [string]$adapterDns[0] }
} catch { }
$directDnsServer = 'china-dns'
$dnsServers = @()
if (-not [string]::IsNullOrWhiteSpace($directDns)) {
    $dnsServers += @{type='udp'; tag='direct-dns'; server=$directDns; server_port=53; detour='direct'}
    $directDnsServer = 'direct-dns'
}
$dnsServers += @{type='udp'; tag='china-dns'; server='223.5.5.5'; server_port=53; detour='direct'}
if ($foreignDomains.Count -gt 0) {
    $dnsServers += @{type='https'; tag='remote-dns'; server='1.1.1.1'; server_port=443; path='/dns-query'; tls=@{enabled=$true; server_name='cloudflare-dns.com'}; detour='sakura'}
}
$dnsRules = @(@{query_type=@('AAAA'); action='predefined'; rcode='NOERROR'})
$dnsRules += @{clash_mode='Direct'; action='route'; server=$directDnsServer}
if ($directDomains.Count -gt 0) {
    $dnsRules += @{domain_suffix=$directDomains; action='route'; server=$directDnsServer}
}
if ($foreignDomains.Count -gt 0) {
    $dnsRules += @{domain_suffix=$foreignDomains; action='route'; server='remote-dns'}
}
$dnsRules += @{domain_suffix=@('lan','local','arpa'); action='route'; server=$directDnsServer}

$outbounds = @(
    @{type='direct'; tag='direct'; bind_interface=$Settings.PhysicalInterface; domain_resolver=@{server=$directDnsServer}}
)
$routeRules = @(
    @{inbound=@('dns-in'); action='hijack-dns'},
    @{port=53; action='hijack-dns'},
    @{action='sniff'; timeout='300ms'}
)
# Direct mode wins over both lists; in Rule mode the direct list wins over the
# foreign list, and an unlisted domain falls through to the domestic upstream.
$routeRules += @{clash_mode='Direct'; action='route'; outbound='direct'}
if ($directDomains.Count -gt 0) {
    $routeRules += @{domain_suffix=$directDomains; action='route'; outbound='direct'}
}
if ($foreignDomains.Count -gt 0) {
    $routeRules += @{domain_suffix=$foreignDomains; action='route'; outbound='sakura'}
}
$routeRules += @{ip_is_private=$true; action='route'; outbound='direct'}
$routeRules += @{domain_suffix=@('lan','local'); action='route'; outbound='direct'}

$upstreamFile = Join-Path $StateDir 'sakura-outbounds.json'
if (-not (Test-Path -LiteralPath $upstreamFile)) {
    throw 'Sakura subscription is required. Run .\scripts\Update-SakuraUpstream.bat -Force (or .\scripts\Import-SakuraSubscription.ps1) first.'
}
$candidate = $null
$candidateValid = $false
try {
    $candidate = Get-Content -LiteralPath $upstreamFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $candidateOutbounds = @($candidate.outbounds)
    $hasGroup = @($candidateOutbounds | Where-Object { $_.tag -eq 'sakura' }).Count -gt 0
    $candidateValid = $candidateOutbounds.Count -ge 2 -and $hasGroup
} catch {
    $candidateValid = $false
}
if (-not $candidateValid) {
    throw 'Sakura subscription is present but invalid; keeping config/config.json untouched.'
}

$runtimeFile = Join-Path $StateDir 'sakura-outbounds.runtime.json'
$rendered = $false
try {
    $endpointArgs = @('-B', '-m', 'gateway.upstream.endpoint_catalog',
                      '--input', $upstreamFile, '--output', $runtimeFile,
                      '--settings', (Join-Path $ConfigDir 'settings.json'))
    Push-Location $Root
    try { & $Settings.PythonPath @endpointArgs | Out-Null } finally { Pop-Location }
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $runtimeFile)) {
        $candidate = Get-Content -LiteralPath $runtimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $renderedOutbounds = @($candidate.outbounds)
        $renderedGroup = @($renderedOutbounds | Where-Object { $_.tag -eq 'sakura' }).Count -gt 0
        $rendered = $renderedOutbounds.Count -ge 2 -and $renderedGroup
    }
} catch {
    $rendered = $false
}

if (-not $rendered) {
    # Endpoint probing is network-dependent and can fail during boot or a
    # brief DNS outage. Reuse the last good rendered outbounds instead.
    try {
        $cached = Get-Content -LiteralPath $runtimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $cachedOutbounds = @($cached.outbounds)
        $cachedGroup = @($cachedOutbounds | Where-Object { $_.tag -eq 'sakura' }).Count -gt 0
        if ($cachedOutbounds.Count -ge 2 -and $cachedGroup) {
            $candidate = $cached
            $rendered = $true
            Write-Warning 'Endpoint rendering failed; using cached runtime outbounds.'
        }
    } catch {
        $rendered = $false
    }
}
if (-not $rendered) {
    throw 'Endpoint candidate rendering failed with no usable cached runtime; keeping config/config.json untouched.'
}
$embeddedUpstream = $candidate
# A node connection must leave on the real adapter. Otherwise Windows can
# route it back into the gateway TUN, proxying the proxy connection twice.
foreach ($outbound in @($embeddedUpstream.outbounds)) {
    if ($outbound.type -notin @('selector', 'urltest')) {
        $outbound | Add-Member -NotePropertyName bind_interface -NotePropertyValue $Settings.PhysicalInterface -Force
    }
    $outbounds += $outbound
}

$domestic = $Settings.DomesticUpstream
if (-not $domestic -or [string]::IsNullOrWhiteSpace([string]$domestic.type)) {
    throw 'DomesticUpstream is required as the domestic fallback.'
}
if ($domestic.type -in @('selector', 'urltest')) {
    throw 'DomesticUpstream must be a single outbound, not a selector or urltest group.'
}
$existingTags = @($outbounds | ForEach-Object { [string]$_.tag })
if ($existingTags -contains 'domestic') {
    throw 'DomesticUpstream tag conflicts with an existing outbound: domestic'
}
$domestic | Add-Member -NotePropertyName tag -NotePropertyValue 'domestic' -Force
$domestic | Add-Member -NotePropertyName bind_interface -NotePropertyValue $Settings.PhysicalInterface -Force
$domestic | Add-Member -NotePropertyName domain_resolver -NotePropertyValue @{server='china-dns'} -Force
$outbounds += $domestic
$finalOutbound = 'domestic'
$defaultResolver = if ($foreignDomains.Count -gt 0) { 'remote-dns' } else { 'china-dns' }

$defaultMode = 'Rule'
$proxyModeFile = Join-Path $StateDir 'proxy-mode.txt'
if (Test-Path -LiteralPath $proxyModeFile) {
    $savedMode = (Get-Content -LiteralPath $proxyModeFile -Raw).Trim()
    if ($savedMode -in @('Rule', 'Direct')) { $defaultMode = $savedMode }
}
$config = [ordered]@{
    log = @{ level = 'warn'; timestamp = $true; output = (Join-Path $LogDir 'sing-box.log') }
    dns = @{
        servers = $dnsServers
        rules = $dnsRules
        final = 'china-dns'
        reverse_mapping = $true
        strategy = 'ipv4_only'
    }
    inbounds = @(
        @{type='mixed'; tag='mixed-in'; listen='127.0.0.1'; listen_port=[int]$Settings.MixedPort},
        @{type='direct'; tag='dns-in'; listen='127.0.0.1'; listen_port=[int]$Settings.DnsPort}
    )
    outbounds = $outbounds
    route = @{
        auto_detect_interface = $true
        rules = $routeRules
        final = $finalOutbound
        default_domain_resolver = @{server=$defaultResolver}
    }
    experimental = @{
        clash_api = @{external_controller="127.0.0.1:$($Settings.ControllerPort)"; secret=$secret; default_mode=$defaultMode}
    }
}
if (-not $ProxyOnly) {
    if ([string]::IsNullOrWhiteSpace([string]$Settings.TunName)) { throw 'TunName is required for the gateway TUN.' }
    $config.inbounds = @(@{
        type='tun'; tag='tun-in'; interface_name=$Settings.TunName
        # Older Windows Bonjour versions overrun their IPv6 mask buffer for
        # non-byte-aligned prefixes. /120 also keeps the TUN peer in the subnet.
        address=@('172.31.255.1/30','fdfe:dcba:9876::1/120')
        mtu=1500; auto_route=$true; strict_route=$false; dns_mode='native'; stack='mixed'
        route_exclude_address=@('127.0.0.0/8','::1/128')
    }) + $config.inbounds
}
$name = if ($ProxyOnly) { 'config.proxy.json' } else { 'config.json' }
if ($OutputName) {
    if ([IO.Path]::GetFileName($OutputName) -ne $OutputName) { throw 'OutputName must be a file name.' }
    $name = $OutputName
}
$path = Join-Path $ConfigDir $name
$staging = Join-Path $ConfigDir ($name + '.stage')
$backupDir = Join-Path $Root 'work\rollback'
$backup = Join-Path $backupDir ($name + '.previous')
$json = $config | ConvertTo-Json -Depth 30
try {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
    [IO.File]::WriteAllText($staging, $json, [Text.UTF8Encoding]::new($false))
    Push-Location $Root
    try { & $Settings.PythonPath -B -m gateway.core.stable_json $staging } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "Could not canonicalize $name" }
    & $Core check -D $Root -c $staging
    if ($LASTEXITCODE -ne 0) { throw "sing-box rejected $name" }
    # Publish only after the staged file passes canonicalization and check.
    # A failed refresh must leave the live config/config.json untouched.
    if (Test-Path -LiteralPath $path) {
        [IO.File]::Replace($staging, $path, $backup)
    } else {
        Move-Item -LiteralPath $staging -Destination $path
    }
} finally {
    if (Test-Path -LiteralPath $staging) {
        Remove-Item -LiteralPath $staging -Force -ErrorAction SilentlyContinue
    }
}
$nodeCount = [int]$embeddedUpstream.count
Write-StateJson (Join-Path $StateDir 'upstream.json') @{
    Mode='split'
    NodeCount=$nodeCount
    DirectDomains=$directDomains.Count
    ForeignDomains=$foreignDomains.Count
    DomesticConfigured=$true
    UpdatedAt=(Get-Date -Format o)
}
Write-Output "Configuration validated: $name"
