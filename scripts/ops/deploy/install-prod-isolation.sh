#!/usr/bin/env bash
set -euo pipefail

# s188-prod-isolated-from-lanes:
# Isolate production services (cairn-server, cairn-proxy, cairn-daemon, cairn-self-deploy)
# in cairn-prod.slice with MemoryMin/ManagedOOMPreference=avoid/OOMScoreAdjust=-500,
# and isolate heavy test lanes/builds in cairn-lanes.slice with MemoryMax/lower CPUWeight.

SYSTEMD_USER_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$SYSTEMD_USER_DIR"

PROD_MEMORY_MIN="${CAIRN_PROD_MEMORY_MIN:-2G}"
PROD_MEMORY_LOW="${CAIRN_PROD_MEMORY_LOW:-4G}"
PROD_CPU_WEIGHT="${CAIRN_PROD_CPU_WEIGHT:-200}"

LANES_MEMORY_HIGH="${CAIRN_LANES_MEMORY_HIGH:-16G}"
LANES_MEMORY_MAX="${CAIRN_LANES_MEMORY_MAX:-18G}"
LANES_CPU_WEIGHT="${CAIRN_LANES_CPU_WEIGHT:-50}"

cat > "$SYSTEMD_USER_DIR/cairn-prod.slice" <<EOF
[Unit]
Description=Cairn Production Services Slice (Protected from Test Lanes)

[Slice]
MemoryMin=${PROD_MEMORY_MIN}
MemoryLow=${PROD_MEMORY_LOW}
CPUWeight=${PROD_CPU_WEIGHT}
ManagedOOMPreference=avoid
EOF

cat > "$SYSTEMD_USER_DIR/cairn-lanes.slice" <<EOF
[Unit]
Description=Cairn Test Lanes and Heavy Jobs Slice (Bounded & OOM-First)

[Slice]
MemoryHigh=${LANES_MEMORY_HIGH}
MemoryMax=${LANES_MEMORY_MAX}
CPUWeight=${LANES_CPU_WEIGHT}
ManagedOOMMemoryPressure=kill
EOF

PROD_UNITS=(
  cairn-server.service
  cairn-proxy.service
  cairn-daemon.service
  cairn-self-deploy.service
)

for unit in "${PROD_UNITS[@]}"; do
  dropin_dir="$SYSTEMD_USER_DIR/${unit}.d"
  mkdir -p "$dropin_dir"
  cat > "$dropin_dir/10-prod-slice.conf" <<EOF
[Service]
Slice=cairn-prod.slice
OOMScoreAdjust=-500
ManagedOOMPreference=avoid
EOF
done

cat > "$SYSTEMD_USER_DIR/cairn-daemon.service.d/20-graceful-stop.conf" <<EOF
[Service]
KillMode=mixed
TimeoutStopSec=600
EOF

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload
  if [[ "${1:-}" == "--restart" ]]; then
    for unit in cairn-proxy.service cairn-server.service cairn-daemon.service; do
      if systemctl --user is-active --quiet "$unit"; then
        systemctl --user restart "$unit"
      fi
    done
  fi
fi

echo "Installed cairn-prod.slice and cairn-lanes.slice in $SYSTEMD_USER_DIR"
