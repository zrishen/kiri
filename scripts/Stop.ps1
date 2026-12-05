. "$PSScriptRoot\Common.ps1"
$serviceStatusPath = Join-Path $StateDir 'status.json'
$serviceStatus = $null
try {
    if (Test-Path -LiteralPath $serviceStatusPath) {
        $serviceStatus = Get-Content -LiteralPath $serviceStatusPath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
} catch { }
if ($serviceStatus) {
    if ($serviceStatus.ServiceVersion -ge 2) {
        Set-Content -LiteralPath (Join-Path $StateDir 'service.stop') -Value 'manual-stop' -Encoding ASCII
        $serviceDeadline = (Get-Date).AddSeconds(30)
        $stopped = $false
        while ((Get-Date) -lt $serviceDeadline) {
            $current = $null
            try {
                if (Test-Path -LiteralPath $serviceStatusPath) {
                    $current = Get-Content -LiteralPath $serviceStatusPath -Raw -Encoding UTF8 | ConvertFrom-Json
                }
            } catch { }
            if ($current -and $current.Phase -eq 'stopped') { $stopped = $true; break }
            $supervisorAlive = $false
            if ($current -and $current.SupervisorPid) {
                $supervisorAlive = [bool](Get-Process -Id ([int]$current.SupervisorPid) -ErrorAction SilentlyContinue)
            }
            if ($current -and -not $supervisorAlive -and -not (Test-TcpPort '127.0.0.1' $Settings.PublicPort)) {
                $stopped = $true
                break
            }
            Start-Sleep -Milliseconds 250
        }
        if (-not $stopped -or (Test-TcpPort '127.0.0.1' $Settings.PublicPort)) {
            throw 'Service did not stop in time. See logs\service.log.'
        }
        Write-Output 'Unified service stopped for this session. Run .\scripts\Start.bat or next Windows logon starts it again.'
        exit 0
    }
}
Set-Content -LiteralPath (Join-Path $StateDir 'stop.request') -Value 'stop' -Encoding ASCII
$deadline = (Get-Date).AddSeconds(15)
while ((Test-TcpPort '127.0.0.1' $Settings.ControllerPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
if (Test-TcpPort '127.0.0.1' $Settings.ControllerPort) {
    $preflight = Get-OwnedProcess 'preflight.json'
    if (-not $preflight) { throw 'Service did not stop in time. Check logs\service.log.' }
}
$preflight = Get-OwnedProcess 'preflight.json'
if ($preflight) { Stop-Process -Id $preflight.Id -Force }
Write-Output 'Gateway sing-box stopped. Network traffic returns to the system routing table.'
