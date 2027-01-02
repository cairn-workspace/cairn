import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { CANONICAL_PROJECT_SKILL_DIR, OAR_HARNESS_CONFIG_LOCATIONS } from '@cairn/oar-runtime';
import {
  type CreateSkillBody,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_ENTRY_FILE,
  type SkillFileBody,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import type { Logger } from 'pino';
import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import {
  assertSourceOutsideCairnDirs,
  requireRealpath,
  samePathOrInside,
} from '../../lib/local-source.js';
import type { KeySecretBox } from '../../lib/secret-box.js';
import { userTokenOrNull } from '../github-connection.js';
import { gitBlobSha, type SkillContentEntry } from '../skill-source-store.js';
import type { SkillAuditActor } from '../skills.js';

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

export interface Collected {
  sourceRef: string;
  files: SkillFileBody[];
  blobs: SkillContentEntry[];
  commit?: string;
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
export function decodeUtf8Strict(bytes: Buffer, label: string): string {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    throw new HttpError(
      400,
      `skill file is not valid UTF-8 text (binary files are not importable through this channel): ${label}`,
    );
  }
}

export function assertFileBytes(label: string, size: number): void {
  if (size > MAX_SKILL_FILE_BYTES) {
    throw new HttpError(
      400,
      `skill file too large: ${label} is ${size} bytes (limit ${MAX_SKILL_FILE_BYTES})`,
    );
  }
}

export function assembleCreateBody(files: SkillFileBody[], sourceLabel: string): CreateSkillBody {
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

export function collectFromLocalPath(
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
  if (!existsSync(join(real, SKILL_ENTRY_FILE))) {
    const repoSkillRoots = [
      ...new Set([
        CANONICAL_PROJECT_SKILL_DIR,
        ...Object.values(OAR_HARNESS_CONFIG_LOCATIONS).flatMap((loc) =>
          loc.skillDirs.filter((dir) => !dir.startsWith('~/')),
        ),
        'skills',
      ]),
    ];
    const seenRealDirs = new Set<string>();
    const candidates: Array<{ relDir: string; realDir: string }> = [];
    for (const parentRel of repoSkillRoots) {
      const parentAbs = join(real, parentRel);
      let entries: Dirent[];
      try {
        entries = readdirSync(parentAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const candidatePath = join(parentAbs, entry.name);
        if (!existsSync(join(candidatePath, SKILL_ENTRY_FILE))) continue;
        let candidateReal: string;
        try {
          candidateReal = realpathSync.native(candidatePath);
        } catch {
          continue;
        }
        if (!samePathOrInside(candidateReal, real)) continue;
        if (seenRealDirs.has(candidateReal)) continue;
        seenRealDirs.add(candidateReal);
        candidates.push({
          relDir: relative(real, candidateReal).split(sep).join('/'),
          realDir: candidateReal,
        });
      }
    }
    candidates.sort((a, b) => a.relDir.localeCompare(b.relDir));
    if (candidates.length === 1 && candidates[0] !== undefined) {
      real = candidates[0].realDir;
    } else if (candidates.length > 1) {
      throw new HttpError(
        400,
        `multiple skills found in ${rawPath} (${candidates.map((c) => c.relDir).join(', ')}); import a specific skill directory`,
      );
    }
  }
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
