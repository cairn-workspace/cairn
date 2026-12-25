#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../../.." && pwd)"
COMPOSE_FILE="$REPO_ROOT/infra/compose/docker-compose.nat.yml"
DEFAULT_ENV_FILE="$REPO_ROOT/infra/compose/.env.nat"

MODE=""
HOST=""
PORT=""
CF_TOKEN=""
CF_TOKEN_SET=0
ENV_FILE="$DEFAULT_ENV_FILE"
DRY_RUN=0
NO_START=0

usage() {
  cat <<'EOF'
Usage: nat-vps-install.sh [options]

Deploy self-hosted Cairn on a NAT VPS (shared IPv4, single high port, no 80/443).

Options:
  --mode <http|https-cf>   Deployment mode (http-direct or HTTPS via Cloudflare DNS-01)
  --host <ip-or-domain>    Public shared IPv4 (http) or domain (https-cf)
  --port <1024..65535>     Forwarded NAT port (80, 443, and <1024 are rejected)
  --cf-token <token>       Cloudflare API token (Zone:DNS:Edit) for https-cf mode
                           (may also be supplied via CF_API_TOKEN env var)
  --env-file <path>        Path to env file (default: infra/compose/.env.nat)
  --dry-run                Validate & write env file without running docker or network calls
  --no-start               Write env file and print commands without starting containers
  -h, --help               Show this help
EOF
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

read_env_value() {
  local file="$1"
  local key="$2"
  if [ ! -f "$file" ]; then
    return 0
  fi
  local line
  line="$(grep -E "^${key}=" "$file" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    printf '%s' "${line#*=}"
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
    die "unable to generate random CAIRN_TOKEN (install openssl or node)"
  fi
}

generate_password() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 18 | tr '+/' '-_' | tr -d '=\n'
  elif command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(18).toString('base64url'))"
  elif [ -r /dev/urandom ]; then
    tr -dc 'A-Za-z0-9_-' </dev/urandom | head -c 24
  else
    die "unable to generate random CAIRN_PASSWORD (install openssl or node)"
  fi
}

validate_mode() {
  case "$1" in
    http|https-cf) ;;
    *) die "invalid --mode '$1' (expected 'http' or 'https-cf')" ;;
  esac
}

validate_port() {
  local raw="$1"
  if ! printf '%s' "$raw" | grep -Eq '^[0-9]+$'; then
    die "invalid --port '$raw' (must be an integer in 1024..65535)"
  fi
  local num=$((10#$raw))
  if [ "$num" -eq 80 ] || [ "$num" -eq 443 ]; then
    die "port $num is not allowed on NAT VPS mode (must be in 1024..65535, never 80 or 443)"
  fi
  if [ "$num" -lt 1024 ] || [ "$num" -gt 65535 ]; then
    die "invalid --port '$raw' (must be in 1024..65535)"
  fi
  PORT="$num"
}

validate_host() {
  local raw="$1"
  if [ -z "$raw" ]; then
    die "missing --host (shared IPv4 or domain)"
  fi
  case "$raw" in
    *://* | */* | *:* | *' '* | *$'\t'* | *$'\n'* | *'"'* | *"'"* | *'$'* | *'`'* | *'?'* | *'#'*)
      die "invalid --host '$raw' (pass a bare IPv4 or domain without scheme, port, or path)"
      ;;
  esac
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      [ "$#" -ge 2 ] || die "missing value for --mode"
      MODE="$2"
      shift 2
      ;;
    --host)
      [ "$#" -ge 2 ] || die "missing value for --host"
      HOST="$2"
      shift 2
      ;;
    --port)
      [ "$#" -ge 2 ] || die "missing value for --port"
      PORT="$2"
      shift 2
      ;;
    --cf-token)
      [ "$#" -ge 2 ] || die "missing value for --cf-token"
      CF_TOKEN="$2"
      CF_TOKEN_SET=1
      shift 2
      ;;
    --env-file)
      [ "$#" -ge 2 ] || die "missing value for --env-file"
      ENV_FILE="$2"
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

if [ -z "$MODE" ]; then
  if [ -t 0 ]; then
    printf 'Mode (http or https-cf) [https-cf]: '
    read -r MODE
    MODE="${MODE:-https-cf}"
  else
    die "missing --mode (expected 'http' or 'https-cf')"
  fi
fi
validate_mode "$MODE"

if [ -z "$HOST" ]; then
  if [ -t 0 ]; then
    if [ "$MODE" = "https-cf" ]; then
      printf 'Domain (managed in Cloudflare DNS): '
    else
      printf 'Public shared IPv4 or hostname: '
    fi
    read -r HOST
  else
    die "missing --host"
  fi
fi
validate_host "$HOST"

if [ -z "$PORT" ]; then
  if [ -t 0 ]; then
    printf 'Forwarded NAT port (1024..65535, e.g. 24443): '
    read -r PORT
  else
    die "missing --port"
  fi
fi
validate_port "$PORT"

EXISTING_TOKEN="$(read_env_value "$ENV_FILE" "CAIRN_TOKEN")"
EXISTING_PASSWORD="$(read_env_value "$ENV_FILE" "CAIRN_PASSWORD")"
EXISTING_CF_TOKEN="$(read_env_value "$ENV_FILE" "CF_API_TOKEN")"

