import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { OarWorkerSessionDispatcher } from '../src/runtime/oar/worker-stream.js';

describe('s171 worker failure attribution', () => {
  test('appends structured error record with FailureClass and model before reporting failed when runSession throws', async () => {
    const appended: StreamAppendRequest[] = [];
    const statuses: MachineOarSessionStatusBody[] = [];

    const stream = new OarWorkerSessionDispatcher({
      append: async (input): Promise<StreamAppendResponse> => {
        appended.push(input);
        const lastSeq = input.records.at(-1)?.oarSeq ?? 0;
        return {
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          accepted: input.records.length,
          duplicates: 0,
          lastGlobalSeq: lastSeq + 1,
        };
      },
      reportStatus: async (input) => {
        statuses.push(input);
        return {};
      },
      runSession: async () => {
        throw new Error('simulated early crash before first frame');
      },
      onError: () => {},
    });

    stream.enqueue({
      type: 'oar.worker',
      sessionId: 'sess-crash-1',
      runEpoch: 1,
      runtime: 'pi',
      model: 'anthropic-ultra/claude-sonnet-5-5',
      prompt: 'say hello',
    });
    await stream.dispose();

    expect(appended).toHaveLength(1);
    const errRec = appended[0]?.records[0];
    expect(errRec?.kind).toBe('error');
    expect(errRec?.payload).toMatchObject({
      event: 'worker_failed',
      outcome: 'failed',
      failure: 'runtime_exited',
      model: 'anthropic-ultra/claude-sonnet-5-5',
      reason: 'simulated early crash before first frame',
    });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.status).toBe('failed');
  });
});
