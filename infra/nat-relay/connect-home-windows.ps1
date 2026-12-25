[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerHost,

  [Parameter(Mandatory = $true)]
  [int]$BindPort,

  [Parameter(Mandatory = $true)]
  [int]$PublicPort,

  [string]$Token = "",

  [string]$TokenPath = "",

  [int]$LocalPort = 8787,

  [string]$FrpVersion = "0.72.1",

  [string]$ConfigPath = "",

  [switch]$DryRun,

  [switch]$InstallTask
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Assert-HighPort {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][int]$Port
  )
  if ($Port -eq 80 -or $Port -eq 443) {
    throw "$Name port $Port is not allowed on NAT VPS relay (must be in 1024..65535, never 80 or 443)."
  }
  if ($Port -lt 1024 -or $Port -gt 65535) {
    throw "$Name port $Port is out of range (must be in 1024..65535)."
  }
}

if ([string]::IsNullOrWhiteSpace($ServerHost) -or $ServerHost -match '://|/|:|\s|"|''') {
  throw "Invalid -ServerHost '$ServerHost'. Pass a bare IPv4 or domain without scheme, port, or path."
}

Assert-HighPort -Name "BindPort" -Port $BindPort
Assert-HighPort -Name "PublicPort" -Port $PublicPort

if ($BindPort -eq $PublicPort) {
  throw "BindPort and PublicPort must be distinct ports (both set to $BindPort)."
}

if ($LocalPort -lt 1 -or $LocalPort -gt 65535) {
  throw "LocalPort $LocalPort is out of range (must be in 1..65535)."
}

$CleanVersion = $FrpVersion.TrimStart('v')
if ($CleanVersion -notmatch '^\d+\.\d+\.\d+([.-][0-9A-Za-z]+)*$') {
  throw "Invalid -FrpVersion '$FrpVersion'. Expected semver such as 0.72.1."
}

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
  $BaseDir = if ($env:USERPROFILE) { Join-Path $env:USERPROFILE ".cairn\frp" } else { Join-Path $HOME ".cairn/frp" }
  $ConfigPath = Join-Path $BaseDir "frpc.toml"
}
$InstallDir = Split-Path -Parent $ConfigPath
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  $InstallDir = "."
}

$ResolvedToken = ""
if (-not [string]::IsNullOrWhiteSpace($TokenPath)) {
  if (-not (Test-Path -LiteralPath $TokenPath -PathType Leaf)) {
    throw "TokenPath file not found: $TokenPath"
  }
  $ResolvedToken = (Get-Content -LiteralPath $TokenPath -Raw).Trim()
} elseif (-not [string]::IsNullOrWhiteSpace($Token)) {
  $ResolvedToken = $Token.Trim()
} elseif ($DryRun) {
  $ResolvedToken = "REPLACE_WITH_FRPS_TOKEN"
  Write-Warning "No -Token or -TokenPath supplied; wrote placeholder token to $ConfigPath."
} else {
  $SecureTok = Read-Host -Prompt "Enter frps auth.token (hidden)" -AsSecureString
  $Bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureTok)
  try {
    $ResolvedToken = [Runtime.InteropServices.Marshal]::PtrToStringAuto($Bstr).Trim()
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
  }
}

