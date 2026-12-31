import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { session } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import type { FetchLike } from '../lib/fetch-type.js';
import { FETCH_TIMEOUT_MS, USER_AGENT } from '../lib/github/client.js';
import { githubAppRegistration } from './github-app-registration.js';
import { githubAppUpdatePermissionsUrl } from './github-app-token.js';
import { githubAppOnlyToken } from './github-autonomous-token.js';

export const PROTECTED_APPROVAL_LABEL = 'approved';

const PROTECTED_PREFIXES = [
  'packages/shared/src/prompts/',
  'apps/server/src/prompts/',
  '.github/workflows/',
] as const;

const PROTECTED_FILES: ReadonlySet<string> = new Set([
  'scripts/gates/prompt-approval-gate.mjs',
  'scripts/gates/prompt-injection-boundary-gate.mjs',
  'scripts/gates/prompt-injection-boundary-gate.test.mjs',
  'scripts/gates/nsh-composer-lock.test.mjs',
  'apps/nsh/src/components/SharedComposerShell.tsx',
  'apps/nsh/src/components/InlineComposer.tsx',
  'apps/nsh/src/ui/composer-editor.tsx',
  'apps/nsh/src/lib/composer-layout.ts',
  'apps/server/src/runtime/coordinator/oar-coordinator-supervisor/prompts.ts',
  'apps/server/src/runtime/coordinator/coordinator-inputs.ts',
  'apps/server/src/runtime/oar/oar-control-plane-hooks.ts',
]);

const EVAL_TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const GITHUB_PR_URL_RE = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i;

export type ApprovalCallerKind =
  'human-owner' | 'worker' | 'coordinator' | 'peer' | 'external' | 'agent';

export type ApprovalChannel = 'desktop' | 'mobile' | 'im' | 'web';

export interface OwnerApprovalActor {
  readonly kind: ApprovalCallerKind;
  readonly userId: string;
  readonly displayName?: string | undefined;
  readonly channel?: ApprovalChannel | undefined;
  readonly sentByAgent?: boolean | undefined;
}

export interface ProtectedApprovalAuditEvent {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly actorUserId: string;
  readonly actorKind: ApprovalCallerKind;
  readonly channel: ApprovalChannel | 'unknown';
  readonly outcome:
    | 'labeled'
    | 'skipped-no-protected-files'
    | 'rejected-caller'
    | 'head-sha-mismatch'
    | 'head-sha-moved-after-label'
    | 'app-unavailable'
    | 'permission-denied'
    | 'pr-not-open';
  readonly protectedFiles: readonly string[];
  readonly detail?: string | undefined;
  readonly timestamp: string;
}

export interface ProtectedApprovalDeps {
  readonly getAppToken?: (repo: { owner: string; repo: string }) => Promise<string | null>;
  readonly githubAppTokenSocket?: string | null | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly logger?: {
    warn?: (obj: Record<string, unknown>, msg: string) => void;
    info?: (obj: Record<string, unknown>, msg: string) => void;
  };
  readonly onAudit?: (event: ProtectedApprovalAuditEvent) => void;
  readonly now?: () => number;
}

export interface ApproveProtectedPullRequestInput {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly expectedHeadSha: string;
  readonly actor: OwnerApprovalActor;
}

export interface ApproveProtectedPullRequestResult {
  readonly status: 'labeled' | 'skipped-no-protected-files';
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly protectedFiles: readonly string[];
  readonly commentUrl?: string | undefined;
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isProtectedApprovalPath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  if (PROTECTED_FILES.has(norm)) return true;
  if (PROTECTED_PREFIXES.some((prefix) => norm.startsWith(prefix))) return true;
  if (
    (norm.startsWith('eval/suites/') || norm.startsWith('eval/harness/')) &&
    !norm.endsWith('.md') &&
    !EVAL_TEST_FILE_RE.test(norm)
  ) {
    return true;
  }
  return false;
}

export function filterProtectedApprovalPaths(files: readonly string[]): string[] {
  return files.filter(isProtectedApprovalPath);
}

