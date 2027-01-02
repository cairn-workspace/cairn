import { MACOS_APP_BUNDLE_ID } from '@cairn/shared';
import { RUNNER_FEED_TAG, RUNNER_MANIFEST_NAME, runnerFeedBase } from './runner-packages.js';

const NODE_RUNTIME_BASE = 'https://nodejs.org/dist/latest-v22.x';
const NODE_VERSION_PROBE =
  'const current=process.versions.node.split(".").map(Number); const required=[22,19,0]; for (let i=0;i<required.length;i++) { if (current[i]>required[i]) process.exit(0); if (current[i]<required[i]) process.exit(1); }';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function ensureNodeScript(): string {
  return `ensure_node() {
  if command -v node >/dev/null 2>&1 && node -e '${NODE_VERSION_PROBE}' >/dev/null 2>&1; then
    return 0
  fi
  runtime="$HOME/.cairn/runtime"
  mkdir -p "$runtime" || return 1
  sums=$(curl -fsSL ${shellQuote(`${NODE_RUNTIME_BASE}/SHASUMS256.txt`)}) || return 1
  line=$(printf '%s\\n' "$sums" | grep -E " node-v[0-9]+\\.[0-9]+\\.[0-9]+-$platform\\.tar\\.gz$" | head -n 1)
  [ -n "$line" ] || return 1
  sum=\${line%% *}
  file=\${line##* }
  archive="$runtime/.\${file}.part"
  curl -fSL "${NODE_RUNTIME_BASE}/$file" -o "$archive" || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$archive" | awk '{print $1}')
  else
    actual=$(shasum -a 256 "$archive" | awk '{print $1}')
  fi
  if [ "$actual" != "$sum" ]; then
    rm -f "$archive"
    return 1
  fi
  tar -xzf "$archive" -C "$runtime" || { rm -f "$archive"; return 1; }
  rm -f "$archive"
  ln -sfn "\${file%.tar.gz}" "$runtime/current" || return 1
  PATH="$runtime/current/bin:$PATH"
  export PATH
  command -v node >/dev/null 2>&1
}
`;
}

export function buildRunnerBootstrapScript(input: {
  serverUrl: string;
  enrollId: string;
  pollSecret: string;
  peerName: string;
}): string {
  const serverUrl = shellQuote(input.serverUrl);
  const enrollId = shellQuote(input.enrollId);
  const pollSecret = shellQuote(input.pollSecret);
  const _peerName = shellQuote(input.peerName);
  const wrapper = shellQuote(
    `#!/bin/sh\nPATH="$HOME/.cairn/runtime/current/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\nexport PATH\nCAIRN_UPDATE_FEED_URL=${shellQuote(runnerFeedBase(input.serverUrl))}\nexport CAIRN_UPDATE_FEED_URL\nexec node "$HOME/.cairn/current/dist/cli.mjs" start --foreground --server ${shellQuote(input.serverUrl)} --name ${shellQuote(input.peerName)}\n`,
  );
  const systemdUnit = shellQuote(
    `[Unit]\nDescription=Cairn Runner\nAfter=network-online.target\n\n[Service]\nExecStart=%h/.cairn/current/start-bootstrap.sh\nRestart=always\nRestartSec=2\nKillMode=mixed\nTimeoutStopSec=600\n\n[Install]\nWantedBy=default.target\n`,
  );
  const launchdPlistTemplate = shellQuote(
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n<key>Label</key><string>com.cairn.runner</string>\n<key>AssociatedBundleIdentifiers</key><array><string>${MACOS_APP_BUNDLE_ID}</string></array>\n<key>ProgramArguments</key><array>\n<string>__CAIRN_HOME__/.cairn/current/start-bootstrap.sh</string>\n</array>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>StandardOutPath</key><string>__CAIRN_HOME__/.cairn/daemon.log</string>\n<key>StandardErrorPath</key><string>__CAIRN_HOME__/.cairn/daemon.log</string>\n</dict>\n</plist>\n`,
  );
  return `#!/bin/sh
set -eu

emit() {
  printf 'CAIRN_BOOTSTRAP %s\\n' "$1"
}

fail() {
  emit "{\\"error\\":\\"$1\\"}"
  exit 1
}

command -v curl >/dev/null 2>&1 || fail network-unreachable
command -v tar >/dev/null 2>&1 || fail remote-command

os=$(uname -s)
case "$os" in
  Linux) platform_os=linux ;;
  Darwin) platform_os=darwin ;;
  *) fail unsupported-platform ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail unsupported-platform ;;
esac
platform="$platform_os-$arch"

${ensureNodeScript()}
ensure_node || fail no-node
node -e '${NODE_VERSION_PROBE}' || fail no-node

