param(
    [string]$Node = '',
    [ValidateSet('Auto', 'Manual')]
    [string]$Mode = '',
    [ValidateSet('regions', 'all')]
    [string]$Scope = '',
    [switch]$List,
    [switch]$Status,
    [switch]$Now
)
. "$PSScriptRoot\Common.ps1"
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$outboundsFile = Join-Path $StateDir 'sakura-outbounds.json'
if (-not (Test-Path -LiteralPath $outboundsFile)) {
    throw 'Sakura subscription is not imported. Run .\scripts\Import-SakuraSubscription.ps1 first.'
}
$data = Get-Content -LiteralPath $outboundsFile -Raw -Encoding UTF8 | ConvertFrom-Json
$names = $data.names
$groups = $data.region_groups
if (-not $groups) {
    throw 'The subscription does not contain region groups; refresh it first.'
}

$stateFile = Join-Path $StateDir 'node-selection.json'
$saved = $null
if (Test-Path -LiteralPath $stateFile) {
    try {
        $saved = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        $saved = $null
    }
}

$currentMode = if ($saved -and $saved.mode) { [string]$saved.mode } else {
    if ($Settings.SakuraNodeSelectionMode) { [string]$Settings.SakuraNodeSelectionMode } else { 'auto' }
}
$currentScope = if ($saved -and $saved.scope) { [string]$saved.scope } else {
    if ($Settings.SakuraAutoScope) { [string]$Settings.SakuraAutoScope } else { 'regions' }
}
$currentNode = if ($saved -and $saved.node) { [string]$saved.node } else {
    if ($Settings.SakuraManualNode) { [string]$Settings.SakuraManualNode } else { '' }
}

$rows = @()
foreach ($item in $groups.PSObject.Properties) {
    $info = $item.Value
    foreach ($tag in @($info.nodes)) {
        $property = $names.PSObject.Properties[$tag]
        $rows += [pscustomobject]@{
            Tag = [string]$tag
            Name = if ($property) { [string]$property.Value } else { [string]$tag }
            Region = [string]$item.Name
            Group = [string]$info.group
        }
    }
}

function Get-LiveNode {
    try {
        $secret = (Get-Content -LiteralPath (Join-Path $StateDir 'controller-secret.txt') -Raw -Encoding ASCII).Trim()
        $headers = @{ Authorization = "Bearer $secret" }
        $top = Invoke-RestMethod -Uri "http://127.0.0.1:$($Settings.ControllerPort)/proxies/sakura" -Headers $headers -TimeoutSec 5
        $current = [string]$top.now
        if ($current -like 'sakura-region-*') {
            $inner = Invoke-RestMethod -Uri "http://127.0.0.1:$($Settings.ControllerPort)/proxies/$([uri]::EscapeDataString($current))" -Headers $headers -TimeoutSec 5
            $current = [string]$inner.now
        }
        return $current
    } catch {
        return ''
    }
}

function Show-Status {
    $live = Get-LiveNode
    $liveRow = $rows | Where-Object { $_.Tag -eq $live } | Select-Object -First 1
    Write-Output ("Mode: {0}" -f $currentMode)
    Write-Output ("Scope: {0}" -f $currentScope)
    if ($currentMode -eq 'manual') {
        $manualRow = $rows | Where-Object { $_.Tag -eq $currentNode } | Select-Object -First 1
        if ($manualRow) {
            Write-Output ("Manual node: {0} ({1}), {2}" -f $manualRow.Name, $manualRow.Tag, $manualRow.Region)
        } else {
            Write-Output ("Manual node: {0} (not found)" -f $currentNode)
        }
    }
    if ($liveRow) {
        Write-Output ("Live node: {0} ({1}), {2}" -f $liveRow.Name, $liveRow.Tag, $liveRow.Region)
    } elseif ($live) {
        Write-Output ("Live node: {0}" -f $live)
    } else {
        Write-Output 'Live node: controller unavailable'
    }
}

