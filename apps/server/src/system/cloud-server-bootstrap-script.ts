import type { HostMigrationLitestreamConfig } from '@cairn/shared';
import { HttpError } from '../lib/errors.js';

export const CLOUD_BOOTSTRAP_EVENT_PREFIX = 'CAIRN_CLOUD_BOOTSTRAP ';
export const TARGET_RUNNER_READY_MARKER = 'CAIRN_TARGET_RUNNER_READY';
export const RESTORE_DRILL_TIMER_UNIT = 'cairn-restore-drill.timer';

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  return /\s/.test(value) || hasControlChars(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function validateLitestreamConfig(cfg: HostMigrationLitestreamConfig): {
  bucket: string;
  path: string;
  endpoint: string | null;
  region: string | null;
} {
  const bucket = cfg.bucket.trim();
  if (
    bucket === '' ||
    hasWhitespaceOrControl(bucket) ||
    bucket.includes('/') ||
    bucket.includes('..')
  ) {
    throw new HttpError(400, 'Litestream bucket must be a valid non-empty bucket name');
  }

  const replicaPath = (cfg.path ?? 'server.db').trim();
  if (
    replicaPath === '' ||
    replicaPath.startsWith('/') ||
    replicaPath.includes('\\') ||
    hasControlChars(replicaPath) ||
    replicaPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new HttpError(400, 'Litestream path must be a safe relative key path');
  }

  let endpoint: string | null = null;
  if (cfg.endpoint !== undefined && cfg.endpoint.trim() !== '') {
    const trimmed = cfg.endpoint.trim();
    if (hasControlChars(trimmed)) {
      throw new HttpError(400, 'Litestream endpoint must not contain control characters');
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new HttpError(400, 'Litestream endpoint must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new HttpError(400, 'Litestream endpoint must use http or https');
    }
    if (parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
      throw new HttpError(400, 'Litestream endpoint must include a hostname without credentials');
    }
    endpoint = trimmed.replace(/\/+$/, '');
  }

  let region: string | null = null;
  if (cfg.region !== undefined && cfg.region.trim() !== '') {
    const trimmed = cfg.region.trim();
    if (hasWhitespaceOrControl(trimmed)) {
      throw new HttpError(
        400,
        'Litestream region must not contain whitespace or control characters',
      );
    }
    region = trimmed;
  } else if (endpoint !== null) {
    region = 'auto';
  }

  return { bucket, path: replicaPath, endpoint, region };
}

function normalizeTargetHost(raw: string): string {
  const withoutUser = raw.trim().replace(/^[^@]+@/, '');
  if (withoutUser === '' || hasWhitespaceOrControl(withoutUser)) {
    throw new HttpError(400, 'target host must not contain whitespace or control characters');
  }
  const stripped = withoutUser.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const hostOnly = stripped.replace(/:\d+$/, '');
  if (hostOnly === '' || hasWhitespaceOrControl(hostOnly)) {
    throw new HttpError(400, 'target host must be a valid hostname or IP address');
  }
  return hostOnly.includes(':') && !hostOnly.startsWith('[') ? `[${hostOnly}]` : hostOnly;
}

export function buildCloudServerBootstrapScript(input: {
  targetHost?: string;
  port?: number;
  litestream?: HostMigrationLitestreamConfig;
}): string {
  const port = input.port ?? 8787;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, 'Cloud server port must be an integer between 1 and 65535');
  }

  const litestream = input.litestream ? validateLitestreamConfig(input.litestream) : null;
  const externalHost = input.targetHost ? normalizeTargetHost(input.targetHost) : null;
  const externalOrigin = externalHost
    ? `http://${externalHost}:${port}`
    : `http://127.0.0.1:${port}`;
  const envExports: string[] = [`export PORT=${port}`, 'export HOST=0.0.0.0'];
  if (litestream) {
    envExports.push(`export CAIRN_LITESTREAM_BUCKET=${shellQuote(litestream.bucket)}`);
    envExports.push(`export CAIRN_LITESTREAM_PATH=${shellQuote(litestream.path)}`);
    if (litestream.endpoint) {
      envExports.push(`export CAIRN_LITESTREAM_ENDPOINT=${shellQuote(litestream.endpoint)}`);
    }
    if (litestream.region) {
      envExports.push(`export CAIRN_LITESTREAM_REGION=${shellQuote(litestream.region)}`);
    }
  }

  const litestreamEnabled = litestream !== null ? 'true' : 'false';
  const lines = [
    'set -eu',
    ...envExports,
    `PORT=${port}`,
    `LOCAL_ORIGIN="http://127.0.0.1:${port}"`,
    `EXTERNAL_ORIGIN=${shellQuote(externalOrigin)}`,
    `if ! curl -fsS "\${LOCAL_ORIGIN}/api/server/host-migration/status" >/dev/null 2>&1; then`,
    '  if command -v cairn >/dev/null 2>&1; then',
    `    nohup env PORT="\${PORT}" HOST=0.0.0.0 cairn >/tmp/cairn-cloud-server.log 2>&1 &`,
    '  elif command -v docker >/dev/null 2>&1; then',
    '    docker ps --format "{{.Names}}" | grep -qx "cairn-server" || \\',
    `      docker run -d --name cairn-server --restart unless-stopped -p "\${PORT}:8787" \\`,
    `        -e CAIRN_LITESTREAM_BUCKET="\${CAIRN_LITESTREAM_BUCKET:-}" \\`,
    `        -e CAIRN_LITESTREAM_PATH="\${CAIRN_LITESTREAM_PATH:-server.db}" \\`,
    `        -e CAIRN_LITESTREAM_ENDPOINT="\${CAIRN_LITESTREAM_ENDPOINT:-}" \\`,
    `        -e CAIRN_LITESTREAM_REGION="\${CAIRN_LITESTREAM_REGION:-}" \\`,
    '        -v cairn-data:/data ghcr.io/cairn-workspace/cairn:latest >/dev/null',
    '  elif command -v npx >/dev/null 2>&1; then',
    `    nohup env PORT="\${PORT}" HOST=0.0.0.0 npx -y @xiechimon/cairn >/tmp/cairn-cloud-server.log 2>&1 &`,
    '  else',
    '    echo "cairn, docker, or npx is required to bootstrap cairn-server" >&2',
    '    exit 127',
    '  fi',
    '  for _ in $(seq 1 20); do',
    `    if curl -fsS "\${LOCAL_ORIGIN}/api/server/host-migration/status" >/dev/null 2>&1; then break; fi`,
    '    sleep 1',
    '  done',
    'fi',
    `if command -v systemctl >/dev/null 2>&1 && systemctl --user list-unit-files ${RESTORE_DRILL_TIMER_UNIT} >/dev/null 2>&1; then`,
    `  systemctl --user enable --now ${RESTORE_DRILL_TIMER_UNIT} >/dev/null 2>&1 || true`,
    'fi',
    `printf '${CLOUD_BOOTSTRAP_EVENT_PREFIX}{"phase":"ready","origin":"%s","litestreamEnabled":${litestreamEnabled},"restoreDrillTimer":"${RESTORE_DRILL_TIMER_UNIT}"}\\n' "$EXTERNAL_ORIGIN"`,
  ];
  return `${lines.join('\n')}\n`;
}

