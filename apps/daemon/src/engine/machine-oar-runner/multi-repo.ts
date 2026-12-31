import { createHash } from 'node:crypto';
import type {
  BoundGitCredentials,
  CommitIdentity,
  GitReceipt,
  OarPreparingStep,
  OarWorkerAdditionalWorkspace,
  OarWorkerShipSpec,
  OarWorkerWorkspace,
  SecondaryGitReceipt,
} from '@cairn/shared';
import { parseGithubRepoInput, projectRepositoryLabel } from '@cairn/shared';
import type { OarSessionGitCredential } from '../../workspace/git-credential.js';
import type { ActiveWorkspaceShipContext } from '../../workspace/git-receipt/index.js';
import { listRemoteHeadRefs, workspaceGitReceipt } from '../../workspace/git-receipt/index.js';
import type { WorkspaceManager } from '../../workspace/index.js';

export type RepoLandingTarget = {
  readonly repoLabel: string;
  readonly repoKey?: string | undefined;
  readonly cwd: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly projectId: string;
  readonly localPath?: string | undefined;
  readonly landingMode: 'branch' | 'main';
  readonly prompt: string;
  readonly taskTitle?: string | undefined;
  readonly commitIdentity: CommitIdentity | undefined;
  readonly credentials?: BoundGitCredentials | null | undefined;
};

export function primaryRepoLabel(workspace: OarWorkerWorkspace): string {
  if (workspace.repoKind === 'local') {
    return projectRepositoryLabel({
      repoKind: 'local',
      localPath: workspace.localPath,
    });
  }
  const ref = parseGithubRepoInput(workspace.cloneUrl);
  return ref ? `${ref.owner}/${ref.repo}` : workspace.cloneUrl;
}

export function buildPrimaryLandingTarget(
  workspace: OarWorkerWorkspace,
  cwd: string,
  branch: string,
  baseBranch: string,
  prompt: string,
  taskTitle: string | undefined,
  commitIdentity: CommitIdentity | undefined,
): RepoLandingTarget {
  const isLocal = workspace.repoKind === 'local';
  return {
    repoLabel: primaryRepoLabel(workspace),
    cwd,
    branch,
    baseBranch,
    projectId: workspace.projectId,
    ...(isLocal ? { localPath: workspace.localPath } : {}),
    landingMode: isLocal ? (workspace.landingMode ?? 'branch') : 'branch',
    prompt,
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    commitIdentity,
  };
}

export function secondaryRepoCacheId(projectId: string, repoKey: string): string {
  const hash = createHash('sha256').update(repoKey).digest('hex').slice(0, 10);
  return `${projectId}__repo_${hash}`;
}

export function secondaryWorktreeName(sessionId: string, slug: string): string {
  return `${sessionId}--repos--${slug}`;
}

function matchAdditionalCredential(
  credentials: readonly BoundGitCredentials[],
  workspace: OarWorkerAdditionalWorkspace,
): BoundGitCredentials | null {
  if (credentials.length === 0) return null;
  if (workspace.repoKind === 'github') {
    const targetRef = parseGithubRepoInput(workspace.cloneUrl);
    if (targetRef !== null) {
      const targetSlug = `${targetRef.owner}/${targetRef.repo}`.toLowerCase();
      const matched = credentials.find((cred) => {
        const credRef = parseGithubRepoInput(cred.url);
        return credRef !== null && `${credRef.owner}/${credRef.repo}`.toLowerCase() === targetSlug;
      });
      if (matched !== undefined) return matched;
    }
  }
  return null;
}

