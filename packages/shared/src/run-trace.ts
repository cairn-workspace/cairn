import { z } from 'zod';
import { IM_PLATFORMS } from './im.js';

const at = z.number().int();

export const runUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  /** Peak context the runtime reported through `usage` / `usage_update` frames. */
  contextTokens: z.number().int().nonnegative().optional(),
  /** Widest context window the runtime reported alongside `contextTokens`. */
  contextWindow: z.number().int().nonnegative().optional(),
});
export type RunUsage = z.infer<typeof runUsageSchema>;

export const modelCallRowSchema = z.object({
  kind: z.literal('modelCall'),
  model: z.string().nullable(),
  usage: runUsageSchema.nullable(),
  startedAt: at.nullable(),
  endedAt: at.nullable(),
});

export const runTraceItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    id: z.string(),
    at,
    text: z.string(),
    channel: z.enum(IM_PLATFORMS).optional(),
  }),
  z.object({ kind: z.literal('wake'), id: z.string(), at, reason: z.string() }),
  z.object({ kind: z.literal('prompt'), id: z.string(), at, text: z.string() }),
  z.object({ kind: z.literal('thinking'), id: z.string(), at, text: z.string() }),
  z.object({ kind: z.literal('reply'), id: z.string(), at, text: z.string() }),
  modelCallRowSchema.omit({ kind: true }).extend({ kind: z.literal('model'), id: z.string(), at }),
  z.object({
    kind: z.literal('tool'),
    id: z.string(),
    at,
    name: z.string(),
    parentId: z.string().optional(),
    arguments: z.unknown(),
    result: z.unknown(),
    isError: z.boolean(),
    endedAt: at.nullable(),
    truncated: z.boolean(),
  }),
  z.object({ kind: z.literal('error'), id: z.string(), at, text: z.string() }),
  z.object({ kind: z.literal('stopped'), id: z.string(), at }),
  z.object({
    kind: z.literal('compaction'),
    id: z.string(),
    at,
    trigger: z.enum(['auto', 'manual']).nullable(),
    preTokens: z.number().int().nullable(),
  }),
  z.object({
    kind: z.literal('note'),
    id: z.string(),
    at,
    text: z.string(),
    /** OAR questions and approvals surface as notes until the run UI grows dedicated rows. */
    noteKind: z.enum(['question', 'approval', 'raw', 'system']).optional(),
    systemSource: z.string().optional(),
    recordKind: z.string().optional(),
    requestId: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    answers: z.unknown().optional(),
    action: z.string().nullable().optional(),
    decision: z.string().nullable().optional(),
  }),
  z.object({
    kind: z.literal('step'),
    id: z.string(),
    at,
    stepKind: z.string(),
    status: z.string(),
  }),
]);
export type RunTraceItem = z.infer<typeof runTraceItemSchema>;

export const runPromptSourceSchema = z.enum(['stream', 'dispatch', 'todo', 'thread']);
export type RunPromptSource = z.infer<typeof runPromptSourceSchema>;

export const runProjectInstructionsMetaSchema = z.object({
  /** Where the injected project instructions were read from. */
  source: z.string(),
  present: z.boolean(),
  chars: z.number().int().nonnegative(),
  name: z.string().nullable().optional(),
});
export type RunProjectInstructionsMeta = z.infer<typeof runProjectInstructionsMetaSchema>;

export const runAppendSystemPromptMetaSchema = z.object({
  present: z.boolean(),
  chars: z.number().int().nonnegative(),
  sha256: z.string().nullable(),
  memoryIds: z.array(z.string()).optional(),
  memoriesOmitted: z.number().int().nonnegative().optional(),
});
export type RunAppendSystemPromptMeta = z.infer<typeof runAppendSystemPromptMetaSchema>;

