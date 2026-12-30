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
import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  provider as providerTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { formatCoalescedUserMessages } from '../src/services/coordinator/coordinator-inputs.js';
import { claimPendingChiefStep } from '../src/services/coordinator/coordinator-steps.js';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { sendChiefMessageFromComposer } from '../src/services/coordinator/service.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, seedRoute, type TestServer } from './helpers.js';

const ACCEPTED_OUTCOME = { kind: 'accepted' } as unknown as ControlOutcome;
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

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

function createControlledRuntime(opts: {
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
      const sessionId = options.resume ?? 'fake-coalesce-session-1';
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

describe('Coordinator interrupt ordering and back-to-back coalescing', () => {
  test('formatCoalescedUserMessages joins multiple items verbatim without wrapper prompt', () => {
    expect(formatCoalescedUserMessages(['test'])).toBe('test');
    const combined = formatCoalescedUserMessages(['test one', 'test two']);
    expect(combined).toBe('test one\n\ntest two');
    expect(combined).not.toContain('consecutive messages');
  });

  test('formatCoalescedUserMessages preserves varied Chinese, English, punctuation, multiline, and duplicate arrays verbatim', () => {
    const singleParagraphCases: ReadonlyArray<readonly string[]> = [
      ['你好，世界！', '请帮我看看 PR #7288。'],
      ['  first line  ', '   ', 'second? yes! (100%)', ''],
      ['重复消息', '重复消息', 'repeat', 'repeat'],
      ['Mix 中英文: a/b?c=1&d=2', 'Trailing spaces   ', '  Leading spaces'],
      ['1. already numbered', '- bullet item', '[bracketed] {braced}'],
    ];
    for (const xs of singleParagraphCases) {
      const expectedParts = xs.map((s) => s.trim()).filter(Boolean);
      const formatted = formatCoalescedUserMessages([...xs]);
      expect(formatted.split('\n\n')).toEqual(expectedParts);
      expect(formatted).not.toMatch(/consecutive|wrapper|merged messages/i);
    }

    const multilineInputs = ['第一行\n第二行', '  line A\nline B  ', ''];
    const expectedMultiline = multilineInputs
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n\n');
    expect(formatCoalescedUserMessages(multilineInputs)).toBe(expectedMultiline);
    expect(formatCoalescedUserMessages(multilineInputs).split('\n\n')).toEqual(
      multilineInputs.map((s) => s.trim()).filter(Boolean),
    );
  });

  test('claimPendingChiefStep folds consecutive pending user initial rows into one turn and respects queued barrier', () => {
    const s = bootServer({ authToken: 'owner-claim-coalesce' });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-claim-coalesce');
    const svc = {
      db: s.db,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      box: s.secretBox,
    };

    const m1 = sendChiefMessageFromComposer(svc, s.team.id, { threadId, content: 'test' });
    const m2 = sendChiefMessageFromComposer(svc, s.team.id, { threadId, content: 'test' });
    const m3 = sendChiefMessageFromComposer(svc, s.team.id, {
      threadId,
      content: 'later queued',
      arrival: 'queue',
    });
    s.db
      .update(chiefMessage)
      .set({ delivery: 'queue' })
      .where(eq(chiefMessage.id, m3.result.message.id))
      .run();

    const firstRow = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, m1.result.message.id))
      .get()!;

    const claimed = claimPendingChiefStep(
      s.db,
      {
        id: firstRow.stepId,
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'pending',
        archiveStop: null,
        stallState: null,
        sessionId: null,
        checkpointCommit: null,
        claimedAt: null,
        lastHeartbeatAt: null,
        lastProgressAt: null,
        finishedAt: null,
        prompt: firstRow.content,
        turnOrigin: null,
        promptOrigin: null,
        scopeProjectId: null,
        ownerMessageIds: firstRow.ownerMessageIds,
        ownerSaid: null,
        byPerson: false,
        freshSession: false,
        holdReason: null,
        holdUntil: null,
        holdCount: 0,
        claimCount: 0,
        failureCode: null,
        mcpGrant: null,
        claimedRepo: null,
        claimedRepoId: null,
        targetMachineId: null,
        routedFromMachineId: null,
        routedReason: null,
        createdAt: firstRow.createdAt,
      },
      { machineId: null },
    );

    expect(claimed).not.toBeNull();
    expect(claimed!.ownerMessageIds).toEqual([m1.result.message.id, m2.result.message.id]);
    expect(claimed!.prompt).toBe('test\n\ntest');

    const rows = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
      .all();

    expect(rows.find((r) => r.id === m2.result.message.id)?.state).toBe('consumed');
    expect(rows.find((r) => r.id === m2.result.message.id)?.stepId).toBe(firstRow.stepId);
    expect(rows.find((r) => r.id === m3.result.message.id)?.state).toBe('pending');
    expect(rows.find((r) => r.id === m3.result.message.id)?.kind).toBe('initial');
  });

  test('deliverPendingSteers coalesces pre-output interrupt with unanswered user prompt without sealing partial reply', async () => {
    const s = bootServer({ authToken: 'owner-pre-output-coalesce' });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-pre-output-coalesce');

    const delivered: string[] = [];
    let emitRaw!: (event: RawEvent) => void;
    let nextSeq!: () => number;
    let activeSessionId = '';
    let promptedResolve!: () => void;
    const prompted = new Promise<void>((resolve) => {
      promptedResolve = resolve;
    });

    const runtime = createControlledRuntime({
      onPrompt: (_input, emit, { sessionId, seq }) => {
        emitRaw = emit;
        nextSeq = seq;
        activeSessionId = sessionId;
        promptedResolve();
        return ACCEPTED_OUTCOME;
      },
      onDeliver: async (input) => {
        delivered.push(input);
        return {
          landed: 'prompted',
          inputId: 'in-coalesced',
          result: { kind: 'accepted' },
        } as DeliverResult;
      },
      steerable: {
        isRunning: () => true,
        onAbort: (emit) => {
          emit({
            kind: 'frame',
            seq: nextSeq(),
            receivedAt: Date.now(),
            sessionId: activeSessionId,
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
            },
          });
        },
      },
    });

    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    const t0 = nowMs();
    const stepId = 'step-pre-output-1';
    s.db
      .insert(chiefMessage)
      .values([{ id: 'u-1', threadId, role: 'user', content: 'test', createdAt: t0 }])
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'test',
      ownerMessageIds: ['u-1'],
      messageId: stepId,
    });
    await prompted;
    await new Promise((resolve) => setTimeout(resolve, 10));
    s.db
      .insert(chiefMessage)
      .values({
        id: 'u-2',
        threadId,
        role: 'user',
        content: 'test',
        delivery: 'interrupt',
        createdAt: t0 + 1,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'steer-u-2',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: ['u-2'],
        content: 'test',
        state: 'pending',
        attempt: 1,
        createdAt: t0 + 1,
      })
      .run();

    const { steered } = await supervisor.deliverPendingSteers(threadId, stepId);
    expect(steered).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toBe('test\n\ntest');

    const assistantRowsBeforeEnd = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .filter((r) => r.role === 'assistant');
    expect(assistantRowsBeforeEnd).toHaveLength(0);

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: activeSessionId,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [
          { kind: 'text_delta', text: 'I received both test messages.' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    });
    const result = await turnPromise;
    expect(result.assistantText).toBe('I received both test messages.');
  });

  test('deliverPendingSteers batches two pending steers into one single delivery call', async () => {
    const s = bootServer({ authToken: 'owner-batch-steers' });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-batch-steers');

    const delivered: string[] = [];
    let emitRaw!: (event: RawEvent) => void;
    let nextSeq!: () => number;
    let activeSessionId = '';
    let promptedResolve!: () => void;
    const prompted = new Promise<void>((resolve) => {
      promptedResolve = resolve;
    });

    const runtime = createControlledRuntime({
      onPrompt: (_input, emit, { sessionId, seq }) => {
        emitRaw = emit;
        nextSeq = seq;
        activeSessionId = sessionId;
        promptedResolve();
        return ACCEPTED_OUTCOME;
      },
      onDeliver: async (input) => {
        delivered.push(input);
        return {
          landed: 'steered',
          inputId: 'in-batched',
          result: { kind: 'accepted' },
        } as DeliverResult;
      },
    });

    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    const t0 = nowMs();
    const stepId = 'step-batch-steers-1';
    s.db
      .insert(chiefMessage)
      .values([{ id: 'bu-1', threadId, role: 'user', content: 'write essay', createdAt: t0 }])
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'write essay',
      ownerMessageIds: ['bu-1'],
      messageId: stepId,
    });
    await prompted;
    await new Promise((resolve) => setTimeout(resolve, 10));
    s.db
      .insert(chiefMessage)
      .values([
        { id: 'bu-2', threadId, role: 'user', content: 'first tweak', createdAt: t0 + 1 },
        { id: 'bu-3', threadId, role: 'user', content: 'second tweak', createdAt: t0 + 2 },
      ])
      .run();
    s.db
      .insert(coordinatorInput)
      .values([
        {
          id: 'bs-1',
          threadId,
          stepId,
          kind: 'steer',
          ownerMessageIds: ['bu-2'],
          content: 'first tweak',
          state: 'pending',
          attempt: 1,
          createdAt: t0 + 1,
        },
        {
          id: 'bs-2',
          threadId,
          stepId,
          kind: 'steer',
          ownerMessageIds: ['bu-3'],
          content: 'second tweak',
          state: 'pending',
          attempt: 1,
          createdAt: t0 + 2,
        },
      ])
      .run();

    const { steered } = await supervisor.deliverPendingSteers(threadId, stepId);
    expect(steered).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toBe('first tweak\n\nsecond tweak');

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: activeSessionId,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [
          { kind: 'text_delta', text: 'Applied both tweaks.' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    });
    await turnPromise;
  });

  test('mid-stream interrupt suppresses old-turn text_delta during mid-stream interrupt and seals partial essay above interrupt message', async () => {
    const s = bootServer({ authToken: 'owner-mid-stream-seal' });
    disposables.push(() => s.dispose());
    const threadId = seedThread(s, 'chief-mid-stream-seal');

    const streamDeltas: string[] = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      send: (payload: object) => {
        const ev = payload as { type?: string; text?: string };
        if (ev.type === 'text_delta' && typeof ev.text === 'string') streamDeltas.push(ev.text);
        return Promise.resolve();
      },
    });
    disposables.push(unsubscribe);

    const delivered: string[] = [];
    let emitRaw!: (event: RawEvent) => void;
    let nextSeq!: () => number;
    let activeSessionId = '';
    let promptedResolve!: () => void;
    const prompted = new Promise<void>((resolve) => {
      promptedResolve = resolve;
    });

    const runtime = createControlledRuntime({
      onPrompt: (_input, emit, { sessionId, seq }) => {
        emitRaw = emit;
        nextSeq = seq;
        activeSessionId = sessionId;
        promptedResolve();
        return ACCEPTED_OUTCOME;
      },
      onDeliver: async (input) => {
        delivered.push(input);
        return {
          landed: 'prompted',
          inputId: 'in-mid',
          result: { kind: 'accepted' },
        } as DeliverResult;
      },
      steerable: {
        isRunning: () => true,
        onAbort: (emit) => {
          emit({
            kind: 'frame',
            seq: nextSeq(),
            receivedAt: Date.now(),
            sessionId: activeSessionId,
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: 'LEAKED_OLD_TAIL' },
                { kind: 'turn_ended', outcome: { kind: 'aborted' } },
              ],
            },
          });
        },
      },
    });

    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      hub: s.hub,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } }),
      lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    });
    disposables.push(() => supervisor.disposeAll());

    const t0 = nowMs();
    const stepId = 'step-mid-stream-1';
    s.db
      .insert(chiefMessage)
      .values([
        { id: 'mu-1', threadId, role: 'user', content: 'write a 300-word essay', createdAt: t0 },
      ])
      .run();

    const turnPromise = supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'write a 300-word essay',
      ownerMessageIds: ['mu-1'],
      messageId: stepId,
    });
    await prompted;

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: activeSessionId,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [{ kind: 'text_delta', text: 'First half of the essay.' }],
      },
    });

    s.db
      .insert(chiefMessage)
      .values({
        id: 'mu-2',
        threadId,
        role: 'user',
        content: 'test',
        delivery: 'interrupt',
        createdAt: t0 + 10,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'ms-1',
        threadId,
        stepId,
        kind: 'steer',
        ownerMessageIds: ['mu-2'],
        content: 'test',
        state: 'pending',
        attempt: 1,
        createdAt: t0 + 10,
      })
      .run();

    const { steered } = await supervisor.deliverPendingSteers(threadId, stepId);
    expect(steered).toBe(true);
    expect(delivered).toEqual(['test']);
    expect(streamDeltas).not.toContain('LEAKED_OLD_TAIL');

    const ordered = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .orderBy(asc(chiefMessage.createdAt), sql`rowid`)
      .all();
    expect(ordered.map((r) => r.role)).toEqual(['user', 'assistant', 'user']);
    expect(ordered[1]!.createdAt).toBeLessThan(ordered[2]!.createdAt);

    emitRaw({
      kind: 'frame',
      seq: nextSeq(),
      receivedAt: Date.now(),
      sessionId: activeSessionId,
      agentPath: [],
      body: {
        type: 'assistant',
        native: {},
        events: [
          { kind: 'text_delta', text: 'Got your interrupt.' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    });
    const result = await turnPromise;
    expect(result.assistantText).toBe('Got your interrupt.');
  });
});
