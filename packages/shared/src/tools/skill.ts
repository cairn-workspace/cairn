import { z } from 'zod';
import { epochMs, nonBlankText, recordId } from '../protocol/common.js';

export const SKILL_ENTRY_FILE = 'SKILL.md';

export const MAX_SKILL_DESCRIPTION_CHARS = 1024;

export const MAX_SKILL_FILE_BYTES = 512_000;

export const MAX_SYNC_SKILL_FILE_BYTES = 262_144;

export const MAX_SKILL_TOTAL_BYTES = 2_000_000;

export const MAX_COMPUTER_SKILL_FILES = 256;

export const MAX_COMPUTER_SKILLS = 300;

export const skillSourceStatusSchema = z.object({
  kind: z.enum(['github', 'localPath']),
  repo: z.string().optional(),
  commit: z.string().optional(),
  url: z.string().optional(),
  updateAvailable: z.boolean(),
  modified: z.boolean(),
  localChangesUnknown: z.boolean(),
});
export type SkillSourceStatus = z.infer<typeof skillSourceStatusSchema>;

export const SKILL_STALE_AFTER_DAYS = 30;
export const SKILL_ARCHIVE_AFTER_DAYS = 90;
export const SKILL_SOAK_DAYS = 7;

export const skillSoakStatusSchema = z.object({
  status: z.enum(['soaking', 'graduated', 'locked']),
  elapsedDays: z.number().int().nonnegative(),
  targetDays: z.number().int().positive(),
  trackedSince: epochMs,
});
export type SkillSoakStatus = z.infer<typeof skillSoakStatusSchema>;

export const skillLifecycleSchema = z.object({
  useCount: z.number().int().nonnegative(),
  lastUsedAt: epochMs.nullable(),
  locked: z.boolean(),
  managed: z.boolean(),
  staleSince: epochMs.nullable(),
  archivesAt: epochMs.nullable(),
  soak: skillSoakStatusSchema.optional(),
});
export type SkillLifecycle = z.infer<typeof skillLifecycleSchema>;

export const skillRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  name: z.string(),
  description: z.string().nullable(),
  computerName: z.string().optional(),
  enabled: z.boolean().optional(),
  origin: z.enum(['cairn', 'local']).optional(),
  sourceHarness: z.string().nullable().optional(),
  sourceMachineId: recordId.nullable().optional(),
  machineIds: z.array(recordId).nullable().optional(),
  source: skillSourceStatusSchema.optional(),
  lifecycle: skillLifecycleSchema.optional(),
});

export const refreshSkillBodySchema = z.object({
  replaceModified: z.boolean().optional(),
});
export type SkillRecord = z.infer<typeof skillRecordSchema>;

export const archivedSkillSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().nullable(),
  archivedAt: epochMs,
});
export type ArchivedSkill = z.infer<typeof archivedSkillSchema>;

export const lockSkillBodySchema = z.object({ locked: z.boolean() });
export const patchSkillStateBodySchema = z.object({
  enabled: z.boolean().optional(),
  machineIds: z.array(recordId).nullable().optional(),
});
export type PatchSkillStateBody = z.infer<typeof patchSkillStateBodySchema>;
export type LockSkillBody = z.infer<typeof lockSkillBodySchema>;

export const skillFileBodySchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  executable: z.boolean().optional(),
});
export type SkillFileBody = z.infer<typeof skillFileBodySchema>;

export const createSkillBodySchema = z.object({
  name: nonBlankText,
  description: nonBlankText.max(MAX_SKILL_DESCRIPTION_CHARS),
  files: z.array(skillFileBodySchema).min(1),
});
export type CreateSkillBody = z.infer<typeof createSkillBodySchema>;

export const updateSkillBodySchema = createSkillBodySchema;
export type UpdateSkillBody = CreateSkillBody;

export const updateSkillToolParamsSchema = updateSkillBodySchema.extend({
  skillId: z.string().min(1),
});
export type UpdateSkillToolParams = z.infer<typeof updateSkillToolParamsSchema>;

export const importSkillBodySchema = z
  .object({
    localPath: nonBlankText.optional(),
    url: nonBlankText.optional(),
    computerSkillId: nonBlankText.optional(),
  })
  .refine(
    (b) =>
      [b.localPath, b.url, b.computerSkillId].filter((value) => value !== undefined).length === 1,
    {
      message: 'invalid body: exactly one of localPath, url, or computerSkillId is required',
    },
  );
export type ImportSkillBody = z.infer<typeof importSkillBodySchema>;

export const skillGithubCandidateSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
  path: z.string(),
  url: z.string(),
  alreadyImported: z.boolean(),
  problem: z.enum(['missing-name', 'invalid-name', 'missing-description']).nullable(),
});
export type SkillGithubCandidate = z.infer<typeof skillGithubCandidateSchema>;

export const skillGithubCandidatesResponseSchema = z.object({
  repo: z.string(),
  defaultBranch: z.string(),
  candidates: z.array(skillGithubCandidateSchema),
  truncated: z.boolean(),
});
export type SkillGithubCandidatesResponse = z.infer<typeof skillGithubCandidatesResponseSchema>;

export const SKILL_DIR_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const SKILL_PAGE_COPY = {
  empty: '尚无技能',
} as const;
