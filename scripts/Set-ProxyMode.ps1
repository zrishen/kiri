param(
    [ValidateSet('On', 'Off', 'Rule', 'Direct')]
    [string]$Mode = 'Off'
)
. "$PSScriptRoot\Common.ps1"
$target = if ($Mode -in @('Off', 'Direct')) { 'Direct' } else { 'Rule' }
$secret = (Get-Content -LiteralPath (Join-Path $StateDir 'controller-secret.txt') -Raw -Encoding ASCII).Trim()
$headers = @{ Authorization = "Bearer $secret"; 'Content-Type' = 'application/json' }
$body = @{ mode = $target } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Patch -Uri "http://127.0.0.1:$($Settings.ControllerPort)/configs" -Headers $headers -Body $body -TimeoutSec 5 | Out-Null
$actual = (Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$($Settings.ControllerPort)/configs" -Headers $headers -TimeoutSec 5).mode
if ([string]$actual -ne $target) {
    throw "Core mode did not change to $target (got $actual)."
}
[IO.File]::WriteAllText((Join-Path $StateDir 'proxy-mode.txt'), $target, [Text.UTF8Encoding]::new($false))
Write-Output "Proxy mode: $target"
