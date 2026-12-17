import { z } from 'zod';
import { epochMs, recordId } from './common.js';

export const MAX_GLOBAL_INSTRUCTIONS_BYTES = 512_000;

export const globalInstructionConflictSchema = z.object({
  id: z.string().min(1).max(128),
  machineId: recordId,
  machineName: z.string().min(1).max(128),
  sourcePath: z.string().max(1000).nullable().optional(),
  content: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES),
  contentHash: z.string().min(1).max(128),
  baseHash: z.string().max(128).nullable().optional(),
  detectedAt: epochMs,
});
export type GlobalInstructionConflict = z.infer<typeof globalInstructionConflictSchema>;

export const teamGlobalInstructionsRecordSchema = z.object({
  teamId: recordId,
  content: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES).nullable(),
  contentHash: z.string().max(128).nullable(),
  updatedAt: epochMs.nullable(),
  updatedByMachineId: recordId.nullable().optional(),
  conflicts: z.array(globalInstructionConflictSchema),
});
export type TeamGlobalInstructionsRecord = z.infer<typeof teamGlobalInstructionsRecordSchema>;

export const updateGlobalInstructionsBodySchema = z.object({
  content: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES),
});
export type UpdateGlobalInstructionsBody = z.infer<typeof updateGlobalInstructionsBodySchema>;

export const resolveGlobalInstructionsConflictBodySchema = z.object({
  resolution: z.enum(['keep_canonical', 'use_machine', 'custom']),
  conflictId: z.string().min(1).max(128),
  customContent: z.string().max(MAX_GLOBAL_INSTRUCTIONS_BYTES).optional(),
});
export type ResolveGlobalInstructionsConflictBody = z.infer<
  typeof resolveGlobalInstructionsConflictBodySchema
>;
