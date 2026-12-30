import { existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { type GithubRepoRef, normalizedRepoRef } from '@cairn/shared';
import { runGit, systemGitOps } from '@cairn/shared/git';
import { eq } from 'drizzle-orm';
import { project } from '../../db/schema.js';
import { githubAppRegistration } from '../../integrations/github-app-registration.js';
import { refreshingGithubFetch } from '../../integrations/github-connection.js';
import { githubConnectionInstallUrl } from '../../integrations/github-connection-device.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import {
  githubCloneUrl,
  githubRepoOfProject,
  type ProjectRow,
  type RepoCtx,
  type RepoReadCtx,
  repoDirFor,
} from './git-repo-ref.js';

async function requireGithubRepoIdentity(dir: string, ref: GithubRepoRef): Promise<void> {
  const origin = await runGit(['config', '--local', '--get', 'remote.origin.url'], {
    cwd: dir,
    timeoutMs: 15000,
  });
  if (
    origin.code !== 0 ||
    normalizedRepoRef(origin.stdout.toString('utf8')).toLowerCase() !==
      normalizedRepoRef(githubCloneUrl(ref)).toLowerCase()
  ) {
    throw new HttpError(409, 'project repository identity mismatch');
  }
}

export function projectRowOf(ctx: RepoCtx, projectId: string): ProjectRow {
  const row = ctx.db.select().from(project).where(eq(project.id, projectId)).get();
  if (!row) throw notFound(`project ${projectId}`);
  return row;
}

async function githubRepoCacheDir(ctx: RepoCtx, row: ProjectRow): Promise<string | null> {
  if (ctx.workspacesDir === undefined) return null;
  const ref = githubRepoOfProject(row);
  if (ref === null) throw new HttpError(409, 'invalid GitHub repository binding');
  if (!/^[A-Za-z0-9_-]+$/.test(row.id))
    throw new HttpError(409, 'invalid project repository identity');
  const cache = join(ctx.workspacesDir, row.id, 'repo');
  if (!existsSync(cache)) return null;
  const expected = join(realpathSync(ctx.workspacesDir), row.id, 'repo');
  if (realpathSync(cache) !== expected)
    throw new HttpError(403, 'project repository cache escapes its root');
  await requireGithubRepoIdentity(cache, ref);
  return cache;
}

export function repoGithubTokenDeps(ctx: RepoReadCtx) {
  return {
    db: ctx.db,
    box: ctx.box,
    githubFetch: ctx.githubFetch,
    githubBaseFetch: ctx.githubBaseFetch,
    oauthClient: ctx.oauthClient,
    githubAppTokenSocket: ctx.githubAppTokenSocket,
  };
}

export function repoGithubFetch(ctx: RepoReadCtx, teamId: string): FetchLike {
  const base = ctx.githubBaseFetch ?? ctx.githubFetch ?? fetch;
  return ctx.box === undefined
    ? base
    : refreshingGithubFetch(repoGithubTokenDeps(ctx), base, teamId);
}

export function repoGithubInstallUrl(ctx: Pick<RepoReadCtx, 'githubApp'>): string | null {
  return githubConnectionInstallUrl(
    ctx.githubApp === undefined ? githubAppRegistration : ctx.githubApp,
  );
}

export async function resolveLocalReadSource(
  ctx: RepoReadCtx,
  row: ProjectRow,
): Promise<{ kind: 'git' | 'plain'; dir: string }> {
  if (row.localPath === null) {
    throw notFound(`local repo for project ${row.id}`);
  }
  const disclose = ctx.discloseLocalPath !== false;
  if (!existsSync(row.localPath)) {
    throw new HttpError(
      404,
      disclose ? `local repo path not found: ${row.localPath}` : 'local repo path not found',
      'not_found',
    );
  }
  if (!statSync(row.localPath).isDirectory()) {
    throw new HttpError(
      404,
      disclose
        ? `local repo path is not a directory: ${row.localPath}`
        : 'local repo path is not a directory',
      'not_directory',
    );
  }
  if (await systemGitOps.isGitRepo(row.localPath)) {
    return { kind: 'git', dir: row.localPath };
  }
  return { kind: 'plain', dir: row.localPath };
}

export async function requireRepoReadDir(ctx: RepoReadCtx, projectId: string): Promise<string> {
  const row = projectRowOf(ctx, projectId);
  if (row.repoKind === 'hosted' && row.repoName !== null) {
    return repoDirFor(ctx.reposDir, row.teamId, row.repoName);
  }
  if (row.repoKind === 'github') {
    const cache = await githubRepoCacheDir(ctx, row);
    if (cache !== null) return cache;
    throw new HttpError(404, 'github repository cache unavailable on this server');
  }
  if (row.repoKind === 'local') {
    const source = await resolveLocalReadSource(ctx, row);
    if (source.kind === 'plain') {
      const disclose = ctx.discloseLocalPath !== false;
      throw new HttpError(
        404,
        disclose
          ? `local repo path is not a git repository: ${source.dir}`
          : 'local repo path is not a git repository',
        'not_git',
      );
    }
    return source.dir;
  }
  throw notFound(`repository binding for project ${projectId}`);
}
