<#
.SYNOPSIS
  Tests the Windows installer of AudioStack Link on a real Windows.

.DESCRIPTION
  Installs with the installer, streams a test tone with the installed program
  and its ffmpeg to an SRT listener on this PC, sets up the Windows service,
  updates while the service runs, and removes everything again.

  It is made for a machine that is thrown away afterwards, such as a CI
  runner: it installs and removes AudioStack Link for real, and stops a copy
  that is running. Do not run it on a studio PC.

  Needs PowerShell 7 and administrator rights.

.PARAMETER Installer
  Path of AudioStack-Link-Setup-<version>.exe.

.PARAMETER Version
  The version the installer should hold, for example 1.2.0. Not checked when empty.

.EXAMPLE
  pwsh -File installer\test.ps1 -Installer dist\AudioStack-Link-Setup-1.2.0.exe -Version 1.2.0
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [string]$Installer,
  [string]$Version = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$appName = "AudioStack Link"
$serviceName = "AudioStackLink"
$installDir = Join-Path $env:ProgramFiles $appName
$exe = Join-Path $installDir "audiostack-link.exe"
$ffmpeg = Join-Path $installDir "ffmpeg.exe"
$uninstaller = Join-Path $installDir "uninstall.exe"
$settingsDir = Join-Path $env:ProgramData $appName
$shortcut = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\$appName.lnk"
$uninstallKey = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AudioStackLink"
$servicePage = "http://127.0.0.1:8765"   # where the service has its settings page
$testPage = "http://127.0.0.1:8766"      # where the copy started by this test has it
$srtPort = 19000
$passphrase = "correct-horse-battery-staple"
$work = Join-Path ([IO.Path]::GetTempPath()) ("audiostack-link-test-" + [Guid]::NewGuid().ToString("N"))
$started = @()   # processes this test started, to stop them at the end

function Step([string]$text) { Write-Host ""; Write-Host "== $text" }
function Ok([string]$text) { Write-Host "  ok    $text" }
function Fail([string]$text) { throw "FAILED: $text" }
function Check([bool]$condition, [string]$text) { if ($condition) { Ok $text } else { Fail $text } }

# Runs a program and returns its exit code and what it printed. Works for
# audiostack-link.exe too, which is built without a console window.
function Run([string]$file, [string[]]$arguments, [int]$timeoutSeconds = 120) {
  $info = [Diagnostics.ProcessStartInfo]::new($file)
  foreach ($a in $arguments) { $info.ArgumentList.Add($a) }
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($info)
  $out = $p.StandardOutput.ReadToEndAsync()
  $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($timeoutSeconds * 1000)) {
    $p.Kill($true)
    Fail "$file $($arguments -join ' ') did not finish within $timeoutSeconds seconds"
  }
  $p.WaitForExit()
  return [pscustomobject]@{ Code = $p.ExitCode; Out = $out.Result; Err = $err.Result }
}

function WaitUntil([string]$what, [int]$seconds, [scriptblock]$condition) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    $reached = $false
    try { $reached = [bool](& $condition) } catch { $reached = $false }
    if ($reached) { Ok $what; return }
    Start-Sleep -Milliseconds 500
  }
  Fail "$what (not reached within $seconds seconds)"
}

function Api([string]$method, [string]$url, $body = $null) {
  $arguments = @{ Method = $method; Uri = $url; TimeoutSec = 30 }
  if ($method -ne "GET") {
    $arguments.ContentType = "application/json"
    $arguments.Body = if ($null -ne $body) { $body | ConvertTo-Json -Compress } else { "{}" }
  }
  return Invoke-RestMethod @arguments
}

# Start-Process joins its arguments with spaces and adds no quotes of its own.
function Quoted([string]$text) { if ($text -match '\s') { return '"' + $text + '"' } else { return $text } }

function RunInstaller([string[]]$arguments, [string]$what) {
  $p = Start-Process -FilePath $Installer -ArgumentList $arguments -Wait -PassThru
  Check ($p.ExitCode -eq 0) "$what (exit code $($p.ExitCode))"
}

function ServiceStatus() {
  $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($service) { return [string]$service.Status }
  return ""
}

function ShowFile([string]$path, [int]$lines = 60) {
  if (Test-Path $path) {
    Write-Host "--- $path (last $lines lines)"
    Get-Content $path -Tail $lines | ForEach-Object { Write-Host "    $_" }
  }
}

$identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Run this from a terminal opened with 'Run as administrator'."
}
$Installer = (Resolve-Path $Installer).Path
New-Item -ItemType Directory -Force -Path $work | Out-Null
$failed = $false

