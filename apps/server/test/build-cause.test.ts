import { STOP_MESSAGE } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { classifyBuildCause, STUCK_THRESHOLD_MS } from '../src/lib/build-cause.js';

describe('build-cause', () => {
  it('classifies reached-pr, active, stuck-waiting, and cancelled outcomes', () => {
    expect(classifyBuildCause({ prNumber: 42, errorMessage: 'fatal: err', ageMs: 0 })).toBe(
      'reached-pr',
    );
    expect(
      classifyBuildCause({ prNumber: null, errorMessage: null, ageMs: STUCK_THRESHOLD_MS - 1 }),
    ).toBe('active');
    expect(
      classifyBuildCause({ prNumber: null, errorMessage: null, ageMs: STUCK_THRESHOLD_MS }),
    ).toBe('stuck-waiting');
    expect(classifyBuildCause({ prNumber: null, errorMessage: STOP_MESSAGE, ageMs: 10 })).toBe(
      'cancelled',
    );
  });

  it('classifies stage patterns and fallback causes', () => {
    expect(
      classifyBuildCause({ prNumber: null, errorMessage: 'git push failed: rejected', ageMs: 10 }),
    ).toBe('git');
    expect(
      classifyBuildCause({
        prNumber: null,
        errorMessage: 'no agent assigned to the plan slot',
        ageMs: 10,
      }),
    ).toBe('unstaffed');
    expect(classifyBuildCause({ prNumber: null, errorMessage: '本轮无人认领', ageMs: 10 })).toBe(
      'unclaimed',
    );
    expect(
      classifyBuildCause({
        prNumber: null,
        errorMessage: 'session s1 not found on this machine',
        ageMs: 10,
      }),
    ).toBe('session-lost');
    expect(
      classifyBuildCause({ prNumber: null, errorMessage: '429 rate limit exceeded', ageMs: 10 }),
    ).toBe('provider-network');
    expect(
      classifyBuildCause({ prNumber: null, errorMessage: 'completely mysterious blip', ageMs: 10 }),
    ).toBe('other');
  });
});
