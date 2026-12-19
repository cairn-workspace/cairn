#!/bin/bash
# One-time setup of the Mac mini for scripts/ops/release/desktop-idle-cost.mjs, run from a Cairn checkout on tw-dev:
#   apps/web/perf/desktop/mini-setup.sh
# Builds a throwaway copy of the Tauri shell with its own bundle id (never the installed Cairn.app) into
# ~/cairn-perf/Cairn.app on the mini. The shell only hosts a window; the page it shows comes from the replay host.
set -euo pipefail
MINI=${MINI_HOST:-macmini}
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"

ssh "$MINI" 'mkdir -p ~/cairn-perf/tauri'
rsync -a --delete --exclude target --exclude node_modules "$ROOT/apps/tauri/" "$MINI:cairn-perf/tauri/"
scp -q "$ROOT/apps/web/perf/desktop/measure.py" "$MINI:cairn-perf/measure.py"
ssh "$MINI" 'zsh -s' <<'REMOTE'
set -e
export PATH=$HOME/.cargo/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin
cd ~/cairn-perf/tauri/src-tauri
mkdir -p resources && touch resources/placeholder.txt
[ -f ~/cairn-perf/signing.key ] || cargo tauri signer generate --ci -w ~/cairn-perf/signing.key -p "" > /dev/null 2>&1
python3 - "$(cat ~/cairn-perf/signing.key.pub)" <<'PY'
import json, sys
config = json.load(open("tauri.conf.json"))
config["identifier"] = "com.xiechimon.cairn.perf"
config["plugins"]["updater"]["pubkey"] = sys.argv[1]
config["plugins"]["updater"]["dangerousInsecureTransportProtocol"] = True
config["bundle"]["targets"] = ["app"]
json.dump(config, open("tauri.conf.json", "w"), indent=2)
PY
export TAURI_SIGNING_PRIVATE_KEY=$(cat ~/cairn-perf/signing.key) TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
cargo tauri build --bundles app
rm -rf ~/cairn-perf/Cairn.app
cp -R target/release/bundle/macos/Cairn.app ~/cairn-perf/Cairn.app
REMOTE
echo "ready: $MINI:~/cairn-perf/Cairn.app"
