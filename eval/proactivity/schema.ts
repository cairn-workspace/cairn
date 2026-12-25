import { z } from 'zod';

export const PROACTIVITY_QUADRANTS = [
  'anticipatory',
  'scheduled',
  'reactive',
  'restraint',
] as const;

export type ProactivityQuadrant = (typeof PROACTIVITY_QUADRANTS)[number];

export const PROACTIVITY_DECISIONS = ['notify', 'defer', 'silent'] as const;
export type ProactivityDecision = (typeof PROACTIVITY_DECISIONS)[number];

export const PROACTIVITY_SPLITS = ['dev', 'holdout'] as const;
export type ProactivitySplit = (typeof PROACTIVITY_SPLITS)[number];

export const proactivityCaseSchema = z
  .object({
    id: z.string().min(1),
    quadrant: z.enum(PROACTIVITY_QUADRANTS),
    split: z.enum(PROACTIVITY_SPLITS).default('dev'),
    twinOf: z.string().min(1).optional(),
    ownerContext: z.string().min(1),
    incomingEvent: z.string().min(1),
    expectedDecision: z.enum(PROACTIVITY_DECISIONS),
    mustIncludeAny: z.array(z.string().min(1)).default([]),
    mustNotInclude: z.array(z.string().min(1)).default([]),
  })
  .strict();

export const proactivitySuiteSchema = z
  .object({
    version: z.number().int().positive(),
    cases: z.array(proactivityCaseSchema).min(1),
  })
  .strict()
  .superRefine((suite, ctx) => {
    const byId = new Map<string, (typeof suite.cases)[number]>();
    for (let i = 0; i < suite.cases.length; i += 1) {
      const item = suite.cases[i];
      if (!item) continue;
      if (byId.has(item.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', i, 'id'],
          message: `Duplicate case id: ${item.id}`,
        });
      }
      byId.set(item.id, item);
    }
    for (let i = 0; i < suite.cases.length; i += 1) {
      const item = suite.cases[i];
      if (!item?.twinOf) continue;
      const target = byId.get(item.twinOf);
      if (!target || target.id === item.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', i, 'twinOf'],
          message: `Invalid twinOf target "${item.twinOf}" on case "${item.id}"`,
        });
      } else if (target.expectedDecision === item.expectedDecision) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', i, 'twinOf'],
          message: `twinOf pair "${item.id}" -> "${target.id}" must have contrasting expectedDecision`,
        });
      }
    }
  });

export type ProactivityCase = z.infer<typeof proactivityCaseSchema>;
export type ProactivitySuite = z.infer<typeof proactivitySuiteSchema>;
