<#
.SYNOPSIS
  Builds the ReviewBot image and pushes it to GHCR. The running deployment's updater picks it up
  within its check interval (5 minutes unless changed under Updates) and switches over once ReviewBot
  is idle.

.EXAMPLE
  ./scripts/release.ps1            # build, tag, push
  ./scripts/release.ps1 -NoPush    # build and tag only
#>
param(
  [string]$Image = "ghcr.io/hakuhonoo/reviewbot",
  [switch]$NoPush,
  [switch]$AllowDirty
)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

$dirty = git status --porcelain
if ($dirty -and -not $AllowDirty) { throw "Uncommitted changes; commit first (or pass -AllowDirty)." }

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$sha = (git rev-parse --short=7 HEAD).Trim()
$tag = "$version-$sha"

Write-Host "Building $Image ($tag)"
docker build -f docker/Dockerfile --build-arg "REVIEWBOT_VERSION=$tag" -t "${Image}:$tag" -t "${Image}:$version" -t "${Image}:latest" .
if ($LASTEXITCODE -ne 0) { throw "docker build failed" }
if ($NoPush) { Write-Host "Built ${Image}:$tag (not pushed)"; exit 0 }

# Log in with the GitHub CLI's token; it needs the write:packages scope
# (once: gh auth refresh -h github.com -s write:packages,read:packages).
$user = (gh api user --jq .login).Trim()
gh auth token | docker login ghcr.io -u $user --password-stdin
if ($LASTEXITCODE -ne 0) { throw "docker login ghcr.io failed" }

foreach ($t in @($tag, $version, "latest")) {
  docker push "${Image}:$t"
  if ($LASTEXITCODE -ne 0) { throw "docker push ${Image}:$t failed" }
}
Write-Host "Released ${Image}:$tag (also :$version and :latest)"
