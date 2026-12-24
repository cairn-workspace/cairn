import type {
  DocumentDiffFile,
  ProjectBranchesResponse,
  ProjectFileResponse,
  ProjectFilesResponse,
} from '@cairn/shared';
import {
  isSafeRepoPath,
  looksBinary,
  lsFilesRecursive,
  runGit,
  systemGitOps,
} from '@cairn/shared/git';
import { parsePatch } from 'diff';
import { eq } from 'drizzle-orm';
import { project } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { githubBranches } from '../../lib/github-branches.js';
import { listGithubProjectFiles, readGithubProjectFile } from '../../lib/github-repo-files.js';
import { githubReadTokenAccess } from '../integrations/github-autonomous-token.js';

import {
  githubReadDirs,
  githubRepoReader,
  listPlainFolderFiles,
  projectRowOf,
  readPlainFolderFile,
  remoteDefaultRef,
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

async function readCommittedFile(
  dir: string,
  commit: string,
  path: string,
  ref: string,
  options: { maxBytes?: number },
): Promise<ProjectFileResponse> {
  if (options.maxBytes !== undefined) {
    const sizeResult = await runGit(['cat-file', '-s', `${commit}:${path}`], {
      cwd: dir,
      timeoutMs: 15000,
    });
    if (sizeResult.code !== 0) throw notFound(`file ${path} at ref ${ref}`);
    const size = Number(sizeResult.stdout.toString('utf8').trim());
    if (!Number.isSafeInteger(size) || size < 0)
      throw new HttpError(409, 'invalid repository blob size');
    if (size > options.maxBytes)
      throw new HttpError(
        413,
        `repository document too large: ${size} bytes exceeds limit ${options.maxBytes}`,
      );
  }
  const file = await systemGitOps.readFileAt(dir, commit, path);
  if (file === null) throw notFound(`file ${path} at ref ${ref}`);
  const binary = looksBinary(file.content);
  return {
    ref,
    commit,
    path,
    size: file.size,
    encoding: binary ? 'base64' : 'utf-8',
    content: binary
      ? Buffer.from(file.content).toString('base64')
      : new TextDecoder().decode(file.content),
  };
}

export async function readFile(
  ctx: RepoReadCtx,
  projectId: string,
  path: string,
  refParam?: string,
  options: { defaultBranch?: boolean; maxBytes?: number } = {},
): Promise<ProjectFileResponse> {
  if (!isSafeRepoPath(path)) throw new HttpError(400, `invalid query path: ${path}`);
  const row = projectRowOf(ctx, projectId);
  if (row.repoKind === 'github') {
    for await (const source of githubReadDirs(ctx, row)) {
      let ref = refParam ?? 'HEAD';
      if (refParam === undefined) {
        if (row.baseBranch != null) {
          ref = `refs/remotes/origin/${row.baseBranch}`;
        } else if (source.kind === 'cache') {
          ref = await remoteDefaultRef(
            source.dir,
            'project repository cache default branch is missing; re-prepare the project to refresh it or configure baseBranch',
          );
        }
      }
      const commit = await resolveReadCommit(ctx, projectId, source, ref);
      if (commit === null) {
        if (source.kind === 'checkout') continue;
        throw notFound(`ref ${ref}`);
      }
      return readCommittedFile(source.dir, commit, path, ref, options);
    }
    return readGithubProjectFile(
      await githubRepoReader(ctx, row),
      path,
      refParam ?? row.baseBranch ?? undefined,
      options,
    );
  }
  if (row.repoKind === 'local') {
    const local = await resolveLocalReadSource(ctx, row);
    if (local.kind === 'plain') {
      return readPlainFolderFile(local.dir, path, refParam ?? 'HEAD', options);
    }
  }
  const dir = await requireRepoReadDir(ctx, projectId);
  let ref = refParam ?? 'HEAD';
  if (refParam === undefined && options.defaultBranch === true) {
    if (row.baseBranch != null) {
      ref = `refs/heads/${row.baseBranch}`;
    } else if (row.repoKind !== 'hosted') {
      ref = await remoteDefaultRef(
        dir,
        'repository default branch is unknown; configure baseBranch or supply ref',
      );
    }
  }
  const commit = await resolveCommitOr404(ctx, projectId, { dir, kind: 'dir' }, ref);
  return readCommittedFile(dir, commit, path, ref, options);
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

export function parseUnifiedDiff(text: string): DocumentDiffFile[] {
  return parsePatch(text).flatMap((patch) => {
    const name = patch.newFileName === '/dev/null' ? patch.oldFileName : patch.newFileName;
    if (name === undefined || name === '/dev/null' || patch.hunks.length === 0) return [];
    const hunks = patch.hunks.map((hunk) => ({
      header: `@@ -${hunk.oldStart - (hunk.oldLines === 0 ? 1 : 0)}${hunk.oldLines === 1 ? '' : `,${hunk.oldLines}`} +${hunk.newStart - (hunk.newLines === 0 ? 1 : 0)}${hunk.newLines === 1 ? '' : `,${hunk.newLines}`} @@`,
      lines: hunk.lines.filter((line) => !line.startsWith('\\')),
    }));
    const lines = hunks.flatMap((hunk) => hunk.lines);
    return [
      {
        path: name.replace(/^[ab]\//, ''),
        additions: lines.filter((line) => line.startsWith('+')).length,
        deletions: lines.filter((line) => line.startsWith('-')).length,
        hunks,
      },
    ];
  });
}
