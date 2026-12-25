#!/usr/bin/env bash
set -euo pipefail

DEFAULT_FRP_VERSION="0.72.1"
DEFAULT_CONFIG_PATH="/etc/cairn-frps/frps.toml"
INSTALL_BIN="/usr/local/bin/frps"
SYSTEMD_UNIT_NAME="cairn-frps.service"
SYSTEMD_UNIT_PATH="/etc/systemd/system/${SYSTEMD_UNIT_NAME}"

HOST=""
BIND_PORT=""
PUBLIC_PORT=""
TOKEN=""
TOKEN_SET=0
FRP_VERSION="$DEFAULT_FRP_VERSION"
CONFIG_PATH="$DEFAULT_CONFIG_PATH"
DRY_RUN=0
NO_START=0

usage() {
  cat <<'EOF'
Usage: install-nat-relay.sh [options]

Install a least-privilege frps relay on a Linux NAT VPS (shared IPv4, high ports only).
Zero Cairn control-plane data is stored on this VPS.

Options:
  --host <ip-or-domain>    Public shared IPv4 or domain of this NAT VPS
  --bind-port <port>       frp control tunnel port (1024..65535; never 80 or 443)
  --public-port <port>     Forwarded user-access port (1024..65535; distinct from --bind-port)
  --token <tok>            Shared auth token (generated as 64-hex if omitted; preserved on re-run)
  --frp-version <ver>      frp release version (default: 0.72.1)
  --config-path <path>     Target frps.toml path (default: /etc/cairn-frps/frps.toml)
  --dry-run                Validate & write frps.toml without downloading or invoking systemd
  --no-start               Write frps.toml and print commands without downloading or starting systemd
  -h, --help               Show this help
EOF
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

read_existing_token() {
  local file="$1"
  if [ ! -f "$file" ]; then
    return 0
  fi
  local line
  line="$(grep -E '^auth\.token[[:space:]]*=' "$file" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    printf '%s' "$line" | sed -E 's/^auth\.token[[:space:]]*=[[:space:]]*"([^"]*)".*$/\1/'
  fi
}

generate_hex_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
  elif [ -r /dev/urandom ]; then
    od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  else
    die "unable to generate random auth token (install openssl or node)"
  fi
}

validate_port() {
  local flag="$1"
  local raw="$2"
  local num
  if ! printf '%s' "$raw" | grep -Eq '^[0-9]+$'; then
    die "invalid ${flag} port '${raw}' (must be an integer in 1024..65535)"
  fi
  case "$raw" in
    0?*)
      die "invalid ${flag} port '${raw}' (leading zeros are not allowed)"
      ;;
  esac
  num=$((10#$raw))
  if [ "$num" -eq 80 ] || [ "$num" -eq 443 ]; then
    die "${flag} port ${num} is not allowed on NAT VPS relay (must be in 1024..65535, never 80 or 443)"
  fi
  if [ "$num" -lt 1024 ] || [ "$num" -gt 65535 ]; then
    die "invalid ${flag} port '${raw}' (must be in 1024..65535)"
  fi
  VALIDATED_PORT="$num"
}

validate_host() {
  local raw="$1"
  if [ -z "$raw" ]; then
    die "missing --host (shared IPv4 or domain)"
  fi
  case "$raw" in
    *://* | */* | *:* | *' '* | *$'\t'* | *$'\n'* | *$'\r'* | *'"'* | *"'"* | *'$'* | *'`'* | *'?'* | *'#'*)
      die "invalid --host '${raw}' (pass a bare IPv4 or domain without scheme, port, or path)"
      ;;
  esac
}

validate_frp_version() {
  local raw="$1"
  raw="${raw#v}"
  if ! printf '%s' "$raw" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z]+)*$'; then
    die "invalid --frp-version '${raw}' (expected semver such as 0.72.1)"
  fi
  FRP_VERSION="$raw"
}

validate_token() {
  local raw="$1"
  if [ -z "$raw" ]; then
    die "auth token must not be empty"
  fi
  case "$raw" in
    *$'\n'* | *$'\r'* | *'"'* | *'\'*)
      die "auth token must not contain quotes, backslashes, or newlines"
      ;;
  esac
}

VALIDATED_PORT=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      [ "$#" -ge 2 ] || die "missing value for --host"
      HOST="$2"
      shift 2
      ;;
    --bind-port)
      [ "$#" -ge 2 ] || die "missing value for --bind-port"
      BIND_PORT="$2"
      shift 2
      ;;
    --public-port)
      [ "$#" -ge 2 ] || die "missing value for --public-port"
      PUBLIC_PORT="$2"
      shift 2
      ;;
    --token)
      [ "$#" -ge 2 ] || die "missing value for --token"
      TOKEN="$2"
      TOKEN_SET=1
      shift 2
      ;;
    --frp-version)
      [ "$#" -ge 2 ] || die "missing value for --frp-version"
      FRP_VERSION="$2"
      shift 2
      ;;
    --config-path)
      [ "$#" -ge 2 ] || die "missing value for --config-path"
      CONFIG_PATH="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

