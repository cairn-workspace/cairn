import type { RawEvent } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { extractObservedQuota } from '../src/observed-quota.js';

function rawEvent(body: unknown, at = 1_700_000_000_000): RawEvent {
  return {
    seq: 1,
    at,
    sessionId: 'sess-1',
    agentPath: [],
    record: {
      kind: 'runtime_event',
      body,
    },
  } as unknown as RawEvent;
}

describe('extractObservedQuota', () => {
  test('extracts Claude rate_limit_event account window', () => {
    const update = extractObservedQuota(
      rawEvent({
        type: 'rate_limit_event',
        rate_limit_info: {
          rateLimitType: 'five_hour',
          utilization: 0.42,
          resetsAt: 1_700_010_000,
        },
      }),
    );
    expect(update).not.toBeNull();
    expect(update?.observedAt).toBe(1_700_000_000_000);
    expect(update?.windows).toEqual([
      {
        id: 'five_hour',
        name: '5h',
        usedPercent: 42,
        durationMs: 5 * 3_600_000,
        resetsAt: new Date(1_700_010_000 * 1000).toISOString(),
        scope: { kind: 'account' },
      },
    ]);
  });

  test('extracts Codex account/rateLimits/updated primary and secondary windows', () => {
    const update = extractObservedQuota(
      rawEvent({
        method: 'account/rateLimits/updated',
        params: {
          rateLimits: {
            primary: {
              usedPercent: 65,
              windowDurationMins: 300,
              resetsAt: 1_700_020_000,
            },
            secondary: {
              usedPercent: 18,
              windowDurationMins: 10_080,
              resetsAt: 1_700_500_000,
            },
          },
        },
      }),
    );
    expect(update?.windows).toHaveLength(2);
    expect(update?.windows[0]).toMatchObject({
      id: 'primary',
      usedPercent: 65,
      durationMs: 300 * 60_000,
      scope: { kind: 'account' },
    });
    expect(update?.windows[1]).toMatchObject({
      id: 'secondary',
      usedPercent: 18,
      durationMs: 10_080 * 60_000,
      scope: { kind: 'account' },
    });
  });

  test('returns null for unrelated runtime events', () => {
    expect(extractObservedQuota(rawEvent({ type: 'assistant', text: 'hello' }))).toBeNull();
  });
});
