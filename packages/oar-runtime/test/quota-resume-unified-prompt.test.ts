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
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarSession,
} from '../src/engine/adapter.js';
import { SessionNotFoundError } from '../src/harnesses/runtimes.js';

const EXPECTED_CONTINUE_PROMPT =
  'Continue the current task from this resumed session context. Keep following the established goal and constraints; do not re-summarize prior work or redo completed steps. If blocked by a new error, report it honestly.';
const FULL_PROMPT =
  'You are resuming an existing task in this exact workspace.\nTask goal: ship it.';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/tmp/agy',
  version: 'test',
};

class FakeSession implements OarRuntimeSession {
  private observer: ((record: RawEvent) => void) | undefined;
  readonly prompts: string[] = [];
  constructor(readonly id: string) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.prompts.push(input);
    const req: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: 0,
      receivedAt: 1,
      kind: 'request',
      id: 'r1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input } as RequestBody,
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

async function runScenario(opts: {
  mode: 'direct' | 'cold-fallback' | 'fresh';
  originSource: 'quota-resumed' | 'quota-switched';
}) {
  const resumed = new FakeSession('native-resumed');
  const cold = new FakeSession('native-cold');
  const client: OarRuntimeClient = {
    probeInstallation: async () => INSTALLATION,
    openSession: async () => cold,
  };
  const sessionId = `sess-${opts.mode}-${opts.originSource}`;
  await runOarSession(
    {
      sessionId,
      runtime: 'antigravity',
      accountId: 'acct-b',
      runEpoch: 2,
      clientMessageId: `cm-${sessionId}`,
      prompt: FULL_PROMPT,
      promptOrigin: { kind: 'automation', source: opts.originSource },
      cwd: '/tmp',
    },
    {
      createClient: () => client,
      append: async (request: StreamAppendRequest): Promise<StreamAppendResponse> => ({
        sessionId: request.sessionId,
        runEpoch: request.runEpoch,
        accepted: request.records.length,
        duplicates: 0,
        lastGlobalSeq: 1,
      }),
      reportStatus: async (_status: MachineOarSessionStatusBody) => {},
      retryBaseMs: 0,
      retryMaxMs: 0,
      sleep: async () => {},
      lifecycle: {
        stateForSession: () => ({
          sessionId,
          nativeSessionId: 'native-resumed',
          runEpoch: opts.mode === 'fresh' ? 2 : 1,
          lastAckedGlobalSeq: 0,
          nextOarSeq: 3,
          phase: opts.mode === 'fresh' ? ('running' as const) : ('disposed' as const),
          cleanupPending: false,
          accountId: 'acct-b',
          runtime: 'antigravity' as const,
        }),
        reopenSession: async () => {
          if (opts.mode === 'cold-fallback') {
            throw new SessionNotFoundError('native-resumed', 'native session not found', {
              method: 'session/resume',
              native: {},
            });
          }
          return resumed;
        },
      },
    } as never,
  );
  return { resumed, cold };
}

describe('Unified native quota continuation prompt (behavioral red on parent)', () => {
  test('native direct resume uses the exact same continue prompt for quota-resumed and quota-switched', async () => {
    const resumed = await runScenario({ mode: 'direct', originSource: 'quota-resumed' });
    const switched = await runScenario({ mode: 'direct', originSource: 'quota-switched' });
    expect(resumed.resumed.prompts).toEqual([EXPECTED_CONTINUE_PROMPT]);
    expect(switched.resumed.prompts).toEqual([EXPECTED_CONTINUE_PROMPT]);
  });

  test('cold-fallback and fresh opens never receive the light continue prompt', async () => {
    for (const mode of ['cold-fallback', 'fresh'] as const) {
      for (const originSource of ['quota-resumed', 'quota-switched'] as const) {
        const r = await runScenario({ mode, originSource });
        const target = mode === 'fresh' ? r.cold : r.cold;
        expect(target.prompts).toEqual([FULL_PROMPT]);
        expect(r.resumed.prompts).toEqual([]);
      }
    }
  });
});
