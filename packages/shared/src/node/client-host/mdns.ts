import { spawn } from 'node:child_process';
import {
  type DiscoveredLanHost,
  deduplicateLanHosts,
  isMdnsGhostAddress,
  parseDiscoveredLanHost,
} from '../../tools/mdns.js';
import { isMdnsEnabled } from '../mdns-enabled.js';

export const CAIRN_MDNS_SERVICE_TYPE = '_cairn._tcp';
export const CAIRN_MDNS_LOCAL_SERVICE_TYPE = '_cairn._tcp.local.';

const MIN_DISCOVERY_TIMEOUT_MS = 150;
const MAX_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 1_200;
const DEFAULT_CACHE_TTL_MS = 30_000;

export interface MdnsCommandRunner {
  run(command: string, args: readonly string[], timeoutMs: number): Promise<string>;
}

export interface MdnsDiscoverOptions {
  refresh?: boolean;
  excludeInstanceIds?: Iterable<string>;
}

export interface MdnsDiscoveryCacheOptions {
  ttlMs?: number;
  now?: () => number;
  excludeInstanceIds?: ReadonlySet<string>;
  runner?: MdnsCommandRunner;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  bonjourBrowse?: (timeoutMs: number) => Promise<readonly DiscoveredLanHost[]>;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
}

export interface MdnsDiscoveryCache {
  record(hosts: readonly DiscoveredLanHost[]): DiscoveredLanHost[];
  list(): DiscoveredLanHost[];
  prune(): number;
  clear(): void;
  discover(timeoutMs?: number, options?: MdnsDiscoverOptions): Promise<DiscoveredLanHost[]>;
}

export { isMdnsEnabled };

function parseTxtTokens(raw: string): Record<string, string> {
  const txt: Record<string, string> = {};
  const tokenRe = /"([^"]*)"|(\S+)/g;
  for (const match of raw.matchAll(tokenRe)) {
    const token = (match[1] ?? match[2] ?? '').trim();
    const eqIdx = token.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = token.slice(0, eqIdx).trim();
    const value = token.slice(eqIdx + 1).trim();
    if (key !== '' && value !== '') txt[key] = value;
  }
  return txt;
}

export function parseAvahiBrowseOutput(stdout: string): DiscoveredLanHost[] {
  const found: DiscoveredLanHost[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('=;')) continue;
    const parts = line.split(';');
    if (parts.length < 9) continue;
    const name = parts[3]?.trim() ?? '';
    const host = parts[6]?.trim() ?? '';
    const address = parts[7]?.trim() ?? '';
    if (address !== '' && isMdnsGhostAddress(address)) continue;
    const port = Number.parseInt(parts[8]?.trim() ?? '', 10);
    const txtRaw = parts.slice(9).join(';');
    const parsed = parseDiscoveredLanHost({
      name,
      host,
      port: Number.isInteger(port) ? port : null,
      addresses: address !== '' ? [address] : [],
      txt: parseTxtTokens(txtRaw),
    });
    if (parsed !== null) found.push(parsed);
  }
  return deduplicateDiscoveredLanHosts(found);
}

export function parseDnsSdBrowseNames(stdout: string): string[] {
  const names = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 7) continue;
    if (tokens[1]?.toLowerCase() !== 'add') continue;
    if (!/^\d+$/.test(tokens[2] ?? '') || !/^\d+$/.test(tokens[3] ?? '')) continue;
    const svc = tokens[5]?.toLowerCase();
    if (svc !== '_cairn._tcp' && svc !== '_cairn._tcp.') continue;
    const svcIdx = line.toLowerCase().indexOf(tokens[5] ?? '_cairn._tcp');
    const name = svcIdx >= 0 ? line.slice(svcIdx + (tokens[5]?.length ?? 0)).trim() : '';
    if (name) names.add(name);
  }
  return [...names];
}

export function parseDnsSdLookupOutput(
  stdout: string,
  resolvedAddresses: readonly string[] = [],
): DiscoveredLanHost[] {
  const lines = stdout.split(/\r?\n/);
  const found: DiscoveredLanHost[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const marker = ' can be reached at ';
    const markerIdx = line.toLowerCase().indexOf(marker);
    if (markerIdx < 0) continue;
    const left = line.slice(0, markerIdx).trim();
    const firstSpace = left.search(/\s/);
    if (firstSpace < 0) continue;
    const fullname = left.slice(firstSpace).trim();
    const target =
      line
        .slice(markerIdx + marker.length)
        .trim()
        .split(/\s+/)[0] ?? '';
    const colonIdx = target.indexOf(':');
    if (fullname.length === 0 || colonIdx <= 0) continue;
    const host = target.slice(0, colonIdx);
    const portStr = target.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) continue;
    const port = Number.parseInt(portStr, 10);
    const nextLine = lines[i + 1] ?? '';
    const txt =
      nextLine.includes('=') && !nextLine.includes('can be reached at')
        ? parseTxtTokens(nextLine)
        : {};
    if (
      resolvedAddresses.length > 0 &&
      resolvedAddresses.every((addr) => isMdnsGhostAddress(addr))
    ) {
      continue;
    }
    const parsed = parseDiscoveredLanHost({
      name: fullname,
      host,
      port: Number.isInteger(port) ? port : null,
      addresses: resolvedAddresses,
      txt,
    });
    if (parsed !== null) found.push(parsed);
  }
  return deduplicateDiscoveredLanHosts(found);
}

