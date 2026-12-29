import { z } from 'zod';
import { epochMs } from '../protocol/common.js';

export const toolCallRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.unknown(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  startedAt: epochMs.optional(),
  endedAt: epochMs.optional(),
  parent: z.string().optional(),
});
export type ToolCallRecord = z.infer<typeof toolCallRecordSchema>;
