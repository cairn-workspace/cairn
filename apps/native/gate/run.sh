#!/bin/bash
set -uo pipefail

# Native perf and flicker gate. Runs on the Mac mini (macOS, nsh, python3, cua driver).
# Replays the web gate's real Coordinator fixtures (apps/web/perf/fixtures) through the
# native replay app, measures frames and GC from `nsh::fps`, remounts from the replay
# app and vanishing rows from accessibility-tree sampling, and checks gate/budgets.json
# plus the flicker ceilings of apps/web/perf/budgets.json. Two injected faults must go
# red or the gate itself is broken.
#
#   gate/run.sh                run the scenarios and the negative controls
#   OUT_DIR=/path gate/run.sh  keep logs there (default: a fresh temp dir)

HERE="$(cd "$(dirname "$0")" && pwd)"
NATIVE="$(cd "$HERE/.." && pwd)"
WEB_PERF="$NATIVE/../web/perf"
OUT_DIR="${OUT_DIR:-$(mktemp -d)}"
export PATH="$HOME/.nsh/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
CUA="$HOME/rexcap/bin/cua"

mkdir -p "$OUT_DIR"
BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"; pkill -f "$BUILD/pack/Cairn.app" 2>/dev/null || true' EXIT
mkdir -p "$BUILD/apps"
rsync -a --exclude node_modules --exclude .nsh/out "$NATIVE/" "$BUILD/apps/native/"
rsync -a "$WEB_PERF/fixtures" "$BUILD/apps/web/perf/" 2>/dev/null || { mkdir -p "$BUILD/apps/web/perf" && rsync -a "$WEB_PERF/fixtures" "$BUILD/apps/web/perf/"; }


(cd "$BUILD/apps/native/gate" && nsh package GateApp.tsx --target macos --sign - -o "$BUILD/pack" 2>&1 | grep -E "^error|Packaged") || true
APP="$BUILD/pack/Cairn Gate.app"
[ -d "$APP" ] || APP="$(ls -d "$BUILD"/pack/*.app | head -1)"
EXE="$(ls "$APP"/Contents/MacOS/* | head -1)"

run_scenario() {
  local name="$1" fixture="$2" fault="$3" expect="$4" seconds="$5"
  local err="$OUT_DIR/$name.err" ax="$OUT_DIR/$name.ax.jsonl"
  RUST_LOG=error,nsh::fps=info CAIRN_NATIVE_GATE=1 CAIRN_NATIVE_FIXTURE="$fixture" CAIRN_NATIVE_GATE_FAULT="$fault" NSH_FPS=hidden "$EXE" > "$OUT_DIR/$name.out" 2> "$err" &
  local pid=$!
  sleep 3
  local window
  window="$("$CUA" list_windows "{\"pid\":$pid}" 2>/dev/null | python3 -c 'import json,sys; ws=[w for w in json.load(sys.stdin)["windows"] if w["layer"]==0]; print(ws[0]["window_id"])' 2>/dev/null || true)"
  if [ -n "$window" ]; then
    python3 "$HERE/ax_sample.py" "$pid" "$window" "$seconds" "$ax"
  else
    sleep "$seconds"
    : > "$ax"
  fi
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  python3 "$HERE/analyze.py" "$name" "$err" "$ax" "$HERE/budgets.json" "$WEB_PERF/budgets.json" "$expect" | tee -a "$OUT_DIR/results.jsonl"
}

status=0
run_scenario think-reply think-reply none pass 20 || status=1
run_scenario tools-heavy tools-heavy none pass 60 || status=1
run_scenario think-reply-block-40ms think-reply block fail 20 || status=1
run_scenario think-reply-remount think-reply remount fail 20 || status=1
echo "logs: $OUT_DIR"
exit $status
