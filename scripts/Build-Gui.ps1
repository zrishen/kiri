param(
    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',
    [switch]$SelfContained,
    [string]$OutputDirectory = ''
)
. "$PSScriptRoot\Common.ps1"

$project = Join-Path $Root 'gui\LocalGateway.Gui.csproj'
if (-not (Test-Path -LiteralPath $project)) {
    throw "GUI project not found: $project"
}
$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $dotnet) {
    throw 'The .NET 8 SDK is required to build the GUI. Install it from https://dotnet.microsoft.com/download/dotnet/8.0.'
}
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $Root 'work\gui\publish'
}

$publishArguments = @(
    'publish', $project,
    '-c', $Configuration,
    '-r', 'win-x64',
    '--nologo',
    '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:DebugType=None',
    '-p:DebugSymbols=false',
    '-o', $OutputDirectory
)
if ($SelfContained) {
    # Single-file compression is only supported for self-contained bundles.
    $publishArguments += @('--self-contained', 'true', '-p:EnableCompressionInSingleFile=true')
} else {
    $publishArguments += @('--self-contained', 'false')
}

& $dotnet.Source @publishArguments
if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish failed with exit code $LASTEXITCODE."
}

$exe = Join-Path $OutputDirectory 'LocalGateway.Gui.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    throw "Build completed but $exe was not produced."
}

Write-Output "GUI built: $exe"
if ($SelfContained) {
    Write-Output 'Self-contained build; the target machine does not need a separate .NET runtime.'
} else {
    Write-Output 'Framework-dependent build; requires the .NET 8 Desktop Runtime (installed with the SDK).'
    Write-Output 'Use -SelfContained to produce a runtime-bundled exe. That restore needs NuGet access or a complete local package cache.'
}
Write-Output 'The console calls the existing scripts in scripts\ and does not replace the CLI wrappers.'
