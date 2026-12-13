#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
usage: deploy-self.sh <40-hex sha on origin/main> | --local <40-hex sha on main> [--now] | --recover
USAGE
  exit 2
}

STATE="$HOME/.local/state/cairn-deploy"
DATA_DIR="$HOME/.cairn-server/server"
DB="$DATA_DIR/server.db"
MIN_INTERVAL_SECONDS=900
LOCAL_BRANCH="${CAIRN_DEPLOY_LOCAL_BRANCH:-main}"
LOCAL_REF=refs/local/integration
LOCAL_REPO="${CAIRN_DEPLOY_LOCAL_REPO:-$HOME/Code/AgentProjects/cairn}"

log() { echo "$(date -u +%FT%TZ) $*"; }

sqlite_ro() {
  local path="$1" sql="$2"
  if [ ! -e "${path}-shm" ] && [ ! -e "${path}-wal" ]; then
    sqlite3 "file:${path}?immutable=1" "$sql"
  else
    sqlite3 -readonly "$path" "$sql"
  fi
}

require_drain_table() {
  local table="$1"
  [ -s "$DB" ] || return 0
  local exists
  exists="$(sqlite_ro "$DB" "select count(*) from sqlite_master where type='table' and name='$table'" 2>/dev/null)" ||
    refuse "cannot inspect live database for table $table"
  [ "$exists" = 1 ] || refuse "required drain table missing: $table"
}


precheck_cadence_and_work() {
  if [ -s "$STATE/deployed.json" ]; then
    local elapsed_since_deploy
    elapsed_since_deploy="$(node -e '
      const fs = require("node:fs");
      try {
        const row = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (row.result === "deployed" && typeof row.at === "string") {
          const ts = Date.parse(row.at);
          if (Number.isFinite(ts)) process.stdout.write(String(Math.floor((Date.now() - ts) / 1000)));
        }
      } catch {}
    ' "$STATE/deployed.json" 2>/dev/null || true)"
    if [ -n "$elapsed_since_deploy" ] && [ "$elapsed_since_deploy" -ge 0 ] && [ "$elapsed_since_deploy" -lt "$MIN_INTERVAL_SECONDS" ]; then
      log "skipping auto deploy during min-interval (${elapsed_since_deploy}s < ${MIN_INTERVAL_SECONDS}s)"
      return 1
    fi
  fi
  [ -s "$DB" ] || return 0
  require_drain_table computer_call
  require_drain_table chief_thread
  require_drain_table coordinator_input
  local c r i active_count
  c="$(sqlite_ro "$DB" "select count(*) from computer_call where state in ('dispatched','running') and tool <> 'request_takeover'")" || refuse "cannot query drain table computer_call"
  r="$(sqlite_ro "$DB" "select count(*) from chief_thread where activeRun is not null and archivedAt is null")" || refuse "cannot query drain table chief_thread"
  i="$(sqlite_ro "$DB" "select count(*) from coordinator_input i join chief_thread t on t.id=i.threadId where i.state='pending' and t.archivedAt is null")" || refuse "cannot query drain table coordinator_input"
  [[ "$c" =~ ^[0-9]+$ && "$r" =~ ^[0-9]+$ && "$i" =~ ^[0-9]+$ ]] || refuse "invalid drain count"
  active_count=$((c + r + i))
  if [ "$active_count" -gt 0 ]; then
    local open_work=""
    open_work="$(sqlite_ro "$DB" "select 'call:' || id || ' ' || tool || ' ' || state from computer_call where state in ('dispatched','running') and tool <> 'request_takeover'")" || refuse "cannot query drain table computer_call"
    open_work="$open_work"$'\n'"$(sqlite_ro "$DB" "select 'thread:' || id from chief_thread where activeRun is not null and archivedAt is null")" || refuse "cannot query drain table chief_thread"
    open_work="$open_work"$'\n'"$(sqlite_ro "$DB" "select 'input:' || i.id from coordinator_input i join chief_thread t on t.id=i.threadId where i.state='pending' and t.archivedAt is null")" || refuse "cannot query drain table coordinator_input"
    log "skipping auto deploy while active work is running (active=$active_count): $(printf '%s\n' "$open_work" | sed '/^$/d' | awk 'NR<=5' | paste -sd ';' - | sed 's/;/; /g')"
    return 1
  fi
  return 0
}

