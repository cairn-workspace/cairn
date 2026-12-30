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
import { SYSTEM_QUOTA_CONTINUE_PROMPT } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarSession,
} from '../src/engine/adapter.js';
import { SessionNotFoundError } from '../src/harnesses/runtimes.js';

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

const SWITCH_ORIGIN = { kind: 'automation' as const, source: 'quota-switched' };
const FULL_BRIEF =
  'You are resuming an existing task in this exact workspace.\nTask goal: ship it.';

async function runScenario(opts: {
  mode: 'direct' | 'cold-fallback' | 'fresh';
  promptOrigin?: { kind: 'automation'; source: string };
  prompt?: string;
}) {
  const resumed = new FakeSession('native-resumed');
  const cold = new FakeSession('native-cold');
  let openCalls = 0;
  const client: OarRuntimeClient = {
    probeInstallation: async () => INSTALLATION,
    openSession: async () => {
      openCalls += 1;
      return cold;
    },
  };
  const sessionId = `sess-${opts.mode}-${opts.promptOrigin === undefined ? 'plain' : 'origin'}`;
  await runOarSession(
    {
      sessionId,
      runtime: 'antigravity',
      accountId: 'acct-b',
      runEpoch: 2,
      clientMessageId: `cm-${sessionId}`,
      prompt: opts.prompt ?? FULL_BRIEF,
      ...(opts.promptOrigin !== undefined ? { promptOrigin: opts.promptOrigin } : {}),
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
  return { resumed, cold, openCalls };
}

describe('account-switch native resume continuation prompt', () => {
  test('direct native resume of a pure quota-switched brief sends only the light continue prompt', async () => {
    const r = await runScenario({ mode: 'direct', promptOrigin: SWITCH_ORIGIN });
    expect(r.resumed.prompts).toEqual([SYSTEM_QUOTA_CONTINUE_PROMPT]);
    expect(r.cold.prompts).toHaveLength(0);
    expect(r.openCalls).toBe(0);
    expect(SYSTEM_QUOTA_CONTINUE_PROMPT.length).toBeLessThan(260);
    expect(SYSTEM_QUOTA_CONTINUE_PROMPT).not.toBe(FULL_BRIEF);
  });

  test('native resume of quota-resumed and quota-switched share one continue prompt; plain prompts stay untouched', async () => {
    const resumedQuota = await runScenario({
      mode: 'direct',
      promptOrigin: { kind: 'automation', source: 'quota-resumed' },
      prompt: 'Quota is available on an online runner; proceed with the task.',
    });
    expect(resumedQuota.resumed.prompts).toEqual([SYSTEM_QUOTA_CONTINUE_PROMPT]);

    const plain = await runScenario({ mode: 'direct' });
    expect(plain.resumed.prompts).toEqual([FULL_BRIEF]);

    const userOrigin = await runScenario({
      mode: 'direct',
      promptOrigin: { kind: 'automation', source: 'manual' },
      prompt: 'Owner follow-up: also check billing',
    });
    expect(userOrigin.resumed.prompts).toEqual(['Owner follow-up: also check billing']);
  });

  test('cold fallback after failed native resume still receives the full brief even with switch or resume origin', async () => {
    const r = await runScenario({ mode: 'cold-fallback', promptOrigin: SWITCH_ORIGIN });
    expect(r.cold.prompts).toEqual([FULL_BRIEF]);
    expect(r.openCalls).toBeGreaterThanOrEqual(1);
    const rResume = await runScenario({
      mode: 'cold-fallback',
      promptOrigin: { kind: 'automation', source: 'quota-resumed' },
    });
    expect(rResume.cold.prompts).toEqual([FULL_BRIEF]);
  });

  test('fresh epoch session receives the full brief unchanged', async () => {
    const r = await runScenario({ mode: 'fresh', promptOrigin: SWITCH_ORIGIN });
    expect(r.cold.prompts).toEqual([FULL_BRIEF]);
  });
});
