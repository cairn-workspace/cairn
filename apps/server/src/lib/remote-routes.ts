import { execFile } from 'node:child_process';
import type { NetworkInterfaceInfo } from 'node:os';
import type { RemoteRoute, RemoteRoutesResponse, TailscaleAccess } from '@cairn/shared';
import { isLoopbackHost } from '../system/config.js';
import { resolveTailscaleBinary } from './tailscale-cli.js';

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*', '']);
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;
const PORT_PATTERN = /^\d+$/;
const LINK_LOCAL_PREFIX = '169.254.';
const VIRTUAL_BRIDGE_PREFIXES = ['172.17.', '10.211.55.', '10.37.129.', '192.168.56.'];
const VIRTUAL_INTERFACE_PATTERNS = [
  /^vnic\d*$/i,
  /^bridge\d*$/i,
  /^virbr\d*$/i,
  /^docker\d*$/i,
  /^br-[0-9a-f]+$/i,
  /^veth/i,
  /^vmnet\d*$/i,
  /^vboxnet\d*$/i,
  /^podman\d*$/i,
  /^cni\d*$/i,
  /^flannel/i,
  /^anpi\d*$/i,
  /^awdl\d*$/i,
  /^llw\d*$/i,
  /^ap\d*$/i,
];
const FAKE_IP_PREFIXES = ['198.18.', '198.19.'];
const TAILSCALE_CGNAT_MIN = 64;
const TAILSCALE_CGNAT_MAX = 127;
const TAILSCALE_SERVE_TIMEOUT_MS = 1_500;
export const TAILSCALE_SERVE_CACHE_TTL_MS = 15_000;
export const TAILSCALE_BINARY_PROBE_CACHE_TTL_MS = 15_000;
const TAILSCALE_SERVE_MAX_BUFFER = 256 * 1024;

export type InterfaceTable = NodeJS.Dict<NetworkInterfaceInfo[]>;

export interface RouteInputs {
  listenHost: string;
  listenPort: number;
  interfaces: InterfaceTable;
  tailscaleServeJson?: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFakeIp(address: string): boolean {
  return FAKE_IP_PREFIXES.some((prefix) => address.startsWith(prefix));
}

function isVirtualBridgeAddress(address: string): boolean {
  return VIRTUAL_BRIDGE_PREFIXES.some((prefix) => address.startsWith(prefix));
}

function isVirtualInterfaceName(name: string): boolean {
  return VIRTUAL_INTERFACE_PATTERNS.some((pattern) => pattern.test(name));
}

function isTailscaleCgnat(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4 || parts[0] !== '100') return false;
  const second = Number(parts[1]);
  return Number.isInteger(second) && second >= TAILSCALE_CGNAT_MIN && second <= TAILSCALE_CGNAT_MAX;
}

function localInterfaceAddresses(interfaces: InterfaceTable): Set<string> {
  const found = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) found.add(entry.address);
    }
  }
  return found;
}

function proxyHostReachesServer(
  proxyHost: string,
  listenHost: string,
  interfaces: InterfaceTable,
): boolean {
  if (WILDCARD_HOSTS.has(listenHost)) {
    return isLoopbackHost(proxyHost) || localInterfaceAddresses(interfaces).has(proxyHost);
  }
  if (isLoopbackHost(listenHost)) {
    return isLoopbackHost(proxyHost);
  }
  return proxyHost === listenHost;
}

export function parseTailscaleServeHttpsRoutes(
  rawJson: string | null | undefined,
  inputs: Pick<RouteInputs, 'listenHost' | 'listenPort' | 'interfaces'>,
): RemoteRoute[] {
  if (typeof rawJson !== 'string' || rawJson.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!isPlainRecord(parsed)) return [];
  const tcp = isPlainRecord(parsed.TCP) ? parsed.TCP : null;
  const web = isPlainRecord(parsed.Web) ? parsed.Web : null;
  if (tcp === null || web === null) return [];

  const httpsOrigins = new Set<string>();
  for (const [hostPort, webEntry] of Object.entries(web)) {
    const colon = hostPort.lastIndexOf(':');
    if (colon <= 0) continue;
    const host = hostPort.slice(0, colon);
    const portStr = hostPort.slice(colon + 1);
    if (!PORT_PATTERN.test(portStr)) continue;
    const tcpEntry = tcp[portStr];
    if (!isPlainRecord(tcpEntry) || tcpEntry.HTTPS !== true) continue;

    if (!isPlainRecord(webEntry) || !isPlainRecord(webEntry.Handlers)) continue;
    const rootHandler = webEntry.Handlers['/'];
    if (!isPlainRecord(rootHandler) || typeof rootHandler.Proxy !== 'string') continue;

    let proxyUrl: URL;
    try {
      proxyUrl = new URL(rootHandler.Proxy);
    } catch {
      continue;
    }
    if (proxyUrl.protocol !== 'http:') continue;
    if (proxyUrl.pathname !== '/' && proxyUrl.pathname !== '') continue;
    const proxyPort = proxyUrl.port !== '' ? Number(proxyUrl.port) : 80;
    if (proxyPort !== inputs.listenPort) continue;
    if (!proxyHostReachesServer(proxyUrl.hostname, inputs.listenHost, inputs.interfaces)) continue;

    try {
      const originUrl = new URL(`https://${host}:${portStr}`);
      if (originUrl.protocol === 'https:') httpsOrigins.add(originUrl.origin);
    } catch {
      // ignore malformed host/port
    }
  }

  return [...httpsOrigins].sort().map((url) => ({ kind: 'tailnet', url }));
}

