$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$ConfigDir = Join-Path $Root 'config'
function Read-ProjectSettings {
    param([string]$Path)
    return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

$Settings = Read-ProjectSettings (Join-Path $ConfigDir 'settings.json')
$localSettingsPath = Join-Path $ConfigDir 'settings.local.json'
if (Test-Path -LiteralPath $localSettingsPath) {
    $localSettings = Read-ProjectSettings $localSettingsPath
    foreach ($property in $localSettings.PSObject.Properties) {
        $Settings | Add-Member -NotePropertyName $property.Name -NotePropertyValue $property.Value -Force
    }
}
if (-not $Settings.PhysicalInterface) {
    try {
        $defaultRoute = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop |
            Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1
        $Settings.PhysicalInterface = (Get-NetAdapter -InterfaceIndex $defaultRoute.InterfaceIndex -ErrorAction Stop).Name
    } catch { }
}
if (-not $Settings.PythonPath) {
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1
    $Settings.PythonPath = if ($pythonCommand) { $pythonCommand.Source } else { 'python' }
}
$Core = Join-Path $Root 'bin\sing-box.exe'
$StateDir = Join-Path $Root 'state'
$LogDir = Join-Path $Root 'logs'
foreach ($folder in @($ConfigDir, $StateDir, $LogDir, (Join-Path $Root 'work'))) {
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
}

function Write-StateJson($Path, $Value) {
    $temporaryPath = "$Path.tmp"
    $json = $Value | ConvertTo-Json -Depth 20
    [IO.File]::WriteAllText($temporaryPath, $json, [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporaryPath -Destination $Path -Force
}

function Protect-SecretFile([string]$Path) {
    try {
        $resolved = (Resolve-Path -LiteralPath $Path).Path
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls.exe $resolved /inheritance:d | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'icacls could not disable inheritance.' }
        & icacls.exe $resolved /grant:r "${identity}:(F)" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'icacls could not grant the current user access.' }
        & icacls.exe $resolved /remove:g '*S-1-5-11' '*S-1-5-32-545' '*S-1-1-0' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'icacls could not remove broad access.' }
    } catch {
        Write-Warning "Could not restrict local settings ACL: $($_.Exception.Message)"
    }
}

function Test-Elevated {
    $taskIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]::new($taskIdentity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-TcpPort([string]$HostName, [int]$Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $pending = $client.ConnectAsync($HostName, $Port)
        if (-not $pending.Wait(1500)) { return $false }
        return $client.Connected
    } catch { return $false } finally { $client.Dispose() }
}

function Get-OtherTun {
    @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object {
        $_.Status -eq 'Up' -and $_.Name -ne $Settings.TunName -and
        ($_.InterfaceDescription -match '(?i)sing-tun|Meta Tunnel|Mihomo|Clash' -or $_.Name -in @('tun0', 'Meta'))
    })
}

function Get-OwnedProcess([string]$StateName = 'runtime.json') {
    $file = Join-Path $StateDir $StateName
    if (-not (Test-Path -LiteralPath $file)) { return $null }
    $saved = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $saved.CorePid) { return $null }
    $process = Get-Process -Id $saved.CorePid -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    try {
        if ($process.Path -ne $Core) { return $null }
        if ($process.StartTime.ToUniversalTime().Ticks.ToString() -ne [string]$saved.CoreStartTicks) { return $null }
    } catch { return $null }
    return $process
}
