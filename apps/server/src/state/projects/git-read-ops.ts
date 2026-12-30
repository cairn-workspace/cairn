import type { ProjectBranchesResponse } from '@cairn/shared';
import { systemGitOps } from '@cairn/shared/git';
import { eq } from 'drizzle-orm';
import { project } from '../../db/schema.js';
import { githubReadTokenAccess } from '../../integrations/github-autonomous-token.js';
import { githubBranches } from '../../lib/github-branches.js';
import {
  repoGithubFetch,
  repoGithubInstallUrl,
  repoGithubTokenDeps,
  requireRepoReadDir,
  resolveLocalReadSource,
} from './git-read-source.js';
import { githubRepoOfProject, type RepoReadCtx } from './git-repo-ref.js';

export async function readBranches(
  ctx: RepoReadCtx,
  projectId: string,
): Promise<ProjectBranchesResponse> {
  const row = ctx.db.select().from(project).where(eq(project.id, projectId)).get();
  const ref = githubRepoOfProject(row);
  if (row && ref) {
    const access = await githubReadTokenAccess(repoGithubTokenDeps(ctx), row.teamId, ref);
    return githubBranches(repoGithubFetch(ctx, row.teamId), access.token, ref, {
      tokenReason: access.reason,
      installUrl: repoGithubInstallUrl(ctx),
    });
  }
  if (row?.repoKind === 'local') {
    const local = await resolveLocalReadSource(ctx, row);
    if (local.kind === 'plain') return { defaultBranch: null, branches: [] };
    return systemGitOps.listBranches(local.dir);
  }
  const dir = await requireRepoReadDir(ctx, projectId);
  return systemGitOps.listBranches(dir);
}
