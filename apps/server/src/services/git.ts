// archived-read: repository and hosted-name bookkeeping keeps archived projects' names reserved
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  type BuildChangesPlainFolderState,
  conversationBranch,
  type DiffFileContent,
  type DocumentDiffFile,
  GITHUB_PUSH_MAX_REPOS,
  type GithubRepoRef,
  gitHostedRepoPath,
  isPlainFolderExcluded,
  type LocalFolderActionResult,
  normalizedRepoRef,
  type PlainFolderStepMeta,
  type ProjectBranchesResponse,
  type ProjectFileResponse,
  type ProjectFilesResponse,
  type ProjectRecord,
  parseGithubRepoRef,
  parseLocalFolderActionInstruction,
  projectMergeConfigSchema,
  type SecretBox,
} from '@cairn/shared';
import {
  isSafeRepoPath,
  looksBinary,
  lsFilesRecursive,
  runGit,
  systemGitOps,
} from '@cairn/shared/git';
import { protectedFolderReason } from '@cairn/shared/plain-folder-path';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import { parsePatch } from 'diff';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  build as buildTable,
  hostedCleanupOutbox,
  message as messageTable,
  project,
  todo as todoTable,
} from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { githubBranches } from '../lib/github-branches.js';
import {
  type GithubRepoRead,
  listGithubProjectFiles,
  readGithubProjectFile,
  readGithubProjectFileCandidates,
} from '../lib/github-repo-files.js';
import {
  assertSourceOutsideCairnDirs,
  type CairnSourceRoots,
  requireRealpath,
  samePathOrInside,
} from '../lib/local-source.js';
import type { OAuthClientConfig } from '../lib/oauth-client.js';
import { t } from '../lib/ui.js';
import { githubAppRegistration } from './github-app-registration.js';
import { githubReadTokenAccess } from './github-autonomous-token.js';
import { refreshingGithubFetch } from './github-connection.js';
import { githubConnectionInstallUrl } from './github-connection-device.js';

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

export function slugifyRepoName(name: string): string {
  const slug = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/-{2,}/g, '-')
    .replaceAll(/(?<![-.])[-.]+$|^[-.]+/g, '');
  return slug === '' ? 'repo' : slug;
}

export async function uniqueRepoName(ctx: RepoCtx, teamId: string, base: string): Promise<string> {
  const existing = new Set(
    ctx.db
      .select({ repoName: project.repoName })
      .from(project)
      .where(eq(project.teamId, teamId))
      .all()
      .map((r) => r.repoName)
      .filter((v): v is string => v !== null),
  );
  for (const row of ctx.db
    .select({ repoName: hostedCleanupOutbox.repoName })
    .from(hostedCleanupOutbox)
    .where(and(eq(hostedCleanupOutbox.teamId, teamId), ne(hostedCleanupOutbox.state, 'done')))
    .all()) {
    existing.add(row.repoName);
  }
  const taken = (name: string) =>
    existing.has(name) || existsSync(repoDirFor(ctx.reposDir, teamId, name));
  let candidate = base;
  for (let i = 2; taken(candidate); i++) {
    candidate = `${base}-${i}`;
  }
  return candidate;
}

export function repoDirFor(reposDir: string, teamId: string, repoName: string): string {
  return join(reposDir, teamId, `${repoName}.git`);
}

