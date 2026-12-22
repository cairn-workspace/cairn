import { execFile } from 'node:child_process';
import {
  type Dirent,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  type CreateSkillBody,
  type ImportSkillBody,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillFileBody,
  type SkillGithubCandidate,
  type SkillGithubCandidatesResponse,
  type SkillRecord,
  type SkillSourceStatus,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import { githubApiBaseUrl } from '../../lib/github-api-base.js';
import { nowMs } from '../../lib/ids.js';
import {
  assertSourceOutsideCairnDirs,
  realpathOrResolve,
  requireRealpath,
  samePathOrInside,
} from '../../lib/local-source.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { NotFoundError } from '../tasks/builds.js';
import { userTokenOrNull } from './github-connection.js';
import {
  gitBlobSha,
  readSkillSource,
  type SkillContentEntry,
  type SkillSourceLatest,
  type SkillSourceRecord,
  skillContentHash,
  writeSkillSource,
} from './skill-source-store.js';
import {
  createLocalSkill,
  hashSkillDir,
  resolveLocalSkill,
  rollbackLocalSkillCreate,
  type SkillAuditActor,
  scanLocalSkills,
  updateLocalSkill,
  verifySkillIntegrity,
} from './skills.js';

const execFileAsync = promisify(execFile);

export type SkillImportFetch = (
  input: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export const SKILL_IMPORT_FETCH_TIMEOUT_MS = 15_000;

export const SKILL_IMPORT_DEADLINE_MS = 120_000;

export const SKILL_IMPORT_MAX_FILES = 256;

// GitHub rejects API requests without a User-Agent (403).
const GH_USER_AGENT = 'cairn-skill-import';
const GH_HEADERS: Record<string, string> = {
  'user-agent': GH_USER_AGENT,
  accept: 'application/vnd.github+json',
};

export interface SkillImportOpts {
  db: Db;
  skillsDir: string;
  skillSourcesPath: string;
  homeDir: string;
  dataDir?: string;
  workspacesDir?: string;
  reposDir?: string;
  attachmentsDir?: string;
  logger?: { warn(fields: object, message: string): void };
  teamId: string;
  actor: SkillAuditActor;
  fetch: SkillImportFetch;
  githubToken?: () => Promise<string | null>;
  timeoutMs?: number;
}

interface Collected {
  sourceRef: string;
  files: SkillFileBody[];
  blobs: SkillContentEntry[];
  commit?: string;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
function decodeUtf8Strict(bytes: Buffer, label: string): string {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    throw new HttpError(
      400,
      `skill file is not valid UTF-8 text (binary files are not importable through this channel): ${label}`,
    );
  }
}

function assertFileBytes(label: string, size: number): void {
  if (size > MAX_SKILL_FILE_BYTES) {
    throw new HttpError(
      400,
      `skill file too large: ${label} is ${size} bytes (limit ${MAX_SKILL_FILE_BYTES})`,
    );
  }
}

function assembleCreateBody(files: SkillFileBody[], sourceLabel: string): CreateSkillBody {
  const entry = files.find((f) => f.path === SKILL_ENTRY_FILE);
  if (!entry) {
    throw new HttpError(
      400,
      `invalid source: no ${SKILL_ENTRY_FILE} found in ${sourceLabel} — a skill directory must contain it`,
    );
  }
  const fm = parseSkillFrontmatter(entry.content);
  if (!fm.name) {
    throw new HttpError(
      400,
      `invalid ${SKILL_ENTRY_FILE} frontmatter: name is required (non-empty YAML string scalar)`,
    );
  }
  if (!fm.description) {
    throw new HttpError(
      400,
      `invalid ${SKILL_ENTRY_FILE} frontmatter: description is required (non-empty YAML string scalar)`,
    );
  }
  if (fm.description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new HttpError(
      400,
      `invalid ${SKILL_ENTRY_FILE} frontmatter: description is ${fm.description.length} characters (limit ${MAX_SKILL_DESCRIPTION_CHARS})`,
    );
  }
  return { name: fm.name, description: fm.description, files };
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) {
    const home = homedir();
    const rest = path.slice(2);
    return home.endsWith(sep) ? `${home}${rest}` : `${home}${sep}${rest}`;
  }
  return path;
}

function collectFromLocalPath(
  rawPath: string,
  opts: Pick<
    SkillImportOpts,
    'skillsDir' | 'homeDir' | 'dataDir' | 'workspacesDir' | 'reposDir' | 'attachmentsDir' | 'logger'
  >,
): Collected {
  let real: string;
  try {
    real = requireRealpath(expandHome(rawPath));
  } catch (error) {
    if (error instanceof HttpError) {
      throw new HttpError(400, `localPath ${rawPath}: ${error.message}`);
    }
    throw error;
  }
  let st: Stats;
  try {
    st = statSync(real);
  } catch {
    throw new HttpError(400, `localPath not found: ${rawPath}`);
  }
  if (!st.isDirectory()) {
    throw new HttpError(400, `localPath is not a directory: ${rawPath}`);
  }
  assertSourceOutsideCairnDirs(real, `localPath ${rawPath}`, {
    skillsDir: opts.skillsDir,
    homeDir: opts.homeDir,
    dataDir: opts.dataDir,
    workspacesDir: opts.workspacesDir,
    reposDir: opts.reposDir,
    attachmentsDir: opts.attachmentsDir,
    logger: opts.logger,
  });
  const files: SkillFileBody[] = [];
  const blobs: SkillContentEntry[] = [];
  let total = 0;
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new HttpError(400, `cannot read source directory: ${dir}`);
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(real, full).split(sep).join('/');
      let fileSt: Stats;
      try {
        fileSt = statSync(full);
      } catch {
        throw new HttpError(400, `cannot read source file: ${rel}`);
      }
      assertFileBytes(rel, fileSt.size);
      const bytes = readFileSync(full);
      files.push({ path: rel, content: decodeUtf8Strict(bytes, rel) });
      blobs.push({ path: rel, blobSha: gitBlobSha(bytes) });
      total += fileSt.size;
      if (total > MAX_SKILL_TOTAL_BYTES) {
        throw new HttpError(
          400,
          `skill files too large: total ${total} bytes (limit ${MAX_SKILL_TOTAL_BYTES})`,
        );
      }
    }
  };
  walk(real);
  return { sourceRef: real, files, blobs };
}

