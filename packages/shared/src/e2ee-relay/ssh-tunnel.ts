export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_CAIRN_SERVER_PORT = 8787;

export interface SshTunnelSpec {
  readonly user?: string;
  readonly host: string;
  readonly port: number;
  readonly serverPort: number;
  readonly localPort: number;
}

const SAFE_SSH_USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

function parsePort(raw: string | null, fallback: number, allowZero = false): number | null {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(n) || n < min || n > 65_535) return null;
  return n;
}

export function parseSshTunnelUri(
  raw: string,
): { ok: true; value: SshTunnelSpec } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('ssh://')) {
    return { ok: false, error: 'SSH tunnel URI must start with ssh://' };
  }
  // Reject raw leading-dash user or host before URL parsing normalizes them
  const authority = trimmed.slice('ssh://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority === '' || authority.startsWith('-')) {
    return { ok: false, error: 'Invalid SSH authority' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Malformed ssh:// URI' };
  }
  const user = parsed.username !== '' ? decodeURIComponent(parsed.username) : undefined;
  if (user !== undefined && (user.startsWith('-') || !SAFE_SSH_USER_RE.test(user))) {
    return { ok: false, error: 'Invalid SSH username' };
  }
  const host = parsed.hostname;
  if (host === '' || host.startsWith('-') || !SAFE_SSH_HOST_RE.test(host)) {
    return { ok: false, error: 'Invalid SSH hostname' };
  }
  const port = parsePort(parsed.port || null, DEFAULT_SSH_PORT);
  if (port === null) return { ok: false, error: 'Invalid SSH port' };
  const serverPort = parsePort(parsed.searchParams.get('serverPort'), DEFAULT_CAIRN_SERVER_PORT);
  if (serverPort === null) return { ok: false, error: 'Invalid serverPort' };
  const localPort = parsePort(parsed.searchParams.get('localPort'), 0, true);
  if (localPort === null) return { ok: false, error: 'Invalid localPort' };

  return {
    ok: true,
    value: {
      ...(user !== undefined ? { user } : {}),
      host,
      port,
      serverPort,
      localPort,
    },
  };
}

export function formatSshTunnelUri(spec: SshTunnelSpec): string {
  const userPart = spec.user ? `${encodeURIComponent(spec.user)}@` : '';
  const portPart = spec.port !== DEFAULT_SSH_PORT ? `:${spec.port}` : '';
  const params = new URLSearchParams();
  params.set('serverPort', String(spec.serverPort));
  if (spec.localPort > 0) params.set('localPort', String(spec.localPort));
  return `ssh://${userPart}${spec.host}${portPart}?${params.toString()}`;
}

export function buildSshTunnelArgs(spec: SshTunnelSpec): string[] {
  const args = [
    '-N',
    '-T',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-L',
    `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.serverPort}`,
  ];
  if (spec.port !== DEFAULT_SSH_PORT) {
    args.push('-p', String(spec.port));
  }
  const target = spec.user ? `${spec.user}@${spec.host}` : spec.host;
  args.push('--', target);
  return args;
}
