import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertEvalTraceAndIsolationInvariants,
  checkEvalTraceAndIsolationInvariants,
  createEvalChainMonitor,
  FORBIDDEN_HOST_STATE_DIRS,
  validateEpochTraceSeqs,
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

  it('validateEpochTraceSeqs allows seq reset across epochs and catches duplicates/reversals within an epoch', () => {
    const ok = validateEpochTraceSeqs([
      { runEpoch: 0, oarSeq: 0 },
      { runEpoch: 0, oarSeq: 1 },
      { runEpoch: 1, oarSeq: 0 },
      { runEpoch: 1, oarSeq: 2 },
    ]);
    expect(ok).toEqual({ ok: true, traceCount: 4, violations: [] });

    const bad = validateEpochTraceSeqs([
      { runEpoch: 0, oarSeq: 0 },
      { runEpoch: 1, oarSeq: 2 },
      { runEpoch: 1, oarSeq: 1 },
      { runEpoch: 1, oarSeq: 1 },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.traceCount).toBe(4);
    expect(bad.violations.some((v) => v.kind === 'non_monotonic_trace_seq')).toBe(true);
    expect(bad.violations.some((v) => v.kind === 'duplicate_trace_seq')).toBe(true);
  });

  it('createEvalChainMonitor tracks required stages, trace seqs, and env host-home leaks', () => {
    const good = createEvalChainMonitor({
      workDir,
      hostHome,
      env: { CAIRN_HOME: join(workDir, '.cairn'), HOME: workDir },
    });
    good.recordStage('cli_driver_boot');
    good.recordStage('cli_command_sent');
    good.recordStage('cli_driver_boot');
    good.recordStage('coordinator_turn');
    good.recordStage('stream_collected');
    good.recordStreamRecords([
      { runEpoch: 0, oarSeq: 0 },
      { runEpoch: 0, oarSeq: 1 },
    ]);
    expect(
      good.finalizeAndAssert({
        requiredStages: [
          'cli_driver_boot',
          'cli_command_sent',
          'coordinator_turn',
          'stream_collected',
        ],
      }),
    ).toEqual({
      ok: true,
      stages: ['cli_driver_boot', 'cli_command_sent', 'coordinator_turn', 'stream_collected'],
      traceCount: 2,
      hostHomeClean: true,
      violations: [],
    });

    const bad = createEvalChainMonitor({
      workDir,
      hostHome,
      env: { CAIRN_HOME: join(hostHome, '.cairn') },
    });
    bad.recordStage('cli_driver_boot');
    bad.recordStreamRecords([
      { runEpoch: 0, oarSeq: 3 },
      { runEpoch: 0, oarSeq: 3 },
    ]);
    const summary = bad.finalizeAndAssert({
      requiredStages: ['cli_driver_boot', 'stream_collected'],
    });
    expect(summary.ok).toBe(false);
    expect(summary.hostHomeClean).toBe(false);
    expect(summary.violations.some((v) => v.includes('missing_stage: stream_collected'))).toBe(
      true,
    );
    expect(summary.violations.some((v) => v.includes('duplicate_trace_seq'))).toBe(true);
    expect(summary.violations.some((v) => v.includes('host_state_write'))).toBe(true);
    expect(() =>
      bad.finalizeAndAssert({ requiredStages: ['cli_driver_boot'], strict: true }),
    ).toThrow(/Eval chain trace violation/);
  });
});
