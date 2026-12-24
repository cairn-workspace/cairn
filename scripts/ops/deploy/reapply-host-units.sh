#!/usr/bin/env bash
set -euo pipefail

# usage: reapply-host-units.sh <checkout> <previous-sha> [install-host-units.sh flags]
# Re-installs the deploy-build host units from the commit <checkout> just moved to. When that
# commit cannot supply units that point at files it has, the checkout goes back
# to <previous-sha> so the installed units keep running.
checkout="${1:?checkout}"
previous="${2:?previous sha}"
shift 2

installer="$(find "$checkout/scripts" -name install-host-units.sh -not -path '*/node_modules/*' 2>/dev/null | head -n1 || true)"
if [ -n "$installer" ] && bash "$installer" --group deploy-build "$@"; then
  exit 0
fi
[ -n "$installer" ] || echo "no install-host-units.sh under $checkout/scripts" >&2
git -C "$checkout" checkout -q --detach "$previous"
echo "host units cannot follow $(git -C "$checkout" rev-parse origin/main 2>/dev/null || echo the new commit); checkout kept at $previous" >&2
exit 1
