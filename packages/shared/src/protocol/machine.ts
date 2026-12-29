import { z } from 'zod';
import { harnessDriftEntrySchema } from '../contracts/harness-desired-state.js';
import { claudeLoginSchema } from '../models/claude-login.js';
import { MODEL_SOURCE_RUNTIMES, type ModelSourceRuntime } from '../models/model-source.js';
import { epochMs, recordId, roleNoteSchema, roleTagsSchema } from './common.js';
import { machineCapabilitiesSchema, machineStrainReasonSchema } from './machine-capabilities.js';

export const MACHINE_HOST_KEY_PATTERN = /^[a-f0-9]{64}$/;
export const hostKeySchema = z.string().regex(MACHINE_HOST_KEY_PATTERN);

export const MACHINE_OFFLINE_REASONS = ['closed', 'asleep', 'connection_lost'] as const;
export const machineOfflineReasonSchema = z.enum(MACHINE_OFFLINE_REASONS);
export type MachineOfflineReason = z.infer<typeof machineOfflineReasonSchema>;

export const MACHINE_GOODBYE_REASONS = ['closed', 'asleep'] as const;
export const machineGoodbyeReasonSchema = z.enum(MACHINE_GOODBYE_REASONS);
export type MachineGoodbyeReason = z.infer<typeof machineGoodbyeReasonSchema>;

export const MACHINE_RUNTIMES = MODEL_SOURCE_RUNTIMES;
export type MachineRuntime = ModelSourceRuntime;

export const machineRunningThreadSchema = z.object({
  threadId: recordId,
  title: z.string(),
  projectId: recordId.nullable(),
  startedAt: epochMs,
  lastProgressAt: epochMs.optional(),
});
export type MachineRunningThread = z.infer<typeof machineRunningThreadSchema>;

export const machineQueuedThreadSchema = z.object({
  threadId: recordId,
  title: z.string(),
  projectId: recordId.nullable(),
  reason: z.enum(['quota', 'waiting']),
  retryAt: epochMs.nullable(),
});
export type MachineQueuedThread = z.infer<typeof machineQueuedThreadSchema>;

export const RUNNER_ALREADY_SERVING_CODE = 'runner-already-serving';

export const RUNNER_ALREADY_SERVING_REFUSAL =
  'this computer is already served by a running Cairn runner; stop that runner before enrolling it again';

export const GLOBAL_INSTRUCTIONS_SYNC_STATUSES = ['synced', 'conflict', 'none'] as const;
export type GlobalInstructionsSyncStatus = (typeof GLOBAL_INSTRUCTIONS_SYNC_STATUSES)[number];

export const machineSyncHealthSchema = z.object({
  syncedAt: epochMs,
  syncedSkillsCount: z.number().int().nonnegative(),
  syncedMcpCount: z.number().int().nonnegative(),
  globalInstructionsStatus: z.enum(GLOBAL_INSTRUCTIONS_SYNC_STATUSES),
  warnings: z.array(z.string().max(500)).max(50),
  brokenSymlinks: z.array(z.string().max(500)).max(100),
});
export type MachineSyncHealth = z.infer<typeof machineSyncHealthSchema>;

export const machineRecordSchema = z.object({
  id: recordId,
  name: z.string(),
  hostname: z.string().optional(),
  teamId: recordId,
  online: z.boolean(),
  offlineReason: machineOfflineReasonSchema.nullable().optional(),
  starting: z.boolean().optional(),
  lastSeenAt: z.number().int().nullable().optional(),
  latestCliVersion: z.string().nullable(),
  kind: z.enum(['local', 'remote']),
  enabledRuntimes: z.array(z.string()),
  acceptsAutoDispatch: z.boolean().optional(),
  runningSteps: z.number().int().optional(),
  running: z.array(machineRunningThreadSchema).optional(),
  queued: z.array(machineQueuedThreadSchema).optional(),
  strain: z.array(machineStrainReasonSchema).optional(),
  capabilities: machineCapabilitiesSchema.nullish(),
  harnessDrift: z.array(harnessDriftEntrySchema).optional(),
  claudeLogin: claudeLoginSchema.optional(),
  syncHealth: machineSyncHealthSchema.nullish(),
  roleNote: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
});
export type MachineRecord = z.infer<typeof machineRecordSchema>;

export function isRegisteredMachine(row: {
  kind: string;
  online: boolean;
  lastSeenAt?: number | null | undefined;
}): boolean {
  return row.kind !== 'local' || row.online || row.lastSeenAt != null;
}

export const patchMachineBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^\P{C}+$/u)
    .optional(),
  enabledRuntimes: z.array(z.enum(MACHINE_RUNTIMES)).optional(),
  isDefault: z.literal(true).optional(),
  acceptsAutoDispatch: z.boolean().optional(),
  roleNote: roleNoteSchema.nullable().optional(),
  tags: roleTagsSchema.optional(),
});
export type PatchMachineBody = z.infer<typeof patchMachineBodySchema>;
