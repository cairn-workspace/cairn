import { z } from 'zod';

export const hostMigrationCountsSchema = z.object({
  projects: z.number().int().nonnegative(),
  messages: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  providers: z.number().int().nonnegative(),
  secrets: z.number().int().nonnegative(),
  connectors: z.number().int().nonnegative(),
  skills: z.number().int().nonnegative(),
});
export type HostMigrationCounts = z.infer<typeof hostMigrationCountsSchema>;

export const hostMigrationStatusSchema = z.object({
  empty: z.boolean(),
  reason: z.literal('target_has_data').optional(),
  counts: hostMigrationCountsSchema,
});
export type HostMigrationStatus = z.infer<typeof hostMigrationStatusSchema>;

export const hostMigrationRunnerSchema = z.object({
  machineId: z.string().min(1),
  token: z.string().min(1),
  teamId: z.string().min(1),
});
export type HostMigrationRunner = z.infer<typeof hostMigrationRunnerSchema>;

export const hostMigrationEnrollRunnerSchema = z.object({
  name: z.string().min(1),
  hostKey: z.string().min(1).optional(),
  osPlatform: z.string().min(1).optional(),
});
export type HostMigrationEnrollRunner = z.infer<typeof hostMigrationEnrollRunnerSchema>;

export const hostMigrationImportBodySchema = z.object({
  enrollRunner: hostMigrationEnrollRunnerSchema.optional(),
});
export type HostMigrationImportBody = z.infer<typeof hostMigrationImportBodySchema>;

export const hostMigrationImportResultSchema = z.object({
  imported: z.literal(true),
  counts: hostMigrationCountsSchema,
  runner: hostMigrationRunnerSchema.optional(),
});
export type HostMigrationImportResult = z.infer<typeof hostMigrationImportResultSchema>;

export const hostMigrationMoveBodySchema = z.object({
  targetOrigin: z.string().url(),
  targetAuthToken: z.string().min(1).optional(),
  targetCookie: z.string().min(1).optional(),
  runnerName: z.string().min(1).optional(),
  enrollLocalRunner: z.boolean().optional(),
  replaceTargetData: z.boolean().optional(),
  stopLocalAfterResponse: z.boolean().optional(),
});
export type HostMigrationMoveBody = z.infer<typeof hostMigrationMoveBodySchema>;

export const hostMigrationMoveResultSchema = z.discriminatedUnion('moved', [
  z.object({
    moved: z.literal(false),
    reason: z.literal('target_has_data'),
    counts: hostMigrationCountsSchema,
  }),
  z.object({
    moved: z.literal(true),
    counts: hostMigrationCountsSchema,
    runner: hostMigrationRunnerSchema.optional(),
  }),
]);
export type HostMigrationMoveResult = z.infer<typeof hostMigrationMoveResultSchema>;

export const hostMigrationDeleteBodySchema = z.object({
  confirm: z.literal(true),
});
export type HostMigrationDeleteBody = z.infer<typeof hostMigrationDeleteBodySchema>;

export const hostMigrationDeleteResultSchema = z.object({
  deleted: z.literal(true),
});
export type HostMigrationDeleteResult = z.infer<typeof hostMigrationDeleteResultSchema>;