export async function prepareAdditionalWorkspaces(input: {
  workspaces: WorkspaceManager;
  workspacesRoot: string;
  sessionId: string;
  primaryBranch: string;
  extras: readonly OarWorkerAdditionalWorkspace[];
  prompt: string;
  taskTitle?: string | undefined;
  commitIdentity: CommitIdentity | undefined;
  additionalGitCreds: readonly BoundGitCredentials[];
  onPreparingStep: (step: OarPreparingStep) => void;
  signal?: AbortSignal;
}): Promise<{
  landings: RepoLandingTarget[];
  notes: string[];
}> {
  const landings: RepoLandingTarget[] = [];
  const notes: string[] = [];
  const freshlyCreatedDirs: string[] = [];
  try {
    for (const extra of input.extras) {
      if (input.signal?.aborted) {
        const reason = input.signal.reason;
        throw reason instanceof Error
          ? Object.assign(new Error(reason.message, { cause: reason }), { name: 'AbortError' })
          : Object.assign(new Error('additional workspace preparation aborted'), {
              name: 'AbortError',
            });
      }
      const isLocal = extra.repoKind === 'local';
      const branch = extra.branch ?? `${input.primaryBranch}-${extra.slug}`;
      const credentials = isLocal
        ? null
        : matchAdditionalCredential(input.additionalGitCreds, extra);
      const cacheProjectId = secondaryRepoCacheId(extra.projectId, extra.repoKey);
      const convName = secondaryWorktreeName(input.sessionId, extra.slug);
      const prepared = await input.workspaces.prepare({
        projectId: cacheProjectId,
        conversationId: convName,
        cloneUrl: isLocal ? extra.localPath : extra.cloneUrl,
        repoKind: extra.repoKind,
        workspacesRoot: input.workspacesRoot,
        credentials,
        ...(isLocal ? {} : { machineCredentialFallback: credentials === null }),
        baseBranch: extra.baseBranch ?? null,
        branch,
        onPreparingStep: input.onPreparingStep,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (!prepared.reused) freshlyCreatedDirs.push(prepared.cwd);
      const repoLabel =
        extra.repoKind === 'local'
          ? extra.localPath
          : (() => {
              const ref = parseGithubRepoInput(extra.cloneUrl);
              return ref ? `${ref.owner}/${ref.repo}` : extra.cloneUrl;
            })();
      landings.push({
        repoLabel,
        repoKey: extra.repoKey,
        cwd: prepared.cwd,
        branch: prepared.branch,
        baseBranch: prepared.defaultBranch,
        projectId: cacheProjectId,
        ...(isLocal ? { localPath: extra.localPath } : {}),
        landingMode: isLocal ? (extra.landingMode ?? 'branch') : 'branch',
        prompt: input.prompt,
        ...(input.taskTitle !== undefined ? { taskTitle: input.taskTitle } : {}),
        commitIdentity: input.commitIdentity,
        credentials,
      });
      notes.push(`- ${repoLabel}: ${prepared.cwd} (branch ${prepared.branch})`);
    }
    return { landings, notes };
  } catch (error) {
    if (input.signal?.aborted) {
      for (const dir of freshlyCreatedDirs) {
        await input.workspaces.removeStale(dir).catch(() => {});
      }
    }
    throw error;
  }
}

export async function buildCombinedGitReceipt(input: {
  primary: RepoLandingTarget;
  extras: readonly RepoLandingTarget[];
  sessionId: string;
  workspaces: WorkspaceManager;
  activeCred: Pick<OarSessionGitCredential, 'current' | 'refresh' | 'refreshIfNeeded'> | null;
  activeShip: ActiveWorkspaceShipContext | undefined;
}): Promise<GitReceipt> {
  const activeCred = input.activeCred;
  if (activeCred !== null) {
    await activeCred.refreshIfNeeded().catch(() => activeCred.current());
  }
  const primaryReceipt = await workspaceGitReceipt({
    cwd: input.primary.cwd,
    branch: input.primary.branch,
    baseBranch: input.primary.baseBranch,
    projectId: input.primary.projectId,
    ...(input.primary.localPath !== undefined ? { localPath: input.primary.localPath } : {}),
    landingMode: input.primary.landingMode,
    sessionId: input.sessionId,
    prompt: input.primary.prompt,
    ...(input.primary.taskTitle !== undefined ? { taskTitle: input.primary.taskTitle } : {}),
    commitIdentity: input.primary.commitIdentity,
    workspaces: input.workspaces,
    ...(activeCred !== null
      ? {
          credentials: activeCred.current(),
          refreshCredentials: () => activeCred.refresh(),
        }
      : {}),
    ...(input.activeShip !== undefined ? { ship: input.activeShip } : {}),
  });
  if (input.extras.length === 0) {
    return primaryReceipt;
  }
  const additionalReceipts: SecondaryGitReceipt[] = [];
  for (const extra of input.extras) {
    const extraTarget = input.activeShip?.spec.additionalTargets?.find(
      (t) => t.repoKey === extra.repoKey,
    );
    let extraShip: ActiveWorkspaceShipContext | undefined;
    if (input.activeShip !== undefined && extraTarget !== undefined) {
      const beforeRefs = await listRemoteHeadRefs(extra.cwd, extra.credentials ?? null).catch(
        () => new Map<string, string>(),
      );
      const spec: OarWorkerShipSpec = {
        shipId: input.activeShip.spec.shipId,
        targetBranch: extraTarget.targetBranch,
        customInstruction: input.activeShip.spec.customInstruction,
      };
      extraShip = { spec, beforeRefs, startedAt: input.activeShip.startedAt };
    }
    const receipt = await workspaceGitReceipt({
      cwd: extra.cwd,
      branch: extra.branch,
      baseBranch: extra.baseBranch,
      projectId: extra.projectId,
      ...(extra.localPath !== undefined ? { localPath: extra.localPath } : {}),
      landingMode: extra.landingMode,
      sessionId: `${input.sessionId}-${extra.repoKey ?? extra.branch}`,
      prompt: extra.prompt,
      ...(extra.taskTitle !== undefined ? { taskTitle: extra.taskTitle } : {}),
      commitIdentity: extra.commitIdentity,
      workspaces: input.workspaces,
      ...(extra.credentials !== undefined && extra.credentials !== null
        ? { credentials: extra.credentials }
        : {}),
      ...(extraShip !== undefined ? { ship: extraShip } : {}),
    });
    additionalReceipts.push({
      repo: extra.repoLabel,
      branch: receipt.branch,
      headSha: receipt.headSha,
      ahead: receipt.ahead,
      files: receipt.files,
      ...(receipt.omittedFiles !== undefined ? { omittedFiles: receipt.omittedFiles } : {}),
      pushed: receipt.pushed,
      reason: receipt.reason,
      ...(receipt.detail !== undefined ? { detail: receipt.detail } : {}),
      ...(receipt.ship !== undefined ? { ship: receipt.ship } : {}),
    });
  }
  return {
    ...primaryReceipt,
    repo: input.primary.repoLabel,
    additionalReceipts,
  };
}
