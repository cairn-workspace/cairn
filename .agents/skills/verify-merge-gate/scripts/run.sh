#!/usr/bin/env bash
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_ROOT="$(git -C "$SKILL_DIR" rev-parse --show-toplevel)"
MODEL_DIR="$REPO_ROOT/docs/tla/merge-gate"
TLA_VERSION="1.7.4"
TLA_SHA256="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"
JAR="${CAIRN_TLA_JAR:-$HOME/.cache/cairn/tla2tools-${TLA_VERSION}.jar}"
JAVA="${JAVA:-java}"
TRACE_VARS="head base dgst used carriers updates landed lastEval verdicts patch judged decided commitReady commitBase commitPatch rejudges rebuilds authorized rechecked revocations"

if [ ! -f "$JAR" ]; then
  echo "tla2tools.jar not found at $JAR" >&2
  echo "fetch it (2,274,532 bytes) with:" >&2
  echo "  mkdir -p \"$(dirname "$JAR")\" && curl -fsSL -o \"$JAR\" $TLA_URL" >&2
  exit 2
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual_sha="$(sha256sum "$JAR" | cut -d' ' -f1)"
else
  actual_sha="$(shasum -a 256 "$JAR" | cut -d' ' -f1)"
fi
if [ "$actual_sha" != "$TLA_SHA256" ]; then
  echo "checksum mismatch for $JAR: got $actual_sha, want $TLA_SHA256" >&2
  exit 2
fi
if ! command -v "$JAVA" >/dev/null 2>&1; then
  echo "java not found (set JAVA=/path/to/java, Java 11+)" >&2
  exit 2
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/verify-merge-gate.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
echo "work dir: $WORK" >&2

if [ "$#" -gt 0 ]; then
  props="$*"
else
  props="$(awk '/^#/ {next} NF {print $1}' "$MODEL_DIR/expected.txt")"
fi

module_for() {
  case "$1" in
    P3*|P3A*|P3B*|P3C*) echo LocalLanding.tla ;;
    P5*) echo RepeatedVerdict.tla ;;
    P6*) echo ReviewHeadCausality.tla ;;
    *) echo MergeGate.tla ;;
  esac
}

trace_actions() {
  awk '/^State [0-9]+: </ && $3 != "<Initial" { a = $3; sub("^<", "", a); s = s (s == "" ? "" : ",") a } END { print s }' "$1"
}

summarize_trace() {
  awk -v order="$TRACE_VARS" '
    BEGIN { nv = split(order, vars, " ") }
    function flush(   i, v) {
      if (n == 0) return
      printf "  %d. %s\n", n, act
      for (i = 1; i <= nv; i++) {
        v = vars[i]
        if (!(v in cur)) continue
        if (n == 1) {
          if (v ~ /^(head|base|dgst|used|carriers|updates|landed|patch|judged|decided|commitReady|commitBase|commitPatch|rejudges|rebuilds|authorized|rechecked|revocations)$/) printf "       %s = %s\n", v, cur[v]
        } else if (!(v in prev) || prev[v] != cur[v]) {
          printf "       %s = %s\n", v, cur[v]
        }
        prev[v] = cur[v]
      }
      delete cur
    }
    /^State [0-9]+: / {
      flush()
      n = $2; sub(":", "", n); n += 0
      act = $3; sub("^<", "", act); sub(">$", "", act)
      var = ""
      next
    }
    /^\/\\ [a-zA-Z]+ = / {
      var = $2
      val = $0; sub("^/\\\\ [a-zA-Z]+ = ", "", val)
      cur[var] = val
      next
    }
    /^[ \t]+[^ \t]/ && var != "" && (var in cur) {
      line = $0; gsub(/^[ \t]+/, " ", line); cur[var] = cur[var] line
      next
    }
    /^$/ { var = "" }
    END { flush() }
  ' "$1"
}