export const runPromptMetaSchema = z.object({
  promptSha256: z.string().nullable(),
  toolNames: z.array(z.string()),
  toolCount: z.number().int().nonnegative(),
  truncatedItemCount: z.number().int().nonnegative(),
  promptChars: z.number().int().nonnegative().optional(),
  promptSource: runPromptSourceSchema.optional(),
  appendSystemPrompt: runAppendSystemPromptMetaSchema.nullable().optional(),
  projectInstructions: runProjectInstructionsMetaSchema.nullable().optional(),
  runEpoch: z.number().int().positive().optional(),
  recordCount: z.number().int().nonnegative().optional(),
});
export type RunPromptMeta = z.infer<typeof runPromptMetaSchema>;

export const linkedRunSchema = z.object({
  kind: z.enum(['coordinator', 'task']),
  id: z.string(),
  runPath: z.string(),
  relation: z.enum(['spawned', 'parent']),
  todoId: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
});
export type LinkedRun = z.infer<typeof linkedRunSchema>;

export const verificationCheckSchema = z.object({
  command: z.string(),
  exitCode: z.number().int().nullable(),
  status: z.enum(['passed', 'failed', 'unknown']),
  at,
  toolName: z.string().optional(),
});
export type VerificationCheck = z.infer<typeof verificationCheckSchema>;

export const verificationSummarySchema = z.object({
  checks: z.array(verificationCheckSchema),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type VerificationSummary = z.infer<typeof verificationSummarySchema>;

export function runTracePath(id: string): string {
  return `/app/runs/${encodeURIComponent(id)}`;
}

export const runTraceSchema = z.object({
  kind: z.enum(['coordinator', 'task']),
  id: z.string(),
  runPath: z.string().optional(),
  title: z.string(),
  threadId: z.string().nullable(),
  todoId: z.string().nullable(),
  status: z.string(),
  quiet: z.boolean().optional(),
  startedAt: at,
  finishedAt: at.nullable(),
  /** Highest OAR run epoch observed in the session's durable stream. */
  runEpoch: z.number().int().positive().optional(),
  models: z.array(z.string()),
  usage: runUsageSchema,
  failure: z.object({ text: z.string(), itemId: z.string().nullable() }).nullable(),
  promptMeta: runPromptMetaSchema.optional(),
  linkedRuns: z.array(linkedRunSchema).optional(),
  verification: verificationSummarySchema.optional(),
  items: z.array(runTraceItemSchema),
});

export const RUN_TRACE_VALUE_CAP = 4_000;
export type RunTrace = z.infer<typeof runTraceSchema>;

export const RUN_STATUSES = ['running', 'done', 'failed', 'stopped', 'quota'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const RUN_PROBLEM_STATUSES: readonly RunStatus[] = ['failed', 'stopped', 'quota'];

export const runListRowSchema = z.object({
  id: z.string(),
  kind: z.enum(['coordinator', 'task']),
  runPath: z.string().optional(),
  threadId: z.string().nullable(),
  at,
  status: z.enum(RUN_STATUSES),
  quiet: z.boolean().optional(),
  firstLine: z.string(),
  woke: z.boolean(),
  source: z.string().nullable(),
  toolCount: z.number().int(),
  models: z.array(z.string()).optional(),
  durationMs: z.number().int().nullable(),
});
export type RunListRow = z.infer<typeof runListRowSchema>;

export const runListPageSchema = z.object({
  runs: z.array(runListRowSchema),
  nextCursor: z.string().nullable(),
  problemCounts: z.array(z.object({ threadId: z.string(), count: z.number().int() })).optional(),
});
export type RunListPage = z.infer<typeof runListPageSchema>;

export const RUN_LIST_PAGE_SIZE = 20;

export const runListQuerySchema = z
  .object({
    thread: z.string().min(1).optional(),
    todo: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(RUN_LIST_PAGE_SIZE),
    before: z.string().min(1).optional(),
    problems: z.enum(['0', '1']).default('0'),
    includeCounts: z.enum(['0', '1']).default('0'),
  })
  .refine((query) => !(query.thread && query.todo), { message: 'thread and todo are exclusive' });
