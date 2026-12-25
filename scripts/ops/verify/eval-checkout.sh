#!/usr/bin/env bash
set -euo pipefail

LOCAL_REPO=${CAIRN_LOCAL_REPO:-$HOME/Code/AgentProjects/cairn}
CHECKOUT=${CAIRN_EVAL_CHECKOUT:-$HOME/cairn-eval/repo}

if [[ $# -gt 1 ]] || { [[ $# -eq 1 ]] && [[ $1 != --install ]]; }; then
  echo "usage: eval-checkout.sh [--install]" >&2
  exit 2
fi

if [[ ! -e "$CHECKOUT/.git" ]]; then
  mkdir -p "$(dirname "$CHECKOUT")"
  git clone --quiet --no-checkout "$LOCAL_REPO" "$CHECKOUT"
fi

upstream="$(git -C "$LOCAL_REPO" remote get-url origin)"
git -C "$CHECKOUT" remote set-url origin "$upstream"
git -C "$CHECKOUT" fetch --quiet origin +refs/heads/main:refs/remotes/origin/main
git -C "$CHECKOUT" checkout --quiet --force --detach origin/main

if [[ ${1:-} == --install ]]; then
  eval_root="$(dirname "$CHECKOUT")"
  mkdir -p "$eval_root/work/home/.cairn/tools" "$eval_root/work/home/.ssh" "$eval_root/work/home/.cache/node/corepack"
  pnpm --dir "$CHECKOUT" install --frozen-lockfile --ignore-scripts --reporter=silent
fi

echo "eval checkout at $(git -C "$CHECKOUT" rev-parse HEAD)"
