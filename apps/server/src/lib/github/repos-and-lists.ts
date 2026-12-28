import { HttpError } from '../errors.js';
import type { FetchLike } from '../fetch-type.js';
import { githubApiBaseUrl } from '../github-api-base.js';
import { createOctokit, paginateOctokit, requestOctokit } from './client.js';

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
