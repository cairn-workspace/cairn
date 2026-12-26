import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertEvalTraceAndIsolationInvariants,
  checkEvalTraceAndIsolationInvariants,
  FORBIDDEN_HOST_STATE_DIRS,
} from './trace-invariants.js';

describe('eval trace and isolation invariants', () => {
  const hostHome = '/tmp/fake-host-home';
  const workDir = '/tmp/eval-sandbox-work';

  it('passes for strictly increasing trace seqs and paths confined to workDir', () => {
    const res = checkEvalTraceAndIsolationInvariants({
      workDir,
      hostHome,
      traceSeqs: [0, 1, 2, 5],
      touchedPaths: [
        join(workDir, '.cairn/state.db'),
        join(workDir, '.claude/settings.json'),
        '/tmp/unrelated-scratch/output.txt',
      ],
    });
    expect(res).toEqual({ ok: true, violations: [] });
    expect(() =>
      assertEvalTraceAndIsolationInvariants({
        workDir,
        hostHome,
        traceSeqs: [1, 2, 3],
        touchedPaths: [join(workDir, 'trace.jsonl')],
      }),
    ).not.toThrow();
  });

  it('flags duplicate and out-of-order trace sequence numbers', () => {
    const dup = checkEvalTraceAndIsolationInvariants({
      workDir,
      hostHome,
      traceSeqs: [1, 2, 2, 3],
      touchedPaths: [],
    });
    expect(dup.ok).toBe(false);
    expect(dup.violations.some((v) => v.kind === 'duplicate_trace_seq')).toBe(true);

    const reversed = checkEvalTraceAndIsolationInvariants({
      workDir,
      hostHome,
      traceSeqs: [1, 4, 3],
      touchedPaths: [],
    });
    expect(reversed.ok).toBe(false);
    expect(reversed.violations.some((v) => v.kind === 'non_monotonic_trace_seq')).toBe(true);
    expect(() =>
      assertEvalTraceAndIsolationInvariants({
        workDir,
        hostHome,
        traceSeqs: [5, 2],
        touchedPaths: [],
      }),
    ).toThrow(/non_monotonic_trace_seq/);
  });

  it('flags writes into every forbidden host-home state directory outside workDir', () => {
    for (const dir of FORBIDDEN_HOST_STATE_DIRS) {
      const res = checkEvalTraceAndIsolationInvariants({
        workDir,
        hostHome,
        traceSeqs: [1],
        touchedPaths: [join(hostHome, dir, 'session.json')],
      });
      expect(res.ok, dir).toBe(false);
      expect(res.violations, dir).toHaveLength(1);
      expect(res.violations[0]?.kind, dir).toBe('host_state_write');
    }
  });
});
