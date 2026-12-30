import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import {
  GITHUB_PUSH_MAX_REPOS,
  type GithubRepoRef,
  gitHostedRepoPath,
  type ProjectRecord,
  type ProjectRepository,
  parseGithubRepoRef,
  projectMergeConfigSchema,
  type SecretBox,
} from '@cairn/shared';
import { sanitizeGitEnv } from '@cairn/shared/git';
import { protectedFolderReason } from '@cairn/shared/plain-folder-path';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import {
  assertSourceOutsideCairnDirs,
  type CairnSourceRoots,
  requireRealpath,
} from '../../lib/local-source.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';

export type ProjectRow = typeof project.$inferSelect;

export interface RepoCtx {
  db: Db;
  reposDir: string;
  workspacesDir?: string | undefined;
}

export interface RepoReadCtx extends RepoCtx {
  box?: SecretBox | undefined;
  githubFetch?: FetchLike | undefined;
  githubBaseFetch?: FetchLike | undefined;
  oauthClient?: OAuthClientConfig | null | undefined;
  githubAppTokenSocket?: string | null | undefined;
  githubApp?: Readonly<{ clientId: string; slug: string }> | null | undefined;
  discloseLocalPath?: boolean;
}

export function repoDirFor(reposDir: string, teamId: string, repoName: string): string {
  return join(reposDir, teamId, `${repoName}.git`);
}

export function removeHostedRepoDir(reposDir: string, teamId: string, repoName: string): void {
  rmSync(repoDirFor(reposDir, teamId, repoName), { recursive: true, force: true });
}

export function projectOfTodo(
  db: Db,
  todoRow: { projectId: string | null | undefined; teamId: string },
): ProjectRow | undefined {
  if (todoRow.projectId == null) return undefined;
  return db
    .select()
    .from(project)
    .where(and(eq(project.id, todoRow.projectId), eq(project.teamId, todoRow.teamId)))
    .get();
}

export function hostedCloneUrl(origin: string, teamId: string, repoName: string): string {
  return `${origin}/git${gitHostedRepoPath(teamId, repoName)}`;
}

export function projectRepoRef(
  row: ProjectRow | undefined,
  origin: string,
): {
  kind: 'hosted' | 'github' | 'local';
  cloneUrl: string;
  baseBranch?: string;
} | null {
  const base = row?.baseBranch != null ? { baseBranch: row.baseBranch } : {};
  if (row?.repoKind === 'hosted' && row.repoName !== null) {
    return { kind: 'hosted', cloneUrl: hostedCloneUrl(origin, row.teamId, row.repoName), ...base };
  }
  const githubRef = githubRepoOfProject(row);
  if (githubRef !== null) {
    return {
      kind: 'github',
      ...base,
      cloneUrl: githubCloneUrl(githubRef),
    };
  }
  if (row?.repoKind === 'local' && row.localPath !== null) {
    return { kind: 'local', cloneUrl: row.localPath, ...base };
  }
  return null;
}

export function githubRepoOfProject(
  row: Pick<ProjectRow, 'repoKind' | 'githubRepo'> | undefined,
): GithubRepoRef | null {
  if (row?.repoKind !== 'github' || row.githubRepo === null) return null;
  return parseGithubRepoRef(row.githubRepo);
}

export function githubCloneUrl(ref: GithubRepoRef): string {
  return `https://github.com/${ref.owner}/${ref.repo}.git`;
}

export function repositoriesOfProjectRow(
  row: Pick<
    ProjectRow,
    'repoKind' | 'githubRepo' | 'localPath' | 'localMachineId' | 'baseBranch' | 'repositories'
  >,
): ProjectRepository[] | undefined {
  if (row.repoKind === 'hosted') return undefined;
  if (row.repositories !== null && row.repositories !== undefined) {
    return row.repositories;
  }
  if (row.repoKind === 'github' && row.githubRepo !== null && row.githubRepo.trim() !== '') {
    return [
      {
        repoKind: 'github',
        githubRepo: row.githubRepo,
        baseBranch: row.baseBranch,
      },
    ];
  }
  if (row.repoKind === 'local' && row.localPath !== null && row.localPath.trim() !== '') {
    return [
      {
        repoKind: 'local',
        localPath: row.localPath,
        localMachineId: row.localMachineId,
        baseBranch: row.baseBranch,
      },
    ];
  }
  return undefined;
}

export function activeTeamGithubRepos(db: Pick<Db, 'select'>, teamId: string): string[] {
  const rows = db
    .select({
      repoKind: project.repoKind,
      githubRepo: project.githubRepo,
      repositories: project.repositories,
    })
    .from(project)
    .where(and(eq(project.teamId, teamId), isNull(project.archivedAt)))
    .all();
  const deduped = new Map<string, string>();
  const addRef = (raw: string | null | undefined) => {
    if (raw == null) return;
    const ref = parseGithubRepoRef(raw);
    if (ref === null) return;
    const slug = `${ref.owner}/${ref.repo}`;
    const key = slug.toLowerCase();
    if (!deduped.has(key)) deduped.set(key, slug);
  };
  for (const row of rows) {
    if (row.repoKind === 'github') addRef(row.githubRepo);
    for (const repo of row.repositories ?? []) {
      if (repo.repoKind === 'github') addRef(repo.githubRepo);
    }
  }
  return [...deduped.values()].sort().slice(0, GITHUB_PUSH_MAX_REPOS);
}

