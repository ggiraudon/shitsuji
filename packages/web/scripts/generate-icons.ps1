# Regenerates the install icons from the shitsuji glyph (U+57F7, S68).
#
# System.Drawing is Windows-only, so run this on Windows:
#   pnpm --filter @shitsuji/web icons
# The PNGs are committed, so builds and CI only copy them.
param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\public')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$accent = [System.Drawing.ColorTranslator]::FromHtml('#7a3e00')
$cream = [System.Drawing.ColorTranslator]::FromHtml('#fffdf8')
# The shitsuji glyph (U+57F7), built from its code point so Windows PowerShell reads this file as plain ASCII.
$glyph = [string][char]0x57f7

function Get-InkBounds {
  param([System.Drawing.Bitmap]$Bitmap)

  $minX = $Bitmap.Width
  $minY = $Bitmap.Height
  $maxX = -1
  $maxY = -1
  for ($y = 0; $y -lt $Bitmap.Height; $y++) {
    for ($x = 0; $x -lt $Bitmap.Width; $x++) {
      $pixel = $Bitmap.GetPixel($x, $y)
      if ($pixel.R -ge 200 -and $pixel.G -ge 190 -and $pixel.B -ge 180) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  if ($maxX -lt 0) { throw 'The icon has no glyph pixels.' }
  return @{
    X = $minX
    Y = $minY
    Width = $maxX - $minX + 1
    Height = $maxY - $minY + 1
  }
}

function New-Icon {
  param(
    [int]$Size,
    [double]$InkFraction,
    [string]$Name
  )

  $bitmap = New-Object System.Drawing.Bitmap($Size, $Size)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  try {
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $graphics.Clear($accent)

    $family = New-Object System.Drawing.FontFamily('Yu Gothic')
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $format = New-Object System.Drawing.StringFormat
    $brush = New-Object System.Drawing.SolidBrush($cream)
    try {
      # AddString lays the glyph out on the font's line box; GetBounds gives the real ink box.
      $path.AddString($glyph, $family, [int][System.Drawing.FontStyle]::Bold, [single]$Size, (New-Object System.Drawing.PointF(0, 0)), $format)
      $ink = $path.GetBounds()
      $target = $Size * $InkFraction
      $scale = [Math]::Min($target / $ink.Width, $target / $ink.Height)

      # Move the ink's centre to the icon's centre and scale it into the safe box.
      $graphics.TranslateTransform($Size / 2.0, $Size / 2.0)
      $graphics.ScaleTransform($scale, $scale)
      $graphics.TranslateTransform(-($ink.X + $ink.Width / 2.0), -($ink.Y + $ink.Height / 2.0))
      $graphics.FillPath($brush, $path)
    } finally {
      $brush.Dispose()
      $format.Dispose()
      $path.Dispose()
      $family.Dispose()
    }

    $bitmap.Save((Join-Path $OutDir $Name), [System.Drawing.Imaging.ImageFormat]::Png)
  } finally {
    $graphics.Dispose()
    $bitmap.Dispose()
  }

  # Check the result from its pixels: the ink must be centred and inside its safe box.
  $check = New-Object System.Drawing.Bitmap((Join-Path $OutDir $Name))
  try {
    $bounds = Get-InkBounds -Bitmap $check
  } finally {
    $check.Dispose()
  }
  $centreX = $bounds.X + ($bounds.Width - 1) / 2.0
  $centreY = $bounds.Y + ($bounds.Height - 1) / 2.0
  $margin = $Size * (1 - $InkFraction) / 2
  if ([Math]::Abs($centreX - ($Size - 1) / 2.0) -gt 1.5 -or [Math]::Abs($centreY - ($Size - 1) / 2.0) -gt 1.5) {
    throw "$Name is off centre: ink at ($centreX, $centreY), icon centre $((($Size - 1) / 2.0)), $((($Size - 1) / 2.0))"
  }
  if ($bounds.X -lt $margin - 2 -or $bounds.Y -lt $margin - 2 -or ($bounds.X + $bounds.Width) -gt $Size - $margin + 2 -or ($bounds.Y + $bounds.Height) -gt $Size - $margin + 2) {
    throw "$Name's glyph leaves its $([Math]::Round($InkFraction * 100))% safe box."
  }
  Write-Output "$Name`: ink $($bounds.Width)x$($bounds.Height) at ($($bounds.X), $($bounds.Y)), centre ($centreX, $centreY)"
}

New-Icon -Size 192 -InkFraction 0.8 -Name 'icon-192.png'
New-Icon -Size 512 -InkFraction 0.8 -Name 'icon-512.png'
New-Icon -Size 512 -InkFraction 0.6 -Name 'icon-maskable-512.png'
New-Icon -Size 180 -InkFraction 0.8 -Name 'apple-touch-icon.png'
