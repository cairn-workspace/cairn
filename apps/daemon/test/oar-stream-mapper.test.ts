import type { Frame } from '@botiverse/oar';
import { mapOarRawEvent } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';

function failedTurnFrame(outcome: Record<string, unknown>): Frame {
  return {
    kind: 'frame',
    sessionId: 'native-session',
    agentPath: [],
    seq: 1,
    receivedAt: 1_800_000_000_000,
    body: {
      type: 'result',
      native: {},
      events: [{ kind: 'turn_ended', outcome: JSON.parse(JSON.stringify(outcome)) }],
    },
  };
}

describe('mapOarRawEvent failure payloads', () => {
  test('preserves structured auth failure evidence at the payload top level', () => {
    const [part] = mapOarRawEvent(
      failedTurnFrame({
        kind: 'failed',
        failure: 'auth',
        credential: 'rejected',
        status: 403,
        reason: '403 TOS_VIOLATION',
        appealUrl: 'https://provider.example/appeal',
        verificationUrl: 'https://provider.example/verify',
      }),
    );

    expect(part?.kind).toBe('error');
    expect(part?.payload).toMatchObject({
      outcome: 'failed',
      failure: 'auth',
      credential: 'rejected',
      status: 403,
      reason: '403 TOS_VIOLATION',
      appealUrl: 'https://provider.example/appeal',
      verificationUrl: 'https://provider.example/verify',
    });
  });

  test('preserves quota reset evidence at the payload top level', () => {
    const [part] = mapOarRawEvent(
      failedTurnFrame({
        kind: 'failed',
        failure: 'quota',
        status: 429,
        reason: 'usage limit reached',
        resetsAt: '2027-01-15T00:00:00.000Z',
        rateLimitType: 'five_hour',
      }),
    );

    expect(part?.payload).toMatchObject({
      outcome: 'failed',
      failure: 'quota',
      status: 429,
      reason: 'usage limit reached',
      resetsAt: '2027-01-15T00:00:00.000Z',
      rateLimitType: 'five_hour',
    });
  });
});
