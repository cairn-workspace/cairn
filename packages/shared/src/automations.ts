import { z } from 'zod';
import { epochMs, recordId } from './records/common.js';

export const AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS = 60_000;
export const AUTOMATION_PRECHECK_MAX_TIMEOUT_MS = 120_000;
export const AUTOMATION_OUTPUT_CAP_BYTES = 32 * 1024;
export const AUTOMATION_MAX_TRANSIENT_RETRIES = 2;
export const AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES = 3;

export const automationTriggerKindSchema = z.enum([
  'schedule',
  'webhook',
  'event',
  'timeout',
  'manual',
]);
export type AutomationTriggerKind = z.infer<typeof automationTriggerKindSchema>;

export const automationRunStatusSchema = z.enum([
  'accepted',
  'skipped_precheck',
  'skipped_filter',
  'skipped_running',
  'duplicate',
  'started',
  'no_update',
  'completed',
  'failed',
  'paused_retry_cap',
  'paused_human_takeover',
  'timed_out',
]);
export type AutomationRunStatus = z.infer<typeof automationRunStatusSchema>;

export const automationRunRecordSchema = z.object({
  id: recordId,
  scheduleId: recordId,
  teamId: recordId,
  threadId: recordId.nullable(),
  triggerKind: automationTriggerKindSchema,
  triggerKey: z.string().nullable(),
  status: automationRunStatusSchema,
  precheckExitCode: z.number().int().nullable(),
  precheckOutput: z.string().nullable(),
  tokensUsed: z.number().int().nonnegative(),
  causedByAutomationId: recordId.nullable(),
  error: z.string().nullable(),
  sessionId: z.string().nullable(),
  createdAt: epochMs,
  startedAt: epochMs.nullable(),
  finishedAt: epochMs.nullable(),
});
export type AutomationRunRecord = z.infer<typeof automationRunRecordSchema>;

export const AUTOMATION_MAX_PATH_LENGTH = 256;
export const AUTOMATION_MAX_PATH_SEGMENTS = 32;
export const AUTOMATION_MAX_REGEX_LENGTH = 200;

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeAutomationPath(path: string): boolean {
  if (path.length === 0 || path.length > AUTOMATION_MAX_PATH_LENGTH) return false;
  const parts = path.split('.');
  if (parts.length > AUTOMATION_MAX_PATH_SEGMENTS) return false;
  for (const part of parts) {
    if (part === '' || FORBIDDEN_PATH_SEGMENTS.has(part)) return false;
  }
  return true;
}

interface RegexQuantifier {
  length: number;
  repeatable: boolean;
  unbounded: boolean;
  minZero: boolean;
}

function readRegexQuantifier(pattern: string, index: number): RegexQuantifier | null {
  const ch = pattern[index];
  if (ch === undefined) return null;
  let end = index + 1;
  let repeatable = false;
  let unbounded = false;
  let minZero = false;
  if (ch === '*') {
    repeatable = true;
    unbounded = true;
    minZero = true;
  } else if (ch === '+') {
    repeatable = true;
    unbounded = true;
  } else if (ch === '?') {
    minZero = true;
  } else if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(index));
    if (match === null) return null;
    end = index + match[0].length;
    const min = Number(match[1]);
    const maxRaw = match[2];
    minZero = min === 0;
    if (maxRaw === undefined) {
      repeatable = min > 1;
    } else if (maxRaw === '') {
      repeatable = true;
      unbounded = true;
    } else {
      repeatable = Number(maxRaw) > 1;
    }
  } else {
    return null;
  }
  if (pattern[end] === '?') end += 1;
  return { length: end - index, repeatable, unbounded, minZero };
}

function skipCharClass(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === '^') i += 1;
  if (pattern[i] === ']') i += 1;
  while (i < pattern.length) {
    if (pattern[i] === '\\') {
      i += 2;
      continue;
    }
    if (pattern[i] === ']') return i + 1;
    i += 1;
  }
  return pattern.length;
}

