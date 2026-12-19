#!/bin/sh
# Run a heavy command (slice-check, a test suite, a typecheck, a build, a Playwright run) in one of
# HEAVY_SLOTS slots (default: one per CPU core), and only while the host has HEAVY_MIN_FREE_MB
# available (default 2000): tw-dev also serves production, and parallel lanes can exhaust RAM.
# Usage: heavy.sh <command> [args...]   It waits for a free slot and free memory, then runs the
# command holding the slot.
# Optional spill: if CAIRN_MINI_RUN points to an executable remote runner helper and no local slot
# frees within HEAVY_SPILL_AFTER seconds (default 30), a vitest, tsc/typecheck or biome command
# run inside a Cairn worktree with no /home or /tmp path in its arguments spills there instead.
# The command runs with a parent-death signal: when the shell that called heavy.sh exits, the
# command gets TERM so a test run never outlives its caller.
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLACEMENT_SCRIPT="$SCRIPT_DIR/../deploy/placement.mjs"
IS_DARWIN=0
[ "$(uname -s 2>/dev/null || true)" = "Darwin" ] && IS_DARWIN=1
D=${CAIRN_HEAVY_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/cairn-integration}
if [ -n "${HEAVY_SLOTS:-}" ]; then
  N=$HEAVY_SLOTS
elif command -v nproc >/dev/null 2>&1; then
  N=$(nproc)
elif command -v sysctl >/dev/null 2>&1; then
  N=$(sysctl -n hw.ncpu 2>/dev/null || echo 4)
else
  N=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
fi
MIN=${HEAVY_MIN_FREE_MB:-2000}
MAX_LOAD=${HEAVY_MAX_LOAD:-}
SPILL_AFTER=${HEAVY_SPILL_AFTER:-30}
JOB_TIMEOUT_SEC=${HEAVY_JOB_TIMEOUT_SEC:-1800}
if [ -n "${CAIRN_MINI_RUN+x}" ]; then
  MINI_RUN=$CAIRN_MINI_RUN
elif [ "$IS_DARWIN" -eq 1 ]; then
  MINI_RUN=""
else
  MINI_RUN="$SCRIPT_DIR/mini-run.sh"
fi
mkdir -p "$D"

load_ok() {
  [ -z "$MAX_LOAD" ] && return 0
  if [ -r /proc/loadavg ]; then
    awk -v max="$MAX_LOAD" '{ exit (($1 + 0) <= (max + 0) ? 0 : 1) }' /proc/loadavg 2>/dev/null
    return $?
  fi
  if [ "$IS_DARWIN" -eq 1 ] && command -v sysctl >/dev/null 2>&1; then
    sysctl -n vm.loadavg 2>/dev/null | awk -v max="$MAX_LOAD" '{ gsub(/[{}]/, ""); exit (($1 + 0) <= (max + 0) ? 0 : 1) }'
    return $?
  fi
  return 0
}

avail_mem_mb() {
  if [ -r /proc/meminfo ]; then
    awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo
    return 0
  fi
  if [ "$IS_DARWIN" -eq 1 ] && command -v vm_stat >/dev/null 2>&1; then
    vm_stat | awk '/page size of/ {for(i=1;i<=NF;i++) if($i~/^[0-9]+$/) ps=$i} /^Pages (free|inactive|speculative|purgeable):/ {gsub(/\./,"",$NF); p+=$NF} END {if(!ps) ps=16384; print int((p*ps)/1048576)}'
    return 0
  fi
  echo 4096
}

