<#
.SYNOPSIS
  Downloads an ffmpeg.exe that can do SRT and puts it next to audiostack-link.exe.

.DESCRIPTION
  AudioStack Link uses ffmpeg to capture, encode and send the audio. Not every
  ffmpeg build includes SRT. This script fetches a build that does: the win64
  GPL build from https://github.com/BtbN/FFmpeg-Builds, newest release branch.

  The download is about 200 MB. Only ffmpeg.exe is kept.

.PARAMETER Destination
  Folder to put ffmpeg.exe in. Default: the folder of audiostack-link.exe.

.PARAMETER Branch
  ffmpeg release branch to use, for example 9.1. Default: the newest one.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\fetch-ffmpeg.ps1
#>
[CmdletBinding()]
param(
  [string]$Destination = "",
  [string]$Branch = ""
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 draws a progress bar that makes downloads many times slower.
$ProgressPreference = "SilentlyContinue"
# Windows PowerShell 5.1 does not offer TLS 1.2 by default. GitHub requires it.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$onWindows = ($env:OS -eq "Windows_NT")
$headers = @{ "User-Agent" = "audiostack-link-setup" }

# Where to put it: next to audiostack-link.exe.
if (-not $Destination) {
  $here = $PSScriptRoot
  $parent = Split-Path -Parent $here
  if (Test-Path (Join-Path $here "audiostack-link.exe")) { $Destination = $here }
  elseif ($parent -and (Test-Path (Join-Path $parent "audiostack-link.exe"))) { $Destination = $parent }
  else { $Destination = $here }
}
New-Item -ItemType Directory -Force -Path $Destination | Out-Null
$target = Join-Path $Destination "ffmpeg.exe"

Write-Host "Looking up the newest ffmpeg build..."
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest" -Headers $headers

# Release-branch builds are named like ffmpeg-n9.1-latest-win64-gpl-9.1.zip.
$pattern = '^ffmpeg-n(\d+)\.(\d+)-latest-win64-gpl-\d+\.\d+\.zip$'
$candidates = @()
foreach ($asset in $release.assets) {
  $m = [regex]::Match($asset.name, $pattern)
  if ($m.Success) {
    $candidates += [pscustomobject]@{
      Asset   = $asset
      Version = [version]("{0}.{1}" -f $m.Groups[1].Value, $m.Groups[2].Value)
    }
  }
}
if ($Branch) {
  $candidates = @($candidates | Where-Object { $_.Version -eq [version]$Branch })
  if ($candidates.Count -eq 0) { throw "There is no win64 GPL build for ffmpeg $Branch in the newest BtbN release." }
}
$pick = $candidates | Sort-Object Version -Descending | Select-Object -First 1
if ($pick) {
  $asset = $pick.Asset
} else {
  # No release branch found (the naming may have changed): take the development build.
  $asset = $release.assets | Where-Object { $_.name -eq "ffmpeg-master-latest-win64-gpl.zip" } | Select-Object -First 1
  if (-not $asset) { throw "No win64 GPL build was found in the newest BtbN release. Download an ffmpeg with libsrt by hand and put ffmpeg.exe in $Destination." }
}

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ("audiostack-ffmpeg-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
try {
  $zip = Join-Path $tempDir $asset.name
  $sizeMb = [math]::Round($asset.size / 1MB)
  Write-Host "Downloading $($asset.name) ($sizeMb MB). This takes a few minutes..."
  Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -Headers $headers -UseBasicParsing

  # Check the download against the checksum list of the same release.
  $sums = $release.assets | Where-Object { $_.name -eq "checksums.sha256" } | Select-Object -First 1
  if ($sums) {
    $sumFile = Join-Path $tempDir "checksums.sha256"
    Invoke-WebRequest -Uri $sums.browser_download_url -OutFile $sumFile -Headers $headers -UseBasicParsing
    $expected = $null
    foreach ($line in Get-Content $sumFile) {
      $parts = $line -split '\s+', 2
      if ($parts.Count -eq 2 -and $parts[1].TrimStart('*').Trim() -eq $asset.name) { $expected = $parts[0].ToLower() }
    }
    if (-not $expected) { throw "The checksum list has no entry for $($asset.name)." }
    $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLower()
    if ($actual -ne $expected) { throw "The download is damaged: its checksum does not match. Run the script again." }
    Write-Host "Checksum OK."
  } else {
    Write-Warning "This release has no checksum list. The download was not verified."
  }

  Write-Host "Unpacking ffmpeg.exe..."
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($zip)
  try {
    $entry = $archive.Entries | Where-Object { $_.FullName -match '(^|/)bin/ffmpeg\.exe$' } | Select-Object -First 1
    if (-not $entry) { throw "ffmpeg.exe was not found inside $($asset.name)." }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
  } finally {
    $archive.Dispose()
  }
} finally {
  Remove-Item -Recurse -Force $tempDir -ErrorAction SilentlyContinue
}

if ($onWindows) {
  # ffmpeg lists the protocols it supports, one per line. srt must be among them.
  $protocols = & $target -hide_banner -protocols 2>$null
  if (-not ($protocols | Where-Object { $_.Trim() -eq "srt" })) {
    throw "The downloaded ffmpeg has no SRT support. Please report this; meanwhile use another ffmpeg build with libsrt."
  }
  $version = (& $target -hide_banner -version | Select-Object -First 1)
  Write-Host "Installed: $version"
}
Write-Host "ffmpeg.exe is in $Destination"
Write-Host "Start audiostack-link.exe now, or press Start streaming if it is already open."
