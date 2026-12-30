import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  RawEvent,
} from '@botiverse/oar';
import { describe, expect, test, vi } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import { extractObservedAccountQuota } from '../src/quota/observed-quota.js';

function frameEvent(type: string, native: Record<string, unknown>, seq = 1): RawEvent {
  return {
    sessionId: 'native-1',
    agentPath: [],
    seq,
    receivedAt: 1_000 + seq,
    kind: 'frame',
    body: {
      type,
      native,
      events: [],
    },
  } as unknown as RawEvent;
}

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/mock',
  version: 'test',
};

describe('extractObservedAccountQuota', () => {
  test('parses Claude rate_limit_event unifiedWindows with fractional percentages and epoch resets', () => {
    const fiveHourResetSec = 1_798_275_600;
    const sevenDayResetSec = 1_798_707_600;
    const record = frameEvent('rate_limit_event', {
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        unifiedWindows: {
          five_hour: {
            utilization: 0.425,
            resetsAt: fiveHourResetSec,
          },
          seven_day: {
            utilization: 0.12,
            resetsAt: sevenDayResetSec,
          },
        },
      },
    });

    const observed = extractObservedAccountQuota('claude', record);
    expect(observed).not.toBeNull();
    expect(observed?.vendor).toBe('claude');
    expect(observed?.rateLimited).toBe(false);
    expect(observed?.windows).toEqual([
      {
        id: 'five_hour',
        name: 'five_hour',
        durationMs: 5 * 3_600_000,
        scope: { kind: 'account' },
        usedPercent: 42.5,
        resetsAt: new Date(fiveHourResetSec * 1000).toISOString(),
      },
      {
        id: 'seven_day',
        name: 'seven_day',
        durationMs: 7 * 24 * 3_600_000,
        scope: { kind: 'account' },
        usedPercent: 12,
        resetsAt: new Date(sevenDayResetSec * 1000).toISOString(),
      },
    ]);
  });

  test('parses Claude top-level single window, marks rejected without overage as rateLimited, and ignores epoch 0 resets', () => {
    const rejected = frameEvent('rate_limit_event', {
      rate_limit_info: {
        rateLimitType: 'five_hour',
        status: 'rejected',
        resetsAt: 0,
      },
    });
    const observedRejected = extractObservedAccountQuota('claude', rejected);
    expect(observedRejected?.rateLimited).toBe(true);
    expect(observedRejected?.windows).toEqual([
      {
        id: 'five_hour',
        name: 'five_hour',
        durationMs: 5 * 3_600_000,
        scope: { kind: 'account' },
        usedPercent: 100,
      },
    ]);

    const overageAllowed = frameEvent('rate_limit_event', {
      rate_limit_info: {
        rate_limit_type: 'five_hour',
        status: 'rejected',
        overage_status: 'allowed',
        utilization: 1,
        resets_at: 1_798_275_600,
      },
    });
    const observedOverage = extractObservedAccountQuota('claude', overageAllowed);
    expect(observedOverage?.rateLimited).toBe(false);
    expect(observedOverage?.windows[0]?.usedPercent).toBe(100);
    expect(observedOverage?.windows[0]?.resetsAt).toBe(
      new Date(1_798_275_600 * 1000).toISOString(),
    );
  });

  test('parses Codex account/rateLimits/updated matching projectCodexUsage bucket ids and scopes', () => {
    const resetA = 1_798_275_600;
    const resetB = 1_798_707_600;
    const record = frameEvent('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 33.4, windowDurationMins: 300, resetsAt: resetA },
        secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: resetB },
        planType: 'pro',
        rateLimitReachedType: 'usage_limit',
        credits: { hasCredits: false, unlimited: false },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: 'codex',
          primary: { usedPercent: 33.4, windowDurationMins: 300, resetsAt: resetA },
          planType: 'pro',
        },
        codex_spark: {
          limitId: 'codex_spark',
          limitName: 'GPT-5.3-Codex-Spark',
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: resetA },
          planType: 'pro',
        },
      },
    });

    const observed = extractObservedAccountQuota('codex', record);
    expect(observed).not.toBeNull();
    expect(observed?.vendor).toBe('codex');
    expect(observed?.plan).toBe('pro');
    expect(observed?.rateLimited).toBe(true);
    expect(observed?.windows).toEqual([
      {
        id: 'codex:primary',
        name: 'codex:primary',
        durationMs: 300 * 60_000,
        scope: { kind: 'account' },
        usedPercent: 33.4,
        resetsAt: new Date(resetA * 1000).toISOString(),
      },
      {
        id: 'codex:secondary',
        name: 'codex:secondary',
        durationMs: 10080 * 60_000,
        scope: { kind: 'account' },
        usedPercent: 12,
        resetsAt: new Date(resetB * 1000).toISOString(),
      },
      {
        id: 'codex_spark:primary',
        name: 'codex_spark:primary',
        durationMs: 300 * 60_000,
        scope: { kind: 'model', name: 'GPT-5.3-Codex-Spark' },
        usedPercent: 5,
        resetsAt: new Date(resetA * 1000).toISOString(),
      },
    ]);

    const withCredits = frameEvent('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: resetA },
        rateLimitReachedType: 'usage_limit',
        credits: { hasCredits: true },
      },
    });
    expect(extractObservedAccountQuota('codex', withCredits)?.rateLimited).toBe(false);
  });

  test('returns null for non-emitting runtimes and non-quota frames', () => {
    const claudeFrame = frameEvent('rate_limit_event', {
      rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.5 },
    });
    expect(extractObservedAccountQuota('antigravity', claudeFrame)).toBeNull();
    expect(extractObservedAccountQuota('gemini', claudeFrame)).toBeNull();
    expect(extractObservedAccountQuota('opencode', claudeFrame)).toBeNull();
    expect(
      extractObservedAccountQuota('claude', frameEvent('assistant', { text: 'hello' })),
    ).toBeNull();
    expect(
      extractObservedAccountQuota('claude', {
        sessionId: 'native-1',
        seq: 2,
        at: '2026-12-26T08:00:00.000Z',
        kind: 'request',
        body: { id: 'r1', direction: 'toRuntime', payload: { kind: 'prompt', input: 'hi' } },
      } as unknown as RawEvent),
    ).toBeNull();
  });

  test('runOarWorkerSession forwards raw frames to onRawEvent and swallows observer errors', async () => {
    const quotaRecord = frameEvent('rate_limit_event', {
      rate_limit_info: {
        unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1_798_275_600 } },
      },
    });
    const endRecord = frameEvent('result', { subtype: 'success' }, 2);
    (endRecord.body as unknown as { events: unknown[] }).events = [
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ];

    let observer: ((record: RawEvent) => void) | undefined;
    const fakeSession: OarRuntimeSession = {
      id: 'native-raw-1',
      rawEvents(cb) {
        observer = cb;
        return () => {
          if (observer === cb) observer = undefined;
        };
      },
      async prompt(): Promise<ControlOutcome> {
        const request = {
          sessionId: 'native-raw-1',
          agentPath: [],
          seq: 0,
          receivedAt: 1_000,
          kind: 'request' as const,
          id: 'prompt-1',
          direction: 'toRuntime' as const,
          body: { kind: 'prompt' as const, input: 'hello' },
        };
        const response = {
          sessionId: 'native-raw-1',
          agentPath: [],
          seq: 1,
          receivedAt: 1_001,
          kind: 'response' as const,
          requestId: 'prompt-1',
          body: { kind: 'accepted' as const },
        };
        observer?.(quotaRecord);
        observer?.(endRecord);
        return { kind: 'accepted', seq: 0, requestId: 'prompt-1', request, response };
      },
      async deliver(_input: string, _options?: DeliverOptions): Promise<DeliverResult> {
        const outcome = await this.prompt('hello');
        return {
          landed: 'prompted',
          inputId: 'deliver-1',
          result: outcome,
        } as DeliverResult;
      },
      async abort(): Promise<ControlOutcome> {
        throw new Error('unexpected abort');
      },
      async dispose() {},
    };

    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => fakeSession,
    };

    const seen: RawEvent[] = [];
    const onRawEvent = vi.fn((record: RawEvent) => {
      seen.push(record);
      if (record === quotaRecord) throw new Error('observer boom');
    });

    let lastGlobalSeq = 0;
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-raw-1',
        runEpoch: 1,
        prompt: 'hello',
        runtime: 'claude',
        cwd: process.cwd(),
      },
      {
        createClient: () => client,
        append: async (req) => {
          lastGlobalSeq += req.records.length;
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq,
          };
        },
        reportStatus: async () => {},
        onRawEvent,
      },
    );

    expect(result.status, result.error).toBe('completed');
    expect(seen).toContain(quotaRecord);
    expect(seen).toContain(endRecord);
  });
});
