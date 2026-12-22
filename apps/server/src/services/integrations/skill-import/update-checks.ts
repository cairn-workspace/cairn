import type { SkillSourceStatus } from '@cairn/shared';
import { HttpError } from '../../../lib/errors.js';
import { nowMs } from '../../../lib/ids.js';
import {
  readSkillSource,
  type SkillSourceLatest,
  type SkillSourceRecord,
  skillContentHash,
  writeSkillSource,
} from '../skill-source-store.js';
import {
  hashSkillDir,
  resolveLocalSkill,
  scanLocalSkills,
  verifySkillIntegrity,
} from '../skills.js';
import {
  GithubRateLimited,
  type GithubTarget,
  latestGithubVersion,
  parseGithubUrl,
} from './github.js';
import { type Collected, collectFromLocalPath, type SkillImportOpts } from './types-and-local.js';

export function installedVersion(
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

export function skillModifiedError(sid: string, source: SkillSourceRecord): HttpError {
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

function isSkillModified(source: SkillSourceRecord, skillDir: string): boolean {
  return (
    source.installedHash !== undefined &&
    !verifySkillIntegrity(skillDir, source.installedHash).intact
  );
}

export function mayOverwriteLocalChanges(source: SkillSourceRecord, skillDir: string): boolean {
  return source.installedHash === undefined || isSkillModified(source, skillDir);
}

export const SKILL_UPDATE_CHECK_MIN_INTERVAL_MS = 10 * 60_000;

export const SKILL_UPDATE_BACKGROUND_CHECK_MS = 24 * 60 * 60_000;

export const SKILL_UPDATE_BACKGROUND_TICK_MS = 60 * 60_000;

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