export function isSafeAutomationRegex(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > AUTOMATION_MAX_REGEX_LENGTH) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  interface Frame {
    hasAlternation: boolean;
    hasRepeatableQuantifier: boolean;
    groupNullable: boolean;
    branchNullable: boolean;
    wildcardUnboundedCount: number;
  }
  const makeFrame = (): Frame => ({
    hasAlternation: false,
    hasRepeatableQuantifier: false,
    groupNullable: false,
    branchNullable: true,
    wildcardUnboundedCount: 0,
  });
  const stack: Frame[] = [makeFrame()];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    const top = stack[stack.length - 1] as Frame;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next !== undefined && (/[1-9]/.test(next) || next === 'k')) return false;
      i += 2;
      const q = readRegexQuantifier(pattern, i);
      if (q !== null) {
        if (q.repeatable) top.hasRepeatableQuantifier = true;
        if (!q.minZero) top.branchNullable = false;
        i += q.length;
      } else {
        top.branchNullable = false;
      }
      continue;
    }
    if (ch === '[') {
      i = skipCharClass(pattern, i);
      const q = readRegexQuantifier(pattern, i);
      if (q !== null) {
        if (q.repeatable) top.hasRepeatableQuantifier = true;
        if (!q.minZero) top.branchNullable = false;
        i += q.length;
      } else {
        top.branchNullable = false;
      }
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        const after = pattern[i + 2];
        if (after === '=' || after === '!') return false;
        if (after === '<') {
          const look = pattern[i + 3];
          if (look === '=' || look === '!') return false;
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle === -1) return false;
          i = closeAngle + 1;
        } else if (after === ':') {
          i += 3;
        } else {
          const colon = pattern.indexOf(':', i + 2);
          if (colon === -1) return false;
          i = colon + 1;
        }
      } else {
        i += 1;
      }
      stack.push(makeFrame());
      continue;
    }
    if (ch === '|') {
      top.hasAlternation = true;
      if (top.branchNullable) top.groupNullable = true;
      top.branchNullable = true;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) return false;
      const frame = stack.pop() as Frame;
      if (frame.branchNullable) frame.groupNullable = true;
      const parent = stack[stack.length - 1] as Frame;
      i += 1;
      const q = readRegexQuantifier(pattern, i);
      if (q !== null) {
        if (q.repeatable) {
          if (frame.hasRepeatableQuantifier || frame.hasAlternation || frame.groupNullable) {
            return false;
          }
          parent.hasRepeatableQuantifier = true;
        }
        if (!q.minZero && !frame.groupNullable) parent.branchNullable = false;
        i += q.length;
      } else if (!frame.groupNullable) {
        parent.branchNullable = false;
      }
      if (frame.hasRepeatableQuantifier) parent.hasRepeatableQuantifier = true;
      parent.wildcardUnboundedCount += frame.wildcardUnboundedCount;
      if (parent.wildcardUnboundedCount > 2) return false;
      continue;
    }
    if (ch === '^' || ch === '$') {
      i += 1;
      continue;
    }
    const isWildcard = ch === '.';
    i += 1;
    const q = readRegexQuantifier(pattern, i);
    if (q !== null) {
      if (q.repeatable) top.hasRepeatableQuantifier = true;
      if (isWildcard && q.unbounded) {
        top.wildcardUnboundedCount += 1;
        if (top.wildcardUnboundedCount > 2) return false;
      }
      if (!q.minZero) top.branchNullable = false;
      i += q.length;
    } else {
      top.branchNullable = false;
    }
  }
  return true;
}

export const automationFilterClauseSchema = z
  .strictObject({
    path: z
      .string()
      .min(1)
      .max(AUTOMATION_MAX_PATH_LENGTH)
      .refine(isSafeAutomationPath, { message: 'invalid or unsafe filter path' }),
    equals: z.unknown().optional(),
    oneOf: z.array(z.unknown()).max(100).optional(),
    exists: z.boolean().optional(),
    regex: z
      .string()
      .min(1)
      .max(AUTOMATION_MAX_REGEX_LENGTH)
      .refine(isSafeAutomationRegex, { message: 'unsafe or invalid filter regex' })
      .optional(),
  })
  .refine(
    (clause) =>
      clause.equals !== undefined ||
      clause.oneOf !== undefined ||
      clause.exists !== undefined ||
      clause.regex !== undefined,
    { message: 'filter clause requires equals, oneOf, exists or regex' },
  );