export function readTailscaleServeStatus(
  options: { timeoutMs?: number } = {},
): Promise<string | null> {
  const timeout = options.timeoutMs ?? TAILSCALE_SERVE_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      resolveTailscaleBinary(),
      ['serve', 'status', '--json'],
      { timeout, maxBuffer: TAILSCALE_SERVE_MAX_BUFFER, windowsHide: true },
      (err, stdout) => {
        if (err !== null) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export interface CachedAsyncReader<T> {
  (): Promise<T>;
  invalidate(): void;
}

export type CachedReaderOptions =
  | number
  | {
      ttlMs?: number;
      now?: () => number;
    };

function resolveCacheOptions(
  defaultTtlMs: number,
  options?: CachedReaderOptions,
): { ttlMs: number; now: () => number } {
  if (typeof options === 'number') {
    return { ttlMs: options, now: Date.now };
  }
  return {
    ttlMs: options?.ttlMs ?? defaultTtlMs,
    now: options?.now ?? Date.now,
  };
}

function createCachedAsyncReader<T>(
  reader: () => Promise<T>,
  fallback: T,
  defaultTtlMs: number,
  options?: CachedReaderOptions,
): CachedAsyncReader<T> {
  const { ttlMs, now } = resolveCacheOptions(defaultTtlMs, options);
  let hasValue = false;
  let cachedValue = fallback;
  let cachedAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<T> | null = null;
  let generation = 0;

  const read = (): Promise<T> => {
    const current = now();
    if (hasValue && current >= cachedAt && current - cachedAt < ttlMs) {
      return Promise.resolve(cachedValue);
    }
    if (inFlight !== null) return inFlight;
    const runGeneration = generation;
    const run = Promise.resolve()
      .then(() => reader())
      .catch(() => fallback)
      .then((value) => {
        if (generation === runGeneration) {
          cachedValue = value;
          hasValue = true;
          cachedAt = now();
        }
        return value;
      })
      .finally(() => {
        if (inFlight === run) {
          inFlight = null;
        }
      });
    inFlight = run;
    return run;
  };

  const invalidate = (): void => {
    generation += 1;
    hasValue = false;
    cachedAt = Number.NEGATIVE_INFINITY;
    inFlight = null;
  };

  return Object.assign(read, { invalidate });
}

export function createCachedTailscaleServeReader(
  reader: () => Promise<string | null>,
  options?: CachedReaderOptions,
): CachedAsyncReader<string | null> {
  return createCachedAsyncReader(reader, null, TAILSCALE_SERVE_CACHE_TTL_MS, options);
}

function candidateAddresses(host: string, interfaces: InterfaceTable): string[] {
  if (isLoopbackHost(host)) return [];
  if (!WILDCARD_HOSTS.has(host)) return IPV4_PATTERN.test(host) ? [host] : [];
  const found = new Set<string>();
  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (isVirtualInterfaceName(ifaceName)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith(LINK_LOCAL_PREFIX)) continue;
      if (isVirtualBridgeAddress(entry.address)) continue;
      if (isFakeIp(entry.address)) continue;
      found.add(entry.address);
    }
  }
  return [...found].sort();
}

export interface TailscaleBinaryProbe {
  readonly installed: boolean;
  readonly connected: boolean;
}

export function probeTailscaleBinary(
  options: { timeoutMs?: number } = {},
): Promise<TailscaleBinaryProbe> {
  const timeout = options.timeoutMs ?? TAILSCALE_SERVE_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(
      resolveTailscaleBinary(),
      ['status', '--json'],
      { timeout, maxBuffer: TAILSCALE_SERVE_MAX_BUFFER, windowsHide: true },
      (err, stdout) => {
        if (err !== null) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            resolve({ installed: false, connected: false });
            return;
          }
          resolve({ installed: true, connected: false });
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout);
          const backendState =
            isPlainRecord(parsed) && typeof parsed.BackendState === 'string'
              ? parsed.BackendState
              : '';
          resolve({ installed: true, connected: backendState === 'Running' });
        } catch {
          resolve({ installed: true, connected: false });
        }
      },
    );
  });
}