if [ "${1:-}" = --precheck ]; then
  if [ $# -eq 2 ] && [ "${2:-}" = --now ]; then
    exit 0
  fi
  [ $# -eq 1 ] || usage
  if precheck_cadence_and_work; then
    exit 0
  fi
  exit 1
fi


RECOVER_ONLY=0
LOCAL_MODE=0
DEPLOY_NOW=0
TARGET=""
if [ "${1:-}" = --recover ] && [ $# -eq 1 ]; then
  RECOVER_ONLY=1
elif [ "${1:-}" = --local ]; then
  LOCAL_MODE=1
  if [ $# -eq 2 ]; then
    TARGET="$2"
  elif [ $# -eq 3 ] && [ "${3:-}" = --now ]; then
    TARGET="$2"
    DEPLOY_NOW=1
  else
    usage
  fi
elif [ $# -eq 1 ]; then
  TARGET="$1"
else
  usage
fi
if [ "$RECOVER_ONLY" = 0 ]; then
  [[ "$TARGET" =~ ^[0-9a-f]{40}$ ]] || { echo "refused: '$TARGET' is not a full 40-hex SHA" >&2; exit 2; }
fi

BUILD_CHECKOUT="$HOME/deploy-build"
APP_ROOT="$HOME/cairn-server"
TOKEN_FILE="${CAIRN_DEPLOY_TOKEN_FILE:-}"
BACKUPS="$STATE/backups"
SCRATCH="$STATE/scratch"
RELEASES="$STATE/releases"
REPO=xiechimon/cairn
REQUIRED_CHECKS="check"
HEALTH_URL=http://127.0.0.1:8787
HEALTH_TRIES=60
HEALTH_INTERVAL=2
MACHINE_NAME="$(hostname -s)"
KEEP_SNAPSHOTS=2
KEEP_RELEASES=5
SYSTEMD_UNIT=cairn-server.service
COORDINATOR_WAIT_SECONDS=600
ARTIFACT_BASE="${CAIRN_DEPLOY_ARTIFACT_BASE:-}"
IN_PROGRESS="$STATE/in-progress"
BLOCKERS="$STATE/busy-blockers"
EXIT_REFUSED=2
EXIT_BUSY=75
EXIT_ROLLBACK_UNHEALTHY=3

refuse() { echo "refused: $*" >&2; exit "$EXIT_REFUSED"; }
busy() { printf '%s\n' "$*" >"$STATE/last-reason"; echo "busy: $*" >&2; exit "$EXIT_BUSY"; }

if [ "$LOCAL_MODE" = 1 ] && [ "$RECOVER_ONLY" = 0 ] &&
  { [ -z "$TOKEN_FILE" ] || [ ! -f "$TOKEN_FILE" ] || [ ! -r "$TOKEN_FILE" ]; }; then
  refuse "local deploy needs CAIRN_DEPLOY_TOKEN_FILE to name a readable token file; load ~/.config/cairn/deploy.env first, for example: set -a; . ~/.config/cairn/deploy.env; set +a"
fi

mkdir -p "$STATE" "$RELEASES" "$BACKUPS"
if [ -z "${CAIRN_DEPLOY_COPY_DIR:-}" ]; then
  ops_dir="$(cd "$(dirname "$0")" && pwd)"
  running_dir="$(mktemp -d "$STATE/deploy-self.running.XXXXXX")"
  cp "$0" "$running_dir/deploy-self.sh"
  cp "$ops_dir/github-ci-evidence.mjs" "$ops_dir/secret-redaction.mjs" "$ops_dir/stage-server-artifact.mjs" "$ops_dir/fetch-server-artifact.mjs" "$running_dir/"
  CAIRN_DEPLOY_COPY_DIR="$running_dir" exec bash "$running_dir/deploy-self.sh" "$@"
fi
OPS_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNNING_DIR="$(dirname "$0")"

LOCK="$STATE/lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then busy "deploy already running (pid $holder)"; fi
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || busy "deploy lock taken concurrently"
fi
echo $$ >"$LOCK/pid"
LEASE_OWNER=""
if [ -s "$STATE/lease-owner" ]; then
  LEASE_OWNER="$(cat "$STATE/lease-owner")"
fi
LEASE_FROZEN=0
STOP_FIRST=0
JOURNAL_PHASE=""
REASON=""
REPAIR_RETRIED=0
CANDIDATE=""
CANDIDATE_RELEASE=""
HELD_TARGET=""
HELD_RELEASE=""
MARKER_STATE="" 
SCAN_COMMITS=50
STEP_MARKER=""


owner_token() {
  [ -r "$TOKEN_FILE" ] || return 0
  sed -nE 's/^[[:space:]]*CAIRN_TOKEN[[:space:]]*=[[:space:]]*//p' "$TOKEN_FILE" | head -n1 |
    sed -E "s/[[:space:]]+$//; s/^\"(.*)\"$/\\1/; s/^'(.*)'$/\\1/"
}

auth_config() {
  local token
  token="$(owner_token)"
  token="${token//\\/\\\\}"
  token="${token//\"/\\\"}"
  [ -z "$token" ] || printf 'header = "Authorization: Bearer %s"\n' "$token"
}

lease_request() {
  auth_config |
    curl -sS --noproxy '*' --max-time 10 -K - -o "$STATE/lease-response" -w '%{http_code}' \
      -H "Origin: $HEALTH_URL" -H 'Content-Type: application/json' "$@" "$HEALTH_URL/api/server/deploy/lease"
}

release_lease() {
  [ "$LEASE_FROZEN" = 0 ] || return 0
  [ -n "$LEASE_OWNER" ] || return 0
  [[ "$LEASE_OWNER" =~ ^[0-9a-f-]{36}$ ]] || return 1
  lease_request -X DELETE --data-binary "{\"owner\":\"$LEASE_OWNER\"}" >/dev/null 2>&1 || true
  local tables
  tables="$(sqlite_ro "$DB" "select count(*) from sqlite_master where name='deploy_lease'" 2>/dev/null || echo 0)"
  if [ "$tables" = 1 ]; then
    sqlite3 -cmd '.timeout 10000' "$DB" "update deploy_lease set status='accepting', expiresAt=0 where id='server' and owner='$LEASE_OWNER';" || return 1
  fi
  rm -f "$STATE/lease-owner"
  LEASE_OWNER=""
}

restore_build_checkout() {
  if [ -d "$BUILD_CHECKOUT/.git" ] || [ -f "$BUILD_CHECKOUT/.git" ]; then
    if git -C "$BUILD_CHECKOUT" rev-parse --verify origin/main >/dev/null 2>&1; then
      git -C "$BUILD_CHECKOUT" checkout -q --detach origin/main >/dev/null 2>&1 || true
    fi
  fi
}

cleanup() {
  local status=$?
  if ! release_lease; then
    echo "CRITICAL: deployment lease resume failed" >&2
    status=$EXIT_ROLLBACK_UNHEALTHY
  fi
  restore_build_checkout
  rm -rf "$LOCK"
  if [ "${CAIRN_DEPLOY_COPY_DIR:-}" = "$RUNNING_DIR" ]; then rm -rf "$RUNNING_DIR"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

service_stop() { systemctl --user stop "$SYSTEMD_UNIT"; }
service_start() { systemctl --user start "$SYSTEMD_UNIT"; }

probe() {
  curl -s -o /dev/null -w '%{http_code}' --noproxy '*' --max-time 5 "$HEALTH_URL$1" || true
}

server_healthy() {
  local streak=0 i=0
  while [ "$i" -lt "$HEALTH_TRIES" ]; do
    local app me
    app="$(probe /app)"
    me="$(probe /api/user/me)"
    if [ "$app" = 200 ] && [[ "$me" =~ ^(200|401)$ ]]; then
      streak=$((streak + 1))
      [ "$streak" -ge 3 ] && return 0
      i=$((i + 1))
    elif [ "$me" = 503 ] || [ "$app" = 503 ]; then
      # Booting in progress: keep waiting without burning the health window.
      streak=0
    else
      streak=0
      i=$((i + 1))
    fi
    sleep "$HEALTH_INTERVAL"
  done
  return 1
}

real_path() {
  node -e 'process.stdout.write(require("node:fs").realpathSync(process.argv[1]))' "$1"
}

atomic_link() {
  local target="$1" tmp="$APP_ROOT.next.$$"
  rm -f "$tmp"
  ln -s "$target" "$tmp" || return 1
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$tmp" "$APP_ROOT" || {
    rm -f "$tmp"
    return 1
  }
}

restore_app_link() {
  [ -n "${PREVIOUS_RELEASE:-}" ] || return 0
  if [ -L "$APP_ROOT" ] || [ ! -e "$APP_ROOT" ]; then
    atomic_link "$PREVIOUS_RELEASE"
  fi
}

set_in_progress() {
  printf 'phase=%s\ntarget=%s\nprevious=%s\nsnapshot=%s\nrelease=%s\nprevious_release=%s\nreason=%s\nretried=%s\ncandidate=%s\ncandidate_release=%s\nlocal=%s\n' \
    "$1" "${HELD_TARGET:-$TARGET}" "$PREVIOUS" "${2:-}" "${3:-}" "${4:-}" \
    "$REASON" "$REPAIR_RETRIED" "$CANDIDATE" "$CANDIDATE_RELEASE" "$LOCAL_MODE" >"$IN_PROGRESS.tmp"
  mv "$IN_PROGRESS.tmp" "$IN_PROGRESS"
}

clear_in_progress() { rm -f "$IN_PROGRESS"; }

mark_failed() {
  mkdir -p "$STATE/failed"
  echo "$2" >"$STATE/failed/$1"
}

recorded() {
  sed -nE "s/.*\"$1\":\"([^\"]*)\".*/\1/p" "$STATE/deployed.json" 2>/dev/null
}

write_record() {
  local sha="$1" previous="$2" result="$3" failed="${4:-}" snapshot="${5:-}" record
  if [ "$result" = deployed ]; then release_lease || return 1; fi
  record="$(printf '{"sha":"%s","previous":"%s","result":"%s","failed":"%s","snapshot":"%s","at":"%s","host":"%s"}\n' \
    "$sha" "$previous" "$result" "$failed" "$snapshot" "$(date -u +%FT%TZ)" "$MACHINE_NAME")"
  printf '%s' "$record" >"$STATE/deployed.json.tmp" && mv "$STATE/deployed.json.tmp" "$STATE/deployed.json"
  printf '%s' "$record" >"$DATA_DIR/deploy.json.tmp" && mv "$DATA_DIR/deploy.json.tmp" "$DATA_DIR/deploy.json"
}

write_local_deploy_hold_for() {
  if [ -e "$STATE/hold" ]; then
    case "$(head -n1 "$STATE/hold")" in
      "local-deploy "*) ;;
      *)
        log "keeping manual hold; not writing local-deploy hold for $1"
        return 0
        ;;
    esac
  fi
  printf 'local-deploy %s\n' "$1" >"$STATE/hold.tmp"
  mv "$STATE/hold.tmp" "$STATE/hold"
}

write_local_deploy_hold() {
  [ "$LOCAL_MODE" = 1 ] || return 0
  write_local_deploy_hold_for "$TARGET"
}

active_work_count() {
  local computer=0 runs=0 inputs=0
  if [ -s "$DB" ]; then
    require_drain_table computer_call
    require_drain_table chief_thread
    require_drain_table coordinator_input
    computer="$(sqlite_ro "$DB" "select count(*) from computer_call where state in ('dispatched','running') and tool <> 'request_takeover'")" || refuse "cannot query drain table computer_call"
    runs="$(sqlite_ro "$DB" "select count(*) from chief_thread where activeRun is not null and archivedAt is null")" || refuse "cannot query drain table chief_thread"
    inputs="$(sqlite_ro "$DB" "select count(*) from coordinator_input i join chief_thread t on t.id=i.threadId where i.state='pending' and t.archivedAt is null")" || refuse "cannot query drain table coordinator_input"
    [[ "$computer" =~ ^[0-9]+$ && "$runs" =~ ^[0-9]+$ && "$inputs" =~ ^[0-9]+$ ]] || refuse "invalid drain count"
  fi
  echo $((computer + runs + inputs))
}

open_work_ids() {
  [ -s "$DB" ] || return 0
  require_drain_table computer_call
  require_drain_table chief_thread
  require_drain_table coordinator_input
  sqlite_ro "$DB" "select 'call:' || id from computer_call where state in ('dispatched','running') and tool <> 'request_takeover'" || refuse "cannot query drain table computer_call"
  sqlite_ro "$DB" "select 'thread:' || id from chief_thread where activeRun is not null and archivedAt is null" || refuse "cannot query drain table chief_thread"
  sqlite_ro "$DB" "select 'input:' || i.id from coordinator_input i join chief_thread t on t.id=i.threadId where i.state='pending' and t.archivedAt is null" || refuse "cannot query drain table coordinator_input"
}

still_open_blockers() {
  [ -s "$BLOCKERS" ] || return 1
  local open
  open="$(open_work_ids)"
  [ -n "$open" ] || return 1
  grep -Fxf "$BLOCKERS" <<<"$open" | paste -sd' ' - | grep .
}

acquire_lease() {
  local status fresh=0
  [ -n "$LEASE_OWNER" ] || { LEASE_OWNER="$(node -e 'process.stdout.write(crypto.randomUUID())')"; fresh=1; }
  printf '%s\n' "$LEASE_OWNER" >"$STATE/lease-owner"
  status="$(lease_request -X PUT --data-binary "{\"owner\":\"$LEASE_OWNER\",\"ttlMs\":3600000}")" || true
  case "$status" in
    200) ;;
    404) refuse "server lacks the deployment lease endpoint" ;;
    000 | '')
      if [ "${ALLOW_DEAD_HTTP:-0}" = 1 ]; then
        if [ "$fresh" = 1 ]; then LEASE_OWNER=""; rm -f "$STATE/lease-owner"; fi
        return 1
      fi
      refuse "no response to the deployment lease request"
      ;;
    *) refuse "deployment lease request answered HTTP $status" ;;
  esac
}

