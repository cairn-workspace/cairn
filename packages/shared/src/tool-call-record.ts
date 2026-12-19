import { z } from 'zod';
import { agentTodoItemSchema } from './agent-todo.js';
import { epochMs } from './records/common.js';

export const toolCallRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.unknown(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  startedAt: epochMs.optional(),
  endedAt: epochMs.optional(),
  parent: z.string().optional(),
  todo: z.array(agentTodoItemSchema).optional(),
});
export type ToolCallRecord = z.infer<typeof toolCallRecordSchema>;
