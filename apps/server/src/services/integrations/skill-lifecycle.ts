import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArchivedSkill,
  SKILL_ENTRY_FILE,
  SKILL_SOAK_DAYS,
  type SkillLifecycle,
} from '@cairn/shared';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { skillState } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { normalizeTeamMachineIds } from '../machines/team-machines.js';
import {
  DEFAULT_REFLEXION_STALE_MS,
  distillReflexionCandidate,
  type EvaluateReflexionReplayOptions,
  evaluateReflexionReplay,
  gateAndPromoteReflexion,
  isReflexionSkillDir,
  type PruneReflexionOptions,
  type PruneReflexionOutcome,
  pruneReflexionSkillsWithArchiver,
  REFLEXION_ORIGIN_MARKER,
  type ReflexionCandidate,
  type ReflexionDistillInput,
  type ReflexionGateOutcome,
  type ReflexionReplayEvaluator,
  type ReflexionReplayResult,
  type ReflexionVerifyCase,
  type RunReflexionCycleInput,
  type RunReflexionCycleOutcome,
  runReflexionCycle,
} from '../memory/reflexion.js';
import {
  assertCairnWritable,
  invalidateSkillHashCache,
  invalidateSkillScanCache,
  resolveLocalSkill,
  SKILL_ARCHIVE_DIR,
  scanLocalSkills,
} from './skills.js';

export type {
  EvaluateReflexionReplayOptions,
  PruneReflexionOptions,
  PruneReflexionOutcome,
  ReflexionCandidate,
  ReflexionDistillInput,
  ReflexionGateOutcome,
  ReflexionReplayEvaluator,
  ReflexionReplayResult,
  ReflexionVerifyCase,
  RunReflexionCycleInput,
  RunReflexionCycleOutcome,
};
export {
  DEFAULT_REFLEXION_STALE_MS,
  distillReflexionCandidate,
  evaluateReflexionReplay,
  gateAndPromoteReflexion,
  isReflexionSkillDir,
  REFLEXION_ORIGIN_MARKER,
  runReflexionCycle,
};

const ARCHIVE_SUFFIX_SEP = '@';

type StateRow = typeof skillState.$inferSelect;

function stateRows(db: Db, skillIds: readonly string[]): Map<string, StateRow> {
  if (skillIds.length === 0) return new Map();
  return new Map(
    db
      .select()
      .from(skillState)
      .where(inArray(skillState.skillId, [...skillIds]))
      .all()
      .map((row) => [row.skillId, row]),
  );
}

export function recordSkillUses(db: Db, skillIds: readonly string[], at: number): void {
  for (const skillId of new Set(skillIds)) {
    db.insert(skillState)
      .values({ skillId, useCount: 1, lastUsedAt: at, trackedSince: at })
      .onConflictDoUpdate({
        target: skillState.skillId,
        set: { useCount: sql`${skillState.useCount} + 1`, lastUsedAt: at },
      })
      .run();
  }
}

export function recordLocalSkillUses(
  db: Db,
  skillsDir: string,
  loaded: readonly { name: string; denied: boolean }[],
  at: number,
): void {
  const names = loaded.filter((fact) => !fact.denied).map((fact) => fact.name);
  if (names.length === 0) return;
  const skills = scanLocalSkills(skillsDir);
  const ids = new Map([
    ...skills.map((skill) => [skill.dirName, skill.id] as const),
    ...skills.map((skill) => [skill.id, skill.id] as const),
  ]);
  recordSkillUses(
    db,
    names.flatMap((name) => ids.get(name) ?? []),
    at,
  );
}

export function setSkillLocked(
  db: Db,
  skillsDir: string,
  skillId: string,
  locked: boolean,
  at: number,
): void {
  if (resolveLocalSkill(skillsDir, skillId) === null) throw new NotFoundError(`skill ${skillId}`);
  db.insert(skillState)
    .values({ skillId, locked, trackedSince: at })
    .onConflictDoUpdate({
      target: skillState.skillId,
      set: locked ? { locked } : { locked, trackedSince: at },
    })
    .run();
}

export function setSkillState(
  db: Db,
  skillsDir: string,
  teamId: string,
  skillId: string,
  patch: { enabled?: boolean | undefined; machineIds?: readonly string[] | null | undefined },
  at: number,
): void {
  if (resolveLocalSkill(skillsDir, skillId) === null) throw new NotFoundError(`skill ${skillId}`);
  const normalizedMachineIds = normalizeTeamMachineIds(db, teamId, patch.machineIds);
  const existing = db
    .select({ skillId: skillState.skillId })
    .from(skillState)
    .where(eq(skillState.skillId, skillId))
    .get();
  if (existing) {
    db.update(skillState)
      .set({
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(normalizedMachineIds !== undefined ? { machineIds: normalizedMachineIds } : {}),
      })
      .where(eq(skillState.skillId, skillId))
      .run();
  } else {
    db.insert(skillState)
      .values({
        skillId,
        useCount: 0,
        lastUsedAt: null,
        locked: false,
        trackedSince: at,
        archivedAt: null,
        archivedDir: null,
        enabled: patch.enabled ?? true,
        origin: 'cairn',
        sourceHarness: null,
        sourceMachineId: null,
        machineIds: normalizedMachineIds ?? null,
      })
      .run();
  }
}

