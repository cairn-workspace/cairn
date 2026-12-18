#!/bin/bash
set -euo pipefail

# Builds the NSH desktop release on macOS: the .app, the update archive that both the NSH
# updater and the Tauri updater can install, the NSH manifest and the Tauri manifest.
#
# Required: VERSION, NSH_UPDATE_PUBLIC_KEY (text of the .pub), NSH_UPDATE_SECRET_KEY (path to
#           the .secret), OUT_DIR, BASE_URL
# Optional: TAURI_SIGNING_KEY (path to the minisign secret key; adds a Tauri manifest),
#           TEST_APP_ID (throwaway builds: other bundle id and its own data folder),
#           ALLOW_HTTP=1 (loopback test feeds only), PREBUILT_RUNNER=1 (skip the 3 minute own-runner
#           build; the archive is larger)

: "${VERSION:?}" "${NSH_UPDATE_PUBLIC_KEY:?}" "${NSH_UPDATE_SECRET_KEY:?}" "${OUT_DIR:?}" "${BASE_URL:?}"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STAMPED="$(mktemp -d)"
trap 'rm -rf "$STAMPED"' EXIT
rsync -a --exclude node_modules --exclude .nsh/out "$APP_DIR/" "$STAMPED/app/"

python3 - "$STAMPED/app/nsh.json" <<'PY'
import json, os, sys
path = sys.argv[1]
conf = json.load(open(path))
conf["version"] = os.environ["VERSION"]
conf["updater"]["publicKey"] = os.environ["NSH_UPDATE_PUBLIC_KEY"].strip()
if os.environ.get("ALLOW_HTTP") == "1":
    conf["updater"]["allowHttp"] = True
if os.environ.get("TEST_APP_ID"):
    conf["id"] = os.environ["TEST_APP_ID"]
if os.environ.get("TEST_APP_ID"):
    root = "${homeDir}/Library/Application Support/" + os.environ["TEST_APP_ID"]
    conf["capabilities"]["fs"]["read"] = [root]
    conf["capabilities"]["fs"]["write"] = [root]
json.dump(conf, open(path, "w"), indent=2)
PY

PACK="$STAMPED/pack"
mkdir -p "$PACK" "$OUT_DIR"
NSH_PATH="$PATH"
[ "${PREBUILT_RUNNER:-}" = 1 ] && NSH_PATH="$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '/.cargo/bin' | paste -sd: -)"
(cd "$STAMPED/app" && PATH="$NSH_PATH" nsh package src/App.tsx --target macos --sign - -o "$PACK")

ARCHIVE="Cairn-$VERSION-macos-aarch64.tar.gz"
APP="$PACK/Cairn.app"
ln -s Cairn "$APP/Contents/MacOS/cairn-tauri"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"
(cd "$PACK" && COPYFILE_DISABLE=1 tar -czf "$OUT_DIR/$ARCHIVE" Cairn.app)
cp -R "$APP" "$OUT_DIR/Cairn.app"

(cd "$STAMPED/app" && nsh update-manifest "$OUT_DIR/$ARCHIVE" --key "$NSH_UPDATE_SECRET_KEY" --base-url "$BASE_URL" -o "$OUT_DIR")
mkdir -p "$OUT_DIR/nsh"
mv "$OUT_DIR/latest.json" "$OUT_DIR/nsh/latest.json"
mv "$OUT_DIR/latest.json.sig" "$OUT_DIR/nsh/latest.json.sig"

if [ -n "${TAURI_SIGNING_KEY:-}" ]; then
  cargo tauri signer sign -f "$TAURI_SIGNING_KEY" -p "${TAURI_SIGNING_KEY_PASSWORD:-}" "$OUT_DIR/$ARCHIVE" >/dev/null
  python3 - "$OUT_DIR" "$ARCHIVE" "$VERSION" "$BASE_URL" <<'PY'
import datetime, json, sys
out, archive, version, base = sys.argv[1:5]
sig = open(f"{out}/{archive}.sig").read().strip()
entry = {"signature": sig, "url": f"{base.rstrip('/')}/{archive}"}
manifest = {
    "version": version,
    "notes": "",
    "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": {"darwin-aarch64": entry, "darwin-aarch64-app": entry},
}
json.dump(manifest, open(f"{out}/latest.json", "w"), indent=2)
PY
fi
ls -la "$OUT_DIR"