if [ -z "$HOST" ]; then
  if [ -t 0 ]; then
    printf 'NAT VPS public shared IPv4 or domain: '
    read -r HOST
  else
    die "missing --host"
  fi
fi
validate_host "$HOST"

if [ -z "$BIND_PORT" ]; then
  if [ -t 0 ]; then
    printf 'frp control bind port (1024..65535, e.g. 20000): '
    read -r BIND_PORT
  else
    die "missing --bind-port"
  fi
fi
validate_port "--bind-port" "$BIND_PORT"
BIND_PORT="$VALIDATED_PORT"

if [ -z "$PUBLIC_PORT" ]; then
  if [ -t 0 ]; then
    printf 'Forwarded public access port (1024..65535, e.g. 20001): '
    read -r PUBLIC_PORT
  else
    die "missing --public-port"
  fi
fi
validate_port "--public-port" "$PUBLIC_PORT"
PUBLIC_PORT="$VALIDATED_PORT"

if [ "$BIND_PORT" -eq "$PUBLIC_PORT" ]; then
  die "--bind-port and --public-port must be distinct ports (both set to ${BIND_PORT})"
fi

validate_frp_version "$FRP_VERSION"

if [ -z "$CONFIG_PATH" ]; then
  die "missing value for --config-path"
fi

if [ "$TOKEN_SET" -eq 0 ]; then
  TOKEN="$(read_existing_token "$CONFIG_PATH")"
  if [ -z "$TOKEN" ]; then
    TOKEN="$(generate_hex_token)"
    if ! printf '%s' "$TOKEN" | grep -Eq '^[0-9a-f]{64}$'; then
      die "generated auth token failed 64-hex format check"
    fi
  fi
fi
validate_token "$TOKEN"

CONFIG_DIR="$(dirname -- "$CONFIG_PATH")"
mkdir -p "$CONFIG_DIR"

TMP_CONFIG="$(mktemp "${CONFIG_DIR}/.frps.toml.XXXXXX")"
cleanup_tmp() {
  rm -f "$TMP_CONFIG"
}
trap cleanup_tmp EXIT

(
  umask 077
  {
    printf 'bindPort = %s\n' "$BIND_PORT"
    printf '\n'
    printf 'auth.method = "token"\n'
    printf 'auth.token = "%s"\n' "$TOKEN"
    printf '\n'
    printf 'transport.tls.force = true\n'
    printf '\n'
    printf 'allowPorts = [{ single = %s }]\n' "$PUBLIC_PORT"
  } > "$TMP_CONFIG"
)
chmod 600 "$TMP_CONFIG"
mv -f "$TMP_CONFIG" "$CONFIG_PATH"
chmod 600 "$CONFIG_PATH"
trap - EXIT

print_summary() {
  printf '\nNAT VPS frps configuration ready: %s (mode 0600)\n' "$CONFIG_PATH"
  printf 'Relay topology:\n'
  printf '  Office PC -> %s:%s -> TLS frp tunnel (%s:%s) -> Home 127.0.0.1:8787\n' "$HOST" "$PUBLIC_PORT" "$HOST" "$BIND_PORT"
  printf 'Auth token:\n'
  printf '  Stored in %s (auth.token, mode 0600). Copy it privately; never pass it in logs.\n' "$CONFIG_PATH"
  printf 'Home Windows PowerShell command:\n'
  printf '  .\\connect-home-windows.ps1 -ServerHost "%s" -BindPort %s -PublicPort %s -TokenPath "C:\\path\\to\\frps-token.txt" -InstallTask\n' "$HOST" "$BIND_PORT" "$PUBLIC_PORT"
  printf 'Home macOS/Linux frpc config (~/.cairn/frp/frpc.toml, chmod 600):\n'
  printf '  serverAddr = "%s"\n' "$HOST"
  printf '  serverPort = %s\n' "$BIND_PORT"
  printf '  auth.method = "token"\n'
  printf '  auth.token = "<token-from-frps.toml>"\n'
  printf '  transport.tls.enable = true\n'
  printf '  [[proxies]]\n'
  printf '  name = "cairn-server"\n'
  printf '  type = "tcp"\n'
  printf '  localIP = "127.0.0.1"\n'
  printf '  localPort = 8787\n'
  printf '  remotePort = %s\n' "$PUBLIC_PORT"
  printf '  Run: frpc -c ~/.cairn/frp/frpc.toml\n'
  printf 'Office-network outbound checks:\n'
  printf '  macOS/Linux: nc -vz -w 5 "%s" %s\n' "$HOST" "$PUBLIC_PORT"
  printf '  HTTP probe:  curl -fsS -o /dev/null -w "%%{http_code}\\n" "http://%s:%s/app"\n' "$HOST" "$PUBLIC_PORT"
  printf '  PowerShell:  Test-NetConnection -ComputerName "%s" -Port %s\n' "$HOST" "$PUBLIC_PORT"
  printf 'Zero-install fallback (built-in Windows OpenSSH):\n'
  printf '  ssh -N -R %s:127.0.0.1:8787 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 user@%s\n' "$PUBLIC_PORT" "$HOST"
}

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'dry-run: validated config and skipped download and systemd setup\n'
  print_summary
  exit 0
