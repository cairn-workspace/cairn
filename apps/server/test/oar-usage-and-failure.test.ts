import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { extractRecordUsage } from '../src/services/oar/run-timeline-shared.js';
import {
  automaticRetryDueAt,
  classifyOarFailure,
  resolvedClassFor,
} from '../src/services/tasks/retry-policy.js';

describe('s156: OAR observe usage + failureAdvice wiring', () => {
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
      input: 400,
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
