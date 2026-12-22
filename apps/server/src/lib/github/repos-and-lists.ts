import { type Octokit, RequestError } from 'octokit';
import { HttpError } from '../errors.js';
import type { FetchLike } from '../fetch-type.js';
import { githubApiBaseUrl } from '../github-api-base.js';
import {
  createOctokit,
  type HeaderBag,
  headerValue,
  isAbort,
  isRateLimitedStatus,
  isTransportError,
  loginOf,
  optString,
  paginateOctokit,
  parseMaybeJson,
  requestOctokit,
  transportCause,
} from './client.js';

export interface GithubRepoProbe {
  reachable: boolean;
  fullName: string | null;
  id: number | null;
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

export function projectArray<T>(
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
