#!/bin/bash
# Run a heavy command (vitest, typecheck, a build, one Playwright spec) on the Mac mini instead of tw-dev.
# The owner asked on 2026-12-11 to use the mini's 10 cores beside tw-dev's.
#
# Usage, from anywhere inside a Cairn worktree:
#   mini-run.sh [--back <path relative to the worktree>]... -- <command> [args...]
# It copies the worktree's files (not .git, nothing .gitignore excludes) to macmini:~/cairn-heavy/<worktree>,
# installs dependencies there when a lockfile or package.json changed, runs the command in the same relative
# directory under a login shell, copies every --back path back into the worktree, and exits with the command's code.
# Arguments are passed literally; paths under /home/xmon do not exist on the mini, so keep outputs inside the
# worktree and bring them back with --back. Up to MINI_SLOTS commands run at once (default 4), each only while
# the mini has MINI_MIN_FREE_MB available (default 3000).
set -euo pipefail
MINI=${MINI_HOST:-macmini}
SLOTS=${MINI_SLOTS:-4}
MIN=${MINI_MIN_FREE_MB:-3000}
D=/home/xmon/.local/state/cairn-integration
SSH_OPTS="-o BatchMode=yes -o ConnectTimeout=12"

backs=()
while [ $# -gt 0 ]; do
  case "$1" in
    --back) backs+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) echo "usage: mini-run.sh [--back <path>]... -- <command> [args...]" >&2; exit 2 ;;
  esac
done
[ $# -gt 0 ] || { echo "mini-run.sh: no command" >&2; exit 2; }

top=$(git rev-parse --show-toplevel)
rel=$(realpath --relative-to="$top" "$PWD")
remote="cairn-heavy/$(basename "$top")"
mkdir -p "$D"

mini_free_mb() {
  ssh $SSH_OPTS "$MINI" vm_stat | awk '/page size of/ {ps=$8} /^Pages (free|inactive|speculative|purgeable):/ {gsub(/\./, "", $NF); n+=$NF} END {print int(n*ps/1048576)}'
}

# Take a mini slot (local lock files: every caller starts on tw-dev).
while :; do
  if [ "$(mini_free_mb)" -ge "$MIN" ]; then
    for i in $(seq 1 "$SLOTS"); do
      exec 9>"$D/mini-heavy-$i.lock"
      if flock -n 9; then break 2; fi
    done
  fi
  sleep 5
done

# One sync at a time per worktree, so two calls never write the same copy at once.
(
  flock 8
  ssh $SSH_OPTS "$MINI" "mkdir -p ~/$remote"
  rsync -a --delete --exclude=.git --exclude=/.mini-run-deps --filter=':- .gitignore' "$top/" "$MINI:$remote/"
  stamp=$(cd "$top" && git ls-files -co --exclude-standard -- 'pnpm-lock.yaml' '*package.json' 'pnpm-workspace.yaml' '.npmrc' | sort | xargs cat | sha256sum | cut -c1-16)
  if [ "$(ssh $SSH_OPTS "$MINI" "cat ~/$remote/.mini-run-deps 2>/dev/null || true")" != "$stamp" ]; then
    echo "mini-run: installing dependencies on $MINI" >&2
    ssh $SSH_OPTS "$MINI" "zsh -lc $(printf %q "cd ~/$remote && pnpm install --frozen-lockfile && echo $stamp > .mini-run-deps")"
  fi
) 8>"$D/mini-sync-$(basename "$top").lock"

rewritten=()
for a in "$@"; do
  case "$a" in
    "$top"/*) rewritten+=("./${a#"$top"/}") ;;
    *) rewritten+=("$a") ;;
  esac
done
cmd=$(printf '%q ' "${rewritten[@]}")
set +e
ssh $SSH_OPTS "$MINI" "zsh -lc $(printf %q "cd ~/$remote/$rel && $cmd")"
code=$?
set -e
for b in "${backs[@]}"; do
  mkdir -p "$top/$b"
  rsync -a "$MINI:$remote/$b/" "$top/$b/" || echo "mini-run: could not copy back $b" >&2
done
exit $code