wait_for_active_work() {
  local deadline=$(( $(date +%s) + COORDINATOR_WAIT_SECONDS )) open
  while :; do
    open="$(active_work_count)"
    [[ "$open" =~ ^[0-9]+$ ]] || refuse "invalid active work count"
    [ "$open" = 0 ] && return 0
    if [ "$(date +%s)" -ge "$deadline" ]; then
      open_work_ids >"$BLOCKERS"
      busy "active work is still running ($open after ${COORDINATOR_WAIT_SECONDS}s)"
    fi
    sleep 1
  done
}

package_manager() {
  node -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(p.packageManager)' \
    "$1/package.json"
}

fetch_target_ref() {
  if [ "$LOCAL_MODE" = 1 ]; then
    git -C "$BUILD_CHECKOUT" fetch -q --tags --force "$LOCAL_REPO" "+refs/heads/$LOCAL_BRANCH:$LOCAL_REF"
  else
    git -C "$BUILD_CHECKOUT" fetch -q --tags --force origin main
  fi
}

check_out_target() {
  fetch_target_ref &&
  git -C "$BUILD_CHECKOUT" checkout -q --detach "$TARGET"
}

background_command() {
  if command -v nice >/dev/null 2>&1; then
    printf 'nice -n 10'
  fi
}

