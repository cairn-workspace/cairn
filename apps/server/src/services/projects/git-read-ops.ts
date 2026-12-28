import type { ProjectBranchesResponse, ProjectFilesResponse } from '@cairn/shared';
import { lsFilesRecursive, systemGitOps } from '@cairn/shared/git';
import { eq } from 'drizzle-orm';
import { project } from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import { githubBranches } from '../../lib/github-branches.js';
import { listGithubProjectFiles } from '../../lib/github-repo-files.js';
import { githubReadTokenAccess } from '../integrations/github-autonomous-token.js';

import {
  githubReadDirs,
  githubRepoReader,
  listPlainFolderFiles,
  projectRowOf,
  repoGithubFetch,
  repoGithubInstallUrl,
  repoGithubTokenDeps,
  requireRepoReadDir,
  resolveCommitOr404,
  resolveLocalReadSource,
  resolveReadCommit,
} from './git-read-source.js';
import { githubRepoOfProject, type RepoReadCtx } from './git-repo-ref.js';

const PROJECT_FILES_DEFAULT_LIMIT = 2000;
const PROJECT_FILES_MAX_LIMIT = 5000;

function filesLimit(limitParam: string | undefined): number {
  const parsed = limitParam === undefined || limitParam === '' ? NaN : Number(limitParam);
  return Number.isInteger(parsed)
    ? Math.min(Math.max(parsed, 1), PROJECT_FILES_MAX_LIMIT)
    : PROJECT_FILES_DEFAULT_LIMIT;
}

export async function readFiles(
  ctx: RepoReadCtx,
  projectId: string,
  refParam?: string,
  limitParam?: string,
): Promise<ProjectFilesResponse> {
  const row = projectRowOf(ctx, projectId);
  const ref = refParam ?? 'HEAD';
  const limit = filesLimit(limitParam);
  if (row.repoKind === 'github') {
    for await (const source of githubReadDirs(ctx, row)) {
      const commit = await resolveReadCommit(ctx, projectId, source, ref);
      if (commit === null) {
        if (source.kind === 'checkout') continue;
        throw notFound(`ref ${ref}`);
      }
      const all = await lsFilesRecursive(source.dir, commit);
      const files = all.slice(0, limit).map((e) => ({ path: e.path, type: e.type, size: e.size }));
      return { ref, commit, truncated: all.length > files.length, files };
    }
    return listGithubProjectFiles(await githubRepoReader(ctx, row), refParam, limit);
  }
  if (row.repoKind === 'local') {
    const local = await resolveLocalReadSource(ctx, row);
    if (local.kind === 'plain') {
      const listed = listPlainFolderFiles(local.dir, limit);
      return { ref, commit: 'workspace', truncated: listed.truncated, files: listed.files };
    }
  }
  const dir = await requireRepoReadDir(ctx, projectId);
  const commit = await resolveCommitOr404(ctx, projectId, { dir, kind: 'dir' }, ref);
  const all = await lsFilesRecursive(dir, commit);
  const files = all.slice(0, limit).map((e) => ({ path: e.path, type: e.type, size: e.size }));
  return { ref, commit, truncated: all.length > files.length, files };
}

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
