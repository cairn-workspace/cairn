#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
usage: install-host-units.sh [--env-file <path>] [--unit-dir <dir>] [--no-load]
USAGE
  exit 2
}

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TREE="$(cd "$HERE/../../.." && pwd)"
TEMPLATES="$TREE/infra/systemd/deploy-build"
UNIT_DIR="$HOME/.config/systemd/user"
ENV_FILE=""
NO_LOAD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --unit-dir) UNIT_DIR="${2:-}"; shift 2 ;;
    --no-load) NO_LOAD=1; shift ;;
    *) usage ;;
  esac
done
if [ -z "$ENV_FILE" ] && [ -f "$UNIT_DIR/cairn-self-deploy.service" ]; then
  ENV_FILE="$(sed -n 's/^EnvironmentFile=//p' "$UNIT_DIR/cairn-self-deploy.service" | head -n1)"
fi
[ -n "$ENV_FILE" ] || ENV_FILE="$HOME/.config/cairn/deploy.env"
case "$ENV_FILE" in *[[:space:]]*) echo "systemd EnvironmentFile paths cannot contain whitespace" >&2; exit 2 ;; esac
[ -f "$ENV_FILE" ] || { echo "missing env file $ENV_FILE" >&2; exit 2; }

node "$HERE/host-units.mjs" check "$TEMPLATES" "$TREE"

mkdir -p "$UNIT_DIR"
shopt -s nullglob
changed=0
timers=()
for template in "$TEMPLATES"/*.service "$TEMPLATES"/*.timer; do
  name="$(basename "$template")"
  rendered="$(mktemp "$UNIT_DIR/.$name.XXXXXX")"
  sed "s#@ENV_FILE@#$ENV_FILE#g" "$template" >"$rendered"
  chmod 600 "$rendered"
  case "$name" in *.timer) timers+=("$name") ;; esac
  if [ -f "$UNIT_DIR/$name" ] && cmp -s "$rendered" "$UNIT_DIR/$name"; then
    rm -f "$rendered"
    continue
  fi
  mv -f "$rendered" "$UNIT_DIR/$name"
  changed=1
  echo "wrote $UNIT_DIR/$name"
done
if [ "$NO_LOAD" = 0 ]; then
  [ "$changed" = 0 ] || systemctl --user daemon-reload
  for timer in "${timers[@]}"; do
    systemctl --user is-enabled --quiet "$timer" 2>/dev/null || systemctl --user enable --now "$timer"
  done
fi
