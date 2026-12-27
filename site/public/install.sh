#!/bin/sh
set -eu

REPO="cairn-workspace/cairn"
CHANNEL="${CAIRN_CHANNEL:-stable}"

while [ $# -gt 0 ]; do
  case "$1" in
    --channel|-c)
      [ $# -ge 2 ] || { printf 'cairn install error: missing value for %s\n' "$1" >&2; exit 1; }
      CHANNEL="$2"
      shift 2
      ;;
    --channel=*)
      CHANNEL="${1#--channel=}"
      shift
      ;;
    *)
      printf 'cairn install error: unknown option: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

case "${CHANNEL}" in
  stable)
    RELEASE_TAG="nsh-stable"
    ;;
  canary)
    RELEASE_TAG="nsh-canary"
    ;;
  *)
    printf 'cairn install error: unsupported channel: %s (expected stable or canary)\n' "${CHANNEL}" >&2
    exit 1
    ;;
esac

LATEST_JSON_URL="https://github.com/${REPO}/releases/download/${RELEASE_TAG}/latest.json"
INSTALL_DIR="${CAIRN_INSTALL_DIR:-/Applications}"
APP_NAME="Cairn.app"
TARGET_APP="${INSTALL_DIR}/${APP_NAME}"
DRY_RUN="${CAIRN_DRY_RUN:-0}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'cairn install error: %s\n' "$*" >&2
  exit 1
}

os_name="${CAIRN_OS_OVERRIDE:-$(uname -s)}"
arch_name="${CAIRN_ARCH_OVERRIDE:-$(uname -m)}"

case "${os_name}" in
  Darwin)
    case "${arch_name}" in
      arm64|aarch64)
        platform_key="macos-aarch64"
        ;;
      x86_64|amd64)
        platform_key="macos-x86_64"
        ;;
      *)
        fail "unsupported macOS architecture: ${arch_name}"
        ;;
    esac
    ;;
  Linux)
    say "Cairn does not ship a Linux desktop app yet."
    say "Run the server with Docker: https://github.com/${REPO}/blob/main/docs/getting-started.md#run-the-server-in-docker"
    exit 1
    ;;
  *)
    say "Unsupported OS for install.sh: ${os_name}"
    say "Download Cairn for macOS or Windows from https://github.com/${REPO}/releases/tag/${RELEASE_TAG}"
    exit 1
    ;;
esac

command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"

if [ -n "${CAIRN_RELEASE_JSON:-}" ]; then
  manifest_json="${CAIRN_RELEASE_JSON}"
else
  say "Fetching latest Cairn release metadata..."
  manifest_json="$(curl -fsSL "${LATEST_JSON_URL}")" || fail "could not fetch ${LATEST_JSON_URL}"
fi

parsed="$(
  MANIFEST_JSON="${manifest_json}" PLATFORM_KEY="${platform_key}" sh -c '
    if command -v python3 >/dev/null 2>&1; then
      python3 - <<PY
import json, os, sys
data = json.loads(os.environ["MANIFEST_JSON"])
key = os.environ["PLATFORM_KEY"]
entry = data.get("platforms", {}).get(key)
if not entry or not entry.get("url"):
    sys.exit(1)
print(data.get("version", ""))
print(entry["url"])
print(entry.get("sha256", ""))
PY
    elif command -v node >/dev/null 2>&1; then
      node -e "
const data = JSON.parse(process.env.MANIFEST_JSON);
const entry = (data.platforms || {})[process.env.PLATFORM_KEY];
if (!entry || !entry.url) process.exit(1);
console.log(data.version || '');
console.log(entry.url);
console.log(entry.sha256 || '');
"
    else
      exit 2
    fi
  '
)" || {
  if [ "${CHANNEL}" = "canary" ] && [ "${platform_key}" = "macos-x86_64" ]; then
    fail "Canary builds are currently available for Apple silicon only; Intel Macs can install Stable with: curl -fsSL https://cairne.org/install.sh | sh"
  fi
  fail "could not parse release metadata for ${platform_key} on ${CHANNEL} (python3 or node is required)"
}

version="$(printf '%s\n' "${parsed}" | sed -n '1p')"
download_url="$(printf '%s\n' "${parsed}" | sed -n '2p')"
expected_sha256="$(printf '%s\n' "${parsed}" | sed -n '3p')"

[ -n "${download_url}" ] || fail "missing download URL for ${platform_key}"

if [ "${DRY_RUN}" = "1" ]; then
  say "dry-run: channel=${CHANNEL}"
  say "dry-run: manifest=${LATEST_JSON_URL}"
  say "dry-run: platform=${platform_key}"
  say "dry-run: version=${version}"
  say "dry-run: url=${download_url}"
  say "dry-run: sha256=${expected_sha256}"
  say "dry-run: target=${TARGET_APP}"
  say "dry-run: would verify sha256, extract ${APP_NAME}, run xattr -cr, and ensure ad-hoc codesign"
  exit 0
fi

tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/cairn-install-XXXXXX")"
trap 'rm -rf "${tmp_dir}"' EXIT INT TERM

archive_path="${tmp_dir}/cairn.tar.gz"
say "Downloading Cairn ${version} (${platform_key})..."
curl -fL --progress-bar "${download_url}" -o "${archive_path}"

if [ -n "${expected_sha256}" ]; then
  say "Verifying SHA-256 checksum..."
  actual_sha256="$(shasum -a 256 "${archive_path}" | awk '{print $1}')"
  if [ "${actual_sha256}" != "${expected_sha256}" ]; then
    fail "SHA-256 mismatch (expected ${expected_sha256}, got ${actual_sha256})"
  fi
fi

say "Extracting ${APP_NAME}..."
extract_dir="${tmp_dir}/extract"
mkdir -p "${extract_dir}"
tar -xzf "${archive_path}" -C "${extract_dir}"

extracted_app="${extract_dir}/${APP_NAME}"
[ -d "${extracted_app}" ] || fail "archive did not contain ${APP_NAME}"

mkdir -p "${INSTALL_DIR}"
if [ -d "${TARGET_APP}" ]; then
  say "Replacing existing ${TARGET_APP}..."
  rm -rf "${TARGET_APP}"
fi

if [ -w "${INSTALL_DIR}" ]; then
  mv "${extracted_app}" "${TARGET_APP}"
  xattr -cr "${TARGET_APP}" || true
  if ! codesign --verify --deep --strict "${TARGET_APP}" >/dev/null 2>&1; then
    say "Applying local ad-hoc signature..."
    codesign --force --deep -s - "${TARGET_APP}"
  fi
else
  say "Administrator permission is required to write to ${INSTALL_DIR}..."
  sudo mv "${extracted_app}" "${TARGET_APP}"
  sudo xattr -cr "${TARGET_APP}" || true
  if ! codesign --verify --deep --strict "${TARGET_APP}" >/dev/null 2>&1; then
    say "Applying local ad-hoc signature..."
    sudo codesign --force --deep -s - "${TARGET_APP}"
  fi
fi

say "Installed Cairn ${version} to ${TARGET_APP}."
say "Launch it with: open -a \"${TARGET_APP}\""