fi

if [ "$NO_START" -eq 1 ]; then
  printf 'no-start: wrote config and skipped download and systemd setup\n'
  print_summary
  exit 0
fi

[ "$(uname -s)" = "Linux" ] || die "live installation supports Linux only (use --dry-run or --no-start elsewhere)"
command -v curl >/dev/null 2>&1 || die "curl is required to download frp"
command -v tar >/dev/null 2>&1 || die "tar is required to extract frp"
command -v systemctl >/dev/null 2>&1 || die "systemctl is required to manage ${SYSTEMD_UNIT_NAME}"

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64)
    FRP_ARCH="amd64"
    ;;
  aarch64|arm64)
    FRP_ARCH="arm64"
    ;;
  *)
    die "unsupported CPU architecture '${RAW_ARCH}' (supported: amd64, arm64)"
    ;;
esac

ARCHIVE_NAME="frp_${FRP_VERSION}_linux_${FRP_ARCH}.tar.gz"
BASE_URL="https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}"
STAGE_DIR="$(mktemp -d)"
cleanup_stage() {
  rm -rf "$STAGE_DIR"
}
trap cleanup_stage EXIT

printf 'Downloading %s...\n' "$ARCHIVE_NAME"
curl -fsSL -o "${STAGE_DIR}/${ARCHIVE_NAME}" "${BASE_URL}/${ARCHIVE_NAME}"

if command -v sha256sum >/dev/null 2>&1; then
  if curl -fsSL -o "${STAGE_DIR}/frp_sha256_checksums.txt" "${BASE_URL}/frp_sha256_checksums.txt"; then
    EXPECTED_SUM="$(grep "  ${ARCHIVE_NAME}\$" "${STAGE_DIR}/frp_sha256_checksums.txt" | awk '{print $1}' | head -n 1 || true)"
    if [ -z "$EXPECTED_SUM" ]; then
      die "checksum entry not found for ${ARCHIVE_NAME}"
    fi
    ACTUAL_SUM="$(sha256sum "${STAGE_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
    if [ "$ACTUAL_SUM" != "$EXPECTED_SUM" ]; then
      die "SHA256 checksum mismatch for ${ARCHIVE_NAME}"
    fi
  else
    printf 'warning: could not download frp_sha256_checksums.txt; skipping checksum verification\n' >&2
  fi
fi

tar -xzf "${STAGE_DIR}/${ARCHIVE_NAME}" -C "$STAGE_DIR"
EXTRACTED_BIN="${STAGE_DIR}/frp_${FRP_VERSION}_linux_${FRP_ARCH}/frps"
[ -f "$EXTRACTED_BIN" ] || die "frps binary not found in archive"

install -m 0755 "$EXTRACTED_BIN" "$INSTALL_BIN"

TMP_UNIT="${STAGE_DIR}/cairn-frps.service"
cat > "$TMP_UNIT" <<EOF
[Unit]
Description=Cairn NAT VPS Transparent Relay (frps)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${INSTALL_BIN} -c ${CONFIG_PATH}
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadOnlyPaths=${CONFIG_PATH}

[Install]
WantedBy=multi-user.target
EOF
chmod 644 "$TMP_UNIT"
mv -f "$TMP_UNIT" "$SYSTEMD_UNIT_PATH"

systemctl daemon-reload
systemctl enable --now "$SYSTEMD_UNIT_NAME"
systemctl is-active --quiet "$SYSTEMD_UNIT_NAME" || die "${SYSTEMD_UNIT_NAME} failed to start; inspect with: journalctl -u ${SYSTEMD_UNIT_NAME} -n 50"

printf 'Installed %s (v%s) and started %s\n' "$INSTALL_BIN" "$FRP_VERSION" "$SYSTEMD_UNIT_NAME"
print_summary