if [ "$MODE" = "https-cf" ]; then
  if [ "$CF_TOKEN_SET" -eq 0 ]; then
    if [ -n "${CF_API_TOKEN:-}" ]; then
      CF_TOKEN="$CF_API_TOKEN"
    elif [ -n "$EXISTING_CF_TOKEN" ]; then
      CF_TOKEN="$EXISTING_CF_TOKEN"
    elif [ -t 0 ] && [ "$DRY_RUN" -eq 0 ]; then
      printf 'Cloudflare API token (hidden): '
      read -r -s CF_TOKEN
      printf '\n'
    elif [ "$DRY_RUN" -eq 1 ]; then
      CF_TOKEN="REPLACE_WITH_CF_API_TOKEN"
      printf 'note: no CF_API_TOKEN provided; wrote placeholder to %s (replace before starting)\n' "$ENV_FILE" >&2
    fi
  fi
  if [ -z "$CF_TOKEN" ]; then
    die "CF_API_TOKEN is required for --mode https-cf (pass --cf-token or set CF_API_TOKEN)"
  fi
  case "$CF_TOKEN" in
    *$'\n'* | *$'\r'*)
      die "CF_API_TOKEN must not contain newlines"
      ;;
  esac
fi

CAIRN_TOKEN="$EXISTING_TOKEN"
if [ -z "$CAIRN_TOKEN" ]; then
  CAIRN_TOKEN="$(generate_hex_token)"
fi

CAIRN_PASSWORD="$EXISTING_PASSWORD"
if [ -z "$CAIRN_PASSWORD" ]; then
  CAIRN_PASSWORD="$(generate_password)"
fi

if ! printf '%s' "$CAIRN_TOKEN" | grep -Eq '^[0-9a-f]{64}$'; then
  die "CAIRN_TOKEN in $ENV_FILE must be 64 lowercase hex characters"
fi

if [ "$MODE" = "https-cf" ]; then
  PROFILE="https-cf"
  ORIGIN="https://${HOST}:${PORT}"
else
  PROFILE="http-direct"
  ORIGIN="http://${HOST}:${PORT}"
fi

ENV_DIR="$(dirname -- "$ENV_FILE")"
mkdir -p "$ENV_DIR"

TMP_ENV="$(mktemp "$ENV_DIR/.env.nat.XXXXXX")"
trap 'rm -f "$TMP_ENV"' EXIT

(
  umask 077
  {
    printf 'CAIRN_MODE=%s\n' "$MODE"
    printf 'CAIRN_NAT_PORT=%s\n' "$PORT"
    printf 'CAIRN_WEB_ORIGIN=%s\n' "$ORIGIN"
    if [ "$MODE" = "https-cf" ]; then
      printf 'CAIRN_DOMAIN=%s\n' "$HOST"
      printf 'CF_API_TOKEN=%s\n' "$CF_TOKEN"
    else
      printf 'CAIRN_PUBLIC_HOST=%s\n' "$HOST"
    fi
    printf 'CAIRN_TOKEN=%s\n' "$CAIRN_TOKEN"
    printf 'CAIRN_PASSWORD=%s\n' "$CAIRN_PASSWORD"
  } > "$TMP_ENV"
)
chmod 600 "$TMP_ENV"
mv -f "$TMP_ENV" "$ENV_FILE"
chmod 600 "$ENV_FILE"
trap - EXIT

COMPOSE_CMD="docker compose -f $COMPOSE_FILE --env-file $ENV_FILE --profile $PROFILE up -d --build"

print_summary() {
  printf '\nNAT VPS configuration ready: %s (mode 0600)\n' "$ENV_FILE"
  printf 'Compose command:\n  %s\n' "$COMPOSE_CMD"
  printf 'Browser / apps/nsh URL:\n  %s/app\n' "$ORIGIN"
  printf 'Sign-in password / owner token:\n  stored in %s (CAIRN_PASSWORD / CAIRN_TOKEN)\n' "$ENV_FILE"
  printf 'Runner enrollment command:\n  cairn-runner start --server "%s"\n' "$ORIGIN"
  printf 'Office-network port checks:\n'
  printf '  macOS/Linux: curl -fsS -o /dev/null -w "%%{http_code}\\n" "%s/app"\n' "$ORIGIN"
  printf '  Windows PowerShell: Test-NetConnection -ComputerName "%s" -Port %s\n' "$HOST" "$PORT"
}

if [ "$DRY_RUN" -eq 1 ] || [ "$NO_START" -eq 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'dry-run: skipped docker compose and health check\n'
  else
    printf 'no-start: skipped docker compose and health check\n'
  fi
  print_summary
  exit 0
fi

command -v docker >/dev/null 2>&1 || die "docker is not installed or not in PATH"
docker compose version >/dev/null 2>&1 || die "docker compose plugin is required"
[ -f "$COMPOSE_FILE" ] || die "compose file not found: $COMPOSE_FILE"

docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" --profile "$PROFILE" up -d --build

printf 'Waiting for Cairn to become healthy on port %s...\n' "$PORT"
HEALTHY=0
ATTEMPT=1
while [ "$ATTEMPT" -le 60 ]; do
  if [ "$MODE" = "https-cf" ]; then
    if curl -fsS -k --max-time 5 --resolve "${HOST}:${PORT}:127.0.0.1" "https://${HOST}:${PORT}/app" >/dev/null 2>&1; then
      HEALTHY=1
      break
    fi
  else
    if curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/app" >/dev/null 2>&1; then
      HEALTHY=1
      break
    fi
  fi
  sleep 2
  ATTEMPT=$((ATTEMPT + 1))
done

if [ "$HEALTHY" -ne 1 ]; then
  die "health check timed out after 120s; inspect logs with: docker compose -f $COMPOSE_FILE --env-file $ENV_FILE --profile $PROFILE logs --tail 80"
fi

print_summary
