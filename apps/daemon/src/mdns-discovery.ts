import { type DiscoveredLanHost, parseDiscoveredLanHost } from '@cairn/shared';
import { type BonjourBrowseClient, browseLanHostsWithBonjour } from '@cairn/shared/mdns-browse';
import { Bonjour, type Service } from 'bonjour-service';

export type { DiscoveredLanHost };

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

export function parseMdnsService(
  service: Pick<Service, 'name' | 'host' | 'port' | 'addresses' | 'referer' | 'txt'>,
): DiscoveredLanHost | null {
  return parseDiscoveredLanHost(service);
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

export function browseLanCairnHosts(options?: {
  timeoutMs?: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourBrowseClient;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
}): Promise<DiscoveredLanHost[]> {
  return browseLanHostsWithBonjour({
    ...options,
    defaultTimeoutMs: 1500,
    defaultCreateBonjour: () => new Bonjour(),
  });
}
