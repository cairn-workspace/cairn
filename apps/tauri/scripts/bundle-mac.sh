#!/usr/bin/env bash
# Builds the macOS DMG from the staged sidecars (scripts/release/stage-local-host.mjs) and refuses a DMG whose app macOS would
# not run: the .app inside the DMG, as a person gets it, must pass `codesign --verify --deep --strict`.
# The one way a Tauri DMG is made, on CI (.github/workflows/tauri-mac-build.yml) and on a Mac by hand.
#
#   apps/tauri/scripts/bundle-mac.sh [arm64|x64]     (CARGO_TARGET_DIR is honoured)
set -euo pipefail

arch="${1:-arm64}"
case "$arch" in
  arm64) target=aarch64-apple-darwin ;;
  x64) target=x86_64-apple-darwin ;;
  *)
    echo "bundle-mac: unsupported architecture '$arch'; expected arm64 or x64" >&2
    exit 2
    ;;
esac

tauri_dir="$(cd "$(dirname "$0")/.." && pwd)"
target_dir="${CARGO_TARGET_DIR:-$tauri_dir/src-tauri/target}"
dmg_dir="$target_dir/$target/release/bundle/dmg"

rm -rf "$dmg_dir" "$target_dir/$target/release/bundle/macos"
(cd "$tauri_dir" && npx -y @tauri-apps/cli@2 build --target "$target" --bundles dmg,app)

dmgs=("$dmg_dir"/*.dmg)
if [ "${#dmgs[@]}" -ne 1 ] || [ ! -f "${dmgs[0]}" ]; then
  echo "bundle-mac: expected one DMG in $dmg_dir" >&2
  exit 1
fi
dmg="${dmgs[0]}"

mount_point="$(mktemp -d)"
hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mount_point" "$dmg" >/dev/null
trap 'hdiutil detach "$mount_point" -quiet || hdiutil detach "$mount_point" -force -quiet; rmdir "$mount_point"' EXIT

apps=("$mount_point"/*.app)
if [ "${#apps[@]}" -ne 1 ] || [ ! -d "${apps[0]}" ]; then
  echo "bundle-mac: expected one .app in $dmg" >&2
  exit 1
fi
if ! codesign --verify --deep --strict --verbose=2 "${apps[0]}"; then
  echo "bundle-mac: $(basename "${apps[0]}") in $(basename "$dmg") fails codesign --verify --deep --strict" >&2
  exit 1
fi
echo "bundle-mac: $dmg"
