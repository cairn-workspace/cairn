import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  type ImportSkillBody,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillRecord,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { HttpError } from '../../../lib/errors.js';
import { nowMs } from '../../../lib/ids.js';
import { realpathOrResolve, requireRealpath, samePathOrInside } from '../../../lib/local-source.js';
import { NotFoundError } from '../../tasks/builds.js';
import { readSkillSource, skillContentHash, writeSkillSource } from '../skill-source-store.js';
import {
  createLocalSkill,
  hashSkillDir,
  resolveLocalSkill,
  rollbackLocalSkillCreate,
  updateLocalSkill,
} from '../skills.js';
import { collectFromGithubUrl } from './github.js';
import {
  assembleCreateBody,
  type Collected,
  collectFromLocalPath,
  SKILL_IMPORT_FETCH_TIMEOUT_MS,
  type SkillImportOpts,
} from './types-and-local.js';
import { installedVersion, mayOverwriteLocalChanges, skillModifiedError } from './update-checks.js';

const execFileAsync = promisify(execFile);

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
