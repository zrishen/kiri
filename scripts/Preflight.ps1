. "$PSScriptRoot\Common.ps1"
if (Get-OwnedProcess) { throw 'The main TUN is already running.' }
if (Get-OwnedProcess 'preflight.json') { Write-Output 'Preflight proxy is already running.'; exit 0 }
if (-not (Test-Path -LiteralPath (Join-Path $StateDir 'sakura-outbounds.json'))) {
    throw 'Sakura subscription is not imported. Run .\scripts\Update-SakuraUpstream.bat -Force first.'
}
& "$PSScriptRoot\Generate-Config.ps1" -ProxyOnly
$ports = @($Settings.MixedPort, $Settings.DnsPort, $Settings.ControllerPort)
foreach ($port in @($ports | Select-Object -Unique)) {
    if (Test-TcpPort '127.0.0.1' $port) { throw "Port $port is already occupied." }
}
$proxyConfig = Join-Path $ConfigDir 'config.proxy.json'
$process = Start-Process -FilePath $Core -ArgumentList @('run','-D',"`"$Root`"",'-c',"`"$proxyConfig`"") -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $LogDir 'preflight.stdout.log') -RedirectStandardError (Join-Path $LogDir 'preflight.stderr.log')
Write-StateJson (Join-Path $StateDir 'preflight.json') @{CorePid=$process.Id;CoreStartTicks=$process.StartTime.ToUniversalTime().Ticks.ToString()}
Start-Sleep -Seconds 1
if (-not (Test-TcpPort '127.0.0.1' $Settings.MixedPort)) { throw 'Preflight failed to start. See logs\preflight.stderr.log.' }
Write-Output "Preflight proxy ready on 127.0.0.1:$($Settings.MixedPort). TUN and Windows proxy were not changed."
