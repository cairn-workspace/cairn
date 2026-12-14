import { describe, expect, test } from 'vitest';
import { describeDispatchOutcome } from '../src/services/coordinator-tool-summary.js';

const STARTED = 'Started on tw-dev; Cairn will report back automatically when it finishes.';

describe('describeDispatchOutcome', () => {
  test('a plain start says only where it started', () => {
    const plain = describeDispatchOutcome({ status: 'opening', machineName: 'tw-dev' });
    expect(plain.summary).toBe(STARTED);
    expect(plain.note).not.toContain('model switch');
  });

  test('a rate-limited #1 is named in one short clause', () => {
    const plain = describeDispatchOutcome({
      status: 'opening',
      machineName: 'tw-dev',
      modelFallback: {
        from: 'claude-code/claude-sonnet-4-6',
        to: 'codex/gpt-5.5',
        reason: 'rate_limited',
      },
    });
    expect(plain.summary).toBe(
      `claude-code/claude-sonnet-4-6 is rate limited, so this task uses the next top model codex/gpt-5.5. ${STARTED}`,
    );
    expect(plain.note).toContain('mention the model switch in one short clause');
  });

  test('an unavailable #1 says unavailable', () => {
    const plain = describeDispatchOutcome({
      status: 'opening',
      machineName: 'tw-dev',
      modelFallback: { from: 'a/x', to: 'b/y', reason: 'unavailable' },
    });
    expect(
      plain.summary.startsWith('a/x is unavailable, so this task uses the next top model b/y.'),
    ).toBe(true);
  });
});