export async function provisionHostedRepo(
  ctx: RepoCtx,
  teamId: string,
  repoName: string,
): Promise<string> {
  const dir = repoDirFor(ctx.reposDir, teamId, repoName);
  mkdirSync(join(ctx.reposDir, teamId), { recursive: true });
  try {
    mkdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new HttpError(409, `repository ${repoName} already exists; try again`, 'repo-exists');
    }
    throw error;
  }
  try {
    await systemGitOps.initBareRepo(dir, `init ${repoName}`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

export function removeHostedRepoDir(reposDir: string, teamId: string, repoName: string): void {
  rmSync(repoDirFor(reposDir, teamId, repoName), { recursive: true, force: true });
}

export function projectOfTodo(
  db: Db,
  todoRow: { projectId: string; teamId: string },
): ProjectRow | undefined {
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

export function activeTeamGithubRepos(db: Pick<Db, 'select'>, teamId: string): string[] {
  const rows = db
    .select({ githubRepo: project.githubRepo })
    .from(project)
    .where(
      and(eq(project.teamId, teamId), eq(project.repoKind, 'github'), isNull(project.archivedAt)),
    )
    .all();
  const deduped = new Map<string, string>();
  for (const row of rows) {
    if (row.githubRepo === null) continue;
    const ref = parseGithubRepoRef(row.githubRepo);
    if (ref === null) continue;
    const slug = `${ref.owner}/${ref.repo}`;
    const key = slug.toLowerCase();
    if (!deduped.has(key)) deduped.set(key, slug);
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

export function toProjectRecord(row: ProjectRow, origin: string | undefined): ProjectRecord {
  const githubRef = githubRepoOfProject(row);
  return {
    id: row.id,
    name: row.name,
    group: row.group,
    teamId: row.teamId,
    evidenceStore: row.evidenceStore,
    baseBranch: row.baseBranch,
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
    ...projectMergeConfigSchema.parse({}),
    ...(row.repoKind === 'hosted' && row.repoName !== null && origin !== undefined
      ? { cloneUrl: hostedCloneUrl(origin, row.teamId, row.repoName) }
      : {}),
    ...(githubRef !== null ? { cloneUrl: githubCloneUrl(githubRef) } : {}),
  };
}

export { isGithubRepoRef } from '@cairn/shared';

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

interface CheckoutProvenance {
  heads: Map<string, string>;
  tags: Map<string, string>;
  forMerge: string | null;
  tips: string[];
}

function parseFetchHeadProvenance(text: string, originUrl: string): CheckoutProvenance {
  const heads = new Map<string, string>();
  const tags = new Map<string, string>();
  const tips = new Set<string>();
  let forMerge: string | null = null;
  const want = normalizedRepoRef(originUrl).toLowerCase();
  for (const line of text.split('\n')) {
    const record = /^([0-9a-f]{40,64})\t(not-for-merge)?\t(.+)$/.exec(line);
    if (record === null) continue;
    const sha = record[1];
    const desc = record[3];
    if (sha === undefined || desc === undefined) continue;
    const fetched = /^(?:(branch|tag|head) )?'?([^'\n]+)'? of (.+)$/.exec(desc);
    if (fetched === null) continue;
    const kind = fetched[1];
    const name = fetched[2];
    const url = fetched[3];
    if (name === undefined || url === undefined) continue;
    if (normalizedRepoRef(url).toLowerCase() !== want) continue;
    tips.add(sha);
    if (record[2] === undefined) forMerge = sha;
    if (kind === 'branch') heads.set(name, sha);
    else if (kind === 'tag') tags.set(name, sha);
  }
  return { heads, tags, forMerge, tips: [...tips] };
}

async function checkoutProvenance(
  dir: string,
  ref: GithubRepoRef,
): Promise<CheckoutProvenance | null> {
  try {
    await requireGithubRepoIdentity(dir, ref);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return null;
    throw error;
  }
  const effective = await runGit(['ls-remote', '--get-url', 'origin'], {
    cwd: dir,
    timeoutMs: 15000,
  });
  const origin = effective.stdout.toString('utf8').trim();
  if (effective.code !== 0 || origin === '') return null;
  const gitPath = await runGit(['rev-parse', '--git-path', 'FETCH_HEAD'], {
    cwd: dir,
    timeoutMs: 15000,
  });
  if (gitPath.code !== 0) return null;
  const file = gitPath.stdout.toString('utf8').trim();
  let text: string;
  try {
    text = readFileSync(isAbsolute(file) ? file : join(dir, file), 'utf8');
  } catch {
    return null;
  }
  const proof = parseFetchHeadProvenance(text, origin);
  return proof.tips.length === 0 ? null : proof;
}

function projectRowOf(ctx: RepoCtx, projectId: string): ProjectRow {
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

function repoGithubTokenDeps(ctx: RepoReadCtx) {
  return {
    db: ctx.db,
    box: ctx.box,
    githubFetch: ctx.githubFetch,
    githubBaseFetch: ctx.githubBaseFetch,
    oauthClient: ctx.oauthClient,
    githubAppTokenSocket: ctx.githubAppTokenSocket,
  };
}

function repoGithubFetch(ctx: RepoReadCtx, teamId: string): FetchLike {
  const base = ctx.githubBaseFetch ?? ctx.githubFetch ?? fetch;
  return ctx.box === undefined
    ? base
    : refreshingGithubFetch(repoGithubTokenDeps(ctx), base, teamId);
}

function repoGithubInstallUrl(ctx: Pick<RepoReadCtx, 'githubApp'>): string | null {
  return githubConnectionInstallUrl(
    ctx.githubApp === undefined ? githubAppRegistration : ctx.githubApp,
  );
}

async function githubRepoReader(ctx: RepoReadCtx, row: ProjectRow): Promise<GithubRepoRead> {
  const repository = githubRepoOfProject(row);
  if (repository === null) throw new HttpError(409, 'invalid GitHub repository binding');
  const access = await githubReadTokenAccess(repoGithubTokenDeps(ctx), row.teamId, repository);
  return {
    fetchImpl: repoGithubFetch(ctx, row.teamId),
    token: access.token,
    tokenReason: access.reason,
    installUrl: repoGithubInstallUrl(ctx),
    repository,
  };
}

async function resolveLocalReadSource(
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

function listPlainFolderFiles(
  rootDir: string,
  limit: number,
): {
  files: ProjectFilesResponse['files'];
  truncated: boolean;
} {
  const realRoot = realpathSync(rootDir);
  const files: ProjectFilesResponse['files'] = [];
  const stack: string[] = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    const relDir = relative(realRoot, dir).split(sep).join('/');
    for (const name of names) {
      const full = join(dir, name);
      let lst: ReturnType<typeof lstatSync>;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      const rel = relDir === '' ? name : `${relDir}/${name}`;
      if (lst.isDirectory()) {
        if (isPlainFolderExcluded(rel, true)) continue;
        files.push({ path: rel, type: 'tree', size: null });
        if (files.length > limit) {
          return { files: files.slice(0, limit), truncated: true };
        }
        stack.push(full);
      } else if (lst.isFile()) {
        if (isPlainFolderExcluded(rel, false)) continue;
        files.push({ path: rel, type: 'blob', size: lst.size });
        if (files.length > limit) {
          return { files: files.slice(0, limit), truncated: true };
        }
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, truncated: false };
}

function readPlainFolderFile(
  rootDir: string,
  relPath: string,
  ref: string,
  options: { maxBytes?: number } = {},
): ProjectFileResponse {
  if (!isSafeRepoPath(relPath) || isPlainFolderExcluded(relPath, false)) {
    throw notFound(`file ${relPath} at ref ${ref}`);
  }
  const realRoot = realpathSync(rootDir);
  const full = join(realRoot, ...relPath.split('/'));
  if (!existsSync(full)) throw notFound(`file ${relPath} at ref ${ref}`);
  const realTarget = realpathSync(full);
  if (!samePathOrInside(realTarget, realRoot) || realTarget === realRoot) {
    throw notFound(`file ${relPath} at ref ${ref}`);
  }
  const st = statSync(realTarget);
  if (!st.isFile()) throw notFound(`file ${relPath} at ref ${ref}`);
  if (options.maxBytes !== undefined && st.size > options.maxBytes) {
    throw new HttpError(
      413,
      `repository document too large: ${st.size} bytes exceeds limit ${options.maxBytes}`,
    );
  }
  const content = readFileSync(realTarget);
  const binary = looksBinary(content);
  return {
    ref,
    commit: 'workspace',
    path: relPath,
    size: content.byteLength,
    encoding: binary ? 'base64' : 'utf-8',
    content: binary ? content.toString('base64') : new TextDecoder().decode(content),
  };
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

type RepoReadDir =
  | { dir: string; kind: 'dir' }
  | { dir: string; kind: 'cache' }
  | { dir: string; kind: 'checkout'; proof: CheckoutProvenance; binding: GithubRepoRef };

async function* githubReadDirs(ctx: RepoCtx, row: ProjectRow): AsyncGenerator<RepoReadDir> {
  const binding = githubRepoOfProject(row);
  if (binding === null) throw new HttpError(409, 'invalid GitHub repository binding');
  if (
    row.localPath !== null &&
    existsSync(row.localPath) &&
    (await systemGitOps.isGitRepo(row.localPath))
  ) {
    const proof = await checkoutProvenance(row.localPath, binding);
    if (proof !== null) yield { dir: row.localPath, kind: 'checkout', proof, binding };
  }
  const cache = await githubRepoCacheDir(ctx, row);
  if (cache !== null) yield { dir: cache, kind: 'cache' };
}

async function provenCommit(
  dir: string,
  proof: CheckoutProvenance,
  commit: string,
): Promise<boolean> {
  for (const tip of proof.tips) {
    if (await systemGitOps.isAncestor(dir, commit, tip)) return true;
  }
  return false;
}

async function resolveCheckoutCommit(
  dir: string,
  proof: CheckoutProvenance,
  ref: string,
): Promise<string | null> {
  const shortName = !ref.startsWith('refs/') && ref !== 'HEAD' && !/^[0-9a-f]{40,64}$/i.test(ref);
  const candidates: string[] = [];
  if (ref === 'HEAD' && proof.forMerge !== null) candidates.push(proof.forMerge);
  if (shortName || ref.startsWith('refs/tags/')) {
    const tag = ref.replace(/^refs\/tags\//, '');
    const proven = proof.tags.get(tag);
    if (proven !== undefined) candidates.push(proven);
    candidates.push(`refs/tags/${tag}`);
  }
  if (shortName) {
    const proven = proof.heads.get(ref);
    if (proven !== undefined) candidates.push(proven);
    candidates.push(`refs/remotes/origin/${ref}`);
  }
  if (ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/origin/')) {
    const name = ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');
    const proven = proof.heads.get(name);
    if (proven !== undefined) candidates.push(proven);
  }
  candidates.push(ref);
  for (const candidate of candidates) {
    const commit = await systemGitOps.resolveCommit(dir, candidate);
    if (commit !== null && (await provenCommit(dir, proof, commit))) return commit;
  }
  return null;
}

async function resolveReadCommit(
  ctx: RepoCtx,
  projectId: string,
  source: RepoReadDir,
  ref: string,
): Promise<string | null> {
  if (source.kind === 'dir') return systemGitOps.resolveCommit(source.dir, ref);
  if (source.kind === 'checkout') {
    const row = ctx.db.select().from(project).where(eq(project.id, projectId)).get();
    const binding = githubRepoOfProject(row);
    if (
      binding === null ||
      binding.owner !== source.binding.owner ||
      binding.repo !== source.binding.repo
    ) {
      return null;
    }
    return resolveCheckoutCommit(source.dir, source.proof, ref);
  }
  const dir = source.dir;
  const row = ctx.db.select().from(project).where(eq(project.id, projectId)).get();
  if (row?.repoKind !== 'github') return systemGitOps.resolveCommit(dir, ref);
  const binding = githubRepoOfProject(row);
  if (binding === null) throw new HttpError(409, 'project repository binding changed during read');
  const prefix = repositoryCacheRefPrefix(githubCloneUrl(binding));
  const verified = await runGit(
    ['for-each-ref', '--count=1', '--format=%(refname)', `${prefix}/`],
    { cwd: dir, timeoutMs: 15000 },
  );
  if (verified.code !== 0 || verified.stdout.toString('utf8').trim() === '') {
    throw new HttpError(
      403,
      'repository cache not verified yet; restart the daemon to run cache verification and check daemon logs if it fails',
    );
  }
  const shortName = !ref.startsWith('refs/') && ref !== 'HEAD' && !/^[0-9a-f]{40,64}$/i.test(ref);
  const candidates: string[] = [];
  if (shortName || ref.startsWith('refs/tags/')) {
    const tag = ref.replace(/^refs\/tags\//, '');
    candidates.push(`${prefix}/tags/${tag}`, `refs/tags/${tag}`);
  }
  if (shortName || ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/origin/')) {
    candidates.push(`${prefix}/heads/${ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '')}`);
  }
  let commit: string | null = null;
  for (const candidate of [...candidates, ref]) {
    commit = await systemGitOps.resolveCommit(dir, candidate);
    if (commit !== null) break;
  }
  if (commit === null) return null;
  const reachable = await runGit(
    ['for-each-ref', `--contains=${commit}`, '--format=%(refname)', `${prefix}/`],
    { cwd: dir, timeoutMs: 15000 },
  );
  if (reachable.code !== 0 || reachable.stdout.toString('utf8').trim() === '') {
    throw new HttpError(403, 'commit is not reachable from the current repository verified refs');
  }
  return commit;
}

async function resolveCommitOr404(
  ctx: RepoCtx,
  projectId: string,
  source: RepoReadDir,
  ref: string,
): Promise<string> {
  const commit = await resolveReadCommit(ctx, projectId, source, ref);
  if (commit === null) throw notFound(`ref ${ref}`);
  return commit;
}

async function remoteDefaultRef(dir: string, message: string): Promise<string> {
  const head = await runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
    timeoutMs: 15000,
  });
  const target = head.stdout.toString('utf8').trim();
  if (head.code !== 0 || target === '') throw new HttpError(409, message);
  if ((await systemGitOps.resolveCommit(dir, target)) === null) throw new HttpError(409, message);
  return target;
}

export const PROJECT_FILES_DEFAULT_LIMIT = 2000;
export const PROJECT_FILES_MAX_LIMIT = 5000;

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

const README_CANDIDATES = [
  'README.md',
  'README.zh.md',
  'readme.md',
  'README.mdx',
  'README.rst',
  'README.txt',
  'README',
] as const;

const README_READ_MAX_BYTES = 256 * 1024;
const README_EXCERPT_MAX_CHARS = 6_000;
const README_TIMEOUT_MS = 5_000;

export type ProjectReadmeResult =
  | { status: 'ok'; repo: string; path: string; content: string; truncated: boolean }
  | { status: 'missing'; repo: string }
  | { status: 'unreadable'; repo: string; reason: string };

function readmeRepoLabel(row: ProjectRow): string {
  if (row.repoKind === 'github' && row.githubRepo !== null) return row.githubRepo;
  if (row.repoKind === 'hosted' && row.repoName !== null) return row.repoName;
  return row.name;
}

function toReadmeOk(repo: string, file: ProjectFileResponse): ProjectReadmeResult {
  const truncated = file.content.length > README_EXCERPT_MAX_CHARS;
  const excerpt = truncated
    ? `${file.content.slice(0, README_EXCERPT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '')}\n…`
    : file.content;
  return { status: 'ok', repo, path: file.path, content: excerpt, truncated };
}

async function readCommittedReadmeCandidate(
  dir: string,
  commit: string,
  ref: string,
  signal: AbortSignal,
): Promise<ProjectFileResponse | null> {
  for (const candidate of README_CANDIDATES) {
    if (signal.aborted) throw signal.reason;
    try {
      const file = await readCommittedFile(dir, commit, candidate, ref, {
        maxBytes: README_READ_MAX_BYTES,
      });
      if (file.encoding === 'utf-8') return file;
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 404 &&
        error.message.includes(`file ${candidate}`)
      ) {
        continue;
      }
      throw error;
    }
  }
  return null;
}

export async function readProjectReadme(
  ctx: RepoReadCtx,
  teamId: string,
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectReadmeResult | null> {
  const row = ctx.db
    .select()
    .from(project)
    .where(
      and(eq(project.id, projectId), eq(project.teamId, teamId), isNull(project.personalOwnerId)),
    )
    .get();
  if (row === undefined || row.repoKind === null) return null;
  const repo = readmeRepoLabel(row);
  const timeout = AbortSignal.timeout(README_TIMEOUT_MS);
  const budget = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;
  const refParam = row.baseBranch ?? undefined;
  try {
    let found: ProjectFileResponse | null = null;
    if (row.repoKind === 'github') {
      let readFromLocal = false;
      for await (const source of githubReadDirs(ctx, row)) {
        if (budget.aborted) throw budget.reason;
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
        found = await readCommittedReadmeCandidate(source.dir, commit, ref, budget);
        readFromLocal = true;
        break;
      }
      if (!readFromLocal) {
        const reader = await githubRepoReader(ctx, row);
        found = await readGithubProjectFileCandidates(reader, README_CANDIDATES, refParam, {
          maxBytes: README_READ_MAX_BYTES,
          signal: budget,
        });
      }
    } else {
      if (row.repoKind === 'local') {
        const local = await resolveLocalReadSource(ctx, row);
        if (local.kind === 'plain') {
          for (const candidate of README_CANDIDATES) {
            if (budget.aborted) throw budget.reason;
            try {
              const file = readPlainFolderFile(local.dir, candidate, 'HEAD', {
                maxBytes: README_READ_MAX_BYTES,
              });
              if (file.encoding === 'utf-8') {
                found = file;
                break;
              }
            } catch (error) {
              if (error instanceof HttpError && error.status === 404) continue;
              throw error;
            }
          }
          return found === null ? { status: 'missing', repo } : toReadmeOk(repo, found);
        }
      }
      const dir = await requireRepoReadDir(ctx, projectId);
      const ref = refParam ?? 'HEAD';
      const commit = await resolveCommitOr404(ctx, projectId, { dir, kind: 'dir' }, ref);
      found = await readCommittedReadmeCandidate(dir, commit, ref, budget);
    }
    return found === null ? { status: 'missing', repo } : toReadmeOk(repo, found);
  } catch (error) {
    if (error instanceof HttpError) {
      return { status: 'unreadable', repo, reason: error.message };
    }
    return {
      status: 'unreadable',
      repo,
      reason: budget.aborted
        ? 'timed out reading repository README'
        : 'repository could not be read due to an internal error',
    };
  }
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

export function diffTextNamesAFile(text: string): boolean {
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) return true;
  }
  return false;
}

function readPlainFolderBuildState(
  db: Db,
  buildId: string,
): BuildChangesPlainFolderState | undefined {
  const sysMessages = db
    .select({ content: messageTable.content })
    .from(messageTable)
    .where(and(eq(messageTable.conversationId, buildId), eq(messageTable.role, 'system')))
    .orderBy(asc(messageTable.createdAt), asc(sql`rowid`))
    .all();
  let state: BuildChangesPlainFolderState | undefined;
  for (const row of sysMessages) {
    if (typeof row.content !== 'string' || !row.content.startsWith('{')) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(row.content) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed === null || typeof parsed !== 'object') continue;
    if (parsed.kind === 'plain-folder-state') {
      const meta = parsed as unknown as PlainFolderStepMeta;
      state = {
        mode: meta.mode,
        status: meta.status,
        undoable: meta.undoable,
        undoPending: false,
        ...(meta.conflictFiles !== undefined ? { conflictFiles: meta.conflictFiles } : {}),
        ...(meta.reason !== undefined ? { error: meta.reason } : {}),
      };
      continue;
    }
    if (parsed.kind === 'local-folder-action-result' && state !== undefined) {
      const report = parsed as unknown as {
        command?: { action?: 'undo' | 'merge' };
        result?: LocalFolderActionResult;
      };
      const result = report.result;
      const action = report.command?.action;
      if (result === undefined || action === undefined) continue;
      if (action === 'undo') {
        if (result.outcome === 'undone' || result.outcome === 'already-undone') {
          state = {
            mode: state.mode,
            status: 'undone',
            undoable: false,
            undoPending: false,
          };
        } else if (result.outcome === 'no-changes') {
          state = {
            mode: state.mode,
            status: 'no-changes',
            undoable: false,
            undoPending: false,
          };
        } else if (result.outcome === 'conflict') {
          state = {
            ...state,
            status: 'conflict',
            undoPending: false,
            ...(result.conflictFiles !== undefined ? { conflictFiles: result.conflictFiles } : {}),
            ...(result.reason !== undefined ? { error: result.reason } : {}),
          };
        } else if (result.outcome === 'failed') {
          state = {
            ...state,
            undoPending: false,
            error: result.reason ?? t('http.git.undo_failed'),
          };
        } else if (result.outcome !== 'merged' && result.outcome !== 'already-merged') {
          state = {
            ...state,
            status: result.outcome,
            undoable:
              result.outcome !== 'snapshot-missing' &&
              result.outcome !== 'partial-unknown' &&
              result.outcome !== 'disabled',
            undoPending: false,
            ...(result.reason !== undefined ? { error: result.reason } : {}),
          };
        }
      } else if (action === 'merge') {
        if (result.outcome === 'merged' || result.outcome === 'already-merged') {
          state = {
            mode: state.mode,
            status: 'merged',
            undoable: true,
            undoPending: false,
          };
        } else if (result.outcome === 'conflict') {
          state = {
            ...state,
            status: 'conflict',
            undoPending: false,
            ...(result.conflictFiles !== undefined ? { conflictFiles: result.conflictFiles } : {}),
            ...(result.reason !== undefined ? { error: result.reason } : {}),
          };
        } else if (result.reason !== undefined) {
          state = { ...state, error: result.reason };
        }
      }
    }
  }
  if (state === undefined) return undefined;
  // Undo-pending came from the prompt of an active `step` row; that table is dropped.
  const activeSteps: { prompt: string | null }[] = [];
  const undoPending = activeSteps.some(
    (s) => parseLocalFolderActionInstruction(s.prompt)?.action === 'undo',
  );
  return { ...state, undoPending };
}

export async function readBuildChanges(
  ctx: RepoCtx,
  buildId: string,
): Promise<{
  files: DocumentDiffFile[];
  reported: boolean;
  changed?: boolean;
  plainFolder?: BuildChangesPlainFolderState;
}> {
  const buildRow = ctx.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get();
  if (!buildRow) throw notFound(`build ${buildId}`);
  const todoRow = ctx.db.select().from(todoTable).where(eq(todoTable.id, buildRow.todoId)).get();
  if (!todoRow) throw notFound(`todo ${buildRow.todoId}`);
  const projRow = projectOfTodo(ctx.db, todoRow);
  if (projRow?.repoKind !== 'hosted' || projRow.repoName === null) {
    const plainFolder =
      projRow?.repoKind === 'local' ? readPlainFolderBuildState(ctx.db, buildId) : undefined;
    const stored = buildRow.changes;
    if (stored == null) {
      return {
        files: [],
        reported: plainFolder !== undefined,
        ...(plainFolder !== undefined ? { plainFolder } : {}),
      };
    }
    if (Array.isArray(stored)) {
      return {
        files: stored,
        reported: true,
        changed: stored.length > 0,
        ...(plainFolder !== undefined ? { plainFolder } : {}),
      };
    }
    return {
      files: stored.files,
      reported: true,
      changed: true,
      ...(plainFolder !== undefined ? { plainFolder } : {}),
    };
  }
  const dir = repoDirFor(ctx.reposDir, projRow.teamId, projRow.repoName);
  const { defaultBranch } = await systemGitOps.listBranches(dir);
  const base = projRow.baseBranch ?? defaultBranch ?? 'main';
  const baseSha = await systemGitOps.resolveCommit(dir, `refs/heads/${base}`);
  const headSha = await systemGitOps.resolveCommit(
    dir,
    `refs/heads/${conversationBranch(buildId)}`,
  );
  if (baseSha === null || headSha === null) return { files: [], reported: false };
  const r = await runGit(['diff', `${baseSha}...${headSha}`], { cwd: dir, timeoutMs: 30_000 });
  if (r.code !== 0) return { files: [], reported: false };
  const text = r.stdout.toString('utf8');
  return { files: parseUnifiedDiff(text), reported: true, changed: diffTextNamesAFile(text) };
}

const DIFF_FILE_MAX_BYTES = 1024 * 1024;

export async function readBuildChangeFile(
  ctx: RepoCtx,
  buildId: string,
  path: string,
): Promise<DiffFileContent> {
  if (!isSafeRepoPath(path)) throw new HttpError(400, `invalid query path: ${path}`);
  const buildRow = ctx.db.select().from(buildTable).where(eq(buildTable.id, buildId)).get();
  if (!buildRow) throw notFound(`build ${buildId}`);
  const todoRow = ctx.db.select().from(todoTable).where(eq(todoTable.id, buildRow.todoId)).get();
  if (!todoRow) throw notFound(`todo ${buildRow.todoId}`);
  const projRow = projectOfTodo(ctx.db, todoRow);
  if (projRow?.repoKind === 'local' && projRow.localPath !== null) {
    if (
      existsSync(projRow.localPath) &&
      statSync(projRow.localPath).isDirectory() &&
      !(await systemGitOps.isGitRepo(projRow.localPath))
    ) {
      return readPlainFolderFile(projRow.localPath, path, 'HEAD', {
        maxBytes: DIFF_FILE_MAX_BYTES,
      });
    }
  }
  if (projRow?.repoKind !== 'hosted' || projRow.repoName === null) {
    throw notFound(`hosted repo for build ${buildId}`);
  }
  const dir = repoDirFor(ctx.reposDir, projRow.teamId, projRow.repoName);
  const ref = conversationBranch(buildId);
  const commit = await systemGitOps.resolveCommit(dir, `refs/heads/${ref}`);
  if (commit === null) throw notFound(`ref ${ref}`);
  const sizeRes = await runGit(['cat-file', '-s', `${commit}:${path}`], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  if (sizeRes.code !== 0) throw notFound(`file ${path} at ref ${ref}`);
  const size = Number.parseInt(sizeRes.stdout.toString('utf8').trim(), 10);
  if (size > DIFF_FILE_MAX_BYTES) {
    throw new HttpError(413, `file ${path} too large: ${size} > ${DIFF_FILE_MAX_BYTES} bytes`);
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
