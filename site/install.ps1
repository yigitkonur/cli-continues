# Install or update continues on Windows (PowerShell 5.1+ / PowerShell 7+)
# Usage:
#   irm https://ankitsamaddar.github.io/cli-continues/install.ps1 | iex
# Optional environment variables:
#   $env:CONTINUES_VERSION     Pin a specific tag (e.g. "v5.2.3")
#   $env:CONTINUES_INSTALL_DIR Override install dir (default: "$HOME\.local\bin")
#   $env:CONTINUES_FORCE       Set to "1" to reinstall even if already on latest

$ErrorActionPreference = 'Stop'

$Repo = 'ankitsamaddar/cli-continues'
$Asset = 'continues-windows-x64.zip'
$InstallDir = if ($env:CONTINUES_INSTALL_DIR) { $env:CONTINUES_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }
$Force = $env:CONTINUES_FORCE -eq '1'

# TLS 1.2 for PowerShell 5.1
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Normalize-Version([string]$v) {
  if (-not $v) { return '' }
  return ($v.Trim() -replace '^[vV]', '')
}

# Resolve target tag
$Tag = $env:CONTINUES_VERSION
if (-not $Tag) {
  Write-Host "Checking latest release for $Repo..." -ForegroundColor Cyan
  $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'continues-installer' }
  $Tag = $Release.tag_name
}
if (-not $Tag) {
  throw "Could not determine latest release tag for $Repo."
}

$TargetVersion = Normalize-Version $Tag
$ExePath = Join-Path $InstallDir 'continues.exe'
$AliasPath = Join-Path $InstallDir 'cont.cmd'
$OldPath = Join-Path $InstallDir 'continues.exe.old'

# Check existing installation
$ExistingVersion = ''
if (Test-Path $ExePath) {
  try {
    $Out = (& $ExePath --version 2>$null | Select-Object -First 1)
    if ($Out) { $ExistingVersion = Normalize-Version "$Out" }
  } catch {}
}

if ($ExistingVersion -and ($ExistingVersion -eq $TargetVersion) -and (-not $Force)) {
  Write-Host "continues v$ExistingVersion is already installed and up to date at $ExePath." -ForegroundColor Green
  Write-Host 'Set $env:CONTINUES_FORCE = "1" and re-run to reinstall.' -ForegroundColor DarkGray
  return
}

if ($ExistingVersion) {
  Write-Host "Updating continues: v$ExistingVersion -> v$TargetVersion" -ForegroundColor Cyan
} else {
  Write-Host "Installing continues v$TargetVersion -> $ExePath" -ForegroundColor Cyan
}

# Download binary and checksums to a temp dir
$TempDir = Join-Path ([IO.Path]::GetTempPath()) ("continues-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
try {
  $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
  $TmpArchive = Join-Path $TempDir $Asset
  $TmpExtract = Join-Path $TempDir 'extract'
  $TmpExe = Join-Path $TmpExtract 'continues.exe'
  $TmpSums = Join-Path $TempDir 'SHA256SUMS.txt'

  Write-Host "Downloading $Asset ($Tag)..." -ForegroundColor DarkGray
  if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
    & curl.exe -fL --progress-bar "$BaseUrl/$Asset" -o $TmpArchive
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to download $Asset (curl exited with code $LASTEXITCODE)."
    }
    & curl.exe -fsSL "$BaseUrl/SHA256SUMS.txt" -o $TmpSums
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to download SHA256SUMS.txt (curl exited with code $LASTEXITCODE)."
    }
  } else {
    $PrevProgress = $ProgressPreference
    $ProgressPreference = 'Continue'
    try {
      Invoke-WebRequest -Uri "$BaseUrl/$Asset" -OutFile $TmpArchive -UseBasicParsing
      Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $TmpSums -UseBasicParsing
    } finally {
      $ProgressPreference = $PrevProgress
    }
  }

  $MatchLine = Get-Content $TmpSums | Where-Object { $_ -match "\s$([Regex]::Escape($Asset))$" } | Select-Object -First 1
  if (-not $MatchLine) {
    throw "Could not find SHA-256 entry for $Asset in SHA256SUMS.txt."
  }
  $ExpectedHash = ($MatchLine -split '\s+')[0].ToUpper()
  $Sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $Stream = [System.IO.File]::OpenRead($TmpArchive)
    try {
      $HashBytes = $Sha256.ComputeHash($Stream)
      $ActualHash = ([System.BitConverter]::ToString($HashBytes) -replace '-', '').ToUpper()
    } finally {
      $Stream.Dispose()
    }
  } finally {
    $Sha256.Dispose()
  }
  if ($ExpectedHash -ne $ActualHash) {
    throw "SHA-256 mismatch for $Asset!`n  expected: $ExpectedHash`n  actual:   $ActualHash"
  }
  Write-Host "SHA-256 verified." -ForegroundColor Green

  Write-Host "Extracting $Asset..." -ForegroundColor DarkGray
  New-Item -ItemType Directory -Force -Path $TmpExtract | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($TmpArchive, $TmpExtract)
  if (-not (Test-Path $TmpExe)) {
    throw "Archive $Asset did not contain continues.exe."
  }

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  # Clean up leftover .old file from prior self-update if possible
  if (Test-Path $OldPath) {
    Remove-Item -Force -Path $OldPath -ErrorAction SilentlyContinue
  }

  # Windows lets you rename a running .exe even though it cannot be overwritten directly
  if (Test-Path $ExePath) {
    try {
      Move-Item -Force -Path $ExePath -Destination $OldPath
    } catch {
      throw "Could not replace $ExePath (is it open in another process?): $_"
    }
  }
  Move-Item -Force -Path $TmpExe -Destination $ExePath
  if (Test-Path $OldPath) {
    Remove-Item -Force -Path $OldPath -ErrorAction SilentlyContinue
  }

  # Lightweight `cont` alias shim (avoids duplicating the binary)
  Set-Content -Path $AliasPath -Value "@`"%~dp0continues.exe`" %*" -Encoding Ascii

  # Ensure install dir is on User PATH
  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $Entries = if ($UserPath) { $UserPath -split ';' | Where-Object { $_ } } else { @() }
  $AlreadyOnPath = $Entries | Where-Object { $_.TrimEnd('\') -ieq $InstallDir.TrimEnd('\') }
  if (-not $AlreadyOnPath) {
    $NewUserPath = (@($Entries) + $InstallDir) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
    $env:Path = "$env:Path;$InstallDir"
    Write-Host "Added $InstallDir to your User PATH (restart open terminals to pick it up)." -ForegroundColor Yellow
  }

  if ($ExistingVersion) {
    Write-Host "Updated continues to v$TargetVersion!" -ForegroundColor Green
  } else {
    Write-Host "Installed continues v$TargetVersion!" -ForegroundColor Green
  }
  Write-Host "Run: continues --help  (or: cont --help)" -ForegroundColor Cyan
} finally {
  Remove-Item -Recurse -Force -Path $TempDir -ErrorAction SilentlyContinue
}
