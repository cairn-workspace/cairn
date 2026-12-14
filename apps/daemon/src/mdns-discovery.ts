import { type DiscoveredLanHost, parseDiscoveredLanHost } from '@cairn/shared';
import { Bonjour, type Browser, type Service } from 'bonjour-service';

export type { DiscoveredLanHost };
export const CAIRN_MDNS_TYPE = 'cairn';
export const CAIRN_MDNS_PROTOCOL = 'tcp' as const;
export const CAIRN_MDNS_FQDN_TYPE = '_cairn._tcp.local.';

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