interface GithubTarget {
  owner: string;
  repo: string;
  ref?: string;
  subPath: string;
  canonicalUrl: string;
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 127 ||
      a === 0 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (h.includes(':')) {
    if (h === '::1') return true;
    const first = Number.parseInt(h.split(':')[0] ?? '0', 16);
    if (Number.isFinite(first)) {
      if ((first & 0xffc0) === 0xfe80) return true;
      if ((first & 0xfe00) === 0xfc00) return true;
    }
    const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
    if (mapped) {
      // biome-ignore lint/style/noNonNullAssertion: regex has one capture group, matched truthy above guarantees [1] defined
      return isPrivateOrLoopbackHost(mapped[1]!);
    }
  }
  return false;
}

const GH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const GH_REF_RE = /^[A-Za-z0-9._/-]+$/;

function isValidGithubSegment(segment: string): boolean {
  return segment !== '.' && segment !== '..' && GH_SEGMENT_RE.test(segment);
}

function isValidGithubRef(ref: string): boolean {
  return (
    GH_REF_RE.test(ref) && !ref.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  );
}

function parseGithubUrl(raw: string): GithubTarget {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, `invalid url: ${raw}`);
  }
  if (u.protocol !== 'https:') {
    throw new HttpError(400, `invalid url: only https URLs are supported, got ${raw}`);
  }
  const host = u.hostname.toLowerCase();
  if (host !== 'github.com') {
    if (isPrivateOrLoopbackHost(host)) {
      throw new HttpError(
        400,
        `refusing to import from a private or loopback host: ${host} (${raw})`,
      );
    }
    throw new HttpError(
      400,
      `unsupported host: only GitHub URLs are supported (https://github.com/<owner>/<repo>[/tree/<ref>/<subdir>]), got ${raw}`,
    );
  }
  let segments: string[];
  try {
    segments = decodeURIComponent(u.pathname)
      .split('/')
      .filter((s) => s !== '');
  } catch {
    throw new HttpError(400, `invalid url encoding: ${raw}`);
  }
  if (segments.length < 2) {
    throw new HttpError(
      400,
      `unsupported GitHub URL shape: expected https://github.com/<owner>/<repo>[/tree/<ref>/<subdir>], got ${raw}`,
    );
  }
  // biome-ignore lint/style/noNonNullAssertion: segments.length < 2 throws above; [0] and [1] are defined here
  const [owner, repo] = [segments[0]!, segments[1]!];
  if (!isValidGithubSegment(owner) || !isValidGithubSegment(repo)) {
    throw new HttpError(400, `invalid GitHub owner/repo in url: ${raw}`);
  }
  let ref: string | undefined;
  let subSegments: string[];
  if (segments[2] === 'tree') {
    if (segments.length < 4) {
      throw new HttpError(
        400,
        `unsupported GitHub URL shape: tree form requires a ref (…/tree/<ref>/<subdir>), got ${raw}`,
      );
    }
    // biome-ignore lint/style/noNonNullAssertion: segments.length < 4 throws above; [3] is defined
    ref = segments[3]!;
    if (!isValidGithubRef(ref)) {
      throw new HttpError(400, `invalid GitHub ref in url: ${raw}`);
    }
    subSegments = segments.slice(4);
  } else if (segments[2] === 'blob') {
    throw new HttpError(
      400,
      `unsupported GitHub URL shape: blob URLs point at a single file — use the tree/directory URL (…/tree/<ref>/<subdir>), got ${raw}`,
    );
  } else {
    subSegments = segments.slice(2);
  }
  if (
    subSegments.some(
      (seg) => seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'),
    )
  ) {
    throw new HttpError(400, `invalid subdirectory in url: ${raw}`);
  }
  const subPath = subSegments.join('/');
  const canonicalUrl =
    `https://github.com/${owner}/${repo}` +
    (ref !== undefined ? `/tree/${ref}` : '') +
    (subPath !== '' ? `/${subPath}` : '');
  return { owner, repo, ...(ref !== undefined ? { ref } : {}), subPath, canonicalUrl };
}

