import type { MachineOarSessionStatusBody } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createPreparingStepTracker } from '../src/engine/machine-oar-runner/preparing-step.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('createPreparingStepTracker heartbeat (#8092)', () => {
  test('emits periodic opening heartbeats with stable since while preparing, updates on step transition, and stops on flush or first record', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T07:00:00.000Z'));

    const calls: MachineOarSessionStatusBody[] = [];
    let hasFirst = false;

    const tracker = createPreparingStepTracker({
      sessionId: 'sess-hb-1',
      runEpoch: 1,
      reportStatus: async (body) => {
        calls.push(body);
      },
      hasFirstRecord: () => hasFirst,
      log: () => {},
      heartbeatIntervalMs: 1_000,
    });

    tracker.report('fetching');
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    const fetchSince = calls[0]?.preparing?.since;
    expect(calls[0]?.preparing?.step).toBe('fetching');
    expect(typeof fetchSince).toBe('number');

    // Advance 2.5s -> expect 2 heartbeat pings carrying the SAME fetching step & since
    await vi.advanceTimersByTimeAsync(2_500);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const c of calls) {
      expect(c.status).toBe('opening');
      expect(c.preparing).toEqual({ step: 'fetching', since: fetchSince });
    }

    // Transition to worktree -> new step & new since
    tracker.report('worktree');
    await Promise.resolve();
    const afterTransition = calls[calls.length - 1];
    expect(afterTransition?.preparing?.step).toBe('worktree');
    expect(afterTransition?.preparing?.since).toBeGreaterThan(fetchSince as number);

    // Once first record arrives, heartbeats stop automatically
    hasFirst = true;
    const countBeforeStop = calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls.length).toBe(countBeforeStop);

    await tracker.flush();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls.length).toBe(countBeforeStop);
  });

  test('stops heartbeats immediately on flush()', async () => {
    vi.useFakeTimers();
    const calls: MachineOarSessionStatusBody[] = [];

    const tracker = createPreparingStepTracker({
      sessionId: 'sess-hb-2',
      runEpoch: 1,
      reportStatus: async (body) => {
        calls.push(body);
      },
      hasFirstRecord: () => false,
      log: () => {},
      heartbeatIntervalMs: 500,
    });

    tracker.report('fetching');
    await vi.advanceTimersByTimeAsync(600);
    expect(calls.length).toBeGreaterThanOrEqual(2);

    await tracker.flush();
    const settledCount = calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls.length).toBe(settledCount);
  });

  test('flushes an immediately preceding step report when flush() is called synchronously after report()', async () => {
    const calls: MachineOarSessionStatusBody[] = [];
    const tracker = createPreparingStepTracker({
      sessionId: 'sess-hb-3',
      runEpoch: 1,
      reportStatus: async (body) => {
        calls.push(body);
      },
      hasFirstRecord: () => false,
      log: () => {},
      heartbeatIntervalMs: 500,
    });

    tracker.report('starting-agent');
    await tracker.flush();
    expect(calls.map((c) => c.preparing?.step)).toEqual(['starting-agent']);
  });

  test('stops heartbeats and aborts signal on 409 session_closed rejection', async () => {
    vi.useFakeTimers();
    let count = 0;
    const tracker = createPreparingStepTracker({
      sessionId: 'sess-hb-4',
      runEpoch: 1,
      reportStatus: async () => {
        count += 1;
        if (count >= 2) {
          throw Object.assign(new Error('OAR session is failed'), {
            status: 409,
            code: 'session_closed',
          });
        }
      },
      hasFirstRecord: () => false,
      log: () => {},
      heartbeatIntervalMs: 500,
    });

    tracker.report('fetching');
    await vi.advanceTimersByTimeAsync(600);
    expect(tracker.signal.aborted).toBe(true);
    const afterClose = count;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(count).toBe(afterClose);
    await tracker.flush();
  });
});
