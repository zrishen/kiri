param([switch]$SkipUpdate)
. "$PSScriptRoot\Common.ps1"
if (-not (Test-Elevated)) { throw 'Applying the upstream requires administrator privileges.' }

$outboundsFile = Join-Path $StateDir 'sakura-outbounds.json'

if (-not $SkipUpdate) {
    if ([string]::IsNullOrWhiteSpace([string]$Settings.SubscriptionUrl)) {
        throw 'Subscription URL is not configured. Set SubscriptionUrl in config\settings.local.json or run .\scripts\Import-SakuraSubscription.ps1 first.'
    }
    & "$PSScriptRoot\Update-SakuraUpstream.ps1" -Force
    if ($LASTEXITCODE -ne 0) { throw 'Subscription refresh failed; the running configuration was not changed.' }
}
if (-not (Test-Path -LiteralPath $outboundsFile)) {
    throw 'Embedded subscription is not imported. Run .\scripts\Import-SakuraSubscription.ps1 first.'
}
$embedded = Get-Content -LiteralPath $outboundsFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ([int]$embedded.count -lt 1) { throw 'Embedded subscription contains no nodes.' }

$configPath = Join-Path $ConfigDir 'config.json'
$backupPath = Join-Path $StateDir 'config.before-upstream.json'
if (Test-Path -LiteralPath $configPath) { Copy-Item -LiteralPath $configPath -Destination $backupPath -Force }
try {
    & "$PSScriptRoot\Generate-Config.ps1" | Out-Null
    $generated = Get-Content -LiteralPath (Join-Path $StateDir 'upstream.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($generated.Mode -ne 'split') {
        throw "Generated config selected $($generated.Mode), expected split."
    }
} catch {
    if (Test-Path -LiteralPath $backupPath) { Copy-Item -LiteralPath $backupPath -Destination $configPath -Force }
    throw
}

$runtimePath = Join-Path $StateDir 'runtime.json'
$runtime = Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8 | ConvertFrom-Json
$core = Get-Process -Id $runtime.CorePid -ErrorAction Stop
if ($core.Path -ne (Join-Path $Root 'bin\sing-box.exe') -or
    $core.StartTime.ToUniversalTime().Ticks.ToString() -ne [string]$runtime.CoreStartTicks) {
    throw 'Core PID identity changed; refusing to stop it.'
}
$oldPid = $core.Id
Stop-Process -Id $oldPid -Force

$deadline = (Get-Date).AddSeconds(40)
$newPid = $null
do {
    Start-Sleep -Milliseconds 500
    try {
        $new = Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        if ($new.CorePid -and $new.CorePid -ne $oldPid -and (Test-TcpPort '127.0.0.1' $Settings.MixedPort)) {
            $newPid = [int]$new.CorePid
            break
        }
    } catch { }
} while ((Get-Date) -lt $deadline)
if (-not $newPid) { throw 'Core did not restart within 40 seconds.' }

& "$PSScriptRoot\Restart-Gateway.ps1"
if ($LASTEXITCODE -ne 0) { throw 'Core switched, but the gateway restart failed. Run .\scripts\Restart-Gateway.bat manually.' }
Start-Sleep -Seconds 2
$mode = Get-Content -LiteralPath (Join-Path $StateDir 'mode.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($mode.foreign -ne 'subscription') {
    Write-Warning "Gateway has not reported the foreign upstream yet: $($mode.foreign)"
}

Write-StateJson (Join-Path $StateDir 'upstream-apply.json') @{Ok=$true;Mode='split';OldCorePid=$oldPid;NewCorePid=$newPid;At=(Get-Date -Format o)}
Write-Output ("Sakura foreign upstream applied. Core PID {0} -> {1}." -f $oldPid, $newPid)
