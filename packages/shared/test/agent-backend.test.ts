import { describe, expect, it } from 'vitest';
import {
  BACKEND_RUNTIME_IDS,
  COORDINATOR_COMPACT_AT,
  compactAtForModel,
  contextTokensOf,
  isBackendRuntimeId,
  WORKER_COMPACT_AT,
} from '../src/models/agent-backend.js';

describe('agent-backend', () => {
  it('computes compactAt thresholds across context window tiers and exact boundaries', () => {
    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 900_000 })).toBe(367_000);
    expect(compactAtForModel({ kind: 'task', contextWindow: 900_000 })).toBe(320_000);

    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 250_000 })).toBe(212_500);
    expect(compactAtForModel({ kind: 'task', contextWindow: 250_000 })).toBe(200_000);

    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 500_000 })).toBe(300_000);
    expect(compactAtForModel({ kind: 'task', contextWindow: 500_000 })).toBe(260_000);

    expect(compactAtForModel({ kind: 'coordinator', contextWindow: 200_000 })).toBe(
      COORDINATOR_COMPACT_AT,
    );
    expect(compactAtForModel({ kind: 'task', contextWindow: 200_000 })).toBe(WORKER_COMPACT_AT);
  });

  it('exposes managed runtime ids excluding pi and validates runtime id strings', () => {
    expect(BACKEND_RUNTIME_IDS).toContain('claude-code');
    expect(BACKEND_RUNTIME_IDS).not.toContain('pi');
    for (const id of BACKEND_RUNTIME_IDS) {
      expect(isBackendRuntimeId(id)).toBe(true);
    }
    expect(isBackendRuntimeId('pi')).toBe(false);
    expect(isBackendRuntimeId('unknown')).toBe(false);
    expect(isBackendRuntimeId(null)).toBe(false);
    expect(isBackendRuntimeId(123)).toBe(false);
    expect(isBackendRuntimeId({})).toBe(false);
  });

  it('sums context tokens safely for partial or missing usage', () => {
    expect(contextTokensOf(null)).toBe(0);
    expect(contextTokensOf(undefined)).toBe(0);
    expect(contextTokensOf({ input: 100, output: 50, cacheRead: 25, cacheWrite: 5 })).toBe(180);
    expect(contextTokensOf({ input: 10, cacheRead: null })).toBe(10);
  });
});
