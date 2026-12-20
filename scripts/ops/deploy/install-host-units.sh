#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
usage: install-host-units.sh [--group deploy-build|eval|all] [--env-file <path>] [--unit-dir <dir>] [--no-load]
USAGE
  exit 2
}

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TREE="$(cd "$HERE/../../.." && pwd)"
GROUP=all
UNIT_DIR="$HOME/.config/systemd/user"
ENV_FILE=""
NO_LOAD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --group) GROUP="${2:-}"; shift 2 ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --unit-dir) UNIT_DIR="${2:-}"; shift 2 ;;
    --no-load) NO_LOAD=1; shift ;;
    *) usage ;;
  esac
done
case "$GROUP" in deploy-build | eval | all) ;; *) usage ;; esac
groups=("$GROUP")
[ "$GROUP" != all ] || groups=(deploy-build eval)

if [ "$GROUP" != eval ]; then
  if [ -z "$ENV_FILE" ] && [ -f "$UNIT_DIR/cairn-self-deploy.service" ]; then
    ENV_FILE="$(sed -n 's/^EnvironmentFile=//p' "$UNIT_DIR/cairn-self-deploy.service" | head -n1)"
  fi
  [ -n "$ENV_FILE" ] || ENV_FILE="$HOME/.config/cairn/deploy.env"
  case "$ENV_FILE" in *[[:space:]]*) echo "systemd EnvironmentFile paths cannot contain whitespace" >&2; exit 2 ;; esac
  [ -f "$ENV_FILE" ] || { echo "missing env file $ENV_FILE" >&2; exit 2; }
fi

node "$HERE/host-units.mjs" check "$GROUP" "$TREE"

mkdir -p "$UNIT_DIR"
changed=0
timers=()
for group in "${groups[@]}"; do
  mode=644
  [ "$group" != deploy-build ] || mode=600
  while IFS= read -r template; do
    name="$(basename "$template")"
    rendered="$(mktemp "$UNIT_DIR/.$name.XXXXXX")"
    sed "s#@ENV_FILE@#$ENV_FILE#g" "$template" >"$rendered"
    chmod "$mode" "$rendered"
    case "$name" in *.timer) timers+=("$name") ;; esac
    if [ -f "$UNIT_DIR/$name" ] && cmp -s "$rendered" "$UNIT_DIR/$name"; then
      rm -f "$rendered"
      continue
    fi
    mv -f "$rendered" "$UNIT_DIR/$name"
    changed=1
    echo "wrote $UNIT_DIR/$name"
  done < <(node "$HERE/host-units.mjs" list "$group" "$TREE")
done
if [ "$NO_LOAD" = 0 ]; then
  [ "$changed" = 0 ] || systemctl --user daemon-reload
  for timer in "${timers[@]}"; do
    systemctl --user is-enabled --quiet "$timer" 2>/dev/null || systemctl --user enable --now "$timer"
  done
fi