export type AutomationFilterClause = z.infer<typeof automationFilterClauseSchema>;

export const automationFilterSchema = z
  .strictObject({
    all: z.array(automationFilterClauseSchema).max(50).optional(),
    any: z.array(automationFilterClauseSchema).max(50).optional(),
  })
  .refine((filter) => (filter.all?.length ?? 0) > 0 || (filter.any?.length ?? 0) > 0, {
    message: 'filter requires a non-empty all or any list',
  });
export type AutomationFilter = z.infer<typeof automationFilterSchema>;

export const automationWaitSpecSchema = z.strictObject({
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(30 * 24 * 60 * 60_000),
});
export type AutomationWaitSpec = z.infer<typeof automationWaitSpecSchema>;

export const automationPrecheckSchema = z.strictObject({
  command: z.string().trim().min(1).max(4000),
  timeoutMs: z.number().int().positive().max(AUTOMATION_PRECHECK_MAX_TIMEOUT_MS).optional(),
});
export type AutomationPrecheck = z.infer<typeof automationPrecheckSchema>;

const automationTargetSchema = z
  .strictObject({
    threadId: recordId.optional(),
    todoId: recordId.optional(),
    currentThread: z.literal(true).optional(),
    currentTodo: z.literal(true).optional(),
  })
  .superRefine((target, ctx) => {
    const count =
      (target.threadId !== undefined ? 1 : 0) +
      (target.todoId !== undefined ? 1 : 0) +
      (target.currentThread === true ? 1 : 0) +
      (target.currentTodo === true ? 1 : 0);
    if (count !== 1) {
      ctx.addIssue({ code: 'custom', message: 'target requires exactly one target selector' });
    }
  });
export type AutomationTarget = z.infer<typeof automationTargetSchema>;

export const automationToolTriggerSchema = z
  .strictObject({
    kind: z.enum([
      'once',
      'cron',
      'hourly',
      'daily',
      'weekdays',
      'weekly',
      'custom',
      'event',
      'webhook',
    ]),
    at: epochMs.optional(),
    cron: z.string().trim().min(1).max(256).optional(),
    tz: z.string().max(100).optional(),
    topic: z.string().trim().min(1).max(256).optional(),
    filter: automationFilterSchema.optional(),
    waitTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(30 * 24 * 60 * 60_000)
      .optional(),
  })
  .superRefine((trigger, ctx) => {
    if ((trigger.kind === 'cron' || trigger.kind === 'custom') && !trigger.cron) {
      ctx.addIssue({ code: 'custom', message: 'cron trigger requires cron', path: ['cron'] });
    }
    if (trigger.kind === 'event' && !trigger.topic) {
      ctx.addIssue({ code: 'custom', message: 'event trigger requires topic', path: ['topic'] });
    }
  });
export type AutomationToolTrigger = z.infer<typeof automationToolTriggerSchema>;

const automationWriteFields = {
  target: automationTargetSchema.optional(),
  trigger: automationToolTriggerSchema.optional(),
  prompt: z.string().max(16_000).optional(),
  precheck: automationPrecheckSchema.nullable().optional(),
};

export const automationsToolInputSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), target: automationTargetSchema.optional() }),
  z.strictObject({ action: z.literal('get'), id: recordId }),
  z.strictObject({
    action: z.literal('create'),
    target: automationTargetSchema,
    trigger: automationToolTriggerSchema,
    prompt: z.string().trim().min(1).max(16_000),
    precheck: automationPrecheckSchema.optional(),
  }),
  z.strictObject({ action: z.literal('update'), id: recordId, ...automationWriteFields }),
  z.strictObject({
    action: z.literal('pause'),
    id: recordId,
    reason: z.string().max(1000).optional(),
  }),
  z.strictObject({ action: z.literal('resume'), id: recordId }),
  z.strictObject({ action: z.literal('delete'), id: recordId }),
  z.strictObject({ action: z.literal('run_now'), id: recordId }),
  z.strictObject({
    action: z.literal('runs'),
    id: recordId,
    limit: z.number().int().positive().max(100).optional(),
  }),
]);
export type AutomationsToolInput = z.infer<typeof automationsToolInputSchema>;
