import { type Octokit, RequestError } from 'octokit';
import type { FetchLike } from '../fetch-type.js';
import {
  createOctokit,
  type HeaderBag,
  headerSeconds,
  headerValue,
  isAbort,
  isRateLimitedStatus,
  isTransportError,
  parseMaybeJson,
  repoPath,
  transportCause,
} from './client.js';
import { isFullSha } from './pulls.js';

export type GithubRawFailure =
  | { kind: 'invalid'; field: string }
  | { kind: 'timeout' }
  | { kind: 'network' }
  | {
      kind: 'rate-limited';
      status: number;
      resetAt: number | null;
      retryAfterSeconds: number | null;
    }
  | { kind: 'status'; status: number; message: string | null }
  | { kind: 'not-json' };

export type GithubRawResult =
  | { kind: 'ok'; status: number; etag: string | null; link: string | null; body: unknown }
  | { kind: 'not-modified' }
  | { kind: 'failed'; failure: GithubRawFailure };

export interface GithubRawOpts {
  timeoutMs: number;
}

export interface GithubConditionalOpts extends GithubRawOpts {
  etag: string | null;
}

export interface GithubPageOpts {
  page: number;
  perPage: number;
}

const HEADER_TOKEN = /^[\x21-\x7e]+$/;

const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/;

const UNSAFE_SEGMENT = /[\p{Cc}?#]/u;

const UNSAFE_MESSAGE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

const MESSAGE_MAX = 200;

const TIMER_MAX_MS = 2_147_483_647;

const invalidResult = (field: string): GithubRawResult => ({
  kind: 'failed',
  failure: { kind: 'invalid', field },
});

const failedResult = (failure: GithubRawFailure): GithubRawResult => ({ kind: 'failed', failure });

const isPositiveInt = (n: number) => Number.isSafeInteger(n) && n >= 1;

function encodedPath(path: string): string | null {
  if (typeof path !== 'string') return null;
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || UNSAFE_SEGMENT.test(s))) {
    return null;
  }
  try {
    return segments.map((s) => encodeURIComponent(s)).join('/');
  } catch {
    return null;
  }
}

function commonInvalid(
  token: string,
  owner: string,
  repo: string,
  opts: { timeoutMs: number; etag?: string | null },
): string | null {
  if (typeof token !== 'string' || !HEADER_TOKEN.test(token)) return 'token';
  for (const [field, name] of [
    ['owner', owner],
    ['repo', repo],
  ] as const) {
    if (typeof name !== 'string' || !GITHUB_NAME.test(name) || name === '.' || name === '..') {
      return field;
    }
  }
  if (!isPositiveInt(opts.timeoutMs) || opts.timeoutMs > TIMER_MAX_MS) return 'timeoutMs';
  if (opts.etag !== undefined && opts.etag !== null && !HEADER_TOKEN.test(opts.etag)) return 'etag';
  return null;
}

function pageInvalid(opts: GithubPageOpts): string | null {
  if (!isPositiveInt(opts.page)) return 'page';
  if (!Number.isSafeInteger(opts.perPage) || opts.perPage < 1 || opts.perPage > 100) {
    return 'perPage';
  }
  return null;
}

function githubMessage(data: unknown): string | null {
  let parsed = data;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  const message = (parsed as { message?: unknown } | null)?.message;
  if (typeof message !== 'string') return null;
  const clean = Array.from(message.replace(UNSAFE_MESSAGE, ' ').trim())
    .slice(0, MESSAGE_MAX)
    .join('');
  return clean === '' ? null : clean;
}

