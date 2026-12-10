#!/usr/bin/env bash
set -euo pipefail

CHECKOUT="$HOME/cairn-eval/repo"
UNITS_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/systemd"
UNITS_DST="$HOME/.config/systemd/user"
ENV_FILE="$HOME/.config/cairn/self-use-acceptance.env"
ORIGIN="$(git -C "$(dirname "${BASH_SOURCE[0]}")" remote get-url origin)"

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (the provider key for the weekly run)" >&2; exit 2; }

if [ ! -d "$CHECKOUT/.git" ]; then
  mkdir -p "$(dirname "$CHECKOUT")"
  git clone --quiet "$ORIGIN" "$CHECKOUT"
fi
git -C "$CHECKOUT" fetch --quiet origin main
git -C "$CHECKOUT" checkout --quiet --detach origin/main
pnpm --dir "$CHECKOUT" install --frozen-lockfile --reporter=silent

mkdir -p "$UNITS_DST"
for unit in cairn-self-use-scorecard.service cairn-self-use-scorecard.timer \
  cairn-self-use-weekly.service cairn-self-use-weekly.timer; do
  install -m 0644 "$UNITS_SRC/$unit" "$UNITS_DST/$unit"
done
systemctl --user daemon-reload
systemctl --user enable --now cairn-self-use-scorecard.timer cairn-self-use-weekly.timer
systemctl --user list-timers cairn-self-use-scorecard.timer cairn-self-use-weekly.timer --no-pager
