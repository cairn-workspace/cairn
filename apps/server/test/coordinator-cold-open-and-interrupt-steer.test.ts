import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  provider as providerTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import { formatCoalescedUserMessages } from '../src/services/coordinator/coordinator-inputs.js';
import { setCoordinatorSignal } from '../src/services/coordinator/coordinator-signal.js';
import {
  chiefPendingMessages,
  steerChiefMessage,
} from '../src/services/coordinator/coordinator-turns.js';
import { startCoordinator } from '../src/services/coordinator/index.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  enqueueChiefStep,
  extractText,
  sendChiefMessageFromComposer,
} from '../src/services/coordinator/service.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, req, seedRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-coord-cold-open-interrupt';
const ACCEPTED_OUTCOME = { kind: 'accepted' } as unknown as ControlOutcome;
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorSignal(() => {});
  setCoordinatorWake(() => {});
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function createControlledRuntime(opts: {
  readonly onSessionOpen?: (options: SessionOptions) => Promise<void> | void;
  readonly onPrompt: (
    input: string,
    emit: (event: RawEvent) => void,
    controls: { sessionId: string; seq: () => number },
  ) => Promise<ControlOutcome> | ControlOutcome;
  readonly onDeliver?: (
    input: string,
    options: DeliverOptions | undefined,
    emit: (event: RawEvent) => void,
    controls: { sessionId: string; seq: () => number },
  ) => Promise<DeliverResult> | DeliverResult;
  readonly steerable?: {
    isRunning: () => boolean;
    onAbort: (emit: (event: RawEvent) => void) => void;
  };
}): Runtime {
  return {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      await opts.onSessionOpen?.(options);
      const sessionId = options.resume ?? 'fake-cold-open-session-1';
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      const seq = () => nextSeq++;
      return {
        id: sessionId,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        prompt(input: string) {
          return Promise.resolve(opts.onPrompt(input, emit, { sessionId, seq }));
        },
        deliver(input: string, deliverOptions?: DeliverOptions) {
          if (opts.onDeliver) {
            return Promise.resolve(opts.onDeliver(input, deliverOptions, emit, { sessionId, seq }));
          }
          return Promise.resolve({ landed: 'steered' } as DeliverResult);
        },
        async dispose() {},
        ...(opts.steerable !== undefined
          ? {
              steer: async () => ACCEPTED_OUTCOME,
              records: () => [],
              status: () => ({
                value: opts.steerable?.isRunning()
                  ? { kind: 'running', sinceSeq: 0 }
                  : { kind: 'idle' },
              }),
              abort: async () => {
                opts.steerable?.onAbort(emit);
                return ACCEPTED_OUTCOME;
              },
            }
          : {}),
      };
    },
  } as unknown as Runtime;
}

