import { describe, expect, test } from 'vitest';
import {
  formatSessionStalledReason,
  oarFailureReasonOf,
} from '../src/services/oar/oar-stream-tail-cache.js';

describe('oar-stream-tail-cache session_stalled attribution', () => {
  test('formats session_stalled reason with duration and last record kind', () => {
    expect(formatSessionStalledReason({ silentForMs: 90_400, lastRecordKind: 'tool_result' })).toBe(
      'session stalled after 90s of silence (last record: tool_result)',
    );
    expect(formatSessionStalledReason({ silentForMs: 250 })).toBe(
      'session stalled after 1s of silence',
    );
    expect(formatSessionStalledReason({})).toBe('session stalled');
    expect(formatSessionStalledReason({ silentForMs: -5, lastRecordKind: 'assistant' })).toBe(
      'session stalled (last record: assistant)',
    );
  });

  test('falls back to session_stalled when no explicit error record exists in current turn', () => {
    expect(
      oarFailureReasonOf([
        { kind: 'user', payload: { text: 'run task' } },
        {
          kind: 'lifecycle',
          payload: { event: 'session_stalled', silentForMs: 120_000, lastRecordKind: 'assistant' },
        },
        { kind: 'lifecycle', payload: { event: 'turn_ended', outcome: 'failed' } },
      ]),
    ).toBe('session stalled after 120s of silence (last record: assistant)');
  });

  test('prefers explicit error record over session_stalled', () => {
    expect(
      oarFailureReasonOf([
        {
          kind: 'lifecycle',
          payload: { event: 'session_stalled', silentForMs: 60_000 },
        },
        { kind: 'error', payload: { message: 'runner crashed' } },
      ]),
    ).toBe('runner crashed');
  });

  test('does not fall back across a user message or completed turn_ended boundary', () => {
    expect(
      oarFailureReasonOf([
        {
          kind: 'lifecycle',
          payload: { event: 'session_stalled', silentForMs: 60_000 },
        },
        { kind: 'user', payload: { text: 'retry' } },
      ]),
    ).toBeNull();

    expect(
      oarFailureReasonOf([
        {
          kind: 'lifecycle',
          payload: { event: 'session_stalled', silentForMs: 60_000 },
        },
        { kind: 'lifecycle', payload: { event: 'turn_ended', outcome: 'completed' } },
      ]),
    ).toBeNull();
  });
});
