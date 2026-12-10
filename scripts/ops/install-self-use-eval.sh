#!/usr/bin/env bash
set -euo pipefail

OPS_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS_SRC="$OPS_SRC/systemd"
UNITS_DST="$HOME/.config/systemd/user"
ENV_FILE="$HOME/.config/cairn/self-use-acceptance.env"

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (the provider key for the weekly run)" >&2; exit 2; }

mkdir -p "$HOME/cairn-eval"
install -m 0755 "$OPS_SRC/eval-checkout.sh" "$HOME/cairn-eval/eval-checkout.sh"
"$HOME/cairn-eval/eval-checkout.sh" --install

mkdir -p "$UNITS_DST"
for unit in cairn-self-use-scorecard.service cairn-self-use-scorecard.timer \
  cairn-self-use-weekly.service cairn-self-use-weekly.timer; do
  install -m 0644 "$UNITS_SRC/$unit" "$UNITS_DST/$unit"
done
systemctl --user daemon-reload
systemctl --user enable --now cairn-self-use-scorecard.timer cairn-self-use-weekly.timer
systemctl --user list-timers cairn-self-use-scorecard.timer cairn-self-use-weekly.timer --no-pager
