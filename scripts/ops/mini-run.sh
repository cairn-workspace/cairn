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
  ssh -n $SSH_OPTS "$MINI" vm_stat | awk '/page size of/ {ps=$8} /^Pages (free|inactive|speculative|purgeable):/ {gsub(/\./, "", $NF); n+=$NF} END {print int(n*ps/1048576)}'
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
  ssh -n $SSH_OPTS "$MINI" "mkdir -p ~/$remote"
  rsync -a --delete --exclude=.git --exclude=/.mini-run-deps --filter=':- .gitignore' "$top/" "$MINI:$remote/"
  stamp=$(cd "$top" && git ls-files -co --exclude-standard -- 'pnpm-lock.yaml' '*package.json' 'pnpm-workspace.yaml' '.npmrc' | sort | xargs cat | sha256sum | cut -c1-16)
  if [ "$(ssh -n $SSH_OPTS "$MINI" "cat ~/$remote/.mini-run-deps 2>/dev/null || true")" != "$stamp" ]; then
    echo "mini-run: installing dependencies on $MINI" >&2
    ssh -n $SSH_OPTS "$MINI" "zsh -lc $(printf %q "cd ~/$remote && pnpm install --frozen-lockfile && echo $stamp > .mini-run-deps")"
  fi
) 8>"$D/mini-sync-$(basename "$top").lock"

JOB_TIMEOUT=${MINI_JOB_TIMEOUT_SEC:-900}
rewritten=()
for a in "$@"; do
  case "$a" in
    "$top"/*) rewritten+=("./${a#"$top"/}") ;;
    *) rewritten+=("$a") ;;
  esac
done
cmd=$(printf '%q ' "${rewritten[@]}")

# Keep remote job lifetime bound to SSH stdin pipe & JOB_TIMEOUT, executing inside
# its own OS process group (-pgid) with bounded Node heap so SSH drops or timeouts
# leave 0 orphan vitest/node grandchildren on Mac mini.
remote_dir="~/$remote/$rel"
remote_perl='use strict; use warnings; my ($timeout, $subcmd) = @ARGV; $ENV{NODE_OPTIONS} = "--max-old-space-size=2048" . ($ENV{NODE_OPTIONS} ? " $ENV{NODE_OPTIONS}" : ""); my $pid = fork(); die "fork: $!" unless defined $pid; if ($pid == 0) { setpgrp(0, 0); open(STDIN, "<", "/dev/null"); exec("zsh", "-lc", $subcmd) or exit(127); } my $kill_pg = sub { my ($code) = @_; kill("TERM", -$pid); select(undef, undef, undef, 0.4); kill("KILL", -$pid); waitpid($pid, 0); exit($code); }; local $SIG{INT} = sub { $kill_pg->(130) }; local $SIG{TERM} = sub { $kill_pg->(143) }; local $SIG{HUP} = sub { $kill_pg->(129) }; local $SIG{ALRM} = sub { warn "mini-run: timed out after ${timeout}s\n"; $kill_pg->(124) }; alarm($timeout) if $timeout > 0; while (1) { my $w = waitpid($pid, 1); if ($w == $pid) { my $st = $?; alarm(0); kill("KILL", -$pid); exit(($st & 127) ? (128 + ($st & 127)) : ($st >> 8)); } my $rin = ""; vec($rin, fileno(STDIN), 1) = 1; if (select($rin, undef, undef, 0.2) > 0) { my $buf = ""; my $n = sysread(STDIN, $buf, 4096); if (!defined($n) || $n == 0) { $kill_pg->(129); } } }'
remote_subcmd="cd $remote_dir && $cmd"
remote_exec="/usr/bin/perl -e $(printf %q "$remote_perl") $(printf %q "$JOB_TIMEOUT") $(printf %q "$remote_subcmd")"

stdin_fifo=$(mktemp -u "${TMPDIR:-/tmp}/mini-run-stdin.XXXXXX")
mkfifo -m 600 "$stdin_fifo"
exec 7<>"$stdin_fifo"
cleanup_fifo() {
  exec 7>&- 2>/dev/null || true
  rm -f "$stdin_fifo" 2>/dev/null || true
}
trap cleanup_fifo EXIT INT TERM HUP

set +e
if command -v setpriv >/dev/null 2>&1; then
  setpriv --pdeathsig KILL -- ssh $SSH_OPTS "$MINI" "$remote_exec" <"$stdin_fifo"
else
  ssh $SSH_OPTS "$MINI" "$remote_exec" <"$stdin_fifo"
fi
code=$?
set -e
cleanup_fifo
trap - EXIT INT TERM HUP
for b in "${backs[@]}"; do
  mkdir -p "$top/$b"
  rsync -a "$MINI:$remote/$b/" "$top/$b/" || echo "mini-run: could not copy back $b" >&2
done
exit $code
