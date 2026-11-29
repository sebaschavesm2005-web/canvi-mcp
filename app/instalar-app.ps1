# Crea el icono de Canvi y los accesos directos en el escritorio y en el menu Inicio.
# Uso: powershell -ExecutionPolicy Bypass -File app\instalar-app.ps1
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$ico = Join-Path $here 'canvi.ico'

if (-not (Test-Path $ico)) {
  Add-Type -AssemblyName System.Drawing
  $bmp = New-Object System.Drawing.Bitmap 256, 256
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 56
  $path.AddArc(0, 0, $r, $r, 180, 90); $path.AddArc(256 - $r, 0, $r, $r, 270, 90)
  $path.AddArc(256 - $r, 256 - $r, $r, $r, 0, 90); $path.AddArc(0, 256 - $r, $r, $r, 90, 90)
  $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(91, 77, 232))), $path)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 32
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  $g.DrawArc($pen, 68, 68, 120, 120, 45, 270)
  $g.Dispose()
  # ICO con una sola imagen PNG de 256 px (Windows Vista en adelante la acepta)
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $png = $ms.ToArray()
  $fs = [System.IO.File]::Create($ico)
  $w = New-Object System.IO.BinaryWriter $fs
  $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]1)
  $w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$png.Length); $w.Write([uint32]22)
  $w.Write($png); $w.Close()
}

$shell = New-Object -ComObject WScript.Shell
$destinos = @(
  [Environment]::GetFolderPath('Desktop'),
  (Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs')
)
foreach ($d in $destinos) {
  $lnk = $shell.CreateShortcut((Join-Path $d 'Canvi.lnk'))
  $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
  $lnk.Arguments = '"' + (Join-Path $here 'Canvi.vbs') + '"'
  $lnk.WorkingDirectory = Split-Path $here
  $lnk.IconLocation = $ico
  $lnk.Description = 'Canvi, editor de disenos'
  $lnk.Save()
  Write-Output "Acceso directo: $(Join-Path $d 'Canvi.lnk')"
}
