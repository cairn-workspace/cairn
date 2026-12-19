#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
usage: install-self-deploy.sh --env-file <path> [--no-load]
USAGE
  exit 2
}

ENV_FILE=""
NO_LOAD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --no-load) NO_LOAD=1; shift ;;
    *) usage ;;
  esac
done
[ -n "$ENV_FILE" ] || usage
[ -f "$ENV_FILE" ] || { echo "missing env file $ENV_FILE" >&2; exit 2; }
case "$ENV_FILE" in *[[:space:]]*) echo "systemd EnvironmentFile paths cannot contain whitespace" >&2; exit 2 ;; esac
[ -f "$HOME/deploy-build/scripts/ops/deploy/deploy-watch.sh" ] || {
  echo "$HOME/deploy-build does not contain scripts/ops/deploy/deploy-watch.sh" >&2
  exit 2
}

UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
cat >"$UNIT_DIR/cairn-self-deploy.service" <<EOF2
[Unit]
Description=Cairn self-deployment watcher

[Service]
Type=oneshot
UMask=0077
EnvironmentFile=$ENV_FILE
ExecStart=/bin/bash %h/deploy-build/scripts/ops/deploy/deploy-watch.sh
EOF2
cat >"$UNIT_DIR/cairn-self-deploy.timer" <<EOF2
[Unit]
Description=Check for deployable Cairn main commits

[Timer]
OnBootSec=60s
OnUnitActiveSec=5m
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF2
chmod 600 "$UNIT_DIR/cairn-self-deploy.service" "$UNIT_DIR/cairn-self-deploy.timer"
echo "wrote $UNIT_DIR/cairn-self-deploy.service and cairn-self-deploy.timer"
if [ "$NO_LOAD" = 0 ]; then
  systemctl --user daemon-reload
  systemctl --user enable --now cairn-self-deploy.timer
  echo "enabled cairn-self-deploy.timer"
fi
