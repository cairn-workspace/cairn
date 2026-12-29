import type {
  AvailableInstallation,
  ControlOutcome,
  Frame,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import { type SessionOptions, UnsupportedOptionError } from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarSession,
} from '../src/engine/adapter.js';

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

  test('strips refusable endTurnProcessesOnAbort on disposed reopen instead of cold fallback', async () => {
    let openCalls = 0;
    let reopenAttempts = 0;
    const droppedEvents: Array<Record<string, unknown>> = [];
    const resumed = new FakeSession('native-resumed-strip');
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_inst, opts) => {
        if (opts.resume !== undefined) {
          reopenAttempts += 1;
          if ('endTurnProcessesOnAbort' in opts) {
            throw new UnsupportedOptionError('endTurnProcessesOnAbort', 'unsupported');
          }
          return resumed;
        }
        openCalls += 1;
        return new FakeSession('native-cold-wrong');
      },
    };
    const statuses: MachineOarSessionStatusBody[] = [];
    await runOarSession(
      {
        sessionId: 'sess-strip',
        runtime: 'claude',
        accountId: 'acct-a',
        runEpoch: 2,
        clientMessageId: 'cm-strip',
        prompt: 'follow up after idle',
        cwd: '/tmp',
      },
      {
        createClient: () => client,
        append: async (req: StreamAppendRequest): Promise<StreamAppendResponse> => {
          for (const r of req.records) {
            if (r.kind === 'lifecycle' && typeof r.payload === 'object' && r.payload !== null) {
              droppedEvents.push(r.payload as Record<string, unknown>);
            }
          }
          return {
            sessionId: req.sessionId,
            runEpoch: req.runEpoch,
            accepted: req.records.length,
            duplicates: 0,
            lastGlobalSeq: req.records.length,
          };
        },
        reportStatus: async (body: MachineOarSessionStatusBody) => {
          statuses.push(body);
        },
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: {
          stateForSession: () => ({
            sessionId: 'sess-strip',
            nativeSessionId: 'native-resumed-strip',
            runEpoch: 1,
            lastAckedGlobalSeq: 0,
            nextOarSeq: 3,
            phase: 'disposed' as const,
            cleanupPending: false,
            runtime: 'claude',
            accountId: 'acct-a',
          }),
          reopenSession: async (
            id: string,
            ctx: {
              client: OarRuntimeClient;
              installation: AvailableInstallation;
              sessionOptions: SessionOptions;
            },
          ) => ctx.client.openSession(ctx.installation, { ...ctx.sessionOptions, resume: id }),
        },
      } as never,
    );
    expect(openCalls).toBe(0);
    expect(reopenAttempts).toBe(2);
    expect(droppedEvents.some((e) => e.event === 'resume_fallback')).toBe(false);
    expect(
      droppedEvents.some(
        (e) => e.event === 'session_option_unsupported' && e.option === 'endTurnProcessesOnAbort',
      ),
    ).toBe(true);
    expect(statuses.some((st) => st.status === 'completed' && st.runEpoch === 2)).toBe(true);
  });

  test('property: native reopen occurs iff (runtime, accountId) matches persisted snapshot', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'claude' | 'codex'>('claude', 'codex'),
        fc.constantFrom<string | null>('acct-a', 'acct-b', null),
        fc.constantFrom<'claude' | 'codex'>('claude', 'codex'),
        fc.constantFrom<string | null>('acct-a', 'acct-b', null),
        fc.boolean(),
        async (pRuntime, pAcct, tRuntime, tAcct, refuseEndTurn) => {
          let openCalls = 0;
          let reopenCalls = 0;
          const persisted: Array<Record<string, unknown>> = [];
          const client: OarRuntimeClient = {
            probeInstallation: async () => INSTALLATION,
            openSession: async (_inst, opts) => {
              if (opts.resume !== undefined) {
                reopenCalls += 1;
                if (refuseEndTurn && 'endTurnProcessesOnAbort' in opts) {
                  throw new UnsupportedOptionError('endTurnProcessesOnAbort', 'refused');
                }
                return new FakeSession('native-prop-1');
              }
              openCalls += 1;
              return new FakeSession('native-prop-cold');
            },
          };
          await runOarSession(
            {
              sessionId: 'sess-prop',
              runtime: tRuntime,
              ...(tAcct !== null ? { accountId: tAcct } : {}),
              runEpoch: 2,
              clientMessageId: 'cm-prop',
              prompt: 'prop followup',
              cwd: '/tmp',
            },
            {
              createClient: () => client,
              append: async (req: StreamAppendRequest): Promise<StreamAppendResponse> => ({
                sessionId: req.sessionId,
                runEpoch: req.runEpoch,
                accepted: req.records.length,
                duplicates: 0,
                lastGlobalSeq: req.records.length,
              }),
              reportStatus: async () => {},
              retryBaseMs: 0,
              retryMaxMs: 0,
              sleep: async () => {},
              lifecycle: {
                persist: (st: Record<string, unknown>) => {
                  persisted.push(st);
                },
                stateForSession: () => ({
                  sessionId: 'sess-prop',
                  nativeSessionId: 'native-prop-1',
                  runEpoch: 1,
                  lastAckedGlobalSeq: 0,
                  nextOarSeq: 1,
                  phase: 'disposed' as const,
                  cleanupPending: false,
                  runtime: pRuntime,
                  accountId: pAcct,
                }),
                reopenSession: async (
                  id: string,
                  ctx: {
                    client: OarRuntimeClient;
                    installation: AvailableInstallation;
                    sessionOptions: SessionOptions;
                  },
                ) =>
                  ctx.client.openSession(ctx.installation, { ...ctx.sessionOptions, resume: id }),
              },
            } as never,
          );
          const sameContext = pRuntime === tRuntime && pAcct === tAcct;
          expect(persisted.some((st) => st.runtime === tRuntime && st.accountId === tAcct)).toBe(
            true,
          );
          if (sameContext) {
            expect(openCalls).toBe(0);
            expect(reopenCalls).toBe(refuseEndTurn ? 2 : 1);
          } else {
            expect(reopenCalls).toBe(0);
            expect(openCalls).toBe(1);
          }
        },
      ),
      { numRuns: 16 },
    );
  });
});
