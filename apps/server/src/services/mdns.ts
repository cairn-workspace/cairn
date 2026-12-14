import { hostname as osHostname } from 'node:os';
import { Bonjour, type Browser, type Service, type ServiceConfig } from 'bonjour-service';

export const CAIRN_MDNS_TYPE = 'cairn';
export const CAIRN_MDNS_PROTOCOL = 'tcp' as const;
export const CAIRN_MDNS_FQDN_TYPE = '_cairn._tcp.local.';

export interface MdnsTxtRecord {
  version: string;
  hostName: string;
  instanceId: string;
  port: string;
}

export interface DiscoveredLanHost {
  instanceId: string;
  hostName: string;
  address: string;
  port: number;
  url: string;
  version: string | null;
  source: 'lan';
}

export interface MdnsAdvertiserHandle {
  readonly active: boolean;
  readonly serviceName: string | null;
  readonly txt: MdnsTxtRecord | null;
  stop(): Promise<void>;
}

interface BonjourLike {
  publish(options: ServiceConfig): Service;
  find(
    options: { type: string; protocol?: 'tcp' | 'udp' },
    onUp?: (service: Service) => void,
  ): Browser;
  unpublishAll(cb?: () => void): void;
  destroy(): void;
}

interface LoggerLike {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export function isMdnsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CAIRN_MDNS?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

export function buildMdnsTxtRecord(input: {
  version: string;
  hostName: string;
  instanceId: string;
  port: number;
  [extra: string]: unknown;
}): MdnsTxtRecord {
  const version = input.version.trim() || '0.0.0';
  const hostName = input.hostName.trim() || 'cairn-host';
  const instanceId = input.instanceId.trim();
  const port = String(Math.trunc(input.port));
  return {
    version,
    hostName,
    instanceId,
    port,
  };
}

export function startMdnsAdvertiser(options: {
  port: number;
  instanceId: string;
  version: string;
  hostName?: string;
  env?: NodeJS.ProcessEnv;
  logger?: LoggerLike;
  createBonjour?: () => BonjourLike;
}): MdnsAdvertiserHandle {
  const env = options.env ?? process.env;
  if (!isMdnsEnabled(env)) {
    return {
      active: false,
      serviceName: null,
      txt: null,
      async stop() {},
    };
  }

  const hostName = (options.hostName ?? osHostname()).trim() || 'cairn-host';
  const txt = buildMdnsTxtRecord({
    version: options.version,
    hostName,
    instanceId: options.instanceId,
    port: options.port,
  });
  const shortId = options.instanceId.slice(0, 8);
  const serviceName = shortId ? `Cairn (${hostName}-${shortId})` : `Cairn (${hostName})`;

  let bonjour: BonjourLike | null = null;
  let published: Service | null = null;

  try {
    bonjour = options.createBonjour ? options.createBonjour() : new Bonjour();
    published = bonjour.publish({
      name: serviceName,
      type: CAIRN_MDNS_TYPE,
      protocol: CAIRN_MDNS_PROTOCOL,
      port: options.port,
      txt,
    });
    if (typeof published.on === 'function') {
      published.on('error', (err: unknown) => {
        options.logger?.warn({ err: String(err) }, 'mDNS advertisement error');
      });
    }
    options.logger?.info(
      {
        serviceType: CAIRN_MDNS_FQDN_TYPE,
        serviceName,
        port: options.port,
        instanceId: txt.instanceId,
      },
      'mDNS service advertised',
    );
  } catch (err: unknown) {
    options.logger?.warn(
      { err: String(err), serviceType: CAIRN_MDNS_FQDN_TYPE },
      'mDNS advertisement unavailable; continuing without LAN discovery',
    );
    try {
      bonjour?.destroy();
    } catch {
      void 0;
    }
    return {
      active: false,
      serviceName: null,
      txt: null,
      async stop() {},
    };
  }

  let stopped = false;
  return {
    active: true,
    serviceName,
    txt,
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        if (published && typeof published.stop === 'function') {
          published.stop();
        }
      } catch {
        void 0;
      }
      try {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve();
          };
          const timer = setTimeout(finish, 300);
          timer.unref?.();
          try {
            bonjour?.unpublishAll(finish);
          } catch {
            finish();
          }
        });
      } catch {
        void 0;
      }
      try {
        bonjour?.destroy();
      } catch {
        void 0;
      }
    },
  };
}

function readTxtField(txt: Record<string, unknown> | undefined, key: string): string | null {
  if (!txt || typeof txt !== 'object') return null;
  const direct = txt[key];
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim();
  const lowerKey = key.toLowerCase();
  for (const [k, v] of Object.entries(txt)) {
    if (k.toLowerCase() === lowerKey && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return null;
}

function pickIpv4OrHost(service: Pick<Service, 'addresses' | 'referer' | 'host'>): string | null {
  const candidates = service.addresses ?? [];
  const ipv4 = candidates.find(
    (addr) =>
      typeof addr === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(addr) && !addr.startsWith('127.'),
  );
  if (ipv4) return ipv4;
  if (service.referer?.address && !service.referer.address.startsWith('127.')) {
    return service.referer.address;
  }
  const anyAddr = candidates.find((addr) => typeof addr === 'string' && addr.trim() !== '');
  if (anyAddr) return anyAddr;
  const host = service.host?.replace(/\.$/, '').trim();
  return host || null;
}

export function parseDiscoveredLanHost(
  service: Pick<Service, 'name' | 'host' | 'port' | 'addresses' | 'referer' | 'txt'>,
): DiscoveredLanHost | null {
  const txt = service.txt as Record<string, unknown> | undefined;
  const txtPortRaw = readTxtField(txt, 'port');
  const txtPort = txtPortRaw ? Number.parseInt(txtPortRaw, 10) : Number.NaN;
  const port = Number.isInteger(service.port) && service.port > 0 ? service.port : txtPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const address = pickIpv4OrHost(service);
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

export function deduplicateLanHosts(
  hosts: readonly DiscoveredLanHost[],
  options?: {
    selfInstanceId?: string | null;
    excludeInstanceIds?: Iterable<string>;
  },
): DiscoveredLanHost[] {
  const excluded = new Set<string>(options?.excludeInstanceIds ?? []);
  if (options?.selfInstanceId) excluded.add(options.selfInstanceId);

  const seen = new Set<string>();
  const result: DiscoveredLanHost[] = [];
  for (const host of hosts) {
    if (!host.instanceId || excluded.has(host.instanceId) || seen.has(host.instanceId)) {
      continue;
    }
    seen.add(host.instanceId);
    result.push(host);
  }
  return result;
}

export async function browseLanHosts(options?: {
  timeoutMs?: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourLike;
}): Promise<DiscoveredLanHost[]> {
  const env = options?.env ?? process.env;
  if (!isMdnsEnabled(env)) return [];

  const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 1200, 10_000));
  let bonjour: BonjourLike | null = null;
  let browser: Browser | null = null;
  const found: DiscoveredLanHost[] = [];

  try {
    bonjour = options?.createBonjour ? options.createBonjour() : new Bonjour();
    browser = bonjour.find({ type: CAIRN_MDNS_TYPE, protocol: CAIRN_MDNS_PROTOCOL }, (service) => {
      const parsed = parseDiscoveredLanHost(service);
      if (parsed) found.push(parsed);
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

  return deduplicateLanHosts(found, {
    selfInstanceId: options?.selfInstanceId,
    excludeInstanceIds: options?.excludeInstanceIds,
  });
}
