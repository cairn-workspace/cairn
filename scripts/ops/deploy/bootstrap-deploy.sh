#!/usr/bin/env bash
set -euo pipefail
umask 077

if [ "$#" != 1 ] || ! [[ "$1" =~ ^[0-9a-f]{40}$ ]]; then
  echo 'usage: bootstrap-deploy.sh <40-hex SHA on origin/main>' >&2
  exit 2
fi

CHECKOUT="$HOME/deploy-build"
STATE="$HOME/.local/state/cairn-deploy"
TARGET="$1"
git -C "$CHECKOUT" fetch -q origin main
if ! git -C "$CHECKOUT" merge-base --is-ancestor "$TARGET" origin/main; then
  echo 'refused: bootstrap target is not on origin/main' >&2
  exit 2
fi

mkdir -p "$STATE"
runner="$(mktemp -d "$STATE/deploy-bootstrap.XXXXXX")"
trap 'rm -rf "$runner"' EXIT
for entry in \
  deploy/deploy-self.sh \
  landing/github-ci-evidence.mjs \
  security/secret-redaction.mjs \
  deploy/stage-server-artifact.mjs \
  deploy/fetch-server-artifact.mjs; do
  name="$(basename "$entry")"
  if git -C "$CHECKOUT" cat-file -e "$TARGET:scripts/ops/$entry" 2>/dev/null; then
    if [ "$entry" = landing/github-ci-evidence.mjs ] || [ "$entry" = security/secret-redaction.mjs ]; then
      mkdir -p "$runner/$(dirname "$entry")"
      git -C "$CHECKOUT" show "$TARGET:scripts/ops/$entry" >"$runner/$entry"
    else
      git -C "$CHECKOUT" show "$TARGET:scripts/ops/$entry" >"$runner/$name"
    fi
  else
    git -C "$CHECKOUT" show "$TARGET:scripts/ops/$name" >"$runner/$name"
  fi
done
CAIRN_DEPLOY_COPY_DIR="$runner" exec bash "$runner/deploy-self.sh" "$TARGET"
