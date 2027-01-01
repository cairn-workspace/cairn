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

export const hostMigrationBatchEnrollRunnerSchema = z.object({
  sourceMachineId: z.string().min(1),
  role: z.enum(['local', 'target', 'peer']),
  name: z.string().min(1),
  hostKey: z.string().min(1).optional(),
  osPlatform: z.string().min(1).optional(),
  isDefault: z.boolean().optional(),
});
export type HostMigrationBatchEnrollRunner = z.infer<typeof hostMigrationBatchEnrollRunnerSchema>;

export const hostMigrationMintedRunnerSchema = z.object({
  sourceMachineId: z.string().min(1),
  role: z.enum(['local', 'target', 'peer']),
  machineId: z.string().min(1),
  token: z.string().min(1),
  teamId: z.string().min(1),
  name: z.string().min(1),
});
export type HostMigrationMintedRunner = z.infer<typeof hostMigrationMintedRunnerSchema>;

export const hostMigrationRepointResultSchema = z.object({
  sourceMachineId: z.string().min(1),
  name: z.string().min(1),
  machineId: z.string().min(1),
  delivered: z.boolean(),
});
export type HostMigrationRepointResult = z.infer<typeof hostMigrationRepointResultSchema>;

export const hostMigrationImportBodySchema = z.object({
  enrollRunner: hostMigrationEnrollRunnerSchema.optional(),
});
export type HostMigrationImportBody = z.infer<typeof hostMigrationImportBodySchema>;

export const hostMigrationImportResultSchema = z.object({
  imported: z.literal(true),
  counts: hostMigrationCountsSchema,
  runner: hostMigrationRunnerSchema.optional(),
  runners: z.array(hostMigrationMintedRunnerSchema).optional(),
});
export type HostMigrationImportResult = z.infer<typeof hostMigrationImportResultSchema>;

export const hostMigrationLitestreamConfigSchema = z.object({
  bucket: z.string().min(1),
  path: z.string().min(1).optional(),
  endpoint: z.string().url().optional(),
  region: z.string().min(1).optional(),
});
export type HostMigrationLitestreamConfig = z.infer<typeof hostMigrationLitestreamConfigSchema>;

export const hostMigrationBootstrapTargetSchema = z.object({
  transport: z.enum(['tailscale', 'ssh']),
  target: z.string().min(1),
  loginUser: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  hostKeys: z.array(z.string().min(1)).optional(),
  litestream: hostMigrationLitestreamConfigSchema.optional(),
});
export type HostMigrationBootstrapTarget = z.infer<typeof hostMigrationBootstrapTargetSchema>;

export const hostMigrationLocalBackupSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().min(64),
});
export type HostMigrationLocalBackup = z.infer<typeof hostMigrationLocalBackupSchema>;

export const hostMigrationLitestreamStatusSchema = z.object({
  enabled: z.boolean(),
  bucket: z.string().min(1).optional(),
  restoreDrillTimer: z.string().min(1),
  recoveryCommand: z.string().min(1),
});
export type HostMigrationLitestreamStatus = z.infer<typeof hostMigrationLitestreamStatusSchema>;

export const hostMigrationMoveBodySchema = z.object({
  targetOrigin: z.string().url(),
  targetAuthToken: z.string().min(1).optional(),
  targetCookie: z.string().min(1).optional(),
  runnerName: z.string().min(1).optional(),
  enrollLocalRunner: z.boolean().optional(),
  targetMachineId: z.string().min(1).optional(),
  enrollTargetRunner: z.boolean().optional(),
  targetRunnerName: z.string().min(1).optional(),
  repointOtherRunners: z.boolean().optional(),
  replaceTargetData: z.boolean().optional(),
  stopLocalAfterResponse: z.boolean().optional(),
  bootstrapTarget: hostMigrationBootstrapTargetSchema.optional(),
  compactLocalBackup: z.boolean().optional(),
  deleteLocalAfterVerified: z.boolean().optional(),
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
    targetRunner: hostMigrationRunnerSchema.optional(),
    targetRunnerBootstrapped: z.boolean().optional(),
    targetRunnerError: z.string().optional(),
    repointedRunners: z.array(hostMigrationRepointResultSchema).optional(),
    bootstrapped: z.boolean().optional(),
    targetOrigin: z.string().url().optional(),
    healthVerified: z.boolean().optional(),
    localBackup: hostMigrationLocalBackupSchema.optional(),
    localDataDeleted: z.boolean().optional(),
    litestream: hostMigrationLitestreamStatusSchema.optional(),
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
