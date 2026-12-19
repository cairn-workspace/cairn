import type { RawEvent } from '@botiverse/oar';
import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  extractOarSessionUsage,
  extractRecordUsage,
} from '../src/services/oar/run-timeline-shared.js';
import {
  automaticRetryDueAt,
  classifyOarFailure,
  resolvedClassFor,
} from '../src/services/tasks/retry-policy.js';

describe('s156: OAR observe usage + failureAdvice wiring', () => {
  it('extractOarSessionUsage delegates to @botiverse/oar/observe usageOf and contextUsageOf', () => {
    const records: RawEvent[] = [
      {
        kind: 'frame',
        seq: 0,
        receivedAt: 1_000,
        sessionId: 'sess-1',
        agentPath: [],
        body: {
          type: 'system',
          native: null,
          events: [{ kind: 'model', model: 'claude-sonnet-4-6' }],
        },
      },
      {
        kind: 'frame',
        seq: 1,
        receivedAt: 2_000,
        sessionId: 'sess-1',
        spanId: 'turn-1',
        agentPath: [],
        body: {
          type: 'assistant',
          native: null,
          events: [
            {
              kind: 'usage',
              usage: {
                tokens: {
                  input: 1200,
                  output: 450,
                  cacheRead: 300,
                  cacheWrite: 100,
                },
                context: {
                  tokens: 1650,
                  contextWindow: 200_000,
                  percent: (1650 / 200_000) * 100,
                },
              },
            },
          ],
        },
      },
      {
        kind: 'frame',
        seq: 2,
        receivedAt: 3_000,
        sessionId: 'sess-1',
        spanId: 'turn-2',
        agentPath: ['sub-1'],
        body: {
          type: 'assistant',
          native: null,
          events: [
            {
              kind: 'usage',
              usage: {
                tokens: {
                  input: 800,
                  output: 250,
                  cacheRead: 50,
                },
              },
            },
          ],
        },
      },
      {
        kind: 'frame',
        seq: 3,
        receivedAt: 4_000,
        sessionId: 'sess-1',
        spanId: 'turn-2',
        agentPath: [],
        body: {
          type: 'assistant',
          native: null,
          events: [
            {
              kind: 'usage',
              usage: {
                context: {
                  tokens: 2700,
                  contextWindow: 200_000,
                  percent: (2700 / 200_000) * 100,
                },
              },
            },
          ],
        },
      },
    ];

    const result = extractOarSessionUsage(records, 'sess-1');
    expect(result.model).toBe('claude-sonnet-4-6');
    expect(result.usage).toEqual({
      input: 2000,
      output: 700,
      cacheRead: 350,
      cacheWrite: 100,
      contextTokens: 2700,
      contextWindow: 200_000,
    });
  });

  it('extractRecordUsage reads canonical OAR UsageReport shapes and falls back to legacy payloads', () => {
    const canonical = extractRecordUsage({
      sessionId: 'sess-1',
      runEpoch: 1,
      globalSeq: 1,
      oarSeq: 1,
      at: 1_000,
      kind: 'usage',
      payload: {
        total: { input: 500, output: 120, cacheRead: 80, cacheWrite: 20 },
        context: { tokens: 620, contextWindow: 128_000 },
        model: 'gpt-5',
      },
    } satisfies StreamRecord);
    expect(canonical.model).toBe('gpt-5');
    expect(canonical.cumulative).toEqual({
      input: 500,
      output: 120,
      cacheRead: 80,
      cacheWrite: 20,
    });
    expect(canonical.contextTokens).toBe(620);
    expect(canonical.contextWindow).toBe(128_000);

    const legacy = extractRecordUsage({
      sessionId: 'sess-1',
      runEpoch: 1,
      globalSeq: 2,
      oarSeq: 2,
      at: 2_000,
      kind: 'usage',
      payload: {
        usage: { input: 42, output: 18 },
        model: 'claude-opus-4-6',
      },
    } satisfies StreamRecord);
    expect(legacy.model).toBe('claude-opus-4-6');
    expect(legacy.perCall).toEqual({
      input: 42,
      output: 18,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('classifyOarFailure maps OAR FailureClass via @botiverse/oar/observe failureAdvice', () => {
    expect(classifyOarFailure('rate_limited').failureClass).toBe('rate_limit');
    expect(classifyOarFailure('overloaded').failureClass).toBe('transient');
    expect(classifyOarFailure('provider').failureClass).toBe('transient');
    expect(classifyOarFailure('runtime_exited').failureClass).toBe('transient');
    expect(classifyOarFailure('auth').failureClass).toBe('permanent');
    expect(classifyOarFailure('billing').failureClass).toBe('permanent');
    expect(classifyOarFailure('input_too_large').failureClass).toBe('permanent');
    expect(classifyOarFailure('model_refused').failureClass).toBe('permanent');

    const now = Date.parse('2026-12-13T03:00:00.000Z');
    const resetsAt = '2026-12-13T03:10:00.000Z';
    const rl = classifyOarFailure('rate_limited', { resetsAt, now });
    expect(rl.failureClass).toBe('rate_limit');
    expect(rl.resetAt).toBe(Date.parse(resetsAt));
    expect(rl.retryAfterMs).toBe(10 * 60_000);
  });

  it('automaticRetryDueAt and resolvedClassFor respect structured oarFailure and resetsAt', () => {
    const failedAt = Date.parse('2026-12-13T03:00:00.000Z');
    const resetsAt = '2026-12-13T03:02:00.000Z';

    const dueAt = automaticRetryDueAt(failedAt, {
      retryAttempt: 0,
      retryClass: null,
      retryNextAt: null,
      errorMessage: 'generic failure message without keywords',
      failureCode: null,
      oarFailure: 'rate_limited',
      oarFailureResetsAt: resetsAt,
    });
    expect(dueAt).toBe(Date.parse(resetsAt));

    const authResolved = resolvedClassFor(
      {
        errorMessage: 'transient-looking text that should be overridden by structured auth class',
        retryClass: null,
        failureCode: null,
        oarFailure: 'auth',
        oarFailureResetsAt: null,
      },
      failedAt,
    );
    expect(authResolved.failureClass).toBe('permanent');
  });
});
