<#
.SYNOPSIS
  Package, locally install, git-tag, and publish Account Switcher for Antigravity.

.EXAMPLES
  .\scripts\release.ps1 -InstallLocal
    Package current version into releases\ and install it into local VS Code.

  .\scripts\release.ps1 -Bump patch -Tag -InstallLocal
    Bump patch version, package to releases\, commit & create git tag vX.Y.Z, and install locally.

  .\scripts\release.ps1 -PublishAll
    Publish the current version's .vsix in releases\ to VS Code Marketplace and Open VSX.
#>
[CmdletBinding()]
param(
  [ValidateSet('patch', 'minor', 'major')]
  [string]$Bump,
  [string]$Version,
  [switch]$Tag,
  [switch]$InstallLocal,
  [switch]$PublishMarketplace,
  [switch]$PublishOpenVsx,
  [switch]$PublishAll
)

$ErrorActionPreference = 'Stop'
if ($PublishAll) { $PublishMarketplace = $true; $PublishOpenVsx = $true }

$Root = Split-Path -Parent $PSScriptRoot
$PkgPath = Join-Path $Root 'package.json'
$ReleasesDir = Join-Path $Root 'releases'
if (-not (Test-Path $ReleasesDir)) { New-Item -ItemType Directory -Path $ReleasesDir | Out-Null }

Push-Location $Root
try {
  $pkgRaw = Get-Content -LiteralPath $PkgPath -Raw -Encoding utf8
  $pkg = $pkgRaw | ConvertFrom-Json
  $curVer = [string]$pkg.version

  if ($Bump -and $Version) { throw 'Specify either -Bump or -Version, not both.' }
  if ($Bump) {
    $parts = $curVer -split '\.'
    if ($parts.Count -ne 3) { throw "Cannot bump non-semver version: $curVer" }
    $maj = [int]$parts[0]; $min = [int]$parts[1]; $pat = [int]$parts[2]
    switch ($Bump) {
      'major' { $maj++; $min = 0; $pat = 0 }
      'minor' { $min++; $pat = 0 }
      'patch' { $pat++ }
    }
    $Version = "$maj.$min.$pat"
  }

  if ($Version -and $Version -ne $curVer) {
    if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid version: $Version (expected X.Y.Z)" }
    $updated = $pkgRaw -replace ('"version"\s*:\s*"' + [regex]::Escape($curVer) + '"'), ('"version": "' + $Version + '"')
    [System.IO.File]::WriteAllText($PkgPath, $updated, [System.Text.UTF8Encoding]::new($false))
    $curVer = $Version
    Write-Host "Updated package.json version -> $curVer" -ForegroundColor Cyan
  }

  $vsixName = "$($pkg.name)-$curVer.vsix"
  $vsixPath = Join-Path $ReleasesDir $vsixName

  if (-not (Test-Path $vsixPath) -or $Bump -or $Version -or $InstallLocal) {
    Write-Host "Packaging $vsixName ..." -ForegroundColor Cyan
    & npx --yes @vscode/vsce package --out $vsixPath
    if ($LASTEXITCODE -ne 0) { throw "vsce package failed (exit $LASTEXITCODE)" }
    Write-Host "Created: $vsixPath" -ForegroundColor Green
  } else {
    Write-Host "Using existing package: $vsixPath" -ForegroundColor DarkGray
  }

  if ($Tag) {
    $tagName = "v$curVer"
    $status = git status --porcelain
    if ($status) {
      git add -A
      git commit -m "release: $tagName"
      if ($LASTEXITCODE -ne 0) { throw "git commit failed" }
    }
    $existingTag = git tag -l $tagName
    if ($existingTag) {
      Write-Host "Git tag $tagName already exists." -ForegroundColor Yellow
    } else {
      git tag -a $tagName -m "Release $tagName"
      if ($LASTEXITCODE -ne 0) { throw "git tag failed" }
      Write-Host "Created git tag $tagName" -ForegroundColor Green
    }
  }

  if ($InstallLocal) {
    Write-Host "Installing $vsixName into local VS Code ..." -ForegroundColor Cyan
    & code --install-extension $vsixPath --force
    if ($LASTEXITCODE -ne 0) { throw "code --install-extension failed (exit $LASTEXITCODE)" }
    Write-Host "Installed $vsixName locally." -ForegroundColor Green
  }

  if ($PublishMarketplace) {
    Write-Host "Publishing $vsixName to VS Code Marketplace ..." -ForegroundColor Cyan
    $vscePatFile = 'F:\Gitee2026\ai\credentials\vsce_pat.txt'
    if (-not $env:VSCE_PAT -and (Test-Path $vscePatFile)) {
      $env:VSCE_PAT = (Get-Content -LiteralPath $vscePatFile -Raw -Encoding utf8).Trim()
    }
    & npx --yes @vscode/vsce publish --packagePath $vsixPath
    if ($LASTEXITCODE -ne 0) { throw "vsce publish failed (exit $LASTEXITCODE)" }
    Write-Host "Published to VS Code Marketplace." -ForegroundColor Green
  }

  if ($PublishOpenVsx) {
    Write-Host "Publishing $vsixName to Open VSX ..." -ForegroundColor Cyan
    $ovsxPatFile = 'F:\Gitee2026\ai\credentials\openvsx_token.txt'
    if (-not $env:OVSX_PAT -and (Test-Path $ovsxPatFile)) {
      $env:OVSX_PAT = (Get-Content -LiteralPath $ovsxPatFile -Raw -Encoding utf8).Trim()
    }
    & npx --yes ovsx publish $vsixPath
    if ($LASTEXITCODE -ne 0) { throw "ovsx publish failed (exit $LASTEXITCODE)" }
    Write-Host "Published to Open VSX." -ForegroundColor Green
  }
} finally {
  Pop-Location
}