function Find-Node([string]$value) {
    $match = @($rows | Where-Object { $_.Tag -eq $value -or $_.Name -eq $value })
    if ($match.Count -eq 0) {
        throw "Unknown node: $value. Run .\scripts\Select-SakuraNode.ps1 -List to see node tags and names."
    }
    if ($match.Count -gt 1) {
        throw "Ambiguous node name: $value. Use the node tag instead."
    }
    return $match[0]
}

function Set-ControllerNode([string]$group, [string]$tag) {
    $secret = (Get-Content -LiteralPath (Join-Path $StateDir 'controller-secret.txt') -Raw -Encoding ASCII).Trim()
    $headers = @{ Authorization = "Bearer $secret"; 'Content-Type' = 'application/json' }
    $groupBody = @{ name = $tag } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$($Settings.ControllerPort)/proxies/$([uri]::EscapeDataString($group))" -Headers $headers -Body $groupBody -TimeoutSec 5 | Out-Null
    $topBody = @{ name = $group } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Put -Uri "http://127.0.0.1:$($Settings.ControllerPort)/proxies/sakura" -Headers $headers -Body $topBody -TimeoutSec 5 | Out-Null
}

if ($List) {
    $live = Get-LiveNode
    $rows | Sort-Object Region, Tag | Format-Table Tag, Name, Region, Group -AutoSize
    if ($live) {
        Write-Output ("Current node: {0}" -f $live)
    }
    exit 0
}

if ($Status -or (-not $Node -and -not $Mode -and -not $Scope -and -not $Now)) {
    Show-Status
    exit 0
}

if ($Node -and $Mode -eq 'Auto') {
    throw 'Node can only be selected in Manual mode.'
}
if ($Node) {
    $Mode = 'Manual'
}
if ($Mode -eq 'Manual' -and -not $Node -and -not $currentNode) {
    throw 'Manual mode requires -Node <tag|name>.'
}
if ($Mode -eq 'Auto' -and $Node) {
    throw 'Node can only be selected in Manual mode.'
}

$newMode = if ($Mode) { $Mode.ToLower() } else { $currentMode }
$newScope = if ($Scope) { $Scope.ToLower() } else { $currentScope }
$newNode = if ($newMode -eq 'manual') {
    if ($Node) { $Node } else { $currentNode }
} else {
    ''
}

if ($newMode -eq 'manual') {
    $match = Find-Node $newNode
    $newNode = $match.Tag
    $state = [ordered]@{
        mode = 'manual'
        scope = $newScope
        node = $match.Tag
        updated_at = (Get-Date -Format o)
    }
    [IO.File]::WriteAllText($stateFile, (($state | ConvertTo-Json) + "`n"), [Text.UTF8Encoding]::new($false))
    try {
        Set-ControllerNode $match.Group $match.Tag
        Write-Output ("Manual node set: {0} ({1}), {2}" -f $match.Name, $match.Tag, $match.Region)
    } catch {
        Write-Warning ("Selection saved, but the live controller could not apply it: {0}" -f $_.Exception.Message)
        Write-Output ("Manual node saved: {0} ({1}), {2}" -f $match.Name, $match.Tag, $match.Region)
    }
    exit 0
}

$state = [ordered]@{
    mode = 'auto'
    scope = $newScope
    node = ''
    updated_at = (Get-Date -Format o)
}
[IO.File]::WriteAllText($stateFile, (($state | ConvertTo-Json) + "`n"), [Text.UTF8Encoding]::new($false))
Write-Output ("Automatic selection enabled (scope: {0})." -f $newScope)
if ($Now) {
    Write-Output 'Running a selection scan now; this can take up to the configured scan budget.'
    Push-Location $Root
    try { & $Settings.PythonPath -B -m gateway.upstream.latency_selector --once } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'The immediate scan did not verify a node; automatic selection will retry in the background.'
    }
} else {
    Write-Output 'The running gateway will apply this within about 30 seconds.'
}