function mapFetchError(url: string, err: unknown): HttpError {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new HttpError(504, `fetch timed out: ${url}`);
  }
  return new HttpError(
    502,
    `fetch failed: ${url} (${err instanceof Error ? err.message : String(err)})`,
  );
}

async function githubAuthHeaders(
  opts: SkillImportOpts,
  url: string,
): Promise<Record<string, string>> {
  if (opts.githubToken === undefined) return {};
  const apiBase = githubApiBaseUrl().replace(/\/+$/, '');
  if (!url.startsWith(`${apiBase}/`)) return {};
  const token = await opts.githubToken().catch(() => null);
  return token !== null && token !== '' ? { authorization: `Bearer ${token}` } : {};
}

async function fetchBytes(
  opts: SkillImportOpts,
  url: string,
  capBytes: number,
  headers: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; bytes: Buffer | null }> {
  const timeoutMs = opts.timeoutMs ?? SKILL_IMPORT_FETCH_TIMEOUT_MS;
  const auth = await githubAuthHeaders(opts, url);
  let res: Awaited<ReturnType<SkillImportFetch>>;
  try {
    res = await opts.fetch(url, {
      headers: { ...GH_HEADERS, ...auth, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw mapFetchError(url, err);
  }
  if (!res.ok) return { ok: false, status: res.status, bytes: null };
  const declared = res.headers.get('content-length');
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > capBytes) {
      throw new HttpError(400, `skill file too large: ${url} is ${n} bytes (limit ${capBytes})`);
    }
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await res.arrayBuffer();
  } catch (err) {
    throw mapFetchError(url, err);
  }
  const bytes = Buffer.from(buffer);
  if (bytes.length > capBytes) {
    throw new HttpError(
      400,
      `skill file too large: ${url} is ${bytes.length} bytes (limit ${capBytes})`,
    );
  }
  return { ok: true, status: res.status, bytes };
}

async function fetchGithubJson<T>(
  opts: SkillImportOpts,
  url: string,
): Promise<{ status: number; body: T | null }> {
  const timeoutMs = opts.timeoutMs ?? SKILL_IMPORT_FETCH_TIMEOUT_MS;
  const auth = await githubAuthHeaders(opts, url);
  let res: Awaited<ReturnType<SkillImportFetch>>;
  try {
    res = await opts.fetch(url, {
      headers: { ...GH_HEADERS, ...auth },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw mapFetchError(url, err);
  }
  if (!res.ok) return { status: res.status, body: null };
  try {
    return { status: res.status, body: (await res.json()) as T };
  } catch {
    throw new HttpError(502, `GitHub API returned an unparsable body: ${url}`);
  }
}

function githubApiError(what: string, status: number): HttpError {
  if (status === 404) {
    return new HttpError(400, `GitHub ${what} not found (or private): see the import URL`);
  }
  return new HttpError(502, `GitHub API unavailable (status ${status}) — retry the import later`);
}

interface GhTreeEntry {
  path: string;
  type: string;
  size?: number;
  sha?: string;
}

const GH_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

async function resolveGithubCommit(
  opts: SkillImportOpts,
  owner: string,
  repo: string,
  ref: string,
): Promise<string> {
  const res = await fetchBytes(
    opts,
    `${githubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    1024,
    { accept: 'application/vnd.github.sha' },
  );
  if (!res.ok || res.bytes === null)
    throw githubApiError(`ref ${ref} of ${owner}/${repo}`, res.status === 422 ? 404 : res.status);
  const sha = res.bytes.toString('utf8').trim();
  if (!GH_COMMIT_SHA_RE.test(sha)) {
    throw new HttpError(
      502,
      `GitHub API returned an unexpected commit for ${owner}/${repo}@${ref}`,
    );
  }
  return sha;
}

async function fetchGithubTree(
  opts: SkillImportOpts,
  owner: string,
  repo: string,
  commit: string,
): Promise<{ status: number; body: { truncated?: boolean; tree?: GhTreeEntry[] } | null }> {
  return fetchGithubJson<{ truncated?: boolean; tree?: GhTreeEntry[] }>(
    opts,
    `${githubApiBaseUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(commit)}?recursive=1`,
  );
}

async function collectFromGithubUrl(rawUrl: string, opts: SkillImportOpts): Promise<Collected> {
  const target = parseGithubUrl(rawUrl);
  const encodedOwner = encodeURIComponent(target.owner);
  const encodedRepo = encodeURIComponent(target.repo);
  const meta = await fetchGithubJson<{ default_branch?: unknown }>(
    opts,
    `${githubApiBaseUrl()}/repos/${encodedOwner}/${encodedRepo}`,
  );
  if (meta.status !== 200) throw githubApiError(`repo ${target.owner}/${target.repo}`, meta.status);
  const rawDefaultBranch =
    typeof meta.body?.default_branch === 'string' && meta.body.default_branch !== ''
      ? meta.body.default_branch
      : 'main';
  const ref = target.ref ?? rawDefaultBranch;
  if (!isValidGithubRef(ref)) {
    throw new HttpError(400, `invalid GitHub ref for ${target.owner}/${target.repo}`);
  }
  const commit = await resolveGithubCommit(opts, target.owner, target.repo, ref);
  const tree = await fetchGithubTree(opts, target.owner, target.repo, commit);
  if (tree.status !== 200)
    throw githubApiError(`ref ${ref} of ${target.owner}/${target.repo}`, tree.status);
  if (tree.body?.truncated === true) {
    throw new HttpError(
      400,
      `repository tree too large (GitHub truncated the listing) — cannot import ${target.owner}/${target.repo}@${ref}; import a smaller subdirectory`,
    );
  }
  const prefix = target.subPath === '' ? '' : `${target.subPath}/`;
  const entries = (tree.body?.tree ?? [])
    .filter((e) => e.type === 'blob' && e.path.startsWith(prefix))
    .map((e) => ({ path: e.path.slice(prefix.length), size: e.size ?? 0 }))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (entries.length > SKILL_IMPORT_MAX_FILES) {
    throw new HttpError(
      400,
      `import source has ${entries.length} files (limit ${SKILL_IMPORT_MAX_FILES})`,
    );
  }
  let total = 0;
  for (const entry of entries) {
    if (
      entry.path === '' ||
      entry.path.startsWith('/') ||
      entry.path.includes('\\') ||
      entry.path.includes('\0') ||
      entry.path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      throw new HttpError(400, `invalid file path in GitHub tree: ${entry.path}`);
    }
    assertFileBytes(entry.path, entry.size);
    total += entry.size;
    if (total > MAX_SKILL_TOTAL_BYTES) {
      throw new HttpError(
        400,
        `skill files too large: total ${total} bytes (limit ${MAX_SKILL_TOTAL_BYTES})`,
      );
    }
  }
  const deadline = Date.now() + SKILL_IMPORT_DEADLINE_MS;
  const files: SkillFileBody[] = [];
  const blobs: SkillContentEntry[] = [];
  for (const entry of entries) {
    if (Date.now() > deadline) {
      throw new HttpError(
        504,
        `import deadline exceeded while fetching files from ${target.canonicalUrl}`,
      );
    }
    const encoded = `${prefix}${entry.path}`.split('/').map(encodeURIComponent).join('/');
    const contentsUrl = `${githubApiBaseUrl()}/repos/${target.owner}/${target.repo}/contents/${encoded}?ref=${commit}`;
    const res = await fetchBytes(opts, contentsUrl, MAX_SKILL_FILE_BYTES, {
      accept: 'application/vnd.github.raw',
    });
    if (!res.ok) {
      if (res.status === 404) {
        throw new HttpError(400, `file missing at source: ${entry.path}`);
      }
      throw new HttpError(502, `GitHub file fetch failed (status ${res.status}): ${entry.path}`);
    }
    // biome-ignore lint/style/noNonNullAssertion: res.ok guard above; fetchBytes returns bytes on the ok path
    const bytes = res.bytes!;
    files.push({ path: entry.path, content: decodeUtf8Strict(bytes, entry.path) });
    blobs.push({ path: entry.path, blobSha: gitBlobSha(bytes) });
  }
  return { sourceRef: target.canonicalUrl, files, blobs, commit };
}

const GITHUB_SKILL_DISCOVERY_LIMIT = 50;

function parseGithubRepoParam(rawRepo: string): { owner: string; repo: string } {
  const trimmed = rawRepo.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = parseGithubUrl(trimmed);
    return { owner: parsed.owner, repo: parsed.repo };
  }
  const segments = trimmed.split('/').filter((seg) => seg !== '');
  if (segments.length !== 2) {
    throw new HttpError(400, `invalid GitHub repository: expected <owner>/<repo>, got ${rawRepo}`);
  }
  const owner = segments[0] ?? '';
  const repo = segments[1] ?? '';
  if (!isValidGithubSegment(owner) || !isValidGithubSegment(repo)) {
    throw new HttpError(400, `invalid GitHub repository: ${rawRepo}`);
  }
  return { owner, repo };
}

function skillProblemFromFrontmatter(fm: {
  name?: string;
  description?: string;
}): SkillGithubCandidate['problem'] {
  if (!fm.name) return 'missing-name';
  if (!SKILL_DIR_NAME_RE.test(fm.name)) return 'invalid-name';
  if (!fm.description) return 'missing-description';
  return null;
}

export async function listGithubSkillCandidates(
  opts: SkillImportOpts,
  rawRepo: string,
): Promise<SkillGithubCandidatesResponse> {
  const { owner, repo } = parseGithubRepoParam(rawRepo);
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);
  const meta = await fetchGithubJson<{ default_branch?: unknown }>(
    opts,
    `${githubApiBaseUrl()}/repos/${encodedOwner}/${encodedRepo}`,
  );
  if (meta.status !== 200) throw githubApiError(`repo ${owner}/${repo}`, meta.status);
  const defaultBranch =
    typeof meta.body?.default_branch === 'string' && meta.body.default_branch !== ''
      ? meta.body.default_branch
      : 'main';
  if (!isValidGithubRef(defaultBranch)) {
    throw new HttpError(400, `invalid GitHub ref for ${owner}/${repo}`);
  }
  const tree = await fetchGithubJson<{ truncated?: boolean; tree?: GhTreeEntry[] }>(
    opts,
    `${githubApiBaseUrl()}/repos/${encodedOwner}/${encodedRepo}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
  );
  if (tree.status !== 200)
    throw githubApiError(`ref ${defaultBranch} of ${owner}/${repo}`, tree.status);
  const skillEntries = (tree.body?.tree ?? [])
    .filter(
      (e) =>
        e.type === 'blob' &&
        (e.path === SKILL_ENTRY_FILE || e.path.endsWith(`/${SKILL_ENTRY_FILE}`)),
    )
    .sort((a, b) => a.path.localeCompare(b.path));
  const capped = skillEntries.slice(0, GITHUB_SKILL_DISCOVERY_LIMIT);
  const truncated =
    tree.body?.truncated === true || skillEntries.length > GITHUB_SKILL_DISCOVERY_LIMIT;
  const taken = new Set(scanLocalSkills(opts.skillsDir).map((s) => s.id));
  const candidates: SkillGithubCandidate[] = [];
  for (const entry of capped) {
    const dir =
      entry.path === SKILL_ENTRY_FILE ? '' : entry.path.slice(0, -SKILL_ENTRY_FILE.length - 1);
    const encoded = entry.path.split('/').map(encodeURIComponent).join('/');
    const contentsUrl = `${githubApiBaseUrl()}/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(defaultBranch)}`;
    const res = await fetchBytes(opts, contentsUrl, MAX_SKILL_FILE_BYTES, {
      accept: 'application/vnd.github.raw',
    });
    if (!res.ok || res.bytes === null) continue;
    let content: string;
    try {
      content = decodeUtf8Strict(res.bytes, entry.path);
    } catch {
      continue;
    }
    const fm = parseSkillFrontmatter(content);
    const fallbackName = dir === '' ? repo : (dir.split('/').pop() ?? dir);
    const id = fm.name ?? fallbackName;
    const encodedDir = dir === '' ? '' : `/${dir.split('/').map(encodeURIComponent).join('/')}`;
    const canonicalUrl =
      dir === ''
        ? `https://github.com/${owner}/${repo}`
        : `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(defaultBranch)}${encodedDir}`;
    candidates.push({
      id,
      description: fm.description ?? null,
      path: dir,
      url: canonicalUrl,
      alreadyImported: taken.has(id),
      problem: skillProblemFromFrontmatter(fm),
    });
  }
  return {
    repo: `${owner}/${repo}`,
    defaultBranch,
    candidates,
    truncated,
  };
}

export async function importSkill(
  opts: SkillImportOpts,
  body: ImportSkillBody,
): Promise<SkillRecord> {
  if (
    body.computerSkillId !== undefined &&
    body.localPath === undefined &&
    body.url === undefined
  ) {
    throw new NotFoundError(`skill ${body.computerSkillId}`);
  }
  let collected: Collected;
  let kind: 'localPath' | 'github';
  if (
    body.localPath !== undefined &&
    body.url === undefined &&
    body.computerSkillId === undefined
  ) {
    kind = 'localPath';
    collected = collectFromLocalPath(body.localPath, opts);
  } else if (
    body.url !== undefined &&
    body.localPath === undefined &&
    body.computerSkillId === undefined
  ) {
    kind = 'github';
    collected = await collectFromGithubUrl(body.url, opts);
  } else {
    throw new HttpError(
      400,
      'invalid body: exactly one of localPath, url, or computerSkillId is required',
    );
  }
  const create = assembleCreateBody(
    collected.files,
    // biome-ignore lint/style/noNonNullAssertion: schema xor guarantees exactly one of localPath/url is set, mirrored by the if/else if above
    kind === 'localPath' ? body.localPath! : body.url!,
  );
  const record = createLocalSkill(
    { db: opts.db, skillsDir: opts.skillsDir, teamId: opts.teamId, actor: opts.actor },
    create,
  );
  try {
    await writeSkillSource(opts.skillSourcesPath, {
      skillId: record.id,
      kind,
      ref: collected.sourceRef,
      importedAt: nowMs(),
      refreshedAt: null,
      teamId: opts.teamId,
      ...installedVersion(opts.skillsDir, record.id, collected),
    });
  } catch (err) {
    try {
      rollbackLocalSkillCreate({ db: opts.db, skillsDir: opts.skillsDir }, record.id);
    } catch (rollbackErr) {
      const cause = err instanceof Error ? err.message : String(err);
      const rollbackMessage =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      throw new HttpError(
        500,
        `skill source registration failed (${cause}) and removing the new skill directory failed (${rollbackMessage})`,
      );
    }
    throw err;
  }
  return record;
}

function installedVersion(
  skillsDir: string,
  skillId: string,
  collected: Collected,
): Pick<SkillSourceRecord, 'commit' | 'sourceHash' | 'installedHash' | 'latest'> {
  const resolved = resolveLocalSkill(skillsDir, skillId);
  const sourceHash = skillContentHash(collected.blobs);
  return {
    ...(collected.commit !== undefined ? { commit: collected.commit } : {}),
    sourceHash,
    ...(resolved !== null ? { installedHash: hashSkillDir(resolved.dir) } : {}),
    latest: {
      hash: sourceHash,
      ...(collected.commit !== undefined ? { commit: collected.commit } : {}),
      checkedAt: nowMs(),
    },
  };
}

function skillModifiedError(sid: string, source: SkillSourceRecord): HttpError {
  const why =
    source.installedHash === undefined
      ? 'was imported before Cairn recorded installed files, so local changes cannot be ruled out'
      : 'has local changes';
  return new HttpError(
    409,
    `skill ${JSON.stringify(sid)} ${why}; updating from its source would overwrite them — send replaceModified: true to overwrite`,
    undefined,
    { code: 'skill_modified' },
  );
}

export function isSkillModified(source: SkillSourceRecord, skillDir: string): boolean {
  return (
    source.installedHash !== undefined &&
    !verifySkillIntegrity(skillDir, source.installedHash).intact
  );
}

function mayOverwriteLocalChanges(source: SkillSourceRecord, skillDir: string): boolean {
  return source.installedHash === undefined || isSkillModified(source, skillDir);
}

export async function refreshSkill(
  opts: SkillImportOpts,
  sid: string,
  refreshOpts: { replaceModified?: boolean } = {},
): Promise<SkillRecord> {
  const resolved = resolveLocalSkill(opts.skillsDir, sid);
  if (!resolved) throw new NotFoundError(`skill ${sid}`);
  let insideRoot = false;
  try {
    insideRoot = samePathOrInside(requireRealpath(resolved.dir), realpathOrResolve(opts.skillsDir));
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
  if (!insideRoot) throw new NotFoundError(`skill ${sid}`);
  const source = readSkillSource(opts.skillSourcesPath, sid);
  if (source === null || source.teamId !== opts.teamId) {
    throw new NotFoundError(`skill ${sid}`);
  }
  if (refreshOpts.replaceModified !== true && mayOverwriteLocalChanges(source, resolved.dir)) {
    throw skillModifiedError(sid, source);
  }
  let collected: Collected;
  try {
    if (source.kind === 'localPath') {
      collected = collectFromLocalPath(source.ref, opts);
    } else {
      collected = await collectFromGithubUrl(source.ref, opts);
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 400) {
      throw new HttpError(400, `cannot refresh skill ${JSON.stringify(sid)}: ${err.message}`);
    }
    throw err;
  }
  const update = assembleCreateBody(collected.files, source.ref);
  if (refreshOpts.replaceModified !== true && mayOverwriteLocalChanges(source, resolved.dir)) {
    throw skillModifiedError(sid, source);
  }
  if (update.name !== sid) {
    throw new HttpError(
      409,
      `cannot refresh skill ${JSON.stringify(sid)}: the source skill identity drifted — its frontmatter name is now ${JSON.stringify(update.name)}; import it as a new skill instead`,
    );
  }
  const record = updateLocalSkill(
    { db: opts.db, skillsDir: opts.skillsDir, teamId: opts.teamId, actor: opts.actor },
    sid,
    update,
  );
  await writeSkillSource(opts.skillSourcesPath, {
    ...source,
    teamId: opts.teamId,
    refreshedAt: nowMs(),
    ...installedVersion(opts.skillsDir, sid, collected),
  });
  return record;
}

class GithubRateLimited extends Error {}

export const SKILL_UPDATE_CHECK_MIN_INTERVAL_MS = 10 * 60_000;

export const SKILL_UPDATE_BACKGROUND_CHECK_MS = 24 * 60 * 60_000;

export const SKILL_UPDATE_BACKGROUND_TICK_MS = 60 * 60_000;

async function latestGithubVersion(
  opts: SkillImportOpts,
  source: SkillSourceRecord,
): Promise<SkillSourceLatest | null> {
  const target = parseGithubUrl(source.ref);
  const commit = await resolveGithubCommit(opts, target.owner, target.repo, target.ref ?? 'HEAD');
  if (commit === source.commit && source.sourceHash !== undefined) {
    return { hash: source.sourceHash, commit, checkedAt: nowMs() };
  }
  const tree = await fetchGithubTree(opts, target.owner, target.repo, commit);
  if (tree.status === 403 || tree.status === 429) throw new GithubRateLimited();
  if (tree.status !== 200 || tree.body === null || tree.body.truncated === true) return null;
  const prefix = target.subPath === '' ? '' : `${target.subPath}/`;
  const entries: SkillContentEntry[] = [];
  for (const e of tree.body.tree ?? []) {
    if (e.type !== 'blob' || !e.path.startsWith(prefix)) continue;
    if (typeof e.sha !== 'string') return null;
    entries.push({ path: e.path.slice(prefix.length), blobSha: e.sha });
  }
  if (entries.length === 0) return null;
  return { hash: skillContentHash(entries), commit, checkedAt: nowMs() };
}

async function latestVersionOf(
  opts: SkillImportOpts,
  source: SkillSourceRecord,
): Promise<SkillSourceLatest | null> {
  try {
    if (source.kind === 'localPath') {
      const collected = collectFromLocalPath(source.ref, opts);
      return { hash: skillContentHash(collected.blobs), checkedAt: nowMs() };
    }
    return await latestGithubVersion(opts, source);
  } catch (err) {
    if (err instanceof GithubRateLimited) throw err;
    if (err instanceof HttpError && err.status === 502 && /status (403|429)\b/.test(err.message)) {
      throw new GithubRateLimited();
    }
    return null;
  }
}

const checksInFlight = new Map<string, Promise<void>>();

export function checkSkillUpdates(
  opts: SkillImportOpts,
  checkOpts: { minIntervalMs?: number } = {},
): Promise<void> {
  const key = `${opts.skillSourcesPath}\0${opts.teamId}`;
  const running = checksInFlight.get(key);
  if (running !== undefined) return running;
  const run = runSkillUpdateCheck(opts, checkOpts.minIntervalMs ?? 0).finally(() => {
    checksInFlight.delete(key);
  });
  checksInFlight.set(key, run);
  return run;
}

async function runSkillUpdateCheck(opts: SkillImportOpts, minIntervalMs: number): Promise<void> {
  let githubBlocked = false;
  for (const local of scanLocalSkills(opts.skillsDir)) {
    const source = readSkillSource(opts.skillSourcesPath, local.id);
    if (source === null || source.teamId !== opts.teamId) continue;
    if (source.latest !== undefined && nowMs() - source.latest.checkedAt < minIntervalMs) continue;
    if (source.kind === 'github' && githubBlocked) continue;
    let latest: SkillSourceLatest | null;
    try {
      latest = await latestVersionOf(opts, source);
    } catch (err) {
      if (!(err instanceof GithubRateLimited)) throw err;
      githubBlocked = true;
      continue;
    }
    if (latest === null) continue;
    const current = readSkillSource(opts.skillSourcesPath, local.id);
    if (
      current === null ||
      current.importedAt !== source.importedAt ||
      current.refreshedAt !== source.refreshedAt
    ) {
      continue;
    }
    const legacyBaseline = current.sourceHash === undefined ? hashSkillDir(local.dir) : null;
    const baseline = legacyBaseline === null ? {} : { sourceHash: legacyBaseline };
    const sourceHash = legacyBaseline ?? current.sourceHash;
    const advanceCommit =
      latest.commit !== undefined && latest.hash === sourceHash ? { commit: latest.commit } : {};
    await writeSkillSource(opts.skillSourcesPath, {
      ...current,
      ...baseline,
      ...advanceCommit,
      latest,
    });
  }
}

export function skillSourceStatus(
  skillSourcesPath: string,
  teamId: string,
  skillId: string,
  skillDir: string,
  preloadedSources?: Readonly<Record<string, SkillSourceRecord>>,
): SkillSourceStatus | undefined {
  const source =
    preloadedSources !== undefined
      ? Object.hasOwn(preloadedSources, skillId)
        ? (preloadedSources[skillId] ?? null)
        : null
      : readSkillSource(skillSourcesPath, skillId);
  if (source === null || source.teamId !== teamId) return undefined;
  const updateAvailable =
    source.latest !== undefined &&
    source.sourceHash !== undefined &&
    source.latest.hash !== source.sourceHash;
  const modified = isSkillModified(source, skillDir);
  const localChangesUnknown = source.installedHash === undefined;
  if (source.kind === 'localPath') {
    return { kind: 'localPath', updateAvailable, modified, localChangesUnknown };
  }
  let target: GithubTarget;
  try {
    target = parseGithubUrl(source.ref);
  } catch {
    return { kind: 'github', updateAvailable, modified, localChangesUnknown };
  }
  const repoUrl = `https://github.com/${target.owner}/${target.repo}`;
  const pathSuffix = target.subPath === '' ? '' : `/${target.subPath}`;
  return {
    kind: 'github',
    repo: `${target.owner}/${target.repo}`,
    ...(source.commit !== undefined ? { commit: source.commit } : {}),
    url:
      source.commit !== undefined
        ? `${repoUrl}/tree/${source.commit}${pathSuffix}`
        : target.canonicalUrl,
    updateAvailable,
    modified,
    localChangesUnknown,
  };
}

export async function importSkillFromGit(
  opts: SkillImportOpts,
  input: { repoUrl: string; skillPath?: string; ref?: string; name?: string },
): Promise<SkillRecord> {
  const stage = mkdtempSync(join(tmpdir(), 'cairn-skill-git-'));
  try {
    const cloneArgs = [
      'clone',
      '--depth',
      '1',
      '--single-branch',
      ...(input.ref ? ['--branch', input.ref] : []),
      input.repoUrl,
      stage,
    ];
    await execFileAsync('git', cloneArgs, {
      timeout: opts.timeoutMs ?? SKILL_IMPORT_FETCH_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const { stdout: headSha } = await execFileAsync('git', ['-C', stage, 'rev-parse', 'HEAD'], {
      timeout: 5_000,
    });
    const commit = headSha.trim();
    const skillDir = input.skillPath ? join(stage, input.skillPath) : stage;
    const realStage = requireRealpath(stage);
    const realSkillDir = requireRealpath(skillDir);
    if (!samePathOrInside(realSkillDir, realStage)) {
      throw new HttpError(400, 'invalid skillPath: escapes cloned repository');
    }
    const collected = collectFromLocalPath(realSkillDir, opts);
    collected.commit = commit;
    const entry = collected.files.find((f) => f.path === SKILL_ENTRY_FILE);
    if (!entry) {
      throw new HttpError(400, `cloned repository does not contain ${SKILL_ENTRY_FILE}`);
    }
    const fm = parseSkillFrontmatter(entry.content);
    const skillName = input.name ?? fm.name;
    if (!skillName || !SKILL_DIR_NAME_RE.test(skillName)) {
      throw new HttpError(400, 'invalid or missing skill name in SKILL.md frontmatter');
    }
    const description = fm.description ?? skillName;
    const created = createLocalSkill(opts, {
      name: skillName,
      description,
      files: collected.files,
    });
    const resolved = resolveLocalSkill(opts.skillsDir, created.id);
    const sourceHash = skillContentHash(collected.blobs);
    await writeSkillSource(opts.skillSourcesPath, {
      skillId: created.id,
      kind: 'github',
      ref: input.repoUrl,
      importedAt: nowMs(),
      refreshedAt: null,
      teamId: opts.teamId,
      commit,
      sourceHash,
      ...(resolved !== null ? { installedHash: hashSkillDir(resolved.dir) } : {}),
      latest: { hash: sourceHash, commit, checkedAt: nowMs() },
    });
    return created;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

interface SkillImportContext {
  db: Db;
  secretBox: KeySecretBox;
  skillsDir: string;
  skillSourcesPath: string;
  homeDir: string;
  dataDir: string;
  workspacesDir?: string | undefined;
  reposDir: string;
  attachmentsDir: string;
  logger?: Logger;
  user: { id: string };
  skillImportFetch?: SkillImportFetch;
  skillImportTimeoutMs?: number;
}

export function skillImportOptsOf(ctx: SkillImportContext, teamId: string): SkillImportOpts {
  return {
    db: ctx.db,
    skillsDir: ctx.skillsDir,
    skillSourcesPath: ctx.skillSourcesPath,
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    get workspacesDir() {
      return ctx.workspacesDir;
    },
    reposDir: ctx.reposDir,
    attachmentsDir: ctx.attachmentsDir,
    logger: ctx.logger,
    teamId,
    actor: { type: 'member', id: ctx.user.id },
    fetch: ctx.skillImportFetch ?? globalThis.fetch,
    githubToken: () => userTokenOrNull({ db: ctx.db, box: ctx.secretBox }, teamId),
    ...(ctx.skillImportTimeoutMs !== undefined ? { timeoutMs: ctx.skillImportTimeoutMs } : {}),
  };
}