status=0
for prop in $props; do
  cfg="$MODEL_DIR/$prop.cfg"
  if [ ! -f "$cfg" ]; then
    echo "unknown property $prop (no $cfg)" >&2
    exit 2
  fi
  name="$(awk '/^INVARIANT/ {print $2}' "$cfg" | tail -1)"
  want="$(awk -v p="$prop" '$1 == p {print $2}' "$MODEL_DIR/expected.txt")"
  want_trace="$(awk -v p="$prop" '$1 == p {print $3}' "$MODEL_DIR/expected.txt")"
  if [ -z "$want" ]; then
    echo "$prop has no line in expected.txt" >&2
    exit 2
  fi
  module="$(module_for "$prop")"
  workers=auto
  [ "$want" = FAIL ] && workers=1
  run="$WORK/$prop"
  mkdir -p "$run"
  cp "$MODEL_DIR"/*.tla "$cfg" "$run/"
  start=$(date +%s)
  (cd "$run" && "$JAVA" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -deadlock -workers "$workers" \
    -metadir "$run/states" -config "$prop.cfg" "$module" >"$run/tlc.log" 2>&1) || true
  secs=$(( $(date +%s) - start ))
  violated="$(sed -nE 's/^Error: (Invariant|Action property) ([A-Za-z0-9_]+) is violated.*/\2/p' "$run/tlc.log" | head -1)"
  if grep -q "Model checking completed. No error has been found." "$run/tlc.log"; then
    got=PASS
  elif [ "$violated" = "$name" ]; then
    got=FAIL
  else
    got=ERROR
  fi
  states="$(grep -E "distinct states found" "$run/tlc.log" | tail -1 | sed -E 's/.* ([0-9,]+) distinct states found.*/\1/' || true)"
  verdict="matches expected"
  if [ "$got" = ERROR ]; then
    verdict="TOOL OR MODEL ERROR${violated:+ (violated $violated, not $name)}"
    status=2
  elif [ "$got" != "$want" ]; then
    verdict="CHANGED (expected $want)"
    [ "$status" -eq 0 ] && status=1
  elif [ "$got" = FAIL ]; then
    got_trace="$(trace_actions "$run/tlc.log")"
    if [ "$got_trace" != "$want_trace" ]; then
      verdict="COUNTEREXAMPLE CHANGED (expected $want_trace, got $got_trace)"
      [ "$status" -eq 0 ] && status=1
    fi
  fi
  echo "$prop: $got, ${states:-?} distinct states - $verdict"
  if [ "$got" = FAIL ]; then
    summarize_trace "$run/tlc.log"
  fi
  if [ "$got" = ERROR ]; then
    tail -20 "$run/tlc.log" | sed 's/^/  | /' >&2
  fi
  echo "  took ${secs}s, log: $run/tlc.log" >&2
done

sync_commit="$(node -e "const d = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); console.log(d.syncCommit ?? '')" "$MODEL_DIR/coverage.json")"
covered="$(node -e "const d = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); console.log((d.files ?? []).join('\n'))" "$MODEL_DIR/coverage.json")"
if [ -n "$sync_commit" ] && [ -n "$covered" ]; then
  if ! git -C "$REPO_ROOT" cat-file -e "$sync_commit^{commit}" 2>/dev/null; then
    echo "sync-commit $sync_commit is not in this clone's history; cannot list covered-code changes"
  else
    drift="$(git -C "$REPO_ROOT" log --oneline "$sync_commit"..HEAD -- $covered)"
    dirty="$(git -C "$REPO_ROOT" status --porcelain -- $covered)"
    if [ -n "$drift" ] || [ -n "$dirty" ]; then
      echo "covered code changed since sync-commit $sync_commit; re-read these against the model:"
      [ -n "$drift" ] && echo "$drift" | sed 's/^/  commit /'
      [ -n "$dirty" ] && echo "$dirty" | sed 's/^/  uncommitted /'
    else
      echo "covered code unchanged since sync-commit $sync_commit"
    fi
  fi
fi

exit "$status"
