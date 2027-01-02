import {
  GIT_SHA40_RE,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillFileBody,
  type SkillGithubCandidate,
  type SkillGithubCandidatesResponse,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { HttpError } from '../../lib/errors.js';
import { githubApiBaseUrl } from '../../lib/github-api-base.js';
import { nowMs } from '../../lib/ids.js';
import {
  gitBlobSha,
  type SkillContentEntry,
  type SkillSourceLatest,
  type SkillSourceRecord,
  skillContentHash,
} from '../skill-source-store.js';
import { scanLocalSkills } from '../skills.js';
import {
  assertFileBytes,
  type Collected,
  decodeUtf8Strict,
  SKILL_IMPORT_DEADLINE_MS,
  SKILL_IMPORT_FETCH_TIMEOUT_MS,
  SKILL_IMPORT_MAX_FILES,
  type SkillImportFetch,
  type SkillImportOpts,
} from './types-and-local.js';

const GH_USER_AGENT = 'cairn-skill-import';
const GH_HEADERS: Record<string, string> = {
  'user-agent': GH_USER_AGENT,
  accept: 'application/vnd.github+json',
};

export interface GithubTarget {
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

export function parseGithubUrl(raw: string): GithubTarget {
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

const GH_COMMIT_SHA_RE = GIT_SHA40_RE;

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

export async function collectFromGithubUrl(
  rawUrl: string,
  opts: SkillImportOpts,
): Promise<Collected> {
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
  const treeEntries = tree.body?.tree ?? [];
  let effectiveSubPath = target.subPath;
  let effectiveSourceRef = target.canonicalUrl;
  if (
    effectiveSubPath === '' &&
    !treeEntries.some((e) => e.type === 'blob' && e.path === SKILL_ENTRY_FILE)
  ) {
    const candidateDirs = [
      ...new Set(
        treeEntries
          .filter((e) => e.type === 'blob' && e.path.endsWith(`/${SKILL_ENTRY_FILE}`))
          .map((e) => e.path.slice(0, -SKILL_ENTRY_FILE.length - 1)),
      ),
    ].sort();
    if (candidateDirs.length === 1 && candidateDirs[0] !== undefined) {
      effectiveSubPath = candidateDirs[0];
      effectiveSourceRef = `https://github.com/${target.owner}/${target.repo}/tree/${ref}/${effectiveSubPath}`;
    } else if (candidateDirs.length > 1) {
      throw new HttpError(
        400,
        `multiple skills found in ${target.owner}/${target.repo} (${candidateDirs.slice(0, 8).join(', ')}); import a specific skill subdirectory URL`,
      );
    }
  }
  const prefix = effectiveSubPath === '' ? '' : `${effectiveSubPath}/`;
  const entries = treeEntries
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
    const bytes = res.bytes!;
    files.push({ path: entry.path, content: decodeUtf8Strict(bytes, entry.path) });
    blobs.push({ path: entry.path, blobSha: gitBlobSha(bytes) });
  }
  return { sourceRef: effectiveSourceRef, files, blobs, commit };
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

export class GithubRateLimited extends Error {}

export async function latestGithubVersion(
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
