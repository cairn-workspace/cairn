import { describe, expect, test } from 'vitest';
import {
  parseWorkerStaleMemoryHints,
  stripWorkerStaleMemoryLines,
} from '../src/protocol/worker-stale-memory.js';

describe('worker stale memory hint protocol (#6143)', () => {
  test('parses multi-line labeled stale memory hints and strips them from visible output', () => {
    const reply = [
      'Implemented the concurrency guard.',
      'STALE_MEMORY_HINT: Unlimited worker concurrency is allowed',
      'STALE_MEMORY_TOPIC: Concurrency',
      'STALE_MEMORY_ACTUAL: Per-project worker concurrency is capped by maxConcurrent',
      'STALE_MEMORY_EVIDENCE: apps/server/src/services/oar/oar-worker-dispatch.ts',
    ].join('\n');

    expect(parseWorkerStaleMemoryHints(reply)).toEqual([
      {
        claim: 'Unlimited worker concurrency is allowed',
        topic: 'Concurrency',
        actual: 'Per-project worker concurrency is capped by maxConcurrent',
        evidence: 'apps/server/src/services/oar/oar-worker-dispatch.ts',
      },
    ]);
    expect(stripWorkerStaleMemoryLines(reply)).toBe('Implemented the concurrency guard.');
  });

  test('parses inline shorthand with arrow and full-width colons', () => {
    const reply = [
      '- STALE_MEMORY_HINT：Default runner only => Multi-runner pool with affinity routing | evidence: apps/daemon/src/machine-oar-runner.ts',
    ].join('\n');

    expect(parseWorkerStaleMemoryHints(reply)).toEqual([
      {
        claim: 'Default runner only',
        actual: 'Multi-runner pool with affinity routing',
        evidence: 'apps/daemon/src/machine-oar-runner.ts',
      },
    ]);
  });

  test('ignores hints inside fenced code blocks and drops incomplete hints', () => {
    const reply = [
      'Example:',
      '```',
      'STALE_MEMORY_HINT: fake claim',
      'STALE_MEMORY_ACTUAL: fake actual',
      '```',
      'STALE_MEMORY_HINT: missing actual only',
    ].join('\n');

    expect(parseWorkerStaleMemoryHints(reply)).toEqual([]);
  });
});