function seedThread(s: TestServer, threadId: string): string {
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  s.db
    .insert(providerTable)
    .values({
      id: `provider-${threadId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  return threadId;
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(condition()).toBe(true);
}

describe('Coordinator cold-open active window and InterruptBatch steering', () => {
  test('treats session cold-open as active turn so a follow-up promotes to steer instead of queueing behind it', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-cold-open-steer');

    let releaseOpen!: () => void;
    const openBarrier = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let sessionOpening = false;
    const prompts: string[] = [];

    const runtime = createControlledRuntime({
      onSessionOpen: async () => {
        sessionOpening = true;
        await openBarrier;
      },
      onPrompt: (input, emit, { sessionId, seq }) => {
        prompts.push(input);
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            type: 'assistant',
            native: {},
            events: [
              { kind: 'text_delta', text: 'combined answer' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        });
        return ACCEPTED_OUTCOME;
      },
    });

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      tickMs: 60_000,
    });
    setCoordinatorSignal((id, kind) =>
      kind === 'steer' ? coordinator.signalSteer(id) : coordinator.signalStop(id),
    );
    disposables.push(async () => {
      releaseOpen();
      await coordinator.close();
    });

    enqueueChiefStep(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      threadId,
      {
        trigger: 'settle',
        provenance: 'watch:todo-doubao',
        prompt: 'Background task settled.',
        ownerMessageIds: [],
      },
    );
    coordinator.wake(threadId);
    await waitFor(() => sessionOpening);

    expect(coordinator.supervisor.hasActiveTurn(threadId)).toBe(true);

    const followUp = sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: '就用这个号可以吗' },
    );
    coordinator.wake(threadId);

    const pending = chiefPendingMessages(s.db, threadId);
    expect(pending.find((entry) => entry.messageId === followUp.result.message.id)).toEqual({
      messageId: followUp.result.message.id,
      state: 'steering',
    });

    releaseOpen();
    await waitFor(() => prompts.length === 1);
    await coordinator.idle();

    expect(prompts[0]).toContain('就用这个号可以吗');
    const replies = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((row) => row.role === 'assistant');
    expect(replies).toHaveLength(1);
    expect(JSON.stringify(replies[0]?.content)).toContain('combined answer');
  });

  test('stops cleanly when stopTurn is called while session cold-open is still in flight', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-cold-open-stop');
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    let releaseOpen!: () => void;
    const openBarrier = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let sessionOpening = false;
    let promptCalls = 0;

    const runtime = createControlledRuntime({
      onSessionOpen: async () => {
        sessionOpening = true;
        await openBarrier;
      },
      onPrompt: () => {
        promptCalls += 1;
        return ACCEPTED_OUTCOME;
      },
    });

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      skillsDir: s.skillsDir,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'automation_wake',
      prompt: '[wake:settle] provenance=watch:todo-1\nDone.',
      messageId: 'step-cold-stop',
    });
    await waitFor(() => sessionOpening);

    expect(supervisor.hasActiveTurn(threadId)).toBe(true);
    const stopPromise = supervisor.stopTurn(threadId);
    releaseOpen();

    await expect(stopPromise).resolves.toEqual({ delegated: true });
    const result = await turnPromise;
    expect(result.status).toBe('aborted');
    expect(promptCalls).toBe(0);
    expect(supervisor.hasActiveTurn(threadId)).toBe(false);
  });

  test('shields InterruptBatch transitional turn_ended(aborted) so non-native steer finishes replacement turn without chief_turn_stopped', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-interrupt-batch-shield');

    let emitRaw!: (event: RawEvent) => void;
    let nextSeqFn!: () => number;
    let activeSessionId = '';
    let interruptPromptDelivered = false;

    const runtime = createControlledRuntime({
      onPrompt: (_input, emit, { sessionId, seq }) => {
        emitRaw = emit;
        nextSeqFn = seq;
        activeSessionId = sessionId;
        return ACCEPTED_OUTCOME;
      },
      onDeliver: async (input, _options, emit, { sessionId, seq }) => {
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: {
            type: 'assistant',
            native: {},
            events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        interruptPromptDelivered = true;
        setTimeout(() => {
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: `answered:${input}` },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
        }, 15);
        return {
          landed: 'prompted',
          inputId: 'in-interrupt-1',
          result: { kind: 'accepted' },
        } as DeliverResult;
      },
    });

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      tickMs: 60_000,
    });
    setCoordinatorSignal((id, kind) =>
      kind === 'steer' ? coordinator.signalSteer(id) : coordinator.signalStop(id),
    );
    disposables.push(() => coordinator.close());

    enqueueChiefStep(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      threadId,
      {
        trigger: 'settle',
        provenance: 'watch:todo-2',
        prompt: 'Background task settled.',
        ownerMessageIds: [],
      },
    );
    coordinator.wake(threadId);
    await waitFor(() => activeSessionId !== '' && coordinator.supervisor.hasActiveTurn(threadId));
    expect(emitRaw).toBeDefined();
    expect(nextSeqFn).toBeDefined();

    sendChiefMessageFromComposer(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, convHub: s.convHub, user: s.user },
      s.team.id,
      { threadId, content: '其他这些待我回答是有 bug 还是怎么回事？' },
    );
    coordinator.wake(threadId);

    await waitFor(() => interruptPromptDelivered);
    expect(coordinator.supervisor.hasActiveTurn(threadId)).toBe(true);

    await coordinator.idle();

    const rows = s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all();
    expect(rows.some((row) => row.id.startsWith('chief-stop-'))).toBe(false);
    const assistant = rows.find((row) => row.role === 'assistant');
    expect(extractText(assistant?.content)).toContain('其他这些待我回答是有 bug 还是怎么回事？');
    const thread = s.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
    expect(thread?.activeRun).toBeNull();
    const pendingLeft = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .filter((row) => row.state === 'pending');
    expect(pendingLeft).toHaveLength(0);
  });

  test('retries replacement prompt once when late runtime abort drain kills it immediately with zero output', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-spurious-abort-retry');
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });

    let promptCount = 0;
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      skillsDir: s.skillsDir,
      spuriousInterruptAbortRetryDelayMs: 5,
      registry: createCoordinatorRuntimeRegistry({
        overrides: {
          pi: createControlledRuntime({
            onPrompt: (input, emit, { sessionId, seq }) => {
              promptCount += 1;
              if (promptCount === 2) {
                emit({
                  kind: 'frame',
                  seq: seq(),
                  receivedAt: Date.now(),
                  sessionId,
                  agentPath: [],
                  body: {
                    type: 'assistant',
                    native: {},
                    events: [
                      { kind: 'text_delta', text: `recovered:${input}` },
                      { kind: 'turn_ended', outcome: { kind: 'completed' } },
                    ],
                  },
                });
              }
              return ACCEPTED_OUTCOME;
            },
            onDeliver: async (input, _options, emit, { sessionId, seq }) => {
              emit({
                kind: 'frame',
                seq: seq(),
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                body: {
                  type: 'assistant',
                  native: {},
                  events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
                },
              });
              setTimeout(() => {
                emit({
                  kind: 'frame',
                  seq: seq(),
                  receivedAt: Date.now(),
                  sessionId,
                  agentPath: [],
                  body: {
                    type: 'assistant',
                    native: {},
                    events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
                  },
                });
              }, 10);
              return {
                landed: 'prompted',
                inputId: `in-${input.length}`,
                result: { kind: 'accepted' },
              } as DeliverResult;
            },
          }),
        },
      }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    s.db
      .insert(coordinatorInput)
      .values({
        id: 'step-bg',
        threadId,
        stepId: 'step-bg',
        kind: 'initial',
        ownerMessageIds: [],
        content: '[wake:settle] provenance=watch:t1\nDone',
        conversationId: threadId,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'worker_completion',
      prompt: '[wake:settle] provenance=watch:t1\nDone',
      messageId: 'step-bg',
    });

    await waitFor(() => promptCount === 1 && supervisor.hasActiveTurn(threadId));
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-1',
        threadId,
        stepId: 'step-bg',
        kind: 'steer',
        ownerMessageIds: [],
        content: '用户新追问',
        conversationId: null,
        state: 'pending',
        attempt: 1,
        entryId: null,
        successorStepId: null,
        createdAt: nowMs(),
      })
      .run();
    await supervisor.deliverPendingSteers(threadId, 'step-bg');

    const result = await turnPromise;
    expect(promptCount).toBe(2);
    expect(result.status).toBe('completed');
    expect(result.assistantText).toContain('用户新追问');
  });

  describe('a message sent while the Coordinator is writing', () => {
    function writingCoordinator(name: string, firstWords?: string) {
      const s = bootServer();
      disposables.push(() => s.dispose());
      const threadId = seedThread(s, name);
      const log: string[] = [];
      let running = false;
      let seq = 0;
      let write: (events: readonly unknown[]) => void = () => {};
      const runtime = createControlledRuntime({
        onPrompt: (input, emit, { sessionId }) => {
          running = true;
          write = (events) =>
            emit({
              kind: 'frame',
              seq: seq++,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { type: 'assistant', native: {}, events },
            } as unknown as RawEvent);
          log.push(input.includes('count the stairs') ? 'prompt:count' : 'prompt:next');
          return ACCEPTED_OUTCOME;
        },
        onDeliver: (input, options) => {
          if (running && options?.when === 'interrupt') {
            log.push('abort');
            running = false;
            write([{ kind: 'turn_ended', outcome: { kind: 'aborted' } }]);
          }
          log.push(`${running ? 'steer' : 'next turn'}:${input}`);
          running = true;
          if (firstWords !== undefined) write([{ kind: 'text_delta', text: firstWords }]);
          return {
            landed: 'prompted',
            inputId: 'in-1',
            result: { kind: 'accepted' },
          } as DeliverResult;
        },
        steerable: {
          isRunning: () => running,
          onAbort: () => {
            log.push('abort');
            running = false;
            write([{ kind: 'turn_ended', outcome: { kind: 'aborted' } }]);
          },
        },
      });
      const deps = {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        user: s.user,
      };
      const coordinator = startCoordinator({
        machine: {
          ...deps,
          box: s.secretBox,
          vapidKeys: s.vapidKeys,
          reposDir: s.reposDir,
          workspacesDir: s.workspacesDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
          dataDir: s.dataDir,
          githubFetch: s.ctx.githubFetch,
        },
        storageDir: join(s.dataDir, 'coordinator'),
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
        tickMs: 60_000,
      });
      setCoordinatorSignal((id, kind) =>
        kind === 'steer' ? coordinator.signalSteer(id) : coordinator.signalStop(id),
      );
      setCoordinatorWake(coordinator.wake);
      disposables.push(() => coordinator.close());
      const say = async (content: string, arrival?: 'interrupt' | 'queue') => {
        const sent = await req(s.app, 'POST', `/api/conversations/${threadId}/messages`, {
          content,
          clientMessageId: `say-${content}`,
          ...(arrival !== undefined ? { arrival } : {}),
        });
        expect(sent.status).toBe(201);
        return ((await sent.json()) as { message: { id: string } }).message.id;
      };
      const finish = (text: string) => {
        running = false;
        write([
          { kind: 'text_delta', text },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]);
      };
      return {
        s,
        deps,
        threadId,
        log,
        coordinator,
        say,
        finish,
        type: (text: string) => write([{ kind: 'text_delta', text }]),
        replies: () =>
          s.db
            .select()
            .from(chiefMessage)
            .where(eq(chiefMessage.threadId, threadId))
            .all()
            .filter((row) => row.role === 'assistant')
            .map((row) => extractText(row.content)),
      };
    }

    test('interrupting cuts the answer, keeps what was written and answers the new message', async () => {
      const c = writingCoordinator('chief-interrupt-writing');
      await c.say('count the stairs');
      await waitFor(() => c.log.length === 1);
      c.type('He went down, counting ninety-one and');

      await c.say('make the keeper a cat', 'interrupt');
      await waitFor(() => c.log.length === 3);
      c.finish('The cat went down.');
      await c.coordinator.idle();

      expect(c.log).toEqual(['prompt:count', 'abort', 'next turn:make the keeper a cat']);
      expect(c.replies()).toEqual(['He went down, counting ninety-one and', 'The cat went down.']);
      expect(
        c.s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.threadId, c.threadId))
          .all()
          .some((row) => row.id.startsWith('chief-stop-')),
      ).toBe(false);
    });

    test('words the next answer starts with stay out of the one that was cut', async () => {
      const c = writingCoordinator('chief-interrupt-quick', 'The cat ');
      await c.say('count the stairs');
      await waitFor(() => c.log.length === 1);
      c.type('He went down, counting ninety-one and');
      await c.say('make the keeper a cat', 'interrupt');
      await waitFor(() => c.log.length === 3);
      c.finish('went down.');
      await c.coordinator.idle();
      expect(c.replies()).toEqual(['He went down, counting ninety-one and', 'The cat went down.']);
    });

    test('a queued message waits for the answer to end', async () => {
      const c = writingCoordinator('chief-queue-writing');
      await c.say('count the stairs');
      await waitFor(() => c.log.length === 1);
      const queued = await c.say('then the attic', 'queue');
      expect(chiefPendingMessages(c.s.db, c.threadId)).toEqual([
        { messageId: queued, state: 'queued' },
      ]);
      c.finish('Ninety-two stairs.');
      await waitFor(() => c.log.length === 2);
      c.finish('The attic is empty.');
      await c.coordinator.idle();
      expect(c.log).toEqual(['prompt:count', 'prompt:next']);
      expect(c.replies()).toEqual(['Ninety-two stairs.', 'The attic is empty.']);
      expect(
        c.s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.threadId, c.threadId))
          .orderBy(asc(chiefMessage.createdAt))
          .all()
          .filter((row) => row.role === 'user' || row.role === 'assistant')
          .map((row) => extractText(row.content)),
      ).toEqual([
        'count the stairs',
        'Ninety-two stairs.',
        'then the attic',
        'The attic is empty.',
      ]);
    });

    test('sending one queued message now leaves the other queued', async () => {
      const c = writingCoordinator('chief-send-now');
      await c.say('count the stairs');
      await waitFor(() => c.log.length === 1);
      const first = await c.say('then the attic', 'queue');
      const second = await c.say('then the cellar', 'queue');
      steerChiefMessage(c.deps, c.s.team.id, c.threadId, second, 'interrupt');
      await waitFor(() => c.log.length === 3);
      expect(c.log).toEqual([
        'prompt:count',
        'abort',
        `next turn:${formatCoalescedUserMessages(['count the stairs', 'then the cellar'])}`,
      ]);
      expect(chiefPendingMessages(c.s.db, c.threadId)).toEqual([
        { messageId: first, state: 'queued' },
      ]);
    });
  });
});
