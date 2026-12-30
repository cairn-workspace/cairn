import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamAppendRequest } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { OarStreamRecordPump } from '../src/engine/record-pump.js';
import { GuiTuiHandoffCoordinator } from '../src/engine/tui-handoff.js';

describe('GuiTuiHandoffCoordinator concurrency guards (#5829)', () => {
  test('rejects activateTui while beginHandoffToTui is still draining/confirming and preserves rollback integrity', async () => {
    const coordinator = new GuiTuiHandoffCoordinator();
    const sid = 'sess-drain-race';
    let releaseConfirm!: (confirmed: boolean) => void;
    const confirmPromise = new Promise<boolean>((resolve) => {
      releaseConfirm = resolve;
    });

    const beginPromise = coordinator.beginHandoffToTui(sid, {
      isTurnActive: () => true,
      confirmAbort: () => confirmPromise,
    });

    expect(coordinator.getState(sid)).toBe('HANDOFF_DRAINING');
    expect(() =>
      coordinator.activateTui(sid, {
        worktreePath: '/tmp/wt',
        env: {},
        runtime: 'codex',
        runtimeSessionId: 'codex-1',
      }),
    ).toThrow(/drain/i);
    expect(coordinator.getState(sid)).toBe('HANDOFF_DRAINING');

    releaseConfirm(false);
    const res = await beginPromise;
    expect(res).toEqual({ ok: false, state: 'OAR_ACTIVE', reason: 'aborted_by_user' });
    expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
  });

  test('serializes concurrent completeTuiHandoff calls via singleflight without duplicate transcript enqueue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-tui-handoff-5829-'));
    try {
      const transcriptPath = join(dir, 'transcript.jsonl');
      writeFileSync(transcriptPath, '', 'utf8');

      const coordinator = new GuiTuiHandoffCoordinator();
      const sid = 'sess-complete-race';
      const begun = await coordinator.beginHandoffToTui(sid, { isTurnActive: () => false });
      expect(begun).toEqual({ ok: true, state: 'HANDOFF_DRAINING' });

      coordinator.activateTui(sid, {
        worktreePath: dir,
        env: {},
        runtime: 'claude-code',
        runtimeSessionId: 'cc-1',
        transcriptPath,
      });

      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'assistant', text: 'hello from tui', timestamp: 1000 })}\n`,
        'utf8',
      );

      let enqueuedCount = 0;
      let releaseFlush!: () => void;
      const flushGate = new Promise<void>((resolve) => {
        releaseFlush = resolve;
      });
      const pump = new OarStreamRecordPump({
        sessionId: sid,
        runEpoch: 1,
        append: async (req: StreamAppendRequest) => {
          enqueuedCount += req.records.length;
          await flushGate;
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq: req.records[req.records.length - 1]?.oarSeq ?? 0,
          };
        },
      });

      const p1 = coordinator.completeTuiHandoff(sid, { pump });
      const p2 = coordinator.completeTuiHandoff(sid, { pump });
      releaseFlush();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(enqueuedCount).toBe(1);
      expect(r1).toEqual(r2);
      expect(r1.syncedCount).toBe(1);
      expect(r1.state).toBe('OAR_ACTIVE');
      expect(coordinator.getState(sid)).toBe('OAR_ACTIVE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
