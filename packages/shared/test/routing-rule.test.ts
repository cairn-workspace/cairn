import { describe, expect, it } from 'vitest';
import {
  COORDINATOR_DEFAULT_REASONS,
  coordinatorDefaultSchema,
  isSessionStepKind,
  patchRoutingRuleBodySchema,
  ROUTE_USES,
  RULE_ISSUE_REASONS,
  routeOverrideInputSchema,
  routeOverrideSchema,
  routeUseSchema,
  ruleFixSchema,
  ruleIssueSchema,
  withPlatform,
} from '../src/models/routing-rule.js';

describe('routing-rule', () => {
  it('sets, replaces, and strips os via withPlatform while dropping empty objects', () => {
    expect(withPlatform(null, null)).toBeNull();
    expect(withPlatform(undefined, null)).toBeNull();
    expect(withPlatform({}, null)).toBeNull();

    expect(withPlatform(null, 'macos')).toEqual({
      requiredCapabilities: { os: 'macos' },
    });

    expect(
      withPlatform(
        { machineId: 'm-1', requiredCapabilities: { os: 'linux', mcpServers: ['github'] } },
        'macos',
      ),
    ).toEqual({
      machineId: 'm-1',
      requiredCapabilities: { mcpServers: ['github'], os: 'macos' },
    });

    expect(
      withPlatform(
        { machineId: 'm-1', requiredCapabilities: { os: 'linux', mcpServers: ['github'] } },
        null,
      ),
    ).toEqual({
      machineId: 'm-1',
      requiredCapabilities: { mcpServers: ['github'] },
    });

    const clearedCaps = withPlatform(
      { machineId: 'm-1', requiredCapabilities: { os: 'linux' } },
      null,
    );
    expect(clearedCaps).toEqual({ machineId: 'm-1' });
    expect('requiredCapabilities' in (clearedCaps ?? {})).toBe(false);

    expect(withPlatform({ requiredCapabilities: { os: 'linux' } }, null)).toBeNull();
  });

  it('classifies session step kinds accurately via isSessionStepKind', () => {
    for (const sessionKind of ['plan', 'build', 'session', 'verify'] as const) {
      expect(isSessionStepKind(sessionKind)).toBe(true);
    }
    for (const nonSessionKind of ['merge', 'chief', 'review'] as const) {
      expect(isSessionStepKind(nonSessionKind)).toBe(false);
    }
  });

  it('validates routeOverrideSchema deferredStart variants and routeOverrideInputSchema omissions', () => {
    const lowMem = {
      machineId: 'm-1',
      accountId: 'acct-1',
      deferredStart: {
        reason: 'runner_memory_low' as const,
        message: 'Low memory',
        requestedAt: 1_700_000_000_000,
      },
    };
    expect(routeOverrideSchema.parse(lowMem)).toEqual(lowMem);

    expect(
      routeOverrideSchema.parse({
        deferredStart: {
          reason: 'runner_offline',
          message: 'Runner offline',
          requestedAt: 1_700_000_000_000,
        },
      }),
    ).toBeDefined();

    expect(
      routeOverrideSchema.parse({
        deferredStart: {
          reason: 'prerequisite_task',
          afterTaskId: 'task-1',
          message: 'Waiting on dependency',
          requestedAt: 1_700_000_000_000,
        },
      }),
    ).toBeDefined();

    expect(
      routeOverrideSchema.safeParse({
        deferredStart: {
          reason: 'prerequisite_task',
          message: 'Missing afterTaskId',
          requestedAt: 1_700_000_000_000,
        },
      }).success,
    ).toBe(false);

    const stripped = routeOverrideInputSchema.parse({
      machineId: 'm-1',
      model: { provider: 'openai', modelId: 'gpt-5' },
      deferredStart: lowMem.deferredStart,
    });
    expect(stripped).toEqual({ machineId: 'm-1' });
  });

  it('validates patchRoutingRuleBodySchema non-empty refinement and enum schemas', () => {
    const empty = patchRoutingRuleBodySchema.safeParse({});
    expect(empty.success).toBe(false);
    if (!empty.success) {
      expect(empty.error.issues[0]?.message).toBe('empty patch');
    }

    expect(patchRoutingRuleBodySchema.parse({ machineId: null })).toEqual({ machineId: null });
    expect(patchRoutingRuleBodySchema.parse({ provider: 'anthropic' })).toEqual({
      provider: 'anthropic',
    });
    expect(patchRoutingRuleBodySchema.safeParse({ provider: '   ' }).success).toBe(false);
    expect(patchRoutingRuleBodySchema.safeParse({ modelId: '' }).success).toBe(false);

    expect(ROUTE_USES).toEqual(['coordinator']);
    expect(routeUseSchema.parse('coordinator')).toBe('coordinator');
    expect(routeUseSchema.safeParse('worker').success).toBe(false);

    for (const reason of COORDINATOR_DEFAULT_REASONS) {
      expect(
        coordinatorDefaultSchema.parse({ reason, provider: null, modelId: null }),
      ).toMatchObject({ reason });
    }

    for (const reason of RULE_ISSUE_REASONS) {
      expect(
        ruleIssueSchema.parse({
          use: 'coordinator',
          reason,
          suggested: ruleFixSchema.parse({
            provider: 'anthropic',
            modelId: 'claude-sonnet-4-6',
            machineId: null,
            expectedUpdatedAt: 1_700_000_000_000,
          }),
        }),
      ).toMatchObject({ use: 'coordinator', reason });
    }
  });
});
