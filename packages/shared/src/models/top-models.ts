import { z } from 'zod';
import { nonBlankText, ROLE_NOTE_MAX, ROLE_TAGS_MAX, roleTagSchema } from '../protocol/common.js';
import { serviceTierSchema } from './fast-mode.js';
import { modelRefSchema } from './model-source.js';
import { thinkingLevelSchema } from './thinking-levels.js';

export const roleNoteSourceSchema = z.enum(['auto', 'manual']);
export type RoleNoteSource = z.infer<typeof roleNoteSourceSchema>;

export const topModelSchema = modelRefSchema.extend({
  provider: nonBlankText,
  modelId: nonBlankText,
  thinkingLevel: thinkingLevelSchema.nullable(),
  serviceTier: serviceTierSchema.nullable().optional(),
  roleNote: z.string().trim().max(ROLE_NOTE_MAX).nullable().optional(),
  roleNoteSource: roleNoteSourceSchema.optional(),
  tags: z.array(roleTagSchema).max(ROLE_TAGS_MAX).optional(),
});
export type TopModel = z.infer<typeof topModelSchema>;

export const topModelsSchema = z.array(topModelSchema).superRefine((models, ctx) => {
  const seen = new Set<string>();
  for (const [index, model] of models.entries()) {
    const key = JSON.stringify([model.provider, model.modelId]);
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: [index], message: 'duplicate model' });
    }
    seen.add(key);
  }
});

export const topModelsOrganizeTriggerSchema = z.enum(['manual', 'periodic']);
export type TopModelsOrganizeTrigger = z.infer<typeof topModelsOrganizeTriggerSchema>;

export const topModelsOrganizeStatusSchema = z.enum(['running', 'completed', 'failed']);
export type TopModelsOrganizeStatus = z.infer<typeof topModelsOrganizeStatusSchema>;

export const topModelsOrganizeJobSummarySchema = z.object({
  jobId: z.string().min(1).max(128),
  status: topModelsOrganizeStatusSchema,
  trigger: topModelsOrganizeTriggerSchema,
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional(),
  models: topModelsSchema.optional(),
  updatedAt: z.number().nullable().optional(),
  previousModels: topModelsSchema.optional(),
  unverifiedCount: z.number().int().nonnegative().optional(),
  cacheHits: z.number().int().nonnegative().optional(),
  webLookups: z.number().int().nonnegative().optional(),
  skippedUnchanged: z.boolean().optional(),
  error: z.string().max(1000).optional(),
  code: z.string().max(128).optional(),
});
export type TopModelsOrganizeJobSummary = z.infer<typeof topModelsOrganizeJobSummarySchema>;

export const patchTopModelsSettingsBodySchema = z
  .object({
    autoOrganize: z.boolean(),
  })
  .strict();
export type PatchTopModelsSettingsBody = z.infer<typeof patchTopModelsSettingsBodySchema>;

export const putTopModelsBodySchema = z.object({
  models: topModelsSchema,
  updatedAt: z.number().nullable().optional(),
});
export type PutTopModelsBody = z.infer<typeof putTopModelsBodySchema>;

export interface TopModelsEnvelope {
  models: TopModel[] | null;
  updatedAt: number | null;
  autoOrganize?: boolean;
  lastOrganizedAt?: number | null;
  activeOrganizeJob?: TopModelsOrganizeJobSummary | null;
}
