import type { Db } from '../db/client.js';
import {
  type LocalSkill,
  type ScannedLocalSkill,
  scanLocalSkills,
  scanLocalSkillsWithMeta,
} from './skills-discovery.js';

export {
  createLocalSkill,
  deleteLocalSkill,
  listLocalSkillVersions,
  rollbackLocalSkill,
  rollbackLocalSkillCreate,
  SKILL_ARCHIVE_DIR,
  type SkillAuditActor,
  updateLocalSkill,
} from './skills-crud.js';
export {
  assertCairnWritable,
  invalidateSkillScanCache,
  type LocalSkill,
  listSkillFiles,
  pathsOverlap,
  readSkillFile,
  resolveLocalSkill,
  type ScannedLocalSkill,
  scanLocalSkills,
  scanLocalSkillsWithMeta,
  scanSkillsRoot,
  sharedAgentSkillRoots,
} from './skills-discovery.js';
export {
  hashSkillDir,
  hashSkillDirForSync,
  invalidateSkillHashCache,
  invalidateSkillHashCacheUnder,
  verifySkillIntegrity,
} from './skills-integrity.js';

export interface SkillsSource {
  db: Db;
  skillsDir: string;
  dataDir?: string | undefined;
}

export interface TeamSkill extends LocalSkill {
  computerName?: string;
}

export interface ScannedTeamSkill extends ScannedLocalSkill {
  computerName?: string;
}

export function scanTeamSkills(deps: SkillsSource, opts: { strict?: boolean } = {}): TeamSkill[] {
  return scanLocalSkills(deps.skillsDir, opts);
}

export function scanTeamSkillsWithMeta(
  deps: SkillsSource,
  opts: { strict?: boolean } = {},
): ScannedTeamSkill[] {
  return scanLocalSkillsWithMeta(deps.skillsDir, opts);
}

export function resolveTeamSkill(
  deps: SkillsSource,
  id: string,
): { skill: TeamSkill; dir: string } | null {
  if (id === '' || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return null;
  const skill = scanTeamSkills(deps).find((s) => s.id === id);
  return skill === undefined ? null : { skill, dir: skill.dir };
}
