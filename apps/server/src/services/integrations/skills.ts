import type { Db } from '../../db/client.js';
import {
  type LocalSkill,
  type ScannedLocalSkill,
  scanLocalSkills,
  scanLocalSkillsWithMeta,
} from './skills-discovery.js';

export {
  createLocalSkill,
  type DeleteSkillOpts,
  deleteLocalSkill,
  listLocalSkillVersions,
  MAX_SKILL_HISTORY_VERSIONS,
  type RollbackSkillResult,
  rollbackLocalSkill,
  rollbackLocalSkillCreate,
  SKILL_ARCHIVE_DIR,
  SKILL_HISTORY_DIR,
  type SkillAuditActor,
  type SkillVersionSummary,
  updateLocalSkill,
} from './skills-crud.js';
export {
  assertCairnWritable,
  type DiscoveredSkill,
  invalidateSkillScanCache,
  type LocalSkill,
  listSkillFiles,
  pathsOverlap,
  readSkillFile,
  resolveLocalSkill,
  type ScannedLocalSkill,
  type SkillOrigin,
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
  type SkillIntegrityResult,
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

export interface SkillDocument {
  id: string;
  name: string;
  description: string | null;
  path: string;
  content: string;
  files: string[];
}

export function filterKnownSkillIds(source: SkillsSource, ids: string[]): string[] {
  const known = new Set(scanTeamSkills(source).map((s) => s.id));
  return ids.filter((id) => known.has(id));
}
