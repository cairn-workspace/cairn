import { join } from 'node:path';
import {
  type AvailableInstallation,
  codexRuntime,
  type DeliverOptions,
  type DeliverResult,
  type RawEvent,
  type Runtime,
  type Session,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { buildCoordinatorDiagnostics } from '../src/services/coordinator/coordinator-diagnostics.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

describe('s249: Coordinator OAR safety, fork, lastModelRequest, interrupt steer & host userQuestions', () => {
  test('openCoordinatorOarSession wires sessionLogUpload/modelRequests/userQuestions/endTurnProcessesOnAbort, exposes lastModelRequest, answerQuestion, forkAnchor, and forkSession', async () => {
    const s = await bootServer();
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const lifecycleStore = createCoordinatorLifecycleStore({ db: s.db, streamsDir });
    const sessionRow = await store.createSession({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'codex',
    });

    const seenOpenOptions: SessionOptions[] = [];
    let observerRef: ((record: RawEvent) => void) | undefined;
    const answerSpy = vi.fn(async (requestId: string) => ({
      kind: 'answered' as const,
      requestId,
      seq: 9,
      response: {
        kind: 'response' as const,
        seq: 9,
        receivedAt: Date.now(),
        sessionId: 'native-coord-1',
        agentPath: [],
        requestId,
        direction: 'toRuntime' as const,
        body: { kind: 'answered' as const, native: {} },
      },
    }));

    const fakeRuntime: Runtime = {
      ...codexRuntime,
      async installation(): Promise<AvailableInstallation> {
        return { kind: 'available', via: 'executable', command: '/bin/codex', version: '1.0.0' };
      },
      async session(_inst: AvailableInstallation, opts: SessionOptions): Promise<Session> {
        seenOpenOptions.push({ ...opts });
        if ('sessionLogUpload' in opts) {
          throw new UnsupportedOptionError('sessionLogUpload', 'unsupported in fake');
        }
        const isFork = opts.fork !== undefined;
        const fakeSession: Pick<
          Session,
          | 'id'
          | 'rawEvents'
          | 'prompt'
          | 'deliver'
          | 'abort'
          | 'dispose'
          | 'lastModelRequest'
          | 'answerQuestion'
        > = {
          id: isFork ? 'native-coord-fork-2' : 'native-coord-1',
          rawEvents(observer: (record: RawEvent) => void) {
            if (!isFork) observerRef = observer;
            return () => {};
          },
          async prompt() {
            return {
              kind: 'accepted',
              seq: 1,
              requestId: 'p-1',
              request: {
                kind: 'request',
                seq: 1,
                receivedAt: Date.now(),
                sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                agentPath: [],
                id: 'p-1',
                direction: 'toRuntime',
                body: { kind: 'prompt', input: '' },
              },
              response: {
                kind: 'response',
                seq: 2,
                receivedAt: Date.now(),
                sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                agentPath: [],
                requestId: 'p-1',
                body: { kind: 'accepted' },
              },
            };
          },
          async deliver(_input: string, _dopts?: DeliverOptions): Promise<DeliverResult> {
            return {
              landed: 'steered',
              inputId: 'in-1',
              result: {
                kind: 'accepted',
                seq: 3,
                requestId: 'd-1',
                request: {
                  kind: 'request',
                  seq: 3,
                  receivedAt: Date.now(),
                  sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                  agentPath: [],
                  id: 'd-1',
                  direction: 'toRuntime',
                  body: { kind: 'steer', input: '' },
                },
                response: {
                  kind: 'response',
                  seq: 4,
                  receivedAt: Date.now(),
                  sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                  agentPath: [],
                  requestId: 'd-1',
                  body: { kind: 'accepted' },
                },
              },
            };
          },
          async abort() {
            return {
              kind: 'accepted',
              seq: 5,
              requestId: 'a-1',
              request: {
                kind: 'request',
                seq: 5,
                receivedAt: Date.now(),
                sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                agentPath: [],
                id: 'a-1',
                direction: 'toRuntime',
                body: { kind: 'abort' },
              },
              response: {
                kind: 'response',
                seq: 6,
                receivedAt: Date.now(),
                sessionId: isFork ? 'native-coord-fork-2' : 'native-coord-1',
                agentPath: [],
                requestId: 'a-1',
                body: { kind: 'accepted' },
              },
            };
          },
          async dispose() {},
          async lastModelRequest() {
            return {
              at: '2026-12-15T19:00:00.100Z',
              format: 'openai-responses' as const,
              provider: 'openai',
              model: 'gpt-5',
              body: { authorization: 'Bearer sk-secret-token-1234567890abcdef' },
            };
          },
          answerQuestion: answerSpy,
        };
        return fakeSession as Session;
      },
    };

    const registry = createCoordinatorRuntimeRegistry({ overrides: { codex: fakeRuntime } });
    const live = await openCoordinatorOarSession({
      sessionId: sessionRow.id,
      runtime: 'codex',
      registry,
      store,
      lifecycleStore,
      cwd: s.dataDir,
    });
    disposables.push(() => live.dispose());

    expect(seenOpenOptions[0]?.endTurnProcessesOnAbort).toBe(true);
    expect(seenOpenOptions[0]?.sessionLogUpload).toBe('off');
    expect(seenOpenOptions[0]?.modelRequests).toBe('latest');
    expect(seenOpenOptions[0]?.userQuestions).toBe('host');
    expect(live.harness.droppedOptions).toContain('sessionLogUpload');

    observerRef?.({
      kind: 'frame',
      seq: 0,
      receivedAt: Date.now(),
      sessionId: 'native-coord-1',
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [
          { kind: 'turn_ended', outcome: { kind: 'completed' }, forkAnchor: 'coord-anchor-7' },
        ],
      },
    });
    expect(live.lastForkAnchor()).toBe('coord-anchor-7');

    const forked = await live.forkSession();
    expect(forked.ok).toBe(true);
    if (forked.ok) {
      expect(forked.session.id).toBe('native-coord-fork-2');
      await forked.session.dispose();
    }
    expect(seenOpenOptions.at(-1)?.resume).toBe('native-coord-1');
    expect(seenOpenOptions.at(-1)?.fork).toEqual({ through: 'coord-anchor-7' });

    const req = await live.lastModelRequest?.();
    expect(req?.model).toBe('gpt-5');

    const diag = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.ctx.machineHub, lastModelRequest: req ?? null },
      s.team.id,
    );
    expect(diag.coordinator.lastModelRequest?.model).toBe('gpt-5');
    expect(JSON.stringify(diag.coordinator.lastModelRequest)).not.toContain(
      'sk-secret-token-1234567890abcdef',
    );

    const ans = await live.answerQuestion?.('req-coord-1', {
      kind: 'answered',
      answers: { q1: { selected: ['yes'] } },
    });
    expect(ans?.kind).toBe('answered');
    expect(answerSpy).toHaveBeenCalledTimes(1);
  });

  test('OarCoordinatorSupervisor exposes lastModelRequest, answerNativeQuestion, forkThreadSession cleanly when no live session exists', async () => {
    const s = await bootServer();
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: join(s.dataDir, 'attachments'),
      box: createEphemeralSecretBox(),
      machineHub: s.ctx.machineHub,
      dataDir: s.dataDir,
    });
    disposables.push(() => supervisor.disposeAll());

    expect(await supervisor.lastModelRequest('missing-thread')).toBeNull();
    expect(
      await supervisor.answerNativeQuestion('missing-thread', 'req-missing', {
        kind: 'declined',
        reason: 'cancelled',
      }),
    ).toMatchObject({ kind: 'rejected', code: 'unsupported' });
    expect(await supervisor.forkThreadSession('missing-thread')).toMatchObject({
      ok: false,
      code: 'fork_unsupported',
    });
  });
});
