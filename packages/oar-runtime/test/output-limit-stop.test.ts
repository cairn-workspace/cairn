import type { AvailableInstallation, ControlOutcome, RawEvent } from '@botiverse/oar';
import type { StreamAppendRequest, StreamAppendResponse } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { type OarRuntimeClient, type OarRuntimeSession, runOarSession } from '../src/adapter.js';
import { OUTPUT_LIMIT_REASON } from '../src/output-limit.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

function assistantMessageEnd(stopReason: string): RawEvent {
  return {
    seq: 1,
    receivedAt: Date.now(),
    sessionId: 'native-limit',
    kind: 'frame',
    agentPath: [],
    body: {
      type: 'message_end',
      native: { type: 'message_end', message: { role: 'assistant', content: [], stopReason } },
      events: [],
    },
  } as unknown as RawEvent;
}

describe('worker turn that hits the model output limit', () => {
  test('ends failed with a plain reason instead of waiting for a turn that never ends', async () => {
    const listeners = new Set<(record: RawEvent) => void>();
    const session: OarRuntimeSession = {
      id: 'native-limit',
      rawEvents: (listener: (record: RawEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async prompt() {
        setTimeout(() => {
          for (const fn of listeners) fn(assistantMessageEnd('length'));
        }, 5);
        return new Promise<never>(() => {});
      },
      async deliver() {
        throw new Error('unused');
      },
      async abort(): Promise<ControlOutcome> {
        return { kind: 'accepted' } as unknown as ControlOutcome;
      },
      async dispose() {},
    };
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    let lastGlobalSeq = 0;
    const append = vi.fn(async (input: StreamAppendRequest): Promise<StreamAppendResponse> => {
      lastGlobalSeq += input.records.length;
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq,
      };
    });

    const result = await Promise.race([
      runOarSession(
        { sessionId: 'sess-limit', runEpoch: 1, runtime: 'pi', prompt: 'go', cwd: '/tmp/project' },
        {
          createClient: () => client,
          append,
          reportStatus: vi.fn(async () => {}),
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
        },
      ),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000)),
    ]);

    expect(result).not.toBe('hung');
    expect((result as { status: string }).status).toBe('failed');
    expect(JSON.stringify(result)).toContain(OUTPUT_LIMIT_REASON);
  });
});
