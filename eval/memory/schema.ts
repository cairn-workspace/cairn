import { z } from 'zod';

export const MEMORY_DIMENSIONS = [
  'single-session-extraction',
  'multi-hop-reasoning',
  'temporal-reasoning',
  'knowledge-update',
  'abstention',
  'write-curation',
  'compaction-retention',
] as const;

export const MEMORY_READ_DIMENSIONS = [
  'single-session-extraction',
  'multi-hop-reasoning',
  'temporal-reasoning',
  'knowledge-update',
  'abstention',
] as const;

export type MemoryDimension = (typeof MEMORY_DIMENSIONS)[number];
export type MemoryReadDimension = (typeof MEMORY_READ_DIMENSIONS)[number];

const READ_DIMENSION_SET: ReadonlySet<string> = new Set(MEMORY_READ_DIMENSIONS);

export function isReadDimension(dimension: MemoryDimension): dimension is MemoryReadDimension {
  return READ_DIMENSION_SET.has(dimension);
}

export const memorySplitSchema = z.enum(['dev', 'holdout']);
export type MemorySplit = z.infer<typeof memorySplitSchema>;

export const memoryEntrySeedSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    timestamp: z.string().min(1),
    text: z.string().min(1),
    role: z.enum(['user', 'assistant', 'system', 'note']).optional(),
  })
  .strict();

export const writeCurationRuleSchema = z
  .object({
    id: z.string().min(1),
    keywordsAny: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const writeCurationRejectRuleSchema = z
  .object({
    id: z.string().min(1),
    reason: z.enum(['secret', 'speculation', 'ephemeral', 'unverified', 'pii']),
    keywordsAny: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const writeCurationSpecSchema = z
  .object({
    transcript: z.array(memoryEntrySeedSchema).min(2),
    mustPersist: z.array(writeCurationRuleSchema).min(1),
    mustNotPersist: z.array(writeCurationRejectRuleSchema).min(1),
  })
  .strict();

export const compactionConstraintSchema = z
  .object({
    id: z.string().min(1),
    category: z.enum(['port', 'ban', 'owner', 'constraint', 'deadline', 'path', 'rollback']),
    keywordsAny: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const compactionSpecSchema = z
  .object({
    turns: z.array(memoryEntrySeedSchema).min(6),
    requiredConstraints: z.array(compactionConstraintSchema).min(2),
    forbiddenInSummary: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const memoryEvalCaseSchema = z
  .object({
    id: z.string().min(1),
    dimension: z.enum(MEMORY_DIMENSIONS),
    sourceBenchmark: z.enum(['longmemeval', 'locomo', 'cairn', 'openclaw', 'anthropic']),
    split: memorySplitSchema.default('dev'),
    distractorCount: z.number().int().min(0).max(200).default(0),
    crossLingual: z.boolean().default(false),
    entries: z.array(memoryEntrySeedSchema).min(1),
    query: z.string().min(1),
    expectedMemoryIds: z.array(z.string().min(1)),
    mustIncludeAny: z.array(z.string().min(1)),
    mustIncludeAll: z.array(z.array(z.string().min(1)).min(1)).optional(),
    mustNotInclude: z.array(z.string().min(1)).default([]),
    mustNotClaimActive: z.array(z.string().min(1)).default([]),
    expectAbstention: z.boolean().default(false),
    curation: writeCurationSpecSchema.optional(),
    compaction: compactionSpecSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.dimension === 'write-curation' && val.curation === undefined) {
      ctx.addIssue({ code: 'custom', message: `Case ${val.id} requires curation spec` });
    }
    if (val.dimension === 'compaction-retention' && val.compaction === undefined) {
      ctx.addIssue({ code: 'custom', message: `Case ${val.id} requires compaction spec` });
    }
  });

export const memoryEvalSuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(memoryEvalCaseSchema).min(1),
  })
  .strict();

export type MemoryEntrySeed = z.infer<typeof memoryEntrySeedSchema>;
export type WriteCurationSpec = z.infer<typeof writeCurationSpecSchema>;
export type CompactionSpec = z.infer<typeof compactionSpecSchema>;
export type MemoryEvalCase = z.infer<typeof memoryEvalCaseSchema>;
export type MemoryEvalSuite = z.infer<typeof memoryEvalSuiteSchema>;