install_dependencies_in() {
  local dir="$1" pkg
  pkg="$(package_manager "$dir")" || return 1
  (cd "$dir" && $(background_command) npx -y "$pkg" install --frozen-lockfile --ignore-scripts --reporter=silent)
}

build_target() {
  local pkg
  pkg="$(package_manager "$BUILD_CHECKOUT")" || return 1
  (cd "$BUILD_CHECKOUT/apps/server" && $(background_command) node build.mjs) || return 1
  (cd "$BUILD_CHECKOUT" && $(background_command) npx -y "$pkg" --filter @cairn/web build)
}

rehearse_migrations() {
  local copy="$SCRATCH/server.db" count
  rm -rf "$SCRATCH" || return 1
  mkdir -p "$SCRATCH" || return 1
  sqlite3 "$DB" ".backup '$copy'" || return 1
  count="$(sqlite3 "$copy" 'select count(*) from __drizzle_migrations')" || return 1
  [ "$count" -gt 0 ] || return 1
  (cd "$BUILD_CHECKOUT" && node --import tsx --input-type=module \
    -e 'const { openDbWithHandle } = await import(process.argv[1]); openDbWithHandle(process.argv[2]).close();' \
    "$BUILD_CHECKOUT/apps/server/src/db/client.ts" "$copy") || return 1
  [ "$(sqlite3 "$copy" 'pragma integrity_check')" = ok ] || return 1
  [ -z "$(sqlite3 "$copy" 'pragma foreign_key_check')" ] || return 1
  rm -rf "$SCRATCH"
}

copy_sidecar_to_release() {
  local release="$1" sidecar
  for sidecar in "$PREVIOUS_RELEASE"/tsnet-sidecar*; do
    [ ! -f "$sidecar" ] || cp -p "$sidecar" "$release/" || return 1
  done
}