export function deduplicateDiscoveredLanHosts(
  hosts: readonly DiscoveredLanHost[],
  excludeInstanceIds: ReadonlySet<string> = new Set(),
): DiscoveredLanHost[] {
  const seen = new Set<string>();
  const out: DiscoveredLanHost[] = [];
  for (const host of hosts) {
    if (
      host.instanceId === '' ||
      excludeInstanceIds.has(host.instanceId) ||
      seen.has(host.instanceId)
    ) {
      continue;
    }
    seen.add(host.instanceId);
    out.push(host);
  }
  return out;
}

export function createDefaultMdnsRunner(): MdnsCommandRunner {
  return {
    run(command, args, timeoutMs) {
      return new Promise<string>((resolve) => {
        let stdout = '';
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(stdout);
        };
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(command, [...args], {
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
          });
        } catch {
          resolve('');
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch (err) {
            console.warn('[mdns] failed to kill discovery process', {
              err: err instanceof Error ? err.message : String(err),
            });
          }
          finish();
        }, timeoutMs);
        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        });
        child.once('error', finish);
        child.once('close', finish);
      });
    },
  };
}

export function createMdnsDiscoveryCache(
  options: MdnsDiscoveryCacheOptions = {},
): MdnsDiscoveryCache {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const exclude = options.excludeInstanceIds ?? new Set<string>();
  const runner = options.runner ?? createDefaultMdnsRunner();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const entries = new Map<string, { host: DiscoveredLanHost; expiresAt: number }>();

  const prune = (): number => {
    const current = now();
    let removed = 0;
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= current) {
        entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  };

  const list = (): DiscoveredLanHost[] => {
    prune();
    return [...entries.values()].map((entry) => entry.host);
  };

  const record = (hosts: readonly DiscoveredLanHost[]): DiscoveredLanHost[] => {
    const expiresAt = now() + ttlMs;
    for (const host of deduplicateDiscoveredLanHosts(hosts, exclude)) {
      entries.set(host.instanceId, { host, expiresAt });
    }
    return list();
  };

  const bonjourBrowse = options.bonjourBrowse;
  const probeReachable = options.probeReachable ?? null;

  const discoverCli = async (clamped: number): Promise<DiscoveredLanHost[]> => {
    if (platform === 'darwin') {
      const browseBudget = Math.max(MIN_DISCOVERY_TIMEOUT_MS, Math.floor(clamped / 2));
      const browseOut = await runner.run(
        'dns-sd',
        ['-B', CAIRN_MDNS_SERVICE_TYPE, 'local'],
        browseBudget,
      );
      const names = parseDnsSdBrowseNames(browseOut);
      const discovered: DiscoveredLanHost[] = [];
      for (const name of names) {
        const lookupOut = await runner.run(
          'dns-sd',
          ['-L', name, CAIRN_MDNS_SERVICE_TYPE, 'local'],
          browseBudget,
        );
        discovered.push(...parseDnsSdLookupOutput(lookupOut));
      }
      return discovered;
    }
    if (platform === 'linux') {
      const out = await runner.run('avahi-browse', ['-rtpk', CAIRN_MDNS_SERVICE_TYPE], clamped);
      return parseAvahiBrowseOutput(out);
    }
    return [];
  };

  const discover = async (
    timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
    discoverOptions?: MdnsDiscoverOptions,
  ): Promise<DiscoveredLanHost[]> => {
    if (!isMdnsEnabled(env)) return [];
    if (discoverOptions?.refresh === true) entries.clear();
    const clamped = Math.min(
      MAX_DISCOVERY_TIMEOUT_MS,
      Math.max(MIN_DISCOVERY_TIMEOUT_MS, Math.floor(timeoutMs)),
    );
    const [cliHosts, bonjourHosts] = await Promise.all([
      discoverCli(clamped).catch(() => [] as DiscoveredLanHost[]),
      bonjourBrowse
        ? bonjourBrowse(clamped).catch(() => [] as DiscoveredLanHost[])
        : Promise.resolve([]),
    ]);
    const combined = deduplicateLanHosts([...cliHosts, ...bonjourHosts], {
      excludeInstanceIds: exclude,
    });
    let verified = combined;
    if (probeReachable && combined.length > 0) {
      const checks = await Promise.all(
        combined.map(async (host) => ({
          host,
          ok: await probeReachable(host).catch(() => false),
        })),
      );
      verified = checks.filter((item) => item.ok).map((item) => item.host);
    }
    const stored = record(verified);
    if (discoverOptions?.excludeInstanceIds === undefined) return stored;
    return deduplicateLanHosts(stored, {
      excludeInstanceIds: discoverOptions.excludeInstanceIds,
    });
  };

  return {
    record,
    list,
    prune,
    clear: () => entries.clear(),
    discover,
  };
}