export function parseGithubPullUrl(
  url: string | null | undefined,
): { owner: string; repo: string; prNumber: number } | null {
  if (typeof url !== 'string') return null;
  const match = GITHUB_PR_URL_RE.exec(url.trim());
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  const prNumber = Number.parseInt(match[3] ?? '', 10);
  if (!owner || !repo || !Number.isFinite(prNumber) || prNumber <= 0) return null;
  return { owner, repo, prNumber };
}

export function assertHumanOwnerApprovalActor(actor: OwnerApprovalActor): void {
  if (actor.kind !== 'human-owner' || actor.sentByAgent === true || actor.userId.trim() === '') {
    throw new HttpError(
      403,
      'Only an authenticated human owner may apply protected-file approval labels.',
      'forbidden-approval-caller',
    );
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

async function fetchJson(
  fetchImpl: FetchLike,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function removeApprovedLabelIfPresent(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<void> {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/labels/${encodeURIComponent(PROTECTED_APPROVAL_LABEL)}`;
  await fetchJson(fetchImpl, url, {
    method: 'DELETE',
    headers: githubHeaders(token),
  }).catch(() => {});
}

interface GithubPullSnapshot {
  readonly state: string;
  readonly headSha: string;
  readonly labels: readonly string[];
}

async function readPullSnapshot(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GithubPullSnapshot> {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`;
  const res = await fetchJson(fetchImpl, url, {
    method: 'GET',
    headers: githubHeaders(token),
  });
  if (res.status === 403) {
    throw new HttpError(
      403,
      `GitHub App lacks permission to read ${owner}/${repo}#${prNumber}.`,
      'github-app-missing-issues-write',
    );
  }
  if (res.status < 200 || res.status >= 300 || typeof res.data !== 'object' || res.data === null) {
    throw new HttpError(
      502,
      `Failed to read pull request ${owner}/${repo}#${prNumber} (HTTP ${res.status}).`,
      'github-pr-read-failed',
    );
  }
  const obj = res.data as {
    state?: unknown;
    head?: { sha?: unknown } | null;
    labels?: Array<{ name?: unknown }> | null;
  };
  const headSha = typeof obj.head?.sha === 'string' ? obj.head.sha : '';
  const state = typeof obj.state === 'string' ? obj.state : 'unknown';
  const labels = Array.isArray(obj.labels)
    ? obj.labels.map((l) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean)
    : [];
  return { state, headSha, labels };
}

async function readPullChangedFiles(
  fetchImpl: FetchLike,
  token: string,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<string[]> {
  const files: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/files?per_page=100&page=${page}`;
    const res = await fetchJson(fetchImpl, url, {
      method: 'GET',
      headers: githubHeaders(token),
    });
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
      throw new HttpError(
        502,
        `Failed to list changed files for ${owner}/${repo}#${prNumber} (HTTP ${res.status}).`,
        'github-pr-files-read-failed',
      );
    }
    for (const item of res.data) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { filename?: unknown }).filename === 'string'
      ) {
        files.push((item as { filename: string }).filename);
      }
    }
    if (res.data.length < 100) break;
  }
  return files;
}

function formatAuditComment(params: {
  actor: OwnerApprovalActor;
  headSha: string;
  protectedFiles: readonly string[];
  timestamp: string;
}): string {
  const channel = params.actor.channel ?? 'unknown';
  const actorLabel = params.actor.displayName
    ? `${params.actor.displayName} (\`${params.actor.userId}\`)`
    : `\`${params.actor.userId}\``;
  const fileLines = params.protectedFiles.map((file) => `- \`${file}\``).join('\n');
  return [
    `<!-- cairn-owner-approval headSha=${params.headSha} actor=${params.actor.userId} channel=${channel} -->`,
    `Owner-authorized \`${PROTECTED_APPROVAL_LABEL}\` label applied via Cairn GitHub App.`,
    '',
    `- **Owner**: ${actorLabel} via \`${channel}\``,
    `- **Approved commit**: \`${params.headSha}\``,
    `- **Timestamp**: ${params.timestamp}`,
    '- **Protected files**:',
    fileLines,
  ].join('\n');
}