rehearse_migrations_from_release() {
  local release="$1" copy="$SCRATCH/server.db" count
  rm -rf "$SCRATCH" || return 1
  mkdir -p "$SCRATCH" || return 1
  sqlite3 "$DB" ".backup '$copy'" || return 1
  count="$(sqlite3 "$copy" 'select count(*) from __drizzle_migrations')" || return 1
  [ "$count" -gt 0 ] || return 1
  (cd "$release" && node "$release/dist/rehearse-migrations.mjs" "$copy") || return 1
  [ "$(sqlite3 "$copy" 'pragma integrity_check')" = ok ] || return 1
  [ -z "$(sqlite3 "$copy" 'pragma foreign_key_check')" ] || return 1
  rm -rf "$SCRATCH"
}

stage_release() {
  RELEASE_DIR="$RELEASES/$(date -u +%Y%m%dT%H%M%SZ)-${TARGET:0:12}"
  [ ! -e "$RELEASE_DIR" ] || RELEASE_DIR="$RELEASE_DIR-$$"
  node "$OPS_DIR/stage-server-artifact.mjs" "$BUILD_CHECKOUT" "$RELEASE_DIR" "$TARGET" || return 1
  copy_sidecar_to_release "$RELEASE_DIR"
}

fetch_prebuilt_release() {
  RELEASE_DIR="$RELEASES/$(date -u +%Y%m%dT%H%M%SZ)-${TARGET:0:12}"
  [ ! -e "$RELEASE_DIR" ] || RELEASE_DIR="$RELEASE_DIR-$$"
  local fetch_args=(--repo "$REPO" --sha "$TARGET" --dest "$RELEASE_DIR")
  [ -z "$ARTIFACT_BASE" ] || fetch_args+=(--base-url "$ARTIFACT_BASE")
  if ! node "$OPS_DIR/fetch-server-artifact.mjs" "${fetch_args[@]}"; then
    rm -rf "$RELEASE_DIR"
    RELEASE_DIR=""
    return 1
  fi
  if ! copy_sidecar_to_release "$RELEASE_DIR" || ! rehearse_migrations_from_release "$RELEASE_DIR"; then
    rm -rf "$RELEASE_DIR"
    RELEASE_DIR=""
    return 1
  fi
  return 0
}

deployed_sha() {
  local raw=""
  [ -f "$APP_ROOT/DEPLOYED_SHA" ] && raw="$(head -n1 "$APP_ROOT/DEPLOYED_SHA" | tr -d '[:space:]')"
  [ -n "$raw" ] || return 1
  git -C "$BUILD_CHECKOUT" rev-parse --verify "$raw^{commit}" 2>/dev/null
}

candidate_protocol_floor() {
  local src
  src="$(git -C "$BUILD_CHECKOUT" show "$TARGET:packages/shared/src/records/machine-capabilities.ts" 2>/dev/null)" ||
    refuse "cannot read MIN_SUPPORTED_RUNNER_PROTOCOL from the candidate"
  printf '%s\n' "$src" | node -e "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{const m=s.match(/export const MIN_SUPPORTED_RUNNER_PROTOCOL\s*=\s*(\d+)/);if(!m)process.exit(2);process.stdout.write(m[1]);});" 2>/dev/null ||
    refuse "cannot read MIN_SUPPORTED_RUNNER_PROTOCOL from the candidate"
}

check_protocol_floor() {
  [ -s "$DB" ] || return 0
  require_drain_table machine
  local floor
  floor="$(candidate_protocol_floor)"
  [[ "$floor" =~ ^[0-9]+$ ]] || refuse "invalid MIN_SUPPORTED_RUNNER_PROTOCOL in the candidate"
  local cutoff_ms
  cutoff_ms=$(( $(date +%s) * 1000 - 86400000 ))
  local stale
  stale="$(sqlite_ro "$DB" "select id || ' ' || name || ' proto=' || coalesce(json_extract(capabilities,'$.runnerProtocolVersion'),0) from machine where lastSeenAt >= $cutoff_ms and coalesce(json_extract(capabilities,'$.runnerProtocolVersion'),0) < $floor order by lastSeenAt desc limit 10" 2>/dev/null)" ||
    refuse "cannot inspect runner protocol versions in the live database"
  if [ -n "$stale" ]; then
    refuse "candidate MIN_SUPPORTED_RUNNER_PROTOCOL=$floor exceeds protocol of runners seen in the last 24h: $(printf '%s\n' "$stale" | paste -sd ';' - | sed 's/;/; /g')"
  fi
}

prepare_previous_release() {
  PREVIOUS_RELEASE=""
  if [ -L "$APP_ROOT" ] || [ ! -d "$APP_ROOT" ]; then
    [ -e "$APP_ROOT" ] || refuse "application path $APP_ROOT does not exist"
    PREVIOUS_RELEASE="$(real_path "$APP_ROOT")"
    [ -f "$PREVIOUS_RELEASE/DEPLOYED_SHA" ] || refuse "active release has no DEPLOYED_SHA"
    return 0
  fi
  PREVIOUS_RELEASE="$RELEASES/legacy-$(date -u +%Y%m%dT%H%M%SZ)-${PREVIOUS:0:12}"
  [ ! -e "$PREVIOUS_RELEASE" ] || refuse "legacy release path already exists"
  mkdir -p "$PREVIOUS_RELEASE" || refuse "cannot create legacy release"
  rsync -a "$APP_ROOT/" "$PREVIOUS_RELEASE/" || refuse "cannot copy the legacy application directory"
  printf '%s\n' "$PREVIOUS" >"$PREVIOUS_RELEASE/DEPLOYED_SHA"
}