if ([string]::IsNullOrWhiteSpace($ResolvedToken)) {
  throw "Resolved auth token is empty."
}
if ($ResolvedToken -match '["\\\r\n]') {
  throw "Auth token must not contain quotes, backslashes, or newlines."
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$TomlLines = @(
  "serverAddr = `"$ServerHost`""
  "serverPort = $BindPort"
  ""
  "auth.method = `"token`""
  "auth.token = `"$ResolvedToken`""
  ""
  "transport.tls.enable = true"
  ""
  "[[proxies]]"
  "name = `"cairn-server`""
  "type = `"tcp`""
  "localIP = `"127.0.0.1`""
  "localPort = $LocalPort"
  "remotePort = $PublicPort"
)
$TomlContent = ($TomlLines -join "`n") + "`n"

$TempConfig = Join-Path $InstallDir (".frpc.toml." + [Guid]::NewGuid().ToString("N"))
try {
  [System.IO.File]::WriteAllText($TempConfig, $TomlContent, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -Force -LiteralPath $TempConfig -Destination $ConfigPath
} finally {
  if (Test-Path -LiteralPath $TempConfig) {
    Remove-Item -Force -LiteralPath $TempConfig
  }
}

$IsWin = ($env:OS -eq "Windows_NT")
if ($IsWin -and -not $DryRun) {
  & icacls.exe $ConfigPath /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
}

Write-Host "frpc configuration ready: $ConfigPath"
Write-Host "Tunnel: http://${ServerHost}:${PublicPort} -> TLS frp (${ServerHost}:${BindPort}) -> 127.0.0.1:${LocalPort}"
Write-Host "Office check: Test-NetConnection -ComputerName `"$ServerHost`" -Port $PublicPort"

if ($DryRun) {
  Write-Host "dry-run: skipped frpc download, Scheduled Task registration, and tunnel startup."
  exit 0
}

if (-not $IsWin) {
  throw "Live execution of connect-home-windows.ps1 is for Windows only (use -DryRun elsewhere)."
}

$Arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "amd64" }
$FrpcExe = Join-Path $InstallDir "frpc.exe"
if (-not (Test-Path -LiteralPath $FrpcExe -PathType Leaf)) {
  $ArchiveName = "frp_${CleanVersion}_windows_${Arch}.zip"
  $BaseUrl = "https://github.com/fatedier/frp/releases/download/v${CleanVersion}"
  $StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cairn-frp-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
  try {
    $ZipPath = Join-Path $StageDir $ArchiveName
    $ChecksumsPath = Join-Path $StageDir "frp_sha256_checksums.txt"
    Write-Host "Downloading $ArchiveName..."
    Invoke-WebRequest -Uri "${BaseUrl}/${ArchiveName}" -OutFile $ZipPath -UseBasicParsing
    try {
      Invoke-WebRequest -Uri "${BaseUrl}/frp_sha256_checksums.txt" -OutFile $ChecksumsPath -UseBasicParsing
      $ExpectedLine = Get-Content -LiteralPath $ChecksumsPath | Where-Object { $_ -match "\s+$([Regex]::Escape($ArchiveName))$" } | Select-Object -First 1
      if (-not $ExpectedLine) {
        throw "Checksum entry not found for $ArchiveName."
      }
      $ExpectedHash = ($ExpectedLine -split '\s+')[0].ToLowerInvariant()
      $ActualHash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($ActualHash -ne $ExpectedHash) {
        throw "SHA256 checksum mismatch for $ArchiveName."
      }
    } catch {
      throw "Failed to verify SHA256 checksum for ${ArchiveName}: $_"
    }
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $StageDir -Force
    $ExtractedExe = Join-Path $StageDir "frp_${CleanVersion}_windows_${Arch}\frpc.exe"
    if (-not (Test-Path -LiteralPath $ExtractedExe -PathType Leaf)) {
      throw "frpc.exe not found inside $ArchiveName."
    }
    Copy-Item -Force -LiteralPath $ExtractedExe -Destination $FrpcExe
  } finally {
    if (Test-Path -LiteralPath $StageDir) {
      Remove-Item -Recurse -Force -LiteralPath $StageDir
    }
  }
}

if ($InstallTask) {
  $TaskName = "CairnFrpcRelay"
  $Action = New-ScheduledTaskAction -Execute $FrpcExe -Argument "-c `"$ConfigPath`"" -WorkingDirectory $InstallDir
  $Triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -AtLogOn)
  )
  $Settings = New-ScheduledTaskSettingsSet `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
  $Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Triggers -Settings $Settings -Principal $Principal -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Registered and started Windows Scheduled Task '$TaskName' for auto-reconnect on reboot."
  exit 0
}

Write-Host "Starting frpc (press Ctrl+C to stop)..."
& $FrpcExe -c $ConfigPath
