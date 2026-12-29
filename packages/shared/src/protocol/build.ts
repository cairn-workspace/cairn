import { z } from 'zod';
import { routeOverrideInputSchema } from '../models/routing-rule.js';
import { epochMs, phaseSchema, recordId } from './common.js';

export const triggerSourceSchema = z.enum(['user', 'chief', 'schedule', 'retry']);
export type TriggerSource = z.infer<typeof triggerSourceSchema>;

export type StepActionOrigin = 'person' | 'coordinator' | 'retry' | 'runtime';

export const stopActorSchema = z.enum(['person', 'coordinator', 'mcp', 'system']);
export type StopActor = z.infer<typeof stopActorSchema>;

export const stopAttributionSchema = z.object({
  actor: stopActorSchema,
  reason: z.string().min(1),
});
export type StopAttribution = z.infer<typeof stopAttributionSchema>;

export const NOTHING_TO_STOP = 'nothing-to-stop';
export const CHIEF_MESSAGE_READ = 'chief-message-read';
export const CHIEF_MESSAGE_MERGED = 'chief-message-merged';
export const MEMORY_EDIT_MOVED = 'memory-edit-moved';
export const TASK_COMPUTER_OFFLINE = 'task-computer-offline';
export const QUEUED_MESSAGE_CANCELLED = 'queued-message-cancelled';
export const TASK_ARCHIVED = 'task-archived';
export const TASK_CLOSED = 'task-closed';

export const buildStopSchema = stopAttributionSchema.extend({ at: epochMs });
export type BuildStop = z.infer<typeof buildStopSchema>;

export const buildRecordSchema = z.object({
  id: recordId,
  todoId: recordId,
  withPlan: z.boolean(),
  prevPhase: phaseSchema.nullable(),
  triggerSource: triggerSourceSchema,
  planDocId: recordId.nullable(),
  errorMessage: z.string().nullable(),
  prUrl: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  diffHash: z.string().nullable(),
  reportAttachmentId: recordId.nullable().optional(),
  stop: buildStopSchema.nullable().optional(),
  createdAt: epochMs,
});
export type BuildRecord = z.infer<typeof buildRecordSchema>;

const PR_NUMBER_IN_URL = /\/pull\/(\d+)(?:[/?#]|$)/;

export function prNumberFromUrl(url: string | null | undefined): number | null {
  if (url == null || url === '') return null;
  const match = PR_NUMBER_IN_URL.exec(url);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function resolvedBuildPrNumber(row: Pick<BuildRecord, 'prNumber' | 'prUrl'>): number | null {
  return row.prNumber ?? prNumberFromUrl(row.prUrl);
}

export const startBuildsBodySchema = z.object({
  todoIds: z.array(recordId),
  assignment: z.unknown().optional(),
  withPlan: z.unknown().optional(),
  routeOverride: routeOverrideInputSchema.optional(),
});
export type StartBuildsBody = z.infer<typeof startBuildsBodySchema>;

export const mergeAcceptedResponseSchema = z.object({
  delegated: z.literal(true),
});
export type MergeAcceptedResponse = z.infer<typeof mergeAcceptedResponseSchema>;
