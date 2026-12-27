[CmdletBinding()]
param(
    [string]$ManifestUrl = 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
    [string]$Channel = '',
    [string]$InstallDir = '',
    [switch]$CreateDesktopShortcut,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$resolvedChannel = 'stable'
if (-not $PSBoundParameters.ContainsKey('ManifestUrl')) {
    if (-not [string]::IsNullOrWhiteSpace($Channel)) {
        $resolvedChannel = $Channel.Trim().ToLowerInvariant()
    } elseif (-not [string]::IsNullOrWhiteSpace($env:CAIRN_CHANNEL)) {
        $resolvedChannel = $env:CAIRN_CHANNEL.Trim().ToLowerInvariant()
    }
    if ($resolvedChannel -eq 'stable') {
        $ManifestUrl = 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json'
    } elseif ($resolvedChannel -eq 'canary') {
        $ManifestUrl = 'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json'
    } else {
        throw "cairn install error: unsupported channel '$resolvedChannel' (expected stable or canary)"
    }
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $InstallDir = Join-Path $env:LOCALAPPDATA 'Cairn'
    } else {
        $InstallDir = Join-Path $HOME 'AppData\Local\Cairn'
    }
}

$platformKey = 'windows-x86_64'
$appExeName = 'Cairn.exe'

Write-Host 'Fetching latest Cairn release metadata...'
try {
    $manifest = Invoke-RestMethod -Uri $ManifestUrl -UseBasicParsing
} catch {
    throw "cairn install error: could not fetch $ManifestUrl ($($_.Exception.Message))"
}

if ($null -eq $manifest -or $null -eq $manifest.platforms) {
    throw "cairn install error: release metadata at $ManifestUrl is missing platforms"
}

$platformProp = $manifest.platforms.PSObject.Properties[$platformKey]
if ($null -eq $platformProp -or $null -eq $platformProp.Value) {
    throw "cairn install error: release metadata does not include $platformKey"
}

$entry = $platformProp.Value
$downloadUrl = [string]$entry.url
$expectedSha256 = ([string]$entry.sha256).Trim().ToLowerInvariant()
$version = [string]$manifest.version

if ([string]::IsNullOrWhiteSpace($downloadUrl)) {
    throw "cairn install error: missing download URL for $platformKey"
}

if ([string]::IsNullOrWhiteSpace($expectedSha256)) {
    throw "cairn install error: missing SHA-256 checksum for $platformKey"
}

$targetExe = Join-Path $InstallDir $appExeName

if ($DryRun) {
    Write-Host "dry-run: channel=$resolvedChannel"
    Write-Host "dry-run: manifest=$ManifestUrl"
    Write-Host "dry-run: platform=$platformKey"
    Write-Host "dry-run: version=$version"
    Write-Host "dry-run: url=$downloadUrl"
    Write-Host "dry-run: sha256=$expectedSha256"
    Write-Host "dry-run: target=$InstallDir"
    Write-Host "dry-run: exe=$targetExe"
    Write-Host "dry-run: desktopShortcut=$([bool]$CreateDesktopShortcut)"
    Write-Host 'dry-run: would verify SHA-256, extract archive, create Start Menu shortcut, and optionally create Desktop shortcut'
    return
}

$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cairn-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

$prevProgress = $ProgressPreference
try {
    $ProgressPreference = 'SilentlyContinue'
    $archivePath = Join-Path $tempDir 'cairn.zip'
    Write-Host "Downloading Cairn $version ($platformKey)..."
    Invoke-WebRequest -Uri $downloadUrl -OutFile $archivePath -UseBasicParsing

    Write-Host 'Verifying SHA-256 checksum...'
    $actualSha256 = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha256 -ne $expectedSha256) {
        throw "cairn install error: SHA-256 mismatch (expected $expectedSha256, got $actualSha256)"
    }

    Write-Host "Extracting Cairn to $InstallDir..."
    $extractDir = Join-Path $tempDir 'extract'
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
    Expand-Archive -Path $archivePath -DestinationPath $extractDir -Force

    $sourceDir = $null
    if (Test-Path -LiteralPath (Join-Path $extractDir $appExeName)) {
        $sourceDir = $extractDir
    } else {
        $candidateDirs = Get-ChildItem -LiteralPath $extractDir -Directory | Where-Object {
            Test-Path -LiteralPath (Join-Path $_.FullName $appExeName)
        }
        if ($candidateDirs.Count -eq 1) {
            $sourceDir = $candidateDirs[0].FullName
        } elseif ($candidateDirs.Count -gt 1) {
            throw "cairn install error: archive contains multiple folders with $appExeName"
        }
    }

    if ($null -eq $sourceDir) {
        throw "cairn install error: archive did not contain $appExeName"
    }

    $parentDir = Split-Path -Path $InstallDir -Parent
    if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }

    if (Test-Path -LiteralPath $InstallDir) {
        Write-Host "Replacing existing installation at $InstallDir..."
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    Copy-Item -Path (Join-Path $sourceDir '*') -Destination $InstallDir -Recurse -Force

    if (-not (Test-Path -LiteralPath $targetExe)) {
        throw "cairn install error: expected executable missing after extract at $targetExe"
    }

    $shell = New-Object -ComObject WScript.Shell
    $programsDir = [Environment]::GetFolderPath('Programs')
    $startMenuShortcut = $null
    if (-not [string]::IsNullOrWhiteSpace($programsDir)) {
        if (-not (Test-Path -LiteralPath $programsDir)) {
            New-Item -ItemType Directory -Path $programsDir -Force | Out-Null
        }
        $startMenuShortcut = Join-Path $programsDir 'Cairn.lnk'
        $shortcut = $shell.CreateShortcut($startMenuShortcut)
        $shortcut.TargetPath = $targetExe
        $shortcut.WorkingDirectory = $InstallDir
        $shortcut.IconLocation = "$targetExe,0"
        $shortcut.Description = 'Cairn desktop workspace for coding agents'
        $shortcut.Save()
    }

    $desktopShortcut = $null
    if ($CreateDesktopShortcut) {
        $desktopDir = [Environment]::GetFolderPath('Desktop')
        if (-not [string]::IsNullOrWhiteSpace($desktopDir)) {
            $desktopShortcut = Join-Path $desktopDir 'Cairn.lnk'
            $shortcut = $shell.CreateShortcut($desktopShortcut)
            $shortcut.TargetPath = $targetExe
            $shortcut.WorkingDirectory = $InstallDir
            $shortcut.IconLocation = "$targetExe,0"
            $shortcut.Description = 'Cairn desktop workspace for coding agents'
            $shortcut.Save()
        }
    }

    Write-Host "Installed Cairn $version to $InstallDir."
    if ($null -ne $startMenuShortcut) {
        Write-Host "Start Menu shortcut: $startMenuShortcut"
    }
    if ($null -ne $desktopShortcut) {
        Write-Host "Desktop shortcut: $desktopShortcut"
    }
    Write-Host "Launch it from the Start Menu or run: & `"$targetExe`""
} finally {
    $ProgressPreference = $prevProgress
    if (Test-Path -LiteralPath $tempDir) {
        Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
