#!/bin/sh
set -eu

[ "$#" -ge 2 ] || { echo "usage: run-remote-with-browser.sh <host> <command...>" >&2; exit 2; }
host=$1
shift
root=$(CDPATH= cd "$(dirname "$0")/../../.." && pwd)
node "$root/scripts/ops/verify/ensure-playwright-browser.mjs" --host "$host"
exec "$@"
