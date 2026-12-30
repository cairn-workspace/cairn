import { shellQuote } from './runner-bootstrap-script.js';
import { RUNNER_FEED_TAG, RUNNER_MANIFEST_NAME, runnerFeedBase } from './runner-packages.js';

export function runnerInstallCommand(origin: string): string {
  return `curl -fsSL ${origin}/install-runner.sh | sh`;
}

/** The script GET /install-runner.sh serves: installs this server's own runner package. */
export function buildInstallRunnerScript(origin: string): string {
  const feed = runnerFeedBase(origin);
  const downloadBase = `${feed}/download/${RUNNER_FEED_TAG}`;
  return `#!/bin/sh
set -eu

feed=${shellQuote(feed)}
download_base=${shellQuote(downloadBase)}
target="$HOME/.cairn-runner"
bin_dir="$HOME/.local/bin"

command -v node >/dev/null 2>&1 || { echo "Node.js 22.19 or newer is required." >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "curl is required." >&2; exit 1; }

os=$(uname -s)
case "$os" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) os=$(printf '%s' "$os" | tr '[:upper:]' '[:lower:]') ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) arch=$(uname -m) ;;
esac
platform="$os-$arch"

manifest=$(curl -fsSL "$download_base/${RUNNER_MANIFEST_NAME}") || { echo "This Cairn server has no Runner packages to install." >&2; exit 1; }
name=$(printf '%s' "$manifest" | grep -o "cairn-runner-[0-9][0-9.]*-$platform\\.tar\\.gz" | head -n 1 || true)
if [ -z "$name" ]; then
  echo "This Cairn server has no Runner package for $platform." >&2
  exit 1
fi

staging=$(mktemp -d "$HOME/.cairn-runner.XXXXXX")
trap 'rm -rf "$staging"' EXIT
curl -fSL "$download_base/$name" | tar -xz -C "$staging"
rm -rf "$target"
mv "$staging" "$target"
trap - EXIT

mkdir -p "$bin_dir"
if [ -f "$bin_dir/cairn" ] && [ ! -L "$bin_dir/cairn" ] && grep -qF '.cairn-runner/dist/cli.mjs' "$bin_dir/cairn"; then
  mv -f "$bin_dir/cairn" "$bin_dir/cairn-runner"
fi
if [ ! -e "$bin_dir/cairn-runner" ]; then
  printf '#!/bin/sh\\nCAIRN_UPDATE_FEED_URL=%s\\nexport CAIRN_UPDATE_FEED_URL\\nexec node "$HOME/.cairn-runner/dist/cli.mjs" "$@"\\n' "$feed" > "$bin_dir/cairn-runner"
fi
chmod +x "$bin_dir/cairn-runner"

echo "Installed $name into $target"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "Add $bin_dir to your PATH to use the cairn-runner command." ;;
esac
`;
}
