import {
  redactSecrets,
  WEB_SEARCH_PROVIDER_META,
  type WebProvider,
  type WebResult,
} from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SNIPPET_CHARS = 1200;

export interface ProviderSearchCall {
  readonly provider: WebProvider;
  readonly query: string;
  readonly maxResults: number;
  readonly apiKey: string | null;
  readonly baseUrl: string | null;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}

export function normalizeProviderBaseUrl(provider: WebProvider, raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!URL.canParse(trimmed)) {
    throw new HttpError(400, `Invalid base URL for ${provider}`);
  }
  const parsed = new URL(trimmed);
  const allowedProtocol =
    provider === 'searxng'
      ? parsed.protocol === 'https:' || parsed.protocol === 'http:'
      : parsed.protocol === 'https:';
  if (!allowedProtocol) {
    throw new HttpError(400, `Unsupported URL protocol for ${provider}`);
  }
  return trimmed.replace(/\/+$/, '');
}

export function sanitizeProviderError(raw: string, apiKey: string | null): string {
  const secrets = apiKey !== null && apiKey.length >= 4 ? [apiKey] : [];
  let cleaned = String(redactSecrets(raw, secrets).value);
  if (apiKey !== null && apiKey.length >= 4) {
    cleaned = cleaned.split(apiKey).join('[redacted]');
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function normalizeRows(
  items: unknown[],
  maxResults: number,
  urlKeys: readonly string[],
  titleKeys: readonly string[],
  textKeys: readonly string[],
): { results: WebResult[]; truncated: boolean } {
  const fetchedAt = new Date().toISOString();
  const mapped: WebResult[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const url = firstString(rec, urlKeys);
    const title = firstString(rec, titleKeys) || url;
    const text = firstString(rec, textKeys).slice(0, MAX_SNIPPET_CHARS);
    if (url.length === 0 && title.length === 0) continue;
    mapped.push({ url, title, text, fetchedAt });
  }
  return {
    results: mapped.slice(0, maxResults),
    truncated: mapped.length > maxResults,
  };
}

function resolveEndpoint(provider: WebProvider, baseUrl: string | null): string {
  const custom = normalizeProviderBaseUrl(provider, baseUrl);
  if (custom !== null) return custom;
  const fallback = WEB_SEARCH_PROVIDER_META[provider].defaultBaseUrl;
  if (fallback === null) {
    throw new HttpError(400, `${provider} requires a baseUrl`);
  }
  return fallback;
}

function buildRequest(call: ProviderSearchCall): { url: string; init: RequestInit } {
  const endpoint = resolveEndpoint(call.provider, call.baseUrl);
  const key = call.apiKey?.trim() ?? '';
  if (WEB_SEARCH_PROVIDER_META[call.provider].requiresApiKey && key.length === 0) {
    throw new HttpError(400, `${call.provider} requires an API key`);
  }

  switch (call.provider) {
    case 'tavily':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            api_key: key,
            query: call.query,
            max_results: call.maxResults,
          }),
        },
      };
    case 'brave': {
      const url = new URL(endpoint);
      url.searchParams.set('q', call.query);
      url.searchParams.set('count', String(call.maxResults));
      return {
        url: url.toString(),
        init: {
          method: 'GET',
          headers: { accept: 'application/json', 'X-Subscription-Token': key },
        },
      };
    }
    case 'exa':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': key },
          body: JSON.stringify({
            query: call.query,
            numResults: call.maxResults,
            contents: { text: true },
          }),
        },
      };
    case 'perplexity':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ query: call.query, max_results: call.maxResults }),
        },
      };
    case 'serper':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'X-API-KEY': key },
          body: JSON.stringify({ q: call.query, num: call.maxResults }),
        },
      };
    case 'firecrawl':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ query: call.query, limit: call.maxResults }),
        },
      };
    case 'bocha':
      return {
        url: endpoint,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ query: call.query, count: call.maxResults }),
        },
      };
    case 'jina': {
      const url = new URL(endpoint);
      url.searchParams.set('q', call.query);
      return {
        url: url.toString(),
        init: {
          method: 'GET',
          headers: { accept: 'application/json', authorization: `Bearer ${key}` },
        },
      };
    }
    case 'searxng': {
      const searchUrl = endpoint.endsWith('/search') ? endpoint : `${endpoint}/search`;
      const url = new URL(searchUrl);
      url.searchParams.set('q', call.query);
      url.searchParams.set('format', 'json');
      const headers: Record<string, string> = { accept: 'application/json' };
      if (key.length > 0) headers.authorization = `Bearer ${key}`;
      return { url: url.toString(), init: { method: 'GET', headers } };
    }
  }
}

function parseProviderPayload(
  provider: WebProvider,
  payload: unknown,
  maxResults: number,
): { results: WebResult[]; truncated: boolean } {
  const root = asRecord(payload) ?? {};
  switch (provider) {
    case 'tavily':
      return normalizeRows(
        asArray(root.results),
        maxResults,
        ['url'],
        ['title'],
        ['content', 'snippet'],
      );
    case 'brave': {
      const web = asRecord(root.web);
      return normalizeRows(
        asArray(web?.results),
        maxResults,
        ['url'],
        ['title'],
        ['description', 'snippet'],
      );
    }
    case 'exa':
      return normalizeRows(
        asArray(root.results),
        maxResults,
        ['url'],
        ['title'],
        ['text', 'summary'],
      );
    case 'perplexity':
      return normalizeRows(
        asArray(root.results),
        maxResults,
        ['url'],
        ['title'],
        ['snippet', 'text'],
      );
    case 'serper':
      return normalizeRows(
        asArray(root.organic),
        maxResults,
        ['link', 'url'],
        ['title'],
        ['snippet', 'description'],
      );
    case 'firecrawl':
      return normalizeRows(
        asArray(root.data),
        maxResults,
        ['url'],
        ['title'],
        ['description', 'markdown', 'content'],
      );
    case 'bocha': {
      const data = asRecord(root.data);
      const webPages = asRecord(data?.webPages);
      return normalizeRows(
        asArray(webPages?.value),
        maxResults,
        ['url'],
        ['name', 'title'],
        ['snippet', 'summary'],
      );
    }
    case 'jina':
      return normalizeRows(
        asArray(root.data),
        maxResults,
        ['url'],
        ['title'],
        ['content', 'description'],
      );
    case 'searxng':
      return normalizeRows(
        asArray(root.results),
        maxResults,
        ['url'],
        ['title'],
        ['content', 'snippet'],
      );
  }
}

export function refusesKey(error: string): boolean {
  return /returned HTTP (?:400|401|403|422)\b/.test(error);
}

export async function runProviderSearch(
  call: ProviderSearchCall,
): Promise<{ results: WebResult[]; truncated: boolean }> {
  const { url, init } = buildRequest(call);
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal =
    call.signal !== undefined ? AbortSignal.any([call.signal, timeoutSignal]) : timeoutSignal;
  const response = await call.fetchImpl(url, { ...init, signal });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    const detail = sanitizeProviderError(bodyText, call.apiKey);
    throw new Error(
      `${call.provider} returned HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ''}`,
    );
  }
  const payload: unknown = await response.json();
  return parseProviderPayload(call.provider, payload, call.maxResults);
}
