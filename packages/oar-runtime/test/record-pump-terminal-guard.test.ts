import { describe, expect, test } from 'vitest';
import { type OarRuntimeClient, runOarWorkerSession } from '../src/adapter.js';
import { OarStreamRecordPump } from '../src/record-pump.js';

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
});