snapshot_db() {
  SNAPSHOT="$BACKUPS/predeploy-$(date -u +%Y%m%dT%H%M%SZ)-${PREVIOUS:0:12}.db"
  sqlite3 "$DB" ".backup '$SNAPSHOT'" || return 1
  [ "$(sqlite3 "file:${SNAPSHOT}?immutable=1" 'pragma integrity_check')" = ok ] || return 1
}

prune_snapshots() {
  local keep="$1"
  ls -1 "$BACKUPS"/predeploy-*.db 2>/dev/null | sort -r | tail -n +"$((keep + 1))" | while read -r file; do rm -f "$file"; done || true
}

snapshot_bytes_required() {
  local total=$((128 * 1024 * 1024)) file size
  for file in "$DB" "$DB-wal"; do
    if [ -e "$file" ]; then
      size="$(stat -c %s "$file" 2>/dev/null || echo 0)"
      [[ "$size" =~ ^[0-9]+$ ]] || size=0
      total=$((total + size))
    fi
  done
  printf '%s\n' "$total"
}

snapshot_space_available() {
  df -P -B1 "$BACKUPS" 2>/dev/null | awk 'NR == 2 { print $4 }'
}

ensure_snapshot_space() {
  local free required
  required="$(snapshot_bytes_required)"
  free="$(snapshot_space_available)"
  [[ "$free" =~ ^[0-9]+$ ]] || busy "cannot measure free disk space for the database snapshot"
  [ "$free" -ge "$required" ] || busy "insufficient free disk space for the database snapshot (${free} bytes free, ${required} required)"
}

UNTRACKED_TABLES=" __drizzle_migrations deploy_lease "
HEARTBEAT_COLUMNS=" machine.lastSeenAt machine.capabilities "

user_tables() {
  local names
  names="$(sqlite_ro "$1" "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")" || return 1
  [ -n "$names" ] || return 1
  while read -r table; do [[ "$UNTRACKED_TABLES" == *" $table "* ]] || echo "$table"; done <<<"$names"
}

quoted_columns() {
  local names column quoted=""
  names="$(sqlite_ro "$1" "select name from pragma_table_info('$2')")" || return 1
  while read -r column; do
    [[ "$HEARTBEAT_COLUMNS" == *" $2.$column "* ]] && continue
    quoted+="${quoted:+,}\"${column//\"/\"\"}\""
  done <<<"$names"
  echo "${quoted:-1}"
}

added_column_checks() {
  sqlite_ro "$DB" "attach 'file:${1}?immutable=1' as snap;
    select group_concat('\"' || replace(c.name, '\"', '\"\"') || '\" is not ' || coalesce(c.dflt_value, 'null'), ' or ')
    from pragma_table_info('$2', 'main') c
    where c.name not in (select name from pragma_table_info('$2', 'snap'));"
}