export function buildTargetRunnerBootstrapScript(input: {
  localPort: number;
  machineId: string;
  token: string;
  teamId: string;
  runnerName: string;
}): string {
  const port = input.localPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, 'Target runner localPort must be an integer between 1 and 65535');
  }
  const serverUrl = `http://127.0.0.1:${port}`;
  const machineJson = JSON.stringify(
    {
      machineId: input.machineId,
      token: input.token,
      teamId: input.teamId,
      serverUrl,
    },
    null,
    2,
  );
  const lines = [
    'set -eu',
    'mkdir -p "$HOME/.cairn"',
    `cat > "$HOME/.cairn/machine.json" <<'CAIRN_MACHINE_JSON'`,
    machineJson,
    'CAIRN_MACHINE_JSON',
    'chmod 600 "$HOME/.cairn/machine.json"',
    'if ! command -v cairn-runner >/dev/null 2>&1; then',
    `  curl -fsSL ${shellQuote(`${serverUrl}/install-runner.sh`)} | sh`,
    'fi',
    `cairn-runner start --server ${shellQuote(serverUrl)} --name ${shellQuote(input.runnerName)}`,
    `printf '${TARGET_RUNNER_READY_MARKER}\\n'`,
  ];
  return `${lines.join('\n')}\n`;
}