download_base=${shellQuote(`${runnerFeedBase(input.serverUrl)}/download/${RUNNER_FEED_TAG}`)}
meta=$(curl -fsSL ${shellQuote(`${runnerFeedBase(input.serverUrl)}/download/${RUNNER_FEED_TAG}/${RUNNER_MANIFEST_NAME}`)}) || fail network-unreachable
version=$(printf '%s' "$meta" | node -e 'let text=""; process.stdin.on("data", chunk => text += chunk); process.stdin.on("end", () => { const value = JSON.parse(text); if (typeof value.version !== "string" || !/^[0-9][0-9A-Za-z.+-]*$/.test(value.version)) process.exit(1); process.stdout.write(value.version); });') || fail remote-command
archive=$(printf '%s' "$meta" | node -e 'let text=""; process.stdin.on("data", chunk => text += chunk); process.stdin.on("end", () => { const value = JSON.parse(text); const file = value.files?.[process.argv[1]]; if (!file || typeof file.name !== "string" || !file.name.startsWith("cairn-runner-") || file.name.includes("/") || file.name.includes("..")) process.exit(1); process.stdout.write(file.name); });' "$platform") || fail remote-command

root="$HOME/.cairn"
version_dir="$root/versions/$version"
current_link="$root/current"
mkdir -p "$root/versions"
if [ ! -f "$version_dir/.complete" ]; then
  staging=$(mktemp -d "$root/.install.XXXXXX")
  trap 'rm -rf "$staging"' EXIT HUP INT TERM
  curl -fSL "$download_base/$archive" | tar -xz -C "$staging" || fail network-unreachable
  [ -f "$staging/dist/cli.mjs" ] || fail remote-command
  rm -rf "$version_dir"
  mv "$staging" "$version_dir"
  trap - EXIT HUP INT TERM
  : > "$version_dir/.complete"
fi
ln -sfn "versions/$version" "$current_link"
installed=$(node -e 'process.stdout.write(JSON.stringify({step:"installed",version:process.argv[1],path:process.argv[2]}))' "$version" "$version_dir")
emit "$installed"

machine_file="$root/machine.json"
if [ ! -f "$machine_file" ]; then
  payload=$(node -e 'process.stdout.write(JSON.stringify({enrollId:process.argv[1],pollSecret:process.argv[2]}))' ${enrollId} ${pollSecret})
  response=$(printf '%s' "$payload" | curl -fsSL -H 'content-type: application/json' --data-binary @- ${serverUrl}/api/machine/enroll/poll) || fail network-unreachable
  state=$(printf '%s' "$response" | node -e 'let text=""; process.stdin.on("data", chunk => text += chunk); process.stdin.on("end", () => { const value=JSON.parse(text); if (value.status !== "authorized" || !value.machine) process.exit(1); process.stdout.write("authorized"); });') || fail enrollment-expired
  [ "$state" = authorized ] || fail enrollment-expired
  printf '%s' "$response" | node -e 'let text=""; process.stdin.on("data", chunk => text += chunk); process.stdin.on("end", () => { const value=JSON.parse(text); const machine=value.machine; if (!machine || typeof machine.token !== "string" || typeof machine.machineId !== "string") process.exit(1); require("node:fs").writeFileSync(process.argv[1], JSON.stringify(machine), {mode:0o600}); });' "$machine_file" || fail remote-command
  chmod 600 "$machine_file"
fi
emit '{"step":"enrolled"}'
printf '\\n'

printf '%s' ${wrapper} > "$current_link/start-bootstrap.sh"
chmod 700 "$current_link/start-bootstrap.sh"
service=detached
if [ "$os" = Linux ] && command -v systemctl >/dev/null 2>&1; then
  unit_dir="$HOME/.config/systemd/user"
  mkdir -p "$unit_dir"
  printf '%s' ${systemdUnit} > "$unit_dir/cairn-runner.service"
  if [ -z "\${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then
    XDG_RUNTIME_DIR="/run/user/$(id -u)"
    export XDG_RUNTIME_DIR
  fi
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
  if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable --now cairn-runner.service >/dev/null 2>&1; then
    service=systemd
  else
    nohup "$current_link/start-bootstrap.sh" >/dev/null 2>&1 < /dev/null &
    service=detached
  fi
elif [ "$os" = Darwin ] && command -v launchctl >/dev/null 2>&1; then
  launch_dir="$HOME/Library/LaunchAgents"
  mkdir -p "$launch_dir"
  plist="$launch_dir/com.cairn.runner.plist"
  node -e 'const fs=require("node:fs"); const esc=process.argv[1].replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(new RegExp(String.fromCharCode(39),"g"),"&apos;"); fs.writeFileSync(process.argv[3], process.argv[2].replaceAll("__CAIRN_HOME__", esc));' "$HOME" ${launchdPlistTemplate} "$plist"
  launchctl bootout "gui/$(id -u)/com.cairn.runner" >/dev/null 2>&1 || launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
  if launchctl bootstrap "gui/$(id -u)" "$plist" >/dev/null 2>&1; then
    service=launchd
  else
    nohup "$current_link/start-bootstrap.sh" >/dev/null 2>&1 < /dev/null &
    service=detached
  fi
else
  nohup "$current_link/start-bootstrap.sh" >/dev/null 2>&1 < /dev/null &
  service=detached
fi
starting=$(node -e 'process.stdout.write(JSON.stringify({step:"starting",service:process.argv[1]}))' "$service")
emit "$starting"
`;
}