writes_after_snapshot() {
  local snapshot="$1" table columns added differing snapshot_tables current_tables
  snapshot_tables="$(user_tables "$snapshot")" || return 0
  current_tables="$(user_tables "$DB")" || return 0
  while read -r table; do
    grep -qxF "$table" <<<"$current_tables" || return 0
    columns="$(quoted_columns "$snapshot" "$table")" || return 0
    added="$(added_column_checks "$snapshot" "$table")" || return 0
    differing="$(sqlite_ro "$DB" "attach 'file:${snapshot}?immutable=1' as snap;
      select (select count(*) from (select $columns from main.\"$table\" except select $columns from snap.\"$table\"))
           + (select count(*) from (select $columns from snap.\"$table\" except select $columns from main.\"$table\"))
           + (select count(*) from main.\"$table\" where ${added:-0});")" || return 0
    [ "$differing" = 0 ] || return 0
  done <<<"$snapshot_tables"
  while read -r table; do
    grep -qxF "$table" <<<"$snapshot_tables" && continue
    [ "$(sqlite_ro "$DB" "select count(*) from \"$table\"")" = 0 ] || return 0
  done <<<"$current_tables"
  return 1
}

restore_snapshot() {
  local snapshot="$1" failed_dir="$2" file
  [ -s "$snapshot" ] || return 1
  mkdir -p "$failed_dir" || return 1
  for file in server.db server.db-wal server.db-shm; do
    [ ! -e "$DATA_DIR/$file" ] || mv "$DATA_DIR/$file" "$failed_dir/$file.$(date -u +%Y%m%dT%H%M%SZ).$$" || return 1
  done
  cp "$snapshot" "$DB.restoring" && mv "$DB.restoring" "$DB"
}

critical() {
  write_record "$PREVIOUS" "$PREVIOUS" rollback-unhealthy "$TARGET" "${SNAPSHOT:-}" || true
  clear_in_progress
  echo "CRITICAL: $*" >&2
  exit "$EXIT_ROLLBACK_UNHEALTHY"
}

restart_previous() {
  log "restarting $PREVIOUS: $1"
  if [ "$STOP_FIRST" = 1 ]; then
    service_stop || critical "could not stop the server before restarting $PREVIOUS"
  fi
  restore_app_link || true
  if service_start && server_healthy; then
    clear_in_progress
    echo "$1; restarted $PREVIOUS with its DB untouched" >&2
    exit 1
  fi
  critical "$1, and $PREVIOUS did not come back healthy"
}

roll_back() {
  local reason="$1" failed_dir
  log "rolling back to $PREVIOUS: $reason"
  service_stop || critical "could not stop the server to roll back $TARGET"
  mark_failed "$TARGET" "$reason"
  restore_app_link || critical "could not point the application path at $PREVIOUS_RELEASE"
  if writes_after_snapshot "$SNAPSHOT"; then
    log "data changed after the snapshot; keeping the DB and rolling back code only"
    if service_start && server_healthy; then
      write_record "$PREVIOUS" "$PREVIOUS" rolled-back-code "$TARGET" "$SNAPSHOT"
      clear_in_progress
      echo "deploy of $TARGET failed ($reason); rolled code back to $PREVIOUS and kept the DB, which changed after the snapshot" >&2
      exit 1
    fi
    critical "$PREVIOUS is unhealthy on the DB that changed after the snapshot"
  fi
  failed_dir="$BACKUPS/failed-$(date -u +%Y%m%dT%H%M%SZ)-${TARGET:0:12}"
  set_in_progress restoring "$SNAPSHOT" "$RELEASE_DIR" "$PREVIOUS_RELEASE"
  restore_snapshot "$SNAPSHOT" "$failed_dir" || critical "restoring $SNAPSHOT failed; failed DB in $failed_dir"
  set_in_progress restored "$SNAPSHOT" "$RELEASE_DIR" "$PREVIOUS_RELEASE"
  if service_start && server_healthy; then
    write_record "$PREVIOUS" "$PREVIOUS" rolled-back "$TARGET" "$SNAPSHOT"
    clear_in_progress
    echo "deploy of $TARGET failed ($reason); rolled back to $PREVIOUS, failed DB kept in $failed_dir" >&2
    exit 1
  fi
  critical "rollback to $PREVIOUS is unhealthy"
}

prune_old() {
  prune_snapshots "$KEEP_SNAPSHOTS"
  ls -1d "$RELEASES"/* 2>/dev/null | sort -r | tail -n +"$((KEEP_RELEASES + 1))" | while read -r dir; do
    [ "$dir" = "$PREVIOUS_RELEASE" ] || [ "$dir" = "${RELEASE_DIR:-}" ] || rm -rf "$dir"
  done
}

freeze_unconfirmed() {
  LEASE_FROZEN=1
  echo "CRITICAL: $1" >&2
  exit "$EXIT_ROLLBACK_UNHEALTHY"
}

recover_interrupted() {
  [ -e "$IN_PROGRESS" ] || return 0
  local phase="" snapshot="" release="" previous_release="" key value interrupted_local=0
  while IFS='=' read -r key value; do
    case "$key" in
      phase) phase="$value" ;;
      target) TARGET="$value" ;;
      previous) PREVIOUS="$value" ;;
      snapshot) snapshot="$value" ;;
      release) release="$value" ;;
      previous_release) previous_release="$value" ;;
      local) interrupted_local="$value" ;;
    esac
  done <"$IN_PROGRESS"
  SNAPSHOT="$snapshot"
  RELEASE_DIR="$release"
  PREVIOUS_RELEASE="$previous_release"
  log "recovering an interrupted deploy of $TARGET (phase $phase)"
  if [ "$phase" = building ]; then
    clear_in_progress
    return 0
  fi
  if [ "$phase" != restoring ] && [ "$phase" != restored ] && ! ALLOW_DEAD_HTTP=1 acquire_lease; then
    service_stop || freeze_unconfirmed "could not confirm the server stopped while it was unreachable"
  fi
  if [ "$phase" = restoring ] || [ "$phase" = restored ]; then
    service_stop || freeze_unconfirmed "could not confirm the server stopped during recovery"
    restore_app_link || critical "could not restore the previous application path"
    if [ "$phase" = restoring ]; then
      restore_snapshot "$SNAPSHOT" "$BACKUPS/failed-recovery-${TARGET:0:12}" || critical "could not restore $SNAPSHOT during recovery"
    fi
    if service_start && server_healthy; then
      write_record "$PREVIOUS" "$PREVIOUS" rolled-back "$TARGET" "$SNAPSHOT"
      clear_in_progress
      exit 1
    fi
    critical "interrupted rollback is unhealthy"
  fi
  if [ -n "$RELEASE_DIR" ] && [ "$(real_path "$APP_ROOT" 2>/dev/null || echo missing)" = "$(real_path "$RELEASE_DIR" 2>/dev/null || echo none)" ]; then
    if service_start && server_healthy; then
      write_record "$TARGET" "$PREVIOUS" deployed "" "$SNAPSHOT"
      if [ "$interrupted_local" = 1 ]; then
        write_local_deploy_hold_for "$TARGET"
      fi
      clear_in_progress
      return 0
    fi
    [ -s "$SNAPSHOT" ] && roll_back "interrupted deploy was unhealthy"
  fi
  [ -s "$SNAPSHOT" ] && roll_back "interrupted deploy had no healthy target"
  STOP_FIRST=1
  restart_previous "interrupted deploy had no snapshot"
}


build_candidate() {
  if [ "$LOCAL_MODE" = 0 ]; then
    if fetch_prebuilt_release; then
      log "staged prebuilt artifact for ${TARGET:0:12}"
      return 0
    fi
    log "prebuilt artifact unavailable for ${TARGET:0:12}; falling back to local build"
  fi
  check_out_target && install_dependencies_in "$BUILD_CHECKOUT" && rehearse_migrations && build_target && stage_release
}
REQUESTED_TARGET="$TARGET"
REQUESTED_LOCAL_MODE="$LOCAL_MODE"
LOCAL_MODE=0
recover_interrupted
TARGET="$REQUESTED_TARGET"
LOCAL_MODE="$REQUESTED_LOCAL_MODE"
[ "$RECOVER_ONLY" = 0 ] || exit 0

if [ "$LOCAL_MODE" = 1 ]; then
  fetch_target_ref || refuse "cannot fetch $LOCAL_BRANCH from $LOCAL_REPO"
  git -C "$BUILD_CHECKOUT" merge-base --is-ancestor "$TARGET" "$LOCAL_REF" ||
    refuse "$TARGET is not on $LOCAL_BRANCH"
else
  fetch_target_ref || refuse "cannot fetch origin/main"
  git -C "$BUILD_CHECKOUT" merge-base --is-ancestor "$TARGET" origin/main || refuse "$TARGET is not on origin/main"
fi
if [ -e "$STATE/hold" ]; then
  hold_first="$(head -n1 "$STATE/hold")"
  local_deploy_hold=0
  if [ "$LOCAL_MODE" = 1 ]; then
    case "$hold_first" in
      "local-deploy "*) local_deploy_hold=1 ;;
    esac
  fi
  [ "$local_deploy_hold" = 1 ] || busy "hold: $hold_first"
fi
[ ! -e "$STATE/failed/$TARGET" ] || refuse "$TARGET already failed: $(head -n1 "$STATE/failed/$TARGET")"
if waiting="$(still_open_blockers)"; then
  busy "waiting for the work that held the last attempt to finish ($waiting); claims stay open"
fi
rm -f "$BLOCKERS"
PREVIOUS="$(deployed_sha)" || refuse "cannot resolve the currently deployed SHA"
if [ "$PREVIOUS" = "$TARGET" ]; then
  if server_healthy; then
    write_record "$TARGET" "$(recorded previous)" deployed "" ""
    write_local_deploy_hold
    log "already deployed: $TARGET"
    exit 0
  fi
  echo "already at $TARGET but unhealthy; recover by hand" >&2
  exit 1
fi

if [ "$LOCAL_MODE" = 0 ]; then
  required_csv="${REQUIRED_CHECKS// /,}"
  evidence_error="$(node "$OPS_DIR/github-ci-evidence.mjs" --repo "$REPO" --sha "$TARGET" --required "$required_csv" --state "$STATE" 2>&1)" ||
    refuse "$evidence_error"
fi

if [ "$LOCAL_MODE" = 1 ] && [ "$DEPLOY_NOW" = 0 ] && ! precheck_cadence_and_work; then
  exit 0
fi

check_protocol_floor

prepare_previous_release
log "building $TARGET"
set_in_progress building
if ! build_candidate; then
  mark_failed "$TARGET" "install, build, or migration rehearsal failed"
  clear_in_progress
  echo "install, build, or migration rehearsal failed for $TARGET; running services untouched" >&2
  exit 1
fi
clear_in_progress

release_fingerprint() {
  [ -d "$1" ] || return 1
  ( cd "$1" && find . -type f ! -name DEPLOYED_SHA -print0 | LC_ALL=C sort -z |
      xargs -0 shasum -a 256 | shasum -a 256 | awk '{print $1}' )
}

build_unchanged() {
  local previous_runtime
  [ -n "${PREVIOUS_RELEASE:-}" ] && [ -d "$PREVIOUS_RELEASE" ] || return 1
  previous_runtime="$(release_fingerprint "$PREVIOUS_RELEASE")" || return 1
  [ -n "$previous_runtime" ] || return 1
  [ "$previous_runtime" = "$(release_fingerprint "$RELEASE_DIR")" ] || return 1
  git -C "$BUILD_CHECKOUT" diff --quiet "$PREVIOUS" "$TARGET" -- apps/daemon packages
}

if build_unchanged; then
  atomic_link "$RELEASE_DIR" || refuse "pointing the application path at $TARGET failed"
  write_record "$TARGET" "$PREVIOUS" deployed "" ""
  write_local_deploy_hold
  clear_in_progress
  prune_old
  log "deployed $TARGET without a restart: the server build and the runner source are unchanged"
  exit 0
fi

log "pausing claims and waiting for in-server work"
acquire_lease
wait_for_active_work

prune_snapshots "$((KEEP_SNAPSHOTS - 1))"
ensure_snapshot_space

log "snapshotting the live database"
if ! snapshot_db; then
  restart_previous "the DB snapshot failed"
fi

log "switching $APP_ROOT to $RELEASE_DIR"
set_in_progress switching "$SNAPSHOT" "$RELEASE_DIR" "$PREVIOUS_RELEASE"
service_stop || restart_previous "stopping the server failed"
if [ -d "$APP_ROOT" ] && [ ! -L "$APP_ROOT" ]; then
  legacy_moved="$STATE/legacy-root"
  [ ! -e "$legacy_moved" ] || critical "legacy root backup already exists"
  mv "$APP_ROOT" "$legacy_moved" || restart_previous "moving the legacy application directory failed"
  atomic_link "$RELEASE_DIR" || {
    mv "$legacy_moved" "$APP_ROOT" || true
    restart_previous "pointing the application path at the target failed"
  }
else
  atomic_link "$RELEASE_DIR" || restart_previous "pointing the application path at the target failed"
fi
set_in_progress switched "$SNAPSHOT" "$RELEASE_DIR" "$PREVIOUS_RELEASE"
service_start || roll_back "starting the server failed"
if ! server_healthy; then
  roll_back "health check failed after starting $TARGET"
fi

write_record "$TARGET" "$PREVIOUS" deployed "" "$SNAPSHOT"
write_local_deploy_hold
clear_in_progress
prune_old
log "deployed $TARGET (previous $PREVIOUS)"
