#!/usr/bin/env bash
set -euo pipefail

OPS_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS_DST="$HOME/.config/systemd/user"
ENV_FILE="$HOME/.config/cairn/self-use-acceptance.env"

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (the provider key for the weekly run)" >&2; exit 2; }

mkdir -p "$HOME/cairn-eval" "$HOME/cairn-eval/work/home/.cairn/tools" "$HOME/cairn-eval/work/home/.ssh" "$HOME/cairn-eval/work/home/.cache/node/corepack" "$HOME/cairn-eval/srt" "$HOME/.local/state/cairn/self-use" "$UNITS_DST"
install -m 0755 "$OPS_SRC/eval-checkout.sh" "$HOME/cairn-eval/eval-checkout.sh"
MACMINI_SSH_HOST="${CAIRN_MACMINI_HOST:-$(ssh -G macmini 2>/dev/null | awk '/^hostname /{print $2; exit}' || true)}"
MACMINI_SSH_HOST="${MACMINI_SSH_HOST:-macmini.internal}"
node -e '
const fs = require("node:fs");
const [src, dst, home, miniHost] = process.argv.slice(1);
const rendered = fs.readFileSync(src, "utf8").replaceAll("$HOME", home).replaceAll("$MACMINI_SSH_HOST", miniHost);
JSON.parse(rendered);
fs.writeFileSync(dst, rendered, { mode: 0o644 });
' "$OPS_SRC/self-use-srt-settings.json" "$HOME/cairn-eval/srt-settings.json" "$HOME" "$MACMINI_SSH_HOST"

bash "$OPS_SRC/../deploy/install-host-units.sh" --group eval --no-load
systemctl --user daemon-reload

"$HOME/cairn-eval/eval-checkout.sh" --install
npm install --prefix "$HOME/cairn-eval/srt" --ignore-scripts @anthropic-ai/sandbox-runtime@0.0.83

systemctl --user enable --now cairn-self-use-scorecard.timer cairn-self-use-weekly.timer cairn-code-exam-harvest-weekly.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer cairn-desktop-idle.timer
systemctl --user list-timers cairn-self-use-scorecard.timer cairn-self-use-weekly.timer cairn-code-exam-harvest-weekly.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer --no-pager
