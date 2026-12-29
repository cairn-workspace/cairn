import { createConnection } from 'node:net';
import {
  CAIRN_MDNS_PROTOCOL,
  CAIRN_MDNS_TYPE,
  type DiscoveredLanHost,
  deduplicateLanHosts,
  type MdnsServiceLike,
  parseDiscoveredLanHost,
} from '../tools/mdns.js';
import { isMdnsEnabled } from './mdns-enabled.js';

export interface BonjourBrowserLike {
  stop(): void;
}

export interface BonjourBrowseClient {
  find(
    options: { type: string; protocol?: 'tcp' | 'udp' },
    onUp?: (service: MdnsServiceLike) => void,
  ): BonjourBrowserLike;
  destroy(): void;
}

export interface BrowseLanHostsOptions {
  timeoutMs?: number;
  defaultTimeoutMs: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourBrowseClient;
  defaultCreateBonjour: () => BonjourBrowseClient;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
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

export async function browseLanHostsWithBonjour(
  options: BrowseLanHostsOptions,
): Promise<DiscoveredLanHost[]> {
  const env = options.env ?? process.env;
  if (!isMdnsEnabled(env)) return [];

  const timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? options.defaultTimeoutMs, 10_000));
  let bonjour: BonjourBrowseClient | null = null;
  let browser: BonjourBrowserLike | null = null;
  const found: DiscoveredLanHost[] = [];

  try {
    bonjour = options.createBonjour ? options.createBonjour() : options.defaultCreateBonjour();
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
    selfInstanceId: options.selfInstanceId,
    excludeInstanceIds: options.excludeInstanceIds,
  });

  const probe =
    options.probeReachable === null
      ? null
      : (options.probeReachable ??
        (options.createBonjour
          ? null
          : (host: DiscoveredLanHost) =>
              probeLanHostReachable(host, options.probeTimeoutMs ?? 400)));
  if (!probe || deduped.length === 0) return deduped;

  const checks = await Promise.all(
    deduped.map(async (host) => ({
      host,
      ok: await probe(host).catch(() => false),
    })),
  );
  return checks.filter((item) => item.ok).map((item) => item.host);
}
