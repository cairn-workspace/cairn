import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ImportSkillBody, SkillRecord } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { realpathOrResolve, requireRealpath, samePathOrInside } from '../../lib/local-source.js';
import { NotFoundError } from '../../services/tasks/builds.js';
import { readSkillSource, writeSkillSource } from '../skill-source-store.js';
import {
  createLocalSkill,
  resolveLocalSkill,
  rollbackLocalSkillCreate,
  updateLocalSkill,
} from '../skills.js';
import { collectFromGithubUrl } from './github.js';
import {
  assembleCreateBody,
  type Collected,
  collectFromLocalPath,
  type SkillImportOpts,
} from './types-and-local.js';
import { installedVersion, mayOverwriteLocalChanges, skillModifiedError } from './update-checks.js';

const _execFileAsync = promisify(execFile);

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
    kind === 'localPath' ? (body.localPath ?? '') : (body.url ?? ''),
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