export async function approveProtectedPullRequest(
  deps: ProtectedApprovalDeps,
  input: ApproveProtectedPullRequestInput,
): Promise<ApproveProtectedPullRequestResult> {
  const nowTs = new Date((deps.now ?? Date.now)()).toISOString();
  const emitAudit = (
    outcome: ProtectedApprovalAuditEvent['outcome'],
    protectedFiles: readonly string[],
    detail?: string,
  ) => {
    const event: ProtectedApprovalAuditEvent = {
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      headSha: input.expectedHeadSha,
      actorUserId: input.actor.userId,
      actorKind: input.actor.kind,
      channel: input.actor.channel ?? 'unknown',
      outcome,
      protectedFiles,
      ...(detail !== undefined ? { detail } : {}),
      timestamp: nowTs,
    };
    deps.onAudit?.(event);
    if (outcome === 'labeled' || outcome === 'skipped-no-protected-files') {
      deps.logger?.info?.({ event }, 'protected PR approval audit');
    } else {
      deps.logger?.warn?.({ event }, 'protected PR approval rejected or failed');
    }
  };

  try {
    assertHumanOwnerApprovalActor(input.actor);
  } catch (error) {
    emitAudit('rejected-caller', [], error instanceof Error ? error.message : String(error));
    throw error;
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const appToken = deps.getAppToken
    ? await deps.getAppToken({ owner: input.owner, repo: input.repo })
    : await githubAppOnlyToken(
        { githubAppTokenSocket: deps.githubAppTokenSocket, fetchImpl },
        { owner: input.owner, repo: input.repo },
        { force: false, minimumValidityMs: 60_000, policy: 'server-write' },
      );

  if (appToken === null) {
    const message = `GitHub App installation token unavailable for ${input.owner}/${input.repo}; cannot apply "${PROTECTED_APPROVAL_LABEL}" label.`;
    emitAudit('app-unavailable', [], message);
    throw new HttpError(503, message, 'github-app-unavailable');
  }

  const before = await readPullSnapshot(
    fetchImpl,
    appToken,
    input.owner,
    input.repo,
    input.prNumber,
  );
  if (before.state !== 'open') {
    const message = `Pull request ${input.owner}/${input.repo}#${input.prNumber} is ${before.state}, not open.`;
    emitAudit('pr-not-open', [], message);
    throw new HttpError(409, message, 'pr-not-open');
  }
  if (before.headSha !== input.expectedHeadSha) {
    if (before.labels.includes(PROTECTED_APPROVAL_LABEL)) {
      await removeApprovedLabelIfPresent(
        fetchImpl,
        appToken,
        input.owner,
        input.repo,
        input.prNumber,
      );
    }
    const message = `Pull request ${input.owner}/${input.repo}#${input.prNumber} head moved from ${input.expectedHeadSha} to ${before.headSha}; fresh owner approval is required.`;
    emitAudit('head-sha-mismatch', [], message);
    throw new HttpError(409, message, 'head-sha-mismatch');
  }

  const changedFiles = await readPullChangedFiles(
    fetchImpl,
    appToken,
    input.owner,
    input.repo,
    input.prNumber,
  );
  const protectedFiles = filterProtectedApprovalPaths(changedFiles);
  if (protectedFiles.length === 0) {
    emitAudit('skipped-no-protected-files', []);
    return {
      status: 'skipped-no-protected-files',
      owner: input.owner,
      repo: input.repo,
      prNumber: input.prNumber,
      headSha: input.expectedHeadSha,
      protectedFiles: [],
    };
  }

  const labelUrl = `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/${input.prNumber}/labels`;
  const labelRes = await fetchJson(fetchImpl, labelUrl, {
    method: 'POST',
    headers: githubHeaders(appToken),
    body: JSON.stringify({ labels: [PROTECTED_APPROVAL_LABEL] }),
  });
  if (labelRes.status === 403 || labelRes.status === 404) {
    const message = `GitHub App lacks issues:write permission to apply the "${PROTECTED_APPROVAL_LABEL}" label on ${input.owner}/${input.repo}#${input.prNumber}. Grant Issues: Read & write on the GitHub App installation and retry.`;
    emitAudit('permission-denied', protectedFiles, message);
    const updatePermissionsUrl = githubAppUpdatePermissionsUrl(null, githubAppRegistration);
    throw new HttpError(403, message, 'github-app-missing-issues-write', {
      missingPermissions: ['issues:write'],
      ...(updatePermissionsUrl !== null ? { updatePermissionsUrl } : {}),
    });
  }
  if (labelRes.status < 200 || labelRes.status >= 300) {
    throw new HttpError(
      502,
      `Failed to apply "${PROTECTED_APPROVAL_LABEL}" label on ${input.owner}/${input.repo}#${input.prNumber} (HTTP ${labelRes.status}).`,
      'github-label-apply-failed',
    );
  }

  const after = await readPullSnapshot(
    fetchImpl,
    appToken,
    input.owner,
    input.repo,
    input.prNumber,
  );
  if (after.headSha !== input.expectedHeadSha) {
    await removeApprovedLabelIfPresent(
      fetchImpl,
      appToken,
      input.owner,
      input.repo,
      input.prNumber,
    );
    const message = `Pull request ${input.owner}/${input.repo}#${input.prNumber} head moved from ${input.expectedHeadSha} to ${after.headSha} during labeling; stale "${PROTECTED_APPROVAL_LABEL}" label removed.`;
    emitAudit('head-sha-moved-after-label', protectedFiles, message);
    throw new HttpError(409, message, 'head-sha-moved-after-label');
  }

  const commentUrl = `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/issues/${input.prNumber}/comments`;
  const commentRes = await fetchJson(fetchImpl, commentUrl, {
    method: 'POST',
    headers: githubHeaders(appToken),
    body: JSON.stringify({
      body: formatAuditComment({
        actor: input.actor,
        headSha: input.expectedHeadSha,
        protectedFiles,
        timestamp: nowTs,
      }),
    }),
  });
  if (commentRes.status === 403 || commentRes.status === 404) {
    await removeApprovedLabelIfPresent(
      fetchImpl,
      appToken,
      input.owner,
      input.repo,
      input.prNumber,
    );
    const message = `GitHub App lacks issues:write permission to post the approval audit comment on ${input.owner}/${input.repo}#${input.prNumber}; "${PROTECTED_APPROVAL_LABEL}" label rolled back.`;
    emitAudit('permission-denied', protectedFiles, message);
    const updatePermissionsUrl = githubAppUpdatePermissionsUrl(null, githubAppRegistration);
    throw new HttpError(403, message, 'github-app-missing-issues-write', {
      missingPermissions: ['issues:write'],
      ...(updatePermissionsUrl !== null ? { updatePermissionsUrl } : {}),
    });
  }
  const htmlUrl =
    typeof commentRes.data === 'object' &&
    commentRes.data !== null &&
    typeof (commentRes.data as { html_url?: unknown }).html_url === 'string'
      ? (commentRes.data as { html_url: string }).html_url
      : undefined;

  emitAudit('labeled', protectedFiles);
  return {
    status: 'labeled',
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    headSha: input.expectedHeadSha,
    protectedFiles,
    ...(htmlUrl !== undefined ? { commentUrl: htmlUrl } : {}),
  };
}

export async function maybeApproveProtectedSessionPullRequest(
  deps: ProtectedApprovalDeps & { readonly db: Db },
  input: {
    readonly sessionId: string;
    readonly expectedHeadSha: string;
    readonly actor: OwnerApprovalActor;
  },
): Promise<ApproveProtectedPullRequestResult | null> {
  const row = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  const prRef = parseGithubPullUrl(row?.ship?.prUrl);
  if (prRef === null) return null;
  return approveProtectedPullRequest(deps, {
    ...prRef,
    expectedHeadSha: input.expectedHeadSha,
    actor: input.actor,
  });
}
