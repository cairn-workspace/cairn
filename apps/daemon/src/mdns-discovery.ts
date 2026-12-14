import { Bonjour, type Browser, type Service } from 'bonjour-service';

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

export interface TailscaleHostCandidate {
  instanceId?: string | null;
  hostName: string;
  url: string;
  version?: string | null;
}

export interface MergedDiscoveredHost {
  instanceId: string | null;
  hostName: string;
  url: string;
  lanUrl: string | null;
  version: string | null;
  transports: Array<'tailscale' | 'lan'>;
}

interface BonjourLike {
  find(
    options: { type: string; protocol?: 'tcp' | 'udp' },
    onUp?: (service: Service) => void,
  ): Browser;
  destroy(): void;
}

export function isMdnsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CAIRN_MDNS?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

function readTxtField(txt: Record<string, unknown> | undefined, key: string): string | null {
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

function pickAddress(service: Pick<Service, 'addresses' | 'referer' | 'host'>): string | null {
  const addresses = service.addresses ?? [];
  const ipv4 = addresses.find(
    (addr) =>
      typeof addr === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(addr) && !addr.startsWith('127.'),
  );
  if (ipv4) return ipv4;
  if (service.referer?.address && !service.referer.address.startsWith('127.')) {
    return service.referer.address;
  }
  const fallback = addresses.find((addr) => typeof addr === 'string' && addr.trim() !== '');
  if (fallback) return fallback;
  const host = service.host?.replace(/\.$/, '').trim();
  return host || null;
}

export function parseMdnsService(
  service: Pick<Service, 'name' | 'host' | 'port' | 'addresses' | 'referer' | 'txt'>,
): DiscoveredLanHost | null {
  const txt = service.txt as Record<string, unknown> | undefined;
  const txtPortRaw = readTxtField(txt, 'port');
  const txtPort = txtPortRaw ? Number.parseInt(txtPortRaw, 10) : Number.NaN;
  const port = Number.isInteger(service.port) && service.port > 0 ? service.port : txtPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const address = pickAddress(service);
  if (!address) return null;

  const hostName =
    readTxtField(txt, 'hostName') ??
    service.host
      ?.replace(/\.local\.?$/i, '')
      .replace(/\.$/, '')
      .trim() ??
    service.name.trim();
  const instanceId = readTxtField(txt, 'instanceId') ?? `${hostName}:${port}`;
  const version = readTxtField(txt, 'version');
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

export function mergeLanAndTailscaleHosts(
  lanHosts: readonly DiscoveredLanHost[],
  tailscaleHosts: readonly TailscaleHostCandidate[],
): MergedDiscoveredHost[] {
  const merged: MergedDiscoveredHost[] = [];
  const byInstanceId = new Map<string, MergedDiscoveredHost>();

  for (const ts of tailscaleHosts) {
    const id = ts.instanceId?.trim() || null;
    if (id !== null && byInstanceId.has(id)) continue;
    const entry: MergedDiscoveredHost = {
      instanceId: id,
      hostName: ts.hostName,
      url: ts.url,
      lanUrl: null,
      version: ts.version ?? null,
      transports: ['tailscale'],
    };
    merged.push(entry);
    if (id !== null) byInstanceId.set(id, entry);
  }

  for (const lan of lanHosts) {
    const id = lan.instanceId.trim();
    if (!id) continue;
    const existing = byInstanceId.get(id);
    if (existing) {
      if (!existing.transports.includes('lan')) {
        existing.transports.push('lan');
      }
      if (existing.lanUrl === null) {
        existing.lanUrl = lan.url;
      }
      if (existing.version === null && lan.version !== null) {
        existing.version = lan.version;
      }
      continue;
    }
    const entry: MergedDiscoveredHost = {
      instanceId: id,
      hostName: lan.hostName,
      url: lan.url,
      lanUrl: lan.url,
      version: lan.version,
      transports: ['lan'],
    };
    merged.push(entry);
    byInstanceId.set(id, entry);
  }

  return merged;
}

export async function browseLanCairnHosts(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourLike;
}): Promise<DiscoveredLanHost[]> {
  const env = options?.env ?? process.env;
  if (!isMdnsEnabled(env)) return [];

  const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 1500, 10_000));
  let bonjour: BonjourLike | null = null;
  let browser: Browser | null = null;
  const byInstanceId = new Map<string, DiscoveredLanHost>();

  try {
    bonjour = options?.createBonjour ? options.createBonjour() : new Bonjour();
    browser = bonjour.find({ type: CAIRN_MDNS_TYPE, protocol: CAIRN_MDNS_PROTOCOL }, (service) => {
      const parsed = parseMdnsService(service);
      if (parsed && !byInstanceId.has(parsed.instanceId)) {
        byInstanceId.set(parsed.instanceId, parsed);
      }
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
  } catch {
    return [];
  } finally {
    try {
      browser?.stop();
    } catch {
      void 0;
    }
    try {
      bonjour?.destroy();
    } catch {
      void 0;
    }
  }

  return Array.from(byInstanceId.values());
}
