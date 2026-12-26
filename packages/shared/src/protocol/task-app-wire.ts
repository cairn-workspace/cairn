import { z } from 'zod';
import { epochMs, recordId } from '../records/common.js';
import { taskAppOfferSchema, taskAppOutputSchema } from '../records/task-app.js';
import { accountChangeRequestIdSchema } from './account-change-wire.js';

export const machineAppStartEventSchema = z.object({
  type: z.literal('machine.app.start'),
  todoId: recordId,
  sessionId: recordId,
  startedAt: epochMs,
  app: taskAppOfferSchema,
});
export type MachineAppStartEvent = z.infer<typeof machineAppStartEventSchema>;

export const machineAppStopEventSchema = z.object({
  type: z.literal('machine.app.stop'),
  todoId: recordId,
});

export const machineAppKeepEventSchema = z.object({
  type: z.literal('machine.app.keep'),
  todoId: recordId,
});

export const machineAppOutputEventSchema = z.object({
  type: z.literal('machine.app.output'),
  requestId: accountChangeRequestIdSchema,
  todoId: recordId,
});

export const machineAppStreamEventSchemas = [
  machineAppStartEventSchema,
  machineAppStopEventSchema,
  machineAppKeepEventSchema,
  machineAppOutputEventSchema,
] as const;

export const machineAppOutputReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: taskAppOutputSchema,
});
export type MachineAppOutputReply = z.infer<typeof machineAppOutputReplySchema>;
