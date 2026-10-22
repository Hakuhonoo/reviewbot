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
docker build -f docker/Dockerfile --build-arg "REVIEWBOT_VERSION=$tag" -t "${Image}:$tag" .
if ($LASTEXITCODE -ne 0) { throw "docker build failed" }
# Every tag is set from this build's image id, never from another tag: a deployment on this Docker
# daemon pulls :latest on its own schedule, which re-points the local :latest at the registry's copy.
$id = (docker image inspect --format "{{.Id}}" "${Image}:$tag").Trim()
if ($LASTEXITCODE -ne 0 -or -not $id) { throw "docker image inspect ${Image}:$tag failed" }
$tags = @($tag, $version, "latest")
foreach ($t in $tags) {
  docker tag $id "${Image}:$t"
  if ($LASTEXITCODE -ne 0) { throw "docker tag ${Image}:$t failed" }
}
if ($NoPush) { Write-Host "Built ${Image}:$tag (not pushed)"; exit 0 }

# Log in with the GitHub CLI's token; it needs the write:packages scope
# (once: gh auth refresh -h github.com -s write:packages,read:packages).
$user = (gh api user --jq .login).Trim()
gh auth token | docker login ghcr.io -u $user --password-stdin
if ($LASTEXITCODE -ne 0) { throw "docker login ghcr.io failed" }

foreach ($t in $tags) {
  # Re-tag right before each push, so a pull since the tags were set cannot make it push another image.
  docker tag $id "${Image}:$t"
  if ($LASTEXITCODE -ne 0) { throw "docker tag ${Image}:$t failed" }
  docker push "${Image}:$t"
  if ($LASTEXITCODE -ne 0) { throw "docker push ${Image}:$t failed" }
}

# Check what the registry now serves: every tag must resolve to the digest of the immutable tag.
function Get-RegistryDigest([string]$ref) {
  $digest = (docker buildx imagetools inspect --format "{{.Manifest.Digest}}" $ref | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $digest) { throw "docker buildx imagetools inspect $ref failed" }
  $digest
}
$want = Get-RegistryDigest "${Image}:$tag"
foreach ($t in @($version, "latest")) {
  $got = Get-RegistryDigest "${Image}:$t"
  if ($got -ne $want) {
    throw "The registry's ${Image}:$t is $got, not $want (${Image}:$tag); run the release again."
  }
}
Write-Host "Released ${Image}:$tag (also :$version and :latest, all $want)"
