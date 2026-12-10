// Node fetch ignores http_proxy/https_proxy unless the server starts with NODE_USE_ENV_PROXY=1 (Node >= 24.5).
import { Octokit, RequestError } from 'octokit';
import { HttpError } from './errors.js';
import type { FetchLike } from './fetch-type.js';
import { githubApiBaseUrl } from './github-api-base.js';
import { githubTokenFetch, type UserToken } from './github-token.js';

export type { FetchLike } from './fetch-type.js';

const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'cairn-server';
const API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
} as const;

type HeaderBag = Record<string, string | number | undefined>;

function headerValue(headers: HeaderBag | undefined, name: string): string | null {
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

function adaptFetchResponse(
  res: Awaited<ReturnType<FetchLike>>,
  requestUrl: string,
  onBodyError?: (err: unknown) => void,
): Response {
  const rawHeaders = res.headers as unknown as {
    get(name: string): string | null;
    entries?: () => IterableIterator<[string, string]>;
  };
  const wrapBody = <T>(fn: () => Promise<T>): Promise<T> =>
    fn().catch((err) => {
      onBodyError?.(err);
      throw err;
    });
  if (typeof rawHeaders.entries === 'function') {
    if (!onBodyError) return res as unknown as Response;
    const headers = new Headers(res.headers as unknown as Record<string, string>);
    if (res.ok && !headers.get('content-type')?.includes('json')) {
      headers.set('content-type', 'application/json');
    }
    return {
      ok: res.ok,
      status: res.status,
      url: (res as { url?: string }).url ?? requestUrl,
      headers,
      json: () => wrapBody(() => res.json()),
      text: () =>
        res.ok
          ? wrapBody(() => res.json()).then((d) => (d === undefined ? '' : JSON.stringify(d)))
          : wrapBody(() => res.text()),
    } as unknown as Response;
  }
  const collectEntries = (): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (const key of KNOWN_RESPONSE_HEADERS) {
      const value = rawHeaders.get(key);
      if (value !== null) out.push([key, value]);
    }
    return out;
  };
  const headers = {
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
    url: (res as { url?: string }).url ?? requestUrl,
    headers,
    json: () => wrapBody(() => res.json()),
    text: () =>
      res.ok && onBodyError
        ? wrapBody(() => res.json()).then((d) => (d === undefined ? '' : JSON.stringify(d)))
        : wrapBody(() => res.text()),
  } as unknown as Response;
}

export function createOctokit(
  fetchImpl: FetchLike,
  token: string | null,
  timeoutMs: number = FETCH_TIMEOUT_MS,
  onBodyError?: (err: unknown) => void,
): Octokit {
  const tokenFetch = githubTokenFetch(fetchImpl, token);
  const wrappedFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ? (init.headers as Record<string, string>) : undefined,
    );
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

function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function transportCause(err: unknown): unknown {
  if (err instanceof RequestError && 'cause' in err && err.cause !== undefined) {
    return err.cause;
  }
  return err;
}

