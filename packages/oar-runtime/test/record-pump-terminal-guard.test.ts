import type { RawEvent } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { type OarRuntimeClient, runOarWorkerSession } from '../src/engine/adapter.js';
import { OarStreamRecordPump } from '../src/engine/record-pump.js';

describe('OarStreamRecordPump & adapter terminal append invariant (s82 root cause)', () => {
  test('ignores subsequent enqueue calls once the pump enters a terminal error state', async () => {
    const conflictError = Object.assign(new Error('sequence mismatch'), { status: 409 });
    const pump = new OarStreamRecordPump({
      sessionId: 'sess-pump-term',
      runEpoch: 1,
      append: async () => {
        throw conflictError;
      },
    });

    pump.enqueue([{ at: 1, kind: 'lifecycle', payload: { event: 'open' } }]);
    await expect(pump.waitForIdle()).rejects.toThrow('sequence mismatch');
    expect(pump.failure).toBe(conflictError);
    expect(pump.unackedRecords).toHaveLength(1);

    // Enqueueing after terminal failure must be a no-op (no dead records, no seq bump).
    pump.enqueue([{ at: 2, kind: 'error', payload: { code: 'runtime_exit', reason: 'late' } }]);
    expect(pump.unackedRecords).toHaveLength(1);
  });

  test('does not enqueue runtime_exit on a structured 409/404 append failure even when the message omits 409/stream_sequence_gap', async () => {
    const terminalError = Object.assign(new Error('opaque conflict from server'), { status: 409 });
    const runtimeClient: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/pi',
        version: 'test',
      }),
      openSession: async () => ({
        id: 'rt-sess-409',
        rawEvents: () => () => {},
        streamParts: () => () => {},
        prompt: async () => ({ kind: 'accepted' }),
        deliver: async () => ({
          landed: 'steered',
          inputId: 'in-1',
          result: { kind: 'accepted' },
        }),
        abort: async () => ({ kind: 'accepted' }),
        dispose: async () => {},
      }),
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-409-root',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp',
        model: 'test-model',
      },
      {
        createClient: () => runtimeClient,
        append: async () => {
          throw terminalError;
        },
        reportStatus: async () => ({}),
      },
    );

    expect(result.status).toBe('failed');
    expect(
      result.unackedRecords.some(
        (r) => r.kind === 'error' && (r.payload as { code?: unknown }).code === 'runtime_exit',
      ),
    ).toBe(false);
  });

  test('reportStatus in runOarWorkerSession survives more than 8 transient network failures', async () => {
    let statusCalls = 0;
    let observer: ((record: RawEvent) => void) | undefined;
    const runtimeClient: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/pi',
        version: 'test',
      }),
      openSession: async () => ({
        id: 'rt-sess-retry',
        rawEvents: (obs) => {
          observer = obs;
          return () => {
            if (observer === obs) observer = undefined;
          };
        },
        prompt: async (text) => {
          const req = {
            sessionId: 'rt-sess-retry',
            agentPath: [],
            seq: 0,
            receivedAt: 1,
            kind: 'request' as const,
            id: 'r1',
            direction: 'toRuntime' as const,
            body: { kind: 'prompt' as const, input: text },
          };
          observer?.(req);
          const res = {
            sessionId: 'rt-sess-retry',
            agentPath: [],
            seq: 1,
            receivedAt: 2,
            kind: 'response' as const,
            requestId: 'r1',
            body: { kind: 'accepted' as const },
          };
          observer?.(res);
          observer?.({
            sessionId: 'rt-sess-retry',
            agentPath: [],
            seq: 2,
            receivedAt: 3,
            kind: 'frame',
            body: {
              type: 'fake/frame',
              native: { fake: true },
              events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            },
          });
          return {
            kind: 'accepted' as const,
            seq: req.seq,
            requestId: req.id,
            request: req,
            response: res,
          };
        },
        deliver: async () => ({
          landed: 'steered',
          inputId: 'in-1',
          result: { kind: 'accepted' },
        }),
        abort: async () => ({ kind: 'accepted' }),
        dispose: async () => {},
      }),
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-status-retry-window',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp',
        model: 'test-model',
      },
      {
        createClient: () => runtimeClient,
        append: async () => ({
          sessionId: 'sess-status-retry-window',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 0,
        }),
        reportStatus: async () => {
          statusCalls += 1;
          if (statusCalls <= 12) throw new TypeError('fetch failed');
          return {};
        },
        retryBaseMs: 1,
        retryMaxMs: 1,
        sleep: async () => {},
      },
    );

    expect(result.status).toBe('completed');
    expect(statusCalls).toBeGreaterThan(12);
  });

  test('rejects waitForIdle immediately when fail() runs during in-flight append()', async () => {
    let go!: () => void;
    const p = new Promise<void>((r) => {
      go = r;
    });
    const pump = new OarStreamRecordPump({
      sessionId: 's1',
      runEpoch: 1,
      append: () => {
        go();
        return new Promise(() => {});
      },
    });
    pump.enqueue([{ at: 1, kind: 'lifecycle', payload: { event: 'open' } }]);
    await p;
    const w = pump.waitForIdle();
    const err = new Error('session cancelled');
    pump.fail(err);
    const out = await Promise.race([
      w.then(
        () => 'resolved',
        (e) => e,
      ),
      new Promise((r) => setTimeout(() => r('hung'), 100)),
    ]);
    expect(out).toBe(err);
  });

  test('aborts retry backoff sleep and rejects waitForIdle immediately on fail()', async () => {
    let calls = 0;
    let go!: () => void;
    const p = new Promise<void>((r) => {
      go = r;
    });
    const pump = new OarStreamRecordPump({
      sessionId: 's2',
      runEpoch: 1,
      retryBaseMs: 60_000,
      retryMaxMs: 60_000,
      append: async () => {
        calls += 1;
        go();
        throw new Error('transient');
      },
    });
    pump.enqueue([{ at: 1, kind: 'lifecycle', payload: { event: 'open' } }]);
    await p;
    await new Promise((r) => setTimeout(r, 10));
    const w = pump.waitForIdle();
    const err = new Error('cancelled during backoff');
    pump.fail(err);
    const out = await Promise.race([
      w.then(
        () => 'resolved',
        (e) => e,
      ),
      new Promise((r) => setTimeout(() => r('hung'), 100)),
    ]);
    expect(out).toBe(err);
    expect(calls).toBe(1);
  });

  test('exits retry loop immediately when fail() runs while custom sleep ignores AbortSignal', async () => {
    let calls = 0;
    let go!: () => void;
    const p = new Promise<void>((r) => {
      go = r;
    });
    const pump = new OarStreamRecordPump({
      sessionId: 's3',
      runEpoch: 1,
      append: async () => {
        calls += 1;
        throw new Error('transient');
      },
      sleep: () => {
        go();
        return new Promise(() => {});
      },
    });
    pump.enqueue([{ at: 1, kind: 'lifecycle', payload: { event: 'open' } }]);
    await p;
    const w = pump.waitForIdle();
    const err = new Error('cancelled custom sleep');
    pump.fail(err);
    const out = await Promise.race([
      w.then(
        () => 'resolved',
        (e) => e,
      ),
      new Promise((r) => setTimeout(() => r('hung'), 100)),
    ]);
    expect(out).toBe(err);
    expect(calls).toBe(1);
  });
});
