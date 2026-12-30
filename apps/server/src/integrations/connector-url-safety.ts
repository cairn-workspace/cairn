import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { isPrivateAddress } from '@cairn/shared/private-address';
import {
  Agent,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
  fetch as undiciFetch,
} from 'undici';
import { HttpError } from '../lib/errors.js';

// Direct dispatcher for explicitly authorized loopback/private/tailnet MCP hosts
// so ambient HTTP_PROXY / HTTPS_PROXY / NODE_USE_ENV_PROXY never hijack local
// or tailnet connections after assertBrokerUrlSafe approves them.
const directPrivateAgent = new Agent();

const OFFICIAL_SAAS_MCP_HOSTS = [
  'mcp.linear.app',
  'mcp.stripe.com',
  'api.githubcopilot.com',
] as const;

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<readonly LookupAddress[]>;

export const defaultDnsLookup: DnsLookupFn = (hostname, options) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, options, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

export function normalizeHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

export function isBlockedHostname(hostname: string): boolean {
  const lower = normalizeHost(hostname);
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  if (isIP(lower) !== 0 && isPrivateAddress(lower)) return true;
  return false;
}

export function allowedPrivateMcpHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS ?? '';
  const hosts = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = normalizeHost(part.trim());
    if (normalized !== '') hosts.add(normalized);
  }
  return hosts;
}

export function isPrivateOrTailnetHost(hostname: string): boolean {
  const lower = normalizeHost(hostname);
  return isBlockedHostname(lower) || lower.endsWith('.ts.net');
}

export interface BrokerUrlSafetyOptions {
  /** Allowed HTTPS hostnames. Empty (the default for connector calls) means any public host. */
  allowedHosts?: readonly string[];
  /** Only honored when a test-injected fetchImpl is supplied. */
  allowPrivateForTest?: boolean;
  hasTestFetch?: boolean;
  /** Honor CAIRN_ALLOW_PRIVATE_MCP_HOSTS allowlist for explicitly permitted private/local MCP hosts. */
  allowPrivateMcpHosts?: boolean;
  env?: NodeJS.ProcessEnv;
  dnsLookupFn?: DnsLookupFn;
}

/**
 * Validates that an outbound broker URL is safe (HTTPS, no embedded credentials,
 * not a loopback/private/link-local/metadata address, and in the host allowlist).
 */
export async function assertBrokerUrlSafe(
  rawUrl: string,
  opts: BrokerUrlSafetyOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'invalid connector url');
  }
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, 'connector url must not contain embedded credentials');
  }
  if (url.hash !== '') {
    throw new HttpError(400, 'connector url must not contain a fragment');
  }
  const host = normalizeHost(url.hostname);
  const hostAllowlisted =
    opts.allowPrivateMcpHosts === true &&
    isPrivateOrTailnetHost(host) &&
    allowedPrivateMcpHosts(opts.env).has(host);
  const allowPrivate =
    (opts.allowPrivateForTest === true && opts.hasTestFetch === true) || hostAllowlisted;
  if (!allowPrivate && url.protocol !== 'https:') {
    throw new HttpError(400, 'connector url must use https');
  }
  if (allowPrivate && url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpError(400, 'connector url must use http or https');
  }

  if (!allowPrivate) {
    if (isBlockedHostname(host)) {
      throw new HttpError(403, `blocked private or metadata host: ${host}`);
    }
    const lookup = opts.dnsLookupFn ?? defaultDnsLookup;
    let addresses: readonly LookupAddress[];
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new HttpError(502, `failed to resolve host: ${host}`);
    }
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      throw new HttpError(403, `host resolves to a blocked private address: ${host}`);
    }
  }

  const allowlist = opts.allowedHosts ?? OFFICIAL_SAAS_MCP_HOSTS;
  if (allowlist.length > 0) {
    const normalizedAllow = new Set(allowlist.map((h) => normalizeHost(h)));
    if (!normalizedAllow.has(host)) {
      throw new HttpError(403, `host ${host} is not in the connector allowlist`);
    }
  }
  return url;
}

export interface BrokerFetchOptions {
  fetchImpl?: typeof fetch;
  /** True when `fetchImpl` is the server's default public network fetch (not a test stub). */
  isDefaultPublicFetch?: boolean;
  dnsLookupFn?: DnsLookupFn;
  allowedHosts?: readonly string[];
  allowPrivateForTest?: boolean;
  allowPrivateMcpHosts?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * The one fetch wrapper every connector request goes through: it refuses unsafe
 * targets before the request leaves the server, then forwards with redirects
 * left for the caller to inspect.
 */
function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

export function undiciResponseToWebResponse(res: UndiciResponse): Response {
  const headers = new Headers();
  res.headers.forEach((value, key) => {
    headers.append(key, value);
  });
  if (res.body === null || isNullBodyStatus(res.status)) {
    return new Response(null, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  const reader = res.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export function createBrokerFetch(opts: BrokerFetchOptions = {}): typeof fetch {
  const baseFetch = opts.fetchImpl ?? globalThis.fetch;
  // A caller-supplied fetch is a test or local stub, unless marked as the server's
  // default public network fetch (`publicOAuthFetch`).
  const hasTestFetch =
    opts.fetchImpl !== undefined &&
    opts.fetchImpl !== globalThis.fetch &&
    opts.isDefaultPublicFetch !== true;
  const allowPrivateForTest = opts.allowPrivateForTest === true;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = await assertBrokerUrlSafe(rawUrl, {
      allowedHosts: opts.allowedHosts ?? [],
      allowPrivateForTest,
      hasTestFetch,
      ...(opts.allowPrivateMcpHosts === true ? { allowPrivateMcpHosts: true } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.dnsLookupFn !== undefined ? { dnsLookupFn: opts.dnsLookupFn } : {}),
    });
    if (!hasTestFetch && isPrivateOrTailnetHost(url.hostname)) {
      const reqHeaders = new Headers(input instanceof Request ? input.headers : undefined);
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => {
          reqHeaders.set(key, value);
        });
      }
      const method = init?.method ?? (input instanceof Request ? input.method : undefined);
      const isBodylessMethod =
        method === undefined || method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD';
      const rawBody = isBodylessMethod
        ? undefined
        : init?.body !== undefined
          ? init.body
          : input instanceof Request && input.body !== null
            ? await input.arrayBuffer()
            : undefined;
      const signal =
        init?.signal !== undefined
          ? init.signal
          : input instanceof Request
            ? input.signal
            : undefined;
      const directInit: UndiciRequestInit = {
        headers: [...reqHeaders.entries()],
        redirect: 'manual',
        dispatcher: directPrivateAgent,
        ...(method !== undefined ? { method } : {}),
        ...(rawBody !== undefined && rawBody !== null
          ? {
              body: rawBody as NonNullable<UndiciRequestInit['body']>,
              duplex: 'half',
            }
          : {}),
        ...(signal ? { signal } : {}),
      };
      return undiciResponseToWebResponse(await undiciFetch(url.toString(), directInit));
    }

    const forwarded = input instanceof Request ? new Request(url, input) : url.toString();
    return baseFetch(forwarded, { ...init, redirect: 'manual' });
  }) as typeof fetch;
}