function isTransportError(err: unknown): boolean {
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

function isRateLimitedStatus(status: number, headers: HeaderBag | undefined, text = ''): boolean {
  return (
    status === 429 ||
    (status === 403 &&
      (headerValue(headers, 'x-ratelimit-remaining') === '0' ||
        headerValue(headers, 'retry-after') !== null ||
        /rate limit/i.test(text)))
  );
}

function headerSeconds(headers: HeaderBag | undefined, name: string): number | null {
  const v = headerValue(headers, name)?.trim() ?? '';
  return /^\d+$/.test(v) ? Number(v) : null;
}

export class GithubRateLimitedError extends Error {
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

function rateLimitOf(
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

export interface GithubPullState {
  state: 'open' | 'closed';
  merged: boolean;
}

export async function githubPullState(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<GithubPullState | null> {
  const page = await githubPull(fetchImpl, token, owner, repo, prNumber, { timeoutMs });
  return page?.pull ? { state: page.pull.state, merged: page.pull.merged } : null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

export function isFullSha(value: string): boolean {
  return FULL_SHA.test(value);
}

export interface GithubPull extends GithubPullState {
  mergedAt: string | null;
  mergeCommitSha: string | null;
  mergedBy: string | null;
  headSha: string | null;
  headRef: string | null;
  headRepoId: number | null;
  baseRef: string | null;
  baseRepoId: number | null;
  defaultBranch: string | null;
  baseOwner: string | null;
  title: string | null;
  body: string;
  authorAssociation: string | null;
  mergeableState: string | null;
  createdAt?: string | null;
  openerLogin?: string | null;
  openerType?: string | null;
}

export function hasPullFields(p: GithubPull): p is GithubPull & {
  headRef: string;
  baseRef: string;
  defaultBranch: string;
  baseRepoId: number;
} {
  return (
    p.headRef !== null && p.baseRepoId !== null && p.baseRef !== null && p.defaultBranch !== null
  );
}

export function isOwnPull(pull: GithubPull, branch: string): boolean {
  return pull.headRepoId !== null && pull.headRepoId === pull.baseRepoId && pull.headRef === branch;
}

export interface GithubPullPage {
  notModified: boolean;
  etag: string | null;
  pull: GithubPull | null;
}

async function conditionalGet(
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

export async function githubPull(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null; timeoutMs?: number } = {},
): Promise<GithubPullPage | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    opts.timeoutMs ?? FETCH_TIMEOUT_MS,
    (octokit, headers) => octokit.rest.pulls.get({ owner, repo, pull_number: prNumber, headers }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, pull: null };
  const raw = got.data as {
    state?: unknown;
    merged?: unknown;
    title?: unknown;
    body?: unknown;
    author_association?: unknown;
    user?: { login?: unknown; type?: unknown } | null;
    mergeable_state?: unknown;
    merge_commit_sha?: unknown;
    merged_by?: { login?: unknown } | null;
    merged_at?: unknown;
    created_at?: unknown;
    head?: { sha?: unknown; ref?: unknown; repo?: { id?: unknown } | null } | null;
    base?: {
      ref?: unknown;
      repo?: { id?: unknown; default_branch?: unknown; owner?: { login?: unknown } | null } | null;
    } | null;
  };
  if ((raw.state !== 'open' && raw.state !== 'closed') || typeof raw.merged !== 'boolean') {
    return null;
  }
  const merged = raw.merged;
  return {
    notModified: false,
    etag: got.etag,
    pull: {
      state: raw.state,
      merged,
      mergedAt: optString(raw.merged_at),
      mergeCommitSha:
        merged && typeof raw.merge_commit_sha === 'string' ? raw.merge_commit_sha : null,
      mergedBy: merged && typeof raw.merged_by?.login === 'string' ? raw.merged_by.login : null,
      headSha: typeof raw.head?.sha === 'string' ? raw.head.sha : null,
      headRef: typeof raw.head?.ref === 'string' ? raw.head.ref : null,
      headRepoId: typeof raw.head?.repo?.id === 'number' ? raw.head.repo.id : null,
      baseRef: typeof raw.base?.ref === 'string' ? raw.base.ref : null,
      baseRepoId: typeof raw.base?.repo?.id === 'number' ? raw.base.repo.id : null,
      defaultBranch:
        typeof raw.base?.repo?.default_branch === 'string' ? raw.base.repo.default_branch : null,
      baseOwner: optString(raw.base?.repo?.owner?.login),
      title: optString(raw.title),
      body: typeof raw.body === 'string' ? raw.body : '',
      authorAssociation: optString(raw.author_association),
      mergeableState: optString(raw.mergeable_state),
      createdAt: optString(raw.created_at),
      openerLogin: optString(raw.user?.login),
      openerType: optString(raw.user?.type),
    },
  };
}

export interface GithubBranchPull {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  headRef: string | null;
  headRepoId: number | null;
  baseRef: string | null;
  baseRepoId: number | null;
  authorAssociation: string | null;
}

export const WRITE_AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

export async function githubBranchPulls(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  opts: { head: string; base?: string; state?: 'open' | 'all' },
): Promise<GithubBranchPull[] | null> {
  const got = await conditionalGet(fetchImpl, token, null, FETCH_TIMEOUT_MS, (octokit, headers) =>
    octokit.rest.pulls.list({
      owner,
      repo,
      state: opts.state ?? 'all',
      head: opts.head,
      ...(opts.base !== undefined ? { base: opts.base } : {}),
      per_page: 10,
      headers,
    }),
  );
  if (got === null || got.notModified) return null;
  const page = projectArray<GithubBranchPull>(
    { ok: true, data: got.data, hasMore: false },
    (raw) => {
      const p = raw as {
        number?: unknown;
        state?: unknown;
        merged_at?: unknown;
        author_association?: unknown;
        head?: { ref?: unknown; repo?: { id?: unknown } | null } | null;
        base?: { ref?: unknown; repo?: { id?: unknown } | null } | null;
      };
      if (typeof p.number !== 'number' || (p.state !== 'open' && p.state !== 'closed')) return null;
      return {
        number: p.number,
        state: p.state,
        merged: typeof p.merged_at === 'string',
        headRef: optString(p.head?.ref),
        headRepoId: typeof p.head?.repo?.id === 'number' ? p.head.repo.id : null,
        baseRef: optString(p.base?.ref),
        baseRepoId: typeof p.base?.repo?.id === 'number' ? p.base.repo.id : null,
        authorAssociation: optString(p.author_association),
      };
    },
  );
  return page.ok ? page.items : null;
}

export interface GithubRepoProbe {
  reachable: boolean;
  fullName: string | null;
  id: number | null;
}

async function requestOctokit<T>(url: string, fn: () => Promise<{ data: unknown }>): Promise<T> {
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

export async function githubRepoReachable(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
): Promise<GithubRepoProbe> {
  const octokit = createOctokit(fetchImpl, token);
  const url = `${githubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    const data = await requestOctokit<{ full_name?: unknown; id?: unknown }>(url, () =>
      octokit.rest.repos.get({ owner, repo }),
    );
    return {
      reachable: true,
      fullName: typeof data.full_name === 'string' ? data.full_name : null,
      id:
        typeof data.id === 'number' && Number.isSafeInteger(data.id) && data.id > 0
          ? data.id
          : null,
    };
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      return { reachable: false, fullName: null, id: null };
    }
    throw err;
  }
}

export interface GithubUserRepo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
}

const USER_REPOS_PER_PAGE = 100;
const MAX_REPO_PAGES = 10_000;

export function isGithubAppUserToken(token: string): boolean {
  return token.startsWith('ghu_');
}

function toUserRepo(raw: Record<string, unknown>): GithubUserRepo | null {
  const owner = raw.owner as { login?: unknown } | null | undefined;
  if (
    typeof raw.id !== 'number' ||
    typeof raw.name !== 'string' ||
    typeof raw.full_name !== 'string' ||
    typeof owner?.login !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    owner: owner.login,
    name: raw.name,
    fullName: raw.full_name,
    isPrivate: raw.private === true,
  };
}

function pageTotal(data: unknown): number {
  const total = (data as { total_count?: unknown } | null)?.total_count;
  return typeof total === 'number' && total >= 0 ? total : 0;
}

export async function githubUserRepos(
  fetchImpl: FetchLike,
  token: string,
): Promise<GithubUserRepo[]> {
  const octokit = createOctokit(fetchImpl, token);
  return paginateOctokit(
    MAX_REPO_PAGES,
    (page) =>
      requestOctokit<unknown>(
        `${githubApiBaseUrl()}/user/repos?per_page=${USER_REPOS_PER_PAGE}&sort=pushed&page=${page}`,
        () =>
          octokit.rest.repos.listForAuthenticatedUser({
            per_page: USER_REPOS_PER_PAGE,
            sort: 'pushed',
            page,
          }),
      ),
    (data) => {
      if (!Array.isArray(data)) {
        throw new HttpError(502, 'github user repos response not an array');
      }
      const items: GithubUserRepo[] = [];
      for (const raw of data as Array<Record<string, unknown>>) {
        const repo = toUserRepo(raw);
        if (repo !== null) items.push(repo);
      }
      return { items, hasMore: data.length >= USER_REPOS_PER_PAGE };
    },
  );
}

export interface GithubAppRepoList {
  repos: GithubUserRepo[];
  selectionLimited: boolean;
  installations: number;
}

export async function githubAppUserRepos(
  fetchImpl: FetchLike,
  token: string,
): Promise<GithubAppRepoList> {
  const octokit = createOctokit(fetchImpl, token);
  let selectionLimited = false;
  const installations = await paginateOctokit(
    MAX_REPO_PAGES,
    (page) =>
      requestOctokit<{ installations?: unknown }>(
        `${githubApiBaseUrl()}/user/installations?per_page=${USER_REPOS_PER_PAGE}&page=${page}`,
        () =>
          octokit.rest.apps.listInstallationsForAuthenticatedUser({
            per_page: USER_REPOS_PER_PAGE,
            page,
          }),
      ),
    (data, page) => {
      const list = Array.isArray(data.installations) ? data.installations : [];
      const ids: number[] = [];
      for (const raw of list as Array<Record<string, unknown>>) {
        if (typeof raw.id === 'number') {
          ids.push(raw.id);
          if (raw.repository_selection === 'selected') selectionLimited = true;
        }
      }
      return {
        items: ids,
        hasMore: list.length > 0 && page * USER_REPOS_PER_PAGE < pageTotal(data),
      };
    },
  );
  const found: { repo: GithubUserRepo; pushedAt: number }[] = [];
  for (const installation of installations) {
    const entries = await paginateOctokit(
      MAX_REPO_PAGES,
      (page) =>
        requestOctokit<{ repositories?: unknown }>(
          `${githubApiBaseUrl()}/user/installations/${installation}/repositories?per_page=${USER_REPOS_PER_PAGE}&page=${page}`,
          () =>
            octokit.rest.apps.listInstallationReposForAuthenticatedUser({
              installation_id: installation,
              per_page: USER_REPOS_PER_PAGE,
              page,
            }),
        ),
      (data, page) => {
        const list = Array.isArray(data.repositories) ? data.repositories : [];
        const items: { repo: GithubUserRepo; pushedAt: number }[] = [];
        for (const raw of list as Array<Record<string, unknown>>) {
          const repo = toUserRepo(raw);
          if (repo !== null) {
            const pushedAt = Date.parse(typeof raw.pushed_at === 'string' ? raw.pushed_at : '');
            items.push({ repo, pushedAt: Number.isNaN(pushedAt) ? 0 : pushedAt });
          }
        }
        return {
          items,
          hasMore: list.length > 0 && page * USER_REPOS_PER_PAGE < pageTotal(data),
        };
      },
    );
    found.push(...entries);
  }
  found.sort((a, b) => b.pushedAt - a.pushedAt);
  return {
    repos: found.map((entry) => entry.repo),
    selectionLimited,
    installations: installations.length,
  };
}

export async function githubUserIdentity(
  fetchImpl: FetchLike,
  token: string,
): Promise<{ login: string; id: number; name: string | null }> {
  const octokit = createOctokit(fetchImpl, token);
  const data = await requestOctokit<{ login?: unknown; id?: unknown; name?: unknown }>(
    `${githubApiBaseUrl()}/user`,
    () => octokit.rest.users.getAuthenticated(),
  );
  if (
    typeof data.login !== 'string' ||
    data.login === '' ||
    typeof data.id !== 'number' ||
    !Number.isSafeInteger(data.id) ||
    data.id <= 0
  ) {
    throw new HttpError(502, 'github user response missing identity');
  }
  return { login: data.login, id: data.id, name: typeof data.name === 'string' ? data.name : null };
}

export async function githubUserHasInstallation(
  fetchImpl: FetchLike,
  token: string,
): Promise<boolean> {
  const octokit = createOctokit(fetchImpl, token);
  const data = await requestOctokit<{ total_count?: unknown }>(
    `${githubApiBaseUrl()}/user/installations?per_page=1`,
    () => octokit.rest.apps.listInstallationsForAuthenticatedUser({ per_page: 1 }),
  );
  return typeof data.total_count === 'number' && data.total_count > 0;
}

export interface GithubLabel {
  name: string;
  color: string | null;
}

export interface GithubIssueSummary {
  number: number;
  title: string;
  state: 'open' | 'closed';
  labels: GithubLabel[];
}

function repoPath(owner: string, repo: string): string {
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function parseLabels(raw: unknown): GithubLabel[] {
  if (!Array.isArray(raw)) return [];
  const labels: GithubLabel[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    if (typeof entry?.name !== 'string' || entry.name === '') continue;
    labels.push({
      name: entry.name,
      color: typeof entry.color === 'string' ? entry.color : null,
    });
  }
  return labels;
}

function projectIssue(raw: Record<string, unknown>): GithubIssueSummary | null {
  if (raw.pull_request !== undefined) return null;
  if (typeof raw.number !== 'number' || typeof raw.title !== 'string') return null;
  if (raw.state !== 'open' && raw.state !== 'closed') return null;
  return {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    labels: parseLabels(raw.labels),
  };
}

export type GithubListFailure =
  | { kind: 'timeout' }
  | { kind: 'network' }
  | { kind: 'rate-limited'; status: number }
  | { kind: 'status'; status: number }
  | { kind: 'malformed' };

export type GithubListResult<T> =
  | { ok: true; items: T[]; hasMore: boolean }
  | { ok: false; failure: GithubListFailure };

export interface GithubIssueListEntry extends GithubIssueSummary {
  body: string | null;
  author: string | null;
  authorAssociation: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GithubPullListEntry {
  number: number;
  title: string;
  state: 'open' | 'closed';
  draft: boolean;
  mergedAt: string | null;
  headRef: string | null;
  baseRef: string | null;
  author: string | null;
}

export interface GithubWorkflowRunEntry {
  id: number;
  name: string | null;
  headBranch: string | null;
  headSha: string | null;
  status: string | null;
  conclusion: string | null;
  event: string | null;
  createdAt: string | null;
}

async function getListPage(
  fetchImpl: FetchLike,
  token: string,
  timeoutMs: number,
  requestFn: (octokit: Octokit) => Promise<{ data: unknown; headers: HeaderBag }>,
): Promise<
  { ok: true; data: unknown; hasMore: boolean } | { ok: false; failure: GithubListFailure }
> {
  let bodyError: unknown;
  const octokit = createOctokit(fetchImpl, token, timeoutMs, (err) => {
    bodyError = err;
  });
  try {
    const res = await requestFn(octokit);
    if (isAbort(bodyError)) {
      return { ok: false, failure: { kind: 'timeout' } };
    }
    const parsed = parseMaybeJson(res.data);
    if (!parsed.ok) return { ok: false, failure: { kind: 'malformed' } };
    return {
      ok: true,
      data: parsed.data,
      hasMore: (headerValue(res.headers, 'link') ?? '').includes('rel="next"'),
    };
  } catch (err) {
    if (isAbort(bodyError)) {
      return { ok: false, failure: { kind: 'timeout' } };
    }
    if (bodyError instanceof SyntaxError) {
      return { ok: false, failure: { kind: 'malformed' } };
    }
    if (!(err instanceof RequestError) || isTransportError(err)) {
      return { ok: false, failure: { kind: isAbort(transportCause(err)) ? 'timeout' : 'network' } };
    }
    const headers = err.response?.headers as HeaderBag | undefined;
    const bodyText =
      typeof err.response?.data === 'string'
        ? err.response.data
        : JSON.stringify(err.response?.data ?? '');
    if (isRateLimitedStatus(err.status, headers, bodyText)) {
      return { ok: false, failure: { kind: 'rate-limited', status: err.status } };
    }
    return { ok: false, failure: { kind: 'status', status: err.status } };
  }
}

function optString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function loginOf(user: unknown): string | null {
  return optString((user as { login?: unknown } | null | undefined)?.login);
}

function projectArray<T>(
  page: Awaited<ReturnType<typeof getListPage>>,
  project: (raw: Record<string, unknown>) => T | null,
  container?: string,
): GithubListResult<T> {
  if (!page.ok) return page;
  let entries: unknown = page.data;
  if (container !== undefined) {
    entries =
      typeof entries === 'object' && entries !== null && !Array.isArray(entries)
        ? (entries as Record<string, unknown>)[container]
        : undefined;
  }
  if (!Array.isArray(entries)) return { ok: false, failure: { kind: 'malformed' } };
  const items: T[] = [];
  for (const raw of entries as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue;
    const projected = project(raw as Record<string, unknown>);
    if (projected !== null) items.push(projected);
  }
  return { ok: true, items, hasMore: page.hasMore };
}

export async function githubListIssues(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  opts: { state: 'open' | 'closed' | 'all'; page: number; perPage: number; timeoutMs: number },
): Promise<GithubListResult<GithubIssueListEntry>> {
  const page = await getListPage(fetchImpl, token, opts.timeoutMs, (octokit) =>
    octokit.rest.issues.listForRepo({
      owner,
      repo,
      state: opts.state,
      page: opts.page,
      per_page: opts.perPage,
    }),
  );
  return projectArray(page, (raw) => {
    const issue = projectIssue(raw);
    if (issue === null) return null;
    return {
      ...issue,
      body: optString(raw.body),
      author: loginOf(raw.user),
      authorAssociation: optString(raw.author_association),
      createdAt: optString(raw.created_at),
      updatedAt: optString(raw.updated_at),
    };
  });
}

export async function githubListPulls(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  opts: { state: 'open' | 'closed' | 'all'; page: number; perPage: number; timeoutMs: number },
): Promise<GithubListResult<GithubPullListEntry>> {
  const page = await getListPage(fetchImpl, token, opts.timeoutMs, (octokit) =>
    octokit.rest.pulls.list({
      owner,
      repo,
      state: opts.state,
      page: opts.page,
      per_page: opts.perPage,
    }),
  );
  return projectArray(page, (raw) => {
    if (typeof raw.number !== 'number' || typeof raw.title !== 'string') return null;
    if (raw.state !== 'open' && raw.state !== 'closed') return null;
    return {
      number: raw.number,
      title: raw.title,
      state: raw.state,
      draft: raw.draft === true,
      mergedAt: optString(raw.merged_at),
      headRef: optString((raw.head as { ref?: unknown } | null | undefined)?.ref),
      baseRef: optString((raw.base as { ref?: unknown } | null | undefined)?.ref),
      author: loginOf(raw.user),
    };
  });
}

export async function githubListWorkflowRuns(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  opts: { branch?: string; status?: string; page: number; perPage: number; timeoutMs: number },
): Promise<GithubListResult<GithubWorkflowRunEntry>> {
  const page = await getListPage(fetchImpl, token, opts.timeoutMs, (octokit) =>
    octokit.rest.actions.listWorkflowRunsForRepo({
      owner,
      repo,
      ...(opts.branch !== undefined ? { branch: opts.branch } : {}),
      ...(opts.status !== undefined ? { status: opts.status as never } : {}),
      exclude_pull_requests: true,
      page: opts.page,
      per_page: opts.perPage,
    }),
  );
  return projectArray(
    page,
    (raw) => {
      if (typeof raw.id !== 'number') return null;
      return {
        id: raw.id,
        name: optString(raw.name),
        headBranch: optString(raw.head_branch),
        headSha: optString(raw.head_sha),
        status: optString(raw.status),
        conclusion: optString(raw.conclusion),
        event: optString(raw.event),
        createdAt: optString(raw.created_at),
      };
    },
    'workflow_runs',
  );
}

export type GithubMergeResult =
  | { kind: 'merged'; sha: string }
  | { kind: 'refused'; status: number; message: string }
  | { kind: 'rate-limited'; message: string; limit: GithubRateLimitedError }
  | {
      kind: 'unknown';
      reason: 'timeout' | 'network' | 'status' | 'malformed';
      status: number | null;
    };

export async function githubMergePull(
  fetchImpl: FetchLike,
  token: UserToken,
  owner: string,
  repo: string,
  prNumber: number,
  input: { sha: string; commitTitle: string; commitMessage: string },
): Promise<GithubMergeResult> {
  const octokit = createOctokit(fetchImpl, token);
  const url = `${githubApiBaseUrl()}/${repoPath(owner, repo)}/pulls/${prNumber}/merge`;
  try {
    const res = await octokit.rest.pulls.merge({
      owner,
      repo,
      pull_number: prNumber,
      sha: input.sha,
      merge_method: 'squash',
      commit_title: input.commitTitle,
      commit_message: input.commitMessage,
    });
    const parsed = parseMaybeJson(res.data);
    if (!parsed.ok) return { kind: 'unknown', reason: 'malformed', status: res.status };
    const data = parsed.data as { merged?: unknown; sha?: unknown; message?: unknown } | null;
    const message = optString(data?.message) ?? '';
    if (data?.merged === true && typeof data.sha === 'string') {
      return { kind: 'merged', sha: data.sha };
    }
    if (data?.merged === false) return { kind: 'refused', status: res.status, message };
    return { kind: 'unknown', reason: 'malformed', status: res.status };
  } catch (err) {
    if (!(err instanceof RequestError) || isTransportError(err)) {
      return {
        kind: 'unknown',
        reason: isAbort(transportCause(err)) ? 'timeout' : 'network',
        status: null,
      };
    }
    const headers = err.response?.headers as HeaderBag | undefined;
    const data =
      typeof err.response?.data === 'object' && err.response.data !== null
        ? (err.response.data as { message?: unknown })
        : null;
    const rawText = typeof err.response?.data === 'string' ? err.response.data : '';
    const message = optString(data?.message) ?? '';
    if (isRateLimitedStatus(err.status, headers, rawText || message)) {
      return {
        kind: 'rate-limited',
        message,
        limit: rateLimitOf(url, err.status, headers),
      };
    }
    if (err.status >= 500) return { kind: 'unknown', reason: 'status', status: err.status };
    if (err.status >= 400) return { kind: 'refused', status: err.status, message };
    return { kind: 'unknown', reason: 'status', status: err.status };
  }
}

export interface GithubPullPanel {
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  title: string;
  body: string;
  htmlUrl: string | null;
  baseSha?: string | null;
  baseRef?: string | null;
  headSha: string | null;
  headRef: string;
  mergeableState: string | null;
  additions: number;
  deletions: number;
  labels?: string[];
}

export interface GithubPullPanelPage {
  notModified: boolean;
  etag: string | null;
  pull: GithubPullPanel | null;
}

export async function githubPullPanel(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null } = {},
): Promise<GithubPullPanelPage | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) => octokit.rest.pulls.get({ owner, repo, pull_number: prNumber, headers }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, pull: null };
  const raw = got.data as {
    state?: unknown;
    merged?: unknown;
    draft?: unknown;
    title?: unknown;
    body?: unknown;
    html_url?: unknown;
    mergeable_state?: unknown;
    additions?: unknown;
    deletions?: unknown;
    labels?: unknown;
    head?: { sha?: unknown; ref?: unknown } | null;
    base?: { sha?: unknown; ref?: unknown } | null;
  };
  if ((raw.state !== 'open' && raw.state !== 'closed') || typeof raw.merged !== 'boolean') {
    return null;
  }
  return {
    notModified: false,
    etag: got.etag,
    pull: {
      state: raw.state,
      merged: raw.merged,
      draft: raw.draft === true,
      title: typeof raw.title === 'string' ? raw.title : '',
      body: typeof raw.body === 'string' ? raw.body : '',
      htmlUrl: optString(raw.html_url),
      baseSha: optString(raw.base?.sha),
      baseRef: optString(raw.base?.ref),
      headSha: typeof raw.head?.sha === 'string' ? raw.head.sha : null,
      headRef: typeof raw.head?.ref === 'string' ? raw.head.ref : '',
      mergeableState: optString(raw.mergeable_state),
      additions: typeof raw.additions === 'number' ? raw.additions : 0,
      deletions: typeof raw.deletions === 'number' ? raw.deletions : 0,
      labels: Array.isArray(raw.labels)
        ? raw.labels.flatMap((label: { name?: unknown } | null) =>
            typeof label?.name === 'string' ? [label.name] : [],
          )
        : [],
    },
  };
}

export interface GithubCheckRun {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  outputTitle: string | null;
  outputSummary: string | null;
  completedAt?: number | null;
}

export interface GithubCheckRunsPage {
  notModified: boolean;
  etag: string | null;
  checkRuns: GithubCheckRun[];
}

const CHECK_RUNS_PER_PAGE = 100;

export async function githubCommitCheckRuns(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  ref: string,
  opts: { etag?: string | null } = {},
): Promise<GithubCheckRunsPage | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) =>
      octokit.rest.checks.listForRef({
        owner,
        repo,
        ref,
        per_page: CHECK_RUNS_PER_PAGE,
        headers,
      }),
  );
  if (got === null) return null;
  if (got.notModified) {
    return { notModified: true, etag: opts.etag ?? null, checkRuns: [] };
  }
  const raw = (got.data as { check_runs?: unknown }).check_runs;
  if (!Array.isArray(raw)) return null;
  const checkRuns: GithubCheckRun[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    if (typeof entry?.name !== 'string' || typeof entry.status !== 'string') continue;
    const output = (entry.output ?? null) as Record<string, unknown> | null;
    checkRuns.push({
      ...(typeof entry.id === 'number' ? { id: entry.id } : {}),
      name: entry.name,
      status: entry.status,
      conclusion: typeof entry.conclusion === 'string' ? entry.conclusion : null,
      outputTitle: typeof output?.title === 'string' ? output.title : null,
      outputSummary: typeof output?.summary === 'string' ? output.summary : null,
      completedAt:
        typeof entry.completed_at === 'string' && Number.isFinite(Date.parse(entry.completed_at))
          ? Date.parse(entry.completed_at)
          : null,
    });
  }
  return { notModified: false, etag: got.etag, checkRuns };
}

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

export interface OAuthExchangeInput {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
}

export interface OAuthTokenExchange {
  accessToken: string;
  scope: string;
  refreshToken: string | null;
  expiresInSeconds: number | null;
}

function projectTokenPayload(payload: unknown, what: string): OAuthTokenExchange {
  const token = (payload as { access_token?: unknown }).access_token;
  if (typeof token !== 'string' || token === '') {
    throw new HttpError(502, `${what} returned no access_token`);
  }
  const scope = (payload as { scope?: unknown }).scope;
  const refreshToken = (payload as { refresh_token?: unknown }).refresh_token;
  const expiresIn = (payload as { expires_in?: unknown }).expires_in;
  return {
    accessToken: token,
    scope: typeof scope === 'string' ? scope : '',
    refreshToken: typeof refreshToken === 'string' && refreshToken !== '' ? refreshToken : null,
    expiresInSeconds: typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : null,
  };
}

async function postOAuthForm(
  fetchImpl: FetchLike,
  url: string,
  params: Record<string, string>,
  what: string,
): Promise<OAuthTokenExchange> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new HttpError(502, `${what} unreachable: ${why}`);
  }
  if (!res.ok) {
    throw new HttpError(502, `${what} upstream ${res.status}`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new HttpError(502, `${what} returned non-json`);
  }
  return projectTokenPayload(payload, what);
}

export interface OAuthRefreshInput {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export async function refreshOAuthAccessToken(
  fetchImpl: FetchLike,
  input: OAuthRefreshInput,
): Promise<OAuthTokenExchange> {
  return postOAuthForm(
    fetchImpl,
    input.tokenUrl,
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
    },
    'oauth token refresh',
  );
}

export async function exchangeOAuthCode(
  fetchImpl: FetchLike,
  input: OAuthExchangeInput,
): Promise<OAuthTokenExchange> {
  return postOAuthForm(
    fetchImpl,
    input.tokenUrl,
    {
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
    },
    'oauth token exchange',
  );
}