export function skillLifecycles(
  db: Db,
  skills: readonly { id: string; dir: string; isReflexion?: boolean }[],
  now: number = Date.now(),
  preloadedState?: ReadonlyMap<string, StateRow>,
): Map<string, SkillLifecycle> {
  const state =
    preloadedState ??
    stateRows(
      db,
      skills.map((skill) => skill.id),
    );
  return new Map(
    skills.map((skill) => {
      const row = state.get(skill.id);
      const locked = row?.locked === true;
      const managed = skill.isReflexion ?? isReflexionSkillDir(skill.dir);
      const anchor = row?.lastUsedAt ?? row?.trackedSince ?? null;
      const archivesAt =
        managed && !locked && anchor !== null ? anchor + DEFAULT_REFLEXION_STALE_MS : null;
      const staleSince = archivesAt !== null && now >= archivesAt ? archivesAt : null;
      const trackedSince = row?.trackedSince ?? now;
      const elapsedDays = Math.max(0, Math.floor((now - trackedSince) / (24 * 60 * 60 * 1000)));
      const soak = managed
        ? {
            status: (locked
              ? 'locked'
              : elapsedDays >= SKILL_SOAK_DAYS
                ? 'graduated'
                : 'soaking') as 'locked' | 'graduated' | 'soaking',
            elapsedDays,
            targetDays: SKILL_SOAK_DAYS,
            trackedSince,
          }
        : undefined;
      return [
        skill.id,
        {
          useCount: row?.useCount ?? 0,
          lastUsedAt: row?.lastUsedAt ?? null,
          locked,
          managed,
          staleSince,
          archivesAt,
          ...(soak !== undefined ? { soak } : {}),
        },
      ];
    }),
  );
}

function archiveRoot(skillsDir: string): string {
  return join(skillsDir, SKILL_ARCHIVE_DIR);
}

export function archiveSkill(
  db: Db,
  skillsDir: string,
  skill: { id: string; dir: string; dirName: string },
  now: number,
): void {
  assertCairnWritable(skill.dir);
  const root = archiveRoot(skillsDir);
  mkdirSync(root, { recursive: true });
  const folder = existsSync(join(root, skill.dirName))
    ? `${skill.dirName}${ARCHIVE_SUFFIX_SEP}${now}`
    : skill.dirName;
  const existing = db
    .select({
      archivedAt: skillState.archivedAt,
      archivedDir: skillState.archivedDir,
    })
    .from(skillState)
    .where(eq(skillState.skillId, skill.id))
    .get();
  db.insert(skillState)
    .values({
      skillId: skill.id,
      trackedSince: now,
      archivedAt: now,
      archivedDir: folder,
    })
    .onConflictDoUpdate({
      target: skillState.skillId,
      set: { archivedAt: now, archivedDir: folder },
    })
    .run();
  try {
    renameSync(skill.dir, join(root, folder));
  } catch (error) {
    if (existing === undefined) {
      db.delete(skillState).where(eq(skillState.skillId, skill.id)).run();
    } else {
      db.update(skillState)
        .set({ archivedAt: existing.archivedAt, archivedDir: existing.archivedDir })
        .where(eq(skillState.skillId, skill.id))
        .run();
    }
    throw error;
  }
  invalidateSkillScanCache(skillsDir);
  invalidateSkillHashCache(skill.dir);
}

export function listArchivedSkills(db: Db, skillsDir: string): ArchivedSkill[] {
  return db
    .select()
    .from(skillState)
    .where(isNotNull(skillState.archivedAt))
    .all()
    .flatMap((row) => {
      if (row.archivedAt === null || row.archivedDir === null) return [];
      let content: string;
      try {
        content = readFileSync(
          join(archiveRoot(skillsDir), row.archivedDir, SKILL_ENTRY_FILE),
          'utf8',
        );
      } catch {
        return [];
      }
      const fm = parseSkillFrontmatter(content);
      return [
        {
          id: row.skillId,
          name: fm.name ?? row.skillId,
          description: fm.description ?? null,
          archivedAt: row.archivedAt,
        },
      ];
    })
    .sort((a, b) => b.archivedAt - a.archivedAt);
}

export function restoreArchivedSkill(
  db: Db,
  skillsDir: string,
  skillId: string,
  now: number,
): void {
  const row = db.select().from(skillState).where(eq(skillState.skillId, skillId)).get();
  if (row?.archivedAt == null || row.archivedDir === null) {
    throw new NotFoundError(`archived skill ${skillId}`);
  }
  const source = join(archiveRoot(skillsDir), row.archivedDir);
  if (!existsSync(source)) throw new NotFoundError(`archived skill ${skillId}`);
  const dirName = row.archivedDir.split(ARCHIVE_SUFFIX_SEP)[0] ?? row.archivedDir;
  const target = join(skillsDir, dirName);
  if (existsSync(target) || scanLocalSkills(skillsDir).some((skill) => skill.id === skillId)) {
    throw new HttpError(
      409,
      `a skill named ${skillId} already exists; rename or delete it before restoring the archived copy`,
    );
  }
  assertCairnWritable(target);
  renameSync(source, target);
  invalidateSkillScanCache(skillsDir);
  invalidateSkillHashCache(target);
  db.update(skillState)
    .set({ archivedAt: null, archivedDir: null, trackedSince: now })
    .where(eq(skillState.skillId, skillId))
    .run();
}

export function pruneReflexionSkills(
  db: Db,
  skillsDir: string,
  now: number = Date.now(),
  opts: PruneReflexionOptions = {},
): PruneReflexionOutcome {
  return pruneReflexionSkillsWithArchiver(db, skillsDir, archiveSkill, now, opts);
}