export function createCachedTailscaleBinaryProbeReader(
  probe: () => Promise<TailscaleBinaryProbe> = probeTailscaleBinary,
  options?: CachedReaderOptions,
): CachedAsyncReader<TailscaleBinaryProbe> {
  return createCachedAsyncReader(
    probe,
    { installed: false, connected: false },
    TAILSCALE_BINARY_PROBE_CACHE_TTL_MS,
    options,
  );
}

export function resolveTailscaleAccess(
  inputs: RouteInputs,
  binaryProbe?: TailscaleBinaryProbe,
): TailscaleAccess {
  const httpsTailnet = parseTailscaleServeHttpsRoutes(inputs.tailscaleServeJson, inputs);
  if (httpsTailnet.length > 0 && httpsTailnet[0] !== undefined) {
    return { state: 'ready', url: httpsTailnet[0].url, consentUrl: null };
  }
  if (binaryProbe !== undefined) {
    if (!binaryProbe.installed) {
      return { state: 'not-installed', url: null, consentUrl: null };
    }
    if (!binaryProbe.connected) {
      return { state: 'not-connected', url: null, consentUrl: null };
    }
    return { state: 'off', url: null, consentUrl: null };
  }
  return { state: 'not-installed', url: null, consentUrl: null };
}

const PLACEHOLDER_PAIRING_HOST = 'cairn.local';

function normalizeReachablePairingOrigin(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host === '' ||
    isLoopbackHost(host) ||
    WILDCARD_HOSTS.has(host) ||
    host === PLACEHOLDER_PAIRING_HOST
  ) {
    return null;
  }
  return parsed.origin.replace(/\/+$/, '');
}

export function pickPreferredPairingOrigin(
  routes: readonly RemoteRoute[],
  callerOrigin?: string | null,
): string | null {
  const caller = normalizeReachablePairingOrigin(callerOrigin);
  if (caller?.startsWith('https://')) return caller;

  const usable = routes
    .map((route) => {
      const origin = normalizeReachablePairingOrigin(route.url);
      return origin === null
        ? null
        : { kind: route.kind, origin, isHttps: origin.startsWith('https://') };
    })
    .filter(
      (entry): entry is { kind: RemoteRoute['kind']; origin: string; isHttps: boolean } =>
        entry !== null,
    );

  const httpsTailnet = usable.find((entry) => entry.isHttps && entry.kind === 'tailnet');
  if (httpsTailnet !== undefined) return httpsTailnet.origin;

  const httpsLan = usable.find((entry) => entry.isHttps && entry.kind === 'lan');
  if (httpsLan !== undefined) return httpsLan.origin;

  if (caller !== null) return caller;

  const httpTailnet = usable.find((entry) => !entry.isHttps && entry.kind === 'tailnet');
  if (httpTailnet !== undefined) return httpTailnet.origin;

  const httpLan = usable.find((entry) => !entry.isHttps && entry.kind === 'lan');
  if (httpLan !== undefined) return httpLan.origin;

  return null;
}

export function buildRunnerFallbackUrls(
  primaryUrl: string,
  routes: readonly RemoteRoute[],
): string[] {
  const primaryOrigin = normalizeReachablePairingOrigin(primaryUrl);
  const rank = (route: { kind: RemoteRoute['kind']; origin: string }): number => {
    const isHttps = route.origin.startsWith('https://');
    if (route.kind === 'tailnet' && isHttps) return 0;
    if (route.kind === 'tailnet') return 1;
    if (route.kind === 'lan' && isHttps) return 2;
    return 3;
  };
  const seen = new Set<string>();
  if (primaryOrigin !== null) seen.add(primaryOrigin);
  return routes
    .map((route) => {
      const origin = normalizeReachablePairingOrigin(route.url);
      return origin === null ? null : { kind: route.kind, origin };
    })
    .filter((entry): entry is { kind: RemoteRoute['kind']; origin: string } => entry !== null)
    .sort((a, b) => rank(a) - rank(b) || a.origin.localeCompare(b.origin))
    .filter((entry) => {
      if (seen.has(entry.origin)) return false;
      seen.add(entry.origin);
      return true;
    })
    .slice(0, 8)
    .map((entry) => entry.origin);
}

export function buildRemoteRoutes(
  environmentId: string,
  inputs: RouteInputs,
): RemoteRoutesResponse {
  const httpsTailnet = parseTailscaleServeHttpsRoutes(inputs.tailscaleServeJson, inputs);
  const lan: RemoteRoute[] = [];
  const tailnet: RemoteRoute[] = [];
  for (const address of candidateAddresses(inputs.listenHost, inputs.interfaces)) {
    const route: RemoteRoute = {
      kind: isTailscaleCgnat(address) ? 'tailnet' : 'lan',
      url: `http://${address}:${inputs.listenPort}`,
    };
    if (route.kind === 'tailnet') tailnet.push(route);
    else lan.push(route);
  }
  return {
    environmentId,
    routes: [...httpsTailnet, ...tailnet, ...lan],
  };
}
