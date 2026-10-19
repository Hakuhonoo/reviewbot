#!/bin/sh
# Builds the ReviewBot image and pushes it to GHCR (same as release.ps1).
#   scripts/release.sh            build, tag, push
#   scripts/release.sh --no-push  build and tag only
set -eu
cd "$(dirname "$0")/.."

IMAGE="${IMAGE:-ghcr.io/hakuhonoo/reviewbot}"
PUSH=1
[ "${1:-}" = "--no-push" ] && PUSH=0

if [ -n "$(git status --porcelain)" ] && [ -z "${ALLOW_DIRTY:-}" ]; then
  echo "Uncommitted changes; commit first (or set ALLOW_DIRTY=1)." >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
SHA="$(git rev-parse --short=7 HEAD)"
TAG="$VERSION-$SHA"

docker build -f docker/Dockerfile --build-arg "REVIEWBOT_VERSION=$TAG" -t "$IMAGE:$TAG" -t "$IMAGE:$VERSION" -t "$IMAGE:latest" .
[ "$PUSH" = 1 ] || { echo "Built $IMAGE:$TAG (not pushed)"; exit 0; }

# The GitHub CLI token needs write:packages (once: gh auth refresh -h github.com -s write:packages,read:packages).
gh auth token | docker login ghcr.io -u "$(gh api user --jq .login)" --password-stdin
for t in "$TAG" "$VERSION" latest; do docker push "$IMAGE:$t"; done
echo "Released $IMAGE:$TAG (also :$VERSION and :latest)"
