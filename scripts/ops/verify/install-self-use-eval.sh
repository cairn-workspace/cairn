#!/usr/bin/env bash
set -euo pipefail

OPS_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS_DST="$HOME/.config/systemd/user"

mkdir -p "$HOME/cairn-eval" "$HOME/.local/state/cairn/self-use" "$UNITS_DST"
install -m 0755 "$OPS_SRC/eval-checkout.sh" "$HOME/cairn-eval/eval-checkout.sh"

bash "$OPS_SRC/../deploy/install-host-units.sh" --group eval --no-load
systemctl --user daemon-reload

"$HOME/cairn-eval/eval-checkout.sh" --install

systemctl --user enable --now cairn-self-use-scorecard.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer
systemctl --user list-timers cairn-self-use-scorecard.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer --no-pager
