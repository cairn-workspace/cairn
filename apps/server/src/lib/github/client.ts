import { Octokit, RequestError } from 'octokit';
import { HttpError } from '../errors.js';
import type { FetchLike } from '../fetch-type.js';
import { githubApiBaseUrl } from '../github-api-base.js';
import { githubTokenFetch } from '../github-token.js';

export const FETCH_TIMEOUT_MS = 15_000;

export const USER_AGENT = 'cairn-server';

const API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
} as const;

export type HeaderBag = Record<string, string | number | undefined>;

export function headerValue(headers: HeaderBag | undefined, name: string): string | null {
  if (!headers) return null;
  const raw = headers[name.toLowerCase()] ?? headers[name];
  if (raw === undefined || raw === null) return null;
  return String(raw);
}

export function parseMaybeJson(data: unknown): { ok: true; data: unknown } | { ok: false } {
  if (typeof data !== 'string') return { ok: true, data };
  try {
    return { ok: true, data: JSON.parse(data) };
  } catch {
    return { ok: false };
  }
}

const KNOWN_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'link',
  'retry-after',
  'x-github-sso',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
] as const;

interface AdaptedHeaders {
  get(name: string): string | null;
  has(name: string): boolean;
  entries(): IterableIterator<[string, string]>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  forEach(cb: (value: string, key: string) => void): void;
}

interface AdaptedFetchResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: Headers | AdaptedHeaders;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

function hasHeaderEntries(headers: {
  get(name: string): string | null;
}): headers is { get(name: string): string | null; entries(): IterableIterator<[string, string]> } {
  return 'entries' in headers && typeof headers.entries === 'function';
}

function readResponseUrl(res: Awaited<ReturnType<FetchLike>>, fallback: string): string {
  return 'url' in res && typeof res.url === 'string' ? res.url : fallback;
}

function adaptFetchResponse(
  res: Awaited<ReturnType<FetchLike>>,
  requestUrl: string,
  onBodyError?: (err: unknown) => void,
): Response | AdaptedFetchResponse {
  const wrapBody = <T>(fn: () => Promise<T>): Promise<T> =>
    fn().catch((err) => {
      onBodyError?.(err);
      throw err;
    });
  if (hasHeaderEntries(res.headers)) {
    if (!onBodyError && res instanceof Response) return res;
    const headers = new Headers();
    for (const [k, v] of res.headers.entries()) {
      headers.append(k, v);
    }
    if (onBodyError && res.ok && !headers.get('content-type')?.includes('json')) {
      headers.set('content-type', 'application/json');
    }
    return {
      ok: res.ok,
      status: res.status,
      url: readResponseUrl(res, requestUrl),
      headers,
      json: () => wrapBody(() => res.json()),
      text: () =>
        res.ok && onBodyError
          ? wrapBody(() => res.json()).then((d) => (d === undefined ? '' : JSON.stringify(d)))
          : wrapBody(() => res.text()),
    };
  }
  const rawHeaders = res.headers;
  const collectEntries = (): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (const key of KNOWN_RESPONSE_HEADERS) {
      const value = rawHeaders.get(key);
      if (value !== null) out.push([key, value]);
    }
    return out;
  };
  const headers: AdaptedHeaders = {
    get: (name: string) => rawHeaders.get(name),
    has: (name: string) => rawHeaders.get(name) !== null,
    entries: () => collectEntries()[Symbol.iterator](),
    [Symbol.iterator]: () => collectEntries()[Symbol.iterator](),
    forEach: (cb: (value: string, key: string) => void) => {
      for (const [k, v] of collectEntries()) cb(v, k);
    },
  };
  return {
    ok: res.ok,
    status: res.status,
    url: readResponseUrl(res, requestUrl),
    headers,
    json: () => wrapBody(() => res.json()),
    text: () =>
      res.ok && onBodyError
        ? wrapBody(() => res.json()).then((d) => (d === undefined ? '' : JSON.stringify(d)))
        : wrapBody(() => res.text()),
  };
}

export function createOctokit(
  fetchImpl: FetchLike,
  token: string | null,
  timeoutMs: number = FETCH_TIMEOUT_MS,
  onBodyError?: (err: unknown) => void,
): Octokit {
  const tokenFetch = githubTokenFetch(fetchImpl, token);
  const wrappedFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response | AdaptedFetchResponse> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    headers.set('accept', API_HEADERS.accept);
    headers.set('x-github-api-version', API_HEADERS['x-github-api-version']);
    headers.set('user-agent', USER_AGENT);
    if (token !== null) {
      headers.set('authorization', `Bearer ${token}`);
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const res = await tokenFetch(url, {
      ...(init?.method !== undefined ? { method: init.method } : {}),
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      headers: Object.fromEntries(headers.entries()),
      signal,
    });
    return adaptFetchResponse(res, url, onBodyError);
  };
  return new Octokit({
    baseUrl: githubApiBaseUrl(),
    userAgent: USER_AGENT,
    request: { fetch: wrappedFetch, timeout: timeoutMs },
    retry: { enabled: false },
    throttle: { enabled: false },
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  });
}

export function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

export function transportCause(err: unknown): unknown {
  if (err instanceof RequestError && 'cause' in err && err.cause !== undefined) {
    return err.cause;
  }
  return err;
}

