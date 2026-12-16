#!/usr/bin/env bash
set -euo pipefail

LOCAL_REPO=${CAIRN_LOCAL_REPO:-$HOME/Code/AgentProjects/cairn}
FALLBACK_REPO=${CAIRN_FALLBACK_REPO:-$HOME/deploy-build}
CHECKOUT=${CAIRN_EVAL_CHECKOUT:-$HOME/cairn-eval/repo}
DEPLOYED_SHA_FILE=${CAIRN_DEPLOYED_SHA_FILE:-$HOME/cairn-server/DEPLOYED_SHA}

if [[ $# -gt 1 ]] || { [[ $# -eq 1 ]] && [[ $1 != --install ]]; }; then
  echo "usage: eval-checkout.sh [--install]" >&2
  exit 2
fi

if [[ ! -f "$DEPLOYED_SHA_FILE" ]]; then
  echo "error: deployed sha file not found: $DEPLOYED_SHA_FILE" >&2
  exit 1
fi

sha="$(tr -d '[:space:]' <"$DEPLOYED_SHA_FILE")"
if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
  echo "error: invalid deployed sha in $DEPLOYED_SHA_FILE: $sha" >&2
  exit 1
fi

if [[ ! -e "$CHECKOUT/.git" ]]; then
  mkdir -p "$(dirname "$CHECKOUT")"
  git clone --quiet --no-checkout "$LOCAL_REPO" "$CHECKOUT"
fi

git -C "$CHECKOUT" remote set-url origin "$LOCAL_REPO"
fetch_specs=(+refs/heads/main:refs/remotes/origin/main)
if git -C "$LOCAL_REPO" show-ref --verify --quiet refs/remotes/origin/main; then
  fetch_specs+=(+refs/remotes/origin/main:refs/remotes/origin/upstream-main)
fi
git -C "$CHECKOUT" fetch --quiet origin "${fetch_specs[@]}"

if ! git -C "$CHECKOUT" cat-file -e "${sha}^{commit}" 2>/dev/null; then
  if [[ -e "$FALLBACK_REPO/.git" ]]; then
    fallback_specs=(HEAD)
    if git -C "$FALLBACK_REPO" show-ref --verify --quiet refs/heads/main; then
      fallback_specs+=(+refs/heads/main:refs/remotes/origin/fallback-main)
    fi
    if git -C "$FALLBACK_REPO" show-ref --verify --quiet refs/remotes/origin/main; then
      fallback_specs+=(+refs/remotes/origin/main:refs/remotes/origin/fallback-upstream-main)
    fi
    git -C "$CHECKOUT" fetch --quiet "$FALLBACK_REPO" "${fallback_specs[@]}" || true
  fi
fi

if ! git -C "$CHECKOUT" cat-file -e "${sha}^{commit}" 2>/dev/null; then
  remote_url="$(git -C "$LOCAL_REPO" remote get-url origin 2>/dev/null || true)"
  if [[ -n "$remote_url" ]]; then
    git -C "$CHECKOUT" fetch --quiet "$remote_url" \
      +refs/heads/main:refs/remotes/origin/main || true
  fi
fi

if ! git -C "$CHECKOUT" cat-file -e "${sha}^{commit}" 2>/dev/null; then
  echo "error: deployed sha $sha is not a commit in $CHECKOUT" >&2
  exit 1
fi

git -C "$CHECKOUT" checkout --quiet --force --detach "$sha"
head="$(git -C "$CHECKOUT" rev-parse HEAD)"
if [[ "$head" != "$sha" ]]; then
  echo "error: checkout HEAD is $head, expected $sha" >&2
  exit 1
fi

if [[ ${1:-} == --install ]]; then
  eval_root="$(dirname "$CHECKOUT")"
  mkdir -p "$eval_root/work/home/.cairn/tools" "$eval_root/work/home/.ssh" "$eval_root/work/home/.cache/node/corepack"
  pnpm --dir "$CHECKOUT" install --frozen-lockfile --ignore-scripts --reporter=silent
fi

echo "eval checkout at $sha"
