import { isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';
import {
  CAIRN_MDNS_FQDN_TYPE,
  CAIRN_MDNS_PROTOCOL,
  CAIRN_MDNS_TYPE,
  type DiscoveredLanHost,
  isMdnsGhostAddress,
} from '@cairn/shared';
import { type BonjourBrowseClient, browseLanHostsWithBonjour } from '@cairn/shared/mdns-browse';
import { isMdnsEnabled } from '@cairn/shared/mdns-enabled';
import { Bonjour, type Service, type ServiceConfig } from 'bonjour-service';

export type { DiscoveredLanHost };
export { CAIRN_MDNS_FQDN_TYPE, CAIRN_MDNS_PROTOCOL, CAIRN_MDNS_TYPE };

const MDNS_STOP_WAIT_MS = 300;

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

interface BonjourLike extends BonjourBrowseClient {
  publish(options: ServiceConfig): Service;
  unpublishAll(cb?: () => void): void;
  destroy(): void;
}

interface LoggerLike {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export { isMdnsEnabled };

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
          const timer = setTimeout(finish, MDNS_STOP_WAIT_MS);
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

export function browseLanHosts(options?: {
  timeoutMs?: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourLike;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
}): Promise<DiscoveredLanHost[]> {
  return browseLanHostsWithBonjour({
    ...options,
    defaultTimeoutMs: 1200,
    defaultCreateBonjour: () => new Bonjour(),
  });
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