export function expandHomePath(rawPath: string, homeDir: string = homedir()): string {
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/')) {
    const rest = rawPath.slice(2);
    return homeDir.endsWith(sep) ? `${homeDir}${rest}` : `${homeDir}${sep}${rest}`;
  }
  return rawPath;
}

export async function validateLocalRepoPath(
  rawPath: string | null | undefined,
  roots: CairnSourceRoots = {},
): Promise<string> {
  const raw = rawPath?.trim() ?? '';
  if (raw === '') {
    throw new HttpError(400, 'invalid body at localPath: required for kind "local"');
  }
  const expanded = expandHomePath(raw);
  if (!isAbsolute(expanded)) {
    throw new HttpError(
      400,
      `invalid body at localPath: expected absolute path, got "${raw}"`,
      'not_absolute',
    );
  }
  const protExpanded = protectedFolderReason(expanded);
  if (protExpanded !== null) {
    throw new HttpError(400, `invalid body at localPath: ${protExpanded}`, 'protected_folder');
  }
  let real: string;
  try {
    real = requireRealpath(expanded);
  } catch (error) {
    if (error instanceof HttpError) {
      throw new HttpError(400, `invalid body at localPath: ${error.message}`, error.reason);
    }
    throw error;
  }
  const protReal = protectedFolderReason(real);
  if (protReal !== null) {
    throw new HttpError(400, `invalid body at localPath: ${protReal}`, 'protected_folder');
  }
  if (!statSync(real).isDirectory()) {
    throw new HttpError(
      400,
      `invalid body at localPath: ${raw} is not a directory`,
      'not_directory',
    );
  }
  assertSourceOutsideCairnDirs(real, `invalid body at localPath: ${raw}`, roots);
  return real;
}

export function validateRemoteLocalRepoPath(rawPath: string | null | undefined): string {
  const raw = rawPath?.trim() ?? '';
  if (raw === '') {
    throw new HttpError(400, 'invalid body at localPath: required for kind "local"');
  }
  if (!isAbsolute(raw)) {
    throw new HttpError(
      400,
      `invalid body at localPath: expected absolute path, got "${raw}"`,
      'not_absolute',
    );
  }
  const prot = protectedFolderReason(raw);
  if (prot !== null) {
    throw new HttpError(400, `invalid body at localPath: ${prot}`, 'protected_folder');
  }
  return raw;
}

export function readLocalCheckoutOriginUrl(localPath: string): string | null {
  if (!existsSync(localPath)) return null;
  try {
    const url = execFileSync('git', ['config', '--local', '--get', 'remote.origin.url'], {
      cwd: localPath,
      env: sanitizeGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return url === '' ? null : url;
  } catch {
    return null;
  }
}

export function toProjectRecord(row: ProjectRow, origin: string | undefined): ProjectRecord {
  const githubRef = githubRepoOfProject(row);
  const repositories = repositoriesOfProjectRow(row);
  return {
    id: row.id,
    name: row.name,
    group: row.group,
    teamId: row.teamId,
    evidenceStore: row.evidenceStore,
    baseBranch: row.baseBranch,
    shipInstruction: row.shipInstruction ?? null,
    ...(repositories !== undefined ? { repositories } : {}),
    ...(row.icon !== null ? { icon: row.icon } : {}),
    ...(row.color !== null ? { color: row.color } : {}),
    archivedAt: row.archivedAt,
    ...(row.modelOverrides !== null ? { modelOverrides: row.modelOverrides } : {}),
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.instructions !== null ? { instructions: row.instructions } : {}),
    ...(row.maxConcurrent !== null ? { maxConcurrent: row.maxConcurrent } : {}),
    ...(row.repoKind !== null ? { repoKind: row.repoKind } : {}),
    ...(row.repoName !== null ? { repoName: row.repoName } : {}),
    ...(row.githubRepo !== null ? { githubRepo: row.githubRepo } : {}),
    ...(row.localPath !== null ? { localPath: row.localPath } : {}),
    localMachineId: row.localMachineId,
    preferredMachineId: row.preferredMachineId,
    ...projectMergeConfigSchema.parse(row.autonomy ?? {}),
    ...(row.repoKind === 'hosted' && row.repoName !== null && origin !== undefined
      ? { cloneUrl: hostedCloneUrl(origin, row.teamId, row.repoName) }
      : {}),
    ...(githubRef !== null ? { cloneUrl: githubCloneUrl(githubRef) } : {}),
  };
}
