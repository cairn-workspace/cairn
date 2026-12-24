import { GIT_SHA40_RE } from '@cairn/shared';
import { RequestError } from 'octokit';
import type { FetchLike } from '../fetch-type.js';
import { githubApiBaseUrl } from '../github-api-base.js';
import type { UserToken } from '../github-token.js';
import {
  conditionalGet,
  createOctokit,
  FETCH_TIMEOUT_MS,
  type GithubRateLimitedError,
  type HeaderBag,
  isAbort,
  isRateLimitedStatus,
  isTransportError,
  optString,
  parseMaybeJson,
  rateLimitOf,
  repoPath,
  transportCause,
} from './client.js';
import { projectArray } from './repos-and-lists.js';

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

export function isFullSha(value: string): boolean {
  return GIT_SHA40_RE.test(value);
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
