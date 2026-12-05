param(
    [string]$OutputPath = '',
    [string]$PreviewPath = '',
    [string]$BrandPngPath = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
if (-not $OutputPath) {
    $OutputPath = Join-Path $root 'gui\Assets\local-gateway.ico'
}
if (-not $PreviewPath) {
    $PreviewPath = Join-Path $root 'work\temp\icon-preview.png'
}
if (-not $BrandPngPath) {
    $BrandPngPath = Join-Path $root 'gui\Assets\local-gateway.png'
}

function New-RoundedPath([single]$x, [single]$y, [single]$width, [single]$height, [single]$radius) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $diameter = $radius * 2
    $path.AddArc($x, $y, $diameter, $diameter, 180, 90)
    $path.AddArc($x + $width - $diameter, $y, $diameter, $diameter, 270, 90)
    $path.AddArc($x + $width - $diameter, $y + $height - $diameter, $diameter, $diameter, 0, 90)
    $path.AddArc($x, $y + $height - $diameter, $diameter, $diameter, 90, 90)
    $path.CloseFigure()
    return $path
}

function New-IconBitmap([int]$size) {
    $bitmap = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $graphics.Clear([System.Drawing.Color]::Transparent)

    $inset = [single]($size * 0.02)
    $side = [single]($size - 2 * $inset)
    $radius = [single]($size * 0.23)
    $path = New-RoundedPath $inset $inset $side $side $radius
    $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $rect,
        [System.Drawing.Color]::FromArgb(255, 59, 130, 246),
        [System.Drawing.Color]::FromArgb(255, 29, 78, 216),
        45.0)
    $graphics.FillPath($brush, $path)

    # A soft top highlight keeps the tile from looking flat at large sizes.
    $highlightPath = New-RoundedPath $inset ($inset + 1) $side ($side * 0.52) $radius
    $highlight = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.RectangleF(0, 0, $size, ($size * 0.55))),
        [System.Drawing.Color]::FromArgb(38, 255, 255, 255),
        [System.Drawing.Color]::FromArgb(0, 255, 255, 255),
        90.0)
    $graphics.FillPath($highlight, $highlightPath)

    $center = [single]($size / 2)
    $orbit = [single]($size * 0.275)
    $centerDot = [single]($size * 0.105)
    $outerDot = [single]($size * 0.072)
    $lineWidth = [single]([Math]::Max(1.2, $size * 0.048))

    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(244, 255, 255, 255), $lineWidth)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(250, 255, 255, 255))
    $angles = @(-90.0, 30.0, 150.0)
    $points = @()
    foreach ($angle in $angles) {
        $radians = $angle * [Math]::PI / 180.0
        $x = [single]($center + [Math]::Cos($radians) * $orbit)
        $y = [single]($center + [Math]::Sin($radians) * $orbit)
        $points += New-Object System.Drawing.PointF($x, $y)
        $graphics.DrawLine($pen, $center, $center, $x, $y)
    }

    foreach ($point in $points) {
        $graphics.FillEllipse($white, $point.X - $outerDot, $point.Y - $outerDot, $outerDot * 2, $outerDot * 2)
    }
    $graphics.FillEllipse($white, $center - $centerDot, $center - $centerDot, $centerDot * 2, $centerDot * 2)

    $pen.Dispose()
    $white.Dispose()
    $brush.Dispose()
    $highlight.Dispose()
    $path.Dispose()
    $highlightPath.Dispose()
    $graphics.Dispose()
    return $bitmap
}

$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$images = @()
foreach ($size in $sizes) {
    $bitmap = New-IconBitmap $size
    $stream = New-Object System.IO.MemoryStream
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    $images += [pscustomobject]@{ Size = $size; Bytes = $stream.ToArray() }
    $stream.Dispose()
    $bitmap.Dispose()
}

$outputDirectory = Split-Path -Parent $OutputPath
if ($outputDirectory -and -not (Test-Path -LiteralPath $outputDirectory)) {
    New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
}

$file = [System.IO.File]::Open($OutputPath, [System.IO.FileMode]::Create)
$writer = New-Object System.IO.BinaryWriter($file)
$writer.Write([uint16]0)
$writer.Write([uint16]1)
$writer.Write([uint16]$images.Count)

$offset = 6 + 16 * $images.Count
foreach ($image in $images) {
    $dimension = if ($image.Size -ge 256) { 0 } else { $image.Size }
    $writer.Write([byte]$dimension)
    $writer.Write([byte]$dimension)
    $writer.Write([byte]0)
    $writer.Write([byte]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]32)
    $writer.Write([uint32]$image.Bytes.Length)
    $writer.Write([uint32]$offset)
    $offset += $image.Bytes.Length
}
foreach ($image in $images) {
    $writer.Write($image.Bytes)
}
$writer.Dispose()
$file.Dispose()

$previewDirectory = Split-Path -Parent $PreviewPath
if ($PreviewPath -and $previewDirectory -and -not (Test-Path -LiteralPath $previewDirectory)) {
    New-Item -ItemType Directory -Path $previewDirectory -Force | Out-Null
}
if ($PreviewPath) {
    $preview = New-IconBitmap 256
    $preview.Save($PreviewPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $preview.Dispose()
}

# A standalone PNG is used by the in-window brand mark. WPF picks the first
# frame when an .ico is used as an Image source, which would be the 16px
# variant, so the brand image is rendered from a full-size bitmap instead.
if ($BrandPngPath) {
    $brandDirectory = Split-Path -Parent $BrandPngPath
    if ($brandDirectory -and -not (Test-Path -LiteralPath $brandDirectory)) {
        New-Item -ItemType Directory -Path $brandDirectory -Force | Out-Null
    }
    $brand = New-IconBitmap 256
    $brand.Save($BrandPngPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $brand.Dispose()
}

Write-Output "Icon written: $OutputPath ($($images.Count) sizes)"
if ($PreviewPath) {
    Write-Output "Preview: $PreviewPath"
}
if ($BrandPngPath) {
    Write-Output "Brand PNG: $BrandPngPath"
}
