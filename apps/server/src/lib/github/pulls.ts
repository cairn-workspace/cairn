import type { FetchLike } from '../fetch-type.js';
import { conditionalGet, FETCH_TIMEOUT_MS, optString } from './client.js';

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

export interface GithubPullPage {
  notModified: boolean;
  etag: string | null;
  pull: GithubPull | null;
}

async function githubPull(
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

export interface GithubPrCommentItem {
  id: number;
  body: string;
  author: string | null;
  authorAssociation: string | null;
  createdAt: number | null;
}

export interface GithubMergeQueueExit {
  id: string;
  createdAt: number;
}

export interface GithubPrReviewItem {
  id: number;
  body: string;
  state: string;
  author: string | null;
  authorAssociation: string | null;
  submittedAt: number | null;
}

export interface GithubListPage<T> {
  notModified: boolean;
  etag: string | null;
  items: T[];
}

function parseEpoch(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCommentItems(raw: unknown): GithubPrCommentItem[] {
  if (!Array.isArray(raw)) return [];
  const items: GithubPrCommentItem[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    if (typeof entry?.id !== 'number' || !Number.isInteger(entry.id) || entry.id <= 0) continue;
    const user = (entry.user ?? null) as Record<string, unknown> | null;
    items.push({
      id: entry.id,
      body: typeof entry.body === 'string' ? entry.body : '',
      author: optString(user?.login),
      authorAssociation: optString(entry.author_association),
      createdAt: parseEpoch(entry.created_at),
    });
  }
  return items;
}

export async function githubPullIssueComments(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null } = {},
): Promise<GithubListPage<GithubPrCommentItem> | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) =>
      octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: prNumber,
        per_page: CHECK_RUNS_PER_PAGE,
        headers,
      }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, items: [] };
  return { notModified: false, etag: got.etag, items: parseCommentItems(got.data) };
}

/** When the pull request last left the merge queue, or null while it is in it or never was. */
export async function githubPullLeftMergeQueue(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null } = {},
): Promise<GithubListPage<GithubMergeQueueExit> | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) =>
      octokit.rest.issues.listEvents({
        owner,
        repo,
        issue_number: prNumber,
        per_page: CHECK_RUNS_PER_PAGE,
        headers,
      }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, items: [] };
  const queue = (Array.isArray(got.data) ? got.data : []).filter(
    (item: { event?: unknown }) =>
      item.event === 'added_to_merge_queue' || item.event === 'removed_from_merge_queue',
  ) as Array<{ id?: unknown; event: string; created_at?: unknown }>;
  const last = queue.at(-1);
  const at = Date.parse(String(last?.created_at));
  const left = last?.event === 'removed_from_merge_queue' && Number.isFinite(at);
  return {
    notModified: false,
    etag: got.etag,
    items: left ? [{ id: String(last.id), createdAt: at }] : [],
  };
}

export async function githubPullReviewComments(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null } = {},
): Promise<GithubListPage<GithubPrCommentItem> | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) =>
      octokit.rest.pulls.listReviewComments({
        owner,
        repo,
        pull_number: prNumber,
        per_page: CHECK_RUNS_PER_PAGE,
        headers,
      }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, items: [] };
  return { notModified: false, etag: got.etag, items: parseCommentItems(got.data) };
}

export async function githubPullReviews(
  fetchImpl: FetchLike,
  token: string | null,
  owner: string,
  repo: string,
  prNumber: number,
  opts: { etag?: string | null } = {},
): Promise<GithubListPage<GithubPrReviewItem> | null> {
  const got = await conditionalGet(
    fetchImpl,
    token,
    opts.etag,
    FETCH_TIMEOUT_MS,
    (octokit, headers) =>
      octokit.rest.pulls.listReviews({
        owner,
        repo,
        pull_number: prNumber,
        per_page: CHECK_RUNS_PER_PAGE,
        headers,
      }),
  );
  if (got === null) return null;
  if (got.notModified) return { notModified: true, etag: opts.etag ?? null, items: [] };
  if (!Array.isArray(got.data)) return null;
  const items: GithubPrReviewItem[] = [];
  for (const entry of got.data as Array<Record<string, unknown>>) {
    if (typeof entry?.id !== 'number' || !Number.isInteger(entry.id) || entry.id <= 0) continue;
    const user = (entry.user ?? null) as Record<string, unknown> | null;
    items.push({
      id: entry.id,
      body: typeof entry.body === 'string' ? entry.body : '',
      state: typeof entry.state === 'string' ? entry.state : '',
      author: optString(user?.login),
      authorAssociation: optString(entry.author_association),
      submittedAt: parseEpoch(entry.submitted_at),
    });
  }
  return { notModified: false, etag: got.etag, items };
}