export function isTransportError(err: unknown): boolean {
  const cause = transportCause(err);
  if (isAbort(cause) || cause instanceof TypeError) return true;
  if (err instanceof RequestError && err.response === undefined && err.status === 500) {
    return true;
  }
  return false;
}

function mapFetchThrow(url: string, err: unknown): HttpError {
  const cause = transportCause(err);
  if (isAbort(cause)) {
    return new HttpError(502, `github fetch timeout after ${FETCH_TIMEOUT_MS}ms: ${url}`);
  }
  if (cause instanceof TypeError) {
    const code = (cause as { cause?: { code?: string } }).cause?.code;
    return new HttpError(
      502,
      `github fetch network error: ${cause.message}${code ? ` (${code})` : ''}: ${url}`,
    );
  }
  return new HttpError(502, `github fetch failed: ${String(err)}: ${url}`);
}

export function isRateLimitedStatus(
  status: number,
  headers: HeaderBag | undefined,
  text = '',
): boolean {
  return (
    status === 429 ||
    (status === 403 &&
      (headerValue(headers, 'x-ratelimit-remaining') === '0' ||
        headerValue(headers, 'retry-after') !== null ||
        /rate limit/i.test(text)))
  );
}

class GithubRateLimitedError extends Error {
  constructor(
    url: string,
    readonly status: number,
    readonly resetAt: number | null,
    readonly retryAfterSeconds: number | null,
  ) {
    super(`github api rate limited (${status}): ${url}`);
    this.name = 'GithubRateLimitedError';
  }

  retryAt(now: number): number | null {
    if (this.retryAfterSeconds !== null) return now + this.retryAfterSeconds * 1000;
    return this.resetAt;
  }
}

export function rateLimitOf(
  url: string,
  status: number,
  headers: HeaderBag | undefined,
): GithubRateLimitedError {
  const seconds = (name: string): number | null => {
    const v = headerValue(headers, name)?.trim() ?? '';
    return /^\d{1,10}$/.test(v) ? Number(v) : null;
  };
  const reset = seconds('x-ratelimit-reset');
  return new GithubRateLimitedError(
    url,
    status,
    reset === null ? null : reset * 1000,
    seconds('retry-after'),
  );
}

function mapOctokitError(url: string, err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (!(err instanceof RequestError) || isTransportError(err)) {
    return mapFetchThrow(url, err);
  }
  const status = err.status;
  const headers = err.response?.headers as HeaderBag | undefined;
  if (status === 404) {
    return new HttpError(404, `github repo not found (or private without auth): ${url}`);
  }
  if (status === 410) {
    return new HttpError(410, `github resource gone: ${url}`);
  }
  if (isRateLimitedStatus(status, headers)) {
    const retryAt = rateLimitOf(url, status, headers).retryAt(Date.now());
    const retryAfterMs = retryAt !== null ? Math.max(0, retryAt - Date.now()) : undefined;
    return new HttpError(
      429,
      'github api rate limited (unauthenticated 60 req/h per IP); retry later',
      undefined,
      retryAfterMs !== undefined ? { retryAfterMs } : undefined,
    );
  }
  if (status === 409) {
    return new HttpError(502, `github repo is empty (no commits): ${url}`);
  }
  return new HttpError(502, `github api ${status}: ${url}`);
}

export async function conditionalGet(
  fetchImpl: FetchLike,
  token: string | null,
  etag: string | null | undefined,
  timeoutMs: number,
  requestFn: (
    octokit: Octokit,
    headers: Record<string, string>,
  ) => Promise<{
    data: unknown;
    headers: HeaderBag;
  }>,
): Promise<
  { notModified: true } | { notModified: false; etag: string | null; data: object } | null
> {
  const octokit = createOctokit(fetchImpl, token, timeoutMs);
  const headers: Record<string, string> = etag != null ? { 'if-none-match': etag } : {};
  try {
    const res = await requestFn(octokit, headers);
    const parsed = parseMaybeJson(res.data);
    if (!parsed.ok || typeof parsed.data !== 'object' || parsed.data === null) return null;
    return {
      notModified: false,
      etag: headerValue(res.headers, 'etag'),
      data: parsed.data,
    };
  } catch (err) {
    if (err instanceof RequestError && err.status === 304) return { notModified: true };
    return null;
  }
}

export async function requestOctokit<T>(
  url: string,
  fn: () => Promise<{ data: unknown }>,
): Promise<T> {
  try {
    const res = await fn();
    const parsed = parseMaybeJson(res.data);
    if (!parsed.ok) throw new HttpError(502, `github response not json: ${url}`);
    return parsed.data as T;
  } catch (err) {
    throw mapOctokitError(url, err);
  }
}

export async function paginateOctokit<TPage, TItem>(
  maxPages: number,
  fetchPage: (page: number) => Promise<TPage>,
  step: (data: TPage, page: number) => { items: TItem[]; hasMore: boolean },
): Promise<TItem[]> {
  const out: TItem[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await fetchPage(page);
    const { items, hasMore } = step(data, page);
    out.push(...items);
    if (!hasMore) break;
  }
  return out;
}

export function optString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
