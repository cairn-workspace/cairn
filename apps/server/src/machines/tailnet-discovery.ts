import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TailnetDiscovery } from '@cairn/shared';
import { resolveTailscaleBinary } from '../lib/tailscale-cli.js';
import type { TailnetPeerView } from './runner-bootstrap.js';

export const MOBILE_TAILNET_OS: readonly string[] = ['ios', 'android', 'ipados', 'tvos', 'watchos'];

const TAILSCALE_STATUS_TIMEOUT_MS = 2_500;
const TAILSCALE_STATUS_MAX_BUFFER = 2 * 1024 * 1024;
const TCP_PORT_22_TIMEOUT_MS = 400;
const READINESS_ORDER: Record<TailnetPeerView['readiness'], number> = {
  ready: 0,
  'needs-ssh': 1,
  unsupported: 2,
  offline: 3,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIpv4Address(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
}

function parseTailscaleTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (value.startsWith('0001-01-01')) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeTailnetOs(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'macos' || lower === 'darwin') return 'macos';
  if (lower === 'linux') return 'linux';
  if (lower === 'windows') return 'windows';
  return lower;
}

function sortTailscaleIps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ips = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  const ipv4 = ips.filter(isIpv4Address);
  const rest = ips.filter((ip) => !isIpv4Address(ip));
  return [...ipv4, ...rest];
}

function parseDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/\.+$/, '');
  return clean === '' ? null : clean;
}

function parsePeerHostKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((key): key is string => typeof key === 'string' && key.trim() !== '')
    .slice(0, 8);
}

function pickPeerName(
  rawHostName: unknown,
  dnsName: string | null,
  ips: readonly string[],
): string {
  const hostName = typeof rawHostName === 'string' ? rawHostName.trim() : '';
  if (hostName !== '' && hostName.toLowerCase() !== 'localhost') return hostName;
  if (dnsName !== null) {
    const firstLabel = dnsName.split('.')[0]?.trim();
    if (firstLabel) return firstLabel;
    return dnsName;
  }
  return ips[0] ?? 'unknown';
}

export function parseTailscaleStatusPeers(
  rawJson: string,
  options?: { tcpPort22Open?: ReadonlyMap<string, boolean>; now?: number },
): { state: TailnetDiscovery['state']; peers: TailnetPeerView[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { state: 'unavailable', peers: [] };
  }
  if (!isPlainRecord(parsed)) return { state: 'unavailable', peers: [] };
  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : '';
  if (backendState !== 'Running') return { state: 'not-connected', peers: [] };

  const selfId =
    isPlainRecord(parsed.Self) && typeof parsed.Self.ID === 'string' ? parsed.Self.ID : null;
  const peersRecord = isPlainRecord(parsed.Peer) ? parsed.Peer : {};
  const now = options?.now ?? Date.now();
  const tcpPort22Open = options?.tcpPort22Open;

  const peers: TailnetPeerView[] = [];
  for (const [peerKey, entry] of Object.entries(peersRecord)) {
    if (!isPlainRecord(entry)) continue;
    const id = typeof entry.ID === 'string' && entry.ID.trim() !== '' ? entry.ID : peerKey;
    if (selfId !== null && id === selfId) continue;
    if (entry.ShareeNode === true) continue;
    const rawHostName = typeof entry.HostName === 'string' ? entry.HostName.trim() : '';
    if (rawHostName === 'funnel-ingress-node') continue;
    const rawOs = typeof entry.OS === 'string' ? entry.OS.trim() : '';
    if (rawOs === '') continue;
    const osLower = rawOs.toLowerCase();
    if (MOBILE_TAILNET_OS.includes(osLower)) continue;

    const tailscaleIPs = sortTailscaleIps(entry.TailscaleIPs);
    const dnsName = parseDnsName(entry.DNSName);
    if (tailscaleIPs.length === 0 && dnsName === null) continue;

    const os = normalizeTailnetOs(rawOs);
    const name = pickPeerName(entry.HostName, dnsName, tailscaleIPs);
    const online = entry.Online === true;
    const lastSeen = parseTailscaleTimestamp(entry.LastSeen);
    const keyExpiry = parseTailscaleTimestamp(entry.KeyExpiry);
    const sshHostKeys = parsePeerHostKeys(entry.sshHostKeys);
    const primaryAddr = tailscaleIPs[0] ?? dnsName;

    let readiness: TailnetPeerView['readiness'];
    let reason: TailnetPeerView['reason'];
    if (!online) {
      readiness = 'offline';
      reason = 'offline';
    } else if (keyExpiry !== null && keyExpiry <= now) {
      readiness = 'offline';
      reason = 'key-expired';
    } else if (os === 'windows') {
      readiness = 'unsupported';
      reason = 'windows';
    } else if (os !== 'linux' && os !== 'macos') {
      readiness = 'unsupported';
      reason = 'unsupported-os';
    } else if (
      sshHostKeys.length > 0 ||
      (primaryAddr !== null && tcpPort22Open?.get(primaryAddr) === true)
    ) {
      readiness = 'ready';
      reason = 'ready';
    } else {
      readiness = 'needs-ssh';
      reason = os === 'macos' ? 'macos-no-ssh' : 'linux-no-ssh';
    }

    peers.push({
      id,
      name,
      os,
      online,
      lastSeen,
      sshHostKeys,
      tailscaleIPs,
      dnsName,
      keyExpiry,
      readiness,
      reason,
    });
  }

  peers.sort((a, b) => {
    const order = READINESS_ORDER[a.readiness] - READINESS_ORDER[b.readiness];
    if (order !== 0) return order;
    return a.name.localeCompare(b.name);
  });

  return { state: 'ready', peers };
}

