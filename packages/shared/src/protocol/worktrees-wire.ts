import { z } from 'zod';
import { accountChangeRequestIdSchema } from './account-change-wire.js';

export const machineWorktreeItemSchema = z.object({
  id: z.string().min(1).max(256),
  projectId: z.string().min(1).max(256).nullable().optional(),
  branch: z.string().min(1).max(256),
  lastUsedAt: z.number().int().nonnegative().nullable().optional(),
  sizeBytes: z.number().int().nonnegative().nullable().optional(),
  running: z.boolean().optional(),
  onlyHere: z.boolean().optional(),
});
export type MachineWorktreeItem = z.infer<typeof machineWorktreeItemSchema>;

export const machineWorktreeSchema = machineWorktreeItemSchema.extend({
  machineId: z.string().min(1).max(256),
  todoId: z.string().min(1).max(256).nullable().optional(),
});
export type MachineWorktree = z.infer<typeof machineWorktreeSchema>;

export const machineWorktreesReportBodySchema = z.strictObject({
  worktrees: z.array(machineWorktreeItemSchema).max(2000),
});
export type MachineWorktreesReportBody = z.infer<typeof machineWorktreesReportBodySchema>;

export const teamWorktreesResponseSchema = z.object({
  worktrees: z.array(machineWorktreeSchema),
});
export type TeamWorktreesResponse = z.infer<typeof teamWorktreesResponseSchema>;

export const machineWorktreesRemoveEventSchema = z.object({
  type: z.literal('machine.worktrees.remove'),
  requestId: accountChangeRequestIdSchema,
  worktreeId: z.string().min(1).max(256),
  onlyIfClean: z.boolean().optional(),
});
export type MachineWorktreesRemoveEvent = z.infer<typeof machineWorktreesRemoveEventSchema>;

export const machineWorktreesRemoveResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('removed') }),
  z.strictObject({ status: z.literal('running'), error: z.string().max(500).optional() }),
  z.strictObject({ status: z.literal('dirty'), error: z.string().max(500).optional() }),
  z.strictObject({ status: z.literal('not_found') }),
  z.strictObject({ status: z.literal('failed'), error: z.string().max(500) }),
]);
export type MachineWorktreesRemoveResult = z.infer<typeof machineWorktreesRemoveResultSchema>;

export const machineWorktreesRemoveReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: machineWorktreesRemoveResultSchema,
});
export type MachineWorktreesRemoveReply = z.infer<typeof machineWorktreesRemoveReplySchema>;