try {
  Step "Install without the service"
  Write-Host "Installer: $Installer ($([math]::Round((Get-Item $Installer).Length / 1MB)) MB)"
  Check (-not (Test-Path $exe)) "nothing is installed yet"
  RunInstaller @("/S") "the installer finishes"
  foreach ($name in "audiostack-link.exe", "ffmpeg.exe", "uninstall.exe", "audiostack-link.ico", "README.txt", "LICENSES.txt") {
    Check (Test-Path (Join-Path $installDir $name)) "$name is in $installDir"
  }
  Check (Test-Path $shortcut) "the Start menu has a shortcut"
  $entry = Get-ItemProperty -Path $uninstallKey
  Check ($entry.DisplayName -eq $appName) "Windows lists it under installed apps"
  Check ($entry.InstallLocation -eq $installDir) "the install folder is recorded"
  if ($Version) { Check ($entry.DisplayVersion -eq $Version) "the listed version is $Version" }
  Check ((ServiceStatus) -eq "") "no service was set up"

  Step "The installed program"
  $result = Run $exe @("version")
  Check ($result.Code -eq 0 -and $result.Out.Trim().StartsWith($appName)) "it prints its version: $($result.Out.Trim())"
  if ($Version) { Check ($result.Out.Trim() -eq "$appName $Version") "the version is $Version" }

  Step "The ffmpeg that came with it"
  $result = Run $ffmpeg @("-hide_banner", "-version")
  Check ($result.Code -eq 0) "it runs: $(($result.Out -split "`n")[0].Trim())"
  $result = Run $ffmpeg @("-hide_banner", "-protocols")
  Check ((($result.Out + $result.Err) -split "`r?`n" | ForEach-Object { $_.Trim() }) -contains "srt") "it can do SRT"
  $result = Run $ffmpeg @("-hide_banner", "-encoders")
  foreach ($encoder in "libopus", "aac", "mp2", "s302m") {
    Check ($result.Out -match "(?m)^\s*A\S*\s+$encoder\s") "it has the $encoder encoder"
  }

  Step "Stream a test tone to an SRT listener on this PC"
  $config = Join-Path $work "config.json"
  $clientLog = Join-Path $work "client.log"
  $client = Start-Process -FilePath $exe -ArgumentList @("run", "-config", (Quoted $config), "-listen", "127.0.0.1:8766") `
    -PassThru -NoNewWindow -RedirectStandardOutput $clientLog -RedirectStandardError (Join-Path $work "client.err")
  $started += $client
  WaitUntil "the settings page answers" 30 { (Api GET "$testPage/api/state").status.state -eq "stopped" }
  $state = Api GET "$testPage/api/state"
  Check ($state.ffmpeg.srt -eq $true) "the program found an ffmpeg with SRT: $($state.ffmpeg.version)"
  Check ($state.ffmpeg.path -eq $ffmpeg) "it uses the ffmpeg next to it"
  if ($Version) { Check ($state.version -eq $Version) "the settings page reports version $Version" }
  $devices = (Api GET "$testPage/api/devices").devices
  Check ($devices[0].id -eq "test-tone") "the device list works ($($devices.Count - 1) audio device(s) besides the test tone)"

  # The listener is ffmpeg too, set up like the AudioStack server: it demands
  # encryption, and records what arrives for six seconds.
  $recording = Join-Path $work "received.ts"
  $listenerLog = Join-Path $work "listener.log"
  $listener = Start-Process -FilePath $ffmpeg -PassThru -NoNewWindow -RedirectStandardError $listenerLog -ArgumentList @(
    "-hide_banner", "-loglevel", "error", "-y", "-probesize", "50000", "-analyzeduration", "200000",
    "-f", "mpegts", "-passphrase", $passphrase, "-enforced_encryption", "1", "-mode", "listener",
    "-i", "srt://127.0.0.1:$srtPort", "-t", "6", "-c", "copy", "-f", "mpegts", (Quoted $recording))
  $started += $listener

  Api POST "$testPage/api/import" @{ text = "srt://127.0.0.1:${srtPort}?passphrase=$passphrase&latency=200" } | Out-Null
  Api PUT "$testPage/api/config" @{ device = "test-tone"; codec = "opus"; bitrateKbps = 192 } | Out-Null
  WaitUntil "the connection is imported" 10 { (Api GET "$testPage/api/state").ready -eq $true }
  Api POST "$testPage/api/start" | Out-Null
  WaitUntil "the program is on air" 60 { (Api GET "$testPage/api/state").status.state -eq "streaming" }
  WaitUntil "the meters show the tone, which is sent at -18 dBFS" 15 {
    $levels = (Api GET "$testPage/api/state").status.levels
    $levels.peakL -gt -19.5 -and $levels.peakL -lt -16.5 -and $levels.peakR -gt -19.5 -and $levels.peakR -lt -16.5
  }
  WaitUntil "the listener has its six seconds" 60 { $listener.HasExited }
  WaitUntil "the program notices that the listener left" 30 { (Api GET "$testPage/api/state").status.state -eq "reconnecting" }
  $size = if (Test-Path $recording) { (Get-Item $recording).Length } else { 0 }
  Check ($size -gt 50000) "the listener recorded $size bytes"
  $result = Run $ffmpeg @("-hide_banner", "-i", $recording, "-f", "null", "-")
  Check ($result.Err -match "Audio: opus.*48000 Hz.*stereo") "the recording is Opus, 48 kHz, stereo"

  Api POST "$testPage/api/stop" | Out-Null
  WaitUntil "the program stops on request" 15 { (Api GET "$testPage/api/state").status.state -eq "stopped" }
  Stop-Process -Id $client.Id -Force
  $client.WaitForExit(10000) | Out-Null
  Start-Sleep -Seconds 2
  $left = @(Get-Process -Name ffmpeg -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $ffmpeg })
  Check ($left.Count -eq 0) "no ffmpeg is left behind when the program is ended"

  # Whether BUILTIN\Users have an allow entry with write rights on path.
  function UsersMayWrite($path) {
    $users = New-Object System.Security.Principal.SecurityIdentifier("S-1-5-32-545")
    $write = [System.Security.AccessControl.FileSystemRights]::Write
    foreach ($rule in (Get-Acl -LiteralPath $path).Access) {
      if ($rule.AccessControlType -ne "Allow") { continue }
      $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier])
      if ($sid -eq $users -and ($rule.FileSystemRights -band $write)) { return $true }
    }
    return $false
  }

  Step "Install again, now with the service"
  RunInstaller @("/S", "/SERVICE") "the installer finishes"
  WaitUntil "the service is running" 30 { (ServiceStatus) -eq "Running" }
  WaitUntil "the service shows its settings page" 30 { (Api GET "$servicePage/api/state").mode -eq "service" }
  $state = Api GET "$servicePage/api/state"
  Check ($state.ffmpeg.srt -eq $true) "the service found its ffmpeg"
  Check ($state.configPath -eq (Join-Path $settingsDir "config.json")) "its settings are in $settingsDir"
  Check (-not (UsersMayWrite $settingsDir)) "with the service, users cannot change the settings folder"

  Step "Update while the service runs"
  $before = (Get-CimInstance Win32_Service -Filter "Name='$serviceName'").ProcessId
  RunInstaller @("/S") "the installer finishes"
  WaitUntil "the service is running again" 30 { (ServiceStatus) -eq "Running" }
  WaitUntil "the service shows its settings page again" 30 { (Api GET "$servicePage/api/state").mode -eq "service" }
  $after = (Get-CimInstance Win32_Service -Filter "Name='$serviceName'").ProcessId
  Check ($after -ne 0 -and $after -ne $before) "it was stopped for the update and started again"

  Step "Uninstall"
  $p = Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait -PassThru
  Check ($p.ExitCode -eq 0) "the uninstaller finishes (exit code $($p.ExitCode))"
  # The uninstaller carries on from a copy of itself in the temp folder.
  WaitUntil "the install folder is gone" 60 { -not (Test-Path $installDir) }
  Check ((ServiceStatus) -eq "") "the service is gone"
  Check (-not (Test-Path $uninstallKey)) "Windows no longer lists it"
  Check (-not (Test-Path $shortcut)) "the Start menu shortcut is gone"
  Check (Test-Path $settingsDir) "the settings folder is kept"
  Check (UsersMayWrite $settingsDir) "without the service, users may change the settings folder again"

  Write-Host ""
  Write-Host "All checks passed."
}
catch {
  $failed = $true
  Write-Host ""
  Write-Host $_ -ForegroundColor Red
  ShowFile (Join-Path $work "client.log")
  ShowFile (Join-Path $work "client.err")
  ShowFile (Join-Path $work "listener.log")
  ShowFile (Join-Path $settingsDir "audiostack-link.log")
  ShowFile (Join-Path $settingsDir "service-error.txt")
}
finally {
  foreach ($p in $started) {
    if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  }
  # Leave the machine as it was found, also after a failure.
  if ($failed -and (Test-Path $uninstaller)) {
    Start-Process -FilePath $uninstaller -ArgumentList @("/S") -Wait
  }
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

if ($failed) { exit 1 }
