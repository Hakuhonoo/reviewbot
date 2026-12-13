#!/bin/sh
set -eu

if [ "${1:-}" = "reviewbot" ] && [ "${2:-serve}" = "serve" ]; then
  if [ -n "${GH_TOKEN:-}" ]; then
    # git fetches through gh, which reads GH_TOKEN from this (root) environment only.
    gh auth setup-git
    # Relays repository webhooks to this container without a public address. The image has it
    # (docker/Dockerfile); installed from the network only when it is missing.
    gh extension list 2>/dev/null | grep -q "gh webhook" || gh extension install cli/gh-webhook \
      || echo "[reviewbot] could not install gh-webhook; only catch-up scans will find pull requests" >&2
  else
    echo "[reviewbot] GH_TOKEN is not set" >&2
  fi
fi

exec "$@"
