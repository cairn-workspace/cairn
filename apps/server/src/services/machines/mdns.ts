import { createConnection, isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';
import { type DiscoveredLanHost, isMdnsGhostAddress, parseDiscoveredLanHost } from '@cairn/shared';
import { Bonjour, type Browser, type Service, type ServiceConfig } from 'bonjour-service';

export type { DiscoveredLanHost };
export { parseDiscoveredLanHost };
export const CAIRN_MDNS_TYPE = 'cairn';
export const CAIRN_MDNS_PROTOCOL = 'tcp' as const;
export const CAIRN_MDNS_FQDN_TYPE = '_cairn._tcp.local.';

export interface MdnsTxtRecord {
  version: string;
  hostName: string;
  instanceId: string;
  port: string;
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

function inactiveMdnsAdvertiserHandle(): MdnsAdvertiserHandle {
  return {
    active: false,
    serviceName: null,
    txt: null,
    async stop() {},
  };
}

const IPV4_WILDCARD = '0.0.0.0';
const IPV6_WILDCARD = '::';

function normalizeListenAddress(value: string | null | undefined): string {
  const trimmed = value?.trim().toLowerCase() ?? '';
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function isGhostListenAddress(value: string | null | undefined): boolean {
  const address = normalizeListenAddress(value);
  if (address === '' || address === IPV4_WILDCARD || address === IPV6_WILDCARD) return false;
  return isMdnsGhostAddress(address);
}

function isGhostListenTarget(listenHost: string, boundAddress?: string | null): boolean {
  return isGhostListenAddress(listenHost) || isGhostListenAddress(boundAddress);
}

function keepAdvertisedRecord(record: { type: string; data: unknown }, bindTarget: string) {
  if (record.type !== 'A' && record.type !== 'AAAA') return true;
  if (typeof record.data !== 'string' || isMdnsGhostAddress(record.data)) return false;
  if (bindTarget === IPV6_WILDCARD) return true;
  if (bindTarget === IPV4_WILDCARD) return record.type === 'A';
  if (isIP(bindTarget) !== 0) return normalizeListenAddress(record.data) === bindTarget;
  return true;
}

function restrictAdvertisedAddresses(
  service: Service,
  listenHost: string,
  boundAddress?: string | null,
): void {
  if (typeof service.records !== 'function') return;
  const bindTarget = normalizeListenAddress(boundAddress) || normalizeListenAddress(listenHost);
  const interfaceRecords = service.records.bind(service);
  service.records = () =>
    interfaceRecords().filter((record) => keepAdvertisedRecord(record, bindTarget));
}

export function startMdnsAdvertiser(options: {
  port: number;
  listenHost: string;
  boundAddress?: string | null;
  instanceId: string;
  version: string;
  hostName?: string;
  env?: NodeJS.ProcessEnv;
  logger?: LoggerLike;
  createBonjour?: () => BonjourLike;
}): MdnsAdvertiserHandle {
  const env = options.env ?? process.env;
  if (!isMdnsEnabled(env)) {
    return inactiveMdnsAdvertiserHandle();
  }
  if (isGhostListenTarget(options.listenHost, options.boundAddress)) {
    options.logger?.info(
      {
        listenHost: options.listenHost,
        ...(options.boundAddress ? { boundAddress: options.boundAddress } : {}),
      },
      'mDNS advertisement skipped for loopback or Fake-IP listen host',
    );
    return inactiveMdnsAdvertiserHandle();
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
    restrictAdvertisedAddresses(published, options.listenHost, options.boundAddress);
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
    return inactiveMdnsAdvertiserHandle();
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

export function probeLanHostReachable(
  host: Pick<DiscoveredLanHost, 'address' | 'port'>,
  timeoutMs = 400,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host: host.address, port: host.port });
    socket.setTimeout(Math.max(50, timeoutMs));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

export async function browseLanHosts(options?: {
  timeoutMs?: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourLike;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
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

  const deduped = deduplicateLanHosts(found, {
    selfInstanceId: options?.selfInstanceId,
    excludeInstanceIds: options?.excludeInstanceIds,
  });

  const probe =
    options?.probeReachable === null
      ? null
      : (options?.probeReachable ??
        (options?.createBonjour
          ? null
          : (host: DiscoveredLanHost) =>
              probeLanHostReachable(host, options?.probeTimeoutMs ?? 400)));
  if (!probe || deduped.length === 0) return deduped;

  const checks = await Promise.all(
    deduped.map(async (host) => ({
      host,
      ok: await probe(host).catch(() => false),
    })),
  );
  return checks.filter((item) => item.ok).map((item) => item.host);
}

export const LAN_HOSTS_CACHE_TTL_MS = 15_000;

export interface LanHostsBrowseOptions {
  timeoutMs?: number;
  selfInstanceId?: string | null;
}

export interface CachedLanHostsBrowser {
  (options?: LanHostsBrowseOptions): Promise<DiscoveredLanHost[]>;
  invalidate(): void;
}

interface LanHostsCacheEntry {
  hasValue: boolean;
  value: DiscoveredLanHost[];
  cachedAt: number;
  inFlight: Promise<DiscoveredLanHost[]> | null;
}

export function createCachedLanHostsBrowser(
  browser: (options?: LanHostsBrowseOptions) => Promise<DiscoveredLanHost[]> = browseLanHosts,
  options?: number | { ttlMs?: number; now?: () => number },
): CachedLanHostsBrowser {
  const ttlMs = typeof options === 'number' ? options : (options?.ttlMs ?? LAN_HOSTS_CACHE_TTL_MS);
  const now = typeof options === 'number' ? Date.now : (options?.now ?? Date.now);
  const entries = new Map<string, LanHostsCacheEntry>();
  let generation = 0;

  const read = (browseOptions?: LanHostsBrowseOptions): Promise<DiscoveredLanHost[]> => {
    const key = browseOptions?.selfInstanceId ?? '';
    let entry = entries.get(key);
    if (entry === undefined) {
      entry = {
        hasValue: false,
        value: [],
        cachedAt: Number.NEGATIVE_INFINITY,
        inFlight: null,
      };
      entries.set(key, entry);
    }
    const current = now();
    if (entry.hasValue && current >= entry.cachedAt && current - entry.cachedAt < ttlMs) {
      return Promise.resolve([...entry.value]);
    }
    if (entry.inFlight !== null) {
      return entry.inFlight.then((hosts) => [...hosts]);
    }
    const activeEntry = entry;
    const runGeneration = generation;
    const run = Promise.resolve()
      .then(() => browser(browseOptions))
      .then((hosts) => {
        const snapshot = [...hosts];
        if (generation === runGeneration && entries.get(key) === activeEntry) {
          activeEntry.value = snapshot;
          activeEntry.hasValue = true;
          activeEntry.cachedAt = now();
        }
        return snapshot;
      })
      .finally(() => {
        if (activeEntry.inFlight === run) {
          activeEntry.inFlight = null;
        }
      });
    activeEntry.inFlight = run;
    return run.then((hosts) => [...hosts]);
  };

  const invalidate = (): void => {
    generation += 1;
    entries.clear();
  };

  return Object.assign(read, { invalidate });
}
