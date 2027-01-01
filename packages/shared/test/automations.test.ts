import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_MAX_PATH_LENGTH,
  AUTOMATION_MAX_PATH_SEGMENTS,
  AUTOMATION_MAX_REGEX_LENGTH,
  AUTOMATION_PRECHECK_MAX_TIMEOUT_MS,
  automationFilterClauseSchema,
  automationFilterSchema,
  automationPrecheckSchema,
  automationRunRecordSchema,
  automationWaitSpecSchema,
  isSafeAutomationPath,
  isSafeAutomationRegex,
} from '../src/protocol/automations.js';

describe('automations security and protocol contracts', () => {
  it('enforces length, segment count, non-empty segment, and prototype-pollution guards in isSafeAutomationPath', () => {
    expect(AUTOMATION_MAX_PATH_LENGTH).toBe(256);
    expect(AUTOMATION_MAX_PATH_SEGMENTS).toBe(32);
    expect(AUTOMATION_MAX_REGEX_LENGTH).toBe(200);
    expect(isSafeAutomationPath('event.payload.status')).toBe(true);
    expect(isSafeAutomationPath('a'.repeat(AUTOMATION_MAX_PATH_LENGTH))).toBe(true);
    expect(isSafeAutomationPath(Array(AUTOMATION_MAX_PATH_SEGMENTS).fill('a').join('.'))).toBe(
      true,
    );

    for (const unsafe of [
      '',
      'a'.repeat(AUTOMATION_MAX_PATH_LENGTH + 1),
      Array(AUTOMATION_MAX_PATH_SEGMENTS + 1)
        .fill('a')
        .join('.'),
      '.leading',
      'trailing.',
      'a..b',
      '__proto__',
      'payload.__proto__.polluted',
      'constructor',
      'a.constructor.b',
      'prototype',
      'a.prototype.b',
    ]) {
      expect(isSafeAutomationPath(unsafe)).toBe(false);
    }
  });

  it('accepts safe regex patterns including char classes, named/non-capturing groups, lazy quantifiers, and <=2 wildcards', () => {
    for (const safe of [
      '^deploy-(prod|staging)$',
      '[a\\]b]+',
      '[]a]+',
      '[^]a]+',
      '(?<env>prod|dev)-\\d{1,3}?',
      '(?:prefix-)[a-z]+',
      '.*error.*timeout',
      'a'.repeat(AUTOMATION_MAX_REGEX_LENGTH),
    ]) {
      expect(isSafeAutomationRegex(safe)).toBe(true);
    }
  });

  it('rejects invalid, backreference, lookaround, nested-quantifier, alternation-loop, nullable-loop, and >2 wildcard regexes', () => {
    for (const unsafe of [
      '',
      'a'.repeat(AUTOMATION_MAX_REGEX_LENGTH + 1),
      '[unclosed',
      '(a)\\1',
      '(?<x>a)\\k<x>',
      '(?=foo)bar',
      '(?=a:b)c',
      '(?!foo)bar',
      '(?<=foo)bar',
      '(?<=a>b)c',
      '(?<!foo)bar',
      '(a+)+',
      '(a*)*',
      '([a-z]+){2,}',
      '(\\d+)+',
      '(a{2})+',
      '(a|b)+',
      '(foo|bar)*',
      '(a|b){2}',
      '(a?)+',
      '(a|)+',
      '()+',
      '.*.*.*',
      '.+.+.+',
      '(.+)(.*)(.*)',
    ]) {
      expect(isSafeAutomationRegex(unsafe)).toBe(false);
    }
  });

  it('validates filter clauses, filter groups, wait specs, prechecks, and run records', () => {
    expect(
      automationFilterClauseSchema.parse({
        path: 'event.branch',
        regex: '^release/v\\d+$',
      }),
    ).toEqual({
      path: 'event.branch',
      regex: '^release/v\\d+$',
    });

    const missingOp = automationFilterClauseSchema.safeParse({ path: 'event.branch' });
    expect(missingOp.success).toBe(false);
    if (!missingOp.success) {
      expect(missingOp.error.issues[0]?.message).toBe(
        'filter clause requires equals, oneOf, exists or regex',
      );
    }

    expect(
      automationFilterClauseSchema.safeParse({ path: 'event.__proto__', equals: 'x' }).success,
    ).toBe(false);
    expect(
      automationFilterClauseSchema.safeParse({ path: 'event.branch', regex: '(a+)+' }).success,
    ).toBe(false);

    expect(
      automationFilterSchema.parse({
        all: [{ path: 'event.status', equals: 'failed' }],
      }),
    ).toBeDefined();
    expect(automationFilterSchema.safeParse({}).success).toBe(false);
    expect(automationFilterSchema.safeParse({ all: [], any: [] }).success).toBe(false);

    expect(automationWaitSpecSchema.parse({ timeoutMs: 5_000 })).toEqual({ timeoutMs: 5_000 });
    expect(automationWaitSpecSchema.safeParse({ timeoutMs: 0 }).success).toBe(false);
    expect(
      automationWaitSpecSchema.safeParse({ timeoutMs: 30 * 24 * 60 * 60_000 + 1 }).success,
    ).toBe(false);
    expect(automationWaitSpecSchema.safeParse({ timeoutMs: 5_000, extra: true }).success).toBe(
      false,
    );

    expect(
      automationPrecheckSchema.parse({
        command: '  git status --short  ',
        timeoutMs: AUTOMATION_PRECHECK_MAX_TIMEOUT_MS,
      }),
    ).toEqual({
      command: 'git status --short',
      timeoutMs: AUTOMATION_PRECHECK_MAX_TIMEOUT_MS,
    });
    expect(
      automationPrecheckSchema.safeParse({
        command: 'git status',
        timeoutMs: AUTOMATION_PRECHECK_MAX_TIMEOUT_MS + 1,
      }).success,
    ).toBe(false);

    expect(
      automationRunRecordSchema.parse({
        id: 'run-1',
        scheduleId: 'sched-1',
        teamId: 'team-1',
        threadId: null,
        triggerKind: 'schedule',
        triggerKey: null,
        status: 'completed',
        precheckExitCode: 0,
        precheckOutput: null,
        tokensUsed: 120,
        causedByAutomationId: null,
        error: null,
        sessionId: 'sess-1',
        createdAt: 1_700_000_000_000,
        startedAt: 1_700_000_001_000,
        finishedAt: 1_700_000_002_000,
      }),
    ).toMatchObject({ id: 'run-1', status: 'completed', tokensUsed: 120 });
  });
});
