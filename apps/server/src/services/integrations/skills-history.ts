import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type SkillRecord, skillRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { skillAudit, skillState } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { samePathOrInside } from '../../lib/local-source.js';
import {
  assertCairnWritable,
  invalidateSkillScanCache,
  listSkillFiles,
  resolveLocalSkill,
} from './skills-discovery.js';
import { invalidateSkillHashCache } from './skills-integrity.js';

const HISTORY_DIR_NAME = '.history';
const SNAPSHOT_META_FILE = '.snapshot.json';
const MAX_SNAPSHOTS_PER_SKILL = 20;
const VERSION_ID_RE = /^v-[0-9]+-[a-f0-9]{6}$/;

export interface SkillVersionSummary {
  readonly versionId: string;
  readonly createdAt: number;
  readonly fileNames: readonly string[];
}

export interface RollbackSkillResult extends SkillRecord {
  readonly rolledBackTo: string;
  readonly backupVersionId: string;
}

function assertSafeSegment(value: string, label: string): void {
  if (
    value === '' ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\')
  ) {
    throw new HttpError(400, `invalid ${label}: ${value}`);
  }
}

function historySkillRoot(skillsDir: string, skillId: string): string {
  assertSafeSegment(skillId, 'skillId');
  const root = resolve(skillsDir, HISTORY_DIR_NAME);
  const target = resolve(root, skillId);
  if (!samePathOrInside(target, root) || target === root) {
    throw new HttpError(400, `invalid skillId: ${skillId}`);
  }
  return target;
}

function copySkillFiles(srcDir: string, destDir: string, fileNames: readonly string[]): number {
  let totalBytes = 0;
  for (const rel of fileNames) {
    const src = join(srcDir, rel);
    const dst = join(destDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    const st = statSync(src);
    totalBytes += st.size;
    if ((st.mode & 0o111) !== 0) {
      chmodSync(dst, 0o755);
    }
  }
  return totalBytes;
}

function pruneOldSnapshots(skillHistoryDir: string): void {
  if (!existsSync(skillHistoryDir)) return;
  const entries = readdirSync(skillHistoryDir)
    .filter((name) => VERSION_ID_RE.test(name))
    .sort()
    .reverse();
  for (const stale of entries.slice(MAX_SNAPSHOTS_PER_SKILL)) {
    rmSync(join(skillHistoryDir, stale), { recursive: true, force: true });
  }
}

export function snapshotSkillBeforeUpdate(
  skillsDir: string,
  skillDir: string,
  skillId: string,
  createdAt = nowMs(),
): SkillVersionSummary {
  const skillHistoryDir = historySkillRoot(skillsDir, skillId);
  const versionId = `v-${createdAt}-${randomBytes(3).toString('hex')}`;
  const versionDir = join(skillHistoryDir, versionId);
  mkdirSync(versionDir, { recursive: true });
  const fileNames = listSkillFiles(skillDir);
  copySkillFiles(skillDir, versionDir, fileNames);
  const meta: SkillVersionSummary = { versionId, createdAt, fileNames };
  writeFileSync(join(versionDir, SNAPSHOT_META_FILE), JSON.stringify(meta, null, 2), 'utf8');
  pruneOldSnapshots(skillHistoryDir);
  return meta;
}

export function listSkillVersions(skillsDir: string, skillId: string): SkillVersionSummary[] {
  const skillHistoryDir = historySkillRoot(skillsDir, skillId);
  if (!existsSync(skillHistoryDir)) return [];
  const entries = readdirSync(skillHistoryDir).filter((name) => VERSION_ID_RE.test(name));
  const out: SkillVersionSummary[] = [];
  for (const versionId of entries) {
    const versionDir = join(skillHistoryDir, versionId);
    const metaPath = join(versionDir, SNAPSHOT_META_FILE);
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<SkillVersionSummary>;
        if (typeof parsed.createdAt === 'number' && Array.isArray(parsed.fileNames)) {
          out.push({
            versionId,
            createdAt: parsed.createdAt,
            fileNames: parsed.fileNames.filter((f): f is string => typeof f === 'string'),
          });
          continue;
        }
      } catch {}
    }
    const tsPart = Number(versionId.split('-')[1] ?? '0');
    out.push({
      versionId,
      createdAt: Number.isFinite(tsPart) ? tsPart : 0,
      fileNames: listSkillFiles(versionDir).filter((f) => f !== SNAPSHOT_META_FILE),
    });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt || b.versionId.localeCompare(a.versionId));
}

export function rollbackLocalSkill(
  opts: {
    db: Db;
    skillsDir: string;
    teamId: string;
    actor: { type: 'member' | 'agent'; id: string };
  },
  skillId: string,
  versionId: string,
): RollbackSkillResult {
  const resolved = resolveLocalSkill(opts.skillsDir, skillId);
  if (!resolved) throw new NotFoundError(`skill ${skillId}`);
  if (!VERSION_ID_RE.test(versionId)) {
    throw new HttpError(400, `invalid versionId: ${versionId}`);
  }
  if (opts.actor.type === 'agent') {
    const lockRow = opts.db
      .select({ locked: skillState.locked })
      .from(skillState)
      .where(eq(skillState.skillId, resolved.skill.id))
      .get();
    if (lockRow?.locked) {
      throw new HttpError(403, `skill ${skillId} is locked against agent edits`);
    }
  }
  if (lstatSync(resolved.dir).isSymbolicLink()) {
    throw new HttpError(409, `skill ${skillId} is a symlink; edit it at its source`);
  }
  assertCairnWritable(resolved.dir);
  const versionDir = join(historySkillRoot(opts.skillsDir, resolved.skill.id), versionId);
  if (!existsSync(versionDir)) {
    throw new NotFoundError(`skill version ${versionId}`);
  }
  const snapshotFiles = listSkillFiles(versionDir).filter((f) => f !== SNAPSHOT_META_FILE);
  if (snapshotFiles.length === 0) {
    throw new NotFoundError(`skill version ${versionId}`);
  }
  const backup = snapshotSkillBeforeUpdate(opts.skillsDir, resolved.dir, resolved.skill.id);
  let bytes = 0;
  try {
    for (const entry of readdirSync(resolved.dir)) {
      rmSync(join(resolved.dir, entry), { recursive: true, force: true });
    }
    bytes = copySkillFiles(versionDir, resolved.dir, snapshotFiles);
  } finally {
    invalidateSkillScanCache(opts.skillsDir);
    invalidateSkillHashCache(resolved.dir);
  }
  const restored = resolveLocalSkill(opts.skillsDir, resolved.skill.id);
  opts.db
    .insert(skillAudit)
    .values({
      id: newRecordId(),
      skillId: resolved.skill.id,
      actorType: opts.actor.type,
      actorId: opts.actor.id,
      action: 'update',
      bytes,
      createdAt: nowMs(),
    })
    .run();
  const record = skillRecordSchema.parse({
    id: restored?.skill.id ?? resolved.skill.id,
    teamId: opts.teamId,
    name: restored?.skill.name ?? resolved.skill.name,
    description: restored?.skill.description ?? resolved.skill.description,
  });
  return {
    ...record,
    rolledBackTo: versionId,
    backupVersionId: backup.versionId,
  };
}
