import { createConnection } from 'node:net';
import {
  CAIRN_MDNS_FQDN_TYPE,
  CAIRN_MDNS_PROTOCOL,
  CAIRN_MDNS_TYPE,
  type DiscoveredLanHost,
  deduplicateLanHosts,
  type MdnsServiceLike,
  parseDiscoveredLanHost,
} from '@cairn/shared';
import { isMdnsEnabled } from '@cairn/shared/mdns-enabled';
import { Bonjour, type Browser, type Service } from 'bonjour-service';

export type { DiscoveredLanHost };
export { CAIRN_MDNS_FQDN_TYPE, CAIRN_MDNS_PROTOCOL, CAIRN_MDNS_TYPE, isMdnsEnabled };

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

interface BonjourBrowserLike {
  stop(): void;
}

interface BonjourLike {
  find(
    options: { type: string; protocol?: 'tcp' | 'udp' },
    onUp?: (service: MdnsServiceLike) => void,
  ): BonjourBrowserLike;
  destroy(): void;
}

export function parseMdnsService(
  service: Pick<Service, 'name' | 'host' | 'port' | 'addresses' | 'referer' | 'txt'>,
): DiscoveredLanHost | null {
  return parseDiscoveredLanHost(service);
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
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourLike;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
}): Promise<DiscoveredLanHost[]> {
  const env = options?.env ?? process.env;
  if (!isMdnsEnabled(env)) return [];

  const timeoutMs = Math.max(100, Math.min(options?.timeoutMs ?? 1500, 10_000));
  let bonjour: BonjourLike | null = null;
  let browser: BonjourBrowserLike | Browser | null = null;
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