async function gateGet(
  fetchImpl: FetchLike,
  token: string,
  etag: string | null,
  timeoutMs: number,
  requestFn: (
    octokit: Octokit,
    headers: Record<string, string>,
  ) => Promise<{
    status: number;
    headers: HeaderBag;
    data: unknown;
  }>,
): Promise<GithubRawResult> {
  let bodyError: unknown;
  const octokit = createOctokit(fetchImpl, token, timeoutMs, (err) => {
    bodyError = err;
  });
  const headers: Record<string, string> = etag !== null ? { 'if-none-match': etag } : {};
  try {
    const res = await requestFn(octokit, headers);
    if (isAbort(bodyError)) {
      return failedResult({ kind: 'timeout' });
    }
    const parsed = parseMaybeJson(res.data);
    if (!parsed.ok) return failedResult({ kind: 'not-json' });
    return {
      kind: 'ok',
      status: res.status,
      etag: headerValue(res.headers, 'etag'),
      link: headerValue(res.headers, 'link'),
      body: parsed.data,
    };
  } catch (err) {
    if (err instanceof RequestError && err.status === 304 && etag !== null) {
      return { kind: 'not-modified' };
    }
    if (!(err instanceof RequestError) || isTransportError(err)) {
      return failedResult({
        kind: isAbort(bodyError) || isAbort(transportCause(err)) ? 'timeout' : 'network',
      });
    }
    const resHeaders = err.response?.headers as HeaderBag | undefined;
    const rawData = err.response?.data;
    const text = typeof rawData === 'string' ? rawData : JSON.stringify(rawData ?? '');
    if (isRateLimitedStatus(err.status, resHeaders, text)) {
      const reset = headerSeconds(resHeaders, 'x-ratelimit-reset');
      return failedResult({
        kind: 'rate-limited',
        status: err.status,
        resetAt: reset === null ? null : reset * 1000,
        retryAfterSeconds: headerSeconds(resHeaders, 'retry-after'),
      });
    }
    if (isAbort(bodyError)) {
      return failedResult({ kind: 'timeout' });
    }
    if (err.status >= 200 && err.status < 300) {
      return failedResult({ kind: 'not-json' });
    }
    return failedResult({
      kind: 'status',
      status: err.status,
      message: githubMessage(rawData),
    });
  }
}

export async function githubBranchRaw(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  branch: string,
  opts: GithubConditionalOpts,
): Promise<GithubRawResult> {
  const bad = commonInvalid(token, owner, repo, opts);
  if (bad !== null) return invalidResult(bad);
  const path = encodedPath(branch);
  if (path === null) return invalidResult('branch');
  return gateGet(fetchImpl, token, opts.etag, opts.timeoutMs, (octokit, headers) =>
    octokit.request(`GET /${repoPath(owner, repo)}/branches/${path}`, { headers }),
  );
}

export async function githubBranchRulesRaw(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  branch: string,
  opts: GithubConditionalOpts & GithubPageOpts,
): Promise<GithubRawResult> {
  const bad = commonInvalid(token, owner, repo, opts) ?? pageInvalid(opts);
  if (bad !== null) return invalidResult(bad);
  const path = encodedPath(branch);
  if (path === null) return invalidResult('branch');
  return gateGet(fetchImpl, token, opts.etag, opts.timeoutMs, (octokit, headers) =>
    octokit.request(`GET /${repoPath(owner, repo)}/rules/branches/${path}`, {
      per_page: opts.perPage,
      page: opts.page,
      headers,
    }),
  );
}

export async function githubCheckRunsRaw(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  sha: string,
  opts: GithubConditionalOpts & GithubPageOpts & { filter: 'latest' | 'all' },
): Promise<GithubRawResult> {
  const bad =
    commonInvalid(token, owner, repo, opts) ??
    (isFullSha(sha) ? null : 'sha') ??
    pageInvalid(opts) ??
    (opts.filter === 'latest' || opts.filter === 'all' ? null : 'filter');
  if (bad !== null) return invalidResult(bad);
  return gateGet(fetchImpl, token, opts.etag, opts.timeoutMs, (octokit, headers) =>
    octokit.rest.checks.listForRef({
      owner,
      repo,
      ref: sha,
      filter: opts.filter,
      per_page: opts.perPage,
      page: opts.page,
      headers,
    }),
  );
}

export async function githubCombinedStatusRaw(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  sha: string,
  opts: GithubConditionalOpts & GithubPageOpts,
): Promise<GithubRawResult> {
  const bad =
    commonInvalid(token, owner, repo, opts) ?? (isFullSha(sha) ? null : 'sha') ?? pageInvalid(opts);
  if (bad !== null) return invalidResult(bad);
  return gateGet(fetchImpl, token, opts.etag, opts.timeoutMs, (octokit, headers) =>
    octokit.rest.repos.getCombinedStatusForRef({
      owner,
      repo,
      ref: sha,
      per_page: opts.perPage,
      page: opts.page,
      headers,
    }),
  );
}
