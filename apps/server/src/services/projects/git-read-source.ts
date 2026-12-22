import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  type GithubRepoRef,
  isPlainFolderExcluded,
  normalizedRepoRef,
  type ProjectFileResponse,
  type ProjectFilesResponse,
} from '@cairn/shared';
import { isSafeRepoPath, looksBinary, runGit, systemGitOps } from '@cairn/shared/git';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import { eq } from 'drizzle-orm';
import { project } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import type { GithubRepoRead } from '../../lib/github-repo-files.js';
import { samePathOrInside } from '../../lib/local-source.js';
import { githubAppRegistration } from '../integrations/github-app-registration.js';
import { githubReadTokenAccess } from '../integrations/github-autonomous-token.js';
import { refreshingGithubFetch } from '../integrations/github-connection.js';
import { githubConnectionInstallUrl } from '../integrations/github-connection-device.js';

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

export async function githubRepoReader(ctx: RepoReadCtx, row: ProjectRow): Promise<GithubRepoRead> {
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

export function listPlainFolderFiles(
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

export function readPlainFolderFile(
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

export async function* githubReadDirs(ctx: RepoCtx, row: ProjectRow): AsyncGenerator<RepoReadDir> {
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

export async function resolveReadCommit(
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

export async function resolveCommitOr404(
  ctx: RepoCtx,
  projectId: string,
  source: RepoReadDir,
  ref: string,
): Promise<string> {
  const commit = await resolveReadCommit(ctx, projectId, source, ref);
  if (commit === null) throw notFound(`ref ${ref}`);
  return commit;
}

export async function remoteDefaultRef(dir: string, message: string): Promise<string> {
  const head = await runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], {
    cwd: dir,
    timeoutMs: 15000,
  });
  const target = head.stdout.toString('utf8').trim();
  if (head.code !== 0 || target === '') throw new HttpError(409, message);
  if ((await systemGitOps.resolveCommit(dir, target)) === null) throw new HttpError(409, message);
  return target;
}
