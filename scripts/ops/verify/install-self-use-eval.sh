#!/usr/bin/env bash
set -euo pipefail

OPS_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNITS_SRC="$(cd "$OPS_SRC/../../../infra/systemd" && pwd)"
UNITS_DST="$HOME/.config/systemd/user"
ENV_FILE="$HOME/.config/cairn/self-use-acceptance.env"

[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (the provider key for the weekly run)" >&2; exit 2; }

mkdir -p "$HOME/cairn-eval" "$HOME/cairn-eval/work/home/.cairn/tools" "$HOME/cairn-eval/work/home/.ssh" "$HOME/cairn-eval/work/home/.cache/node/corepack" "$HOME/cairn-eval/srt" "$HOME/.local/state/cairn/self-use" "$UNITS_DST"
install -m 0755 "$OPS_SRC/eval-checkout.sh" "$HOME/cairn-eval/eval-checkout.sh"
node -e '
const fs = require("node:fs");
const [src, dst, home] = process.argv.slice(1);
const rendered = fs.readFileSync(src, "utf8").replaceAll("$HOME", home);
JSON.parse(rendered);
fs.writeFileSync(dst, rendered, { mode: 0o644 });
' "$OPS_SRC/self-use-srt-settings.json" "$HOME/cairn-eval/srt-settings.json" "$HOME"

for unit in cairn-self-use-checkout.service cairn-self-use-scorecard.service cairn-self-use-scorecard.timer \
  cairn-self-use-weekly.service cairn-self-use-weekly.timer \
  cairn-code-exam-harvest-weekly.service cairn-code-exam-harvest-weekly.timer \
  cairn-unknown-bugs-nightly.service cairn-unknown-bugs-nightly.timer \
  cairn-agent-soak.service cairn-agent-soak.timer \
  cairn-desktop-idle.service cairn-desktop-idle.timer; do
  install -m 0644 "$UNITS_SRC/$unit" "$UNITS_DST/$unit"
done
systemctl --user daemon-reload

"$HOME/cairn-eval/eval-checkout.sh" --install
npm install --prefix "$HOME/cairn-eval/srt" --ignore-scripts @anthropic-ai/sandbox-runtime@0.0.83

systemctl --user enable --now cairn-self-use-scorecard.timer cairn-self-use-weekly.timer cairn-code-exam-harvest-weekly.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer cairn-desktop-idle.timer
systemctl --user list-timers cairn-self-use-scorecard.timer cairn-self-use-weekly.timer cairn-code-exam-harvest-weekly.timer cairn-unknown-bugs-nightly.timer cairn-agent-soak.timer --no-pager