is_cairn_checkout() {
  case "$PWD" in
    */.claude/worktrees/*) return 0 ;;
  esac
  [ -f "$PWD/package.json" ] && return 0
  local top
  top=$(git rev-parse --show-toplevel 2>/dev/null || true)
  [ -n "$top" ] && [ -f "$top/package.json" ]
}

has_disallowed_local_path() {
  local top arg
  top=$(git rev-parse --show-toplevel 2>/dev/null || printf '%s' "$PWD")
  for arg in "$@"; do
    case "$arg" in
      /home/*|=/home/*|/tmp/*|=/tmp/*)
        local p=${arg#=}
        case "$p" in
          "$top"/*|"$PWD"/*|*slice-check*) ;;
          *) return 0 ;;
        esac
        ;;
    esac
  done
  return 1
}

is_single_spec_playwright() {
  local has_pw=0 spec_count=0 arg
  for arg in "$@"; do
    case "$arg" in
      *playwright*) has_pw=1 ;;
      *e2e-affected*) return 1 ;;
      *.spec.ts|*.spec.tsx|*.spec.js|*.spec.mjs) spec_count=$((spec_count + 1)) ;;
    esac
  done
  [ "$has_pw" -eq 1 ] && [ "$spec_count" -eq 1 ]
}

spillable() {
  [ -n "$MINI_RUN" ] && [ -x "$MINI_RUN" ] || return 1
  is_cairn_checkout || return 1
  has_disallowed_local_path "$@" && return 1
  if is_single_spec_playwright "$@"; then
    return 0
  fi
  case " $* " in
    *vitest*|*" tsc "*|*typecheck*|*biome*|*" --test "*|*slice-check*|*"pnpm build"*|*"vite build"*|*"pnpm "*" build"*)
      return 0
      ;;
  esac
  return 1
}

build_timeout_run() {
  local use_exec="$1"
  shift
  local setpriv_prefix=""
  if command -v setpriv >/dev/null 2>&1; then
    setpriv_prefix="setpriv --pdeathsig TERM --"
  fi
  local timeout_cmd=""
  if [ -n "$JOB_TIMEOUT_SEC" ] && [ "$JOB_TIMEOUT_SEC" -gt 0 ] 2>/dev/null; then
    if command -v timeout >/dev/null 2>&1; then
      timeout_cmd="timeout --kill-after=30 $JOB_TIMEOUT_SEC"
    elif command -v gtimeout >/dev/null 2>&1; then
      timeout_cmd="gtimeout --kill-after=30 $JOB_TIMEOUT_SEC"
    fi
  fi
  if [ "$use_exec" = "1" ]; then
    if [ "${CAIRN_DISABLE_LANES_SLICE:-0}" != "1" ] && command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
      exec systemd-run --user --scope --quiet --slice=cairn-lanes.slice -- $timeout_cmd $setpriv_prefix "$@"
    fi
    if [ -z "$timeout_cmd" ] && [ -n "$JOB_TIMEOUT_SEC" ] && [ "$JOB_TIMEOUT_SEC" -gt 0 ] 2>/dev/null && command -v perl >/dev/null 2>&1; then
      exec $setpriv_prefix perl -e 'alarm shift; exec @ARGV or exit 127' "$JOB_TIMEOUT_SEC" "$@"
    fi
    exec $timeout_cmd $setpriv_prefix "$@"
  else
    if [ -z "$timeout_cmd" ] && [ -n "$JOB_TIMEOUT_SEC" ] && [ "$JOB_TIMEOUT_SEC" -gt 0 ] 2>/dev/null && command -v perl >/dev/null 2>&1; then
      $setpriv_prefix perl -e 'alarm shift; exec @ARGV or exit 127' "$JOB_TIMEOUT_SEC" "$@"
      return $?
    fi
    $timeout_cmd $setpriv_prefix "$@"
  fi
}

run_isolated() {
  build_timeout_run 1 "$@"
}

detect_job_kind() {
  case " $* " in
    *playwright*|*e2e*) echo "e2e" ;;
    *vitest*) echo "vitest" ;;
    *vite*) echo "vite" ;;
    *" tsc "*|*typecheck*) echo "typecheck" ;;
    *biome*) echo "biome" ;;
    *build*) echo "build" ;;
    *) echo "generic" ;;
  esac
}

SLEEP_STEP=5
case "$SPILL_AFTER" in
  ''|*[!0-9]*) ;;
  *)
    if [ "$SPILL_AFTER" -gt 0 ] && [ "$SPILL_AFTER" -lt 5 ]; then
      SLEEP_STEP=$SPILL_AFTER
    fi
    ;;
esac

waited=0
JOB_KIND=$(detect_job_kind "$@")
while :; do
  if [ "${CAIRN_DISABLE_PLACEMENT:-0}" != "1" ] && { [ "$IS_DARWIN" -eq 0 ] || [ -n "${CAIRN_MINI_RUN+x}" ]; } && [ -f "$PLACEMENT_SCRIPT" ] && command -v node >/dev/null 2>&1; then
    if spillable "$@"; then
      TARGET=$(node "$PLACEMENT_SCRIPT" --pick --kind "$JOB_KIND" --can-spill 2>/dev/null || echo "tw-dev")
    else
      TARGET=$(node "$PLACEMENT_SCRIPT" --pick --kind "$JOB_KIND" 2>/dev/null || echo "tw-dev")
    fi
    if [ "$TARGET" = "macmini" ] && spillable "$@"; then
      exec "$MINI_RUN" -- "$@"
    fi
    if [ "$TARGET" = "wait" ]; then
      if [ "$waited" -ge "$SPILL_AFTER" ] && spillable "$@"; then
        exec "$MINI_RUN" -- "$@"
      fi
      sleep "$SLEEP_STEP"
      waited=$((waited + SLEEP_STEP))
      continue
    fi
  fi
  avail=$(avail_mem_mb)
  if [ "$avail" -ge "$MIN" ] && load_ok; then
    i=1
    while [ "$i" -le "$N" ]; do
      if command -v flock >/dev/null 2>&1; then
        exec 9>"$D/heavy-$i.lock"
        if flock -n 9; then run_isolated "$@"; fi
      else
        lockdir="$D/heavy-$i.lockdir"
        if [ -d "$lockdir" ]; then
          oldpid=$(cat "$lockdir/pid" 2>/dev/null || true)
          if [ -z "$oldpid" ] || ! kill -0 "$oldpid" 2>/dev/null; then
            rm -rf "$lockdir"
          fi
        fi
        if mkdir "$lockdir" 2>/dev/null; then
          printf '%s\n' "$$" >"$lockdir/pid"
          trap 'rm -rf "$lockdir"' EXIT INT TERM HUP
          build_timeout_run 0 "$@"
          rc=$?
          rm -rf "$lockdir"
          trap - EXIT INT TERM HUP
          exit "$rc"
        fi
      fi
      i=$((i + 1))
    done
  fi
  if [ "$waited" -ge "$SPILL_AFTER" ] && spillable "$@"; then
    exec 9>&-
    exec "$MINI_RUN" -- "$@"
  fi
  sleep "$SLEEP_STEP"
  waited=$((waited + SLEEP_STEP))
done
