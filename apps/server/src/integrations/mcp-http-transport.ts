import { BRAND } from '@cairn/shared';
import {
  Client,
  SdkHttpError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type { McpHttpProtocol } from './mcp-paste-types.js';

const PROTOCOL_CACHE_MAX = 256;
const detectedProtocolByUrl = new Map<string, McpHttpProtocol>();

function normalizeProtocolCacheKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

function getCachedMcpHttpProtocol(url: string): McpHttpProtocol | undefined {
  return detectedProtocolByUrl.get(normalizeProtocolCacheKey(url));
}

function setCachedMcpHttpProtocol(url: string, protocol: McpHttpProtocol): void {
  const key = normalizeProtocolCacheKey(url);
  if (detectedProtocolByUrl.size >= PROTOCOL_CACHE_MAX && !detectedProtocolByUrl.has(key)) {
    const oldest = detectedProtocolByUrl.keys().next().value;
    if (oldest !== undefined) detectedProtocolByUrl.delete(oldest);
  }
  detectedProtocolByUrl.set(key, protocol);
}

export function extractMcpHttpStatus(err: unknown): number | undefined {
  if (err instanceof SdkHttpError && typeof err.status === 'number' && err.status > 0) {
    return err.status;
  }
  if (err instanceof SseError && typeof err.code === 'number' && err.code > 0) {
    return err.code;
  }
  return undefined;
}

function isLegacySseUrl(url: string): boolean {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    return pathname === '/sse' || pathname.endsWith('/sse') || pathname.endsWith('/sse/');
  } catch {
    return false;
  }
}

function shouldFallbackToSse(err: unknown, url: string): boolean {
  if (err instanceof UnauthorizedError) return false;
  const status = extractMcpHttpStatus(err);
  if (status === 401 || status === 403) return false;
  if (status === 404 || status === 405) return true;
  if (isLegacySseUrl(url) && status !== undefined && status >= 400 && status < 500) return true;
  return false;
}

interface ConnectMcpHttpClientOptions {
  url: string;
  headers: Record<string, string>;
  fetchFn: typeof fetch;
  timeoutMs: number;
  deadline: AbortSignal;
  clientName?: string;
}

interface ConnectedMcpHttpClient {
  client: Client;
  protocol: McpHttpProtocol;
}

function makeBoundedFetch(fetchFn: typeof fetch, deadline: AbortSignal): typeof fetch {
  return (input, init) =>
    fetchFn(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
}

async function openWithProtocol(
  protocol: McpHttpProtocol,
  opts: ConnectMcpHttpClientOptions,
): Promise<Client> {
  const client = new Client({ name: opts.clientName ?? BRAND.cliCommandName, version: '0.1.0' });
  const boundedFetch = makeBoundedFetch(opts.fetchFn, opts.deadline);
  const parsedUrl = new URL(opts.url);
  const transport =
    protocol === 'sse'
      ? new SSEClientTransport(parsedUrl, {
          requestInit: { headers: opts.headers },
          fetch: boundedFetch,
        })
      : new StreamableHTTPClientTransport(parsedUrl, {
          requestInit: { headers: opts.headers },
          fetch: boundedFetch,
        });
  try {
    await client.connect(transport, { timeout: opts.timeoutMs });
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

export async function connectMcpHttpClient(
  opts: ConnectMcpHttpClientOptions,
): Promise<ConnectedMcpHttpClient> {
  const cached = getCachedMcpHttpProtocol(opts.url);
  if (cached === 'sse') {
    try {
      const client = await openWithProtocol('sse', opts);
      return { client, protocol: 'sse' };
    } catch (err) {
      if (opts.deadline.aborted) throw err;
      const status = extractMcpHttpStatus(err);
      if (status === 401 || status === 403 || err instanceof UnauthorizedError) throw err;
      detectedProtocolByUrl.delete(normalizeProtocolCacheKey(opts.url));
    }
  }

  try {
    const client = await openWithProtocol('streamable-http', opts);
    setCachedMcpHttpProtocol(opts.url, 'streamable-http');
    return { client, protocol: 'streamable-http' };
  } catch (firstErr) {
    if (opts.deadline.aborted || !shouldFallbackToSse(firstErr, opts.url)) {
      throw firstErr;
    }
    const client = await openWithProtocol('sse', opts);
    setCachedMcpHttpProtocol(opts.url, 'sse');
    return { client, protocol: 'sse' };
  }
}
