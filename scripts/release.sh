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

docker build -f docker/Dockerfile --build-arg "REVIEWBOT_VERSION=$TAG" -t "$IMAGE:$TAG" .
# Every tag is set from this build's image id, never from another tag: a deployment on this Docker
# daemon pulls :latest on its own schedule, which re-points the local :latest at the registry's copy.
ID="$(docker image inspect --format '{{.Id}}' "$IMAGE:$TAG")"
[ -n "$ID" ] || { echo "docker image inspect $IMAGE:$TAG returned no id" >&2; exit 1; }
for t in "$TAG" "$VERSION" latest; do docker tag "$ID" "$IMAGE:$t"; done
[ "$PUSH" = 1 ] || { echo "Built $IMAGE:$TAG (not pushed)"; exit 0; }

# The GitHub CLI token needs write:packages (once: gh auth refresh -h github.com -s write:packages,read:packages).
gh auth token | docker login ghcr.io -u "$(gh api user --jq .login)" --password-stdin
# Re-tag right before each push, so a pull since the tags were set cannot make it push another image.
for t in "$TAG" "$VERSION" latest; do
  docker tag "$ID" "$IMAGE:$t"
  docker push "$IMAGE:$t"
done

# Check what the registry now serves: every tag must resolve to the digest of the immutable tag.
registry_digest() {
  d="$(docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$1")"
  [ -n "$d" ] || { echo "docker buildx imagetools inspect $1 returned no digest" >&2; exit 1; }
  echo "$d"
}
WANT="$(registry_digest "$IMAGE:$TAG")"
for t in "$VERSION" latest; do
  GOT="$(registry_digest "$IMAGE:$t")"
  if [ "$GOT" != "$WANT" ]; then
    echo "The registry's $IMAGE:$t is $GOT, not $WANT ($IMAGE:$TAG); run the release again." >&2
    exit 1
  fi
done
echo "Released $IMAGE:$TAG (also :$VERSION and :latest, all $WANT)"
