import {
  type GithubRepoRef,
  type MachineOarGitCredential,
  type OarWorkerAdditionalWorkspace,
  type OarWorkerWorkspace,
  parseGithubRepoInput,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { issueStepGitCredential } from '../../accounts/providers/credentials.js';
import type { Db } from '../../db/client.js';
import { project, todo } from '../../db/schema.js';
import { autonomousToken } from '../../integrations/github-autonomous-token.js';
import { githubAppTokenExpiry, isAppToken, tokenValue } from '../../lib/github-token.js';
import {
  githubCloneUrl,
  githubRepoOfProject,
  hostedCloneUrl,
  readLocalCheckoutOriginUrl,
} from '../../state/projects/git.js';
import type { AppContext } from '../../system/context.js';

export const GITHUB_ACCESS_TOKEN_USERNAME = 'x-access-token';
const FORCE_GITHUB_REFRESH_COOLDOWN_MS = 30_000;
const lastForceRefreshByDb = new WeakMap<Db, Map<string, number>>();

function admitForceGithubRefresh(db: Db, teamId: string): boolean {
  let byTeam = lastForceRefreshByDb.get(db);
  if (byTeam === undefined) {
    byTeam = new Map<string, number>();
    lastForceRefreshByDb.set(db, byTeam);
  }
  const now = Date.now();
  for (const [id, at] of byTeam) {
    if (now - at >= FORCE_GITHUB_REFRESH_COOLDOWN_MS) byTeam.delete(id);
  }
  const previous = byTeam.get(teamId);
  if (previous !== undefined && now - previous < FORCE_GITHUB_REFRESH_COOLDOWN_MS) {
    return false;
  }
  byTeam.set(teamId, now);
  return true;
}

function linkedTodoProjectId(db: Db, teamId: string, sessionId: string): string | null {
  const row = db
    .select({ projectId: todo.projectId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, teamId)))
    .get();
  return row?.projectId ?? null;
}

export type OarGitCredentialContext = Pick<
  AppContext,
  | 'db'
  | 'secretBox'
  | 'githubAppTokenSocket'
  | 'githubAppIdentity'
  | 'githubFetch'
  | 'githubBaseFetch'
  | 'oauthClient'
> & {
  logger?: AppContext['logger'];
};

export async function resolveOarSessionGitCredential(
  ctx: OarGitCredentialContext,
  input: {
    teamId: string;
    sessionId: string;
    runEpoch: number;
    sessionProjectId: string | null;
    metadataProjectId?: string | null | undefined;
    metadataWorkspace?: OarWorkerWorkspace | null | undefined;
    origin: string;
    forceGitRefresh?: boolean | undefined;
  },
): Promise<MachineOarGitCredential | undefined> {
  const projectId =
    input.sessionProjectId ??
    input.metadataProjectId ??
    linkedTodoProjectId(ctx.db, input.teamId, input.sessionId);
  if (projectId === null) return undefined;
  const projectRow = ctx.db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, input.teamId)))
    .get();
  if (projectRow === undefined) return undefined;
  if (projectRow.repoKind === 'hosted' && projectRow.repoName !== null) {
    const hostedCred = issueStepGitCredential(
      { db: ctx.db, box: ctx.secretBox },
      {
        teamId: input.teamId,
        stepId: input.sessionId,
        claimedAt: input.runEpoch,
        runEpoch: input.runEpoch,
      },
    );
    return {
      username: hostedCred.username,
      password: hostedCred.password,
      url: hostedCloneUrl(input.origin, input.teamId, projectRow.repoName),
      kind: 'unattributed',
    };
  }
  const ref =
    githubRepoOfProject(projectRow) ??
    (input.metadataWorkspace?.repoKind === 'github'
      ? parseGithubRepoInput(input.metadataWorkspace.cloneUrl)
      : null) ??
    (projectRow.repoKind === 'local' && projectRow.localPath !== null
      ? parseGithubRepoInput(readLocalCheckoutOriginUrl(projectRow.localPath) ?? '')
      : null);
  if (ref === null) return undefined;
  return mintGithubCredential(ctx, {
    teamId: input.teamId,
    sessionId: input.sessionId,
    ref,
    forceGitRefresh: input.forceGitRefresh,
  });
}

async function mintGithubCredential(
  ctx: OarGitCredentialContext,
  input: {
    teamId: string;
    sessionId: string;
    ref: GithubRepoRef;
    forceGitRefresh?: boolean | undefined;
  },
): Promise<MachineOarGitCredential | undefined> {
  const { ref } = input;
  const forceUserRefresh =
    input.forceGitRefresh === true && admitForceGithubRefresh(ctx.db, input.teamId);
  const githubToken = await autonomousToken(
    {
      db: ctx.db,
      box: ctx.secretBox,
      githubAppTokenSocket: ctx.githubAppTokenSocket,
      githubAppIdentity: ctx.githubAppIdentity,
      githubFetch: ctx.githubFetch,
      githubBaseFetch: ctx.githubBaseFetch,
      oauthClient: ctx.oauthClient,
    },
    input.teamId,
    ref,
    input.forceGitRefresh === true,
    50 * 60_000,
    { forceUserRefresh },
  );
  if (githubToken === null) return undefined;
  const appToken = isAppToken(githubToken);
  if (!appToken) {
    ctx.logger?.warn(
      {
        event: 'oar_git_credential_unattributed_fallback',
        sessionId: input.sessionId,
        teamId: input.teamId,
        repo: `${ref.owner}/${ref.repo}`,
        appSlug: ctx.githubAppIdentity?.name ?? null,
      },
      'OAR git credential fell back to unattributed user token; pushes fail with 403 if the GitHub App is not installed on the target org/repo',
    );
  }
  const expiresAt = appToken ? githubAppTokenExpiry(githubToken) : undefined;
  return {
    username: GITHUB_ACCESS_TOKEN_USERNAME,
    password: tokenValue(githubToken),
    url: githubCloneUrl(ref),
    kind: appToken ? 'app' : 'unattributed',
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export async function resolveOarAdditionalGitCredentials(
  ctx: OarGitCredentialContext,
  input: {
    teamId: string;
    sessionId: string;
    additionalWorkspaces?: readonly OarWorkerAdditionalWorkspace[] | undefined;
    forceGitRefresh?: boolean | undefined;
  },
): Promise<MachineOarGitCredential[]> {
  const extras = input.additionalWorkspaces ?? [];
  if (extras.length === 0) return [];
  const results: MachineOarGitCredential[] = [];
  for (const extra of extras) {
    const ref =
      extra.repoKind === 'github'
        ? parseGithubRepoInput(extra.cloneUrl)
        : parseGithubRepoInput(readLocalCheckoutOriginUrl(extra.localPath) ?? '');
    if (ref === null) continue;
    const cred = await mintGithubCredential(ctx, {
      teamId: input.teamId,
      sessionId: input.sessionId,
      ref,
      forceGitRefresh: input.forceGitRefresh,
    });
    if (cred !== undefined) results.push(cred);
  }
  return results;
}
