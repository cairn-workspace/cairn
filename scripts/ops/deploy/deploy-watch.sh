#!/usr/bin/env bash
set -euo pipefail
umask 077

BUILD_CHECKOUT="$HOME/deploy-build"
APP_ROOT="$HOME/cairn-server"
STATE="$HOME/.local/state/cairn-deploy"
DB="$HOME/.cairn-server/server/server.db"
REPO=xiechimon/cairn
REQUIRED_CHECKS="check"
SCAN_COMMITS=50
LAG_LIMIT_SECONDS=7200
MACHINE_NAME="$(hostname -s)"
DEPLOY_NOW=0

mkdir -p "$STATE"
if [ -z "${CAIRN_DEPLOY_WATCH_COPY_DIR:-}" ]; then
  ops_dir="$(cd "$(dirname "$0")" && pwd)"
  running_dir="$(mktemp -d "$STATE/deploy-watch.running.XXXXXX")"
  mkdir -p "$running_dir/landing" "$running_dir/security"
  cp "$0" "$running_dir/deploy-watch.sh"
  cp "$ops_dir/deploy-self.sh" "$ops_dir/stage-server-artifact.mjs" "$ops_dir/fetch-server-artifact.mjs" "$ops_dir/reapply-host-units.sh" "$running_dir/"
  cp "$ops_dir/../landing/github-ci-evidence.mjs" "$running_dir/landing/github-ci-evidence.mjs"
  cp "$ops_dir/../security/secret-redaction.mjs" "$running_dir/security/secret-redaction.mjs"
  CAIRN_DEPLOY_WATCH_COPY_DIR="$running_dir" exec bash "$running_dir/deploy-watch.sh" "$@"
fi
OPS_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNNING_DIR="$(dirname "$0")"
trap 'if [ "$CAIRN_DEPLOY_WATCH_COPY_DIR" = "$RUNNING_DIR" ]; then rm -rf "$RUNNING_DIR"; fi' EXIT

for arg in "$@"; do
  case "$arg" in
    --now) DEPLOY_NOW=1 ;;
    *) echo "usage: deploy-watch.sh [--now]" >&2; exit 2 ;;
  esac
done
[ ! -e "$STATE/deploy-now" ] || DEPLOY_NOW=1

log() { echo "$(date -u +%FT%TZ) $*"; }

lag_reason() {
  if [ -e "$STATE/hold" ]; then
    echo "a deploy hold is set: $(head -n1 "$STATE/hold")"
  elif [ -s "$STATE/last-attempt" ] && [ -s "$STATE/last-reason" ]; then
    echo "last attempt: $(cat "$STATE/last-attempt"); $(cat "$STATE/last-reason")"
  elif [ -s "$STATE/last-attempt" ]; then
    echo "last attempt: $(cat "$STATE/last-attempt")"
  else
    echo "no green main commit newer than the deployed one, or no attempt yet"
  fi
}

check_lag() {
  command -v gh >/dev/null 2>&1 || return 0
  local head oldest committed age open_issue title body
  head="$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)"
  title="deploy lag: $MACHINE_NAME is behind main"
  open_issue="$(gh issue list -R "$REPO" --state open --author "@me" --search "\"$title\" in:title" --json number --jq '.[0].number // empty' 2>/dev/null)" || return 0
  if [ "$deployed" = "$head" ]; then
    if [ -n "$open_issue" ]; then
      gh issue close "$open_issue" -R "$REPO" -c "Caught up: $MACHINE_NAME runs $head." >/dev/null 2>&1 || true
    fi
    return 0
  fi
  oldest="$(git -C "$BUILD_CHECKOUT" rev-list --reverse --first-parent "$deployed..origin/main" 2>/dev/null | head -n1)"
  [ -n "$oldest" ] || return 0
  committed="$(git -C "$BUILD_CHECKOUT" show -s --format=%ct "$oldest")"
  age=$(($(date +%s) - committed))
  [ "$age" -gt "$LAG_LIMIT_SECONDS" ] || return 0
  mkdir -p "$STATE/alarms"
  [ ! -e "$STATE/alarms/$head" ] || return 0
  body="$(printf '%s runs `%s`; origin/main is `%s`. The oldest undeployed main commit `%s` landed %s minutes ago (limit %s).\n\nReason: %s\n\nOpened by deploy-watch; closed automatically once the deployed SHA equals main.' \
    "$MACHINE_NAME" "$deployed" "$head" "$oldest" "$((age / 60))" "$((LAG_LIMIT_SECONDS / 60)) minutes" "$(lag_reason)")"
  if [ -n "$open_issue" ]; then
    gh issue comment "$open_issue" -R "$REPO" -b "$body" >/dev/null 2>&1 || return 0
  else
    gh issue create -R "$REPO" -t "$title" -b "$body" >/dev/null 2>&1 || return 0
  fi
  touch "$STATE/alarms/$head"
}

alert_host_units() {
  command -v gh >/dev/null 2>&1 || return 0
  local head title open_issue body
  head="$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)"
  [ ! -e "$STATE/alarms/host-units-$head" ] || return 0
  title="deploy host units: $MACHINE_NAME units cannot follow main"
  open_issue="$(gh issue list -R "$REPO" --state open --author "@me" --search "\"$title\" in:title" --json number --jq '.[0].number // empty' 2>/dev/null)" || return 0
  body="$(printf 'origin/main `%s` moved or deleted files that installed %s units run, and the units could not be re-installed from it. The checkout stays on the previous commit, so the watcher keeps running but deploys are stalled.\n\n```\n%s\n```\n\nOpened by deploy-watch (scripts/ops/deploy/reapply-host-units.sh).' "$head" "$MACHINE_NAME" "$1")"
  mkdir -p "$STATE/alarms"
  if [ -n "$open_issue" ]; then
    gh issue comment "$open_issue" -R "$REPO" -b "$body" >/dev/null 2>&1 || return 0
  else
    gh issue create -R "$REPO" -t "$title" -b "$body" >/dev/null 2>&1 || return 0
  fi
  touch "$STATE/alarms/host-units-$head"
}

