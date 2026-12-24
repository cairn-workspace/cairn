import { isLoopbackHost } from './loopback.js';
import { stripTrailingSlashes } from './text.js';

export const CAIRN_MDNS_TYPE = 'cairn';
export const CAIRN_MDNS_PROTOCOL = 'tcp' as const;
export const CAIRN_MDNS_FQDN_TYPE = '_cairn._tcp.local.';

export interface DiscoveredLanHost {
  instanceId: string;
  hostName: string;
  address: string;
  port: number;
  url: string;
  version: string | null;
  source: 'lan';
}

export interface MdnsServiceLike {
  name: string;
  host?: string | null;
  port?: number | null;
  addresses?: readonly string[] | null;
  referer?: { address?: string | null } | null;
  txt?: unknown;
}

function readMdnsTxtField(txt: Record<string, unknown> | undefined, key: string): string | null {
  if (!txt || typeof txt !== 'object') return null;
  const direct = txt[key];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(txt)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return null;
}

const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/;

function parseIpv4(text: string): number[] | null {
  const match = IPV4_LITERAL.exec(text);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

function parseIpv6(text: string): number[] | null {
  if (!text.includes(':')) return null;
  let body = text;
  const tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(body);
  if (tail?.[1]) {
    const v4 = parseIpv4(tail[1]);
    if (!v4) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    body = `${body.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 2 && fill === 0)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (groups.length !== 8 || !groups.every((group) => IPV6_GROUP.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function isGhostIpv4([a = 0, b = 0]: number[]): boolean {
  return a === 0 || a === 127 || (a === 198 && (b === 18 || b === 19));
}

export function isMdnsGhostAddress(address: string): boolean {
  const trimmed = address.trim().toLowerCase();
  const bare = (
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  ).split('%')[0];
  if (!bare || isLoopbackHost(bare)) return true;
  const v4 = parseIpv4(bare);
  if (v4) return isGhostIpv4(v4);
  const v6 = parseIpv6(bare);
  if (!v6) return false;
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = v6;
  const upperZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (upperZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  if (upperZero && g5 === 0xffff) return isGhostIpv4([g6 >> 8, g6 & 0xff]);
  return false;
}

function pickMdnsAddress(
  service: Pick<MdnsServiceLike, 'addresses' | 'referer' | 'host'>,
): string | null {
  const addresses = (service.addresses ?? [])
    .filter((addr): addr is string => typeof addr === 'string')
    .map((addr) => addr.trim())
    .filter((addr) => !isMdnsGhostAddress(addr));
  const ipv4 = addresses.find((addr) => parseIpv4(addr) !== null);
  if (ipv4) return ipv4;
  const referer = service.referer?.address?.trim() ?? '';
  if (!isMdnsGhostAddress(referer)) return referer;
  if (addresses[0]) return addresses[0];
  const host = service.host?.replace(/\.$/, '').trim() ?? '';
  return isMdnsGhostAddress(host) ? null : host;
}

export function parseDiscoveredLanHost(service: MdnsServiceLike): DiscoveredLanHost | null {
  const txt = service.txt as Record<string, unknown> | undefined;
  const txtPortRaw = readMdnsTxtField(txt, 'port');
  const txtPort = txtPortRaw ? Number.parseInt(txtPortRaw, 10) : Number.NaN;
  const port =
    typeof service.port === 'number' && Number.isInteger(service.port) && service.port > 0
      ? service.port
      : txtPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const address = pickMdnsAddress(service);
  if (!address) return null;

  const hostName =
    readMdnsTxtField(txt, 'hostName') ??
    service.host
      ?.replace(/\.local\.?$/i, '')
      .replace(/\.$/, '')
      .trim() ??
    service.name.trim();
  const instanceId = readMdnsTxtField(txt, 'instanceId') ?? `${hostName}:${port}`;
  const version = readMdnsTxtField(txt, 'version');
  const formattedAddr =
    address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;

  return {
    instanceId,
    hostName,
    address,
    port,
    url: `http://${formattedAddr}:${port}`,
    version,
    source: 'lan',
  };
}

export function deduplicateLanHosts(
  hosts: readonly DiscoveredLanHost[],
  options?: {
    selfInstanceId?: string | null;
    excludeInstanceIds?: Iterable<string>;
  },
): DiscoveredLanHost[] {
  const excluded = new Set<string>(options?.excludeInstanceIds ?? []);
  if (options?.selfInstanceId) excluded.add(options.selfInstanceId);

  const byId = new Map<string, DiscoveredLanHost>();
  for (const host of hosts) {
    if (!host.instanceId || excluded.has(host.instanceId)) continue;
    const existing = byId.get(host.instanceId);
    if (!existing) {
      byId.set(host.instanceId, host);
      continue;
    }
    const existingIsV4 = parseIpv4(existing.address) !== null;
    const candidateIsV4 = parseIpv4(host.address) !== null;
    if (!existingIsV4 && candidateIsV4) {
      byId.set(host.instanceId, host);
    }
  }
  return Array.from(byId.values());
}

export interface DiscoverLanQueryOptions {
  readonly timeoutMs?: number;
  readonly refresh?: boolean;
  readonly excludeInstanceIds?: readonly string[];
}

export function buildDiscoverLanPath(options?: DiscoverLanQueryOptions): string {
  const params = new URLSearchParams();
  if (
    options?.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    params.set('timeoutMs', String(Math.floor(options.timeoutMs)));
  }
  if (options?.refresh === true) {
    params.set('refresh', '1');
  }
  if (options?.excludeInstanceIds) {
    for (const rawId of options.excludeInstanceIds) {
      const id = rawId.trim();
      if (id !== '') params.append('excludeInstanceId', id);
    }
  }
  const qs = params.toString();
  return qs === '' ? '/host/discover-lan' : `/host/discover-lan?${qs}`;
}

export function normalizeDiscoveredLanHosts(
  hosts: readonly DiscoveredLanHost[],
  options?: {
    selfInstanceId?: string | null;
    excludeInstanceIds?: Iterable<string>;
  },
): DiscoveredLanHost[] {
  const cleaned: DiscoveredLanHost[] = [];
  const seenUrls = new Set<string>();
  for (const host of hosts) {
    const instanceId = host.instanceId.trim();
    const normalizedUrl = stripTrailingSlashes(host.url.trim());
    if (instanceId === '' || normalizedUrl === '') continue;
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);
    cleaned.push({
      ...host,
      instanceId,
      hostName: host.hostName.trim() || host.address.trim() || normalizedUrl,
      url: normalizedUrl,
      source: 'lan',
    });
  }
  return deduplicateLanHosts(cleaned, options);
}
