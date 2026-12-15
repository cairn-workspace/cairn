import { isLoopbackHost } from './loopback.js';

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

function pickMdnsAddress(
  service: Pick<MdnsServiceLike, 'addresses' | 'referer' | 'host'>,
): string | null {
  const addresses = service.addresses ?? [];
  const ipv4 = addresses.find(
    (addr) =>
      typeof addr === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(addr) && !isLoopbackHost(addr),
  );
  if (ipv4) return ipv4;
  const referer = service.referer?.address?.trim() ?? '';
  if (referer !== '' && !isLoopbackHost(referer)) {
    return referer;
  }
  const fallback = addresses.find(
    (addr) => typeof addr === 'string' && addr.trim() !== '' && !isLoopbackHost(addr.trim()),
  );
  if (fallback) return fallback.trim();
  const host = service.host?.replace(/\.$/, '').trim();
  if (!host || isLoopbackHost(host)) return null;
  return host;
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