export function probeTcpPort(
  host: string,
  port = 22,
  timeoutMs = TCP_PORT_22_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port, timeout: timeoutMs });
    const done = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function discoverSystemTailnetPeers(options?: {
  bin?: string;
  timeoutMs?: number;
  probePort22?: (host: string) => Promise<boolean>;
}): Promise<{ state: TailnetDiscovery['state']; peers: TailnetPeerView[] }> {
  const bin = options?.bin ?? resolveTailscaleBinary();
  const timeout = options?.timeoutMs ?? TAILSCALE_STATUS_TIMEOUT_MS;
  const raw = await new Promise<{ ok: true; stdout: string } | { ok: false; enoent: boolean }>(
    (resolve) => {
      execFile(
        bin,
        ['status', '--json'],
        { timeout, maxBuffer: TAILSCALE_STATUS_MAX_BUFFER, windowsHide: true },
        (err, stdout) => {
          if (err !== null) {
            const code = (err as NodeJS.ErrnoException).code;
            resolve({ ok: false, enoent: code === 'ENOENT' });
            return;
          }
          resolve({ ok: true, stdout });
        },
      );
    },
  );
  if (!raw.ok) {
    return { state: raw.enoent ? 'not-installed' : 'unavailable', peers: [] };
  }
  const initial = parseTailscaleStatusPeers(raw.stdout);
  if (initial.state !== 'ready') return initial;

  const probe = options?.probePort22 ?? ((host: string) => probeTcpPort(host, 22));
  const targets = initial.peers
    .filter(
      (peer) =>
        peer.online &&
        (peer.os === 'linux' || peer.os === 'macos') &&
        peer.sshHostKeys.length === 0,
    )
    .map((peer) => peer.tailscaleIPs[0] ?? peer.dnsName)
    .filter((addr): addr is string => addr !== null);

  if (targets.length === 0) return initial;
  const results = await Promise.all(
    [...new Set(targets)].map(
      async (addr) => [addr, await probe(addr).catch(() => false)] as const,
    ),
  );
  const tcpPort22Open = new Map<string, boolean>(results);
  return parseTailscaleStatusPeers(raw.stdout, { tcpPort22Open });
}

interface ParsedSshBlock {
  aliases: string[];
  hostName?: string;
  user?: string;
  port?: number;
}

export function lookupSshConfigForHosts(
  addresses: readonly string[],
  sshConfigText: string,
): { user?: string; port?: number } | null {
  const normalizedTargets = new Set(
    addresses.map((addr) => addr.trim().replace(/\.+$/, '').toLowerCase()).filter(Boolean),
  );
  if (normalizedTargets.size === 0) return null;

  const blocks: ParsedSshBlock[] = [];
  let current: ParsedSshBlock | null = null;
  for (const rawLine of sshConfigText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*)\s+(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]?.toLowerCase() ?? '';
    const value = match[2]?.trim() ?? '';
    if (key === 'host') {
      const aliases = value.split(/\s+/).filter(Boolean);
      current = { aliases };
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    if (key === 'hostname') {
      current.hostName = value.replace(/\.+$/, '').toLowerCase();
    } else if (key === 'user') {
      current.user = value;
    } else if (key === 'port') {
      const parsedPort = Number(value);
      if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
        current.port = parsedPort;
      }
    }
  }

  for (const block of blocks) {
    const specificAliases = block.aliases.filter(
      (alias) => !alias.includes('*') && !alias.includes('?'),
    );
    if (specificAliases.length === 0) continue;
    const hostMatch = block.hostName !== undefined && normalizedTargets.has(block.hostName);
    const aliasMatch = specificAliases.some((alias) =>
      normalizedTargets.has(alias.replace(/\.+$/, '').toLowerCase()),
    );
    if (!hostMatch && !aliasMatch) continue;
    if (block.user === undefined && block.port === undefined) continue;
    return {
      ...(block.user !== undefined ? { user: block.user } : {}),
      ...(block.port !== undefined ? { port: block.port } : {}),
    };
  }
  return null;
}

export function readSshConfigForPeer(
  addresses: readonly string[],
  homeDir = homedir(),
): { user?: string; port?: number } | null {
  const configPath = join(homeDir, '.ssh', 'config');
  if (!existsSync(configPath)) return null;
  try {
    return lookupSshConfigForHosts(addresses, readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}
