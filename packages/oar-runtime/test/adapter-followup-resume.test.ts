import type {
  AvailableInstallation,
  ControlOutcome,
  Frame,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { type OarRuntimeClient, type OarRuntimeSession, runOarSession } from '../src/adapter.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

class FakeSession implements OarRuntimeSession {
  private observer: ((record: RawEvent) => void) | undefined;
  constructor(readonly id: string) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(_input: string): Promise<ControlOutcome> {
    const req: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: 0,
      receivedAt: 1,
      kind: 'request',
      id: 'r1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input: _input } as RequestBody,
    };
    this.observer?.(req);
    const res: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: 1,
      receivedAt: 2,
      kind: 'response',
      requestId: 'r1',
      body: { kind: 'accepted' },
    };
    this.observer?.(res);
    const frame: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq: 2,
      receivedAt: 3,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      },
    };
    this.observer?.(frame);
    return { kind: 'accepted', seq: req.seq, requestId: req.id, request: req, response: res };
  }

  async deliver(input: string) {
    const result = await this.prompt(input);
    return { landed: 'prompted' as const, inputId: 'd1', result };
  }

  async abort(): Promise<ControlOutcome> {
    return this.prompt('');
  }

  async dispose(): Promise<void> {}
}

describe('runOarWorkerSession follow-up resume', () => {
  test('resumes disposed session directly without a throwaway openSession', async () => {
    let openCalls = 0;
    let reopenCalls = 0;
    const resumed = new FakeSession('native-resumed');

    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        openCalls += 1;
        return new FakeSession('native-cold');
      },
    };

    const statuses: MachineOarSessionStatusBody[] = [];
    const append = async (request: StreamAppendRequest): Promise<StreamAppendResponse> => {
      return {
        sessionId: request.sessionId,
        runEpoch: request.runEpoch,
        accepted: request.records.length,
        duplicates: 0,
        lastGlobalSeq: 1,
      };
    };
    const reportStatus = async (status: MachineOarSessionStatusBody) => {
      statuses.push(status);
    };

    await runOarSession(
      {
        sessionId: 'sess-1',
        runtime: 'pi',
        runEpoch: 2,
        clientMessageId: 'cm-1',
        prompt: 'follow up',
        cwd: '/tmp',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: {
          stateForSession: () => ({
            sessionId: 'sess-1',
            nativeSessionId: 'native-resumed',
            runEpoch: 1,
            lastAckedGlobalSeq: 0,
            nextOarSeq: 3,
            phase: 'disposed' as const,
            cleanupPending: false,
          }),
          reopenSession: async () => {
            reopenCalls += 1;
            return resumed;
          },
        },
      } as never,
    );

    expect(openCalls).toBe(0);
    expect(reopenCalls).toBe(1);
    expect(statuses.some((s) => s.status === 'completed' && s.runEpoch === 2)).toBe(true);
  });
});