apply_eval_units() {
  [ -d "$HOME/cairn-eval/repo" ] || return 0
  [ "$(cat "$STATE/eval-units-sha" 2>/dev/null || true)" != "$deployed" ] || return 0
  local tree out
  tree="$(mktemp -d "$STATE/eval-units-tree.XXXXXX")"
  if ! git -C "$BUILD_CHECKOUT" archive "$deployed" scripts infra eval 2>/dev/null | tar -x -C "$tree" 2>/dev/null ||
    [ ! -f "$tree/scripts/ops/deploy/install-host-units.sh" ]; then
    rm -rf "$tree"
    return 0
  fi
  if out="$(bash "$tree/scripts/ops/deploy/install-host-units.sh" --group eval 2>&1)"; then
    printf '%s\n' "$deployed" >"$STATE/eval-units-sha"
  else
    log "eval units cannot follow the deployed commit: $out"
    alert_host_units "$out"
  fi
  rm -rf "$tree"
}

if [ -e "$STATE/in-progress" ]; then
  log "recovering an interrupted deploy"
  CAIRN_DEPLOY_COPY_DIR= bash "$OPS_DIR/deploy-self.sh" --recover
  exit $?
fi

git -C "$BUILD_CHECKOUT" fetch -q --tags --force origin main
if [ ! -e "$STATE/lock" ]; then
  previous_head="$(git -C "$BUILD_CHECKOUT" rev-parse HEAD 2>/dev/null || true)"
  git -C "$BUILD_CHECKOUT" checkout -q --detach origin/main >/dev/null 2>&1 || true
  if [ -n "$previous_head" ] && ! reapply_out="$(bash "$OPS_DIR/reapply-host-units.sh" "$BUILD_CHECKOUT" "$previous_head" 2>&1)"; then
    log "host units cannot follow origin/main: $reapply_out"
    alert_host_units "$reapply_out"
    exit 0
  fi
fi
if [ -e "$STATE/hold" ]; then
  hold_first="$(head -n1 "$STATE/hold")"
  case "$hold_first" in
    "local-deploy "*)
      hold_sha="${hold_first#local-deploy }"
      if [[ "$hold_sha" =~ ^[0-9a-f]{40}$ ]] &&
        git -C "$BUILD_CHECKOUT" merge-base --is-ancestor "$hold_sha" origin/main 2>/dev/null; then
        rm -f "$STATE/hold"
        log "cleared local deploy hold: $hold_sha is on origin/main"
      fi
      ;;
  esac
fi
raw=""
[ -f "$APP_ROOT/DEPLOYED_SHA" ] && raw="$(head -n1 "$APP_ROOT/DEPLOYED_SHA" | tr -d '[:space:]')"
[ -n "$raw" ] || { echo "cannot read $APP_ROOT/DEPLOYED_SHA" >&2; exit 1; }
deployed="$(git -C "$BUILD_CHECKOUT" rev-parse --verify "$raw^{commit}" 2>/dev/null)" || {
  echo "cannot resolve deployed SHA $raw" >&2
  exit 1
}
apply_eval_units || true
check_lag || true
if [ "$deployed" = "$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)" ]; then
  rm -f "$STATE/deploy-now"
  exit 0
fi
if [ -e "$STATE/hold" ]; then
  log "holding: $(head -n1 "$STATE/hold")"
  exit 0
fi
if [ "$DEPLOY_NOW" = 0 ] && ! bash "$OPS_DIR/deploy-self.sh" --precheck; then
  exit 0
fi


range="$deployed..origin/main"
if ! git -C "$BUILD_CHECKOUT" merge-base --is-ancestor "$deployed" origin/main; then
  range="origin/main"
fi
required_csv="${REQUIRED_CHECKS// /,}"
target=""
head_sha="$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)"
not_green=0
api_error=""
while read -r sha; do
  [ ! -e "$STATE/failed/$sha" ] || continue
  superseded=()
  [ "$sha" = "$head_sha" ] || superseded=(--superseded)
  status=0
  evidence_out="$(node "$OPS_DIR/landing/github-ci-evidence.mjs" --repo "$REPO" --sha "$sha" --required "$required_csv" --state "$STATE" ${superseded[@]+"${superseded[@]}"} 2>&1)" || status=$?
  if [ "$status" = 0 ]; then
    target="$sha"
    break
  fi
  if [ "$status" = 1 ]; then
    not_green=$((not_green + 1))
    continue
  fi
  api_error="$evidence_out"
  break
done < <(git -C "$BUILD_CHECKOUT" rev-list --first-parent --max-count "$SCAN_COMMITS" "$range")

if [ -z "$target" ]; then
  if [ -n "$api_error" ]; then
    log "no deploy target: CI evidence unavailable, stopped scanning: $api_error"
  else
    log "no deploy target: $not_green commit(s) between $deployed and origin/main are not green"
  fi
  exit 0
fi
rm -f "$STATE/deploy-now"
log "deploying $target (currently $deployed)"
set +e
CAIRN_DEPLOY_COPY_DIR= bash "$OPS_DIR/deploy-self.sh" "$target"
status=$?
set -e
printf 'target=%s\nstatus=%s\nat=%s\n' "$target" "$status" "$(date -u +%FT%TZ)" >"$STATE/last-attempt"
exit "$status"
