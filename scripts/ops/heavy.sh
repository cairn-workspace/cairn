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
PLACEMENT_SCRIPT="$SCRIPT_DIR/placement.mjs"
D=${CAIRN_HEAVY_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/cairn-integration}
N=${HEAVY_SLOTS:-$(nproc)}
MIN=${HEAVY_MIN_FREE_MB:-2000}
MAX_LOAD=${HEAVY_MAX_LOAD:-}
SPILL_AFTER=${HEAVY_SPILL_AFTER:-30}
MINI_RUN=${CAIRN_MINI_RUN-$SCRIPT_DIR/mini-run.sh}
mkdir -p "$D"

load_ok() {
  [ -z "$MAX_LOAD" ] && return 0
  awk -v max="$MAX_LOAD" '{ exit (($1 + 0) <= (max + 0) ? 0 : 1) }' /proc/loadavg 2>/dev/null
}

spillable() {
  [ -n "$MINI_RUN" ] && [ -x "$MINI_RUN" ] || return 1
  case "$PWD" in */.claude/worktrees/*) ;; *) return 1 ;; esac
  case " $* " in *" /home/"*|*"=/home/"*|*" /tmp/"*|*"=/tmp/"*) return 1 ;; esac
  case " $* " in *vitest*|*" tsc "*|*typecheck*|*biome*) return 0 ;; esac
  return 1
}

run_isolated() {
  if [ "${CAIRN_DISABLE_LANES_SLICE:-0}" != "1" ] && command -v systemd-run >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    exec systemd-run --user --scope --quiet --slice=cairn-lanes.slice -- setpriv --pdeathsig TERM -- "$@"
  fi
  exec setpriv --pdeathsig TERM -- "$@"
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
  if [ "${CAIRN_DISABLE_PLACEMENT:-0}" != "1" ] && [ -f "$PLACEMENT_SCRIPT" ] && command -v node >/dev/null 2>&1; then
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
  avail=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
  if [ "$avail" -ge "$MIN" ] && load_ok; then
    i=1
    while [ "$i" -le "$N" ]; do
      exec 9>"$D/heavy-$i.lock"
      if flock -n 9; then run_isolated "$@"; fi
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
